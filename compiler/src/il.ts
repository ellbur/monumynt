// The intermediate language: a small lazy language that sits between the
// diagram and the JavaScript. (intermediate-language.md is the design.)
//
// The diagram side (front.ts) says what a program means in it and decides
// nothing about when anything runs. The back end (compile.ts) reads only
// this, and knows nothing about flows or wires.
//
// A function here is plain data. Written out, "each order's share of the
// total cost" looks like this (the notation is only for reading; il-print.ts
// makes it):
//
//   costShares(orders):
//     costs, result <- loop order in orders:
//         cost = order.price * order.quantity
//         yield costs: cost
//         yield result: cost / total
//     total = sum(costs)
//     return result
//
// Three rules give it its meaning.
//
//   1. No order. The entries of a block can be written in any order.
//   2. Only if needed, and once. A definition is worked out only if something
//      needs its value, and at most once per step of the block it is written
//      in. So where it is written says how widely it is shared.
//   3. A list is needed whole, and alone. Needing a list needs every value
//      yielded to it, and not the other lists the same loop fills.
//
// So the example cannot be run top to bottom, and does not have to be: the
// loop mentions `total`, which needs `costs`, which the same loop fills.
// Nothing waits on itself, and that is all that is asked.

import type { Json, Op, SplitKind } from './ops.js';

export type Id = string;

/** A value where it is used: something with an id, or a constant written in place. */
export type Val = { ref: Id } | { lit: Json };

/**
 * What a definition works out: an op on its arguments, a constant, or one
 * of the two halves of a case split.
 *
 * A split is not a block here. It is two kinds of definition, tied
 * together by the split's id:
 *
 *   as       `shape as circle`: the one argument, known to be in that case.
 *            It has a value only when the argument is in the case, so it may
 *            only be asked for then. (Everything that reads it is in turn
 *            only needed by the matching arm of a `choose`: the front end
 *            sees to that.)
 *   choose   `choose(shape, circle: a, square: b)`: the first argument says
 *            which case, then one argument per case, in the order of the
 *            split's cases. Its value is the argument for that case. The
 *            other arguments are not needed, and so by rule 2 are not
 *            worked out.
 *
 * `how` says how a value shows its case. Nothing here turns that into a
 * test: the back end writes the test when it writes the JavaScript.
 *
 * `at` on an `as` names the field of the argument that shows the case,
 * when the argument does not show it itself: a record saved for a yes/no
 * split holds the value that was tested, under that name.
 *
 * `closed` on a `choose` says its first argument was made by the compiler
 * (a record a first loop saved for a second), so it is certainly in one of
 * the cases and nothing need check.
 *
 * Two more, for a value that is kept without being worked out. A list
 * needs every value yielded to it, and a record every value in it (rule
 * 3), so a value put in one as it is gets worked out there and then. Held,
 * it does not:
 *
 *   hold     `hold(fee)`: the one argument, not worked out yet. Holding it
 *            needs nothing. What is held can be put in a record or a list
 *            and carried anywhere.
 *   ask      `ask(held)`: the value that was held. It is worked out the
 *            first time anything asks, in the step it was held in, and
 *            that same value is what every later asking gets.
 *
 * Only the back end writes these: a first loop holds a value for a second
 * loop when it cannot tell whether either of them will need it.
 *
 * And one that asks a question:
 *
 *   there    `order.coupon != null`: whether the one argument is there
 *            (neither `null` nor `undefined`). The test a `maybe` loop
 *            makes, as a value, for an `every` fill to gather.
 */
export type Work =
  | Op
  | { kind: 'const'; value: Json }
  | { kind: 'there' }
  | { kind: 'as'; split: Id; how: SplitKind; case: string; at?: string }
  | { kind: 'choose'; split: Id; how: SplitKind; closed?: true }
  | { kind: 'hold' }
  | { kind: 'ask' };

/** Work that someone could tell was done: a call, other than a `Math.` one. Arithmetic, field reads and building lists or records are not. */
export const isCostly = (n: { op: Work }) => n.op.kind === 'method' || (n.op.kind === 'call' && !n.op.fn.startsWith('Math.'));

