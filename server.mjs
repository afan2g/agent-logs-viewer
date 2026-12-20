#!/usr/bin/env node
// Local viewer for Claude Code, Codex and Antigravity session logs.
// No dependencies: `node server.mjs`, then open the printed URL.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// node:sqlite (used for Antigravity titles) is flagged experimental on Node 22.
const emitWarning = process.emitWarning;
process.emitWarning = function (warning, ...rest) {
  const text = typeof warning === 'string' ? warning : (warning?.message ?? '');
  if (/SQLite is an experimental feature/i.test(text)) return;
  return emitWarning.call(process, warning, ...rest);
};

const { Store } = await import('./lib/store.mjs');
const { HOME } = await import('./lib/util.mjs');

function arg(name) {
  const i = process.argv.indexOf(name);
  if (i !== -1) return process.argv[i + 1] ?? '';
  const eq = process.argv.find((a) => a.startsWith(name + '='));
  return eq ? eq.slice(name.length + 1) : undefined;
}

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(`Usage: agent-logs-viewer [--port 4777] [--host 127.0.0.1] [--no-open]
       node server.mjs   [--port 4777] [--host 127.0.0.1] [--open]

The viewer stops by itself a few seconds after its last browser tab closes;
--keep-running leaves it up until Ctrl+C. If it is already running on that
port, the command opens it instead of starting a second copy.

Reads session logs from:
  Claude Code   ~/.claude/projects        (CLAUDE_CONFIG_DIR)
  Codex         ~/.codex/sessions         (CODEX_HOME)
  Antigravity   ~/.gemini/antigravity-cli (AGY_HOME)`);
  process.exit(0);
}

const PORT = Number(arg('--port') ?? process.env.PORT ?? 4777);
const HOST = arg('--host') ?? process.env.HOST ?? '127.0.0.1';
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
const OPEN = process.argv.includes('--open') && !process.argv.includes('--no-open');
const APP = 'agent-logs-viewer';
const SHOWN_HOST = LOOPBACK.has(HOST) ? 'localhost' : HOST.includes(':') ? `[${HOST}]` : HOST;
const URL_SHOWN = `http://${SHOWN_HOST}:${PORT}/`;

function openBrowser() {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  spawn(cmd, [URL_SHOWN], { stdio: 'ignore', detached: true })
    .on('error', () => console.log(`Couldn't open a browser (${cmd} not found). Open ${URL_SHOWN} yourself.`))
    .unref();
}

/** False for a request that reached us under a non-loopback name (DNS rebinding). */
function hostAllowed(req) {
  const name = (req.headers.host ?? '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  return !LOOPBACK.has(HOST) || LOOPBACK.has(name);
}

/** Is the thing holding our port another copy of this app? */
async function alreadyRunning() {
  try {
    const probeHost = HOST.includes(':') ? `[${HOST}]` : HOST;
    const r = await fetch(`http://${probeHost}:${PORT}/api/hello`, { signal: AbortSignal.timeout(1500) });
    return r.ok && (await r.json()).app === APP;
  } catch {
    return false;
  }
}

// ---- stop when the last tab closes ---------------------------------------
// Every open page holds one WebSocket to /api/alive and sends nothing over it.
// (A WebSocket rather than an event stream: browsers allow six HTTP
// connections per site, and a held stream per tab would use them up.) When
// the last one ends (tab closed, browser quit), wait in case it was only a
// reload, then exit. Until a page has connected nothing is armed, so a server
// started with --no-open waits indefinitely.
const KEEP_RUNNING = process.argv.includes('--keep-running');
const GRACE_MS = 5000;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const tabs = new Set();
let quitTimer = null;

function holdTab(req, socket) {
  const key = req.headers['sec-websocket-key'];
  const origin = req.headers.origin;
  // WebSockets are exempt from the same-origin policy, so check it here: only
  // our own page (or a non-browser client, which sends no Origin) may connect.
  const ours = !origin || origin === `http://${req.headers.host}`;
  if (req.url !== '/api/alive' || !key || !hostAllowed(req) || !ours) return socket.destroy();
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  clearTimeout(quitTimer);
  tabs.add(socket);
  socket.on('data', (chunk) => {
    if ((chunk[0] & 0x0f) === 0x8) socket.end(); // close frame: the page is leaving
  });
  // The HTTP server keeps sockets half-open, so a tab that vanishes without a
  // close frame (browser killed) only shows up as 'end'; finish it ourselves.
  socket.on('end', () => socket.destroy());
  socket.on('error', () => {});
  socket.on('close', () => {
    tabs.delete(socket);
    if (tabs.size || KEEP_RUNNING) return;
    clearTimeout(quitTimer);
    quitTimer = setTimeout(() => {
      console.log('Last tab closed. Stopping.');
      process.exit(0);
    }, GRACE_MS);
  });
}

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/md.js': ['md.js', 'text/javascript; charset=utf-8'],
  '/tex.js': ['tex.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
};

// Transcripts contain text from anywhere (fetched pages, tool output). The
// page escapes everything it renders; this is the backstop if that ever fails.
const CSP = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:",
  `connect-src 'self' ws://localhost:${PORT} ws://127.0.0.1:${PORT}`, "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
].join('; ');

