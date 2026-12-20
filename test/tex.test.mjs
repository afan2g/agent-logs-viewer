import assert from 'node:assert/strict';
import { test } from 'node:test';
import { texToMathML } from '../public/tex.js';

const inner = (tex, display) => texToMathML(tex, display).replace(/^<math[^>]*>|<\/math>$/g, '');

test('text, Greek, thin spaces and a minus sign', () => {
  const html = texToMathML('\\text{Total cost} = \\text{Fixed cost} + \\alpha\\,\\text{Units made} - \\beta\\,\\text{Discount}', true);
  assert.match(html, /^<math display="block">/);
  assert.match(html, /<mtext>Total cost<\/mtext><mo>=<\/mo><mtext>Fixed cost<\/mtext><mo>\+<\/mo><mi>α<\/mi><mspace width="0.167em"\/><mtext>Units made<\/mtext><mo>−<\/mo><mi>β<\/mi>/);
  assert.ok(!html.includes('\\'));
});

test('scripts, fractions and roots', () => {
  assert.equal(inner('R^2'), '<msup><mi>R</mi><mn>2</mn></msup>');
  assert.equal(inner('x_i^{2}'), '<msubsup><mi>x</mi><mi>i</mi><mn>2</mn></msubsup>');
  assert.equal(inner('m_{t+1}'), '<msub><mi>m</mi><mrow><mi>t</mi><mo>+</mo><mn>1</mn></mrow></msub>');
  assert.equal(inner('\\frac{a}{b}'), '<mfrac><mi>a</mi><mi>b</mi></mfrac>');
  assert.equal(inner('\\frac12'), '<mfrac><mn>1</mn><mn>2</mn></mfrac>');
  assert.equal(inner('\\sqrt{x}'), '<msqrt><mi>x</mi></msqrt>');
  assert.equal(inner('\\sqrt[3]{x}'), '<mroot><mi>x</mi><mn>3</mn></mroot>');
  assert.match(inner("f'(x)"), /<msup><mi>f<\/mi><mo[^>]*>′<\/mo><\/msup>/);
  assert.equal(inner('0.857'), '<mn>0.857</mn>');
});

