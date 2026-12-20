import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as agy from '../lib/agy.mjs';
import * as claude from '../lib/claude.mjs';
import * as codex from '../lib/codex.mjs';
import { resolveProject } from '../lib/projects.mjs';
import { classifyTagged, eachLine } from '../lib/util.mjs';

const feed = (mod, entry, records) => {
  const p = mod.createParser(entry);
  for (const r of records) p.line(typeof r === 'string' ? r : JSON.stringify(r));
  return p.result();
};
const shape = (res) => res.turns.map((t) => [t.prompt?.kind ?? null, t.prompt?.text ?? null, t.items.map((i) => (i.t === 'event' ? `event:${i.kind}` : i.t))]);

test('eachLine resumes exactly, and leaves a half-written line for later', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alv-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'log.jsonl');
  const lines = ['{"a":"é漢字"}', '{"b":2}', '{"c":"' + 'x'.repeat(3 << 20) + '"}'];
  const whole = Buffer.from(lines.join('\n') + '\n');
  const cut = Buffer.byteLength(lines[0]) + 1 + 4; // mid-way through line 2
  fs.writeFileSync(file, whole.subarray(0, cut));
  const seen = [];
  let off = await eachLine(file, (l) => seen.push(l));
  assert.deepEqual(seen, [lines[0]]);
  assert.equal(off, Buffer.byteLength(lines[0]) + 1);
  fs.writeFileSync(file, whole);
  off = await eachLine(file, (l) => seen.push(l), { start: off });
  assert.deepEqual(seen.map((l) => l.length), lines.map((l) => l.length));
  assert.equal(off, whole.length);
});

test('classifyTagged', () => {
  assert.deepEqual(classifyTagged('<command-name>/model</command-name><command-args>opus</command-args>'), { kind: 'command', text: '/model opus' });
  assert.equal(classifyTagged('<bash-input>ls -la</bash-input>').text, 'ls -la');
  assert.equal(classifyTagged('<local-command-caveat>x</local-command-caveat>').kind, 'skip');
  assert.equal(classifyTagged('[Request interrupted by user]').kind, 'interrupt');
  assert.equal(classifyTagged('<task-notification><summary>done</summary></task-notification>').label, 'done');
  assert.equal(classifyTagged('what does <b> mean?').kind, 'prompt');
});

test('Claude Code: prompts, tool pairing, mid-turn messages, compaction', () => {
  const entry = { id: 'claude:x/y', agent: 'claude', kind: 'main', file: '/nonexistent/y.jsonl', dirName: '-tmp-proj' };
  const base = { cwd: '/tmp/proj', isSidechain: false };
  const res = feed(claude, entry, [
    '{"type":"api-request-blob","message":{"role":"user","content":"must be ignored"}}',
    '{"type":"ai-title","aiTitle":"First title"}',
    { ...base, type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00Z', origin: { kind: 'human' }, message: { role: 'user', content: 'fix the bug' } },
    { ...base, type: 'assistant', uuid: 'a1', timestamp: '2026-01-01T00:00:01Z', message: { model: 'm-1', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: 'Looking.' }, { type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'ls' } }] } },
    { ...base, type: 'user', uuid: 'u2', toolUseResult: {}, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: [{ type: 'text', text: 'a.txt' }], is_error: true }] } },
    { ...base, type: 'attachment', uuid: 'at1', attachment: { type: 'queued_command', prompt: 'also check b', origin: { kind: 'human' }, source_uuid: 's1' } },
    { ...base, type: 'attachment', uuid: 'at2', attachment: { type: 'queued_command', prompt: '<task-notification><summary>bg done</summary></task-notification>', origin: { kind: 'task-notification' }, source_uuid: 's2' } },
    { ...base, type: 'assistant', uuid: 'a2', message: { content: [{ type: 'tool_use', id: 'q1', name: 'AskUserQuestion', input: { questions: [{ header: 'Scope', question: 'Which?', options: [{ label: 'A', description: 'first' }] }] } }] } },
    { ...base, type: 'user', uuid: 'u3', toolUseResult: {}, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'q1', content: 'User chose A' }] } },
    { ...base, type: 'system', uuid: 's1x', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' } },
    { ...base, type: 'user', uuid: 'u4', isCompactSummary: true, message: { role: 'user', content: 'Summary of earlier work' } },
    { ...base, type: 'user', uuid: 'u5', isMeta: true, message: { role: 'user', content: '<local-command-caveat>ignore</local-command-caveat>' } },
    { ...base, type: 'user', uuid: 'u6', message: { role: 'user', content: '<command-name>/mcp</command-name><command-args></command-args>' } },
    { ...base, type: 'user', uuid: 'u6', message: { role: 'user', content: 'duplicate uuid is dropped' } },
    { ...base, type: 'assistant', uuid: 'side', isSidechain: true, message: { content: [{ type: 'text', text: 'subagent chatter' }] } },
    '{"type":"custom-title","customTitle":"Renamed"}',
    '{"parentUuid":null,"type":"user","uuid":"trunc',
  ]);
  assert.equal(res.title, 'Renamed');
  assert.equal(res.cwd, '/tmp/proj');
  assert.equal(res.model, 'm-1');
  assert.equal(res.firstPrompt, 'fix the bug');
  assert.deepEqual(shape(res), [
    ['prompt', 'fix the bug', ['text', 'tool']],
    ['prompt', 'also check b', ['event:notification', 'text', 'event:answer', 'event:compact']],
    ['command', '/mcp', []],
  ]);
  const tool = res.turns[0].items[1];
  assert.deepEqual([tool.name, tool.summary, tool.output, tool.isError], ['Bash', 'ls', 'a.txt', true]);
  assert.match(res.turns[1].items[1].text, /\*\*Scope:\*\* Which\?[\s\S]*\*\*A\*\* — first/);
  assert.equal(res.turns[1].items[1].phase, 'question');
  assert.equal(res.turns[1].items[3].text, 'Summary of earlier work');
});