export interface Fn {
  name: string;
  params: Param[];
  body: Block;
  /** What the function hands back. One result is returned as it is; several as an object of them by name. */
  results: Result[];
}

export interface Param {
  id: Id;
  name: string;
}

export interface Result {
  name: string;
  value: Val;
}

/**
 * The function body, or the body of a loop. The order of the entries means
 * nothing (rule 1). The back end keeps to it where it is free to, so that
 * the JavaScript comes out in the order the program was written.
 */
export type Block = Entry[];

export type Entry = Def | Loop | Yield;

/** `name = op(args)`. `name` is only a hint for the JavaScript: the id is what refers to it. */
export interface Def {
  kind: 'def';
  id: Id;
  name?: string;
  op: Work;
  args: Val[];
}

/**
 * `fills <- loop name in over:` and then the body, run once per entry of
 * `over`. A reference to the loop's id, inside the body, is the entry of the
 * current step.
 *
 * `fills` are the things this loop builds up. Each one belongs to the block
 * the loop is written in: there it is one value, finished when the loop is.
 *
 * With `maybe`, `over` is not a list but one value that may be missing
 * (`null` or `undefined`), and the loop takes one step if it is there and
 * none if it is not: `loop coupon in maybe order.coupon:`. The entry is
 * that value. Everything else about it is as for any loop, which is the
 * point: a list loop with such a loop inside it, both filling one list, is
 * a filter, and nothing more has to be said.
 *
 * With `when` as well, the one step is taken if `over` is true (as
 * JavaScript's `if` takes it) and not if it is false: `loop when
 * complete:`. The entry is of no use and nothing reads it. This is how a
 * loop that may stop early hands on what it made: an `every` fill says
 * whether it ran to the end, and what is only good in that case is read
 * inside a loop `when` it did.
 */
export interface Loop {
  kind: 'loop';
  id: Id;
  name?: string;
  over: Val;
  maybe?: true;
  /** Only with `maybe`. */
  when?: true;
  fills: Fill[];
  body: Block;
}

/**
 * How yielded values are gathered:
 *   list    every value, in order
 *   sum     a running total, starting from 0
 *   maybe   the one value yielded, or `null` if none was. Only for a fill
 *           that gets one value at most: every loop that fills it is a
 *           `maybe` loop (or walks a list the back end made that has one
 *           entry at most).
 *   every   whether every value yielded was true: `true` if none was
 *           yielded at all. The values are asked for in order, and none
 *           after the first that is false. So rule 3 does not hold for
 *           this one: needing it needs the yields up to that one and no
 *           further, which is what lets the loop stop there. Its yield is
 *           written in the body of the loop that declares it.
 *   first   the first value yielded that is there (neither `null` nor
 *           `undefined`), or the fill's `otherwise` if none was. Like
 *           `every`, the values are asked for in order and none after
 *           that one, and its yield is written in the body of the loop
 *           that declares it.
 *   before  a list, cut short: the values yielded on the steps before
 *           the one where the `first` fill named by `by` (a fill of the
 *           same loop) found its value. Every step, if it found none.
 *           Needing it needs that fill, and the yields of those steps
 *           only. Its yield is written in the body of the loop that
 *           declares it.
 *   through the same, with the value of that step as well.
 *
 * `first` with `before` is how a loop that stops early hands on what it
 * had got to, whichever way it ended: where it stopped and on what, and
 * the list up to there.
 */
export type How = 'list' | 'sum' | 'maybe' | 'every' | 'first' | 'before' | 'through';

export interface Fill {
  id: Id;
  name?: string;
  how: How;
  /** Only for `first`: what it is if no value yielded was there. */
  otherwise?: Json;
  /** Only for `before` and `through`: the `first` fill of the same loop that cuts this one short. */
  by?: Id;
}

