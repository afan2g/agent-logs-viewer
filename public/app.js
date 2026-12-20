import { renderMarkdown } from '/md.js';

const AGENT_NAMES = { claude: 'Claude Code', codex: 'Codex', agy: 'agy' };
const AGENT_ORDER = ['claude', 'codex', 'agy'];
// Events that interrupt the reading flow on purpose; all others fold away with tool calls.
const STANDALONE_EVENTS = new Set(['compact', 'interrupt', 'error', 'answer', 'recap']);
const NOTE_NAMES = { notification: 'notification', peer: 'message', meta: 'note', info: 'note', output: 'output' };
const INDEX_POLL_MS = 8000;
const SESSION_POLL_MS = 3000;
const LIVE_WINDOW_MS = 120000;

const $ = (id) => document.getElementById(id);

/** Build a DOM node. Text always goes in as text; `html` is only ever given renderMarkdown output. */
function h(tag, props, ...kids) {
  const e = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k === 'text') e.textContent = v;
      else if (k === 'html') e.innerHTML = v;
      else if (k === 'dataset') Object.assign(e.dataset, v);
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v === true ? '' : v);
    }
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    e.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return e;
}

const prefs = {
  get(k, d) {
    try {
      const v = localStorage.getItem('alv:' + k);
      return v == null ? d : JSON.parse(v);
    } catch {
      return d;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem('alv:' + k, JSON.stringify(v));
    } catch {
      /* private mode: preferences just won't persist */
    }
  },
};

const state = {
  home: '',
  sessions: [],
  byId: new Map(),
  generation: -1,
  loaded: false,
  project: prefs.get('project', null),
  agents: new Set(prefs.get('agents', AGENT_ORDER)),
  showSub: prefs.get('showSub', false),
  showDup: prefs.get('showDup', false),
  query: '',
  hits: null,
  find: '',
  expandAll: false,
  cur: null,
};

// ---- formatting --------------------------------------------------------------

const DAY_MS = 86400000;
const fmtFull = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const fmtMonthDay = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const fmtMonthDayYear = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
const fmtWeekday = new Intl.DateTimeFormat(undefined, { weekday: 'long' });

function startOfDay(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function shortDate(ms) {
  return new Date(ms).getFullYear() === new Date().getFullYear() ? fmtMonthDay.format(ms) : fmtMonthDayYear.format(ms);
}

function dayLabel(ms) {
  if (!ms) return 'Undated';
  const diff = Math.round((startOfDay(Date.now()) - startOfDay(ms)) / DAY_MS);
  if (diff <= 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  if (diff < 7) return fmtWeekday.format(ms);
  return shortDate(ms);
}

function relTime(ms) {
  if (!ms) return '';
  const s = (Date.now() - ms) / 1000;
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  if (s < 7 * 86400) return `${Math.round(s / 86400)}d`;
  return shortDate(ms);
}

function duration(ms) {
  if (ms < 60000) return `${Math.max(1, Math.round(ms / 1000))} sec`;
  if (ms < 3600000) return `${Math.round(ms / 60000)} min`;
  return `${Math.floor(ms / 3600000)} h ${Math.round((ms % 3600000) / 60000)} min`;
}

function bytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;
const oneLine = (s, max = 200) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
};
const tildify = (p) => (state.home && p && (p === state.home || p.startsWith(state.home + '/')) ? '~' + p.slice(state.home.length) : p || '');
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function api(path, params = {}) {
  const u = new URL(path, location.origin);
  for (const [k, v] of Object.entries(params)) if (v != null && v !== '') u.searchParams.set(k, v);
  const r = await fetch(u);
  const j = await r.json().catch(() => null);
  if (!r.ok) throw Object.assign(new Error(j?.error || `Request failed (${r.status})`), { status: r.status });
  return j;
}

let toastTimer;
function toast(text) {
  document.querySelector('.toast')?.remove();
  clearTimeout(toastTimer);
  const t = h('div', { class: 'toast', role: 'status', text });
  document.body.append(t);
  toastTimer = setTimeout(() => t.remove(), 1600);
}

async function copy(text, done = 'Copied') {
  try {
    await navigator.clipboard.writeText(text);
    toast(done);
  } catch {
    toast("Couldn't copy — the browser blocked clipboard access");
  }
}

function hashFor(id, turn, find) {
  const p = new URLSearchParams();
  p.set('s', id);
  if (turn != null) p.set('t', turn);
  if (find) p.set('f', find);
  return '#' + p.toString();
}

function parseHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  const t = p.get('t');
  return { s: p.get('s'), t: t != null && /^\d+$/.test(t) ? Number(t) : null, f: p.get('f') };
}

// ---- sidebar: filters, projects, sessions ------------------------------------

const kindVisible = (m) => (m.kind === 'subagent' ? state.showSub : m.duplicate ? state.showDup : true);
const baseVisible = (m) => kindVisible(m) && state.agents.has(m.agent);
const inProject = (m) => state.project == null || m.project === state.project;

function matchesQuery(m, q) {
  if (!q) return true;
  const hay = `${m.title}\n${m.firstPrompt}\n${m.projectName}\n${m.sub}\n${m.note}`.toLowerCase();
  return q.split(/\s+/).every((w) => hay.includes(w));
}

function projectList() {
  const map = new Map();
  for (const m of state.sessions) {
    if (!baseVisible(m)) continue;
    let p = map.get(m.project);
    if (!p) map.set(m.project, (p = { key: m.project, name: m.projectName, count: 0, last: 0 }));
    p.count++;
    p.last = Math.max(p.last, m.updatedAt || 0);
  }
  return [...map.values()].sort((a, b) => b.last - a.last);
}

function renderProjectButton() {
  if (state.project == null) {
    const all = projectList();
    $('project-name').textContent = 'All projects';
    $('project-path').textContent = state.loaded ? plural(all.length, 'project') : '';
  } else {
    const any = state.sessions.find((m) => m.project === state.project);
    $('project-name').textContent = any?.projectName ?? (state.project.split('/').pop() || state.project);
    $('project-path').textContent = tildify(state.project);
  }
}