test('Codex: injected context is not a prompt; tools pair by call id', () => {
  const entry = { id: 'codex:t', agent: 'codex', kind: 'main', file: '/nonexistent/r.jsonl', threadId: 't' };
  const ri = (payload, ts = '2026-01-01T00:00:00.000Z') => ({ timestamp: ts, type: 'response_item', payload });
  const res = feed(codex, entry, [
    { timestamp: '2026-01-01T00:00:00.000Z', type: 'session_meta', payload: { id: 't', cwd: '/tmp/cx', source: 'cli', git: { branch: 'main' } } },
    ri({ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'system stuff' }] }),
    ri({ type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for /tmp/cx' }, { type: 'input_text', text: '<environment_context><cwd>/tmp/cx</cwd></environment_context>' }] }),
    ri({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'ship it' }], internal_chat_message_metadata_passthrough: { content_item_kinds: ['user.text'] } }),
    { timestamp: '2026-01-01T00:00:01.000Z', type: 'event_msg', payload: { type: 'token_count', info: {} } },
    { timestamp: '2026-01-01T00:00:01.000Z', type: 'turn_context', payload: { model: 'gpt-x', cwd: '/tmp/cx' } },
    ri({ type: 'reasoning', summary: [], encrypted_content: 'AAAA' }),
    ri({ type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: 'Checking.' }] }),
    ri({ type: 'custom_tool_call', name: 'exec', call_id: 'c1', input: 'await tools.exec_command({cmd:"git status"})' }),
    ri({ type: 'custom_tool_call_output', call_id: 'c1', output: [{ type: 'input_text', text: 'clean' }] }),
    ri({ type: 'function_call', name: 'request_user_input', call_id: 'c2', arguments: JSON.stringify({ questions: [{ id: 'a', question: 'Go?', options: [{ label: 'Yes' }] }] }) }),
    ri({ type: 'function_call_output', call_id: 'c2', output: JSON.stringify({ answers: { a: { answers: ['Yes'] } } }) }),
    ri({ type: 'message', role: 'user', content: [{ type: 'input_text', text: '<turn_aborted>\ninterrupted\n</turn_aborted>' }] }),
    ri({ type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Done.' }] }, '2026-01-01T00:05:00.000Z'),
    { timestamp: '2026-01-01T00:05:01.000Z', type: 'event_msg', payload: { type: 'task_complete', duration_ms: 4200 } },
  ]);
  assert.deepEqual(shape(res), [['prompt', 'ship it', ['text', 'tool', 'text', 'event:answer', 'event:interrupt', 'text']]]);
  assert.deepEqual([res.cwd, res.model, res.branch], ['/tmp/cx', 'gpt-x', 'main']);
  const items = res.turns[0].items;
  assert.deepEqual([items[1].summary, items[1].output], ['git status', 'clean']);
  assert.equal(items[3].text, 'Yes');
  assert.equal(res.turns[0].durationMs, 4200);
  assert.equal(res.updatedAt, Date.parse('2026-01-01T00:05:01.000Z'));
});

