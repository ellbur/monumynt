// The back end: intermediate language -> JavaScript.
//
// The intermediate language (il.ts) says what a function means and nothing
// about when anything runs. Everything here is that second question, and
// none of it knows about diagrams or flows. The aim is code a person would
// write:
//
//   a loop         is a `for ... of` loop
//   a fill         is a list declared before the loop and a `push` inside it
//                  (or, for a sum, a `let` and a `+=`)
//   a definition   is an expression: written where it is used if it is used
//                  once, otherwise a `const`
//
// A definition goes in the block it is written in and nowhere deeper:
// something worked out from the parameters alone stays outside every loop.
// Inside one block, statements are ordered so each comes after what it uses.
//
// Three things need more care, all to do with loops:
//
// 1. One loop, several fills. They share one `for`, because the loop is
//    written once.
//
// 2. A loop that needs its own result. If a list filled by a loop is used
//    inside that same loop (say, to divide each entry by the total), no
//    single `for` can do it: the list is not finished until the loop ends.
//    The loop then needs two passes. `phases` below finds this; store.ts
//    rewrites the function so the second pass walks what the first one
//    saved, and nothing is worked out twice. That is repeated until no loop
//    needs a second pass, and only then is code emitted.
//
// 3. A costly value that is only needed inside a loop. A definition is
//    worked out if and only if something needs its value (rule 2). A call
//    written outside a loop, used only inside it, must not run when the
//    loop takes no steps. See "When is a value needed" below: such a value
//    goes in an `if (list.length > 0)` block with the loop, or, where one
//    `if` cannot say it, in a `once` cell that works the value out the
//    first time it is asked for.
//
// Ops are taken to be pure, so leaving one out when nothing uses it changes
// nothing. A JavaScript exception is not part of the language: only cost
// decides what has to wait, so arithmetic and field reads never do.

import { flatten, needs, nest, reads, table, type Flat, type Fn, type Id, type Item, type ItemOf, type Path, type Table, type Val } from './il.js';
import { printIL } from './il-print.js';
import * as js from './js.js';
import { Names } from './names.js';
import { nothingMade, replay, type Split } from './store.js';

type Fill = ItemOf<'fill'>;
type Def = ItemOf<'def'>;

/** A definition that does some work: an op, not a constant. */
const isOp = (n: Item): n is Def => n.kind === 'def' && n.op.kind !== 'const';

/** What a block (a loop body, or the function body) has been asked to produce. */
interface Wanted {
  /** Values to hand back: the function's results. Only at the top. */
  values: Val[];
  /** Fills whose yield is in this very block. */
  pushes: Fill[];
  /** Fills whose yield is somewhere deeper: their loops run through this block. */
  through: Fill[];
}

/**
 * A thing to place in one block.
 *   def:    a `const` (or an expression written at its one use)
 *   push:   `list.push(value)`
 *   target: a fill that needs a `for` in this block. Targets of the same
 *           loop share a `for` where they can.
 */
interface Unit {
  key: string;
  kind: 'def' | 'push' | 'target';
  item: Item;
  /** Values used right here, in this block. */
  uses: Val[];
  /** Values used from inside the target's loop: they must have a name out here. */
  usesInside: Val[];
  /** For a target: the loop to write in this block, and the list it walks. */
  loop?: Id;
  source?: Val;
}

/**
 * When a value is needed, counted per step of the block it is written in:
 *   always     every step
 *   in:<loop>  exactly when that loop, in the same block, takes at least one step
 *   lazy       under some other condition, known only where the value is used
 */
type Need = 'always' | 'lazy' | `in:${string}`;

const both = (x: Need | undefined, y: Need): Need => (x === undefined || x === y ? y : x === 'always' || y === 'always' ? 'always' : 'lazy');

/** The helper a `once` cell uses. Emitted before the function when the function has such a cell. */
const onceHelper = (name: string) => `function ${name}(compute) {
  let ready = false;
  let value;
  return () => {
    if (!ready) {
      value = compute();
      ready = true;
    }
    return value;
  };
}
`;

/** One `for`: a loop, in one of its passes, with the fills it serves. */
interface For {
  key: string;
  loop: Id;
  /** 0 for a loop's first `for` in a block; more if it has to wait for an earlier one. */
  pass: number;
  source: Val;
  targets: Unit[];
}