let projectCursor = 0;
function renderProjectOptions() {
  const f = $('project-filter').value.trim().toLowerCase();
  const all = projectList();
  const total = all.reduce((n, p) => n + p.count, 0);
  const opts = [{ key: null, name: 'All projects', path: '', count: total }, ...all.map((p) => ({ ...p, path: tildify(p.key) }))].filter(
    (o) => !f || o.name.toLowerCase().includes(f) || o.path.toLowerCase().includes(f),
  );
  projectCursor = Math.min(projectCursor, Math.max(0, opts.length - 1));
  const list = $('project-list');
  list.replaceChildren(
    ...opts.map((o, i) =>
      h(
        'li',
        {
          class: 'project-opt' + (i === projectCursor ? ' is-cursor' : ''),
          role: 'option',
          'aria-selected': String(o.key === state.project),
          onclick: () => chooseProject(o.key),
        },
        h('span', { class: 'opt-name', text: o.name }),
        h('span', { class: 'opt-count', text: o.count.toLocaleString() }),
        o.path && h('span', { class: 'opt-path', text: o.path }),
      ),
    ),
  );
  if (!opts.length) list.append(h('li', { class: 'opt-none', text: 'No project matches that filter.' }));
  list.querySelector('.is-cursor')?.scrollIntoView({ block: 'nearest' });
  return opts;
}

function openProjects(open) {
  $('project-pop').hidden = !open;
  $('project-btn').setAttribute('aria-expanded', String(open));
  if (open) {
    $('project-filter').value = '';
    projectCursor = 0;
    renderProjectOptions();
    $('project-filter').focus();
  }
}

function chooseProject(key) {
  state.project = key;
  prefs.set('project', key);
  openProjects(false);
  $('project-btn').focus();
  renderSidebar();
  if (state.query.trim().length >= 2) runSearch();
}

function renderAgents() {
  const counts = Object.fromEntries(AGENT_ORDER.map((a) => [a, 0]));
  for (const m of state.sessions) if (kindVisible(m) && inProject(m)) counts[m.agent]++;
  $('agents').replaceChildren(
    ...AGENT_ORDER.map((a) =>
      h(
        'button',
        {
          class: `chip agent-${a}`,
          type: 'button',
          'aria-pressed': String(state.agents.has(a)),
          onclick: () => {
            if (state.agents.has(a)) state.agents.delete(a);
            else state.agents.add(a);
            prefs.set('agents', [...state.agents]);
            renderSidebar();
            if (state.query.trim().length >= 2) runSearch();
          },
        },
        h('span', { class: 'dot' }),
        AGENT_NAMES[a],
        h('span', { class: 'n', text: counts[a].toLocaleString() }),
      ),
    ),
  );
}

function sessionRow(m) {
  const where = [];
  if (state.project == null) where.push(m.projectName);
  if (m.sub) where.push(m.sub);
  if (m.kind === 'subagent') where.push(m.note || 'subagent');
  else if (m.kind === 'import') where.push('imported');
  const live = m.updatedAt && Date.now() - m.updatedAt < LIVE_WINDOW_MS;
  return h(
    'a',
    { class: 'sess' + (state.cur?.id === m.id ? ' is-active' : ''), href: hashFor(m.id), dataset: { id: m.id } },
    h('span', { class: 'sess-title', text: m.title }),
    h(
      'span',
      { class: 'sess-meta' },
      h('span', { class: `agent agent-${m.agent}`, text: AGENT_NAMES[m.agent] }),
      h('span', { class: 'sess-where', text: where.join(' / '), title: tildify(m.cwd) }),
      h('span', {
        class: 'sess-when' + (live ? ' live' : ''),
        text: live ? 'active' : relTime(m.updatedAt),
        title: m.updatedAt ? `Last activity ${fmtFull.format(m.updatedAt)}` : '',
      }),
    ),
  );
}

function markQuery(text, q) {
  const words = q.trim().split(/\s+/).filter(Boolean).map(escapeRe);
  if (!words.length) return [text];
  const re = new RegExp(`(${[escapeRe(q.trim()), ...words].join('|')})`, 'gi');
  return text.split(re).map((part, i) => (i % 2 ? h('mark', { text: part }) : part));
}

function hitsSection() {
  const frag = document.createDocumentFragment();
  const hits = state.hits;
  const q = state.query.trim();
  frag.append(h('h2', { class: 'day', text: 'In messages' }));
  if (!hits || hits.q !== q) {
    frag.append(h('div', { class: 'list-note', text: 'Searching…' }));
    return frag;
  }
  if (hits.error) {
    frag.append(h('div', { class: 'list-note', text: 'Message search failed. Check that the viewer is still running.' }));
    return frag;
  }
  if (!hits.hits.length) {
    frag.append(h('div', { class: 'list-note', text: 'No prompt or response contains that text.' }));
    return frag;
  }
  const groups = new Map();
  for (const hit of hits.hits) {
    if (!groups.has(hit.id)) groups.set(hit.id, []);
    groups.get(hit.id).push(hit);
  }
  for (const [id, list] of groups) {
    const m = state.byId.get(id);
    if (!m) continue;
    frag.append(
      h(
        'div',
        { class: 'hit-group' },
        h('a', { class: 'hit-title', href: hashFor(id, list[0].turn, q), text: m.title }),
        h(
          'div',
          { class: 'hit-sub' },
          h('span', { class: `agent agent-${m.agent}`, text: AGENT_NAMES[m.agent] }),
          state.project == null && h('span', { text: m.projectName }),
          h('span', { text: relTime(m.updatedAt) }),
        ),
        list.map((hit) =>
          h(
            'a',
            { class: `hit role-${hit.role}`, href: hashFor(id, hit.turn, q), title: hit.role === 'u' ? 'Your prompt' : 'Response' },
            markQuery(hit.snippet, q),
          ),
        ),
      ),
    );
  }
  if (hits.truncated) frag.append(h('div', { class: 'list-note', text: 'Showing the most recent matches. Add a word to narrow it down.' }));
  return frag;
}

