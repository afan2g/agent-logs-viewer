// LaTeX math -> MathML, for the formulas agents write in their responses.
//
// Browsers lay MathML out themselves, so this only has to translate. It covers
// everyday math: scripts, fractions, roots, Greek, operators, accents, \text,
// \left...\right, matrices, cases and aligned rows. A command it doesn't know
// is shown as its source rather than dropped, and input it can't parse at all
// comes back as plain source text.
//
// Safe by construction, like md.js: the output is made of the fixed tags in
// this file plus escaped source text.

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ESC[c]);

const MAX_LEN = 20000;
const MAX_DEPTH = 60;

/** "name:value name:value" -> Map. (A Map, so \constructor isn't a symbol.) */
const table = (s) => new Map(s.split(' ').map((p) => [p.slice(0, p.indexOf(':')), p.slice(p.indexOf(':') + 1)]));

const GREEK = table(
  'alpha:α beta:β gamma:γ delta:δ epsilon:ϵ varepsilon:ε zeta:ζ eta:η theta:θ vartheta:ϑ iota:ι kappa:κ varkappa:ϰ lambda:λ mu:μ nu:ν xi:ξ pi:π varpi:ϖ rho:ρ varrho:ϱ sigma:σ varsigma:ς tau:τ upsilon:υ phi:ϕ varphi:φ chi:χ psi:ψ omega:ω',
);
// Upright, as TeX sets them: capital Greek and symbols that stand for a thing.
const UPRIGHT = table(
  'Gamma:Γ Delta:Δ Theta:Θ Lambda:Λ Xi:Ξ Pi:Π Sigma:Σ Upsilon:Υ Phi:Φ Psi:Ψ Omega:Ω infty:∞ partial:∂ nabla:∇ hbar:ℏ ell:ℓ emptyset:∅ varnothing:∅ aleph:ℵ Re:ℜ Im:ℑ wp:℘ forall:∀ exists:∃ nexists:∄ top:⊤ bot:⊥ angle:∠ triangle:△ square:□ checkmark:✓ dagger:† ldots:… dots:… dotsc:… cdots:⋯ dotsb:⋯ vdots:⋮ ddots:⋱ prime:′ degree:° imath:ı jmath:ȷ',
);
const OPERATORS = table(
  'cdot:⋅ times:× div:÷ pm:± mp:∓ ast:∗ star:⋆ circ:∘ bullet:∙ oplus:⊕ ominus:⊖ otimes:⊗ odot:⊙ cup:∪ cap:∩ sqcup:⊔ setminus:∖ land:∧ wedge:∧ lor:∨ vee:∨ neg:¬ lnot:¬ le:≤ leq:≤ leqslant:⩽ ge:≥ geq:≥ geqslant:⩾ ne:≠ neq:≠ approx:≈ sim:∼ simeq:≃ cong:≅ equiv:≡ propto:∝ ll:≪ gg:≫ prec:≺ succ:≻ preceq:⪯ succeq:⪰ lesssim:≲ gtrsim:≳ in:∈ notin:∉ ni:∋ subset:⊂ subseteq:⊆ supset:⊃ supseteq:⊇ perp:⟂ parallel:∥ mid:∣ nmid:∤ to:→ rightarrow:→ leftarrow:← gets:← leftrightarrow:↔ Rightarrow:⇒ Leftarrow:⇐ Leftrightarrow:⇔ iff:⟺ implies:⟹ impliedby:⟸ mapsto:↦ longrightarrow:⟶ longleftarrow:⟵ uparrow:↑ downarrow:↓ nearrow:↗ searrow:↘ vdash:⊢ dashv:⊣ models:⊨ therefore:∴ because:∵ colon:: coloneqq:≔ triangleq:≜ doteq:≐ asymp:≍ bowtie:⋈ diamond:⋄',
);
const DELIMITERS = table('lvert:| rvert:| vert:| lVert:‖ rVert:‖ Vert:‖ |:‖ langle:⟨ rangle:⟩ lfloor:⌊ rfloor:⌋ lceil:⌈ rceil:⌉ lbrace:{ rbrace:} {:{ }:} lbrack:[ rbrack:] backslash:\\');
// Limits go above and below in a displayed formula, beside the sign in a line of text.
const BIG = table('sum:∑ prod:∏ coprod:∐ bigcup:⋃ bigcap:⋂ bigsqcup:⨆ bigoplus:⨁ bigotimes:⨂ bigodot:⨀ bigvee:⋁ bigwedge:⋀');
const INTEGRALS = table('int:∫ iint:∬ iiint:∭ oint:∮');
const FUNCTIONS = new Set('arccos arcsin arctan arg cos cosh cot coth csc deg dim exp hom ker lg ln log sec sin sinh tan tanh'.split(' '));
const LIMIT_FUNCTIONS = new Map([
  ['lim', 'lim'], ['liminf', 'lim\u2009inf'], ['limsup', 'lim\u2009sup'], ['max', 'max'], ['min', 'min'], ['sup', 'sup'], ['inf', 'inf'],
  ['det', 'det'], ['gcd', 'gcd'], ['Pr', 'Pr'], ['argmax', 'arg\u2009max'], ['argmin', 'arg\u2009min'],
]);
const SPACES = new Map([
  [',', 0.167], ['thinspace', 0.167], [':', 0.222], ['>', 0.222], ['medspace', 0.222], [';', 0.278], ['thickspace', 0.278],
  ['!', -0.167], ['negthinspace', -0.167], [' ', 0.333], ['enspace', 0.5], ['quad', 1], ['qquad', 2],
]);
// name -> [mark, does it stretch over the whole base]
const ACCENTS = new Map([
  ['hat', ['^', false]], ['widehat', ['^', true]], ['tilde', ['~', false]], ['widetilde', ['~', true]], ['bar', ['¯', false]],
  ['overline', ['‾', true]], ['vec', ['→', false]], ['overrightarrow', ['→', true]], ['overleftarrow', ['←', true]], ['dot', ['˙', false]],
  ['ddot', ['¨', false]], ['check', ['ˇ', false]], ['breve', ['˘', false]], ['acute', ['´', false]], ['grave', ['`', false]], ['mathring', ['˚', false]],
]);
const TEXT_COMMANDS = new Map([
  ['text', ''], ['textrm', ''], ['textnormal', ''], ['textup', ''], ['mbox', ''], ['hbox', ''],
  ['textbf', 'tex-b'], ['textit', 'tex-i'], ['emph', 'tex-i'], ['texttt', 'tex-tt'], ['textsf', 'tex-sf'],
]);
// Fonts: "up" joins letters into upright words (\mathrm{Var}); the others swap
// each letter for its Unicode math-alphabet twin. Second value is a CSS class.
const FONTS = new Map([
  ['mathrm', ['up', '']], ['mathbf', ['up', 'tex-b']], ['mathit', ['up', 'tex-i']], ['mathsf', ['up', 'tex-sf']], ['mathtt', ['up', 'tex-tt']],
  ['mathbb', ['bb', '']], ['Bbb', ['bb', '']], ['mathcal', ['cal', '']], ['mathscr', ['cal', '']], ['mathfrak', ['frak', '']],
  ['boldsymbol', [null, 'tex-b']], ['bm', [null, 'tex-b']], ['pmb', [null, 'tex-b']], ['mathnormal', [null, '']],
]);
const ALPHABETS = { bb: [0x1d538, 0x1d552, 0x1d7d8], cal: [0x1d49c, 0x1d4b6, 0], frak: [0x1d504, 0x1d51e, 0] };
// Letters that already existed in Unicode before the math alphabets were added.
const ALPHABET_HOLES = new Map([
  [0x1d53a, 'ℂ'], [0x1d53f, 'ℍ'], [0x1d545, 'ℕ'], [0x1d547, 'ℙ'], [0x1d548, 'ℚ'], [0x1d549, 'ℝ'], [0x1d551, 'ℤ'],
  [0x1d49d, 'ℬ'], [0x1d4a0, 'ℰ'], [0x1d4a1, 'ℱ'], [0x1d4a3, 'ℋ'], [0x1d4a4, 'ℐ'], [0x1d4a7, 'ℒ'], [0x1d4a8, 'ℳ'], [0x1d4ad, 'ℛ'],
  [0x1d4ba, 'ℯ'], [0x1d4bc, 'ℊ'], [0x1d4c4, 'ℴ'], [0x1d506, 'ℭ'], [0x1d50b, 'ℌ'], [0x1d50c, 'ℑ'], [0x1d515, 'ℜ'], [0x1d51d, 'ℨ'],
]);
const NEGATED = table('=:≠ <:≮ >:≯ \\in:∉ \\ni:∌ \\equiv:≢ \\subset:⊄ \\subseteq:⊈ \\approx:≉ \\sim:≁ \\mid:∤ \\parallel:∦ \\le:≰ \\leq:≰ \\ge:≱ \\geq:≱ \\exists:∄');
const IGNORED = new Set(
  'displaystyle textstyle scriptstyle scriptscriptstyle limits nolimits nonumber notag hline centering allowbreak nobreak relax strut mathstrut tiny scriptsize footnotesize small normalsize large Large LARGE huge Huge newline cr'.split(' '),
);
const ENVIRONMENTS = new Map([
  // name -> [kind, opening delimiter, closing delimiter]
  ['matrix', ['matrix', '', '']], ['smallmatrix', ['matrix', '', '']], ['pmatrix', ['matrix', '(', ')']], ['bmatrix', ['matrix', '[', ']']],
  ['Bmatrix', ['matrix', '{', '}']], ['vmatrix', ['matrix', '|', '|']], ['Vmatrix', ['matrix', '‖', '‖']], ['array', ['matrix', '', '']],
  ['cases', ['cases', '{', '']], ['dcases', ['cases', '{', '']], ['rcases', ['cases', '', '}']],
  ['aligned', ['aligned', '', '']], ['align', ['aligned', '', '']], ['alignat', ['aligned', '', '']], ['alignedat', ['aligned', '', '']],
  ['split', ['aligned', '', '']], ['flalign', ['aligned', '', '']], ['eqnarray', ['aligned', '', '']],
  ['gathered', ['gathered', '', '']], ['gather', ['gathered', '', '']], ['equation', ['gathered', '', '']], ['multline', ['gathered', '', '']],
  ['displaymath', ['gathered', '', '']], ['math', ['gathered', '', '']],
]);

