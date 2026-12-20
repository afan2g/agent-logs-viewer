// Claude Code: ~/.claude/projects/<encoded-cwd>/<session-uuid>.jsonl
// Subagent transcripts live beside the session in <session-uuid>/subagents/.

import fs from 'node:fs';
import path from 'node:path';
import { Builder, HOME, blockText, classifyTagged, formatQuestions, oneLine, parseJson, readJsonFile, statSig, tag, toMs } from './util.mjs';

const ROOT = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude'), 'projects');

// Bookkeeping records put their type first; skip the ones we never read
// without paying to parse them (request blobs alone are most of a file).
const TOP_LEVEL_WANTED = new Set([
  'ai-title', 'custom-title', 'agent-name', 'summary',
  // Transcript records normally lead with parentUuid, but don't rely on it.
  'user', 'assistant', 'system', 'attachment',
]);

function listDir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

export function discover() {
  const out = [];
  for (const proj of listDir(ROOT)) {
    if (!proj.isDirectory()) continue;
    const projDir = path.join(ROOT, proj.name);
    for (const ent of listDir(projDir)) {
      if (ent.isFile() && ent.name.endsWith('.jsonl')) {
        const file = path.join(projDir, ent.name);
        const st = statSig(file);
        if (!st) continue;
        const sessionId = ent.name.slice(0, -6);
        out.push({ id: `claude:${proj.name}/${sessionId}`, agent: 'claude', kind: 'main', file, dirName: proj.name, ...st });
      } else if (ent.isDirectory()) {
        const subDir = path.join(projDir, ent.name, 'subagents');
        for (const sub of listDir(subDir)) {
          if (!sub.isFile() || !sub.name.endsWith('.jsonl')) continue;
          const file = path.join(subDir, sub.name);
          const st = statSig(file);
          if (!st) continue;
          out.push({
            id: `claude:${proj.name}/${ent.name}/${sub.name.slice(0, -6)}`,
            agent: 'claude',
            kind: 'subagent',
            parentId: `claude:${proj.name}/${ent.name}`,
            file,
            dirName: proj.name,
            metaFile: file.slice(0, -6) + '.meta.json',
            ...st,
          });
        }
      }
    }
  }
  return out;
}

/** tool_use id -> subagent session id, from the session's subagents/*.meta.json. */
function subagentLinks(entry) {
  const links = new Map();
  if (entry.kind !== 'main') return links;
  const dir = entry.file.slice(0, -6);
  for (const f of listDir(path.join(dir, 'subagents'))) {
    if (!f.name.endsWith('.meta.json')) continue;
    const meta = readJsonFile(path.join(dir, 'subagents', f.name));
    if (meta?.toolUseId) {
      links.set(meta.toolUseId, `claude:${entry.dirName}/${path.basename(dir)}/${f.name.slice(0, -10)}`);
    }
  }
  return links;
}