function renderSessions() {
  const q = state.query.trim().toLowerCase();
  const list = state.sessions
    .filter((m) => baseVisible(m) && inProject(m) && matchesQuery(m, q))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const frag = document.createDocumentFragment();
  const searching = q.length >= 2;
  if (!state.loaded) {
    frag.append(h('div', { class: 'list-note', text: 'Reading session logs…' }));
  } else if (!list.length && !searching) {
    const why = !state.agents.size
      ? 'Every agent is switched off. Turn one back on above.'
      : q
        ? 'No session title matches. Type one more letter to search inside messages too.'
        : state.project != null
          ? 'No sessions in this project for the agents selected.'
          : 'No session logs found in ~/.claude, ~/.codex or ~/.gemini yet.';
    frag.append(h('div', { class: 'list-note', text: why }));
  }
  if (searching) frag.append(h('h2', { class: 'day', text: list.length ? 'Titles' : 'Titles: no match' }));
  let lastDay = null;
  for (const m of list) {
    if (!searching) {
      const day = dayLabel(m.updatedAt);
      if (day !== lastDay) {
        frag.append(h('h2', { class: 'day', text: day }));
        lastDay = day;
      }
    }
    frag.append(sessionRow(m));
  }
  if (searching) frag.append(hitsSection());
  const box = $('sessions');
  const top = box.scrollTop;
  box.replaceChildren(frag);
  box.scrollTop = top;
}

function renderSidebar() {
  renderProjectButton();
  renderAgents();
  renderSessions();
  const scope = state.sessions.filter((m) => inProject(m) && state.agents.has(m.agent));
  const nSub = scope.filter((m) => m.kind === 'subagent').length;
  const nDup = scope.filter((m) => m.duplicate).length;
  $('n-sub').textContent = nSub ? nSub.toLocaleString() : '';
  $('n-dup').textContent = nDup ? nDup.toLocaleString() : '';
  $('dup-row').hidden = !nDup && !state.showDup;
  $('show-sub').checked = state.showSub;
  $('show-dup').checked = state.showDup;
}

// ---- index polling & message search -------------------------------------------

let indexTimer;
let lastMinute = 0;
async function loadIndex() {
  clearTimeout(indexTimer);
  let delay = INDEX_POLL_MS;
  const status = $('index-status');
  try {
    const d = await api('/api/index');
    state.home = d.home;
    const minute = Math.floor(Date.now() / 60000);
    if (d.generation !== state.generation || !state.loaded || minute !== lastMinute) {
      const changed = d.generation !== state.generation || !state.loaded;
      state.generation = d.generation;
      state.sessions = d.sessions;
      state.byId = new Map(d.sessions.map((s) => [s.id, s]));
      state.loaded = true;
      lastMinute = minute;
      renderSidebar();
      if (changed && state.cur?.data) updateHeader();
    }
    status.classList.remove('is-error');
    status.textContent = d.progress.running ? `Reading logs: ${d.progress.done} of ${d.progress.total}` : '';
    if (d.progress.running) delay = 1000;
  } catch {
    status.classList.add('is-error');
    status.textContent = 'The viewer has stopped. Start it again and this page reconnects.';
    delay = 4000;
  }
  if (!document.hidden) indexTimer = setTimeout(loadIndex, delay);
}

let searchSeq = 0;
let searchTimer;
async function runSearch() {
  const q = state.query.trim();
  const seq = ++searchSeq;
  if (q.length < 2) return;
  let result;
  try {
    const r = await api('/api/search', {
      q,
      project: state.project ?? '',
      agents: [...state.agents].join(',') || 'none',
      sub: state.showSub ? 1 : 0,
      dup: state.showDup ? 1 : 0,
    });
    result = { q, ...r };
  } catch {
    result = { q, hits: [], error: true };
  }
  if (seq !== searchSeq) return;
  state.hits = result;
  renderSessions();
}

function onQueryInput() {
  state.query = $('q').value;
  clearTimeout(searchTimer);
  renderSessions();
  if (state.query.trim().length >= 2) searchTimer = setTimeout(runSearch, 200);
  else state.hits = null;
}

// ---- transcript ---------------------------------------------------------------

const isStandalone = (it) => it.t === 'event' && STANDALONE_EVENTS.has(it.kind);
const isFolded = (it) => it.t !== 'text' && !isStandalone(it);

/** Split a turn's items into visible text/events and runs of foldable work. */
function segments(items) {
  const out = [];
  let run = null;
  items.forEach((it, j) => {
    if (isFolded(it)) {
      if (!run) out.push((run = { type: 'fold', js: [] }));
      run.js.push(j);
    } else {
      run = null;
      out.push({ type: it.t === 'text' ? 'text' : 'event', j });
    }
  });
  return out;
}

function promptEl(t, i) {
  const cur = state.cur;
  if (!t.prompt) return h('div', { class: 'prompt kind-none', text: 'Before the first prompt' });
  const p = t.prompt;
  const text = p.kind === 'shell' ? `! ${p.text}` : p.text;
  const el = h('div', { class: `prompt kind-${p.kind}` });
  if (text) el.append(h('div', { class: 'prompt-text', text }));
  if (p.images) {
    el.append(
      h(
        'div',
        { class: 'prompt-imgs' },
        Array.from({ length: p.images }, (_, n) => {
          const src = `/api/image?id=${encodeURIComponent(cur.id)}&turn=${i}&n=${n}`;
          return h('a', { href: src, target: '_blank', rel: 'noopener' }, h('img', { src, loading: 'lazy', alt: `Image ${n + 1} attached to this prompt` }));
        }),
      ),
    );
  }
  const foot = h('div', { class: 'prompt-foot' });
  if (t.ts) foot.append(h('span', { text: fmtFull.format(t.ts) }));
  if (t.durationMs) foot.append(h('span', { text: `agent worked ${duration(t.durationMs)}` }));
  const lines = text.split('\n').length;
  if (lines > 16 || text.length > 1800) {
    const key = `p${i}`;
    const btn = h('button', { class: 'link-btn', type: 'button' });
    const sync = () => {
      const open = cur.openPrompts.has(key);
      el.classList.toggle('is-clamped', !open);
      btn.textContent = open ? 'Show less' : `Show all ${plural(lines, 'line')}`;
    };
    btn.addEventListener('click', () => {
      if (cur.openPrompts.has(key)) cur.openPrompts.delete(key);
      else cur.openPrompts.add(key);
      sync();
    });
    sync();
    foot.append(btn);
  }
  if (text) foot.append(h('button', { class: 'link-btn', type: 'button', text: 'Copy', onclick: () => copy(p.text, 'Prompt copied') }));
  el.append(foot);
  return el;
}

