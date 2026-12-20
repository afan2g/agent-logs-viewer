// A small Markdown renderer for agent responses.
//
// Safe by construction: every piece of source text is HTML-escaped before it
// reaches the output, and the only markup emitted is the fixed set of tags
// written in this file. Raw HTML in the source is shown literally. Links are
// only made clickable for http(s) and mailto. Formulas go through tex.js, which
// follows the same rule.

import { texToMathML } from './tex.js';

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ESC[c]);

const MAX_DEPTH = 12;
const LIST_RE = /^(\s*)([-*+]|\d{1,9}[.)])(?:\s+(.*)|\s*)$/;
const FENCE_RE = /^(\s*)(`{3,}|~{3,})\s*([^\s`]*)/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const HR_RE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

// LaTeX as agents write it: \( … \) and $ … $ inside a sentence, \[ … \] and
// $$ … $$ on lines of their own.
const MATH_OPEN_RE = /^\s*(\\\[|\$\$)/;
const MATH_ENV_RE = /^\s*\\begin\{((?:equation|align|gather|multline|eqnarray|alignat|flalign)\*?)\}/;
const MATH_INLINE_RE = /\\\[([\s\S]+?)\\\]|\$\$([\s\S]+?)\$\$|\\\(([\s\S]+?)\\\)|(?<![\w$\\])\$(?![\s$])([^$\n]+?)(?<![\s\\])\$(?![\w$])/g;
const MATH_MAX_LINES = 200;

// Dollar signs and escaped brackets are also ordinary punctuation ("$5 to
// $10", "\[1\]"), so inside a sentence a formula has to look like one.
const isProse = (tex) => /[A-Za-z]{2,}\s+[A-Za-z]{2,}/.test(tex) && !/[\\^_{}]/.test(tex);
const hasMathSign = (tex) => /[\\^_=+<>]/.test(tex);

/** A formula that starts at lines[i] and has those lines to itself: { tex, next }, or null. */
function mathBlock(lines, i) {
  const open = MATH_OPEN_RE.exec(lines[i]);
  const env = open ? null : MATH_ENV_RE.exec(lines[i]);
  if (!open && !env) return null;
  const close = env ? `\\end{${env[1]}}` : open[1] === '$$' ? '$$' : '\\]';
  let body = '';
  for (let k = i; k < lines.length && k - i < MATH_MAX_LINES; k++) {
    const line = k === i && open ? lines[k].slice(open[0].length) : lines[k];
    if (k > i && !line.trim()) return null; // a formula has no blank lines
    const at = line.indexOf(close, k === i && env ? env[0].length : 0);
    if (at === -1) {
      body += line + '\n';
      continue;
    }
    // Anything but closing punctuation after it means this is a sentence, not a formula.
    const rest = line.slice(at + close.length).trim();
    if (rest && !/^[.,;:]$/.test(rest)) return null;
    const tex = (body + line.slice(0, at) + (env ? close : '')).trim();
    return tex ? { tex, next: k + 1 } : null;
  }
  return null;
}

const indentOf = (line) => {
  let n = 0;
  for (const ch of line) {
    if (ch === ' ') n++;
    else if (ch === '\t') n += 4;
    else break;
  }
  return n;
};

function safeHref(url) {
  const u = url.trim();
  return /^(https?:\/\/|mailto:)/i.test(u) ? u : null;
}

// ---- inline ----------------------------------------------------------------

function inlinePass(src, stash, links) {
  const keep = (html) => `\u0000${stash.push(html) - 1}\u0000`;
  let s = src;

  // Code spans first: nothing inside them is markup.
  s = s.replace(/(`+)(?!`)([\s\S]*?[^`])\1(?!`)/g, (_, _t, code) => keep(`<code>${esc(code.replace(/\n/g, ' '))}</code>`));
  // Math next, ahead of the backslash escapes that would eat \( and \_.
  s = s.replace(MATH_INLINE_RE, (all, bracket, dollars, paren, dollar) => {
    const tex = bracket ?? dollars ?? paren ?? dollar;
    if (tex.includes('\u0000') || !tex.trim()) return all;
    if (bracket !== undefined ? !hasMathSign(tex) : dollars === undefined && isProse(tex)) return all;
    const display = bracket !== undefined || dollars !== undefined;
    const html = texToMathML(tex, display);
    return keep(display ? `<span class="math-block">${html}</span>` : html);
  });
  s = s.replace(/\\([\\`*_{}[\]()#+\-.!~|>$])/g, (_, ch) => keep(esc(ch)));

  if (links) {
    s = s.replace(/(!?)\[((?:[^[\]\\]|\\.)*)\]\(\s*<?([^\s)>]+)>?(?:\s+"[^"]*")?\s*\)/g, (_, bang, label, url) => {
      const inner = inlinePass(label || (bang ? 'image' : url), stash, false);
      const href = safeHref(url);
      if (href) return keep(`<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${inner}</a>`);
      // file:// and relative targets can't be opened from here; keep the path visible on hover.
      return keep(`<span class="ref" title="${esc(url)}">${inner}</span>`);
    });
    s = s.replace(/\bhttps?:\/\/[^\s<>\u0000]+/g, (raw) => {
      let url = raw;
      let tail = '';
      for (;;) {
        const last = url.at(-1);
        const unbalanced = last === ')' && (url.match(/\(/g) || []).length < (url.match(/\)/g) || []).length;
        if (/[.,;:!?'"*_]/.test(last) || unbalanced) {
          tail = last + tail;
          url = url.slice(0, -1);
        } else break;
      }
      return keep(`<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(url)}</a>`) + tail;
    });
  }

  s = esc(s);
  s = s.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^\w])__(?=\S)([\s\S]*?\S)__(?!\w)/g, '$1<strong>$2</strong>');
  s = s.replace(/(^|[^*])\*(?=[^\s*])([^*]*?[^\s*]|[^\s*])\*(?!\*)/g, '$1<em>$2</em>');
  s = s.replace(/(^|[^\w])_(?=[^\s_])([^_]*?[^\s_]|[^\s_])_(?!\w)/g, '$1<em>$2</em>');
  s = s.replace(/~~(?=\S)([\s\S]*?\S)~~/g, '<del>$1</del>');
  return s.replace(/\n/g, '<br>\n');
}

function inline(src) {
  const stash = [];
  let s = inlinePass(src, stash, true);
  // Stashed fragments can contain further placeholders (code inside a link).
  for (let i = 0; i < 6 && s.includes('\u0000'); i++) s = s.replace(/\u0000(\d+)\u0000/g, (_, n) => stash[n] ?? '');
  return s;
}

// ---- blocks ----------------------------------------------------------------

function splitRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '';
  let inCode = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && s[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (ch === '`') {
      inCode = !inCode;
      cur += ch;
    } else if (ch === '|' && !inCode) {
      cells.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function isBlockStart(lines, i) {
  const line = lines[i];
  const next = lines[i + 1];
  return (
    FENCE_RE.test(line) || HEADING_RE.test(line) || HR_RE.test(line) || /^\s{0,3}>/.test(line) ||
    (LIST_RE.test(line) && LIST_RE.exec(line)[3] !== undefined) ||
    (line.includes('|') && next !== undefined && TABLE_SEP_RE.test(next) && next.includes('-')) ||
    mathBlock(lines, i) !== null
  );
}

function renderList(lines, start, depth) {
  const first = LIST_RE.exec(lines[start]);
  const base = indentOf(first[1]);
  const ordered = /\d/.test(first[2]);
  const items = [];
  let i = start;
  const sibling = (l) => {
    const m = l !== undefined && LIST_RE.exec(l);
    return m && indentOf(m[1]) <= base + 1 && indentOf(m[1]) >= base - 1 && /\d/.test(m[2]) === ordered ? m : null;
  };
  while (i < lines.length) {
    // Items separated by blank lines are still one list.
    let k = i;
    while (k < lines.length && !lines[k].trim()) k++;
    if (k !== i) {
      if (!items.length || !sibling(lines[k])) break;
      i = k;
    }
    const m = sibling(lines[i]);
    if (!m) break;
    const contentIndent = indentOf(m[1]) + m[2].length + 1;
    const content = [m[3] ?? ''];
    i++;
    while (i < lines.length) {
      const l = lines[i];
      if (!l.trim()) {
        // A blank line stays in the item only if indented content follows.
        let k = i + 1;
        while (k < lines.length && !lines[k].trim()) k++;
        if (k < lines.length && indentOf(lines[k]) > base + 1) {
          content.push('');
          i++;
          continue;
        }
        break;
      }
      const ind = indentOf(l);
      if (ind > base + 1) {
        content.push(l.slice(Math.min(l.length - l.trimStart().length, contentIndent)));
        i++;
      } else if (LIST_RE.test(l) || isBlockStart(lines, i)) {
        break;
      } else {
        content.push(l.trim()); // lazy continuation of the item's paragraph
        i++;
      }
    }
    items.push(content.join('\n'));
  }
  const html = items
    .map((src) => {
      let task = '';
      const t = /^\[([ xX])\]\s+/.exec(src);
      if (t) {
        task = `<span class="task">${t[1] === ' ' ? '☐' : '☑'}</span> `;
        src = src.slice(t[0].length);
      }
      let body = renderBlocks(src, depth + 1);
      // In a tight item (no blank line inside it) the leading text sits
      // directly in the <li>, so a nested list or code block hugs it.
      if (!src.includes('\n\n')) body = body.replace(/^<p>([\s\S]*?)<\/p>\n/, '$1\n');
      if (body.startsWith('<p>')) body = body.replace('<p>', `<p>${task}`);
      else body = task + body;
      return `<li>${body.trimEnd()}</li>`;
    })
    .join('\n');
  const startAttr = ordered && parseInt(first[2], 10) !== 1 ? ` start="${parseInt(first[2], 10)}"` : '';
  return { html: ordered ? `<ol${startAttr}>\n${html}\n</ol>\n` : `<ul>\n${html}\n</ul>\n`, next: i };
}

function renderBlocks(src, depth) {
  if (depth > MAX_DEPTH) return `<p>${esc(src)}</p>\n`;
  const lines = src.split('\n');
  let out = '';
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }

    const fence = FENCE_RE.exec(line);
    if (fence) {
      const [, lead, mark, lang] = fence;
      const strip = lead.length;
      const body = [];
      i++;
      while (i < lines.length) {
        const l = lines[i];
        const close = l.trim();
        if (close.startsWith(mark[0].repeat(mark.length)) && /^(`+|~+)$/.test(close)) {
          i++;
          break;
        }
        body.push(l.slice(Math.min(strip, l.length - l.trimStart().length)));
        i++;
      }
      const label = lang ? ` data-lang="${esc(lang.slice(0, 24))}"` : '';
      out += `<div class="code"${label}><button type="button" class="copy" data-copy="code">Copy</button><pre><code>${esc(body.join('\n'))}</code></pre></div>\n`;
      continue;
    }

    // Before the rest: inside a formula a lone "=", "+" or "- x" line is not Markdown.
    const math = mathBlock(lines, i);
    if (math) {
      out += `<div class="math-block">${texToMathML(math.tex, true)}</div>\n`;
      i = math.next;
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      const n = heading[1].length;
      out += `<h${n}>${inline(heading[2])}</h${n}>\n`;
      i++;
      continue;
    }

    if (HR_RE.test(line)) {
      out += '<hr>\n';
      i++;
      continue;
    }

    if (/^\s{0,3}>/.test(line)) {
      const quote = [];
      while (i < lines.length && lines[i].trim() && (/^\s{0,3}>/.test(lines[i]) || !isBlockStart(lines, i))) {
        quote.push(lines[i].replace(/^\s{0,3}>\s?/, ''));
        i++;
      }
      out += `<blockquote>\n${renderBlocks(quote.join('\n'), depth + 1)}</blockquote>\n`;
      continue;
    }

    if (line.includes('|') && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1]) && lines[i + 1].includes('-')) {
      const head = splitRow(line);
      const align = splitRow(lines[i + 1]).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'c' : c.endsWith(':') ? 'r' : ''));
      const cls = (k) => (align[k] ? ` class="al-${align[k]}"` : '');
      i += 2;
      let rows = '';
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        const cells = splitRow(lines[i]);
        rows += '<tr>' + head.map((_, k) => `<td${cls(k)}>${inline(cells[k] ?? '')}</td>`).join('') + '</tr>\n';
        i++;
      }
      out += `<div class="table"><table>\n<thead><tr>${head.map((c, k) => `<th${cls(k)}>${inline(c)}</th>`).join('')}</tr></thead>\n<tbody>\n${rows}</tbody>\n</table></div>\n`;
      continue;
    }

    const li = LIST_RE.exec(line);
    if (li && li[3] !== undefined) {
      const r = renderList(lines, i, depth);
      out += r.html;
      i = r.next;
      continue;
    }

    const para = [line.trim()];
    i++;
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines, i)) {
      para.push(lines[i].trim());
      i++;
    }
    out += `<p>${inline(para.join('\n'))}</p>\n`;
  }
  return out;
}

export function renderMarkdown(src) {
  return renderBlocks(String(src ?? '').replace(/\u0000/g, '').replace(/\r\n?/g, '\n'), 0);
}
