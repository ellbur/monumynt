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
//   - A loop inside the loop is treated the same way, one level down: its
//     saved list is one of the values the outer step saves.
//   - Nothing is saved for its own sake. A value only the second pass needs
//     is worked out there, from saved values. If all it needs is the element,
//     the original list is simply walked again: that list is the storage.
//   - If the function already has a list of exactly the value to be saved,
//     that list is used and no new one is made.
//
// The result means the same, and in it no loop needs its own result, so
// when compile.ts writes the code every loop is one `for`. (compile.ts finds
// the loops that need this, one at a time, outermost first, and calls
// `replay` for each until none is left.) Two loops that came from one this
// way take the same steps in the same order. Here that is true by
// construction and nothing checks it.

import { needs, sameVal, type Flat, type Id, type Item, type ItemOf, type Path, type Table, type Val } from './il.js';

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
   * every step. (Not handled yet: see `twice` in compile.ts.)
   */
  repeated: Set<Id>;
  count: number;
}

export const nothingMade = (): Made => ({ aliasOf: new Map(), elementIs: new Map(), reads: new Set(), saved: new Set(), fields: new Map(), fieldOf: new Map(), repeated: new Set(), count: 0 });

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

  const added: Item[] = [];
  const addedById = new Map<Id, Item>();
  const add = <I extends Item>(item: I): I => (added.push(item), addedById.set(item.id, item), item);
  const newId = (kind: string) => `${kind}#${++made.count}`;
  const find = (id: Id) => addedById.get(id) ?? t.item(id);
  const name = (id: Id) => nameOf(find(id), find);

  // 1. What the first pass works out anyway, on every step. The value for
  //    one case of a choice is not that: the first pass works it out only
  //    when the case comes up. Such a value is `maybe` early, and so is
  //    everything only it needs.
  const earlyValues = new Set<Id>();
  const earlyLoops = new Set<Id>([split.loop]);
  const maybeEarly = new Set<Id>();
  const markEarly = (v: Val, sure = true) => {
    if ('lit' in v || !inside(v)) return;
    if (earlyValues.has(v.ref) || (!sure && maybeEarly.has(v.ref))) return;
    (sure ? earlyValues : maybeEarly).add(v.ref);
    const n = t.item(v.ref);
    if (n.kind === 'def') n.args.forEach((arg, i) => markEarly(arg, sure && !(n.op.kind === 'choose' && i > 0)));
    else if (n.kind === 'fill') markEarlyFill(n, sure);
  };
  const markEarlyFill = (k: Fill, sure = true) => {
    for (const h of walked(k, false)) {
      if (sure) earlyLoops.add(h);
      markEarly(t.loop(h).over, sure);
    }
    markEarly(k.value, sure);
  };
  split.early.forEach((k) => markEarlyFill(k));
  const isEarly = (id: Id) => (t.item(id).kind === 'loop' ? earlyLoops.has(id) : earlyValues.has(id));

  // 2. What the second pass needs of it. Walking back from the late fills:
  //    a value the first pass has is saved, at the level of its innermost
  //    loop; anything else will be worked out in the second pass, so its own
  //    inputs are needed in turn.
  const savedAt = new Map<Id, Id[]>();
  const lateLoops = new Set<Id>([split.loop]);
  const save = (h: Id, id: Id) => {
    const list = savedAt.get(h) ?? [];
    savedAt.set(h, list);
    if (!list.includes(id)) list.push(id);
  };
  const seen = new Set<Id>();
  const need = (v: Val) => {
    if ('lit' in v || !inside(v) || seen.has(v.ref)) return;
    seen.add(v.ref);
    const path = t.path(v);
    if (isEarly(v.ref)) return save(path[path.length - 1], v.ref);
    // worked out by the first pass in some case only: the second pass works it out for itself
    if (maybeEarly.has(v.ref)) made.repeated.add(made.aliasOf.get(v.ref) ?? v.ref);
    const n = t.item(v.ref);
    if (n.kind === 'def') n.args.forEach(need);
    else if (n.kind === 'fill') needFill(n);
    // otherwise the entry of a loop only the second pass walks
  };
  const needFill = (k: Fill) => {
    need(k.value);
    for (const h of walked(k, true)) lateLoops.add(h);
  };
  split.late.forEach(needFill);

  // 3. Decide, loop by loop, how the second pass walks it. A loop is taken
  //    only after everything downstream of it and everything inside it, so
  //    by then all that will ever be saved at its level is known: deciding a
  //    loop only ever adds needs upstream of it, or to the loop around it.
  const order = dependencyOrder(t.fn);
  const shapes = new Map<Id, Shape>();
  const savedIn = new Map<Id, Id>();
  const loops = t.fn.items.filter((n) => n.kind === 'loop').sort((x, y) => order.get(y.id)! - order.get(x.id)!);
  for (const u of loops) {
    const h = u.id;
    if (!lateLoops.has(h)) continue;
    const values = savedAt.get(h) ?? [];
    // Nothing saved but (at most) the entry: walk the original list again.
    if (!earlyLoops.has(h) || values.every((v) => v === h)) {
      shapes.set(h, { kind: 'again' });
      need(u.over);
      continue;
    }
    const list = savedList(h, values);
    shapes.set(h, { kind: 'saved', list, values });
    for (const v of values) savedIn.set(v, h);
    const p = parentOf(h);
    if (p) save(p, list); // the inner list is one more value of the outer step
  }

  /** The list the first pass fills for loop `h`: an existing list of exactly this, or a new one. */
  function savedList(h: Id, values: Id[]): Id {
    const site = bodyOf(h);
    if (values.length === 1) {
      const has = t.fn.items.find((n) => n.kind === 'fill' && n.how === 'list' && n.outside === site.length - 1 && n.site.join(' ') === site.join(' ') && sameVal(n.value, { ref: values[0] }));
      if (has) return has.id;
    }
    let value = values[0];
    if (values.length > 1) value = add({ kind: 'def', id: newId('op'), op: { kind: 'object', keys: values.map(name) }, args: values.map((ref) => ({ ref })), in: site }).id;
    const list = add({ kind: 'fill', id: newId('saved'), how: 'list', site, outside: site.length - 1, value: { ref: value } });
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
    add({ kind: 'loop', id, over, in: within });
    if (shape.kind === 'saved' || made.reads.has(h)) made.reads.add(id);
    if (shape.kind === 'again') made.aliasOf.set(id, h); // the same entry, under the same name
    else if (shape.values.length === 1) made.elementIs.set(id, shape.values[0]); // one saved value per step: the entry *is* that value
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
  const build = (id: Id): Val => {
    const h = savedIn.get(id);
    if (h !== undefined) {
      const shape = shapes.get(h) as Extract<Shape, { kind: 'saved' }>;
      const el = lateLoop(h);
      if (shape.values.length === 1) return { ref: el };
      const key = name(id);
      const read = add({ kind: 'def', id: newId('op'), op: { kind: 'field', name: key }, args: [{ ref: el }], in: latePath(bodyOf(h)) });
      made.aliasOf.set(read.id, id);
      field(el, key, read.id, shape.values.indexOf(id));
      return { ref: read.id };
    }
    const n = t.item(id);
    switch (n.kind) {
      case 'loop':
        return { ref: lateLoop(n.id) };
      case 'def': {
        const copy = add({ kind: 'def', id: newId('op'), op: n.op, args: n.args.map(late), in: latePath(n.in) });
        made.aliasOf.set(copy.id, n.id);
        // a field read that unpacked a saved record still does, on the list walked again
        const was = made.fieldOf.get(n.id), first = copy.args[0];
        if (was && first && 'ref' in first && first.ref === lateLoopId.get(was.loop)) field(first.ref, was.key, copy.id, was.at);
        return { ref: copy.id };
      }
      case 'fill': {
        const copy = add({ kind: 'fill', id: newId(made.saved.has(n.id) ? 'saved' : 'collect'), how: n.how, site: latePath(n.site), outside: n.outside, value: late(n.value) });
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
  return { ...t.fn, items: [...t.fn.items.map((n) => moved.get(n.id) ?? n), ...added] };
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