function sayEl(it) {
  return h(
    'div',
    { class: 'say' + (it.phase ? ` phase-${it.phase}` : '') },
    it.phase === 'question' && h('div', { class: 'say-label', text: 'Asked you' }),
    it.phase === 'plan' && h('div', { class: 'say-label', text: 'Proposed plan' }),
    h('button', { class: 'copy', type: 'button', text: 'Copy', onclick: () => copy(it.text, 'Response copied') }),
    h('div', { class: 'md', html: renderMarkdown(it.text) }),
  );
}

function lazyMarkdown(details, getText) {
  const body = h('div', { class: 'ev-body' });
  details.append(body);
  details.addEventListener('toggle', () => {
    if (details.open && !body.firstChild) body.append(h('div', { class: 'md', html: renderMarkdown(getText()) }));
  });
}

function eventEl(it, i, j) {
  switch (it.kind) {
    case 'compact': {
      if (!it.text) return h('div', { class: 'ev ev-divider is-plain', text: it.label });
      const d = h('details', { class: 'ev ev-divider' }, h('summary', { text: `${it.label}: show the summary` }));
      lazyMarkdown(d, () => it.text);
      return d;
    }
    case 'recap': {
      const d = h('details', { class: 'ev ev-recap' }, h('summary', { text: 'Recap written while you were away' }));
      lazyMarkdown(d, () => it.text);
      return d;
    }
    case 'interrupt':
      return h('div', { class: 'ev ev-interrupt', text: it.label });
    case 'answer':
      return h('div', { class: 'ev' }, h('div', { class: 'reply-label', text: it.label }), h('div', { class: 'reply', text: it.text }));
    default:
      return h('div', { class: 'ev ev-error' }, h('div', { text: it.label }), it.text && h('pre', { text: it.text }));
  }
}

function foldSummary(items) {
  const tools = items.filter((it) => it.t === 'tool');
  const thinks = items.filter((it) => it.t === 'thinking');
  const notes = items.filter((it) => it.t === 'event');
  const parts = [];
  if (tools.length) parts.push(plural(tools.length, 'tool call'));
  if (notes.length) parts.push(plural(notes.length, notes.every((n) => n.kind === 'notification') ? 'notification' : 'note'));
  if (!parts.length) parts.push(thinks.length > 1 ? `${thinks.length} thinking blocks` : 'Thinking');
  const tally = new Map();
  for (const t of tools) tally.set(t.name, (tally.get(t.name) || 0) + 1);
  const names = [...tally].sort((a, b) => b[1] - a[1]);
  const shown = names.slice(0, 4).map(([n, c]) => (c > 1 ? `${n} ${c}` : n));
  if (names.length > 4) shown.push(`${names.length - 4} more`);
  return { label: parts.join(', '), names: shown.join(', '), fails: tools.filter((t) => t.isError).length };
}

function buildRows(det, i, js) {
  if (det.dataset.built) return;
  det.dataset.built = '1';
  det.append(h('ul', { class: 'rows' }, js.map((j) => rowEl(i, j))));
}

function foldEl(i, js) {
  const cur = state.cur;
  const items = js.map((j) => cur.data.turns[i].items[j]);
  const s = foldSummary(items);
  const key = `${i}:${js[0]}`;
  const det = h(
    'details',
    { class: 'fold', dataset: { key } },
    h(
      'summary',
      null,
      h('span', { class: 'fold-count', text: s.label }),
      s.names && h('span', { class: 'fold-names', text: s.names }),
      s.fails > 0 && h('span', { class: 'fold-fail', text: `${s.fails} failed` }),
    ),
  );
  det.foldItems = js;
  det.addEventListener('toggle', () => {
    if (det.open) {
      buildRows(det, i, js);
      cur.openFolds.add(key);
    } else if (!state.expandAll) {
      cur.openFolds.delete(key);
    }
    queueHighlight();
  });
  if (state.expandAll || cur.openFolds.has(key)) {
    buildRows(det, i, js);
    det.open = true;
  }
  return det;
}

function rowEl(i, j) {
  const cur = state.cur;
  const it = cur.data.turns[i].items[j];
  let name;
  let sum;
  let flag = '';
  let cls = 'row';
  if (it.t === 'tool') {
    name = it.name;
    sum = it.summary;
    if (it.isError) {
      flag = 'failed';
      cls += ' is-error';
    } else if (it.pending) flag = 'no result';
    else if (it.subagent) flag = 'subagent';
  } else {
    cls += ' kind-note';
    name = it.t === 'thinking' ? 'thinking' : NOTE_NAMES[it.kind] || it.kind;
    sum = it.t === 'thinking' ? oneLine(it.text, 200) : it.label;
  }
  const body = h('div', { class: 'row-body', hidden: true });
  const head = h(
    'button',
    { class: 'row-head', type: 'button', 'aria-expanded': 'false' },
    h('span', { class: 'row-name', text: name }),
    h('span', { class: 'row-sum', text: sum }),
    h('span', { class: 'row-flag', text: flag }),
  );
  const key = `${i}:${j}`;
  const setOpen = (open) => {
    body.hidden = !open;
    head.setAttribute('aria-expanded', String(open));
    if (open) {
      cur.openRows.add(key);
      if (!body.dataset.loaded) loadRow(i, j, body);
    } else cur.openRows.delete(key);
  };
  head.addEventListener('click', () => setOpen(body.hidden));
  if (cur.openRows.has(key)) setOpen(true);
  return h('li', { class: cls }, head, body);
}

async function itemData(i, j, full) {
  const cur = state.cur;
  const key = `${i}:${j}:${full ? 1 : 0}`;
  if (cur.itemCache.has(key)) return cur.itemCache.get(key);
  const d = await api('/api/item', { id: cur.id, turn: i, item: j, full: full ? 1 : 0 });
  if (d.output != null || d.t !== 'tool') cur.itemCache.set(key, d);
  return d;
}

