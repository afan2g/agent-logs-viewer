// Codex: ~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<thread-id>.jsonl
// (plus archived_sessions/). Titles come from session_index.jsonl.

import fs from 'node:fs';
import path from 'node:path';
import { Builder, HOME, blockText, classifyTagged, formatQuestions, oneLine, parseDataUrl, parseJson, readFirstLine, readJsonFile, statSig, tag, toMs } from './util.mjs';

const ROOT = process.env.CODEX_HOME || path.join(HOME, '.codex');

// Every record starts {"timestamp":…,("ordinal":…,)"type":…,"payload":{"type":…
// — enough to decide whether a line is worth parsing. Most bytes in a rollout
// are token accounting, world-state snapshots and encrypted reasoning.
const SNIFF = /^\{"timestamp":"([^"]+)"(?:,"ordinal":\d+)?,"type":"([a-z_]+)"(?:,"payload":\{"type":"([a-z_]+)")?/;
const TOP_SKIP = new Set(['token_usage_record', 'world_state', 'inter_agent_communication_metadata', 'retained_context']);
const EVENT_WANTED = new Set(['turn_aborted', 'task_complete', 'error']);
const ITEM_SKIP = new Set(['additional_tools', 'configuration_update']);

// Context Codex injects under the user role; never something the user typed.
const INJECTED = [
  '<environment_context>', '# AGENTS.md instructions', '<user_instructions>', '<INSTRUCTIONS>',
  '<codex_internal_context>', '<recommended_plugins>', '<in-app-browser-context>',
  '<external_codex_apps_open_page>', '<permissions instructions>', '<skills_instructions>',
];

let titles = new Map();
let titlesSig = '';
let imports = new Map();
let importsSig = '';

function loadSideIndexes() {
  const tf = path.join(ROOT, 'session_index.jsonl');
  const ts = statSig(tf);
  if (ts && ts.sig !== titlesSig) {
    titlesSig = ts.sig;
    const next = new Map();
    try {
      for (const l of fs.readFileSync(tf, 'utf8').split('\n')) {
        const o = l && parseJson(l);
        if (o?.id && o.thread_name) next.set(o.id, o.thread_name);
      }
      titles = next;
    } catch {
      /* keep the previous map */
    }
  }
  // Sessions Codex Desktop imported from other agents (Claude Code).
  const imf = path.join(ROOT, 'external_agent_session_imports.json');
  const is = statSig(imf);
  if (is && is.sig !== importsSig) {
    importsSig = is.sig;
    const next = new Map();
    for (const r of readJsonFile(imf)?.records ?? []) {
      if (r?.imported_thread_id) next.set(r.imported_thread_id, r);
    }
    imports = next;
  }
}

function walk(dir, out) {
  let ents;
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(p);
  }
}

export function discover() {
  loadSideIndexes();
  const files = [];
  walk(path.join(ROOT, 'sessions'), files);
  walk(path.join(ROOT, 'archived_sessions'), files);
  const out = [];
  for (const file of files) {
    const st = statSig(file);
    if (!st) continue;
    const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/.exec(file);
    const threadId = m ? m[1] : path.basename(file, '.jsonl');
    out.push({ id: `codex:${threadId}`, agent: 'codex', kind: 'main', file, threadId, ...st });
  }
  return out;
}

function describeMeta(p) {
  const src = p.source;
  const sub = src && typeof src === 'object' ? src.subagent : null;
  let kind = 'main';
  let note = '';
  if (sub) {
    kind = 'subagent';
    if (sub.other) note = `${sub.other} subagent`;
    else if (sub.thread_spawn) note = `subagent ${sub.thread_spawn.agent_nickname || p.agent_nickname || ''}`.trim();
    else note = 'subagent';
  } else if (p.thread_source && p.thread_source !== 'user') {
    note = p.thread_source.replace(/_/g, ' ');
  }
  return {
    kind,
    note,
    cwd: p.cwd || null,
    startedAt: toMs(p.timestamp),
    branch: p.git?.branch || null,
    parentId: p.parent_thread_id ? `codex:${p.parent_thread_id}` : null,
    nickname: p.agent_nickname || sub?.thread_spawn?.agent_nickname || null,
    role: p.agent_role || sub?.thread_spawn?.agent_role || null,
    originator: p.originator || null,
  };
}