class Compiler {
  private fn: Flat;
  private t: Table;
  /** Things made while giving second passes their saved values (store.ts). */
  private made = nothingMade();
  private names: Names;
  /** While looking for a loop that needs a second pass: walk the blocks, emit nothing. */
  private dry = false;
  private split: Split | undefined;
  /** Loops over saved records that unpack them in the loop header: the field reads, per loop. */
  private unpacked = new Map<Id, Array<{ key: string; def: Id }>>();
  /** Set once the function is final and `plan` has run: from then on, values wait until they are needed. */
  private planned = false;
  private live = new Set<Id>();
  /** The live things that read a value, by the value's id. */
  private users = new Map<Id, Item[]>();
  /** The live fills a loop helps to fill. */
  private filling = new Map<Id, Fill[]>();
  private needs = new Map<Id, Need>();
  private strictNeeds = new Map<Id, Need>();
  private looseFills = new Map<Id, Fill[]>();
  private loopNeeds = new Map<Id, Need>();
  private waits = new Map<Id, boolean>();
  /** Loops whose `for` sits in an `if (list.length > 0)` block. */
  private guarded = new Set<Id>();
  /** The name of the `once` helper, if the code uses it. */
  private onceName: string | undefined;
  /** Loops and fills that run even when their list may not be needed: what the two forms cannot yet express. */
  eager: Id[] = [];
  /** How many times a loop was given a second pass of its own. */
  rewrites = 0;
  /** How many lists were introduced to carry values to a second pass. */
  get savedLists(): number {
    return this.made.saved.size;
  }

  constructor(fn: Fn) {
    this.fn = flatten(fn);
    this.t = table(this.fn);
    this.names = new Names(this.fn, (id) => this.t.item(id), this.made);
  }

  private nameOf(n: Item): string {
    return this.names.of(n);
  }

  // -- What a loop needs from outside it --------------------------------------

  /**
   * The values a fill's loop reaches for from outside, when that loop is
   * written in a block `depth` loops deep: everything that lives no deeper
   * than that, found by walking back from the yielded value through whatever
   * lives inside the loop. The list the loop itself walks is not included.
   */
  private usedFromOutside(k: Fill, depth: number): Val[] {
    const found = new Map<Id, Val>();
    const seen = new Set<Id>();
    const visit = (v: Val) => {
      if ('lit' in v || seen.has(v.ref)) return;
      seen.add(v.ref);
      if (this.t.depth(v) <= depth) return void found.set(v.ref, v);
      const n = this.t.item(v.ref);
      if (n.kind === 'def') n.args.forEach(visit);
      else if (n.kind === 'fill') this.insideOf(n, this.t.depth(v)).forEach(visit);
      // an entry: the fill of its loop has already brought in the list it walks
    };
    this.insideOf(k, depth + 1).forEach(visit);
    return [...found.values()];
  }

  /** What a fill consumes: its value, and the list walked by each loop that fills it, from the `from`-th loop around its yield on. */
  private insideOf(k: Fill, from: number): Val[] {
    return [k.value, ...k.site.slice(Math.max(from, k.outside)).map((h) => this.t.loop(h).over)];
  }

  // -- One block ----------------------------------------------------------------