/** Whether a fill is a list cut short by a `first` fill. */
export const isCut = (k: { how: How }) => k.how === 'before' || k.how === 'through';
/** The parts of a fill that only some kinds have, to copy from one to another. */
export const extras = (k: { otherwise?: Json; by?: Id }) => ({ ...(k.otherwise !== undefined ? { otherwise: k.otherwise } : {}), ...(k.by !== undefined ? { by: k.by } : {}) });

/**
 * `yield to: value`, once per step of the block it is written in. `to` is a
 * fill of this loop or of a loop further out. Yielding to a loop further out
 * is how two loops fill one list between them (in the diagram, a join).
 * For now each fill has exactly one yield.
 */
export interface Yield {
  kind: 'yield';
  to: Id;
  value: Val;
}

// -- The same thing as a table -------------------------------------------------
//
// The back end rewrites functions and asks a lot of questions about them, and
// both are easier on a flat list where each thing says where it is written.

/** A block, named by the loops around it, outermost first. The function body is `[]`. */
export type Path = Id[];

export type Item =
  | { kind: 'param'; id: Id; name: string }
  | { kind: 'def'; id: Id; name?: string; op: Work; args: Val[]; in: Path }
  | { kind: 'loop'; id: Id; name?: string; over: Val; maybe?: true; when?: true; in: Path }
  /**
   * A fill together with its yield. `site` is the block the yield is written
   * in; the loop that declares the fill is `site[outside]`, so the fill
   * belongs to the block `site.slice(0, outside)` and the loops from
   * `outside` on are the ones that fill it.
   */
  | { kind: 'fill'; id: Id; name?: string; how: How; otherwise?: Json; by?: Id; site: Path; outside: number; value: Val };

export type ItemOf<K extends Item['kind']> = Extract<Item, { kind: K }>;

/** A function as a table. The order of `items` is the order things were written in, and means nothing. */
export interface Flat {
  name: string;
  items: Item[];
  results: Result[];
}

const named = (name: string | undefined) => (name === undefined ? {} : { name });
const maybe = (n: { maybe?: true; when?: true }) => ({ ...(n.maybe ? { maybe: n.maybe } : {}), ...(n.when ? { when: n.when } : {}) });

export function flatten(fn: Fn): Flat {
  const fills = new Map<Id, { fill: Fill; loop: Id; outside: number }>();
  const scan = (block: Block, path: Path) => {
    for (const e of block) {
      if (e.kind !== 'loop') continue;
      for (const fill of e.fills) {
        if (fills.has(fill.id)) throw new Error(`${fill.id} is declared twice`);
        fills.set(fill.id, { fill, loop: e.id, outside: path.length });
      }
      scan(e.body, [...path, e.id]);
    }
  };
  scan(fn.body, []);

  const items: Item[] = fn.params.map((p) => ({ kind: 'param', id: p.id, name: p.name }));
  const yielded = new Set<Id>();
  const walk = (block: Block, path: Path) => {
    for (const e of block) {
      if (e.kind === 'def') items.push({ kind: 'def', id: e.id, ...named(e.name), op: e.op, args: e.args, in: path });
      else if (e.kind === 'loop') {
        items.push({ kind: 'loop', id: e.id, ...named(e.name), over: e.over, ...maybe(e), in: path });
        walk(e.body, [...path, e.id]);
      } else {
        const to = fills.get(e.to);
        if (!to) throw new Error(`a yield names ${e.to}, which no loop declares`);
        if (path[to.outside] !== to.loop) throw new Error(`the yield to ${e.to} is not inside the loop that declares it`);
        if (yielded.has(e.to)) throw new Error(`${e.to} has two yields`);
        if (to.fill.how !== 'list' && to.fill.how !== 'sum' && to.fill.how !== 'maybe' && path.length !== to.outside + 1) throw new Error(`the yield to ${e.to} is not in the body of the loop that declares it`);
        if (isCut(to.fill)) {
          const by = to.fill.by === undefined ? undefined : fills.get(to.fill.by);
          if (!by || by.fill.how !== 'first' || by.loop !== to.loop) throw new Error(`${e.to} is not cut short by a \`first\` fill of its own loop`);
        }
        yielded.add(e.to);
        items.push({ kind: 'fill', id: e.to, ...named(to.fill.name), how: to.fill.how, ...extras(to.fill), site: path, outside: to.outside, value: e.value });
      }
    }
  };
  walk(fn.body, []);
  for (const id of fills.keys()) if (!yielded.has(id)) throw new Error(`${id} has no yield`);
  return { name: fn.name, items, results: fn.results };
}