function inputEls(input) {
  if (typeof input === 'string') return [h('div', { class: 'io-label', text: 'Input' }), h('pre', { class: 'io', text: input })];
  if (!input || typeof input !== 'object') return [];
  const short = [];
  const out = [];
  for (const [k, v] of Object.entries(input)) {
    if (typeof v === 'string' && (v.includes('\n') || v.length > 100)) {
      out.push(h('div', { class: 'io-label', text: k }), h('pre', { class: 'io', text: v }));
    } else {
      short.push(`${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
    }
  }
  if (short.length) out.unshift(h('div', { class: 'io-label', text: 'Input' }), h('pre', { class: 'io', text: short.join('\n') }));
  return out;
}

function renderTool(body, d, i, j) {
  const it = state.cur.data.turns[i].items[j];
  const kids = [];
  if (it.subagent) {
    kids.push(h('div', { class: 'row-note' }, h('a', { href: hashFor(it.subagent), text: "Open this subagent's transcript" })));
  }
  kids.push(...inputEls(d.input));
  if (d.output != null) {
    kids.push(h('div', { class: 'io-label', text: d.isError ? 'Error' : 'Output' }));
    kids.push(h('pre', { class: 'io' + (d.isError ? ' is-error' : ''), text: d.output || '(no output)' }));
  } else {
    kids.push(h('div', { class: 'row-note', text: 'No result was recorded for this call. It may still be running, or the session ended first.' }));
  }
  if (d.truncated) {
    kids.push(
      h(
        'div',
        { class: 'io-more' },
        h('button', {
          class: 'link-btn',
          type: 'button',
          text: `Load the rest${d.outputLength ? ` (${bytes(d.outputLength)} of output)` : ''}`,
          onclick: async (e) => {
            e.target.disabled = true;
            try {
              renderTool(body, await itemData(i, j, true), i, j);
            } catch (err) {
              e.target.disabled = false;
              toast(`Couldn't load it: ${err.message}`);
            }
          },
        }),
      ),
    );
  }
  body.replaceChildren(...kids);
  queueHighlight();
}

async function loadRow(i, j, body) {
  const cur = state.cur;
  const it = cur.data.turns[i].items[j];
  if (it.t !== 'tool') {
    const text = it.text || it.label || '';
    body.replaceChildren(h('pre', { class: 'io', text }));
    if (it.more) {
      body.append(
        h(
          'div',
          { class: 'io-more' },
          h('button', {
            class: 'link-btn',
            type: 'button',
            text: 'Load the rest',
            onclick: async () => {
              try {
                const d = await itemData(i, j, true);
                body.replaceChildren(h('pre', { class: 'io', text: d.text }));
              } catch (err) {
                toast(`Couldn't load it: ${err.message}`);
              }
            },
          }),
        ),
      );
    }
    body.dataset.loaded = '1';
    return;
  }
  body.replaceChildren(h('div', { class: 'row-note', text: 'Loading…' }));
  try {
    const d = await itemData(i, j, false);
    if (state.cur !== cur) return;
    renderTool(body, d, i, j);
    body.dataset.loaded = '1';
  } catch (err) {
    body.replaceChildren(h('div', { class: 'row-note is-error', text: `Couldn't load this tool call: ${err.message}. Collapse and expand it to try again.` }));
  }
}

function fillWork(i) {
  const cur = state.cur;
  const t = cur.data.turns[i];
  const work = cur.els[i].querySelector('.work');
  const kids = [];
  for (const seg of segments(t.items)) {
    if (seg.type === 'text') kids.push(sayEl(t.items[seg.j]));
    else if (seg.type === 'event') kids.push(eventEl(t.items[seg.j], i, seg.j));
    else kids.push(foldEl(i, seg.js));
  }
  work.replaceChildren(...kids);
  cur.rendered[i] = true;
}

function turnShell(i) {
  const cur = state.cur;
  const t = cur.data.turns[i];
  const num = cur.nums[i];
  const link = h('a', {
    class: 'turn-num',
    href: hashFor(cur.id, i),
    text: num ?? '',
    title: 'Copy a link to this prompt',
    'aria-label': num ? `Prompt ${num}: copy link` : 'Copy link',
    onclick: (e) => {
      e.preventDefault();
      goTurn(i);
      copy(new URL(hashFor(cur.id, i), location.href).href, 'Link copied');
    },
  });
  return h('section', { class: 'turn', id: `t${i}` }, link, h('div', { class: 'turn-body' }, promptEl(t, i), h('div', { class: 'work' })));
}

function numberTurns(cur) {
  let n = 0;
  cur.nums = cur.data.turns.map((t) => (t.prompt ? ++n : null));
  cur.promptCount = n;
}

function renderOutline() {
  const cur = state.cur;
  const turns = cur?.data?.turns ?? [];
  $('outline-list').replaceChildren(
    ...turns.map((t, i) => {
      const kind = t.prompt ? t.prompt.kind : 'none';
      const text = t.prompt
        ? (kind === 'shell' ? '! ' : '') + (oneLine(t.prompt.text, 220) || (t.prompt.images ? 'Image' : ''))
        : 'Before the first prompt';
      return h(
        'li',
        { class: `ol-item kind-${kind}` + (i === cur.current ? ' is-current' : ''), dataset: { i } },
        h(
          'a',
          {
            class: 'ol-link',
            href: hashFor(cur.id, i),
            title: t.ts ? fmtFull.format(t.ts) : null,
            onclick: (e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
              e.preventDefault();
              goTurn(i);
              $('app').classList.remove('show-outline');
            },
          },
          h('span', { class: 'ol-num', text: cur.nums[i] ?? '' }),
          h('span', { class: 'ol-text', text }),
        ),
      );
    }),
  );
  $('outline-title').textContent = cur?.data ? plural(cur.promptCount, 'prompt') : 'Prompts';
  if (cur?.data && !turns.length) $('outline-list').append(h('li', { class: 'outline-empty', text: 'This session has no prompts yet.' }));
  applyFindToOutline();
}