  /**
   * The statements of one block: the function body (`path` empty) or the body
   * of the last loop of `path`.
   */
  private body(path: Path, wanted: Wanted, finish?: (value: (v: Val) => js.Expr) => js.Stmt[]): js.Stmt[] {
    const t = this.t, depth = path.length;
    const here = (v: Val) => t.depth(v) === depth;

    // 1. Find everything that has to be placed in this block.
    const units = new Map<string, Unit>();
    /** The unit that produces a value in this block, if a statement is needed for it at all. */
    const producer = (v: Val): Unit | undefined => {
      if ('lit' in v || !here(v)) return undefined; // a constant, or something with a name further out already
      const n = t.item(v.ref);
      if (this.made.fieldOf.has(n.id) && this.unpacked.has(this.made.fieldOf.get(n.id)!.loop)) return undefined; // unpacked in the loop header
      if (n.kind === 'def') return units.get(`def:${n.id}`) ?? add({ key: `def:${n.id}`, kind: 'def', item: n, uses: n.args, usesInside: [] });
      if (n.kind === 'fill') return target(n);
      return undefined; // a parameter, or this loop's own entry
    };
    const add = (u: Unit): Unit => {
      units.set(u.key, u);
      [...u.uses, ...u.usesInside].forEach(producer);
      return u;
    };
    const target = (k: Fill): Unit => {
      const had = units.get(`target:${k.id}`);
      if (had) return had;
      const loop = k.site[depth];
      const source = t.loop(loop).over;
      return add({ key: `target:${k.id}`, kind: 'target', item: k, uses: [source], usesInside: this.usedFromOutside(k, depth), loop, source });
    };
    wanted.values.forEach(producer);
    const sinks = [
      ...wanted.through.map(target),
      ...wanted.pushes.map((k) => add({ key: `push:${k.id}`, kind: 'push', item: k, uses: [k.value], usesInside: [] })),
    ].sort((x, y) => t.position(x.item.id) - t.position(y.item.id));

    const dependencies = (u: Unit) => [...new Set([...u.uses, ...u.usesInside].map(producer).filter((d): d is Unit => !!d))];

    // 2. Share loops. Fills of one loop go in one `for`, unless one of them
    //    needs another's finished list: then it waits for a later pass.
    const loops = this.phases([...units.values()], dependencies);
    const forOf = (u: Unit) => loops.get(u.key)!;
    /** What the body of a `for` is asked for. */
    const inner = (l: For): Wanted => {
      const fills = l.targets.map((u) => u.item as Fill);
      return { values: [], pushes: fills.filter((k) => k.site.length === depth + 1), through: fills.filter((k) => k.site.length > depth + 1) };
    };
    const late = [...loops.values()].find((l) => l.pass > 0);
    if (this.dry) {
      // Looking for a loop that needs a second pass: report the outermost, emit nothing.
      if (late && !this.split) {
        const fills = (pick: (l: For) => boolean) => [...new Set(loops.values())].filter((l) => l.loop === late.loop && pick(l)).flatMap((l) => l.targets.map((u) => u.item as Fill));
        this.split = { depth, loop: late.loop, early: fills((l) => l.pass === 0), late: fills((l) => l.pass > 0) };
      }
      if (!this.split) for (const l of new Set(loops.values())) this.body([...path, l.loop], inner(l));
      return [];
    }
    if (late) throw new Error(`compile: ${late.loop} still needs a second pass`);

    // 3. Decide what gets a name. An unnamed definition used exactly once, by
    //    something in this same block, is written at its use. Anything used
    //    from inside a loop keeps a name, so it is worked out once, before the loop.
    const usedHere = new Map<string, number>();
    const pinned = new Set<string>();
    const count = (v: Val) => {
      const p = producer(v);
      if (p) usedHere.set(p.key, (usedHere.get(p.key) ?? 0) + 1);
    };
    const pin = (v: Val) => {
      const p = producer(v);
      if (p) pinned.add(p.key);
    };
    for (const u of units.values()) {
      if (u.kind !== 'target') u.uses.forEach(count);
      u.usesInside.forEach(pin);
    }
    for (const l of new Set(loops.values())) count(l.source);
    wanted.values.forEach(wanted.values.length > 1 ? pin : count);
    // A loop in an `if` block needs its list by name, for the test.
    for (const l of new Set(loops.values())) if (this.guarded.has(l.loop)) pin(l.source);
    const inline = (u: Unit) => u.kind === 'def' && !u.item.name && !pinned.has(u.key) && usedHere.get(u.key) === 1 && !this.isLazy(u.item.id);

    const value = (v: Val): js.Expr => {
      if ('lit' in v) return js.lit(v.lit);
      const n = t.item(v.ref);
      if (this.isLazy(n.id)) return { t: 'call', callee: js.id(this.nameOf(n)), args: [] }; // a `once` cell: ask it
      const p = producer(v);
      return p && inline(p) ? this.expression(n as Def, value) : js.id(this.nameOf(n));
    };

    // 4. Emit, each thing straight after what it depends on. A statement that
    //    waits for a loop to take a step goes in that loop's `if` block.
    const out: js.Stmt[] = [];
    let into = out;
    const done = new Set<string>();
    const open = new Set<Id>();
    const forOver = new Map<Id, For>([...loops.values()].map((l) => [l.loop, l]));
    /** The `if` block a unit belongs in, named by the loop the block holds. */
    const home = (u: Unit) => (u.kind === 'def' ? this.homeOf(u.item.id) : u.kind === 'target' ? this.loopHome(u.loop!) : undefined);
    /** Whether a unit sits in the block of `loop`, or in a block inside that one. */
    const within = (u: Unit, loop: Id) => {
      for (let h = home(u); h !== undefined; h = this.loopHome(h)) if (h === loop) return true;
      return false;
    };
    const emit = (u: Unit) => {
      if (u.kind === 'target') return emitFor(forOf(u));
      if (done.has(u.key)) return;
      const h = home(u);
      if (h !== undefined && !open.has(h)) {
        emitFor(forOver.get(h)!); // the block is written as a whole, and this is part of it
        if (!done.has(u.key)) throw new Error(`compile: ${u.item.id} was left out of its block`);
        return;
      }
      done.add(u.key);
      dependencies(u).forEach(emit);
      if (u.kind === 'push') {
        const k = u.item as Fill;
        if (k.how === 'sum') into.push({ t: 'add', name: this.nameOf(k), value: value(k.value) });
        else into.push({ t: 'expr', expr: { t: 'call', callee: { t: 'member', object: js.id(this.nameOf(k)), name: 'push' }, args: [value(k.value)] } });
      } else if (!inline(u)) {
        const init = this.expression(u.item as Def, value);
        // a `once` cell: the value is worked out the first time something asks for it
        into.push({ t: 'const', name: this.nameOf(u.item), init: this.isLazy(u.item.id) ? { t: 'call', callee: js.id(this.once()), args: [{ t: 'arrow', body: init }] } : init });
      }
    };
    const emitFor = (l: For) => {
      if (done.has(l.key)) return;
      const outer = this.loopHome(l.loop);
      if (outer !== undefined && !open.has(outer)) return emitFor(forOver.get(outer)!); // this loop is part of another's block
      done.add(l.key);
      const needs = l.targets.flatMap(dependencies);
      const guard = this.guarded.has(l.loop);
      if (guard) {
        // What the block reaches for from outside is worked out before the `if`, where the rest of the body can see it.
        const seen = new Set<string>();
        const hoist = (u: Unit) => {
          for (const d of u.kind === 'target' ? forOf(u).targets.flatMap(dependencies) : dependencies(u)) {
            if (!within(d, l.loop)) emit(d);
            else if (!seen.has(d.key)) {
              seen.add(d.key);
              hoist(d);
            }
          }
        };
        l.targets.forEach(hoist);
      } else needs.forEach(emit);
      // The fills that begin here: those this loop declares.
      for (const u of l.targets) {
        const k = u.item as Fill;
        if (k.outside !== depth) continue;
        if (k.how === 'sum') into.push({ t: 'let', name: this.nameOf(k), init: js.lit(0) });
        else into.push({ t: 'const', name: this.nameOf(k), init: { t: 'array', items: [] } });
      }
      // A loop over saved records unpacks them in its header: `for (const { order, cost } of saved)`.
      const fields = this.unpacked.get(l.loop);
      const binding = fields
        ? `{ ${fields.map((f) => [f.key, this.nameOf(t.item(f.def))]).map(([key, name]) => (key === name ? key : `${key}: ${name}`)).join(', ')} }`
        : this.nameOf(t.loop(l.loop));
      const loop = (): js.Stmt => ({ t: 'forOf', binding, iterable: value(l.source), body: this.body([...path, l.loop], inner(l)) });
      if (!guard) return void into.push(loop());
      // `if (list.length > 0) { what only the loop needs; the loop }`
      const outside = into;
      into = [];
      open.add(l.loop);
      needs.forEach(emit);
      into.push(loop());
      outside.push({ t: 'if', test: { t: 'binary', op: '>', left: { t: 'member', object: value(l.source), name: 'length' }, right: js.lit(0) }, body: into });
      open.delete(l.loop);
      into = outside;
    };
    for (const v of wanted.values) {
      const p = producer(v);
      if (p) emit(p);
    }
    sinks.forEach(emit);
    if (finish) out.push(...finish(value));
    return out;
  }