const COMMAND_RE = /\\(?:[A-Za-z]+|[\s\S])?/y;
const NUMBER_RE = /\d+(?:\.\d+)?|\.\d+/y;
const ROW_GAP_RE = /\[\s*-?[\d.]+\s*(?:pt|em|ex|mm|cm|in|mu)\s*\]/y;

const STOP_NONE = new Set();
const STOP_GROUP = new Set(['}']);
const STOP_BRACKET = new Set([']']);
const STOP_RIGHT = new Set(['\\right', '\\middle']);
const STOP_TOP_CELL = new Set(['&', '\\\\', '\\cr']);
const STOP_CELL = new Set(['&', '\\\\', '\\cr', '\\end', '}']);
// Where a missing argument must not swallow what follows.
const CLOSERS = new Set(['', '}', '&', '\\\\', '\\right', '\\end', ']']);

// A node is one MathML element plus what kind of thing it is, which decides
// the spacing around function names and whether a following minus is a sign.
const node = (h, k = 'ord') => ({ h, k });
const EMPTY = node('<mrow></mrow>');
const THIN = '<mspace width="0.167em"/>';
const space = (em) => node(`<mspace width="${em}em"/>`, 'space');
const plain = (c) => `<mo stretchy="false">${esc(c)}</mo>`; // a delimiter at its natural size
const tight = (c) => `<mo stretchy="false" lspace="0em" rspace="0em">${esc(c)}</mo>`;
const fence = (c, form) => (c ? `<mo fence="true" stretchy="true" form="${form}">${esc(c)}</mo>` : '');