test('a minus is a sign after an operator or bracket, a subtraction otherwise', () => {
  assert.equal(inner('-x'), '<mo form="prefix">−</mo><mi>x</mi>');
  assert.match(inner('a = -b'), /<mo>=<\/mo><mo form="prefix">−<\/mo>/);
  assert.match(inner('a - b'), /<mi>a<\/mi><mo>−<\/mo><mi>b<\/mi>/);
  assert.match(inner('(-1)^n'), /<mo stretchy="false">\(<\/mo><mo form="prefix">−<\/mo>/);
});

test('sums take limits; function names get a thin gap', () => {
  assert.equal(inner('\\sum_{i=1}^{n} x_i'), '<munderover><mo>∑</mo><mrow><mi>i</mi><mo>=</mo><mn>1</mn></mrow><mi>n</mi></munderover><msub><mi>x</mi><mi>i</mi></msub>');
  assert.equal(inner('\\int_0^1'), '<msubsup><mo>∫</mo><mn>0</mn><mn>1</mn></msubsup>');
  assert.match(inner('\\max_{a} Q'), /^<munder><mo movablelimits="true"[^>]*>max<\/mo><mi>a<\/mi><\/munder><mspace width="0.167em"\/><mi>Q<\/mi>$/);
  assert.equal(inner('2\\log x'), '<mn>2</mn><mspace width="0.167em"/><mi>log</mi><mspace width="0.167em"/><mi>x</mi>');
  assert.equal(inner('\\log(x)'), '<mi>log</mi><mo stretchy="false">(</mo><mi>x</mi><mo stretchy="false">)</mo>');
  assert.match(inner('\\operatorname{Var}(X)'), /^<mi mathvariant="normal">Var<\/mi><mo/);
});

test('delimiters: \\left...\\right stretch, plain ones do not', () => {
  const html = inner('P(\\text{rain})\\left[ E(x \\mid y) - c \\right]');
  assert.match(html, /<mrow><mo fence="true" stretchy="true" form="prefix">\[<\/mo>.*<mo fence="true" stretchy="true" form="postfix">\]<\/mo><\/mrow>$/);
  assert.match(html, /^<mi>P<\/mi><mo stretchy="false">\(<\/mo>/);
  assert.equal(inner('\\left. x \\right|'), '<mrow><mi>x</mi><mo fence="true" stretchy="true" form="postfix">|</mo></mrow>');
  assert.match(inner('\\|v\\| \\ge 2\\text{m}'), /^<mo stretchy="false">‖<\/mo><mi>v<\/mi><mo stretchy="false">‖<\/mo><mo>≥<\/mo><mn>2<\/mn><mtext>m<\/mtext>$/);
  assert.match(inner('\\bigl( x \\bigr)'), /minsize="1.2em"/);
});

test('accents and braces with a label', () => {
  assert.equal(inner('\\hat{y}'), '<mover accent="true"><mi>y</mi><mo stretchy="false">^</mo></mover>');
  assert.match(inner('\\overline{x y}'), /<mover accent="true"><mrow>.*<\/mrow><mo stretchy="true">‾<\/mo><\/mover>/);
  assert.equal(inner('\\underbrace{a+b}_{\\text{sum}}'), '<munder><munder><mrow><mi>a</mi><mo>+</mo><mi>b</mi></mrow><mo stretchy="true">⏟</mo></munder><mtext>sum</mtext></munder>');
});

test('fonts', () => {
  assert.equal(inner('\\mathbb{R}^n'), '<msup><mi mathvariant="normal">ℝ</mi><mi>n</mi></msup>');
  assert.equal(inner('\\mathcal{L}'), '<mi mathvariant="normal">ℒ</mi>');
  assert.equal(inner('\\mathcal{N}'), `<mi mathvariant="normal">${String.fromCodePoint(0x1d4a9)}</mi>`);
  assert.equal(inner('\\mathrm{Var}'), '<mi mathvariant="normal">Var</mi>');
  assert.equal(inner('\\mathbf{w}'), '<mrow class="tex-b"><mi mathvariant="normal">w</mi></mrow>');
  assert.equal(inner('\\boldsymbol{\\theta}'), '<mrow class="tex-b"><mi>θ</mi></mrow>');
});

test('text keeps its spaces and escapes', () => {
  assert.equal(inner('\\text{unit\\_price}'), '<mtext>unit_price</mtext>');
  assert.equal(inner('x \\text{ if } y'), '<mi>x</mi><mtext>\u00a0if\u00a0</mtext><mi>y</mi>');
  assert.equal(inner('50\\%'), '<mn>50</mn><mtext>%</mtext>');
  assert.equal(inner('10{,}000'), '<mn>10</mn><mo lspace="0em" rspace="0em">,</mo><mn>000</mn>');
});

test('environments', () => {
  const cases = inner('f(x) = \\begin{cases} 1 & x > 0 \\\\ 0 & \\text{otherwise} \\end{cases}');
  assert.match(cases, /<mo fence="true" stretchy="true" form="prefix">\{<\/mo><mtable class="tex-cases"><mtr><mtd class="tex-l" columnalign="left"><mn>1<\/mn><\/mtd><mtd class="tex-l" columnalign="left"><mi>x<\/mi><mo>&gt;<\/mo><mn>0<\/mn><\/mtd><\/mtr><mtr>/);
  const matrix = inner('\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}');
  assert.equal((matrix.match(/<mtr>/g) || []).length, 2);
  assert.equal((matrix.match(/<mtd /g) || []).length, 4);
  assert.match(matrix, /form="prefix">\(<\/mo><mtable class="tex-matrix">/);
  const aligned = inner('\\begin{aligned} a &= b + c \\\\ &= d \\end{aligned}');
  assert.match(aligned, /^<mtable class="tex-aligned" displaystyle="true"><mtr><mtd class="tex-r" columnalign="right"><mi>a<\/mi><\/mtd><mtd class="tex-l" columnalign="left"><mo>=<\/mo>/);
  // The same rows with no environment around them.
  assert.match(inner('a &= b \\\\ c &= d', true), /^<mtable class="tex-aligned" displaystyle="true">/);
  assert.match(inner('a = b \\\\ c = d', true), /^<mtable class="tex-gathered" displaystyle="true">/);
});

test('an unknown command stays visible; the rest still renders', () => {
  const html = inner('\\frobnicate{x} + \\alpha');
  assert.match(html, /^<mtext class="tex-unknown">\\frobnicate<\/mtext><mi>x<\/mi><mo>\+<\/mo><mi>α<\/mi>$/);
  assert.equal(inner('\\constructor'), '<mtext class="tex-unknown">\\constructor</mtext>');
});

test('what it cannot parse comes back as source, not as an error', () => {
  assert.equal(texToMathML('\\begin{tikzpicture} x \\end{tikzpicture}'), '<code class="tex-raw">\\begin{tikzpicture} x \\end{tikzpicture}</code>');
  assert.equal(texToMathML('x \\end{aligned}'), '<code class="tex-raw">x \\end{aligned}</code>');
  assert.match(texToMathML('{'.repeat(500) + 'x'), /^<code class="tex-raw">/);
  // Sloppy but harmless input still renders.
  assert.equal(inner('x^'), '<msup><mi>x</mi><mrow></mrow></msup>');
  assert.equal(inner('\\frac{a}'), '<mfrac><mi>a</mi><mrow></mrow></mfrac>');
  assert.equal(inner('a } b \\right) \\'), '<mi>a</mi><mi>b</mi>');
  assert.equal(inner('\\left( x'), '<mrow><mo fence="true" stretchy="true" form="prefix">(</mo><mi>x</mi></mrow>');
});

test('source text can never become markup', () => {
  for (const tex of ['\\text{<img src=x onerror=alert(1)>}', 'a < b > c & d', '\\operatorname{<b>}', '\\frobnicate<script>', '\\begin{<script>}', '\\tag{<i>}x', '"onload="x', '\\left< x \\right>']) {
    const html = texToMathML(tex);
    const tags = html.match(/<\/?([a-z]+)/g).map((t) => t.replace(/[</]/g, ''));
    for (const tag of tags) assert.ok(/^(math|m[a-z]+|code)$/.test(tag), `${tag} from ${tex}`);
    assert.ok(!/<(img|script|b|i)\b/.test(html), html);
    assert.ok(!/<[^>]*\son\w+=/.test(html), html); // no event-handler attribute on any real tag
  }
});

test('pathological input finishes quickly', () => {
  const t0 = Date.now();
  texToMathML('\\frac{'.repeat(3000));
  texToMathML('x^'.repeat(5000));
  texToMathML('\\left('.repeat(2000));
  texToMathML('a & b \\\\ '.repeat(3000));
  texToMathML('\\sqrt['.repeat(3000));
  texToMathML('x'.repeat(30000));
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0}ms`);
});