  // -- When is a value needed ---------------------------------------------------
  //
  // Take a table of rates fetched with a call, used to price each order:
  //
  //   const rates = loadRates(region);
  //   for (const order of orders) { ... rates ... }
  //
  // With no orders, nothing needs the rates, so the call must not happen.
  // The loop's list tells us in advance, so the code says so:
  //
  //   if (orders.length > 0) {
  //     const rates = loadRates(region);
  //     for (const order of orders) { ... rates ... }
  //   }
  //
  // Everything needed only by that loop goes in the same block, so there is
  // one `if`, however many values wait on it. A whole loop can wait in a
  // block too, when its list is only used there.
  //
  // One `if` cannot always say it. A value used by two unrelated loops, or
  // only by a loop inside a loop, is needed under a condition nobody can
  // test up front. Such a value becomes a `once` cell: `const rates =
  // once(() => loadRates(region))`, read as `rates()`. The first read works
  // it out and the rest reuse it.
  //
  // Only costly things ever wait: a call (other than `Math.`) or a loop.
  // Arithmetic, field reads and building lists or records are cheap and
  // nobody can tell whether they ran, so they stay put, unless they need a
  // value that waits, or the block they would join exists anyway.
  //
  // And a loop does not wait for another loop that takes the same steps
  // (the second loop over what a first one saved, say). Walking a list is
  // free exactly when the list is empty, which is exactly when the `if`
  // would have skipped it.