test('Codex: a session imported from Claude Code gets its tool calls back', () => {
  const entry = { id: 'codex:i', agent: 'codex', kind: 'main', file: '/nonexistent/i.jsonl', threadId: 'i' };
  const msg = (role, text) => ({ timestamp: '2026-01-01T00:00:00.000Z', type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } });
  const res = feed(codex, entry, [
    msg('user', 'stop the vms'),
    msg('assistant', '[external_agent_tool_call: Bash] command: gcloud list'),
    msg('assistant', '[external_agent_tool_result] vm-1 RUNNING'),
    msg('assistant', 'One VM is running.'),
    msg('user', '<bash-input>uptime</bash-input>'),
  ]);
  assert.deepEqual(shape(res), [['prompt', 'stop the vms', ['tool', 'text']], ['shell', 'uptime', []]]);
  assert.deepEqual([res.turns[0].items[0].name, res.turns[0].items[0].output], ['Bash', 'vm-1 RUNNING']);
});

test('agy: unwraps the request and pairs results with calls in order', () => {
  const entry = { id: 'agy:c', agent: 'agy', kind: 'main', file: '/nonexistent/t.jsonl', convId: 'c' };
  const res = feed(agy, entry, [
    { type: 'USER_INPUT', created_at: '2026-01-01T00:00:00Z', content: '<USER_REQUEST>\nreview it\n</USER_REQUEST>\n<ADDITIONAL_METADATA>noise</ADDITIONAL_METADATA>' },
    { type: 'PLANNER_RESPONSE', model: 'gem', thinking: 'hmm', tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls' } }, { name: 'read_file', args: { AbsolutePath: '/a' } }] },
    { type: 'GENERIC', content: 'out-1' },
    { type: 'GENERIC', content: 'out-2', status: 'ERROR' },
    { type: 'PLANNER_RESPONSE', content: 'All good.' },
    { type: 'CHECKPOINT', content: 'state' },
  ]);
  assert.deepEqual(shape(res), [['prompt', 'review it', ['thinking', 'tool', 'tool', 'text', 'event:compact']]]);
  const [, a, b] = res.turns[0].items;
  assert.deepEqual([a.summary, a.output, a.isError, b.summary, b.output, b.isError], ['ls', 'out-1', false, '/a', 'out-2', true]);
  assert.equal(res.model, 'gem');
});

test('projects: subdirectories and worktrees fold into their repository', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'alv-proj-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'app');
  const wt = path.join(root, 'elsewhere', 'feat-x');
  fs.mkdirSync(path.join(repo, '.git', 'worktrees', 'feat-x'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'src', 'deep'), { recursive: true });
  fs.mkdirSync(path.join(wt, 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(repo, '.git', 'worktrees', 'feat-x')}\n`);
  assert.deepEqual(resolveProject(repo), { root: repo, sub: '', worktree: false });
  assert.deepEqual(resolveProject(path.join(repo, 'src', 'deep')), { root: repo, sub: 'src/deep', worktree: false });
  assert.deepEqual(resolveProject(path.join(wt, 'pkg')), { root: repo, sub: 'feat-x/pkg', worktree: true });
  // A worktree that has since been deleted is recognised by where it lived.
  assert.deepEqual(resolveProject(path.join(repo, '.worktrees', 'gone')), { root: repo, sub: 'gone', worktree: true });
  const plain = path.join(root, 'no-repo', 'x');
  assert.equal(resolveProject(plain).sub === '' || resolveProject(plain).root !== plain, true);
});
