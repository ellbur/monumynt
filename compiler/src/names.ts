// Variable names for the JavaScript, and for writing the intermediate
// language out to read. A thing keeps one name wherever it appears.
//
// A name the program gave is used as it is. Otherwise a result borrows the
// result's name, the entry of `rows` is `row`, a value gathered into `costs`
// is `cost`, a field read `x.price` is `price`, and anything else is `t1`,
// `t2`, ...
//
// The entry of a `maybe` loop is the very value the loop tested, so the two
// are one variable: `const coupon = order.coupon; if (coupon != null) { ...
// coupon.code ... }`. If the program named the entry and not the value, the
// value takes the entry's name.

import type { Flat, Id, Item, ItemOf } from './il.js';
import { isIdentifier } from './ops.js';
import { nothingMade, type Made } from './store.js';

const RESERVED = new Set(
  ('break case catch class const continue debugger default delete do else enum export extends false finally for function if import in ' +
    'instanceof new null return super switch this throw true try typeof var void while with yield let static await async of ' +
    'undefined NaN Infinity arguments eval').split(' '),
);

export class Names {
  private names = new Map<Id, string>();
  private taken = new Set<string>(RESERVED);
  /** Unnamed things that are results borrow the result's name. */
  private resultName = new Map<Id, string>();
  /** Unnamed values gathered into a named list, and that list's name: the value of `costs` is a `cost`. */
  private gatheredInto = new Map<Id, string>();
  /** Unnamed values tested by a `maybe` loop whose entry has a name: that name. */
  private entryName = new Map<Id, string>();

  /**
   * `find` looks a thing up by id. It can be swapped while a rewrite is in
   * progress, to reach things the rewrite has just made. `made` says which
   * things the back end introduced and what they stand for.
   */
  constructor(fn: Flat, public find: (id: Id) => Item, private made: Made = nothingMade()) {
    // Names the code must not shadow: the function itself, its parameters, and anything a call reaches for.
    this.taken.add(fn.name);
    for (const n of fn.items) {
      if (n.kind === 'param') this.taken.add(n.name);
      if (n.kind === 'def' && n.op.kind === 'call') this.taken.add(n.op.fn.split('.')[0]);
    }
    // (Not when a loop walks that list: its entry is the `cost`, and two of them would have to be told apart.)
    const walked = new Set(fn.items.flatMap((n) => (n.kind === 'loop' && 'ref' in n.over ? [n.over.ref] : [])));
    for (const n of fn.items)
      if (n.kind === 'fill' && n.how === 'list' && n.name && 'ref' in n.value && !walked.has(n.id) && !this.gatheredInto.has(n.value.ref)) this.gatheredInto.set(n.value.ref, n.name);
    for (const n of fn.items) if (n.kind === 'loop' && n.maybe && n.name && 'ref' in n.over && !this.entryName.has(n.over.ref)) this.entryName.set(n.over.ref, n.name);
    for (const r of fn.results) if ('ref' in r.value && isIdentifier(r.name) && !this.resultName.has(r.value.ref)) this.resultName.set(r.value.ref, r.name);
  }

  /** A name nothing else has: the hint itself, or the hint with a number. */
  fresh(hint: string, numbered = false): string {
    for (let i = 1; ; i++) {
      const name = i === 1 && !numbered ? hint : `${hint}${i}`;
      if (!this.taken.has(name)) {
        this.taken.add(name);
        return name;
      }
    }
  }

