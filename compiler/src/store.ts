// Step 1 of the back end: a loop that needs its own result gets a second
// loop, and the second loop reads what the first one saved instead of
// working it out again. Intermediate language in, intermediate language out.
//
// The problem. Take "each order's share of the total cost":
//
//   costs, result <- loop order in orders:
//       cost = order.price * order.quantity
//       yield costs: cost
//       yield result: cost / total
//   total = sum(costs)
//
// The total needs every cost, so the loop must finish before any share can
// be worked out, and a second loop does the shares. That second loop needs
// each order's cost again. There is ONE definition of `cost` per order, and
// rule 2 says it is worked out once. Working it out a second time is not
// what the program says.
//
// What this does. It rewrites the function so the second pass is a loop of
// its own, over a list the first pass filled:
//
//   - The first pass saves, once per step, the values the second pass needs
//     and that it worked out anyway. One value: a plain list of it. Several:
//     a list of small records, one per step.
//   - The second pass walks that list. "Run the loop again and see the
//     values from last time" is exactly a loop over what was saved, in the
//     same order.
//   - A `maybe` loop takes one step at most, so what it saves is not a list
//     but one record or nothing, and its second pass is a `maybe` loop over
//     that.
//   - A loop inside the loop is treated the same way, one level down: its
//     saved list is one of the values the outer step saves.
//   - Nothing is saved for its own sake. A value only the second pass needs
//     is worked out there, from saved values. If all it needs is the element,
//     the original list is simply walked again: that list is the storage.
//   - A saved list is always a new list here. Where the function already
//     has a list of exactly the same values, compile.ts drops the new one
//     afterwards and reads the program's own (`shareLists` there).
//   - A value the first pass works out only in one case of a split cannot be
//     saved on every step. The step saves a record per case instead, made by
//     a `choose` over the split: { kind: 'courier', fee } or { kind: 'pickup' }.
//     The second pass's chooses over that split ask the record, and read the
//     value through `as`, so it is only ever read in its case. A yes/no split
//     has no tag, so its record holds the tested value: { rush, fee } or
//     { rush }. Loops and splits inside a case save their list or record
//     inside that case's record.
//   - Every value saved is saved held: `hold(fee)`, the value not worked out
//     yet. The second pass reads `ask(held)`. Whichever pass asks first
//     works it out, in the first pass's step, and the other gets the same
//     value. Nothing here can tell whether a saved value will be wanted, so
//     nothing here works one out to save it; compile.ts can tell, and takes
//     the hold off again wherever the value is worked out anyway (`settle`
//     there). The per-case record is held as well, since building it asks
//     which case came up. Not held: the value a split tests when the step
//     does save a record for that split.
//   - A costly value both passes may need, that no step and no case of the
//     first pass is sure to work out, is saved held with its step all the
//     same. What a held value reads is held too, if the second pass needs
//     it for itself.
//
// The result means the same, and in it no loop needs its own result, so
// when compile.ts writes the code every loop is one `for`. (compile.ts finds
// the loops that need this, one at a time, outermost first, and calls
// `replay` for each until none is left.) Two loops that came from one this
// way take the same steps in the same order. Here that is true by
// construction and nothing checks it.
//
// The same rewrite serves a second purpose. A list or total that rides
// along in a `for` it may not be wanted in is taken out the same way:
// compile.ts names it as the only `late` fill of its loop, and it becomes a
// loop of its own over what the rest saved, which can then wait in a `once`
// cell. Nothing here knows the difference.

import { extras, isCostly, isCut, needs, sameVal, type Flat, type Id, type Item, type ItemOf, type Path, type Table, type Val, type Work } from './il.js';
import { casesOf, type SplitKind } from './ops.js';

type Fill = ItemOf<'fill'>;

/** One loop in one block whose fills cannot all share a `for`. */
export interface Split {
  /** How many loops the block is inside. */
  depth: number;
  loop: Id;
  /** Fills that go in the first pass. */
  early: Fill[];
  /** Fills that have to wait for a finished list from the first pass. */
  late: Fill[];
}

/** What the back end remembers about the things it made. */
export interface Made {
  /** A made thing that stands for an original one, and takes its variable name. */
  aliasOf: Map<Id, Id>;
  /** A loop over a list of one saved value per step, and the definition that value came from. */
  elementIs: Map<Id, Id>;
  /** Loops that walk values a first pass saved (rather than a list the program asked to walk). */
  reads: Set<Id>;
  /** Lists introduced to carry values from one pass to the next. */
  saved: Set<Id>;
  /** Per loop that walks saved records: the field reads that unpack a record. */
  fields: Map<Id, Array<{ key: string; def: Id; at: number }>>;
  /** The same, from the field read's side. */
  fieldOf: Map<Id, { loop: Id; key: string; at: number }>;
  /**
   * Things both passes may work out, each for itself: the first pass only
   * works them out in one case of a split, so it cannot simply save them on
   * every step, and no case record could carry them (see `twice` in
   * compile.ts): needed in more cases than they were worked out in, in
   * several cases but not all, or outside the loop whose step has the case.
   */
  repeated: Set<Id>;
  /**
   * Per loop of a second pass: the reads, in its body, out of a saved record. `sure`: of something every
   * case's record holds, because the first pass has it on every step. Otherwise of what one case saved.
   */
  caseReads: Map<Id, Array<{ def: Id; sure: boolean }>>;
  /**
   * Held values as a second pass reads them back (a field of a saved record,
   * or the entry of a list of held values): still held, until asked.
   */
  cells: Set<Id>;
  count: number;
}

export const nothingMade = (): Made => ({ aliasOf: new Map(), elementIs: new Map(), reads: new Set(), saved: new Set(), fields: new Map(), fieldOf: new Map(), repeated: new Set(), caseReads: new Map(), cells: new Set(), count: 0 });

