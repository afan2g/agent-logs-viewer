// Antigravity (agy): ~/.gemini/antigravity-cli/
// The conversation itself is protobuf inside conversations/<id>.db, but agy
// also writes a plain JSONL transcript per conversation under brain/, which is
// what we read. Title and workspace come from conversation_summaries.db.

import fs from 'node:fs';
import path from 'node:path';
import { Builder, HOME, parseJson, readJsonFile, statSig, tag, toMs } from './util.mjs';

const DATA_DIRS = (process.env.AGY_HOME ? [process.env.AGY_HOME] : ['antigravity-cli', 'antigravity'].map((d) => path.join(HOME, '.gemini', d)));

let sqlite; // undefined = not tried, null = unavailable
const info = new Map(); // conversation id -> { title, cwd, parent }
const summarySigs = new Map();

function uriToPath(uri) {
  if (typeof uri !== 'string' || !uri) return null;
  if (!uri.startsWith('file://')) return uri;
  try {
    return decodeURIComponent(new URL(uri).pathname);
  } catch {
    return uri.slice(7);
  }
}

function note(id, patch) {
  const cur = info.get(id) ?? {};
  for (const [k, v] of Object.entries(patch)) if (v) cur[k] = v;
  info.set(id, cur);
}

async function loadSummaries(dir) {
  const dbFile = path.join(dir, 'conversation_summaries.db');
  const sig = [dbFile, dbFile + '-wal', path.join(dir, 'history.jsonl')].map((f) => statSig(f)?.sig ?? '-').join('|');
  if (summarySigs.get(dir) === sig) return;
  summarySigs.set(dir, sig);

  // Weakest source first; later sources overwrite.
  try {
    for (const l of fs.readFileSync(path.join(dir, 'history.jsonl'), 'utf8').split('\n')) {
      const o = l && parseJson(l);
      if (o?.conversationId && o.workspace) note(o.conversationId, { cwd: o.workspace });
    }
  } catch {
    /* optional */
  }
  const cached = readJsonFile(path.join(dir, 'cache', 'conversation_metadata.json'))?.conversations ?? {};
  for (const [id, v] of Object.entries(cached)) {
    note(id, { title: v?.summary?.Title, cwd: uriToPath(v?.summary?.WorkspaceURIs?.[0]) });
  }

  if (sqlite === undefined) {
    try {
      sqlite = await import('node:sqlite');
    } catch {
      sqlite = null; // Node < 22.5: fall back to the JSON sources above
    }
  }
  if (!sqlite || !fs.existsSync(dbFile)) return;
  let db;
  try {
    db = new sqlite.DatabaseSync(dbFile, { readOnly: true });
    const rows = db.prepare('SELECT conversation_id, title, workspace_uris, parent_conversation_id FROM conversation_summaries').all();
    for (const r of rows) {
      const uris = parseJson(r.workspace_uris || '[]');
      note(r.conversation_id, {
        title: r.title,
        cwd: uriToPath(Array.isArray(uris) ? uris[0] : null),
        parent: r.parent_conversation_id,
      });
    }
  } catch {
    summarySigs.delete(dir); // locked or mid-write: retry next refresh
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

export async function discover() {
  const out = [];
  const seen = new Set();
  for (const dir of DATA_DIRS) {
    let ids;
    try {
      ids = fs.readdirSync(path.join(dir, 'brain'), { withFileTypes: true });
    } catch {
      continue;
    }
    await loadSummaries(dir);
    for (const ent of ids) {
      if (!ent.isDirectory() || seen.has(ent.name)) continue;
      const logs = path.join(dir, 'brain', ent.name, '.system_generated', 'logs');
      const file = ['transcript_full.jsonl', 'transcript.jsonl'].map((f) => path.join(logs, f)).find((f) => fs.existsSync(f));
      if (!file) continue;
      const st = statSig(file);
      if (!st) continue;
      seen.add(ent.name);
      const parent = info.get(ent.name)?.parent;
      out.push({
        id: `agy:${ent.name}`,
        agent: 'agy',
        kind: parent ? 'subagent' : 'main',
        parentId: parent ? `agy:${parent}` : undefined,
        file,
        convId: ent.name,
        ...st,
      });
    }
  }
  return out;
}

export function decorate(meta, entry) {
  const i = info.get(entry.convId);
  if (i?.title) meta.title = i.title;
  if (i?.cwd) meta.cwd = i.cwd;
}

export function createParser(entry) {
  const b = new Builder();
  const pending = []; // tool calls awaiting their result step, in call order
  let model = null;

  function line(raw) {
    const o = parseJson(raw);
    if (!o || typeof o !== 'object') return;
    const ts = toMs(o.created_at);
    const content = typeof o.content === 'string' ? o.content : '';
    switch (o.type) {
      case 'USER_INPUT':
        pending.length = 0;
        // agy wraps what was typed in <USER_REQUEST> and appends its own metadata.
        b.startTurn({ text: tag(content, 'USER_REQUEST') ?? content, kind: 'prompt', images: [] }, ts);
        return;
      case 'PLANNER_RESPONSE':
        if (o.model) model = o.model;
        b.thinking(o.thinking, ts);
        b.text(content, ts);
        for (const tc of Array.isArray(o.tool_calls) ? o.tool_calls : []) {
          const args = tc.args && typeof tc.args === 'object' ? { ...tc.args } : tc.args;
          pending.push(b.tool({ name: tc.name, input: args, ts }));
        }
        return;
      case 'SYSTEM_MESSAGE':
        b.event('notification', 'System message', content, ts);
        return;
      case 'CHECKPOINT':
        b.event('compact', 'Checkpoint', content, ts);
        return;
      default: {
        // GENERIC (and any step type we don't know): the result of the oldest
        // tool call still waiting for one.
        const call = pending.shift();
        const failed = o.status === 'ERROR' || !!o.error;
        const body = [content, typeof o.error === 'string' ? o.error : ''].filter(Boolean).join('\n');
        if (call) {
          call.output = body;
          if (failed) call.isError = true;
          b.touch(ts);
        } else if (body) {
          b.event(failed ? 'error' : 'info', String(o.type || 'step').toLowerCase().replace(/_/g, ' '), body, ts);
        }
      }
    }
  }

  function result() {
    const i = info.get(entry.convId) ?? {};
    const first = b.turns.find((t) => t.prompt?.kind === 'prompt')?.prompt.text;
    return {
      title: i.title || '',
      cwd: i.cwd || null,
      model,
      branch: null,
      startedAt: b.firstTs,
      updatedAt: b.lastTs,
      turns: b.turns,
      firstPrompt: first || '',
      note: '',
    };
  }

  // The transcript is regenerated rather than appended to, so always re-read.
  return { line, result, incremental: false };
}