/**
 * Cheap look at the session_meta line. Subagent threads (guardian reviews,
 * spawned workers) are two-thirds of all files and hidden by default, so they
 * are indexed from this alone and only parsed when opened.
 */
export function peek(entry) {
  const o = parseJson(readFirstLine(entry.file));
  if (o?.type !== 'session_meta' || !o.payload) return null;
  const d = describeMeta(o.payload);
  const patch = { kind: d.kind };
  if (d.kind === 'subagent' && d.parentId) patch.parentId = d.parentId;
  if (d.kind !== 'subagent') return { entry: patch };
  return {
    entry: patch,
    light: true,
    result: {
      title: d.nickname ? `${d.nickname}${d.role ? ` (${d.role})` : ''}` : '',
      cwd: d.cwd,
      model: null,
      branch: d.branch,
      startedAt: d.startedAt,
      updatedAt: entry.mtime,
      turns: [],
      firstPrompt: '',
      note: d.note,
    },
  };
}

/** Overlay data that lives outside the rollout file (titles, import records). */
export function decorate(meta, entry) {
  const title = titles.get(entry.threadId);
  if (title) meta.title = title;
  const imp = imports.get(entry.threadId);
  if (imp) {
    meta.kind = 'import';
    meta.note = 'imported from Claude Code';
    meta.importSource = imp.source_path || null;
    // Import rewrites every timestamp to the import time; the source file's
    // mtime is the closest thing to when the conversation actually happened.
    const src = typeof imp.source_modified_at === 'number' ? Math.round(imp.source_modified_at / 1e6) : null;
    if (src) {
      meta.updatedAt = src;
      meta.startedAt = src;
    }
  }
}

function execSummary(input) {
  // The "exec" tool takes a JS snippet; surface the shell commands inside it.
  const cmds = [];
  const re = /\bcmd:\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/g;
  let m;
  while ((m = re.exec(input)) && cmds.length < 4) cmds.push(m[2].replace(/\\n/g, ' ').replace(/\\(.)/g, '$1'));
  return cmds.length ? oneLine(cmds.join('  ·  '), 200) : oneLine(input, 200);
}

function classifyText(raw) {
  const t = raw.trimStart();
  if (!t) return { kind: 'skip' };
  if (INJECTED.some((p) => t.startsWith(p))) return { kind: 'skip' };
  if (/^<\/?image\b[^>]*>\s*$/.test(t)) return { kind: 'skip' };
  if (t.startsWith('<turn_aborted>')) return { kind: 'interrupt', text: 'Turn interrupted' };
  if (t.startsWith('<subagent_notification>')) {
    return { kind: 'event', evKind: 'notification', label: 'Subagent notification', text: tag(t, 'subagent_notification') || t };
  }
  if (t.startsWith('<user_shell_command>')) {
    return { kind: 'shell', text: tag(t, 'command') || t, output: tag(t, 'result') || '' };
  }
  if (t.startsWith('<send_user_message_question_reply>')) {
    const qa = parseJson(tag(t, 'send_user_message_question_reply') || '');
    if (Array.isArray(qa)) {
      return { kind: 'prompt', text: qa.map((x) => `Q: ${x.question ?? ''}\nA: ${x.answer ?? ''}`).join('\n\n') };
    }
  }
  return classifyTagged(raw);
}

