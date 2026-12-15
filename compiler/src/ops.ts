// The operations on plain values: the vocabulary the diagram side and the
// intermediate language share. Nothing here knows about flows or loops.

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export type BinaryOperator = '+' | '-' | '*' | '/' | '%' | '**' | '===' | '!==' | '<' | '<=' | '>' | '>=' | '&&' | '||' | '??';
export type UnaryOperator = '-' | '!';

/**
 * A pure operation on values, described by the JavaScript it stands for.
 * `a`, `b`, ... are the arguments in order.
 */
export type Op =
  | { kind: 'binary'; operator: BinaryOperator } //  a + b
  | { kind: 'unary'; operator: UnaryOperator } //    -a
  | { kind: 'call'; fn: string } //                  fn(a, b, ...); fn is a name or a dotted path such as Math.max
  | { kind: 'method'; name: string } //              a.name(b, ...)
  | { kind: 'field'; name: string } //               a.name
  | { kind: 'index' } //                             a[b]
  | { kind: 'array' } //                             [a, b, ...]
  | { kind: 'object'; keys: string[] }; //           { key1: a, key2: b, ... }

/**
 * How a value is split into cases. The value itself says which case it is
 * in: nothing else is wired in to decide.
 *   yesNo    two cases, `yes` and `no`: is the value true (as JavaScript's `if` takes it)
 *   tagged   a record whose `field` names its case: { kind: 'circle', radius: 2 }
 */
export type SplitKind = { kind: 'yesNo' } | { kind: 'tagged'; field: string; cases: string[] };

/** The cases of a split, in order. */
export const casesOf = (how: SplitKind): string[] => (how.kind === 'yesNo' ? ['yes', 'no'] : how.cases);

/** Which case a value is in. */
export function caseOf(how: SplitKind, value: any): string {
  if (how.kind === 'yesNo') return value ? 'yes' : 'no';
  const tag = value?.[how.field];
  if (!how.cases.includes(tag)) throw new Error(`a value whose ${how.field} is ${JSON.stringify(tag)} is in none of the cases ${how.cases.join(', ')}`);
  return tag;
}

/** Functions that `call` ops may name, beyond JavaScript's globals. */
export type Externs = Record<string, unknown>;

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
export const isIdentifier = (s: string) => IDENT.test(s);

/** What an op gives for these arguments. */
export function apply(op: Op, args: any[], externs: Externs): any {
  switch (op.kind) {
    case 'binary': {
      const [a, b] = args;
      switch (op.operator) {
        case '+': return a + b;
        case '-': return a - b;
        case '*': return a * b;
        case '/': return a / b;
        case '%': return a % b;
        case '**': return a ** b;
        case '===': return a === b;
        case '!==': return a !== b;
        case '<': return a < b;
        case '<=': return a <= b;
        case '>': return a > b;
        case '>=': return a >= b;
        case '&&': return a && b;
        case '||': return a || b;
        case '??': return a ?? b;
      }
    }
    case 'unary':
      return op.operator === '-' ? -args[0] : !args[0];
    case 'call': {
      const [first, ...rest] = op.fn.split('.');
      let owner: any = undefined;
      let fn: any = first in externs ? externs[first] : (globalThis as any)[first];
      for (const name of rest) {
        owner = fn;
        fn = fn[name];
      }
      return fn.apply(owner, args);
    }
    case 'method':
      return args[0][op.name](...args.slice(1));
    case 'field':
      return args[0][op.name];
    case 'index':
      return args[0][args[1]];
    case 'array':
      return [...args];
    case 'object':
      return Object.fromEntries(op.keys.map((k, i) => [k, args[i]]));
  }
}
