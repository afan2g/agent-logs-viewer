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

test('math: a display formula spread over lines is one formula', () => {
  const html = renderMarkdown('So:\n\n\\[\n\\text{Total cost}\n=\n\\text{Fixed cost}\n+\n\\alpha\\,x\n- \\beta\\,y\n\\]\n\nThen more.');
  assert.equal((html.match(/<math display="block">/g) || []).length, 1);
  assert.match(html, /<p>So:<\/p>\n<div class="math-block"><math display="block"><mtext>Total cost<\/mtext><mo>=<\/mo>/);
  assert.match(html, /<p>Then more.<\/p>/);
  assert.ok(!/<ul>|<h\d>|\\/.test(html), html);
});

test('math: display forms', () => {
  assert.match(renderMarkdown('$$\nE = mc^2\n$$'), /^<div class="math-block"><math display="block"><mi>E<\/mi>/);
  assert.match(renderMarkdown('\\[ a + b \\]'), /^<div class="math-block"><math display="block">/);
  assert.match(renderMarkdown('$$x^2$$.'), /^<div class="math-block"><math display="block"><msup>/);
  // Straight after a paragraph line, with no blank line between.
  assert.match(renderMarkdown('Thus:\n\\[\nx = 1\n\\]\nand so on'), /<p>Thus:<\/p>\n<div class="math-block">.*<\/div>\n<p>and so on<\/p>/);
  // Inside a sentence.
  assert.match(renderMarkdown('we get \\[ x = 1 \\] here'), /<p>we get <span class="math-block"><math display="block">.*<\/span> here<\/p>/);
  assert.match(renderMarkdown('\\begin{align}\na &= b \\\\\nc &= d\n\\end{align}'), /^<div class="math-block"><math display="block"><mtable class="tex-aligned" displaystyle="true">/);
  assert.match(renderMarkdown('- step:\n  \\[\n  x = 1\n  \\]\n- next'), /<li>step:\n<div class="math-block"><math display="block">.*<\/li>\n<li>next<\/li>/);
});

test('math: inline forms', () => {
  assert.match(renderMarkdown('\\(\\alpha\\) controls it'), /<p><math><mi>α<\/mi><\/math> controls it<\/p>/);
  assert.match(renderMarkdown('fit is $R^2$, with $\\|v\\| \\ge 2\\text{m}$.'), /fit is <math><msup><mi>R<\/mi><mn>2<\/mn><\/msup><\/math>, with <math><mo stretchy="false">‖<\/mo>/);
  assert.match(renderMarkdown('where $x$ is small'), /where <math><mi>x<\/mi><\/math> is small/);
  // Underscores and stars inside a formula are not emphasis.
  const html = renderMarkdown('so $a_i * b_j * c_k$ and *really* so');
  assert.equal((html.match(/<em>/g) || []).length, 1);
  assert.match(html, /<msub><mi>a<\/mi><mi>i<\/mi><\/msub><mo>∗<\/mo>/);
});

test('math: money, shell variables and escaped brackets are left alone', () => {
  for (const src of [
    'costs $5 to $10 a month', 'between $5-$10', 'a $20/mo plan vs. a $25/mo plan', '$3, $4, and $5', 'set $HOME and $PATH', 'use "$HOME"/bin and "$PATH"',
    'US$5,000 and then $6', 'paid \\$5 and \\$10', 'run $(pwd) then $(ls)', 'only one $ here',
  ]) {
    assert.ok(!renderMarkdown(src).includes('<math'), src);
  }
  assert.equal(renderMarkdown('paid \\$5 and \\$10'), '<p>paid $5 and $10</p>\n');
  assert.equal(renderMarkdown('see \\[1\\] and \\[sic\\] and \\[x\\]'), '<p>see [1] and [sic] and [x]</p>\n');
  assert.equal(renderMarkdown('\\[1\\] Smith 2020'), '<p>[1] Smith 2020</p>\n');
  assert.equal(renderMarkdown('\\(see below\\)'), '<p>(see below)</p>\n');
  assert.equal(renderMarkdown('$$ is the shell PID'), '<p>$$ is the shell PID</p>\n');
});

test('math: code is never math', () => {
  assert.ok(!renderMarkdown('`$x^2$` and ``\\(y\\)``').includes('<math'));
  assert.ok(!renderMarkdown('```\n$$\nx^2\n$$\n\\[ y \\]\n```').includes('<math'));
  assert.match(renderMarkdown('$a `b` c$'), /<code>b<\/code>/);
});