/** A copy that can be changed without changing the original. */
export const copyMade = (m: Made): Made => ({
  aliasOf: new Map(m.aliasOf), elementIs: new Map(m.elementIs), reads: new Set(m.reads), saved: new Set(m.saved),
  fields: new Map([...m.fields].map(([loop, fields]) => [loop, [...fields]])), fieldOf: new Map(m.fieldOf), repeated: new Set(m.repeated),
  caseReads: new Map([...m.caseReads].map(([loop, reads]) => [loop, [...reads]])), cells: new Set(m.cells), count: m.count,
});

/** The cases it takes to get somewhere, outermost first: `shape is a ring`, and inside that `filled is yes`. None: every step. */
type Ctx = Array<{ split: Id; case: string; /** How deep the tested value sits: the number of loops around it. */ at?: number }>;
const key = (ctx: Ctx) => ctx.map((e) => JSON.stringify([e.split, e.case])).join(' ');
/** Per thing, every list of cases it was reached in. */
type Marks = Map<Id, Map<string, Ctx>>;
const starts = (ctx: Ctx, by: Ctx) => by.length <= ctx.length && key(ctx.slice(0, by.length)) === key(by);
/** Notes that a thing was reached in these cases. False if that says nothing new: it was already reached in fewer. */
function note(marks: Marks, id: Id, ctx: Ctx): boolean {
  if (!marks.has(id)) marks.set(id, new Map());
  const had = marks.get(id)!;
  if ([...had.values()].some((one) => starts(ctx, one))) return false;
  had.set(key(ctx), ctx);
  return true;
}
/**
 * When a thing is reached, said simply: in the cases `base`, and then, if
 * `split` is there, in one of `cases` of that split.
 */
interface When {
  base: Ctx;
  split?: Id;
  cases?: string[];
}
const whenIn = (ctx: Ctx): When => (ctx.length ? { base: ctx.slice(0, -1), split: ctx[ctx.length - 1].split, cases: [ctx[ctx.length - 1].case] } : { base: [] });
const sameWhen = (a: When, b: When) => key(a.base) === key(b.base) && a.split === b.split && (a.cases ?? []).join('\n') === (b.cases ?? []).join('\n');
/** Whether being in the cases `ctx` is enough to be sure of `when`. */
const within = (ctx: Ctx, when: When) =>
  when.base.every((e) => ctx.some((x) => x.split === e.split && x.case === e.case)) && (when.split === undefined || ctx.some((x) => x.split === when.split && when.cases!.includes(x.case)));

/**
 * Says simply when a thing is reached, if that can be done. Reached in
 * every case of a split is reached whenever the split is.
 */
function settle(marks: Map<string, Ctx> | undefined, hows: Map<Id, SplitKind>): When | 'mixed' | undefined {
  if (!marks) return undefined;
  let all = [...marks.values()];
  for (let changed = true; changed; ) {
    changed = false;
    all = all.filter((ctx) => !all.some((one) => one !== ctx && one.length < ctx.length && starts(ctx, one)));
    for (const ctx of all) {
      if (!ctx.length) continue;
      const before = ctx.slice(0, -1), s = ctx[ctx.length - 1].split;
      const every = casesOf(hows.get(s)!).every((c) => all.some((one) => key(one) === key([...before, { split: s, case: c }])));
      if (every && !all.some((one) => key(one) === key(before))) {
        all.push(before);
        changed = true;
        break;
      }
    }
  }
  // (Reached in two cases of three is `mixed`: such a value could be saved in both records, but then
  // nothing could say, where it is read back, that it is only there in those two.)
  return all.length === 1 ? whenIn(all[0]) : 'mixed';
}

/** A split the first pass works out: how its value shows the case, the value, and where its choices are. */
interface Kept {
  how: SplitKind;
  test: Val;
  /** The block its choices are written in, and the cases they are reached in. Missing if the first pass has none of them. */
  home?: Path;
  ctx?: Ctx;
  /** All its choices in this loop. */
  asked: Id[];
}

/** How the second pass walks a loop: over the original list again, or over what the first pass saved. */
type Shape = { kind: 'again' } | { kind: 'saved'; list: Id; values: Id[] };

/**
 * Rewrites the function so the late fills of `split` are filled by a loop
 * of their own. `nameOf` gives the variable name a thing will have: saved
 * records use it for their keys, so `{ order, cost }` can be written and
 * read back as is.
 */