  /** Everything the results depend on. */
  private reachable(): Set<Id> {
    const live = new Set<Id>();
    const reach = (id: Id) => {
      if (live.has(id)) return;
      live.add(id);
      needs(this.t.item(id)).forEach(reach);
    };
    for (const r of this.fn.results) if ('ref' in r.value) reach(r.value.ref);
    return live;
  }

  /** Sets up the questions below. Called once, when the function is final. */
  private plan() {
    const t = this.t;
    this.live = this.reachable();
    for (const n of this.fn.items) {
      if (!this.live.has(n.id)) continue;
      for (const v of reads(n)) if ('ref' in v) this.users.set(v.ref, [...(this.users.get(v.ref) ?? []), n]);
      if (n.kind === 'fill') for (const h of n.site.slice(n.outside)) this.filling.set(h, [...(this.filling.get(h) ?? []), n]);
    }
    this.planned = true;
    for (const n of this.fn.items) {
      if (!this.live.has(n.id)) continue;
      if (isOp(n)) {
        const need = this.need(n.id);
        if (need.startsWith('in:') && this.mustWait(n.id)) this.guarded.add(need.slice(3));
      } else if (n.kind === 'loop') {
        const need = this.loopNeed(n.id);
        const home = this.loopHome(n.id);
        if (home !== undefined) this.guarded.add(home);
        // What neither form can say yet: these run whether or not their lists turn out to be needed.
        if (need === 'lazy') this.eager.push(n.id);
        for (const k of this.loose(n.id)) {
          // Not a loss if the value it gathers is worked out on every step anyway, for something
          // that is wanted whenever the loop runs: then the push costs nothing.
          const madeAnyway = 'lit' in k.value || (this.live.has(k.value.ref) && (!isOp(t.item(k.value.ref)) || this.needOf(k.value.ref, true) === 'always'));
          if (!madeAnyway) this.eager.push(k.id);
        }
        // A loop over saved values makes the first loop work all of them out. That is only right if
        // every step of this loop uses each one. If a saved value is used only now and then, the
        // first loop may have worked it out for nothing.
        if (this.made.reads.has(n.id) && 'ref' in n.over) {
          const fields = (this.made.fields.get(n.id) ?? []).filter((f) => this.live.has(f.def));
          const always = fields.length ? fields.every((f) => this.need(f.def) === 'always') : this.needOf(n.id) === 'always';
          if (!always) this.eager.push(n.over.ref);
        }
      }
    }
  }

