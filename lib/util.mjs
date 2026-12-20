// Shared helpers: streaming line reader, text utilities, and the transcript
// builder every agent parser writes into.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const HOME = os.homedir();

export function tildify(p) {
  if (!p) return p;
  if (p === HOME) return '~';
  return p.startsWith(HOME + path.sep) ? '~' + p.slice(HOME.length) : p;
}

export function parseJson(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

export function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function statSig(file) {
  try {
    const st = fs.statSync(file);
    return { mtime: Math.floor(st.mtimeMs), size: st.size, sig: `${Math.floor(st.mtimeMs)}:${st.size}` };
  } catch {
    return null;
  }
}

/** Epoch ms from an ISO string, epoch seconds, or epoch ms. */
export function toMs(ts) {
  if (ts == null || ts === '') return null;
  if (typeof ts === 'number') return ts < 1e12 ? Math.round(ts * 1000) : ts;
  const n = Date.parse(ts);
  return Number.isNaN(n) ? null : n;
}

export function oneLine(s, max = 180) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

/** Inner text of the first <name>…</name> in `text`, or null. */
export function tag(text, name) {
  const m = text.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`));
  return m ? m[1].trim() : null;
}

/**
 * Feed each complete line of `file` (from byte offset `start`) to `fn`.
 * Resolves to the offset just past the last line consumed, so an append-only
 * log can be re-read incrementally. A trailing fragment with no newline is
 * only consumed if `accept(fragment)` says it is a whole record — otherwise it
 * is a half-written line and is left for the next call.
 */
export async function eachLine(file, fn, { start = 0, accept = (s) => parseJson(s) !== null } = {}) {
  const stream = fs.createReadStream(file, { start, highWaterMark: 1 << 20 });
  // Work on bytes and only decode whole lines: 0x0A never occurs inside a
  // multi-byte UTF-8 sequence, so offsets stay exact and no character is split.
  let pending = [];
  let pendingLen = 0;
  let offset = start;
  for await (const chunk of stream) {
    const nl = chunk.lastIndexOf(10);
    if (nl === -1) {
      pending.push(chunk);
      pendingLen += chunk.length;
      continue;
    }
    const head = chunk.subarray(0, nl);
    const block = pending.length ? Buffer.concat([...pending, head]) : head;
    offset += pendingLen + nl + 1;
    pending = [];
    pendingLen = 0;
    if (nl + 1 < chunk.length) {
      const tail = chunk.subarray(nl + 1);
      pending.push(tail);
      pendingLen = tail.length;
    }
    const s = block.toString('utf8');
    let i = 0;
    let j;
    while ((j = s.indexOf('\n', i)) !== -1) {
      if (j > i) fn(s.slice(i, j));
      i = j + 1;
    }
    if (i < s.length) fn(s.slice(i));
  }
  if (pendingLen) {
    const s = Buffer.concat(pending).toString('utf8');
    if (s.trim() && accept(s)) {
      fn(s);
      offset += pendingLen;
    }
  }
  return offset;
}

/** First line of a file without reading the rest (bounded). */
export function readFirstLine(file, maxBytes = 8 << 20) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const chunks = [];
    const buf = Buffer.alloc(64 << 10);
    let total = 0;
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, total);
      if (n <= 0) break;
      const nl = buf.subarray(0, n).indexOf(10);
      if (nl !== -1) {
        chunks.push(Buffer.from(buf.subarray(0, nl)));
        break;
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
      total += n;
      if (total >= maxBytes) break;
    }
    return Buffer.concat(chunks).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Flatten a content value (string | block[] | object) to display text. */
export function blockText(c) {
  if (c == null) return '';
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c
      .map((b) => {
        if (typeof b === 'string') return b;
        if (!b || typeof b !== 'object') return String(b);
        if (typeof b.text === 'string') return b.text;
        if (b.type === 'image' || b.type === 'input_image') return '[image]';
        if (b.type === 'tool_reference') return `[tool: ${b.tool_name ?? ''}]`;
        if (b.content != null) return blockText(b.content);
        return JSON.stringify(b);
      })
      .join('\n');
  }
  if (typeof c === 'object') {
    if (typeof c.text === 'string') return c.text;
    if (typeof c.content === 'string') return c.content;
    return JSON.stringify(c, null, 2);
  }
  return String(c);
}

const SUMMARY_KEYS = [
  'command', 'cmd', 'CommandLine', 'file_path', 'path', 'AbsolutePath', 'TargetFile', 'notebook_path',
  'pattern', 'query', 'Query', 'url', 'Url', 'description', 'prompt', 'skill', 'subagent_type', 'message', 'name',
];

/** One-line description of a tool call, for the collapsed row. */
export function toolSummary(input) {
  if (input == null) return '';
  if (typeof input === 'string') return oneLine(input, 200);
  if (typeof input !== 'object') return String(input);
  if (typeof input.pattern === 'string' && typeof input.path === 'string') {
    return oneLine(`${input.pattern}  in ${input.path}`, 200);
  }
  for (const k of SUMMARY_KEYS) {
    const v = input[k];
    if (typeof v === 'string' && v.trim()) return oneLine(v, 200);
    if (Array.isArray(v) && v.length && v.every((x) => typeof x === 'string')) return oneLine(v.join(' '), 200);
  }
  const s = JSON.stringify(input);
  return s === '{}' ? '' : oneLine(s, 200);
}

/** Markdown for an ask-the-user tool's question list (Claude Code and Codex shapes). */
export function formatQuestions(questions) {
  if (!Array.isArray(questions)) return '';
  return questions
    .map((q) => {
      const head = q.header ? `**${q.header}:** ` : '';
      const opts = (Array.isArray(q.options) ? q.options : [])
        .map((o) => (typeof o === 'string' ? `- ${o}` : `- **${o.label ?? ''}**${o.description ? ` — ${o.description}` : ''}`))
        .join('\n');
      return `${head}${q.question || q.title || ''}${opts ? '\n\n' + opts : ''}`;
    })
    .join('\n\n');
}

/** "data:image/png;base64,AAAA" -> { mime, data } */
export function parseDataUrl(url) {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(url || '');
  return m ? { mime: m[1], data: m[2] } : null;
}

/**
 * Classify user-role text that Claude Code wraps in pseudo-XML tags. Codex
 * sessions imported from Claude Code carry the same tags, so both parsers use
 * this. Returns { kind, text, label }, kind one of:
 *   prompt | command | shell | event | interrupt | skip
 */
export function classifyTagged(text) {
  const t = String(text ?? '').trimStart();
  if (!t) return { kind: 'skip' };
  if (t.startsWith('<command-name>') || t.startsWith('<command-message>')) {
    const name = tag(t, 'command-name') || tag(t, 'command-message') || '';
    const args = tag(t, 'command-args') || '';
    return { kind: 'command', text: `${name} ${args}`.trim() };
  }
  if (t.startsWith('<local-command-stdout>') || t.startsWith('<local-command-stderr>')) {
    const out = [tag(t, 'local-command-stdout'), tag(t, 'local-command-stderr')].filter(Boolean).join('\n');
    return out ? { kind: 'event', evKind: 'output', label: 'Command output', text: out } : { kind: 'skip' };
  }
  if (t.startsWith('<bash-input>')) return { kind: 'shell', text: tag(t, 'bash-input') || '' };
  if (t.startsWith('<bash-stdout>') || t.startsWith('<bash-stderr>')) {
    const out = [tag(t, 'bash-stdout'), tag(t, 'bash-stderr')].filter(Boolean).join('\n');
    return { kind: 'event', evKind: 'output', label: 'Shell output', text: out };
  }
  if (t.startsWith('[Request interrupted')) return { kind: 'interrupt', text: t.replace(/^\[|\]$/g, '') };
  if (t.startsWith('<task-notification>')) {
    return { kind: 'event', evKind: 'notification', label: tag(t, 'summary') || 'Task notification', text: t };
  }
  if (t.startsWith('<local-command-caveat>')) return { kind: 'skip' };
  if (t.startsWith('<system-reminder>')) {
    return { kind: 'event', evKind: 'meta', label: 'System reminder', text: tag(t, 'system-reminder') || t };
  }
  return { kind: 'prompt', text: String(text) };
}

/**
 * Accumulates a normalized transcript:
 *   turns: [{ prompt: {text, kind, images}|null, ts, durationMs?, items: [...] }]
 *   item:  {t:'text', text, ts, phase?}
 *          {t:'thinking', text, ts}
 *          {t:'tool', name, summary, input, output, isError, ts, subagent?}
 *          {t:'event', kind, label, text, ts}
 * A turn opens at each user prompt; everything the agent does until the next
 * prompt belongs to it. Work that precedes any prompt lands in a turn whose
 * prompt is null.
 */
export class Builder {
  constructor() {
    this.turns = [];
    this.cur = null;
    this.calls = new Map();
    this.asks = new Set();
    this.firstTs = null;
    this.lastTs = null;
  }

  touch(ts) {
    if (ts == null) return;
    if (this.firstTs == null || ts < this.firstTs) this.firstTs = ts;
    if (this.lastTs == null || ts > this.lastTs) this.lastTs = ts;
  }

  startTurn(prompt, ts) {
    this.touch(ts);
    this.cur = { prompt, ts: ts ?? null, items: [] };
    this.turns.push(this.cur);
    return this.cur;
  }

  turn(ts) {
    return this.cur ?? this.startTurn(null, ts);
  }

  push(item) {
    this.touch(item.ts);
    this.turn(item.ts).items.push(item);
    return item;
  }

  text(text, ts, phase) {
    if (typeof text !== 'string' || !text.trim()) return null;
    return this.push(phase ? { t: 'text', text, ts, phase } : { t: 'text', text, ts });
  }

  thinking(text, ts) {
    if (typeof text !== 'string' || !text.trim()) return null;
    return this.push({ t: 'thinking', text, ts });
  }

  tool({ callId, name, input, ts, summary, subagent }) {
    const item = {
      t: 'tool',
      name: name || 'tool',
      summary: summary ?? toolSummary(input),
      input: input ?? null,
      output: null,
      isError: false,
      ts,
    };
    if (subagent) item.subagent = subagent;
    if (callId) this.calls.set(callId, item);
    return this.push(item);
  }

  /**
   * A tool call whose whole point is to show the user something (a question,
   * a plan). It reads as part of the response, so it is kept visible instead
   * of being folded away with the other tool calls; the user's reply to it
   * arrives as the call's result.
   */
  ask(callId, text, phase, ts) {
    if (callId) this.asks.add(callId);
    return this.text(text, ts, phase);
  }

  toolResult(callId, output, isError, ts) {
    this.touch(ts);
    if (callId && this.asks.has(callId)) {
      return output ? this.event('answer', 'Your reply', output, ts) : null;
    }
    const item = callId ? this.calls.get(callId) : null;
    if (!item) {
      return this.push({ t: 'tool', name: 'result', summary: oneLine(output, 200), input: null, output: output ?? '', isError: !!isError, ts });
    }
    item.output = item.output == null ? (output ?? '') : `${item.output}\n${output ?? ''}`;
    if (isError) item.isError = true;
    return item;
  }

  event(kind, label, text, ts) {
    return this.push({ t: 'event', kind, label: label || kind, text: text || '', ts });
  }
}