export function createParser(entry) {
  const b = new Builder();
  const s = { cwd: null, model: null, meta: null };
  let importTool = null;
  const asyncAsks = new Set();

  function userMessage(p, ts) {
    const parts = Array.isArray(p.content) ? p.content : [];
    const kinds = p.internal_chat_message_metadata_passthrough?.content_item_kinds;
    const aligned = Array.isArray(kinds) && kinds.length === parts.length;
    const promptParts = [];
    const images = [];
    const after = [];
    parts.forEach((part, i) => {
      const k = aligned ? kinds[i] : null;
      if (part.type === 'input_image') {
        const img = parseDataUrl(part.image_url);
        if (img) images.push(img);
        return;
      }
      if (typeof part.text !== 'string') return;
      if (k && !k.startsWith('user.') && k !== 'shell.user_command') return;
      const c = classifyText(part.text);
      if (c.kind === 'prompt') promptParts.push(c.text);
      else if (c.kind !== 'skip') after.push(c);
    });
    if (promptParts.length || images.length) {
      b.startTurn({ text: promptParts.join('\n'), kind: 'prompt', images }, ts);
    }
    for (const c of after) {
      if (c.kind === 'command') b.startTurn({ text: c.text, kind: 'command', images: [] }, ts);
      else if (c.kind === 'shell') {
        b.startTurn({ text: c.text, kind: 'shell', images: [] }, ts);
        if (c.output) b.event('output', 'Shell output', c.output, ts);
      } else if (c.kind === 'interrupt') b.event('interrupt', c.text, '', ts);
      else if (c.kind === 'event') b.event(c.evKind, c.label, c.text, ts);
    }
  }

  function assistantMessage(p, ts) {
    const text = (Array.isArray(p.content) ? p.content : [])
      .filter((c) => typeof c.text === 'string')
      .map((c) => c.text)
      .join('\n');
    // Imported sessions flatten tool traffic into assistant messages.
    const call = /^\[external_agent_tool_call: ([^\]]+)\]\s*/.exec(text);
    if (call) {
      importTool = b.tool({ name: call[1], input: text.slice(call[0].length), ts });
      return;
    }
    if (text.startsWith('[external_agent_tool_result]')) {
      const out = text.slice('[external_agent_tool_result]'.length).trimStart();
      if (importTool && importTool.output == null) importTool.output = out;
      else b.toolResult(null, out, false, ts);
      return;
    }
    b.text(text, ts, p.phase === 'commentary' ? 'commentary' : undefined);
  }

  function responseItem(p, ts) {
    switch (p.type) {
      case 'message':
        if (p.role === 'user') userMessage(p, ts);
        else if (p.role === 'assistant') assistantMessage(p, ts);
        return;
      case 'reasoning': {
        const parts = [...(Array.isArray(p.summary) ? p.summary : []), ...(Array.isArray(p.content) ? p.content : [])];
        b.thinking(parts.map((x) => x?.text).filter(Boolean).join('\n\n'), ts);
        return;
      }
      case 'function_call': {
        const args = typeof p.arguments === 'string' ? (parseJson(p.arguments) ?? p.arguments) : p.arguments;
        // Tools that exist to talk to the user are part of the response.
        if (p.name === 'send_message_to_user_async' && typeof args?.message === 'string') {
          b.ask(p.call_id, args.message, undefined, ts);
          asyncAsks.add(p.call_id);
        } else if ((p.name === 'request_user_input' || p.name === 'request_user_input_async') && Array.isArray(args?.questions)) {
          b.ask(p.call_id, formatQuestions(args.questions), 'question', ts);
          if (p.name.endsWith('_async')) asyncAsks.add(p.call_id);
        } else {
          b.tool({ callId: p.call_id, name: p.name, input: args, ts });
        }
        return;
      }
      case 'custom_tool_call': {
        const input = typeof p.input === 'string' ? p.input : blockText(p.input);
        b.tool({ callId: p.call_id, name: p.name, input, ts, summary: p.name === 'exec' ? execSummary(input) : undefined });
        return;
      }
      case 'function_call_output':
      case 'custom_tool_call_output': {
        // Async asks return a bare {"accepted":true}; the reply comes later as a prompt.
        if (asyncAsks.has(p.call_id)) return;
        let out = p.output;
        if (typeof out === 'string' && out.startsWith('{')) {
          const j = parseJson(out);
          if (j && typeof j.output === 'string') out = j.output;
          else if (j?.answers && typeof j.answers === 'object') {
            out = Object.values(j.answers).map((a) => (Array.isArray(a?.answers) ? a.answers.join(', ') : blockText(a))).join('\n');
          }
        }
        b.toolResult(p.call_id, blockText(out), false, ts);
        return;
      }
      case 'local_shell_call':
        b.tool({ callId: p.call_id, name: 'shell', input: p.action ?? null, ts });
        return;
      case 'agent_message':
        b.event('peer', `${p.author ?? 'agent'} → ${p.recipient ?? 'agent'}`, blockText(p.content), ts);
        return;
      case 'compaction':
        b.event('compact', 'Context compacted', '', ts);
        return;
      default:
        if (typeof p.type !== 'string') return;
        if (p.type.endsWith('_call_output')) b.toolResult(p.call_id, blockText(p.output), false, ts);
        else if (p.type.endsWith('_call')) {
          b.tool({ callId: p.call_id, name: p.type.slice(0, -5), input: p.action ?? p.arguments ?? p.input ?? null, ts });
        }
    }
  }

  function line(raw) {
    const m = SNIFF.exec(raw.length > 200 ? raw.slice(0, 200) : raw);
    const type = m?.[2];
    const ptype = m?.[3];
    const ts = m ? toMs(m[1]) : null;
    if (m) {
      b.touch(ts);
      if (TOP_SKIP.has(type)) return;
      if (type === 'turn_context') {
        const mm = /"model":"([^"]+)"/.exec(raw);
        if (mm) s.model = mm[1];
        return;
      }
      if (type === 'compacted') {
        b.event('compact', 'Context compacted', '', ts);
        return;
      }
      if (type === 'event_msg' && !EVENT_WANTED.has(ptype)) return;
      if (type === 'response_item') {
        if (ITEM_SKIP.has(ptype)) return;
        if (ptype === 'reasoning' && raw.includes('"summary":[]') && !raw.includes('"content":[')) return;
        if (ptype === 'message' && raw.slice(0, 400).includes('"role":"developer"')) return;
      }
    }
    const o = parseJson(raw);
    if (!o || typeof o !== 'object') return;
    const p = o.payload;
    if (!p || typeof p !== 'object') return;
    const t = ts ?? toMs(o.timestamp);
    switch (o.type) {
      case 'session_meta':
        if (!s.meta) {
          s.meta = describeMeta(p);
          s.cwd = s.meta.cwd;
          b.touch(s.meta.startedAt);
        }
        return;
      case 'response_item':
        responseItem(p, t);
        return;
      case 'event_msg':
        if (p.type === 'turn_aborted') b.event('interrupt', `Turn ${p.reason || 'aborted'}`, '', t);
        else if (p.type === 'task_complete' && b.cur && typeof p.duration_ms === 'number') b.cur.durationMs = p.duration_ms;
        else if (p.type === 'error' && p.message) b.event('error', 'Error', String(p.message), t);
        return;
      case 'turn_context':
        if (p.model) s.model = p.model;
        return;
      case 'compacted':
        b.event('compact', 'Context compacted', typeof p.message === 'string' ? p.message : '', t);
        return;
      default:
        return;
    }
  }

  function result() {
    const first = b.turns.find((t) => t.prompt?.kind === 'prompt')?.prompt.text;
    const d = s.meta;
    return {
      title: d?.kind === 'subagent' && d.nickname ? `${d.nickname}${d.role ? ` (${d.role})` : ''}` : '',
      cwd: s.cwd,
      model: s.model,
      branch: d?.branch ?? null,
      startedAt: b.firstTs,
      updatedAt: b.lastTs,
      turns: b.turns,
      firstPrompt: first || '',
      note: d?.note || '',
    };
  }

  return { line, result, incremental: true };
}