function updateHeader() {
  const cur = state.cur;
  if (!cur) return;
  const m = cur.data?.meta ?? state.byId.get(cur.id);
  $('head').hidden = false;
  if (!m) {
    $('title').textContent = 'Loading…';
    $('meta').replaceChildren();
    return;
  }
  // The list knows about renames (Codex thread names) sooner than an open session does.
  const title = state.byId.get(cur.id)?.title ?? m.title;
  $('title').textContent = title;
  document.title = `${title} | Agent logs`;
  const bits = [h('span', { class: `agent agent-${m.agent}`, text: AGENT_NAMES[m.agent] })];
  if (m.project) bits.push(h('span', { text: tildify(m.project) + (m.sub ? ` (${m.sub})` : ''), title: tildify(m.cwd) }));
  if (m.note) bits.push(h('span', { text: m.note }));
  if (m.model) bits.push(h('span', { text: m.model }));
  if (m.startedAt) bits.push(h('span', { text: `started ${fmtFull.format(m.startedAt)}` }));
  if (cur.data) bits.push(h('span', { text: plural(cur.promptCount, 'prompt') }));
  if (cur.data?.parent) {
    const parent = state.byId.get(cur.data.parent);
    bits.push(h('a', { href: hashFor(cur.data.parent), text: parent ? `Parent session: ${oneLine(parent.title, 60)}` : 'Open parent session' }));
  }
  $('meta').replaceChildren(...bits);
}

function showBlank(text, isError) {
  $('blank').hidden = false;
  $('blank').classList.toggle('is-error', !!isError);
  $('blank-text').textContent = text;
  document.querySelector('.blank-hint').hidden = !!isError || text !== 'Pick a session to read it.';
  $('transcript').replaceChildren();
}

function markActiveRow(scroll) {
  for (const a of document.querySelectorAll('.sess.is-active')) a.classList.remove('is-active');
  const id = state.cur?.id;
  if (!id) return;
  const row = [...document.querySelectorAll('.sess')].find((a) => a.dataset.id === id);
  row?.classList.add('is-active');
  if (scroll) row?.scrollIntoView({ block: 'nearest' });
}

function closeSession() {
  clearTimeout(sessionTimer);
  state.cur = null;
  $('head').hidden = true;
  document.title = 'Agent logs';
  showBlank('Pick a session to read it.', false);
  renderOutline();
  markActiveRow();
}

let openSeq = 0;
async function openSession(id, turn, find) {
  const seq = ++openSeq;
  clearTimeout(sessionTimer);
  clearHighlights();
  const cur = {
    id, sig: null, data: null, els: [], strs: [], rendered: [], nums: [], promptCount: 0, current: -1,
    itemCache: new Map(), openFolds: new Set(), openRows: new Set(), openPrompts: new Set(),
    matches: [], touched: false,
  };
  state.cur = cur;
  state.expandAll = false;
  $('expand-btn').setAttribute('aria-pressed', 'false');
  $('expand-btn').textContent = 'Expand tool calls';
  state.find = find ?? '';
  $('find').value = state.find;
  updateFindCount();
  $('app').classList.remove('show-side');

  // If the session is outside the current project filter, follow it there.
  const known = state.byId.get(id);
  if (known && state.project != null && known.project !== state.project) {
    state.project = known.project;
    prefs.set('project', state.project);
    renderSidebar();
  }
  markActiveRow(true);
  updateHeader();
  showBlank('Loading the transcript…', false);
  renderOutline();
  try {
    const data = await api('/api/session', { id });
    if (seq !== openSeq) return;
    cur.data = data;
    cur.sig = data.sig;
    renderSession(turn);
  } catch (err) {
    if (seq !== openSeq) return;
    showBlank(err.status === 404 ? "This session's log file is gone. It was probably deleted or cleaned up by the agent." : `Couldn't load this session: ${err.message}`, true);
    return;
  }
  sessionTimer = setTimeout(pollSession, SESSION_POLL_MS);
}

function renderSession(targetTurn) {
  const cur = state.cur;
  const turns = cur.data.turns;
  numberTurns(cur);
  updateHeader();
  if (!turns.length) {
    showBlank('This session has no messages yet.', false);
    renderOutline();
    return;
  }
  $('blank').hidden = true;
  cur.els = turns.map((_, i) => turnShell(i));
  cur.strs = turns.map((t) => JSON.stringify(t));
  cur.rendered = turns.map(() => false);
  $('transcript').replaceChildren(...cur.els);

  // Default to the latest prompt: the response you lost is usually just above it.
  let target = targetTurn != null && turns[targetTurn] ? targetTurn : turns.length - 1;
  if (targetTurn == null) for (let i = turns.length - 1; i >= 0; i--) if (turns[i].prompt) { target = i; break; }
  cur.current = target;
  renderOutline();

  // Render bodies nearest-first in small batches so a huge session opens at once.
  const order = turns.map((_, i) => i).sort((a, b) => Math.abs(a - target) - Math.abs(b - target));
  let k = 0;
  const step = () => {
    if (state.cur !== cur) return;
    const t0 = performance.now();
    while (k < order.length && performance.now() - t0 < 12) {
      const i = order[k++];
      if (!cur.rendered[i]) fillWork(i);
    }
    if (k < order.length) {
      setTimeout(step, 0);
      return;
    }
    if (!cur.touched) cur.els[target].scrollIntoView({ block: 'start' });
    if (state.find) runFind();
  };
  fillWork(target);
  cur.els[target].scrollIntoView({ block: 'start' });
  step();
  scrollOutlineToCurrent();
}

let sessionTimer;
async function pollSession() {
  const cur = state.cur;
  clearTimeout(sessionTimer);
  if (!cur?.data) return;
  if (!document.hidden) {
    try {
      const d = await api('/api/session', { id: cur.id, sig: cur.sig });
      if (state.cur !== cur) return;
      if (!d.unchanged) applyUpdate(d);
    } catch {
      /* transient: the index poll reports a dead server */
    }
  }
  sessionTimer = setTimeout(pollSession, SESSION_POLL_MS);
}