export function replay(t: Table, split: Split, made: Made, nameOf: (item: Item, find: (id: Id) => Item) => string): Flat {
  const d = split.depth;
  const inside = (v: Val) => t.depth(v) > d;
  /** The body of a loop, as a path. */
  const bodyOf = (h: Id): Path => [...t.loop(h).in, h];
  /** The loop just outside `h`, unless that is outside this block. */
  const parentOf = (h: Id) => (t.loop(h).in.length > d ? t.loop(h).in[t.loop(h).in.length - 1] : undefined);
  /** The loops that fill `k`, from this block's loop inward (`below`: leaving out the loop itself). */
  const walked = (k: Fill, below: boolean) => k.site.slice(Math.max(k.outside, below ? d + 1 : d));

  /**
   * The one late fill, if it is a list cut short where the loop stops (the
   * fill that says where stays in the first pass). The second pass cannot
   * walk the list again, since it would not know where to stop. So the
   * first pass saves what the second needs in a list cut short the same
   * way, and the second pass walks all of that: a plain loop, filling a
   * plain list.
   */
  const cut = split.late.length === 1 && isCut(split.late[0]) ? split.late[0] : undefined;

  const added: Item[] = [];
  const addedById = new Map<Id, Item>();
  const add = <I extends Item>(item: I): I => (added.push(item), addedById.set(item.id, item), item);
  const newId = (kind: string) => `${kind}#${++made.count}`;
  const find = (id: Id) => addedById.get(id) ?? t.item(id);
  const name = (id: Id) => nameOf(find(id), find);
  /** The key a saved value goes by in a record: its name, kept apart from another value of the same name (a held value beside what it held). */
  const keys = new Map<Id, string>(), keyTaken = new Map<string, Id>();
  const keyOf = (id: Id): string => {
    let key = keys.get(id);
    if (key === undefined) {
      key = name(id);
      while (keyTaken.has(key) && keyTaken.get(key) !== id) key = `${key}_`;
      keys.set(id, key);
      keyTaken.set(key, id);
    }
    return key;
  };

  // 1. What the first pass works out, and when. Most of it on every step.
  //    The value for one case of a choice only when that case comes up, and
  //    so with everything only it needs. So each thing is marked with the
  //    cases it takes to reach it from a fill of the first pass: none (every
  //    step), or `shape is a ring`, or a ring and then `filled is yes`.
  const firstValues: Marks = new Map();
  const firstLoops: Marks = new Map([[split.loop, new Map([['', []]])]]);
  const hows = new Map<Id, SplitKind>();
  /** The cases it takes to reach one case's value of a choice. Nothing, if it cannot be reached: a ring's value, where the shape is already known to be a dot. */
  const enter = (ctx: Ctx, op: Extract<Work, { kind: 'choose' }>, arm: number, test: Val): Ctx | undefined => {
    hows.set(op.split, op.how);
    const name = casesOf(op.how)[arm], known = ctx.find((e) => e.split === op.split);
    return known === undefined ? [...ctx, { split: op.split, case: name, at: t.depth(test) }] : known.case === name ? ctx : undefined;
  };
  /** Follows what a value reads, case by case. `stop` says where to go no further. */
  const follow = (values: Marks, loops: Marks, below: boolean, stop: (id: Id) => boolean) => {
    const value = (v: Val, ctx: Ctx) => {
      if ('lit' in v || !inside(v) || !note(values, v.ref, ctx) || stop(v.ref)) return;
      const n = t.item(v.ref);
      if (n.kind === 'def') {
        const op = n.op;
        // holding a value does not work it out. (A second pass that holds it builds what is held, to be asked for wherever the hold can reach.)
        if (op.kind === 'hold' && !below) return;
        n.args.forEach((arg, i) => {
          const there = op.kind === 'choose' && i > 0 ? enter(ctx, op, i - 1, n.args[0]) : ctx;
          if (there) value(arg, there);
        });
      } else if (n.kind === 'fill') fill(n, ctx);
    };
    const fill = (k: Fill, ctx: Ctx) => {
      // The case of a split tested inside the loops that fill `k` is the case of one step of
      // those loops: the step the read is on. The list is made by all their steps, whatever
      // case each is in. So such a case says nothing about them, and is left behind here:
      // a total of every item's price, read only for a gift, is still every item's price.
      ctx = ctx.filter((e) => (e.at ?? 0) <= k.outside);
      for (const h of walked(k, below)) {
        note(loops, h, ctx);
        value(t.loop(h).over, ctx);
      }
      value(k.value, ctx);
      // A list cut short and the fill that says where are worked out together, by one `for`:
      // whoever has the one has the other.
      if (k.by !== undefined) value({ ref: k.by }, ctx);
      if (k.how === 'first') for (const cut of t.fn.items) if (cut.kind === 'fill' && cut.by === k.id) value({ ref: cut.id }, ctx);
    };
    return fill;
  };
  split.early.forEach((k) => follow(firstValues, firstLoops, false, () => false)(k, []));
  /** When the first pass works a thing out: in which cases, `mixed` if no one list of cases says it, nothing if never. */
  const when = (id: Id) => settle((t.item(id).kind === 'loop' ? firstLoops : firstValues).get(id), hows);
  const isEarly = (id: Id) => {
    const w = when(id);
    return w !== undefined && w !== 'mixed' && w.split === undefined;
  };

  //    And when the second pass may ask for each thing: the same walk from
  //    the late fills. (It stops at what the first pass has on every step:
  //    that is saved, and nothing it reads is asked for again.)
  const lateValues: Marks = new Map();
  const lateLoopMarks: Marks = new Map();
  split.late.forEach((k) => follow(lateValues, lateLoopMarks, true, isEarly)(k, []));
  /** Whether the second pass only asks for a thing when the first pass had it. */
  const onlyIn = (asked: Map<string, Ctx> | undefined, had: When) => [...(asked?.values() ?? [])].every((late) => within(late, had));

  //    A split the first pass works out is one where all its choices sit in
  //    one block, test one value, and are reached in the same cases.
  const inLoop = (n: Item): n is ItemOf<'def'> => n.kind === 'def' && n.in[d] === split.loop;
  const kept = new Map<Id, Kept | 'no'>();
  for (const n of t.fn.items) {
    if (!inLoop(n) || n.op.kind !== 'choose') continue;
    const s = n.op.split, had = kept.get(s), test = n.args[0];
    if (had === 'no') continue;
    if ('lit' in test || (had && !sameVal(had.test, test))) {
      kept.set(s, 'no');
      continue;
    }
    const k: Kept = had ?? { how: n.op.how, test, asked: [] };
    k.asked.push(n.id);
    kept.set(s, k);
    const w = when(n.id);
    if (w === undefined) continue; // only the second pass has this one
    // one inside a case of its own split is just a value of that case: it does not say where the split is
    const inOwn = (ctx: Ctx) => ctx.some((e) => e.split === s);
    if ([...firstValues.get(n.id)!.values()].every(inOwn)) continue;
    const ctx = w === 'mixed' || (w.cases?.length ?? 1) > 1 ? undefined : w.split === undefined ? w.base : [...w.base, { split: w.split, case: w.cases![0] }];
    if (ctx === undefined || inOwn(ctx) || (k.home && (k.home.join(' ') !== n.in.join(' ') || key(k.ctx!) !== key(ctx)))) kept.set(s, 'no');
    else [k.home, k.ctx] = [n.in, ctx];
  }

  //    Where a thing the first pass has can be kept for the second. With
  //    the step it belongs to, if it is worked out on every step of its
  //    loop. With a case of a split, if it is worked out exactly when that
  //    case comes up, and the second pass only asks for it in that case.
  type Owner = { kind: 'loop'; h: Id } | { kind: 'case'; split: Id; cases: string[] };
  const goodSplit = new Map<Id, boolean>();
  const goodLoop = new Map<Id, boolean>();
  const ownerFor = (w: When, path: Path): Owner | undefined => {
    if (path.length <= d) return undefined;
    const h = path[path.length - 1];
    const runs = when(h);
    if (runs === undefined || runs === 'mixed' || !loopKeeps(h)) return undefined;
    if (sameWhen(w, runs)) return { kind: 'loop', h };
    const s = w.split === undefined ? undefined : kept.get(w.split);
    if (!s || s === 'no' || !s.home || s.home.join(' ') !== path.join(' ') || key(s.ctx!) !== key(w.base) || !splitKeeps(w.split!)) return undefined;
    return { kind: 'case', split: w.split!, cases: w.cases! };
  };
  /** Whether what a loop saves can be handed on: the loop runs on every step of the one around it, or in one case there. */
  const loopKeeps = (h: Id): boolean => {
    if (h === split.loop) return true;
    let is = goodLoop.get(h);
    if (is === undefined) {
      goodLoop.set(h, false);
      const runs = when(h);
      is = runs !== undefined && runs !== 'mixed' && onlyIn(lateLoopMarks.get(h), runs) && ownerFor(runs, t.loop(h).in) !== undefined;
      goodLoop.set(h, is);
    }
    return is;
  };
  /** Whether a split can have a saved record: the record itself has somewhere to be kept, and the second pass only splits there. */
  const splitKeeps = (s: Id): boolean => {
    let is = goodSplit.get(s);
    if (is === undefined) {
      goodSplit.set(s, false);
      const k = kept.get(s);
      is = !!k && k !== 'no' && !!k.home && k.asked.every((id) => onlyIn(lateValues.get(id), whenIn(k.ctx!))) && ownerFor(whenIn(k.ctx!), k.home) !== undefined;
      goodSplit.set(s, is);
    }
    return is;
  };
  const owner = (id: Id): Owner | undefined => {
    const w = when(id);
    if (w === undefined || w === 'mixed') return undefined;
    const o = ownerFor(w, t.path({ ref: id }));
    return o?.kind === 'case' && !onlyIn(lateValues.get(id), w) ? undefined : o;
  };

  /**
   * Whether both passes may work a thing out on one step: the first pass
   * has it in some case, and the second pass may ask for it in that case
   * too. (Not if the first has it only for a ring and the second only asks
   * for a dot.)
   */
  const mayRepeat = (id: Id): boolean => {
    const w = when(id);
    if (w === undefined) return false;
    if (w === 'mixed') return true;
    const agrees = (late: Ctx, split: Id, cases: string[]) => late.every((x) => x.split !== split || cases.includes(x.case));
    return [...(lateValues.get(id)?.values() ?? [])].some((late) => w.base.every((e) => agrees(late, e.split, [e.case])) && (w.split === undefined || agrees(late, w.split, w.cases!)));
  };

  // 2. What the second pass needs of it. Walking back from the late fills:
  //    a value the first pass has is saved, with its step or with its case;
  //    anything else will be worked out in the second pass, so its own
  //    inputs are needed in turn.
  //
  // 3. Then decide, loop by loop, how the second pass walks it. A loop is
  //    taken only after everything downstream of it and everything inside
  //    it, so by then all that will ever be saved at its level is known:
  //    deciding a loop only ever adds needs upstream of it, or to the loop
  //    around it.
  //
  //    A split whose cases save something gets a saved record, and the
  //    second pass then tells the case from the record, not from the value
  //    that was split. Which splits those are is only known at the end, and
  //    it changes what is needed (the record, not the value), so this is
  //    tried until it stops changing. Only the last try makes anything.
  const order = dependencyOrder(t.fn);
  const loops = t.fn.items.filter((n) => n.kind === 'loop').sort((x, y) => order.get(y.id)! - order.get(x.id)!);
  const records = new Map<Id, Id>();
  const recordOf = (s: Id, real: boolean): Id => {
    if (!real) return `record of ${s}`;
    let id = records.get(s);
    if (id === undefined) {
      const k = kept.get(s) as Kept;
      // named after the step it is saved with (`savedOrder`), or, inside another case, after the value that was split
      const o = ownerFor(whenIn(k.ctx!), k.home!)!;
      const of = o.kind === 'loop' ? name(o.h) : 'ref' in k.test ? name(k.test.ref) : 'item';
      // the choice itself is finished below, once it is known what each case saves
      id = add({ kind: 'def', id: newId('op'), name: /^(item|t)\d*$/.test(of) ? 'saved' : `saved${of[0].toUpperCase()}${of.slice(1)}`, op: { kind: 'choose', split: s, how: k.how }, args: [k.test], in: k.home! }).id;
      records.set(s, id);
    }
    return id;
  };
  /**
   * A costly value both passes may need, that no step and no case of the
   * first pass is sure to work out: it is held, not worked out, and the
   * held value saved with its step. Whichever pass asks first works it out,
   * and the other gets the same value.
   *
   * `under`: everything a held value reads. Asking for what was held works
   * those out too, in the first pass's step, whenever the asking happens.
   * So if the second pass needs one of them for itself, that one has to be
   * held as well, or it would be worked out once there and once here.
   */
  const holder = (id: Id, under: Set<Id>): Owner | undefined => {
    const n = t.item(id);
    if (n.kind !== 'def' || !isCostly(n) || n.in.length <= d || !(mayRepeat(id) || under.has(id))) return undefined;
    const h = n.in[n.in.length - 1], runs = when(h);
    return runs === undefined || runs === 'mixed' || !loopKeeps(h) ? undefined : { kind: 'loop', h };
  };
  const holds = new Map<Id, Id>();
  // (what an earlier rewrite holds, and the first pass still carries, stays held by the same `hold`)
  for (const n of t.fn.items) if (inLoop(n) && n.op.kind === 'hold' && 'ref' in n.args[0] && firstValues.has(n.id)) holds.set(n.args[0].ref, n.id);
  const heldBefore = new Set(holds.keys());
  /** The values this rewrite saves held, for its second pass to ask. */
  const asked = new Set<Id>();
  /** Whether a value is what a split with a saved record tests (`recorded`: the splits that get one). */
  const tested = (id: Id, recorded: Set<Id>) => [...kept].some(([s, k]) => k !== 'no' && recorded.has(s) && 'ref' in k.test && k.test.ref === id);
  /**
   * Whether a saved value is saved held. Every definition is, to begin
   * with: saving it as it is would work it out, and nothing here can tell
   * whether that is wanted. compile.ts takes the hold away again wherever
   * it can see that the value is worked out anyway. Not held: a case's own
   * name for a value, what a split with a saved record tests (the record
   * needs that to be built at all), and what is held already.
   */
  const holdable = (id: Id, recorded: Set<Id>) => {
    const n = t.item(id);
    return n.kind === 'def' && n.op.kind !== 'as' && n.op.kind !== 'hold' && n.op.kind !== 'ask' && n.op.kind !== 'const' && !made.cells.has(id) && !tested(id, recorded);
  };
  const holdOf = (id: Id, real: boolean): Id => {
    if (!real) return `hold of ${id}`;
    if (!holds.has(id)) holds.set(id, add({ kind: 'def', id: newId('hold'), op: { kind: 'hold' }, args: [{ ref: id }], in: (find(id) as ItemOf<'def'>).in }).id);
    return holds.get(id)!;
  };
  const plan = (recorded: Set<Id>, under: Set<Id>, real: boolean) => {
    const held = new Set<Id>(heldBefore);
    const savedAt = new Map<Id, Id[]>();
    const caseSaved = new Map<Id, Map<string, Id[]>>();
    const lateLoops = new Set<Id>([split.loop]);
    const repeated = new Set<Id>();
    const shapes = new Map<Id, Shape>();
    const savedIn = new Map<Id, Id>();
    const caseOf = new Map<Id, { split: Id; cases: string[]; sure?: true }>();
    const push = (list: Id[], id: Id) => void (list.includes(id) || list.push(id));
    const put = (o: Owner, id: Id, sure = false) => {
      if (o.kind === 'loop') {
        if (!savedAt.has(o.h)) savedAt.set(o.h, []);
        return push(savedAt.get(o.h)!, id);
      }
      if (!caseSaved.has(o.split)) caseSaved.set(o.split, new Map());
      const cases = caseSaved.get(o.split)!;
      for (const c of o.cases) {
        if (!cases.has(c)) cases.set(c, []);
        push(cases.get(c)!, id);
      }
      caseOf.set(id, { split: o.split, cases: o.cases, ...(sure ? { sure } : {}) });
      record(o.split);
    };
    /** The saved record of a split is one more value: of the step, or of the case the split is in. */
    const recordsNeeded = new Set<Id>();
    const record = (s: Id) => {
      if (recordsNeeded.has(s)) return;
      recordsNeeded.add(s);
      const k = kept.get(s) as Kept;
      // (held like any saved value: building the record needs the value its split tests)
      const id = recordOf(s, real);
      if (real) asked.add(id);
      put(ownerFor(whenIn(k.ctx!), k.home!)!, holdOf(id, real));
    };
    const seen = new Set<Id>();
    const need = (v: Val) => {
      if ('lit' in v || !inside(v) || seen.has(v.ref)) return;
      seen.add(v.ref);
      const here = t.item(v.ref);
      // asking again costs nothing: what is carried over is the held value that is asked
      // (unless a split tests the answer: then the first pass has the answer, and its record keeps that)
      if (here.kind === 'def' && here.op.kind === 'ask' && !tested(v.ref, recorded)) return need(here.args[0]);
      const o = owner(v.ref);
      if (o) {
        if (!holdable(v.ref, recorded)) return put(o, v.ref);
        held.add(v.ref);
        if (real) asked.add(v.ref);
        return put(o, holdOf(v.ref, real));
      }
      const kept = holder(v.ref, under);
      if (kept) {
        held.add(v.ref);
        if (real) asked.add(v.ref);
        return put(kept, holdOf(v.ref, real));
      }
      // worked out by the first pass, but not so that it can be kept: the second pass works it out for itself
      const n = t.item(v.ref);
      // (reported under the name of what it stands for; reading a saved value again is not work done twice)
      if ((mayRepeat(v.ref) || under.has(v.ref)) && (n.kind === 'fill' || (n.kind === 'def' && isCostly(n)))) repeated.add(made.aliasOf.get(v.ref) ?? v.ref);
      if (n.kind === 'def') {
        const told = n.op.kind === 'choose' && recorded.has(n.op.split);
        if (told) record((n.op as Extract<Work, { kind: 'choose' }>).split);
        n.args.forEach((arg, i) => (told && i === 0) || need(arg));
      } else if (n.kind === 'fill') needFill(n);
      // otherwise the entry of a loop only the second pass walks
    };
    const needFill = (k: Fill) => {
      need(k.value);
      if (k.by !== undefined) need({ ref: k.by });
      for (const h of walked(k, true)) lateLoops.add(h);
    };
    split.late.forEach(needFill);

    for (const u of loops) {
      const h = u.id;
      if (!lateLoops.has(h)) continue;
      let values = savedAt.get(h) ?? [];
      // (a list cut short: the entries as far as the first pass got)
      if (cut && h === split.loop && !values.length) values = [h];
      // Nothing saved but (at most) the entry: walk the original list again.
      if (values.every((v) => v === h) && !(cut && h === split.loop)) {
        shapes.set(h, { kind: 'again' });
        need(u.over);
        continue;
      }
      // One split's record and some plain values: the record of each case holds those too, and is
      // all the step saves. `{ kind: 'courier', parcel, fee }`, not `{ parcel, saved: { kind: 'courier', fee } }`.
      const whole = [...records].flatMap(([s, id]) => (holds.has(id) && values.includes(holds.get(id)!) ? [[s, holds.get(id)!] as const] : []));
      if (real && whole.length === 1 && values.length > 1) {
        const [s, record] = whole[0], k = kept.get(s) as Kept, all = casesOf(k.how);
        for (const v of values) {
          if (v === record) continue;
          caseOf.set(v, { split: s, cases: all, sure: true });
          // (the value a yes/no split tested is in its record already)
          if (!(k.how.kind === 'yesNo' && 'ref' in k.test && k.test.ref === v)) put({ kind: 'case', split: s, cases: all }, v, true);
        }
        values = [record];
      }
      const list = real ? savedList(h, values) : `list of ${h}`;
      shapes.set(h, { kind: 'saved', list, values });
      for (const v of values) savedIn.set(v, h);
      // the inner list is one more value of the outer step, or of the case the loop is in
      if (u.in.length > d) put(ownerFor(when(h) as When, u.in)!, list);
    }
    return { caseSaved, repeated, shapes, savedIn, caseOf, held };
  };
  let recorded = new Set<Id>(), under = new Set<Id>(heldBefore);
  for (;;) {
    const found = plan(recorded, under, false);
    const below = new Set<Id>();
    const reach = (v: Val) => {
      if ('lit' in v || !inside(v) || below.has(v.ref)) return;
      below.add(v.ref);
      const n = t.item(v.ref);
      if (n.kind === 'def') n.args.forEach(reach);
      else if (n.kind === 'fill') {
        reach(n.value);
        if (n.by !== undefined) reach({ ref: n.by });
        for (const h of walked(n, false)) reach(t.loop(h).over);
      }
    };
    for (const id of found.held) (t.item(id) as ItemOf<'def'>).args?.forEach(reach);
    if ([...found.caseSaved.keys()].every((s) => recorded.has(s)) && [...below].every((id) => under.has(id))) break;
    recorded = new Set([...recorded, ...found.caseSaved.keys()]);
    under = new Set([...under, ...below]);
  }
  const { caseSaved, repeated, shapes, savedIn, caseOf } = plan(recorded, under, true);
  for (const id of repeated) made.repeated.add(id);

  //    Finish the saved records: `choose(shape, ring: { kind: 'ring', length }, dot: { kind: 'dot' })`.
  //    Each case's record says which case it is, and holds what that case
  //    saved. For a tagged record that is its own tag again. For yes/no it
  //    is the value that was tested.
  const tagKey = (k: Kept) => (k.how.kind === 'tagged' ? k.how.field : 'ref' in k.test ? name(k.test.ref) : 'is');
  const keyIn = (s: Id, id: Id) => {
    const tag = tagKey(kept.get(s) as Kept), own = keyOf(id);
    return own === tag ? `${own}_` : own;
  };
  for (const [s, id] of records) {
    const k = kept.get(s) as Kept, shell = addedById.get(id) as ItemOf<'def'>;
    for (const c of casesOf(k.how)) {
      const values = caseSaved.get(s)?.get(c) ?? [];
      const tag: Val = k.how.kind === 'tagged' ? { lit: c } : k.test;
      shell.args.push({ ref: add({ kind: 'def', id: newId('op'), op: { kind: 'object', keys: [tagKey(k), ...values.map((v) => keyIn(s, v))] }, args: [tag, ...values.map((ref) => ({ ref }))], in: k.home! }).id });
    }
  }

  /**
   * Whether loop `h` takes one step at most (a `maybe` loop). What such a
   * loop saves is not a list but one record or nothing, and the second pass
   * is a `maybe` loop over that: `if (saved != null) { ... saved.rate ... }`.
   * Always a record, even for one value, so that a saved value that is
   * itself missing is not taken for "no step".
   */
  function oneStep(h: Id): boolean {
    return t.loop(h).maybe === true;
  }
  /** A list the function already has of exactly this value, one per step of loop `h`. (Not one the second pass is to fill.) */
  function listOf(h: Id, value: Id): Id | undefined {
    const site = bodyOf(h);
    const late = (n: Item) => split.late.some((k) => k.id === n.id);
    return t.fn.items.find((n) => n.kind === 'fill' && n.how === 'list' && n.outside === site.length - 1 && n.site.join(' ') === site.join(' ') && sameVal(n.value, { ref: value }) && !late(n))?.id;
  }
  /** The list the first pass fills for loop `h`: an existing list of exactly this, or a new one. */
  function savedList(h: Id, values: Id[]): Id {
    const site = bodyOf(h);
    const once = oneStep(h);
    const short = cut && h === split.loop;
    if (values.length === 1 && !once && !short) {
      const has = listOf(h, values[0]);
      if (has) return has;
    }
    let value = values[0];
    if (values.length > 1 || once) value = add({ kind: 'def', id: newId('op'), op: { kind: 'object', keys: values.map(keyOf) }, args: values.map((ref) => ({ ref })), in: site }).id;
    const list = add({ kind: 'fill', id: newId('saved'), how: short ? cut.how : once ? 'maybe' : 'list', ...(short ? { by: cut.by } : {}), site, outside: site.length - 1, value: { ref: value } });
    made.saved.add(list.id);
    return list.id;
  }

  // 4. Build the second pass: a copy of what it needs, in loops of its own.
  const lateLoopId = new Map<Id, Id>();
  const lateLoop = (h: Id): Id => {
    const had = lateLoopId.get(h);
    if (had) return had;
    const u = t.loop(h), shape = shapes.get(h)!, p = parentOf(h);
    const id = newId('uncollect');
    lateLoopId.set(h, id);
    const within = latePath(u.in);
    const over = shape.kind === 'again' ? late(u.over) : p ? late({ ref: shape.list }) : { ref: shape.list };
    // (a `maybe` loop walked again asks again whether its value is there, or whether anything was saved)
    // (and one that runs `when` a yes/no is true asks that again; over a saved record it asks whether the record is there)
    add({ kind: 'loop', id, over, ...(u.maybe ? { maybe: true as const } : {}), ...(u.when && shape.kind === 'again' ? { when: true as const } : {}), in: within });
    if (shape.kind === 'saved' || made.reads.has(h)) made.reads.add(id);
    if (made.cells.has(h) && shape.kind === 'again') made.cells.add(id);
    if (shape.kind === 'again') made.aliasOf.set(id, h); // the same entry, under the same name
    else if (shape.values.length === 1 && !oneStep(h)) made.elementIs.set(id, shape.values[0]); // one saved value per step: the entry *is* that value
    return id;
  };
  /** The second pass's version of a block: the same, with its own loops from this block's loop inward. */
  const latePath = (path: Path): Path => path.map((h, i) => (i < d ? h : lateLoop(h)));

  const lateValue = new Map<Id, Val>();
  /** The second pass's version of a value. */
  const late = (v: Val): Val => {
    if ('lit' in v) return v;
    if (!addedById.has(v.ref) && !inside(v)) return v;
    const had = lateValue.get(v.ref);
    if (had) return had;
    const built = build(v.ref);
    lateValue.set(v.ref, built);
    return built;
  };
  /** The second pass's version of a split's saved record, and of what says which case it is. */
  const lateRecord = (s: Id): Val => late({ ref: records.get(s)! });
  const lateTests = new Map<string, Val>();
  const lateTest = (s: Id): Val => {
    const k = kept.get(s) as Kept;
    if (k.how.kind === 'tagged') return lateRecord(s);
    // yes/no: the value that was tested. If the second pass has it anyway, that one; if not, the record's copy.
    if ('lit' in k.test || !inside(k.test)) return k.test;
    const where = caseOf.get(k.test.ref);
    if (savedIn.has(k.test.ref) || (where && where.split !== s)) return late(k.test);
    // (two splits of one value each have a record with a copy of it: one read serves both)
    const of = `${k.test.ref} ${k.home!.join(' ')}`;
    if (!lateTests.has(of)) {
      const read = add({ kind: 'def', id: newId('op'), op: { kind: 'field', name: tagKey(k) }, args: [lateRecord(s)], in: latePath(k.home!) });
      made.aliasOf.set(read.id, k.test.ref); // the same value, under the same name
      lateTests.set(of, { ref: read.id });
    }
    return lateTests.get(of)!;
  };
  const lateAs = new Map<string, Val>();
  /** Notes that `as` is the saved value `saved` read back: if that is a held value, so is this. */
  const cell = (as: Id, saved: Id) => {
    const n = find(saved), is = find(as);
    if (is.kind === 'def' && is.op.kind === 'hold') return; // (a hold copied over is a hold, not a read of one)
    if ((n.kind === 'def' && n.op.kind === 'hold') || made.cells.has(saved)) made.cells.add(as);
  };
  const build = (id: Id): Val => {
    // held by the first pass: ask what it held
    const held = asked.has(id) ? holds.get(id) : undefined;
    if (held !== undefined) return { ref: add({ kind: 'def', id: newId('ask'), op: { kind: 'ask' }, args: [late({ ref: held })], in: latePath((find(id) as ItemOf<'def'>).in) }).id };
    const where = caseOf.get(id);
    if (where !== undefined) {
      // saved with a case: read from the record, as that case
      const k = kept.get(where.split) as Kept, within = latePath(k.home!);
      if (k.how.kind === 'yesNo' && 'ref' in k.test && k.test.ref === id) return lateTest(where.split);
      let from = lateRecord(where.split);
      // (what every case's record holds is read from the record as it is)
      if (!where.sure) {
        const at = `${where.split} ${where.cases[0]}`;
        const shown = k.how.kind === 'yesNo' ? { at: tagKey(k) } : {};
        if (!lateAs.has(at)) lateAs.set(at, { ref: add({ kind: 'def', id: newId('op'), op: { kind: 'as', split: where.split, how: k.how, case: where.cases[0], ...shown }, args: [from], in: within }).id });
        from = lateAs.get(at)!;
      }
      const read = add({ kind: 'def', id: newId('op'), op: { kind: 'field', name: keyIn(where.split, id) }, args: [from], in: within });
      made.aliasOf.set(read.id, id);
      cell(read.id, id);
      const loop = within[within.length - 1];
      made.caseReads.set(loop, [...(made.caseReads.get(loop) ?? []), { def: read.id, sure: where.sure === true }]);
      return { ref: read.id };
    }
    const h = savedIn.get(id);
    if (h !== undefined) {
      const shape = shapes.get(h) as Extract<Shape, { kind: 'saved' }>;
      const el = lateLoop(h);
      if (shape.values.length === 1 && !oneStep(h)) {
        cell(el, id);
        return { ref: el };
      }
      const key = keyOf(id);
      const read = add({ kind: 'def', id: newId('op'), op: { kind: 'field', name: key }, args: [{ ref: el }], in: latePath(bodyOf(h)) });
      made.aliasOf.set(read.id, id);
      cell(read.id, id);
      field(el, key, read.id, shape.values.indexOf(id));
      return { ref: read.id };
    }
    const n = t.item(id);
    switch (n.kind) {
      case 'loop':
        return { ref: lateLoop(n.id) };
      case 'def': {
        // holding again what this pass asks for: that is the held value it was given
        if (n.op.kind === 'hold') {
          const inner = late(n.args[0]), asks = 'ref' in inner ? addedById.get(inner.ref) : undefined;
          if (asks?.kind === 'def' && asks.op.kind === 'ask') return asks.args[0];
        }
        // a choice of a split with a saved record tells the case from the record, which the compiler made: its tag needs no check
        const told = n.op.kind === 'choose' && records.has(n.op.split);
        const op: Work = told ? { ...(n.op as Extract<Work, { kind: 'choose' }>), closed: true } : n.op;
        const copy = add({ kind: 'def', id: newId('op'), op, args: n.args.map((arg, i) => (told && i === 0 ? lateTest((n.op as Extract<Work, { kind: 'choose' }>).split) : late(arg))), in: latePath(n.in) });
        made.aliasOf.set(copy.id, n.id);
        cell(copy.id, n.id);
        // a field read that unpacked a saved record still does, on the list walked again
        const was = made.fieldOf.get(n.id), first = copy.args[0];
        if (was && first && 'ref' in first && first.ref === lateLoopId.get(was.loop)) field(first.ref, was.key, copy.id, was.at);
        // nor does a read out of a case's record stop being one
        for (const reads of [...made.caseReads.values()]) {
          const read = reads.find((x) => x.def === n.id);
          if (read) made.caseReads.set(copy.in[copy.in.length - 1], [...(made.caseReads.get(copy.in[copy.in.length - 1]) ?? []), { ...read, def: copy.id }]);
        }
        return { ref: copy.id };
      }
      case 'fill': {
        const copy = add({ kind: 'fill', id: newId(made.saved.has(n.id) ? 'saved' : 'collect'), how: n.how, ...extras(n), site: latePath(n.site), outside: n.outside, value: late(n.value) });
        lateValue.set(n.id, { ref: copy.id });
        // (cut short by the second pass's own copy of the fill that says where)
        if (n.by !== undefined) copy.by = (late({ ref: n.by }) as { ref: Id }).ref;
        made.aliasOf.set(copy.id, n.id);
        if (made.saved.has(n.id)) made.saved.add(copy.id);
        return { ref: copy.id };
      }
      default:
        throw new Error(`replay: ${n.id} cannot be inside a loop`);
    }
  };
  /** Notes that `def` reads field `key` (the record's `at`-th) of the records `loop` walks. */
  const field = (loop: Id, key: string, def: Id, at: number) => {
    if (!made.fields.has(loop)) made.fields.set(loop, []);
    made.fields.get(loop)!.push({ key, def, at });
    made.fieldOf.set(def, { loop, key, at });
  };

  const moved = new Map<Id, Item>(split.late.map((k) => [k.id, { ...k, site: latePath(k.site), value: late(k.value) }]));
  // (walking all of a list that was cut short is cutting short: the second pass's list is a plain one)
  if (cut) {
    const { by: _, ...plain } = moved.get(cut.id) as Fill;
    moved.set(cut.id, { ...plain, how: 'list' });
  }
  // A list cut short by a fill that has now gone to the second pass, and was not taken along: nothing
  // reads it (the fills of a pass are the ones something needs). It cannot stay, cut short by a fill of
  // another loop, so it goes, with whatever was written from it.
  const items = [...t.fn.items.map((n) => moved.get(n.id) ?? n), ...added];
  const gone = new Set<Id>();
  for (let again = true; again; ) {
    again = false;
    for (const n of items) {
      if (gone.has(n.id) || n.kind === 'param') continue;
      const orphan = n.kind === 'fill' && n.by !== undefined && moved.has(n.by) !== moved.has(n.id);
      if (!orphan && !needs(n).some((id) => gone.has(id)) && !(n.kind === 'def' && n.in.some((h) => gone.has(h)))) continue;
      gone.add(n.id);
      again = true;
    }
  }
  return { ...t.fn, items: items.filter((n) => !gone.has(n.id)) };
}

/** A number per item, larger than those of everything the item needs. */
function dependencyOrder(fn: Flat): Map<Id, number> {
  const byId = new Map(fn.items.map((n) => [n.id, n]));
  const order = new Map<Id, number>();
  let next = 0;
  const visit = (id: Id) => {
    if (order.has(id)) return;
    order.set(id, -1);
    for (const dep of needs(byId.get(id)!)) visit(dep);
    order.set(id, next++);
  };
  fn.items.forEach((n) => visit(n.id));
  return order;
}