  /**
   * A name shared by loops that take the same steps in the same block: two
   * loops over one list, or a loop over a list that another loop filled with
   * one entry per step (as a second loop over saved values does).
   */
  private sameSteps(loop: Id): string {
    const u = this.t.loop(loop), depth = u.in.length;
    const source = 'ref' in u.over ? this.t.item(u.over.ref) : undefined;
    if (source?.kind === 'fill' && source.how === 'list' && source.site.length === source.outside + 1 && source.outside === depth) return this.sameSteps(source.site[source.outside]);
    return `${'ref' in u.over ? u.over.ref : JSON.stringify(u.over.lit)}@${depth}`;
  }

  /**
   * The fills a loop declares that are not wanted every time the loop runs.
   * One `for` serves all of a loop's fills, so these are filled for nothing
   * whenever the loop runs for the sake of another. Not so if the fill is
   * wanted by a loop with the same steps as this one (and that loop runs
   * whenever this one does): then no steps there means no steps here.
   */
  private loose(loop: Id): Fill[] {
    let found = this.looseFills.get(loop);
    if (!found) {
      const need = this.loopNeed(loop), depth = this.t.loop(loop).in.length;
      found = (this.filling.get(loop) ?? []).filter((k) => {
        if (k.outside !== depth) return false;
        const own = this.need(k.id);
        if (own === need) return false;
        if (!own.startsWith('in:')) return true;
        // wanted by another loop: fine if that loop takes the same steps as this one, and runs whenever this one does
        const other = own.slice(3), runs = this.loopNeed(other);
        return !(this.sameSteps(other) === this.sameSteps(loop) && (runs === 'always' || runs === need));
      });
      this.looseFills.set(loop, found);
    }
    return found;
  }

  /** When the value of a definition or a fill is needed, per step of the block it belongs to. */
  private need(id: Id): Need {
    return this.needOf(id);
  }

  /**
   * The same for any value, the entry of a loop included.
   *
   * A value yielded to a fill counts as needed on every step, because the
   * `for` cannot skip one of its pushes. With `strictly`, yields to loose
   * fills (see `loose`) do not count: that asks whether something that is
   * really wanted needs the value.
   */
  private needOf(id: Id, strictly = false): Need {
    const cache = strictly ? this.strictNeeds : this.needs;
    const had = cache.get(id);
    if (had) return had;
    const depth = this.t.depth({ ref: id });
    // A use in the same block passes its own need on. A use one loop down, on every step of that loop,
    // means "when that loop takes a step". Anything else is only known at the use.
    const from = (path: Path, user: () => Need): Need => (path.length === depth ? user() : path.length === depth + 1 && user() === 'always' ? `in:${path[depth]}` : 'lazy');
    let need: Need | undefined;
    if (this.fn.results.some((r) => 'ref' in r.value && r.value.ref === id)) need = 'always';
    for (const m of this.users.get(id) ?? []) {
      if (m.kind === 'def') need = both(need, from(m.in, () => this.needOf(m.id, strictly)));
      else if (m.kind === 'fill') {
        if (strictly && this.loose(m.site[m.outside]).includes(m)) continue;
        need = both(need, from(m.site, () => 'always'));
      } else if (m.kind === 'loop') need = both(need, from(m.in, () => this.loopNeed(m.id)));
    }
    need ??= strictly ? 'lazy' : 'always';
    cache.set(id, need);
    return need;
  }

  /** When a loop is needed, per step of the block it is written in: when any of its lists is. */
  private loopNeed(loop: Id): Need {
    const had = this.loopNeeds.get(loop);
    if (had) return had;
    const depth = this.t.loop(loop).in.length;
    let need: Need | undefined;
    // a list that belongs further out is being filled for an outer loop: that is why this block runs at all
    for (const k of this.filling.get(loop) ?? []) need = both(need, k.outside < depth ? 'always' : this.need(k.id));
    need ??= 'always';
    this.loopNeeds.set(loop, need);
    return need;
  }

  /** Whether a definition has to wait until it is needed: it is costly, or it needs something that waits. */
  private mustWait(id: Id): boolean {
    const had = this.waits.get(id);
    if (had !== undefined) return had;
    const n = this.t.item(id);
    let waits = false;
    if (isOp(n) && this.need(id) !== 'always') {
      const costly = n.op.kind === 'method' || (n.op.kind === 'call' && !n.op.fn.startsWith('Math.'));
      const waiting = (v: Val) => 'ref' in v && this.t.item(v.ref).kind !== 'loop' && (this.t.depth(v) === n.in.length ? this.mustWait(v.ref) : this.isLazy(v.ref));
      waits = costly || n.args.some(waiting);
    }
    this.waits.set(id, waits);
    return waits;
  }