const store = new Store();
store.loadCache();
store.kick();

function send(res, status, type, body, extra = {}) {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': CSP,
    ...extra,
  });
  res.end(body);
}

function json(res, status, obj) {
  send(res, status, 'application/json; charset=utf-8', JSON.stringify(obj));
}

function int(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : -1;
}

async function api(url, res) {
  const q = url.searchParams;
  switch (url.pathname) {
    case '/api/hello':
      return json(res, 200, { app: APP });
    case '/api/index': {
      store.kick();
      return json(res, 200, { home: HOME, generation: store.generation, progress: store.progress, sessions: store.list() });
    }
    case '/api/session': {
      const s = await store.session(q.get('id') ?? '');
      if (!s) return json(res, 404, { error: 'Session not found. Its log file may have been deleted.' });
      if (q.get('sig') === s.live.sig) return json(res, 200, { unchanged: true });
      return json(res, 200, store.view(s));
    }
    case '/api/item': {
      const it = await store.item(q.get('id') ?? '', int(q.get('turn')), int(q.get('item')), q.get('full') === '1');
      return it ? json(res, 200, it) : json(res, 404, { error: 'Item not found.' });
    }
    case '/api/image': {
      const img = await store.image(q.get('id') ?? '', int(q.get('turn')), int(q.get('n')));
      return img ? send(res, 200, img.mime, img.data) : json(res, 404, { error: 'Image not found.' });
    }
    case '/api/search': {
      const agents = q.get('agents');
      return json(
        res,
        200,
        store.search(q.get('q') ?? '', {
          project: q.get('project') || null,
          agents: agents ? new Set(agents.split(',')) : null,
          includeSub: q.get('sub') === '1',
          includeDup: q.get('dup') === '1',
        }),
      );
    }
    default:
      return json(res, 404, { error: 'Unknown endpoint.' });
  }
}

const server = http.createServer(async (req, res) => {
  try {
    // The server is unauthenticated, so a page on another origin must not be
    // able to reach it by pointing a hostname at 127.0.0.1 (DNS rebinding).
    if (!hostAllowed(req)) return json(res, 403, { error: 'Forbidden host.' });
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'Read-only.' });

    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) {
      // Log data is only for this page's own requests (or a non-browser client
      // such as curl, which sends no Sec-Fetch-Site). Following a link to the
      // page itself from elsewhere is fine; the page holds nothing private.
      const site = req.headers['sec-fetch-site'];
      if (site && site !== 'same-origin' && site !== 'none') return json(res, 403, { error: 'Cross-site requests are not allowed.' });
      return await api(url, res);
    }

    const hit = STATIC[url.pathname];
    if (!hit) return send(res, 404, 'text/plain; charset=utf-8', 'Not found');
    const body = await fs.promises.readFile(path.join(PUBLIC, hit[0]));
    return send(res, 200, hit[1], body, { 'Cache-Control': 'no-cache' });
  } catch (err) {
    console.error(err);
    if (!res.headersSent) json(res, 500, { error: String(err?.message ?? err) });
    else res.end();
  }
});

server.on('error', async (err) => {
  if (err.code !== 'EADDRINUSE') {
    console.error(err.message);
    process.exit(1);
  }
  if (await alreadyRunning()) {
    console.log(`Agent logs viewer is already running: ${URL_SHOWN}`);
    if (OPEN) openBrowser();
    setTimeout(() => process.exit(0), 200); // lets a missing opener report itself first
    return;
  }
  console.error(`Port ${PORT} is in use by another program. Try: --port ${PORT + 1}`);
  process.exit(1);
});

server.on('upgrade', holdTab);

server.listen(PORT, HOST, () => {
  console.log(`Agent logs viewer: ${URL_SHOWN}  (${KEEP_RUNNING ? 'Ctrl+C to stop' : 'stops when you close its tab, or with Ctrl+C'})`);
  if (!LOOPBACK.has(HOST)) console.log('Warning: bound to a non-loopback address — anyone who can reach it can read your session logs.');
  if (OPEN) openBrowser();
});
