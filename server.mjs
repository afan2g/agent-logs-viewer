#!/usr/bin/env node
// Local viewer for Claude Code, Codex and Antigravity session logs.
// No dependencies: `node server.mjs`, then open the printed URL.

import { spawn } from 'node:child_process';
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
  console.log(`Usage: node server.mjs [--port 4777] [--host 127.0.0.1] [--open]

Reads session logs from:
  Claude Code   ~/.claude/projects        (CLAUDE_CONFIG_DIR)
  Codex         ~/.codex/sessions         (CODEX_HOME)
  Antigravity   ~/.gemini/antigravity-cli (AGY_HOME)`);
  process.exit(0);
}

const PORT = Number(arg('--port') ?? process.env.PORT ?? 4777);
const HOST = arg('--host') ?? process.env.HOST ?? '127.0.0.1';
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/md.js': ['md.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
};

// Transcripts contain text from anywhere (fetched pages, tool output). The
// page escapes everything it renders; this is the backstop if that ever fails.
const CSP = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:",
  "connect-src 'self'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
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
    const hostHeader = (req.headers.host ?? '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
    if (LOOPBACK.has(HOST) && !LOOPBACK.has(hostHeader)) return json(res, 403, { error: 'Forbidden host.' });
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

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. Try: node server.mjs --port ${PORT + 1}`);
  } else {
    console.error(err.message);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const shown = HOST.includes(':') ? `[${HOST}]` : HOST;
  const url = `http://${LOOPBACK.has(HOST) ? 'localhost' : shown}:${PORT}/`;
  console.log(`Agent logs viewer: ${url}`);
  if (!LOOPBACK.has(HOST)) console.log('Warning: bound to a non-loopback address — anyone who can reach it can read your session logs.');
  if (process.argv.includes('--open')) {
    const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
    spawn(cmd, [url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  }
});