/** Fold new log content into the open transcript without disturbing what's being read. */
function applyUpdate(d) {
  const cur = state.cur;
  const old = cur.strs;
  cur.data = d;
  cur.sig = d.sig;
  if (d.turns.length < old.length || !cur.els.length) {
    renderSession(cur.current >= 0 ? cur.current : null);
    return;
  }
  numberTurns(cur);
  const strs = d.turns.map((t) => JSON.stringify(t));
  strs.forEach((s, i) => {
    if (i < old.length && s === old[i]) return;
    for (const key of [...cur.itemCache.keys()]) if (key.startsWith(`${i}:`)) cur.itemCache.delete(key);
    const shell = turnShell(i);
    if (i < old.length) cur.els[i].replaceWith(shell);
    else $('transcript').append(shell);
    cur.els[i] = shell;
    fillWork(i);
  });
  cur.strs = strs;
  renderOutline();
  updateHeader();
  if (state.find) runFind();
}

// ---- navigation within a session ---------------------------------------------

function scrollOutlineToCurrent() {
  document.querySelector('.ol-item.is-current')?.scrollIntoView({ block: 'nearest' });
}

function setCurrent(i, fromScroll) {
  const cur = state.cur;
  if (!cur || cur.current === i) return;
  cur.current = i;
  for (const li of $('outline-list').children) li.classList.toggle('is-current', Number(li.dataset.i) === i);
  scrollOutlineToCurrent();
  updateFindCount();
  // Keep the address bar pointing at what's on screen, so a reload comes back here.
  if (fromScroll) history.replaceState(null, '', hashFor(cur.id, i, state.find || null));
}

function goTurn(i) {
  const cur = state.cur;
  const el = cur?.els[i];
  if (!el) return;
  if (!cur.rendered[i]) fillWork(i);
  cur.touched = true;
  el.scrollIntoView({ block: 'start' });
  setCurrent(i, false);
  history.replaceState(null, '', hashFor(cur.id, i, state.find || null));
}

function stepPrompt(dir) {
  const cur = state.cur;
  if (!cur?.data) return;
  for (let i = cur.current + dir; i >= 0 && i < cur.data.turns.length; i += dir) {
    if (cur.data.turns[i].prompt) return goTurn(i);
  }
}

let spyQueued = false;
function spy() {
  spyQueued = false;
  const cur = state.cur;
  if (!cur?.els.length) return;
  const y = $('scroll').scrollTop + 90;
  let lo = 0;
  let hi = cur.els.length - 1;
  let at = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cur.els[mid].offsetTop <= y) {
      at = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  setCurrent(at, true);
}

// ---- find in session ----------------------------------------------------------

function clearHighlights() {
  if (window.CSS?.highlights) CSS.highlights.delete('find');
}

let highlightQueued = false;
function queueHighlight() {
  if (highlightQueued || !state.find) return;
  highlightQueued = true;
  setTimeout(() => {
    highlightQueued = false;
    highlight();
  }, 0);
}

function highlight() {
  clearHighlights();
  const cur = state.cur;
  const q = state.find.trim().toLowerCase();
  if (!cur || q.length < 2 || !window.CSS?.highlights || typeof Highlight === 'undefined') return;
  const ranges = [];
  outer: for (const i of cur.matches) {
    const walker = document.createTreeWalker(cur.els[i], NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const text = node.nodeValue.toLowerCase();
      let at = text.indexOf(q);
      while (at !== -1) {
        const r = new Range();
        r.setStart(node, at);
        r.setEnd(node, Math.min(at + q.length, node.nodeValue.length));
        ranges.push(r);
        if (ranges.length >= 5000) break outer;
        at = text.indexOf(q, at + q.length);
      }
    }
  }
  if (ranges.length) CSS.highlights.set('find', new Highlight(...ranges));
}

function applyFindToOutline() {
  const cur = state.cur;
  const active = !!cur && state.find.trim().length >= 2;
  const hit = new Set(cur?.matches ?? []);
  for (const li of $('outline-list').children) {
    if (li.dataset.i == null) continue;
    li.classList.toggle('is-miss', active && !hit.has(Number(li.dataset.i)));
  }
}

function updateFindCount() {
  const cur = state.cur;
  const active = !!cur?.data && state.find.trim().length >= 2;
  const n = active ? cur.matches.length : 0;
  $('find-prev').disabled = $('find-next').disabled = n === 0;
  if (!active) $('find-count').textContent = '';
  else if (!n) $('find-count').textContent = 'No matches';
  else {
    const pos = cur.matches.indexOf(cur.current);
    $('find-count').textContent = pos === -1 ? plural(n, 'prompt') : `${pos + 1} of ${n}`;
  }
}

function runFind() {
  const cur = state.cur;
  if (!cur?.data) return;
  const q = state.find.trim().toLowerCase();
  cur.matches = [];
  if (q.length >= 2) {
    cur.data.turns.forEach((t, i) => {
      let hit = !!t.prompt?.text && t.prompt.text.toLowerCase().includes(q);
      const folded = new Set();
      t.items.forEach((it, j) => {
        const s = it.t === 'tool' ? `${it.name}\n${it.summary}` : it.t === 'event' ? `${it.label}\n${it.text}` : it.text;
        if (!s || !s.toLowerCase().includes(q)) return;
        hit = true;
        if (isFolded(it)) folded.add(j);
      });
      if (!hit) return;
      cur.matches.push(i);
      if (!cur.rendered[i]) fillWork(i);
      if (folded.size) {
        // Open the groups that hide a match, so it can be seen and highlighted.
        for (const det of cur.els[i].querySelectorAll('details.fold')) {
          if (!det.open && det.foldItems.some((j) => folded.has(j))) {
            buildRows(det, i, det.foldItems);
            det.open = true;
          }
        }
      }
    });
  }
  applyFindToOutline();
  updateFindCount();
  highlight();
}

function stepMatch(dir) {
  const cur = state.cur;
  if (!cur?.matches.length) return;
  const m = cur.matches;
  let next = dir > 0 ? m.find((i) => i > cur.current) : [...m].reverse().find((i) => i < cur.current);
  if (next === undefined) next = dir > 0 ? m[0] : m[m.length - 1];
  goTurn(next);
}