  /** The variable that holds a thing's value. */
  of(n: Item): string {
    if (n.kind === 'param') return n.name;
    const original = this.made.aliasOf.get(n.id);
    if (original !== undefined) return this.of(this.find(original));
    // a value held for later goes by the value's own name, and so does what asking for it gives
    if (n.kind === 'def' && (n.op.kind === 'hold' || n.op.kind === 'ask') && 'ref' in n.args[0]) return this.of(this.find(n.args[0].ref));
    // the entry of a `maybe` loop is the value it tested
    if (n.kind === 'loop' && n.maybe && 'ref' in n.over) return this.of(this.find(n.over.ref));
    let name = this.names.get(n.id);
    if (name) return name;
    // The entry of a saved list is the value that was saved: it keeps that value's name, if the first loop gave it one.
    const was = this.made.elementIs.get(n.id);
    if (was !== undefined && this.has(this.find(was))) return this.of(this.find(was));
    const borrowed = n.kind === 'loop' ? undefined : this.resultName.get(n.id);
    if (n.name) name = this.fresh(n.name);
    else if (n.kind === 'def' && this.entryName.has(n.id)) name = this.fresh(this.entryName.get(n.id)!);
    else if (borrowed) name = this.fresh(borrowed);
    else if (n.kind === 'loop') name = this.fresh(this.entryHint(n));
    else if (n.kind === 'fill') name = this.fresh(this.made.saved.has(n.id) ? this.savedHint(n) : n.how === 'sum' ? 'total' : n.how === 'maybe' ? 'found' : 'list');
    else if (n.op.kind === 'field') name = this.fresh(n.op.name);
    else if (singular(this.gatheredInto.get(n.id))) name = this.fresh(singular(this.gatheredInto.get(n.id))!);
    else name = this.fresh('t', true);
    this.names.set(n.id, name);
    return name;
  }

  /** Hands the name one thing has to another that takes its place. */
  pass(from: Id, to: Id) {
    const name = this.names.get(from);
    if (name !== undefined && !this.names.has(to)) this.names.set(to, name);
    this.names.delete(from);
  }

  /** Takes back the name given to a thing that turned out not to need a variable. */
  drop(id: Id) {
    const name = this.names.get(id);
    if (name === undefined) return;
    this.names.delete(id);
    this.taken.delete(name);
  }

  /** Whether a thing already has a variable, or is sure to get one: false for a value so far only written in place. */
  has(n: Item): boolean {
    const original = this.made.aliasOf.get(n.id);
    if (original !== undefined) return this.has(this.find(original));
    if (n.kind === 'def' && n.op.kind === 'hold' && 'ref' in n.args[0]) return true;
    if (n.kind === 'def' && n.op.kind === 'ask' && 'ref' in n.args[0]) return this.has(this.find(n.args[0].ref));
    return n.kind === 'param' || n.kind === 'fill' || this.names.has(n.id) || n.name !== undefined;
  }

  /** `offsets` for a list that saves each step's `offset`; `savedOrders` for records saved per order; otherwise `saved`. */
  private savedHint(n: ItemOf<'fill'>): string {
    const value = 'ref' in n.value ? this.find(n.value.ref) : undefined;
    if (!value) return 'saved';
    if (value.kind === 'def' && value.op.kind === 'object') {
      // a record of several values, one per step of the loop: named after the loop's entry
      const entry = this.of(this.find(n.site[n.site.length - 1]));
      // (one record, not a list of them, when the loop takes one step at most)
      return /^(item|t)\d*$/.test(entry) ? 'saved' : `saved${entry[0].toUpperCase()}${entry.slice(1)}${n.how === 'maybe' ? '' : 's'}`;
    }
    if (value.kind === 'fill' && value.how === 'list') return 'saved'; // a list of lists
    const of = this.of(value);
    return /^t\d+$/.test(of) || /s$/.test(of) ? 'saved' : /(sh|ch|x|z)$/.test(of) ? `${of}es` : `${of}s`;
  }

  /** `row` for the entries of `rows`; otherwise `item`. */
  private entryHint(n: ItemOf<'loop'>): string {
    const src = 'ref' in n.over ? this.find(n.over.ref) : undefined;
    const of = src?.name ?? (src?.kind === 'def' && src.op.kind === 'field' ? src.op.name : undefined);
    return singular(of) ?? 'item';
  }
}

/** `row` from `rows`. Nothing for a name that is not a plain plural. */
const singular = (of: string | undefined) => (of && /[a-z]s$/i.test(of) && !/ss$/i.test(of) && of.length > 1 ? of.slice(0, -1) : undefined);
