// Writes a function of the intermediate language out to read. This notation
// is not a language anyone writes: there is no parser for it. It is the one
// used in intermediate-language.md and EXAMPLES.md.
//
//   costShares(orders):
//     costs, result <- loop order in orders:
//         cost = order.price * order.quantity
//         yield costs: cost
//         yield result: cost / total
//     total = sum(costs)
//     return result
//
// In the data every op is a definition of its own. To stay readable, a
// definition with no name that is used once, in the block it is written in,
// is shown at its use. And although the order of a block means nothing, a
// definition is moved up to sit before the entry that reads it.

import { flatten, table, type Block, type Entry, type Fn, type Id, type Val, type Work } from './il.js';
import * as js from './js.js';
import { Names } from './names.js';
import { casesOf } from './ops.js';

export interface PrintOptions {
  /** The names to use, to match the JavaScript. Otherwise names are made up here. */
  names?: Names;
  /** Loops whose entry is a record that is taken apart on the spot: shown as `loop { order, cost } in saved:`. */
  unpacked?: Map<Id, Array<{ key: string; def: Id }>>;
}

export function printIL(fn: Fn, options: PrintOptions = {}): string {
  const flat = flatten(fn);
  const t = table(flat);
  const names = options.names ?? new Names(flat, t.item);
  const unpacked = options.unpacked ?? new Map<Id, Array<{ key: string; def: Id }>>();
  const inHeader = new Set([...unpacked.values()].flatMap((fields) => fields.map((f) => f.def)));

  // How often each definition is used from its own block, and whether from anywhere else.
  const uses = new Map<Id, number>();
  const elsewhere = new Set<Id>();
  const use = (v: Val, from: string[]) => {
    if ('lit' in v || t.item(v.ref).kind !== 'def') return;
    if (t.path(v).join(' ') === from.join(' ')) uses.set(v.ref, (uses.get(v.ref) ?? 0) + 1);
    else elsewhere.add(v.ref);
  };
  for (const n of flat.items) {
    if (n.kind === 'def') n.args.forEach((v) => use(v, n.in));
    else if (n.kind === 'loop') use(n.over, n.in);
    else if (n.kind === 'fill') use(n.value, n.site);
  }
  for (const r of flat.results) fn.results.length > 1 && 'ref' in r.value ? elsewhere.add(r.value.ref) : use(r.value, []);
  const shownAtUse = (id: Id) => {
    const n = t.item(id);
    if (n.kind === 'def' && (n.op.kind === 'as' || n.op.kind === 'hold' || n.op.kind === 'ask')) return true; // not a value of its own: always written where it is read
    return n.kind === 'def' && !n.name && uses.get(id) === 1 && !elsewhere.has(id) && !inHeader.has(id);
  };

  /** What a definition works out, as an expression. The two halves of a case split are not JavaScript: they are written `shape as circle` and `choose(shape, circle: a, square: b)`. */
  const work = (op: Work, args: Val[]): js.Expr => {
    if (op.kind === 'const') return js.lit(op.value);
    if (op.kind === 'as') return js.id(`(${show(args[0])} as ${op.case})`);
    if (op.kind === 'there') return { t: 'there', arg: expr(args[0]) };
    if (op.kind === 'hold' || op.kind === 'ask') return js.id(`${op.kind}(${show(args[0])})`);
    if (op.kind === 'choose') return js.id(`choose(${show(args[0])}, ${casesOf(op.how).map((name, i) => `${name}: ${show(args[i + 1])}`).join(', ')})`);
    return js.op(op, args.map(expr));
  };
  const expr = (v: Val): js.Expr => {
    if ('lit' in v) return js.lit(v.lit);
    const n = t.item(v.ref);
    if (n.kind !== 'def' || !shownAtUse(n.id)) return js.id(names.of(n));
    return work(n.op, n.args);
  };
  function show(v: Val): string {
    return js.expr(expr(v));
  }

  const out: string[] = [`${fn.name}(${fn.params.map((p) => p.name).join(', ')}):`];
  const block = (entries: Block, indent: string) => {
    // what each entry reads directly, to put a definition before the entry that reads it
    const makes = new Map<Id, Entry>();
    for (const e of entries) for (const id of e.kind === 'def' ? [e.id] : e.kind === 'loop' ? e.fills.map((f) => f.id) : []) makes.set(id, e);
    const started = new Set<Entry>();
    const write = (e: Entry) => {
      if (started.has(e)) return;
      started.add(e);
      for (const v of e.kind === 'def' ? e.args : e.kind === 'loop' ? [e.over] : [e.value]) if ('ref' in v && makes.has(v.ref)) write(makes.get(v.ref)!);
      line(e);
    };
    const line = (e: Entry) => {
      if (e.kind === 'def') {
        if (!shownAtUse(e.id) && !inHeader.has(e.id)) out.push(`${indent}${names.of(t.item(e.id))} = ${js.expr(work(e.op, e.args)).replace(/^\((.* as .*)\)$/, '$1')}`);
      } else if (e.kind === 'yield') out.push(`${indent}yield ${names.of(t.item(e.to))}: ${show(e.value)}`);
      else {
        const fills = e.fills.map((f) => names.of(t.item(f.id)) + (f.how === 'list' ? '' : f.by !== undefined ? ` (${f.how} ${names.of(t.item(f.by))})` : ` (${f.how})`));
        const fields = unpacked.get(e.id);
        const entry = fields
          ? `{ ${fields.map((f) => [f.key, names.of(t.item(f.def))]).map(([key, name]) => (key === name ? key : `${key}: ${name}`)).join(', ')} }`
          : names.of(t.item(e.id));
        // (a loop `when` something is true has no entry to name)
        const head = e.when ? `loop when ${show(e.over)}:` : `loop ${entry} in ${e.maybe ? 'maybe ' : ''}${show(e.over)}:`;
        out.push(`${indent}${fills.length ? `${fills.join(', ')} <- ` : ''}${head}`);
        block(e.body, indent + '    ');
      }
    };
    entries.forEach(write);
  };
  block(fn.body, '  ');
  const results = fn.results.length === 1 ? show(fn.results[0].value) : js.expr({ t: 'object', props: fn.results.map((r) => [r.name, expr(r.value)] as [string, js.Expr]) });
  out.push(`  return ${results}`);
  return out.join('\n') + '\n';
}
