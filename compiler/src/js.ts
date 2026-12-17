// A small JavaScript syntax tree and printer: just what the compiler emits.
// The printer adds brackets only where precedence needs them, so
// `(a + b) * c` and `a + b * c` both come out as a person would write them.

import type { BinaryOperator, Json, Op, UnaryOperator } from './ops.js';

export type Expr =
  | { t: 'id'; name: string }
  | { t: 'lit'; value: Json }
  | { t: 'binary'; op: BinaryOperator; left: Expr; right: Expr }
  | { t: 'unary'; op: UnaryOperator; arg: Expr }
  | { t: 'call'; callee: Expr; args: Expr[] }
  | { t: 'member'; object: Expr; name: string }
  | { t: 'index'; object: Expr; index: Expr }
  | { t: 'array'; items: Expr[] }
  | { t: 'object'; props: Array<[string, Expr]> }
  /** `arg != null`: the value is there, neither `null` nor `undefined` */
  | { t: 'there'; arg: Expr }
  /** `arg == null`: the value is missing */
  | { t: 'missing'; arg: Expr }
  /** `test ? then : otherwise` */
  | { t: 'cond'; test: Expr; then: Expr; otherwise: Expr }
  /** `` `unknown kind: ${shape.kind}` `` */
  | { t: 'template'; parts: Array<string | Expr> }
  /** `() => body` */
  | { t: 'arrow'; body: Expr };

export type Stmt =
  | { t: 'const'; name: string; init: Expr }
  /** `let name = init;`, or `let name;` for a variable that is given its value further down. */
  | { t: 'let'; name: string; init?: Expr }
  /** `name += value` */
  | { t: 'add'; name: string; value: Expr }
  /** `name = value` */
  | { t: 'assign'; name: string; value: Expr }
  /** `binding` is a name, or a pattern such as `{ order, cost }`. */
  | { t: 'forOf'; binding: string; iterable: Expr; body: Stmt[] }
  /** With `otherwise`: `if (test) { body } else { otherwise }`. An `otherwise` that is one `if` is written `else if`. */
  | { t: 'if'; test: Expr; body: Stmt[]; otherwise?: Stmt[] }
  /** `const name = wrap(() => { body });`: a value worked out by a block of statements, when asked. */
  | { t: 'cell'; name: string; wrap: string; body: Stmt[] }
  | { t: 'expr'; expr: Expr }
  | { t: 'return'; expr: Expr }
  /** `break;`: leaves the `for` around it */
  | { t: 'break' }
  /** `throw new Error(message);` */
  | { t: 'throw'; message: Expr }
  | { t: 'function'; name: string; params: string[]; body: Stmt[] };

export const id = (name: string): Expr => ({ t: 'id', name });
export const lit = (value: Json): Expr => ({ t: 'lit', value });
/** The opposite of a test: `x == null` for `x != null`, otherwise `!test`. */
export const not = (e: Expr): Expr => (e.t === 'there' ? { t: 'missing', arg: e.arg } : e.t === 'missing' ? { t: 'there', arg: e.arg } : e.t === 'unary' && e.op === '!' ? e.arg : { t: 'unary', op: '!', arg: e });
/** `a.b.c` from the dotted path "a.b.c". */
export const path = (dotted: string): Expr => {
  const [first, ...rest] = dotted.split('.');
  return rest.reduce<Expr>((object, name) => ({ t: 'member', object, name }), id(first));
};

/** The JavaScript an op stands for, given its arguments. */
export function op(o: Op, args: Expr[]): Expr {
  switch (o.kind) {
    case 'binary':
      return { t: 'binary', op: o.operator, left: args[0], right: args[1] };
    case 'unary':
      return { t: 'unary', op: o.operator, arg: args[0] };
    case 'call':
      return { t: 'call', callee: path(o.fn), args };
    case 'method':
      return { t: 'call', callee: { t: 'member', object: args[0], name: o.name }, args: args.slice(1) };
    case 'field':
      return { t: 'member', object: args[0], name: o.name };
    case 'index':
      return { t: 'index', object: args[0], index: args[1] };
    case 'array':
      return { t: 'array', items: args };
    case 'object':
      return { t: 'object', props: o.keys.map((k, i) => [k, args[i]] as [string, Expr]) };
  }
}

// Precedence: higher binds tighter.
const BINARY: Record<BinaryOperator, number> = {
  '??': 1, '||': 2, '&&': 3,
  '===': 8, '!==': 8,
  '<': 9, '<=': 9, '>': 9, '>=': 9,
  '+': 11, '-': 11,
  '*': 12, '/': 12, '%': 12,
  '**': 13,
};
const COND = 0.5; // `a ? b : c`: looser than every operator, tighter than an arrow
const UNARY = 14;
const POSTFIX = 17; // calls, member access
const PRIMARY = 18;

function precedence(e: Expr): number {
  switch (e.t) {
    case 'binary':
      return BINARY[e.op];
    case 'unary':
      return UNARY;
    case 'there':
    case 'missing':
      return BINARY['!=='];
    case 'call':
    case 'member':
    case 'index':
      return POSTFIX;
    case 'arrow':
      return 0;
    case 'cond':
      return COND;
    case 'lit':
      return typeof e.value === 'number' && (e.value < 0 || Object.is(e.value, -0)) ? UNARY : PRIMARY;
    default:
      return PRIMARY;
  }
}

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function string(s: string): string {
  const body = JSON.stringify(s).slice(1, -1).replace(/\\"/g, '"').replace(/'/g, "\\'");
  return `'${body}'`;
}