function setExpandAll(on) {
  const cur = state.cur;
  state.expandAll = on;
  $('expand-btn').setAttribute('aria-pressed', String(on));
  $('expand-btn').textContent = on ? 'Collapse tool calls' : 'Expand tool calls';
  if (!cur?.data) return;
  if (!on) cur.openFolds.clear();
  // Keep the turn being read in place while everything around it changes height.
  const anchor = cur.els[cur.current];
  const before = anchor?.getBoundingClientRect().top;
  cur.els.forEach((el, i) => {
    for (const det of el.querySelectorAll('details.fold')) {
      if (on) buildRows(det, i, det.foldItems);
      det.open = on;
    }
  });
  if (anchor) $('scroll').scrollTop += anchor.getBoundingClientRect().top - before;
}

// ---- routing & wiring ---------------------------------------------------------

async function route() {
  const { s, t, f } = parseHash();
  if (!s) {
    closeSession();
    return;
  }
  if (state.cur?.id === s && state.cur.data) {
    if (f != null && f !== state.find) {
      state.find = f;
      $('find').value = f;
      runFind();
    }
    if (t != null) goTurn(t);
    return;
  }
  await openSession(s, t, f);
}

function applyTheme(mode) {
  if (mode === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = mode;
  $('theme-btn').textContent = `Theme: ${mode}`;
}

function wire() {
  $('project-btn').addEventListener('click', () => openProjects($('project-pop').hidden));
  $('project-filter').addEventListener('input', () => {
    projectCursor = 0;
    renderProjectOptions();
  });
  $('project-filter').addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = $('project-list').querySelectorAll('.project-opt').length;
      projectCursor = Math.max(0, Math.min(n - 1, projectCursor + (e.key === 'ArrowDown' ? 1 : -1)));
      renderProjectOptions();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const opts = renderProjectOptions();
      if (opts[projectCursor]) chooseProject(opts[projectCursor].key);
    } else if (e.key === 'Escape') {
      openProjects(false);
      $('project-btn').focus();
    }
  });
  document.addEventListener('mousedown', (e) => {
    if (!$('project-pop').hidden && !e.target.closest('.picker')) openProjects(false);
  });

  $('q').addEventListener('input', onQueryInput);
  $('show-sub').addEventListener('change', (e) => {
    state.showSub = e.target.checked;
    prefs.set('showSub', state.showSub);
    renderSidebar();
    if (state.query.trim().length >= 2) runSearch();
  });
  $('show-dup').addEventListener('change', (e) => {
    state.showDup = e.target.checked;
    prefs.set('showDup', state.showDup);
    renderSidebar();
    if (state.query.trim().length >= 2) runSearch();
  });

  let theme = prefs.get('theme', 'auto');
  applyTheme(theme);
  $('theme-btn').addEventListener('click', () => {
    theme = { auto: 'light', light: 'dark', dark: 'auto' }[theme];
    prefs.set('theme', theme);
    applyTheme(theme);
  });

  let findTimer;
  $('find').addEventListener('input', () => {
    state.find = $('find').value;
    clearTimeout(findTimer);
    findTimer = setTimeout(runFind, 140);
  });
  $('find').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      clearTimeout(findTimer);
      runFind();
      stepMatch(e.shiftKey ? -1 : 1);
    } else if (e.key === 'Escape' && $('find').value) {
      $('find').value = '';
      state.find = '';
      runFind();
    }
  });
  $('find-next').addEventListener('click', () => stepMatch(1));
  $('find-prev').addEventListener('click', () => stepMatch(-1));

  $('expand-btn').addEventListener('click', () => setExpandAll(!state.expandAll));
  $('copy-path').addEventListener('click', () => {
    const file = state.cur?.data?.meta?.file ?? state.byId.get(state.cur?.id)?.file;
    if (file) copy(file, 'Log path copied');
  });
  $('go-first').addEventListener('click', () => goTurn(0));
  $('go-last').addEventListener('click', () => {
    const n = state.cur?.data?.turns.length;
    if (n) goTurn(n - 1);
  });

  const app = $('app');
  $('side-toggle').addEventListener('click', () => app.classList.toggle('show-side'));
  $('side-toggle-blank').addEventListener('click', () => app.classList.toggle('show-side'));
  $('outline-toggle').addEventListener('click', () => app.classList.toggle('show-outline'));
  app.addEventListener('click', (e) => {
    if (e.target === app) app.classList.remove('show-side', 'show-outline');
  });

  const scroller = $('scroll');
  scroller.addEventListener(
    'scroll',
    () => {
      if (!spyQueued) {
        spyQueued = true;
        requestAnimationFrame(spy);
      }
    },
    { passive: true },
  );
  for (const ev of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
    scroller.addEventListener(
      ev,
      () => {
        if (state.cur) state.cur.touched = true;
      },
      { passive: true },
    );
  }
  $('transcript').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-copy="code"]');
    if (btn) copy(btn.closest('.code').querySelector('pre').textContent, 'Code copied');
  });

  document.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable;
    if (e.key === 'Escape') {
      app.classList.remove('show-side', 'show-outline');
      if (!$('project-pop').hidden) openProjects(false);
      return;
    }
    if (typing) return;
    if (e.key === '/') {
      e.preventDefault();
      app.classList.add('show-side');
      $('q').focus();
    } else if (e.key === 'f' && state.cur) {
      e.preventDefault();
      $('find').focus();
    } else if (e.key === 'j' || e.key === 'n') stepPrompt(1);
    else if (e.key === 'k' || e.key === 'p') stepPrompt(-1);
  });

  window.addEventListener('hashchange', route);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    loadIndex();
    if (state.cur?.data) pollSession();
  });
}

// The server stops itself once no tab is left open. This socket is how it
// knows this one is; nothing is ever sent over it. If the server goes away the
// page keeps trying, so it comes back to life when the viewer is restarted.
let serverUp = true;
function holdOpen() {
  const ws = new WebSocket(`ws://${location.host}/api/alive`);
  ws.addEventListener('open', () => {
    if (serverUp) return;
    serverUp = true;
    loadIndex();
  });
  ws.addEventListener('close', () => {
    setTimeout(holdOpen, 2000);
    if (!serverUp) return;
    serverUp = false;
    loadIndex(); // shows "stopped" now rather than at the next poll
  });
}
holdOpen();

wire();
renderSidebar();
renderOutline();
await loadIndex();
await route();