  /** Whether a definition is written as a `once` cell. */
  private isLazy(id: Id): boolean {
    return this.planned && isOp(this.t.item(id)) && this.need(id) === 'lazy' && this.mustWait(id);
  }

  /** The `if` block a definition is written in: the loop the block holds. */
  private homeOf(id: Id): Id | undefined {
    if (!this.planned) return undefined;
    const need = this.need(id);
    if (!need.startsWith('in:')) return undefined;
    const loop = need.slice(3);
    return this.guarded.has(loop) ? loop : this.loopHome(loop); // no block of its own: it goes where its loop goes
  }

  /** The `if` block a whole loop is written in, when its lists are only needed by another loop. */
  private loopHome(loop: Id): Id | undefined {
    if (!this.planned) return undefined;
    const need = this.loopNeed(loop);
    if (!need.startsWith('in:')) return undefined;
    // Walking a list costs nothing when the list is empty. So a loop never has to wait for
    // another that takes the same steps: when that one takes none, neither does this.
    // It only has to be where that one is, in case that one is itself waiting in a block.
    const other = need.slice(3);
    return this.sameSteps(other) === this.sameSteps(loop) ? this.loopHome(other) : other;
  }

  private once(): string {
    return (this.onceName ??= this.names.fresh('once'));
  }

  /** The helper functions the compiled code calls, as source text: empty unless a `once` cell was used. */
  helpers(): string {
    return this.onceName ? onceHelper(this.onceName) : '';
  }

  /**
   * Groups the fills that need a loop in one block into `for`s.
   *
   * Fills of the same loop share a `for` when they can. They cannot when one
   * of them depends, however indirectly, on the finished list of another:
   * that one has to wait for a later pass over the same loop. Two loops can
   * also wait on each other: loop A needs a list from loop B, which needs a
   * different list from loop A. Then one of them has to go first with only
   * part of its fills.
   *
   * So the `for`s are scheduled one at a time. A fill is ready when every
   * list it waits for is finished. Each round picks a loop and gives it a
   * `for` holding all its ready fills: a loop whose fills are all ready if
   * there is one (that `for` is whole, so nothing is lost by running it),
   * otherwise the loop of the earliest ready fill. A loop's first `for` is
   * pass 0, its next pass 1, and so on.
   */
  private phases(units: Unit[], dependencies: (u: Unit) => Unit[]): Map<string, For> {
    // every target a unit depends on, directly or through other units
    const upstream = new Map<string, Set<Unit>>();
    const reach = (u: Unit): Set<Unit> => {
      let s = upstream.get(u.key);
      if (s) return s;
      s = new Set();
      upstream.set(u.key, s);
      for (const d of dependencies(u)) {
        if (d.kind === 'target') s.add(d);
        for (const x of reach(d)) s.add(x);
      }
      return s;
    };
    const position = (u: Unit) => this.t.position(u.item.id);
    let waiting = units.filter((u) => u.kind === 'target').sort((x, y) => position(x) - position(y));
    const finished = new Set<Unit>();
    const passes = new Map<Id, number>();
    const byUnit = new Map<string, For>();
    while (waiting.length) {
      const ready = waiting.filter((u) => [...reach(u)].every((d) => finished.has(d)));
      if (!ready.length) throw new Error('compile: fills wait on each other in a circle');
      const whole = ready.find((u) => waiting.every((w) => w.loop !== u.loop || ready.includes(w)));
      const loop = (whole ?? ready[0]).loop!;
      const targets = ready.filter((u) => u.loop === loop);
      const pass = passes.get(loop) ?? 0;
      passes.set(loop, pass + 1);
      const l: For = { key: `for:${loop}:${pass}`, loop, pass, source: targets[0].source!, targets };
      for (const u of targets) {
        byUnit.set(u.key, l);
        finished.add(u);
      }
      waiting = waiting.filter((u) => !finished.has(u));
    }
    return byUnit;
  }