function json(v: Json): string {
  if (typeof v === 'string') return string(v);
  if (Array.isArray(v)) return `[${v.map(json).join(', ')}]`;
  if (v !== null && typeof v === 'object') {
    const props = Object.entries(v).map(([k, x]) => `${IDENT.test(k) ? k : string(k)}: ${json(x)}`);
    return props.length ? `{ ${props.join(', ')} }` : '{}';
  }
  return Object.is(v, -0) ? '-0' : String(v);
}

/** `e`, in brackets if it binds more loosely than `min`. */
function at(e: Expr, min: number): string {
  const s = expr(e);
  return precedence(e) < min ? `(${s})` : s;
}

export function expr(e: Expr): string {
  switch (e.t) {
    case 'id':
      return e.name;
    case 'lit':
      return json(e.value);
    case 'binary': {
      const p = BINARY[e.op];
      // `??` may not sit beside `||` or `&&` without brackets, on either side.
      const mixes = (c: Expr) => c.t === 'binary' && (e.op === '??') !== (c.op === '??') && [e.op, c.op].every((o) => o === '??' || o === '||' || o === '&&');
      const side = (c: Expr, min: number) => (mixes(c) ? `(${expr(c)})` : at(c, min));
      // `**` groups to the right and refuses a unary operator on its left.
      const left = e.op === '**' ? side(e.left, POSTFIX) : side(e.left, p);
      const right = e.op === '**' ? side(e.right, p) : side(e.right, p + 1);
      return `${left} ${e.op} ${right}`;
    }
    case 'unary': {
      const arg = at(e.arg, UNARY);
      return `${e.op}${e.op === '-' && arg.startsWith('-') ? ' ' : ''}${arg}`; // never `--x`
    }
    case 'there':
      return `${at(e.arg, BINARY['!=='])} != null`;
    case 'missing':
      return `${at(e.arg, BINARY['!=='])} == null`;
    case 'call':
      return `${at(e.callee, POSTFIX)}(${e.args.map(expr).join(', ')})`;
    case 'member':
      return IDENT.test(e.name) ? `${target(e.object)}.${e.name}` : `${target(e.object)}[${string(e.name)}]`;
    case 'index':
      return `${target(e.object)}[${expr(e.index)}]`;
    case 'array':
      return `[${e.items.map(expr).join(', ')}]`;
    case 'cond':
      // a choice inside the last branch reads on as `a ? x : b ? y : z`; anywhere else it gets brackets
      return `${at(e.test, COND + 0.5)} ? ${at(e.then, COND + 0.5)} : ${at(e.otherwise, COND)}`;
    case 'template':
      return '`' + e.parts.map((p) => (typeof p === 'string' ? p.replace(/[`\\]|\$\{/g, '\\$&') : '${' + expr(p) + '}')).join('') + '`';
    case 'arrow':
      return `() => ${e.body.t === 'object' ? `(${expr(e.body)})` : expr(e.body)}`;
    case 'object': {
      const props = e.props.map(([k, v]) => {
        if (v.t === 'id' && v.name === k) return k;
        return `${IDENT.test(k) ? k : string(k)}: ${expr(v)}`;
      });
      return props.length ? `{ ${props.join(', ')} }` : '{}';
    }
  }
}

/** The thing a `.name`, `[i]` hangs off: a bare number needs brackets (`(3).toFixed()`). */
function target(e: Expr): string {
  if (e.t === 'lit' && typeof e.value === 'number') return `(${expr(e)})`;
  return at(e, POSTFIX);
}

function statement(s: Stmt, indent: string, out: string[]) {
  switch (s.t) {
    case 'const':
      out.push(`${indent}const ${s.name} = ${expr(s.init)};`);
      break;
    case 'let':
      out.push(s.init ? `${indent}let ${s.name} = ${expr(s.init)};` : `${indent}let ${s.name};`);
      break;
    case 'assign':
      out.push(`${indent}${s.name} = ${expr(s.value)};`);
      break;
    case 'add':
      out.push(`${indent}${s.name} += ${expr(s.value)};`);
      break;
    case 'expr':
      out.push(`${indent}${expr(s.expr)};`);
      break;
    case 'return':
      out.push(`${indent}return ${expr(s.expr)};`);
      break;
    case 'throw':
      out.push(`${indent}throw new Error(${expr(s.message)});`);
      break;
    case 'break':
      out.push(`${indent}break;`);
      break;
    case 'forOf':
      out.push(`${indent}for (const ${s.binding} of ${expr(s.iterable)}) {`);
      for (const b of s.body) statement(b, indent + '  ', out);
      out.push(`${indent}}`);
      break;
    case 'if': {
      let head = `${indent}if`;
      for (let at: Stmt | undefined = s; at?.t === 'if'; ) {
        out.push(`${head} (${expr(at.test)}) {`);
        for (const b of at.body) statement(b, indent + '  ', out);
        const rest: Stmt[] | undefined = at.otherwise;
        if (rest?.length === 1 && rest[0].t === 'if') {
          head = `${indent}} else if`;
          at = rest[0];
        } else {
          if (rest) {
            out.push(`${indent}} else {`);
            for (const b of rest) statement(b, indent + '  ', out);
          }
          at = undefined;
        }
      }
      out.push(`${indent}}`);
      break;
    }
    case 'cell':
      out.push(`${indent}const ${s.name} = ${s.wrap}(() => {`);
      for (const b of s.body) statement(b, indent + '  ', out);
      out.push(`${indent}});`);
      break;
    case 'function':
      out.push(`${indent}function ${s.name}(${s.params.join(', ')}) {`);
      for (const b of s.body) statement(b, indent + '  ', out);
      out.push(`${indent}}`);
      break;
  }
}

export function print(s: Stmt): string {
  const out: string[] = [];
  statement(s, '', out);
  return out.join('\n') + '\n';
}