function join(nodes) {
  let h = '';
  nodes.forEach((n, i) => {
    const prev = nodes[i - 1];
    // "2 log x", "sin θ": a thin gap around a function name, except against
    // an operator or the bracket holding its argument.
    const before = prev && n.k === 'op' && !['mo', 'open', 'space', 'big'].includes(prev.k);
    const after = prev && prev.k === 'op' && !['mo', 'open', 'close', 'inner', 'space'].includes(n.k);
    if (before || after) h += THIN;
    h += n.h;
  });
  return h;
}
const wrap = (nodes) => (nodes.length === 1 ? nodes[0].h : `<mrow>${join(nodes)}</mrow>`);

function mathAlphabet(ch, kind) {
  const [upper, lower, digit] = ALPHABETS[kind];
  const code = ch.charCodeAt(0);
  let cp = 0;
  if (ch >= 'A' && ch <= 'Z') cp = upper + code - 65;
  else if (ch >= 'a' && ch <= 'z' && lower) cp = lower + code - 97;
  else if (ch >= '0' && ch <= '9' && digit) cp = digit + code - 48;
  return cp ? (ALPHABET_HOLES.get(cp) ?? String.fromCodePoint(cp)) : ch;
}

/** The inside of \text{...}: literal, apart from a few escapes. */
function textOf(raw) {
  const t = raw
    .replace(/\\([_%&$#{} ])|\\[,;:!>]|\\[A-Za-z]+\s?|[{}$~]/g, (m, lit) => (lit !== undefined ? lit : m === '~' ? '\u00a0' : m[0] === '\\' && m.length === 2 ? ' ' : ''))
    .replace(/\s+/g, ' ');
  // MathML trims the ends of text; a real space there has to be a no-break one.
  return esc(t.replace(/^ | $/g, '\u00a0'));
}

// `display` keeps full-size fractions and limits in the cells, as amsmath's
// aligned and gathered do; a bare table would shrink them to in-line size.
function mtable(rows, alignOf, cls, display = false) {
  const body = rows
    .map((cells) => {
      const tds = cells.map((cell, j) => {
        const a = alignOf(j);
        return `<mtd class="tex-${a[0]}" columnalign="${a}">${join(cell)}</mtd>`;
      });
      return `<mtr>${tds.join('')}</mtr>`;
    })
    .join('');
  return `<mtable class="${cls}"${display ? ' displaystyle="true"' : ''}>${body}</mtable>`;
}
const ALIGN_PAIRS = (j) => (j % 2 ? 'left' : 'right');
const ALIGN_LEFT = () => 'left';
const ALIGN_CENTER = () => 'center';

class Parser {
  constructor(src) {
    this.s = src;
    this.i = 0;
    this.depth = 0;
    this.font = null;
    this.unary = true;
    this.tag = null;
  }

  ws() {
    while (this.i < this.s.length && /\s/.test(this.s[this.i])) this.i++;
  }

  /** The next token, not consumed: "" at the end, "\name", a whole number, or one character. */
  peek() {
    this.ws();
    const { s, i } = this;
    if (i >= s.length) return '';
    if (s[i] === '\\') {
      COMMAND_RE.lastIndex = i;
      return COMMAND_RE.exec(s)[0];
    }
    if ((s[i] >= '0' && s[i] <= '9') || s[i] === '.') {
      NUMBER_RE.lastIndex = i;
      const m = NUMBER_RE.exec(s);
      if (m) return m[0];
    }
    return String.fromCodePoint(s.codePointAt(i));
  }

  take() {
    const t = this.peek();
    this.i += t.length;
    return t;
  }

  /** Atoms up to the end of input or one of the stop tokens, which is left in place. */
  row(stop) {
    if (++this.depth > MAX_DEPTH) throw new Error('nested too deeply');
    const nodes = [];
    for (;;) {
      const t = this.peek();
      if (t === '' || stop.has(t)) break;
      // After nothing, an operator or an opening bracket, "-" is a sign.
      const last = nodes.findLast((n) => n.k !== 'space');
      this.unary = !last || last.k === 'mo' || last.k === 'open';
      const base = t === '^' || t === '_' || t === "'" ? EMPTY : this.atom();
      if (base) nodes.push(this.scripts(base));
    }
    this.depth--;
    return nodes;
  }

  /** The rest of a {group}; the opening brace is already consumed. */
  group() {
    const nodes = this.row(STOP_GROUP);
    if (this.peek() === '}') this.take();
    return nodes;
  }

  /** One argument as MathML: a {group}, or failing that a single token. */
  arg() {
    this.ws();
    const c = this.s[this.i];
    if (c === '{') {
      this.i++;
      return wrap(this.group());
    }
    if (CLOSERS.has(this.peek())) return EMPTY.h;
    if (c >= '0' && c <= '9') {
      this.i++; // \frac12 is one over two
      return `<mn>${c}</mn>`;
    }
    const n = this.atom();
    return n ? n.h : EMPTY.h;
  }

  /** One argument as source text. */
  raw() {
    this.ws();
    if (this.s[this.i] !== '{') return CLOSERS.has(this.peek()) ? '' : this.take();
    let depth = 0;
    let j = this.i;
    for (; j < this.s.length; j++) {
      const c = this.s[j];
      if (c === '\\') j++;
      else if (c === '{') depth++;
      else if (c === '}' && --depth === 0) break;
    }
    const inner = this.s.slice(this.i + 1, j);
    this.i = Math.min(j + 1, this.s.length);
    return inner;
  }

  /** Sub- and superscripts and primes that follow an atom. */
  scripts(base) {
    let sub = null;
    let sup = null;
    let primes = '';
    for (;;) {
      const t = this.peek();
      if (t === "'") {
        this.take();
        primes += '′';
      } else if (t === '^' && sup === null) {
        this.take();
        sup = this.arg();
      } else if (t === '_' && sub === null) {
        this.take();
        sub = this.arg();
      } else break;
    }
    if (primes) {
      const p = `<mo lspace="0em" rspace="0em">${primes}</mo>`;
      sup = sup === null ? p : `<mrow>${p}${sup}</mrow>`;
    }
    if (sub === null && sup === null) return base;
    const b = base.h;
    let h;
    if (base.lim) h = sub !== null && sup !== null ? `<munderover>${b}${sub}${sup}</munderover>` : sub !== null ? `<munder>${b}${sub}</munder>` : `<mover>${b}${sup}</mover>`;
    else h = sub !== null && sup !== null ? `<msubsup>${b}${sub}${sup}</msubsup>` : sub !== null ? `<msub>${b}${sub}</msub>` : `<msup>${b}${sup}</msup>`;
    return node(h, base.k === 'op' || base.k === 'big' ? base.k : 'ord');
  }

  atom() {
    const t = this.take();
    if (t[0] === '\\') return t.length > 1 ? this.command(t.slice(1)) : null;
    if (t === '{') {
      const nodes = this.group();
      // 10{,}000: a comma that takes no space.
      if (nodes.length === 1 && nodes[0].h === '<mo>,</mo>') return node('<mo lspace="0em" rspace="0em">,</mo>');
      return node(wrap(nodes));
    }
    if (t === '}' || t === '&' || t === '$') return null; // stray
    if (t === '~') return space(0.333);
    if (/\d/.test(t)) {
      const kind = this.font && ALPHABETS[this.font];
      return node(`<mn>${kind ? [...t].map((c) => mathAlphabet(c, this.font)).join('') : t}</mn>`);
    }
    return this.char(t);
  }

  char(c) {
    if (/\p{L}/u.test(c)) return this.letter(c);
    const sign = this.unary ? ' form="prefix"' : '';
    switch (c) {
      case '-':
        return node(`<mo${sign}>−</mo>`, 'mo');
      case '+':
        return node(`<mo${sign}>+</mo>`, 'mo');
      case '*':
        return node('<mo>∗</mo>', 'mo');
      case '(':
      case '[':
        return node(plain(c), 'open');
      case ')':
      case ']':
        return node(plain(c), 'close');
      case '|':
      case '/':
      case '.':
        return node(tight(c));
      case '!':
        return node('<mo lspace="0em" rspace="0em">!</mo>');
      case '%':
      case '#':
      case '"':
      case '@':
      case '?':
        return node(`<mtext>${esc(c)}</mtext>`);
      default:
        return node(`<mo>${esc(c)}</mo>`, 'mo'); // = < > , ; : and any symbol typed directly
    }
  }

  letter(c) {
    const f = this.font;
    if (!f) return node(`<mi>${esc(c)}</mi>`);
    if (ALPHABETS[f]) return node(`<mi mathvariant="normal">${esc(mathAlphabet(c, f))}</mi>`);
    // Upright fonts: letters that touch are one word, set as text.
    let word = c;
    while (this.i < this.s.length) {
      const next = String.fromCodePoint(this.s.codePointAt(this.i));
      if (!/\p{L}/u.test(next)) break;
      word += next;
      this.i += next.length;
    }
    return node(`<mi mathvariant="normal">${esc(word)}</mi>`);
  }

  /** What follows \left, \right or \big: a character, a \command, or "." for nothing. */
  delimiter() {
    const t = this.take();
    if (t === '.' || t === '') return '';
    if (t === '<') return '⟨';
    if (t === '>') return '⟩';
    if (t[0] !== '\\') return t;
    return DELIMITERS.get(t.slice(1)) ?? OPERATORS.get(t.slice(1)) ?? '';
  }

  /** Rows split on \\ and cells on &, up to a stop token. */
  table(stop) {
    const rows = [[]];
    for (;;) {
      rows.at(-1).push(this.row(stop));
      const t = this.peek();
      if (t === '&') {
        this.take();
      } else if (t === '\\\\' || t === '\\cr') {
        this.take();
        this.ws();
        ROW_GAP_RE.lastIndex = this.i; // \\[4pt]
        const gap = ROW_GAP_RE.exec(this.s);
        if (gap) this.i += gap[0].length;
        rows.push([]);
      } else break;
    }
    const last = rows.at(-1);
    if (rows.length > 1 && last.length === 1 && !last[0].length) rows.pop(); // a trailing \\
    return rows;
  }

  environment(name) {
    const env = ENVIRONMENTS.get(name.replace(/\*$/, ''));
    if (!env) throw new Error(`unknown environment ${name}`);
    const [kind, open, close] = env;
    let spec = '';
    if (/^(array|alignat|alignedat)/.test(name)) spec = this.raw();
    const rows = this.table(STOP_CELL);
    if (this.peek() !== '\\end') throw new Error(`\\begin{${name}} without \\end`);
    this.take();
    this.raw();
    if (kind === 'aligned') return node(mtable(rows, ALIGN_PAIRS, 'tex-aligned', true), 'inner');
    if (kind === 'gathered') return node(mtable(rows, ALIGN_CENTER, 'tex-gathered', true), 'inner');
    let alignOf = kind === 'cases' ? ALIGN_LEFT : ALIGN_CENTER;
    if (name === 'array') {
      const cols = [...spec].filter((c) => 'lcr'.includes(c));
      alignOf = (j) => ({ l: 'left', r: 'right' })[cols[j]] ?? 'center';
    }
    const body = mtable(rows, alignOf, kind === 'cases' ? 'tex-cases' : 'tex-matrix', name === 'dcases');
    return node(`<mrow>${fence(open, 'prefix')}${body}${fence(close, 'postfix')}</mrow>`, 'inner');
  }

  /** An argument set in another font, optionally wrapped in a styling class. */
  styled(font, cls) {
    const before = this.font;
    if (font) this.font = font;
    const h = this.arg();
    this.font = before;
    return node(cls ? `<mrow class="${cls}">${h}</mrow>` : h);
  }

  command(name) {
    if (GREEK.has(name)) return node(`<mi>${GREEK.get(name)}</mi>`);
    if (UPRIGHT.has(name)) return node(`<mi mathvariant="normal">${UPRIGHT.get(name)}</mi>`);
    if (OPERATORS.has(name)) {
      const sign = this.unary && (name === 'pm' || name === 'mp') ? ' form="prefix"' : '';
      return node(`<mo${sign}>${OPERATORS.get(name)}</mo>`, 'mo');
    }
    if (DELIMITERS.has(name)) return node(plain(DELIMITERS.get(name)), /^(l[a-zA-Z]+|\{)$/.test(name) ? 'open' : /^(r[a-zA-Z]+|\})$/.test(name) ? 'close' : 'ord');
    if (BIG.has(name)) return { h: `<mo>${BIG.get(name)}</mo>`, k: 'big', lim: true };
    if (INTEGRALS.has(name)) return node(`<mo>${INTEGRALS.get(name)}</mo>`, 'big');
    if (FUNCTIONS.has(name)) return node(`<mi>${name}</mi>`, 'op');
    if (LIMIT_FUNCTIONS.has(name)) return { h: `<mo movablelimits="true" lspace="0em" rspace="0em">${LIMIT_FUNCTIONS.get(name)}</mo>`, k: 'op', lim: true };
    if (SPACES.has(name)) return space(SPACES.get(name));
    if (IGNORED.has(name)) return null;
    if (TEXT_COMMANDS.has(name)) {
      const cls = TEXT_COMMANDS.get(name);
      return node(`<mtext${cls ? ` class="${cls}"` : ''}>${textOf(this.raw())}</mtext>`);
    }
    if (FONTS.has(name)) return this.styled(...FONTS.get(name));
    if (ACCENTS.has(name)) {
      const [mark, wide] = ACCENTS.get(name);
      return node(`<mover accent="true">${this.arg()}<mo stretchy="${wide}">${mark}</mo></mover>`);
    }
    const big = /^(big|Big|bigg|Bigg)([lrm]?)$/.exec(name);
    if (big) {
      const size = { big: 1.2, Big: 1.8, bigg: 2.4, Bigg: 3 }[big[1]];
      const c = this.delimiter();
      const kind = big[2] === 'l' || (!big[2] && '([{⟨⌊⌈'.includes(c)) ? 'open' : big[2] === 'r' || (!big[2] && ')]}⟩⌋⌉'.includes(c)) ? 'close' : 'ord';
      return c ? node(`<mo fence="true" stretchy="true" symmetric="true" minsize="${size}em" maxsize="${size}em">${esc(c)}</mo>`, kind) : null;
    }

    switch (name) {
      case 'frac':
      case 'dfrac':
      case 'tfrac':
      case 'cfrac': {
        const frac = `<mfrac>${this.arg()}${this.arg()}</mfrac>`;
        return node(name === 'dfrac' || name === 'cfrac' ? `<mstyle displaystyle="true">${frac}</mstyle>` : name === 'tfrac' ? `<mstyle displaystyle="false">${frac}</mstyle>` : frac);
      }
      case 'binom':
      case 'dbinom':
      case 'tbinom':
        return node(`<mrow>${fence('(', 'prefix')}<mfrac linethickness="0">${this.arg()}${this.arg()}</mfrac>${fence(')', 'postfix')}</mrow>`, 'inner');
      case 'sqrt': {
        this.ws();
        let index = null;
        if (this.s[this.i] === '[') {
          this.i++;
          index = wrap(this.row(STOP_BRACKET));
          if (this.peek() === ']') this.take();
        }
        const body = this.arg();
        return node(index === null ? `<msqrt>${body}</msqrt>` : `<mroot>${body}${index}</mroot>`);
      }
      case 'left': {
        let h = fence(this.delimiter(), 'prefix');
        for (;;) {
          h += join(this.row(STOP_RIGHT));
          const t = this.take();
          if (t === '\\middle') h += `<mo fence="true" stretchy="true" lspace="0.2em" rspace="0.2em">${esc(this.delimiter())}</mo>`;
          else {
            if (t === '\\right') h += fence(this.delimiter(), 'postfix');
            break;
          }
        }
        return node(`<mrow>${h}</mrow>`, 'inner');
      }
      case 'right':
      case 'middle':
        this.delimiter(); // no \left to match: drop it
        return null;
      case 'begin':
        return this.environment(this.raw().trim());
      case 'end':
        throw new Error('\\end without \\begin');
      case 'substack': {
        this.ws();
        if (this.s[this.i] !== '{') return null;
        this.i++;
        const rows = this.table(STOP_CELL);
        if (this.peek() === '}') this.take();
        return node(mtable(rows, ALIGN_CENTER, 'tex-substack'));
      }
      case 'operatorname': {
        this.ws();
        const limits = this.s[this.i] === '*';
        if (limits) this.i++;
        const label = textOf(this.raw());
        return limits ? { h: `<mo movablelimits="true" lspace="0em" rspace="0em">${label}</mo>`, k: 'op', lim: true } : node(`<mi mathvariant="normal">${label}</mi>`, 'op');
      }
      case 'mathop':
        return { h: this.arg(), k: 'op', lim: true };
      case 'overbrace':
        return { h: `<mover>${this.arg()}<mo stretchy="true">⏞</mo></mover>`, k: 'ord', lim: true };
      case 'underbrace':
        return { h: `<munder>${this.arg()}<mo stretchy="true">⏟</mo></munder>`, k: 'ord', lim: true };
      case 'underline':
        return node(`<munder accentunder="true">${this.arg()}<mo stretchy="true">‾</mo></munder>`);
      case 'overset':
      case 'stackrel': {
        const over = this.arg();
        return node(`<mover>${this.arg()}${over}</mover>`, 'mo');
      }
      case 'underset': {
        const under = this.arg();
        return node(`<munder>${this.arg()}${under}</munder>`, 'mo');
      }
      case 'xrightarrow':
      case 'xleftarrow': {
        this.ws();
        if (this.s[this.i] === '[') {
          this.i++;
          this.row(STOP_BRACKET);
          if (this.peek() === ']') this.take();
        }
        return node(`<mover><mo stretchy="true">${name === 'xleftarrow' ? '←' : '→'}</mo>${this.arg()}</mover>`, 'mo');
      }
      case 'not': {
        const negated = NEGATED.get(this.peek());
        if (negated) this.take();
        return node(`<mo>${negated ?? '\u0338'}</mo>`, 'mo');
      }
      case 'bmod':
        return node('<mo lspace="0.222em" rspace="0.222em">mod</mo>', 'mo');
      case 'mod':
        return node('<mo lspace="0.667em" rspace="0.333em">mod</mo>', 'mo');
      case 'pmod':
        return node(`<mrow><mspace width="0.444em"/>${plain('(')}<mi>mod</mi><mspace width="0.333em"/>${this.arg()}${plain(')')}</mrow>`);
      case 'boxed':
        return node(`<mrow class="tex-boxed">${this.arg()}</mrow>`);
      case 'phantom':
      case 'hphantom':
      case 'vphantom':
        return node(`<mphantom>${this.arg()}</mphantom>`);
      case 'textcolor':
      case 'colorbox':
        this.raw(); // the colour: ignored
        return node(this.arg());
      case 'color':
      case 'label':
        this.raw();
        return null;
      case 'hspace':
      case 'hskip':
      case 'kern':
        this.raw();
        return space(0.5);
      case 'tag':
        this.tag = this.raw();
        return null;
      case 'cancel':
      case 'mathord':
      case 'mathbin':
      case 'mathrel':
      case 'mathopen':
      case 'mathclose':
      case 'mathpunct':
      case 'mathinner':
        return node(this.arg());
      case '\\':
      case '-':
        return null; // a line break outside a table; a hyphenation hint
      default:
        // \%, \$, \_ and the like are the character itself.
        if (!/^[A-Za-z]/.test(name)) return node(`<mtext>${esc(name)}</mtext>`);
        return node(`<mtext class="tex-unknown">\\${esc(name)}</mtext>`);
    }
  }
}

/** `display` is true for a formula on its own line, false for one inside a sentence. */
export function texToMathML(src, display = false) {
  const tex = String(src ?? '').trim();
  try {
    if (tex.length > MAX_LEN) throw new Error('too long');
    const p = new Parser(tex);
    const rows = p.table(STOP_TOP_CELL);
    // Line breaks or alignment points outside any environment: treat as aligned or gathered rows.
    let body;
    if (rows.length === 1 && rows[0].length === 1) body = join(rows[0][0]);
    else if (rows.some((r) => r.length > 1)) body = mtable(rows, ALIGN_PAIRS, 'tex-aligned', display);
    else body = mtable(rows, ALIGN_CENTER, 'tex-gathered', display);
    if (p.tag !== null) body += `<mspace width="2em"/><mtext>(${textOf(p.tag)})</mtext>`;
    return `<math${display ? ' display="block"' : ''}>${body}</math>`;
  } catch {
    return `<code class="tex-raw">${esc(tex)}</code>`;
  }
}