export function createParser(entry) {
  const b = new Builder();
  const isSub = entry.kind === 'subagent';
  const subMeta = isSub ? readJsonFile(entry.metaFile) : null;
  const links = subagentLinks(entry);
  const seen = new Set();
  const s = { cwd: null, model: null, branch: null, aiTitle: null, customTitle: null, summary: null };

  function userText({ text, images, ts, origin, isMeta, isCompactSummary }) {
    if (isCompactSummary) {
      // The summary follows its compact_boundary marker; fold it into that.
      const last = b.cur?.items.at(-1);
      if (last?.t === 'event' && last.kind === 'compact' && !last.text) last.text = text;
      else b.event('compact', 'Context compacted', text, ts);
      return;
    }
    const kind = origin?.kind;
    if (kind === 'task-notification') {
      b.event('notification', tag(text, 'summary') || 'Task notification', text, ts);
      return;
    }
    if (kind === 'peer') {
      const label = origin.handback ? `Subagent report${origin.name ? ' · ' + origin.name : ''}` : 'Message from another session';
      b.event('peer', label, origin.handbackReportText || text, ts);
      return;
    }
    if (isMeta) {
      const t = text.trimStart();
      if (!t || t.startsWith('<local-command-caveat>') || t.startsWith('[Image') || t.startsWith('<system-reminder>')) return;
      if (t.startsWith('Base directory for this skill:')) b.event('meta', 'Skill instructions loaded', text, ts);
      else if (t.startsWith('Scheduled task')) b.event('notification', 'Scheduled task', text, ts);
      else b.event('meta', oneLine(t, 80), text, ts);
      return;
    }
    if (kind === 'human') {
      b.startTurn({ text, kind: 'prompt', images }, ts);
      return;
    }
    const c = classifyTagged(text);
    switch (c.kind) {
      case 'prompt':
        if (text.trim() || images.length) b.startTurn({ text, kind: 'prompt', images }, ts);
        break;
      case 'command':
      case 'shell':
        b.startTurn({ text: c.text, kind: c.kind, images: [] }, ts);
        break;
      case 'interrupt':
        b.event('interrupt', c.text, '', ts);
        break;
      case 'event':
        b.event(c.evKind, c.label, c.text, ts);
        break;
      default:
        break;
    }
  }

  function line(raw) {
    if (raw.startsWith('{"type":"')) {
      const end = raw.indexOf('"', 9);
      if (!TOP_LEVEL_WANTED.has(raw.slice(9, end))) return;
    }
    const o = parseJson(raw);
    if (!o || typeof o !== 'object') return;
    switch (o.type) {
      case 'ai-title':
        if (o.aiTitle) s.aiTitle = o.aiTitle;
        return;
      case 'custom-title':
        if (o.customTitle) s.customTitle = o.customTitle;
        return;
      case 'agent-name':
        if (o.agentName && !s.customTitle) s.customTitle = o.agentName;
        return;
      case 'summary':
        if (o.summary) s.summary = o.summary;
        return;
      case 'user':
      case 'assistant':
      case 'system':
      case 'attachment':
        break;
      default:
        return;
    }
    // Older builds inline subagent ("sidechain") traffic in the parent file.
    if (o.isSidechain && !isSub) return;
    if (o.uuid) {
      if (seen.has(o.uuid)) return;
      seen.add(o.uuid);
    }
    const ts = toMs(o.timestamp);
    if (o.cwd && !s.cwd) s.cwd = o.cwd;
    if (o.gitBranch && o.gitBranch !== 'HEAD') s.branch = o.gitBranch;

    if (o.type === 'user') {
      const c = o.message?.content;
      const blocks = typeof c === 'string' ? [{ type: 'text', text: c }] : Array.isArray(c) ? c : [];
      const results = blocks.filter((x) => x?.type === 'tool_result');
      if (results.length) {
        for (const r of results) b.toolResult(r.tool_use_id, blockText(r.content), !!r.is_error, ts);
        return;
      }
      const text = blocks.filter((x) => x?.type === 'text').map((x) => x.text ?? '').join('\n');
      const images = blocks
        .filter((x) => x?.type === 'image' && x.source?.type === 'base64')
        .map((x) => ({ mime: x.source.media_type || 'image/png', data: x.source.data }));
      userText({ text, images, ts, origin: o.origin, isMeta: !!o.isMeta, isCompactSummary: !!o.isCompactSummary });
      return;
    }

    if (o.type === 'assistant') {
      const m = o.message || {};
      if (m.model && m.model !== '<synthetic>') s.model = m.model;
      for (const blk of Array.isArray(m.content) ? m.content : []) {
        if (blk.type === 'text') {
          if (o.isApiErrorMessage) b.event('error', 'API error', blk.text, ts);
          else b.text(blk.text, ts);
        } else if (blk.type === 'thinking') {
          b.thinking(blk.thinking, ts);
        } else if (blk.type === 'tool_use' && blk.name === 'AskUserQuestion' && Array.isArray(blk.input?.questions)) {
          b.ask(blk.id, formatQuestions(blk.input.questions), 'question', ts);
        } else if (blk.type === 'tool_use' && blk.name === 'ExitPlanMode' && typeof blk.input?.plan === 'string') {
          b.ask(blk.id, blk.input.plan, 'plan', ts);
        } else if (blk.type === 'tool_use' || blk.type === 'server_tool_use') {
          b.tool({ callId: blk.id, name: blk.name, input: blk.input, ts, subagent: links.get(blk.id) });
        } else if (typeof blk.type === 'string' && blk.type.endsWith('_tool_result')) {
          b.toolResult(blk.tool_use_id, blockText(blk.content), false, ts);
        }
      }
      return;
    }

    if (o.type === 'attachment') {
      // A message typed (or a notification delivered) while the agent was
      // mid-turn is recorded as an attachment rather than a user record.
      const a = o.attachment;
      if (a?.type !== 'queued_command') return;
      if (a.source_uuid) {
        if (seen.has(a.source_uuid)) return;
        seen.add(a.source_uuid);
      }
      const p = a.prompt;
      const blocks = typeof p === 'string' ? [{ type: 'text', text: p }] : Array.isArray(p) ? p : [];
      const text = blocks.filter((x) => x?.type === 'text').map((x) => x.text ?? '').join('\n');
      const images = blocks
        .filter((x) => x?.type === 'image' && x.source?.type === 'base64')
        .map((x) => ({ mime: x.source.media_type || 'image/png', data: x.source.data }));
      userText({ text, images, ts: toMs(a.timestamp) ?? ts, origin: a.origin, isMeta: !!a.isMeta, isCompactSummary: false });
      return;
    }

    // system
    const content = typeof o.content === 'string' ? o.content : '';
    switch (o.subtype) {
      case 'turn_duration':
        if (b.cur && typeof o.durationMs === 'number') b.cur.durationMs = (b.cur.durationMs || 0) + o.durationMs;
        break;
      case 'compact_boundary': {
        const trig = o.compactMetadata?.trigger;
        b.event('compact', `Context compacted${trig ? ` (${trig})` : ''}`, '', ts);
        break;
      }
      case 'away_summary':
        b.event('recap', 'Recap', content, ts);
        break;
      case 'local_command': {
        const c = classifyTagged(content);
        if (c.kind === 'command') b.startTurn({ text: c.text, kind: 'command', images: [] }, ts);
        else if (c.kind === 'event') b.event(c.evKind, c.label, c.text, ts);
        break;
      }
      case 'scheduled_task_fire':
        b.event('notification', content || 'Scheduled task', '', ts);
        break;
      default:
        if (content) {
          const short = oneLine(content, 110);
          b.event(o.level === 'error' ? 'error' : 'info', short, short.length < content.trim().length ? content : '', ts);
        }
    }
  }

  function result() {
    const first = b.turns.find((t) => t.prompt?.kind === 'prompt')?.prompt.text;
    let title = s.customTitle || s.aiTitle || s.summary || '';
    if (isSub) title = subMeta?.description || title;
    return {
      title,
      cwd: s.cwd || decodeDirName(entry.dirName),
      model: s.model,
      branch: s.branch,
      startedAt: b.firstTs,
      updatedAt: b.lastTs,
      turns: b.turns,
      firstPrompt: first || '',
      note: isSub ? (subMeta?.agentType ? `${subMeta.agentType} subagent` : 'subagent') : '',
    };
  }

  return { line, result, incremental: true };
}

// "-home-me-my-app" -> "/home/me/my/app": lossy (dashes in names are
// indistinguishable from separators), so only a fallback when no record
// carries a cwd.
function decodeDirName(name) {
  return name.replace(/-/g, '/');
}
