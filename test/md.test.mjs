import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderMarkdown } from '../public/md.js';

test('raw HTML in the source is escaped, never emitted', () => {
  const html = renderMarkdown('hi <script>alert(1)</script> <img src=x onerror=alert(1)>\n\n<b onclick="x()">b</b>');
  assert.ok(!/<script|<img|<b /i.test(html));
  assert.match(html, /&lt;script&gt;/);
});

test('only http(s) and mailto links become clickable', () => {
  const html = renderMarkdown('[a](https://example.com/x?y=1&z=2) [b](javascript:alert(1)) [c](file:///etc/passwd) [d](data:text/html,x)');
  assert.match(html, /<a href="https:\/\/example\.com\/x\?y=1&amp;z=2" target="_blank" rel="noopener noreferrer">a<\/a>/);
  assert.equal((html.match(/<a /g) || []).length, 1);
  assert.match(html, /<span class="ref" title="file:\/\/\/etc\/passwd">c<\/span>/);
  assert.ok(!html.includes('href="javascript'));
});

test('attribute values cannot be broken out of', () => {
  const html = renderMarkdown('[x](https://e.com/"onmouseover="alert(1))');
  assert.ok(!/"onmouseover="/.test(html));
  const lang = renderMarkdown('```"><svg/onload=1>\ncode\n```');
  assert.ok(!lang.includes('<svg'));
});

test('a forged placeholder in the source cannot inject markup', () => {
  const html = renderMarkdown('`a` \u00000\u0000 \u00001\u0000 <i>');
  assert.ok(!html.includes('\u0000'));
  assert.ok(!html.includes('<i>'));
});

test('fenced code keeps its text verbatim and unformatted', () => {
  const html = renderMarkdown('```js\nconst a = "<b>" && **x**;\n```');
  assert.match(html, /data-lang="js"/);
  assert.match(html, /<code>const a = &quot;&lt;b&gt;&quot; &amp;&amp; \*\*x\*\*;<\/code>/);
});

test('an unterminated fence still renders as code', () => {
  assert.match(renderMarkdown('```\nstill code'), /<pre><code>still code<\/code><\/pre>/);
});

test('inline formatting', () => {
  const html = renderMarkdown('**bold** and *it* and `co_de*x*` and snake_case_name and ~~gone~~');
  assert.match(html, /<strong>bold<\/strong>/);
  assert.match(html, /<em>it<\/em>/);
  assert.match(html, /<code>co_de\*x\*<\/code>/);
  assert.match(html, /snake_case_name/);
  assert.match(html, /<del>gone<\/del>/);
});

test('bare URLs are linked without trailing punctuation', () => {
  const html = renderMarkdown('see https://example.com/a_b(c). Then (https://example.org/x).');
  assert.match(html, /<a href="https:\/\/example\.com\/a_b\(c\)"/);
  assert.match(html, /<a href="https:\/\/example\.org\/x"[^>]*>https:\/\/example\.org\/x<\/a>\)\./);
});

test('lists: nested, loose, ordered start, tasks', () => {
  const html = renderMarkdown('- one\n  - inner\n- two\n\n- three\n\n3. c\n4. d\n\n- [x] done\n- [ ] todo');
  assert.equal((html.match(/<ul>/g) || []).length, 3); // outer, nested, task list
  assert.match(html, /<li>one\s*<ul>\s*<li>inner<\/li>\s*<\/ul>\s*<\/li>/);
  assert.match(html, /<li>three<\/li>/);
  assert.match(html, /<ol start="3">/);
  assert.match(html, /☑<\/span> done/);
});

test('a list item can hold a code block', () => {
  const html = renderMarkdown('1. run:\n   ```sh\n   make test\n   ```\n2. done');
  assert.match(html, /<li>run:\s*<div class="code" data-lang="sh">[\s\S]*make test[\s\S]*<\/li>\s*<li>done<\/li>/);
});

test('tables with alignment and pipes inside code', () => {
  const html = renderMarkdown('| a | b |\n|:--|--:|\n| `x|y` | 2 |\n\nafter');
  assert.match(html, /<th>a<\/th><th class="al-r">b<\/th>/);
  assert.match(html, /<td><code>x\|y<\/code><\/td><td class="al-r">2<\/td>/);
  assert.match(html, /<p>after<\/p>/);
});

test('headings, quotes, rules, hard line breaks', () => {
  const html = renderMarkdown('## Title\n> quoted\n> more\n\n---\nline one\nline two');
  assert.match(html, /<h2>Title<\/h2>/);
  assert.match(html, /<blockquote>\s*<p>quoted<br>\s*more<\/p>\s*<\/blockquote>/);
  assert.match(html, /<hr>/);
  assert.match(html, /line one<br>\s*line two/);
});

test('pathological input finishes quickly', () => {
  const t0 = Date.now();
  renderMarkdown('**a '.repeat(20000) + '\n' + '- '.repeat(5000) + '\n' + '['.repeat(20000));
  renderMarkdown(Array.from({ length: 400 }, (_, i) => ' '.repeat(i * 2) + '- x').join('\n'));
  assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0}ms`);
});