export function nest(flat: Flat): Fn {
  const blocks = new Map<string, Block>();
  const block = (path: Path): Block => {
    const key = path.join(' ');
    if (!blocks.has(key)) blocks.set(key, []);
    return blocks.get(key)!;
  };
  const loops = new Map<Id, Loop>();
  for (const i of flat.items) if (i.kind === 'loop') loops.set(i.id, { kind: 'loop', id: i.id, ...named(i.name), over: i.over, ...maybe(i), fills: [], body: block([...i.in, i.id]) });
  const params: Param[] = [];
  for (const i of flat.items) {
    if (i.kind === 'param') params.push({ id: i.id, name: i.name });
    else if (i.kind === 'def') block(i.in).push({ kind: 'def', id: i.id, ...named(i.name), op: i.op, args: i.args });
    else if (i.kind === 'loop') block(i.in).push(loops.get(i.id)!);
    else {
      loops.get(i.site[i.outside])!.fills.push({ id: i.id, ...named(i.name), how: i.how, ...extras(i) });
      block(i.site).push({ kind: 'yield', to: i.id, value: i.value });
    }
  }
  return { name: flat.name, params, body: block([]), results: flat.results };
}

/** Answers about a table: what an id is, and which block a value lives in. */
export interface Table {
  fn: Flat;
  item(id: Id): Item;
  /** Where the item comes in the written order. */
  position(id: Id): number;
  loop(id: Id): ItemOf<'loop'>;
  /**
   * The block a value belongs to. A definition: where it is written. The
   * entry of a loop: that loop's body. A fill: the block its loop is written
   * in. A parameter or a constant: the function body.
   */
  path(v: Val): Path;
  depth(v: Val): number;
}

export function table(fn: Flat): Table {
  const items = new Map<Id, Item>();
  const positions = new Map<Id, number>();
  fn.items.forEach((item, at) => {
    if (items.has(item.id)) throw new Error(`two things have the id ${item.id}`);
    items.set(item.id, item);
    positions.set(item.id, at);
  });
  const item = (id: Id) => items.get(id) ?? fail(`table has no ${id}`);
  const path = (v: Val): Path => {
    if ('lit' in v) return [];
    const i = item(v.ref);
    return i.kind === 'param' ? [] : i.kind === 'def' ? i.in : i.kind === 'loop' ? [...i.in, i.id] : i.site.slice(0, i.outside);
  };
  return { fn, item, position: (id) => positions.get(id) ?? fail(`table has no ${id}`), loop: (id) => item(id) as ItemOf<'loop'>, path, depth: (v) => path(v).length };
}

const fail = (message: string): never => {
  throw new Error(message);
};

/** The values an item reads. */
export const reads = (i: Item): Val[] => (i.kind === 'def' ? i.args : i.kind === 'loop' ? [i.over] : i.kind === 'fill' ? [i.value] : []);

/** Everything an item cannot exist without: what it reads, and the loops it runs in or is filled by. */
export function needs(i: Item): Id[] {
  const ids = reads(i).flatMap((v) => ('ref' in v ? [v.ref] : []));
  // (a list cut short cannot exist without the fill that says where)
  if (i.kind === 'fill') return [...i.site.slice(-1), ...ids, ...(i.by !== undefined ? [i.by] : [])];
  if (i.kind === 'loop') return [...i.in.slice(-1), ...ids];
  return ids;
}

export const isPrefix = (a: readonly string[], b: readonly string[]) => a.length <= b.length && a.every((x, i) => x === b[i]);

export const sameVal = (a: Val, b: Val) => ('ref' in a ? 'ref' in b && a.ref === b.ref : 'lit' in b && JSON.stringify(a.lit) === JSON.stringify(b.lit));
