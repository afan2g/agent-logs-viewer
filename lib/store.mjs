// Session index, on-disk cache, open-session LRU and search.
//
// Indexing parses every session once to learn its title, project and prompt
// count, and keeps the prompt/response text for search. Results are cached
// per session keyed by the log file's (mtime, size), so only new or changed
// logs are re-read on later runs.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as agy from './agy.mjs';
import * as claude from './claude.mjs';
import * as codex from './codex.mjs';
import { projectName, resolveProject } from './projects.mjs';
import { HOME, eachLine, oneLine, readJsonFile, statSig } from './util.mjs';

const AGENTS = { claude, codex, agy };
const CACHE_VERSION = 2;
const MAX_OPEN = 8;
const MAX_OPEN_CHARS = 400e6;
const REFRESH_MIN_INTERVAL_MS = 4000;
const FIELD_CAP = 200_000;
const EVENT_CAP = 20_000;

function approxChars(turns) {
  let n = 0;
  for (const t of turns) {
    n += t.prompt?.text?.length ?? 0;
    for (const img of t.prompt?.images ?? []) n += img.data.length;
    for (const it of t.items) {
      n += it.text?.length ?? 0;
      if (it.t === 'tool') {
        n += typeof it.output === 'string' ? it.output.length : 0;
        n += typeof it.input === 'string' ? it.input.length : it.input ? JSON.stringify(it.input).length : 0;
      }
    }
  }
  return n;
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function cap(s, max) {
  return typeof s === 'string' && s.length > max ? s.slice(0, max) : s;
}

export class Store {
  constructor({ cacheDir } = {}) {
    this.cacheDir =
      cacheDir ?? path.join(process.env.XDG_CACHE_HOME || path.join(HOME, '.cache'), 'agent-logs-viewer', `v${CACHE_VERSION}`);
    this.entries = new Map(); // id -> discovered log file
    this.index = new Map(); // id -> { sig, meta, texts }
    this.open = new Map(); // id -> parsed session kept warm (LRU)
    this.loading = new Map();
    this.progress = { running: false, done: 0, total: 0 };
    this.generation = 0;
    this.lastRefresh = 0;
    this.refreshing = null;
  }

  // ---- cache -------------------------------------------------------------

  cacheFile(id) {
    return path.join(this.cacheDir, crypto.createHash('sha1').update(id).digest('hex') + '.json');
  }

  loadCache() {
    let names = [];
    try {
      fs.mkdirSync(this.cacheDir, { recursive: true, mode: 0o700 });
      names = fs.readdirSync(this.cacheDir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const rec = readJsonFile(path.join(this.cacheDir, name));
      if (rec?.id && rec.sig && rec.meta && Array.isArray(rec.texts)) this.index.set(rec.id, rec);
    }
  }

  saveCache(rec) {
    // Holds copies of prompt/response text, so keep it private to the user.
    fs.promises.writeFile(this.cacheFile(rec.id), JSON.stringify(rec), { mode: 0o600 }).catch(() => {});
  }

  // ---- discovery & indexing ---------------------------------------------

  async discover() {
    const found = new Map();
    for (const mod of Object.values(AGENTS)) {
      let list = [];
      try {
        list = await mod.discover();
      } catch (err) {
        console.error('discover failed:', err.message);
      }
      for (const e of list) {
        // kind/parent for Codex come from inside the file; reuse what indexing learned.
        const known = this.index.get(e.id)?.meta;
        if (known && e.agent === 'codex') {
          e.kind = known.kind;
          if (known.parentId) e.parentId = known.parentId;
        }
        found.set(e.id, e);
      }
    }
    this.entries = found;
    return found;
  }

  /** Start a background refresh unless one ran very recently. */
  kick() {
    if (this.refreshing || Date.now() - this.lastRefresh < REFRESH_MIN_INTERVAL_MS) return;
    this.refresh().catch((err) => console.error('refresh failed:', err));
  }

  refresh() {
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.doRefresh().finally(() => {
      this.refreshing = null;
      this.lastRefresh = Date.now();
    });
    return this.refreshing;
  }

  async doRefresh() {
    const found = await this.discover();
    for (const id of [...this.index.keys()]) {
      if (found.has(id)) continue;
      this.index.delete(id);
      this.open.delete(id);
      fs.promises.unlink(this.cacheFile(id)).catch(() => {});
      this.generation++;
    }
    // Newest first, so the sessions you are most likely to want show up early.
    const stale = [...found.values()].filter((e) => this.index.get(e.id)?.sig !== e.sig).sort((a, b) => b.mtime - a.mtime);
    if (!stale.length) return;
    this.progress = { running: true, done: 0, total: stale.length };
    for (const e of stale) {
      try {
        await this.indexOne(e);
      } catch (err) {
        console.error(`index failed for ${e.file}: ${err.message}`);
      }
      this.progress.done++;
    }
    this.progress.running = false;
  }

  async indexOne(entry) {
    const mod = AGENTS[entry.agent];
    const live = this.open.get(entry.id);
    if (live) {
      // Already open in the viewer: bring that copy up to date instead.
      await this.session(entry.id);
      return;
    }
    const peek = mod.peek?.(entry);
    if (peek?.entry) Object.assign(entry, peek.entry);
    if (peek?.light) {
      this.record(entry, peek.result, true);
      return;
    }
    const parser = mod.createParser(entry);
    await eachLine(entry.file, parser.line);
    this.record(entry, parser.result(), false);
  }

  /** Derive list metadata + search text from a parse result and store it. */
  record(entry, res, light) {
    const texts = [];
    let prompts = 0;
    res.turns.forEach((t, i) => {
      if (t.prompt?.kind === 'prompt') prompts++;
      if (t.prompt?.text) texts.push([i, 'u', t.prompt.text]);
      for (const it of t.items) if (it.t === 'text') texts.push([i, 'a', it.text]);
    });
    const meta = {
      id: entry.id,
      agent: entry.agent,
      kind: entry.kind,
      parentId: entry.parentId ?? null,
      title: res.title || '',
      // Falls back to a slash command or shell line when nothing else was typed.
      firstPrompt: oneLine(res.firstPrompt || res.turns.find((t) => t.prompt?.text)?.prompt.text, 240),
      // For the rare session with no prompt at all: how the first response starts.
      lead: oneLine(res.turns[0]?.items.find((it) => it.t === 'text')?.text, 120),
      cwd: res.cwd || null,
      startedAt: res.startedAt ?? entry.mtime,
      updatedAt: res.updatedAt ?? entry.mtime,
      prompts: light ? null : prompts,
      turns: light ? null : res.turns.length,
      model: res.model || null,
      branch: res.branch || null,
      note: res.note || '',
      size: entry.size,
      file: entry.file,
      empty: !light && res.turns.every((t) => !t.prompt && !t.items.length),
    };
    const rec = { id: entry.id, sig: entry.sig, meta, texts };
    this.index.set(entry.id, rec);
    this.saveCache(rec);
    this.generation++;
    return rec;
  }

  // ---- listing -----------------------------------------------------------

  decorated(rec, claudeFiles) {
    const entry = this.entries.get(rec.id);
    if (!entry) return null;
    const m = { ...rec.meta };
    AGENTS[m.agent].decorate?.(m, entry);
    if (m.empty) return null;
    // A Codex import is redundant while the Claude Code original still exists.
    if (m.kind === 'import' && m.importSource && claudeFiles.has(m.importSource)) m.duplicate = true;
    const pr = resolveProject(m.cwd);
    m.project = pr.root;
    m.projectName = projectName(pr.root);
    m.sub = pr.sub;
    m.worktree = pr.worktree;
    if (!m.title) m.title = m.firstPrompt || m.lead || m.note || '(untitled)';
    return m;
  }

  list() {
    const claudeFiles = new Set();
    for (const e of this.entries.values()) if (e.agent === 'claude') claudeFiles.add(e.file);
    const out = [];
    for (const rec of this.index.values()) {
      const m = this.decorated(rec, claudeFiles);
      if (m) out.push(m);
    }
    return out;
  }

  // ---- open sessions -----------------------------------------------------

  session(id) {
    const pending = this.loading.get(id);
    if (pending) return pending;
    const p = this.loadSession(id).finally(() => this.loading.delete(id));
    this.loading.set(id, p);
    return p;
  }

  async loadSession(id) {
    let entry = this.entries.get(id);
    if (!entry) {
      await this.discover();
      entry = this.entries.get(id);
      if (!entry) return null;
    }
    const st = statSig(entry.file);
    if (!st) return null;
    Object.assign(entry, st);
    const mod = AGENTS[entry.agent];
    let live = this.open.get(id);
    if (!live || live.sig !== st.sig) {
      // Append-only logs continue from where the last read stopped; anything
      // that shrank or can't be resumed is re-read from the start.
      if (!live || !live.parser.incremental || st.size < live.offset) {
        const peek = mod.peek?.(entry);
        if (peek?.entry) Object.assign(entry, peek.entry);
        live = { parser: mod.createParser(entry), offset: 0 };
      }
      live.offset = await eachLine(entry.file, live.parser.line, { start: live.offset });
      live.sig = st.sig;
      live.result = live.parser.result();
      live.chars = approxChars(live.result.turns);
      this.open.set(id, live);
      this.record(entry, live.result, false);
    }
    live.usedAt = Date.now();
    this.evict(id);
    return { entry, live };
  }

  evict(keepId) {
    const byAge = [...this.open.entries()].sort((a, b) => a[1].usedAt - b[1].usedAt);
    let total = byAge.reduce((n, [, l]) => n + l.chars, 0);
    while (byAge.length > 1 && (byAge.length > MAX_OPEN || total > MAX_OPEN_CHARS)) {
      const [id, l] = byAge.shift();
      if (id === keepId) continue;
      this.open.delete(id);
      total -= l.chars;
    }
  }

  /** The transcript as sent to the browser: everything except tool bodies. */
  view({ entry, live }) {
    const rec = this.index.get(entry.id);
    const claudeFiles = new Set();
    const meta = rec ? this.decorated(rec, claudeFiles) ?? { ...rec.meta } : null;
    const known = (sid) => this.entries.has(sid);
    return {
      sig: live.sig,
      meta,
      parent: meta?.parentId && known(meta.parentId) ? meta.parentId : null,
      turns: live.result.turns.map((t) => ({
        prompt: t.prompt ? { text: t.prompt.text, kind: t.prompt.kind, images: t.prompt.images?.length ?? 0 } : null,
        ts: t.ts,
        durationMs: t.durationMs ?? null,
        items: t.items.map((it) => {
          if (it.t === 'tool') {
            const out = { t: 'tool', name: it.name, summary: it.summary, ts: it.ts, pending: it.output == null };
            if (it.isError) out.isError = true;
            if (it.subagent && known(it.subagent)) out.subagent = it.subagent;
            return out;
          }
          if (it.t === 'event' && it.text.length > EVENT_CAP) return { ...it, text: it.text.slice(0, EVENT_CAP), more: true };
          return it;
        }),
      })),
    };
  }

  async item(id, turnIdx, itemIdx, full) {
    const s = await this.session(id);
    const it = s?.live.result.turns[turnIdx]?.items[itemIdx];
    if (!it) return null;
    const limit = full ? Infinity : FIELD_CAP;
    if (it.t !== 'tool') {
      return { t: it.t, text: cap(it.text, limit), truncated: (it.text?.length ?? 0) > limit };
    }
    let input = it.input;
    let inputTruncated = false;
    if (typeof input === 'string') {
      inputTruncated = input.length > limit;
      input = cap(input, limit);
    } else if (input && JSON.stringify(input).length > limit) {
      // Too big to send structured: clip each string field instead.
      inputTruncated = true;
      input = Object.fromEntries(Object.entries(input).map(([k, v]) => [k, typeof v === 'string' ? cap(v, Math.floor(limit / 4)) : v]));
    }
    const output = it.output ?? null;
    return {
      t: 'tool',
      name: it.name,
      input,
      output: cap(output, limit),
      isError: it.isError,
      truncated: inputTruncated || (typeof output === 'string' && output.length > limit),
      outputLength: typeof output === 'string' ? output.length : 0,
    };
  }

  async image(id, turnIdx, n) {
    const s = await this.session(id);
    const img = s?.live.result.turns[turnIdx]?.prompt?.images?.[n];
    if (!img || !/^image\/(png|jpeg|gif|webp)$/.test(img.mime)) return null;
    return { mime: img.mime, data: Buffer.from(img.data, 'base64') };
  }

  // ---- search ------------------------------------------------------------

  search(query, { project = null, agents = null, includeSub = false, includeDup = false, limit = 200, perSession = 6 } = {}) {
    const q = query.trim();
    if (q.length < 2) return { hits: [], truncated: false };
    const phrase = new RegExp(escapeRe(q), 'i');
    const words = q.split(/\s+/).map((w) => new RegExp(escapeRe(w), 'i'));
    const visible = (m) => (m.kind === 'subagent' ? includeSub : m.duplicate ? includeDup : true);
    const metas = this.list()
      .filter((m) => visible(m) && (!project || m.project === project) && (!agents || agents.has(m.agent)))
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    const hits = [];
    for (const m of metas) {
      let n = 0;
      for (const [turn, role, text] of this.index.get(m.id).texts) {
        let at = text.search(phrase);
        if (at === -1) {
          if (words.length < 2 || !words.every((w) => w.test(text))) continue;
          at = text.search(words[0]);
        }
        const from = Math.max(0, at - 70);
        const to = Math.min(text.length, at + q.length + 110);
        hits.push({
          id: m.id,
          turn,
          role,
          snippet: (from > 0 ? '…' : '') + text.slice(from, to).replace(/\s+/g, ' ') + (to < text.length ? '…' : ''),
        });
        if (hits.length >= limit) return { hits, truncated: true };
        if (++n >= perSession) break;
      }
    }
    return { hits, truncated: false };
  }
}