  /** The JavaScript a definition stands for. */
  private expression(n: Def, value: (v: Val) => js.Expr): js.Expr {
    return n.op.kind === 'const' ? js.lit(n.op.value) : js.op(n.op, n.args.map(value));
  }

  /** The top of the walk: the function body, asked for the results. */
  private top(finish?: (value: (v: Val) => js.Expr) => js.Stmt[]): js.Stmt[] {
    return this.body([], { values: this.fn.results.map((r) => r.value), pushes: [], through: [] }, finish);
  }

  /**
   * Step 1. Rewrites the function until no loop needs a second pass: each
   * one found (outermost first) is given a loop of its own over what the
   * first pass saved. Returns the function that is then emitted.
   */
  lower(): Flat {
    for (let round = 0; ; round++) {
      if (round > 500) throw new Error('compile: giving second passes their own loops did not finish');
      this.dry = true;
      this.split = undefined;
      this.top();
      this.dry = false;
      if (!this.split) break;
      this.fn = replay(this.t, this.split, this.made, (n, find) => {
        this.names.find = find;
        return this.nameOf(n);
      });
      this.rewrites++;
      this.t = table(this.fn);
      this.names.find = (id) => this.t.item(id);
    }
    // A loop over saved records unpacks them in its header, as long as the record is not also used whole.
    const live = this.reachable();
    for (const [loop, fields] of this.made.fields) {
      const used = fields.filter((f) => live.has(f.def)).sort((x, y) => x.at - y.at);
      const whole = [...live].some((id) => !used.some((f) => f.def === id) && reads(this.t.item(id)).some((v) => 'ref' in v && v.ref === loop));
      if (used.length && !whole) this.unpacked.set(loop, used);
    }
    return this.fn;
  }

  /** The function after step 1, without what the rewrite left unused, and written out with the names the JavaScript will use. */
  lowered(): { fn: Fn; text: string } {
    const flat = this.lower();
    const live = this.reachable();
    const fn = nest({ ...flat, items: flat.items.filter((n) => n.kind === 'param' || live.has(n.id)) });
    return { fn, text: printIL(fn, { names: this.names, unpacked: this.unpacked }) };
  }

  /** Steps 2 to 4: when things run, their order, their names. */
  compile(): js.Stmt {
    const fn = this.lower();
    this.plan();
    const params = fn.items.flatMap((n) => (n.kind === 'param' ? [n.name] : []));
    const body = this.top((value) => {
      if (fn.results.length === 1) return [{ t: 'return', expr: value(fn.results[0].value) }];
      return [{ t: 'return', expr: { t: 'object', props: fn.results.map((r) => [r.name, value(r.value)] as [string, js.Expr]) } }];
    });
    return { t: 'function', name: fn.name, params, body };
  }
}

/**
 * The function as it is after step 1: the same meaning, with every second
 * pass over a loop turned into a loop of its own that walks what the first
 * pass saved (store.ts). `rewrites` counts how many times that was done,
 * and `saved` the lists introduced to do it. For tests and for looking at.
 */
export function lowerIL(fn: Fn): { fn: Fn; rewrites: number; saved: number; text: string } {
  const c = new Compiler(fn);
  return { ...c.lowered(), rewrites: c.rewrites, saved: c.savedLists };
}

/** The compiled function as a syntax tree: one function declaration. Any helper it calls is not included. */
export function compileILToAst(fn: Fn): js.Stmt {
  return new Compiler(fn).compile();
}

/**
 * The compiled function, with what the back end can say about it:
 *   source  the JavaScript, as `compileIL` returns it
 *   eager   loops and fills that run even though their lists may turn out
 *           not to be needed, because neither an `if` block nor a `once` cell
 *           can hold them yet. Empty for most functions.
 */
export function compileILDetails(fn: Fn): { source: string; eager: Id[] } {
  const c = new Compiler(fn);
  const ast = c.compile();
  const helpers = c.helpers();
  return { source: (helpers ? `${helpers}\n` : '') + js.print(ast), eager: c.eager };
}

/**
 * The compiled function as JavaScript source: one function, taking the
 * parameters in order. It returns the result, or an object of the results
 * if there are several. If it needs the `once` helper, that comes first.
 */
export function compileIL(fn: Fn): string {
  return compileILDetails(fn).source;
}
