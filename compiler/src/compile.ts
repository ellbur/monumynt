// The back end: intermediate language -> JavaScript.
//
// The intermediate language (il.ts) says what a function means and nothing
// about when anything runs. Everything here is that second question, and
// none of it knows about diagrams or flows. The aim is code a person would
// write:
//
//   a loop         is a `for ... of` loop
//   a `maybe` loop (one step if its value is there, none if it is missing)
//                  is `if (value != null) { ... }`, or `value != null ? x :
//                  null` when the step only settles what the loop hands back
//   a fill         is a list declared before the loop and a `push` inside it
//                  (or, for a sum, a `let` and a `+=`; for a `maybe` fill,
//                  a `let` that starts as `null` and an assignment; for an
//                  `every` fill, a `let` that starts as `true` and, at the
//                  first step that says otherwise, `= false` and a `break`)
//   a `when` loop  (one step if a yes/no is true) is `if (complete) { ... }`
//   a definition   is an expression: written where it is used if it is used
//                  once, otherwise a `const`
//   a choice       between the cases of a split is `test ? a : b`, or an
//                  `if` statement with a block per case when a case needs
//                  statements of its own (see "A split as an `if` statement").
//                  The test is written here and nowhere earlier
//
// A definition goes in the block it is written in and nowhere deeper:
// something worked out from the parameters alone stays outside every loop.
// Inside one block, statements are ordered so each comes after what it uses.
//
// Three things need more care, all to do with loops:
//
// 1. One loop, several fills. They share one `for`, because the loop is
//    written once. The exception is a fill that takes work of its own and
//    may not be wanted when the loop runs: it gets a loop of its own, which
//    can wait (see "A list that may not be wanted gets a loop of its own").
//    Sharing the `for` is the clever form and is kept only where it is sure
//    to waste nothing; where that is not sure, the fill is split off. At
//    the end, loops that the splitting left apart for no reason are put
//    back into one `for` (see "Loops that were one loop go back into one").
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
//    first time it is asked for. A whole loop can wait in either, too.
//
// 4. A loop that may stop early. An `every` fill asks its steps in order and
//    no further than the first that says no, so its `for` may `break`
//    there, as long as everything else that `for` fills is read only where
//    the fill came out true (then the loop ran to its end after all). A
//    loop that breaks never shares a `for` with one that has to finish.
//    See "A loop that stops early".
//
// A `maybe` loop goes through all of the above as any loop does. What is
// particular to it: its entry is the value it tested (`entriesAsValues`);
// asking whether a value is there is no work, so one with nothing costly in
// it never waits (`free`); and for a second pass it saves one record or
// nothing, which a `maybe` loop reads back (`oneEach`, and store.ts).
//
// Ops are taken to be pure, so leaving one out when nothing uses it changes
// nothing. A JavaScript exception is not part of the language: only cost
// decides what has to wait, so arithmetic and field reads never do.

import { flatten, isCostly, isCut, needs, nest, reads, sameVal, table, type Flat, type Fn, type Id, type Item, type ItemOf, type Path, type Table, type Val, type Work } from './il.js';
import { printIL } from './il-print.js';
import * as js from './js.js';
import { Names } from './names.js';
import { casesOf, type SplitKind } from './ops.js';
import { copyMade, nothingMade, replay, type Made, type Split } from './store.js';

type Fill = ItemOf<'fill'>;
type Def = ItemOf<'def'>;

/** A definition that does some work: an op, not a constant. */
const isOp = (n: Item): n is Def => n.kind === 'def' && n.op.kind !== 'const';


/** `shape as circle`: its argument under another name. It is never a statement of its own. */
const isAs = (n: Item): boolean => n.kind === 'def' && n.op.kind === 'as';
/** `hold(fee)`: a value kept without being worked out. Written as the `once` cell of what it holds, not called. */
const isHold = (n: Item): boolean => n.kind === 'def' && n.op.kind === 'hold';
const aHold = (n: Item): n is Def => isHold(n);
/** `ask(held)`: the value a cell holds. Written as a call of the cell at each use: `fee()`. */
const isAsk = (n: Item): boolean => n.kind === 'def' && n.op.kind === 'ask';
const anAsk = (n: Item): n is Def => isAsk(n);
/** How many cases a `choose` picks between: 0 for anything else. */
const choices = (n: Item) => (n.kind === 'def' && n.op.kind === 'choose' ? casesOf(n.op.how).length : 0);

/** Whether a definition is a `choose` over a tagged record: its value is tested once per case, and once more to say what it was if it is in none. */
const isTagged = (n: Item) => n.kind === 'def' && n.op.kind === 'choose' && n.op.how.kind === 'tagged' && (!n.op.closed || n.op.how.cases.length > 2);

/**
 * The statements that leave a `for` with what a `first` fill found:
 * `name = found; break;`, where `found` is there. A choice between a
 * record and nothing is written as the `if` it is:
 *
 *   if (token.kind === 'break') {
 *     stopped = { kind: 'break', token };
 *     break;
 *   }
 *
 * `before`: the statements written so far in this block, if `found` is a
 * variable that nothing else reads. Where they end with that variable
 * being settled by an `if` with a branch per case, the leaving is written
 * into the branches, and the variable is not needed.
 */
/**
 * A fill that stops its loop and the lists it cuts short are made by one
 * `for`, so they go to the same pass: all of them wait if the stopping
 * fill has to, or if one of the lists has to along with something else.
 * (One such list waiting alone is fine: the first pass saves what it needs,
 * cut short the same way. See `cut` in store.ts.)
 */
function together(split: Split): Split {
  let { early, late } = split;
  const wait = (pick: (k: Fill) => boolean) => {
    if (!early.some(pick)) return false;
    [late, early] = [[...late, ...early.filter(pick)], early.filter((k) => !pick(k))];
    return true;
  };
  for (let again = true; again; ) {
    again = false;
    for (const k of late) {
      if (k.how === 'first' && wait((c) => c.by === k.id)) again = true;
      if (k.by !== undefined && late.length > 1 && wait((f) => f.id === k.by)) again = true;
    }
  }
  return { ...split, early, late };
}

/** Whether a statement names a variable anywhere in it. */
const mentions = (s: js.Stmt, name: string): boolean => new RegExp(`(^|[^\\w$.])${name.replace(/\$/g, '\\$')}([^\\w$]|$)`).test(js.print(s));

function leaveWith(name: string, found: js.Expr, before?: js.Stmt[]): js.Stmt[] {
  const leave = (e: js.Expr): js.Stmt[] => [{ t: 'assign', name, value: e }, { t: 'break' }];
  /** `a !== b` for `a === b`; otherwise as `js.not`. */
  /** `if (a) { } else { rest }` as `if (!a) { rest }`, and `if (!a) { if (b) { .. } }` as `if (!a && b) { .. }`. */
  const unless = (test: js.Expr, rest: js.Stmt[]): js.Stmt[] => {
    if (!rest.length) return [];
    const [one] = rest;
    if (rest.length === 1 && one.t === 'if' && !one.otherwise) return [{ t: 'if', test: { t: 'binary', op: '&&', left: not(test), right: one.test }, body: one.body }];
    return [{ t: 'if', test: not(test), body: rest }];
  };
  const not = (e: js.Expr): js.Expr => (e.t === 'binary' && e.op === '===' ? { ...e, op: '!==' } : js.not(e));
  const from = (e: js.Expr): js.Stmt[] => {
    if (e.t === 'lit') return e.value === null ? [] : leave(e);
    if (e.t === 'object' || e.t === 'array') return leave(e);
    if (e.t !== 'cond') return [{ t: 'if', test: { t: 'there', arg: e }, body: leave(e) }];
    const then = from(e.then), otherwise = from(e.otherwise);
    if (!then.length) return unless(e.test, otherwise);
    return [{ t: 'if', test: e.test, body: then, ...(otherwise.length ? { otherwise } : {}) }];
  };
  if (found.t === 'id' && before && before.length >= 2) {
    // `let found; ...; if (..) { found = a; } else { found = b; }`, with nothing but other `let`s in between
    const chain = before[before.length - 1];
    let at = before.length - 2;
    while (at >= 0 && before[at].t === 'let' && (before[at] as { name: string }).name !== found.name) at--;
    const decl = at >= 0 ? before[at] : undefined;
    /** The same `if`, with each branch leaving where it settled the variable. Nothing, if it uses the variable any other way. */
    const rewrite = (body: js.Stmt[]): js.Stmt[] | undefined => {
      const out: js.Stmt[] = [];
      for (const one of body) {
        if (one.t === 'assign' && one.name === found.name) {
          // (settled from a variable that an `if` just above settled in turn: the same again, one level in)
          const leaving = leaveWith(name, one.value, out);
          out.push(...leaving);
          // (sure to leave: whatever else the branch settles is for a step that goes on)
          if (leaving.length === 2 && leaving[1].t === 'break') return out;
        } else if (one.t === 'if' && one.otherwise && mentions(one, found.name)) {
          const then = rewrite(one.body), otherwise = rewrite(one.otherwise);
          if (!then || !otherwise) return undefined;
          out.push(...(then.length ? [{ t: 'if' as const, test: one.test, body: then, ...(otherwise.length ? { otherwise } : {}) }] : unless(one.test, otherwise)));
        } else if (mentions(one, found.name)) return undefined;
        else out.push(one);
      }
      return out;
    };
    const rewritten = decl?.t === 'let' && decl.name === found.name && decl.init === undefined && chain.t === 'if' ? rewrite([chain]) : undefined;
    if (rewritten) {
      before.splice(before.length - 1, 1);
      before.splice(at, 1);
      return rewritten;
    }
  }
  return from(found);
}

/** The test that a value is in a case: the value itself for yes/no, `shape.kind === 'circle'` for a tagged record. This is where the discriminator is written. */
const caseTest = (how: SplitKind, value: js.Expr, name: string): js.Expr =>
  how.kind === 'yesNo' ? value : { t: 'binary', op: '===', left: { t: 'member', object: value, name: how.field }, right: js.lit(name) };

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
 *   cell:<loop>  exactly when that loop, which waits in a `once` cell in the same block, runs
 *   pick:<choose>:<n>  exactly when that `choose`, in the same block, is needed and picks its n-th case
 *   arm:<split>:<n>    exactly when that split, written as an `if` statement in the same block, takes its n-th branch
 *   lazy       under some other condition, known only where the value is used
 */
type Need = 'always' | 'lazy' | `in:${string}` | `cell:${string}` | `pick:${string}` | `arm:${string}`;

/** The helper a `once` cell uses. Emitted before the function when the function has such a cell. */
/** The message for a tagged record whose tag is none of the split's cases: `` `unknown kind: ${shape.kind}` ``. */
const unknownTag = (field: string, value: js.Expr): js.Expr => ({ t: 'template', parts: [`unknown ${field}: `, { t: 'member', object: value, name: field }] });

/** The same, where a statement cannot go: the last branch of a `? :`. */
const unknownHelper = (name: string) => `function ${name}(field, tag) {
  throw new Error(\`unknown \${field}: \${tag}\`);
}
`;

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
  /**
   * Set while deciding which held values may be saved as they are after all
   * (`settle`). A `hold` then counts for nothing, so every answer about when
   * a value is needed is about what the program itself asks for, not about
   * what saving would force.
   */
  private judging = false;
  /** Reads, in a second loop, of values that `settle` found are worked out anyway: saving them forced nothing. */
  private sure = new Set<Id>();
  /** Saved lists holding a value whose hold came off though nothing is sure to want it (see `settle`). */
  private forced = new Set<Id>();
  /** Set once the function is final and `plan` has run: from then on, values wait until they are needed. */
  private planned = false;
  private live = new Set<Id>();
  /** The live things that read a value, by the value's id. */
  private users = new Map<Id, Item[]>();
  /** The live fills a loop helps to fill. */
  private filling = new Map<Id, Fill[]>();
  private needs = new Map<Id, Need>();
  private strictNeeds = new Map<Id, Need>();
  private allReasons = new Map<Id, Set<Need>>();
  private strictReasons = new Map<Id, Set<Need>>();
  /** For a strict `arm:` reason of a value: which of the values that `if` settles it is needed for. */
  private strictVia = new Map<Id, Map<Need, Set<Id>>>();
  private looseFills = new Map<Id, Fill[]>();
  private loopNeeds = new Map<Id, Need>();
  private waits = new Map<Id, boolean>();
  private bounds = new Map<Id, Set<string>>();
  private folds = new Map<Id, boolean>();
  private shelters = new Map<Id, boolean>();
  private allPlaces = new Map<Id, Set<Need>>();
  /** The `choose`s of one split in one block, by the first of them: the split as it stands in that block. */
  private groups = new Map<Id, Def[]>();
  private groupOf = new Map<Id, Id>();
  /** The splits written as an `if` statement: see `branches`. */
  private stmts = new Set<Id>();
  /** Loops whose `for` sits in an `if (list.length > 0)` block. */
  private guarded = new Set<Id>();
  /** The `once` cell a loop waits in, for a loop with more than one list to hand back: the cell's name. */
  private cellNames = new Map<Id, string>();
  /** The name of the `once` helper, if the code uses it. */
  private onceName: string | undefined;
  private unknownName: string | undefined;
  /** Lists that may be filled, and saved values that may be worked out, when nothing turns out to need them: what the code cannot yet avoid. */
  eager: Id[] = [];
  /**
   * Costly things that may be worked out a second time. A loop that needs its own result gets a second
   * loop, which reads what the first saved. What the first loop works out in one case of a split only
   * is not saved, so a second loop that needs it too works it out again.
   */
  get twice(): Id[] {
    return [...this.made.repeated].filter((id) => {
      const n = this.t.item(id);
      return n.kind === 'fill' || (n.kind === 'def' && isCostly(n));
    });
  }
  /** How many times a loop was given a second pass of its own. */
  rewrites = 0;
  /** How many times two loops that had been one were put back into one `for`. */
  rejoined = 0;
  /** How many lists were introduced to carry values to a second pass. */
  get savedLists(): number {
    return this.made.saved.size;
  }

  constructor(fn: Fn) {
    this.fn = entriesAsValues(flatten(fn));
    this.t = table(this.fn);
    this.plainBefore();
    this.names = new Names(this.fn, (id) => this.t.item(id), this.made);
  }

  private nameOf(n: Item): string {
    return this.names.of(n);
  }

  /**
   * A list cut short where its loop stops is given, by the front end, each
   * value as a choice: `choose(token, break: null, char: token.text)`, the
   * value in the one case a step that goes on can be in. The `for` has left
   * by then on any other case, so the test need not be put again: where the
   * value is only cheap reads that nothing else uses, the push is written
   * with the value as it is, after the test that leaves. Anything more (a
   * call, a loop, something read elsewhere too) keeps the choice, which
   * keeps it inside its case wherever it ends up being written.
   */
  private plainBefore() {
    const users = new Map<Id, number>();
    for (const n of this.fn.items) for (const v of reads(n)) if ('ref' in v) users.set(v.ref, (users.get(v.ref) ?? 0) + 1);
    const plain = (v: Val): boolean => {
      if ('lit' in v) return true;
      const n = this.t.item(v.ref);
      if (!this.cases(v.ref).size || isAs(n)) return true;
      return n.kind === 'def' && n.op.kind !== 'choose' && n.op.kind !== 'hold' && n.op.kind !== 'ask' && !isCostly(n) && users.get(n.id) === 1 && n.args.every(plain);
    };
    const sub = new Map<Id, Val>();
    for (const k of this.fn.items) {
      if (k.kind !== 'fill' || k.how !== 'before') continue;
      let v = k.value;
      const gone: Id[] = [];
      for (;;) {
        const n = 'ref' in v ? this.t.item(v.ref) : undefined;
        if (!n || n.kind !== 'def' || n.op.kind !== 'choose' || users.get(n.id) !== 1 || n.in.join(' ') !== k.site.join(' ')) break;
        const arms = n.args.slice(1).filter((arm) => !('lit' in arm && arm.lit === null));
        if (arms.length !== 1) break;
        gone.push(n.id);
        v = arms[0];
      }
      if (gone.length && plain(v)) {
        sub.set(k.id, v);
        for (const id of gone) sub.set(id, v);
      }
    }
    this.bounds.clear();
    if (!sub.size) return;
    this.fn = { ...this.fn, items: this.fn.items.filter((n) => n.kind === 'fill' || !sub.has(n.id)).map((n) => (n.kind === 'fill' && sub.has(n.id) ? { ...n, value: sub.get(n.id)! } : n)) };
    this.t = table(this.fn);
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
    // (and, for a list cut short, what the fill that says where consumes)
    const by = k.by !== undefined ? (this.t.item(k.by) as Fill) : undefined;
    return [k.value, ...(by ? [by.value] : []), ...k.site.slice(Math.max(from, k.outside)).map((h) => this.t.loop(h).over)];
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
      const unit = add({ key: `target:${k.id}`, kind: 'target', item: k, uses: [source], usesInside: this.usedFromOutside(k, depth), loop, source });
      // (a list cut short brings the fill that says where: the same `for` makes both)
      if (k.by !== undefined) target(t.item(k.by) as Fill);
      return unit;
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
        this.split = together({ depth, loop: late.loop, early: fills((l) => l.pass === 0), late: fills((l) => l.pass > 0) });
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
      // what a value written out at each use reads must have a name wherever those uses are
      // (so must what a case's value stands for: `shape as circle` is written as `shape`, wherever it is used)
      if (u.kind === 'def' && (this.inPlace(u.item.id) || isAs(u.item) || isHold(u.item))) u.uses.forEach(pin);
      else if (u.kind === 'def' && this.branched(u.item.id)) {
        // an `if` tests its value once, however many values it settles
        u.uses.slice(1).forEach(count);
        if (this.groupOf.get(u.item.id) === u.item.id) count(u.uses[0]);
      } else if (u.kind !== 'target') u.uses.forEach(count);
      // a choice over a tagged record tests its value more than once
      if (isTagged(u.item)) pin(u.uses[0]);
      u.usesInside.forEach(pin);
    }
    for (const l of new Set(loops.values())) count(l.source);
    // The entry of a `maybe` loop is the value it tested: read in the body, that value needs a name out here.
    for (const l of new Set(loops.values())) if (t.loop(l.loop).maybe && (this.users.get(l.loop) ?? []).length) pin(l.source);
    wanted.values.forEach(wanted.values.length > 1 ? pin : count);
    // A loop in an `if` block needs its list by name, for the test.
    for (const l of new Set(loops.values())) if (this.guarded.has(l.loop)) pin(l.source);
    const inline = (u: Unit) =>
      u.kind === 'def' &&
      !this.branched(u.item.id) &&
      (isAs(u.item) || isHold(u.item) || this.folded(u.item.id) || (!u.item.name && !pinned.has(u.key) && usedHere.get(u.key) === 1 && !this.isLazy(u.item.id)));

    /** What a `maybe` loop hands back, where that is written at its one use instead of in a variable: `coupon != null ? coupon.code : null`. */
    const written = new Map<Id, js.Expr>();
    const value = (v: Val): js.Expr => {
      if ('lit' in v) return js.lit(v.lit);
      const n = t.item(v.ref);
      if (written.has(n.id)) return written.get(n.id)!;
      if (n.kind === 'def' && n.op.kind === 'as') return value(n.args[0]); // the same value, known to be in a case
      if (n.kind === 'loop' && n.maybe) return value(n.over); // the same value, known to be there
      if (n.kind === 'def' && n.op.kind === 'hold') return this.cellOf(n.args[0], value); // the cell itself, not what it works out
      if (this.made.fieldOf.has(n.id) && this.unpacked.has(this.made.fieldOf.get(n.id)!.loop)) return js.id(this.nameOf(n)); // unpacked in the loop header
      if (n.kind === 'def' && this.inPlace(n.id)) return this.expression(n, value); // only reads what is remembered already: no cell of its own
      if (this.isLazy(n.id)) return { t: 'call', callee: js.id(this.nameOf(n)), args: [] }; // a `once` cell: ask it
      if (n.kind === 'fill' && this.celled(n.site[n.outside])) return this.askCell(n); // filled by a loop that waits in a cell
      const p = producer(v);
      return p && inline(p) ? this.expression(n as Def, value) : js.id(this.nameOf(n));
    };

    // 4. Emit, each thing straight after what it depends on. A statement that
    //    waits for a loop to take a step goes in that loop's `if` block.
    const out: js.Stmt[] = [];
    /** Tests this block has left its `for` over (`break`) where they came out false: true from then on, on this step. */
    const passed: Val[] = [];
    /** Whether a loop of one step at most is sure to take it: the block has already left where its test was false. */
    const sureStep = (h: Id): boolean => {
      const u = t.loop(h);
      const here = passed.some((test) => {
        if (u.when) return sameVal(test, u.over);
        const asked = 'ref' in test ? t.item(test.ref) : undefined;
        return asked?.kind === 'def' && asked.op.kind === 'there' && sameVal(asked.args[0], u.over);
      });
      // (or the value was saved by a loop that left at the first one missing, and is read back here)
      return here || (!u.when && this.passedThere(u.over));
    };
    const done = new Set<string>();
    /** The blocks being written (`if:<loop>`, `cell:<loop>`), each with its statements so far. */
    const open = new Map<string, js.Stmt[]>();
    const forOver = new Map<Id, For>([...loops.values()].map((l) => [l.loop, l]));
    /** The block a unit belongs in, if not simply this body. */
    const home = (u: Unit) => (u.kind === 'def' ? this.homeOf(u.item.id) : u.kind === 'target' ? this.loopBlock(u.loop!) : undefined);
    /** A block is written as a whole, with the loop or the split it belongs to. */
    const whole = (block: string): void =>
      block.startsWith('arm:') ? emitSplit(block.slice(4, block.lastIndexOf(':'))) : emitFor(forOver.get(block.slice(block.indexOf(':') + 1))!);
    const emit = (u: Unit) => {
      if (u.kind === 'target') return emitFor(forOf(u));
      if (u.kind === 'def' && this.branched(u.item.id)) return emitSplit(this.groupOf.get(u.item.id)!);
      if (done.has(u.key)) return;
      const h = home(u);
      if (h !== undefined && !open.has(h)) {
        whole(h); // this is part of that block
        if (!done.has(u.key)) throw new Error(`compile: ${u.item.id} was left out of its block`);
        return;
      }
      done.add(u.key);
      dependencies(u).forEach(emit);
      const into = h === undefined ? out : open.get(h)!;
      if (u.kind === 'push') {
        const k = u.item as Fill;
        if (k.how === 'sum') into.push({ t: 'add', name: this.nameOf(k), value: value(k.value) });
        else if (k.how === 'every') {
          // `if (number == null) { complete = false; break; }`: past this line, on this step, the test came out true
          const stop = this.stops(k);
          into.push({ t: 'if', test: js.not(value(k.value)), body: [{ t: 'assign', name: this.nameOf(k), value: js.lit(false) }, ...(stop ? [{ t: 'break' } as js.Stmt] : [])] });
          if (stop) passed.push(k.value);
        } else if (k.how === 'first') {
          // `if (token.kind === 'break') { stopped = { kind: 'break', token }; break; }`
          if (!this.stops(k)) throw new Error(`compile: ${k.id} stops its loop, which shares a \`for\` with something that has to finish`);
          const tested = 'ref' in k.value ? t.item(k.value.ref) : undefined;
          const alone = tested !== undefined && (this.users.get(tested.id) ?? []).length === 1;
          into.push(...leaveWith(this.nameOf(k), value(k.value), alone ? into : undefined));
        } else if (k.how === 'maybe') into.push({ t: 'assign', name: this.nameOf(k), value: value(k.value) });
        else into.push({ t: 'expr', expr: { t: 'call', callee: { t: 'member', object: js.id(this.nameOf(k)), name: 'push' }, args: [value(k.value)] } });
      } else if (!inline(u) && !this.inPlace(u.item.id)) {
        const init = this.expression(u.item as Def, value);
        // a `once` cell: the value is worked out the first time something asks for it
        into.push({ t: 'const', name: this.nameOf(u.item), init: this.isLazy(u.item.id) ? { t: 'call', callee: js.id(this.once()), args: [{ t: 'arrow', body: init }] } : init });
      }
    };
    /**
     * A split written as a statement: one `if` with a branch per case, which
     * settles every value merged from it.
     *
     *   let cost;
     *   if (order.express) {
     *     const rate = fetchRate(order.region);
     *     cost = order.weight * rate + rate;
     *   } else {
     *     cost = 5;
     *   }
     */
    const emitSplit = (g: Id): void => {
      if (done.has(`split:${g}`)) return;
      const h = this.homeOf(g);
      if (h !== undefined && !open.has(h)) {
        whole(h); // this is part of that block
        if (!done.has(`split:${g}`)) throw new Error(`compile: ${g} was left out of its block`);
        return;
      }
      done.add(`split:${g}`);
      const members = this.groups.get(g)!.flatMap((m) => units.get(`def:${m.id}`) ?? []);
      for (const m of members) done.add(m.key);
      const into = h === undefined ? out : open.get(h)!;
      const lead = t.item(g) as Def;
      if (lead.op.kind !== 'choose') throw new Error(`compile: ${g} is not a choice`);
      const how = lead.op.how, names = casesOf(how);
      const tested = producer(lead.args[0]);
      if (tested) emit(tested);
      const arms = names.map((_, n) => {
        const body: js.Stmt[] = [];
        open.set(`arm:${g}:${n}`, body);
        return body;
      });
      names.forEach((_, n) => {
        for (const m of members) {
          const arg = (m.item as Def).args[n + 1];
          const made = producer(arg);
          if (made) emit(made);
          arms[n].push({ t: 'assign', name: this.nameOf(m.item), value: value(arg) });
        }
      });
      names.forEach((_, n) => open.delete(`arm:${g}:${n}`));
      for (const m of members) into.push({ t: 'let', name: this.nameOf(m.item) });
      // Yes/no: the last case needs no test, `if (a) { } else { }`. A tagged record: every case is
      // tested, and the `else` is for a tag that is none of them.
      const tag = how.kind === 'tagged' && !lead.op.closed ? how.field : undefined;
      let rest: js.Stmt[] = tag === undefined ? arms[names.length - 1] : [{ t: 'throw', message: unknownTag(tag, value(lead.args[0])) }];
      for (let n = names.length - (tag === undefined ? 2 : 1); n >= 0; n--) rest = [{ t: 'if', test: caseTest(how, value(lead.args[0]), names[n]), body: arms[n], otherwise: rest }];
      into.push(...rest);
    };
    const emitFor = (l: For): void => {
      if (done.has(l.key)) return;
      const outer = this.loopBlock(l.loop);
      if (outer !== undefined && !open.has(outer)) return whole(outer); // this loop is part of another's block
      done.add(l.key);
      const around = outer === undefined ? out : open.get(outer)!;
      // The loop's own blocks: a cell that waits to be asked, and inside it an `if` that waits for a step.
      const celled = this.celled(l.loop), guard = this.guarded.has(l.loop);
      const cell = celled ? [] : around;
      if (celled) open.set(`cell:${l.loop}`, cell);
      const inside = guard ? [] : cell;
      if (guard) open.set(`if:${l.loop}`, inside);
      // What the loop needs. Each thing lands in the block it belongs to: one of these two, or
      // further out, where the rest of the body can see it.
      l.targets.flatMap(dependencies).forEach(emit);
      // The fills that begin here: those this loop declares.
      const fills = l.targets.map((u) => u.item as Fill).filter((k) => k.outside === depth);
      const declare = (k: Fill): js.Stmt =>
        k.how === 'sum'
          ? { t: 'let', name: this.nameOf(k), init: js.lit(0) }
          : k.how === 'maybe'
            ? { t: 'let', name: this.nameOf(k), init: js.lit(null) }
            : k.how === 'every'
              ? { t: 'let', name: this.nameOf(k), init: js.lit(true) }
              : k.how === 'first'
                ? { t: 'let', name: this.nameOf(k), init: js.lit(k.otherwise ?? null) }
              : { t: 'const', name: this.nameOf(k), init: { t: 'array', items: [] } };
      if (t.loop(l.loop).maybe) {
        // A loop that takes one step at most is an `if`: `if (coupon != null) { the step }`. What only
        // the step needs goes in that same `if`: nothing has to be worked out before the body, since
        // the body runs once.
        const step = this.body([...path, l.loop], inner(l));
        // (a loop `when` a yes/no is true tests that: `if (complete) { the step }`)
        const test: js.Expr = t.loop(l.loop).when ? value(l.source) : { t: 'there', arg: value(l.source) };
        // (no test at all where this block has already left its `for` over the same question)
        const sure = sureStep(l.loop);
        const settled = new Map(step.flatMap((s) => (s.t === 'assign' ? [[s.name, s.value] as [string, js.Expr]] : [])));
        const waiting = guard ? inside : [];
        if (!waiting.length && step.length === fills.length && fills.every((k) => k.how === 'maybe' && settled.has(this.nameOf(k)))) {
          // all the step does is settle what the loop hands back: `const code = coupon != null ? coupon.code : null;`
          const choice = (k: Fill): js.Expr => (sure ? settled.get(this.nameOf(k))! : { t: 'cond', test, then: settled.get(this.nameOf(k))!, otherwise: js.lit(null) });
          // One value with no name of its own, used once, in this block: written at that use, as any such expression is.
          const only = fills.length === 1 && !celled && !fills[0].name ? `target:${fills[0].id}` : undefined;
          if (only !== undefined && !pinned.has(only) && usedHere.get(only) === 1) {
            written.set(fills[0].id, choice(fills[0]));
            this.names.drop(fills[0].id);
          } else for (const k of fills) cell.push({ t: 'const', name: this.nameOf(k), init: choice(k) });
          if (guard) open.delete(`if:${l.loop}`);
        } else {
          for (const k of fills) cell.push(declare(k));
          if (guard) open.delete(`if:${l.loop}`);
          if (sure) cell.push(...waiting, ...step);
          else cell.push({ t: 'if', test, body: [...waiting, ...step] });
        }
      } else {
        for (const k of fills) cell.push(declare(k));
        // A loop over saved records unpacks them in its header: `for (const { order, cost } of saved)`.
        const fields = this.unpacked.get(l.loop);
        const binding = fields
          ? `{ ${fields.map((f) => [f.key, this.nameOf(t.item(f.def))]).map(([key, name]) => (key === name ? key : `${key}: ${name}`)).join(', ')} }`
          : this.nameOf(t.loop(l.loop));
        inside.push({ t: 'forOf', binding, iterable: value(l.source), body: this.body([...path, l.loop], inner(l)) });
        if (guard) {
          // `if (list.length > 0) { what only the loop needs; the loop }`
          open.delete(`if:${l.loop}`);
          cell.push({ t: 'if', test: { t: 'binary', op: '>', left: { t: 'member', object: value(l.source), name: 'length' }, right: js.lit(0) }, body: inside });
        }
      }
      if (celled) {
        // `const total = once(() => { ...; the loop; return total; })`
        open.delete(`cell:${l.loop}`);
        const made = fills.map((k) => this.nameOf(k));
        const only = cell.length === 1 && cell[0].t === 'const' && made.length === 1 && cell[0].name === made[0] ? cell[0].init : undefined;
        // (one expression and nothing else: `const code = once(() => coupon != null ? fetchCode(coupon) : null);`)
        if (only) around.push({ t: 'const', name: this.cellName(l.loop), init: { t: 'call', callee: js.id(this.once()), args: [{ t: 'arrow', body: only }] } });
        else {
          cell.push({ t: 'return', expr: made.length === 1 ? js.id(made[0]) : { t: 'object', props: made.map((name) => [name, js.id(name)] as [string, js.Expr]) } });
          around.push({ t: 'cell', name: this.cellName(l.loop), wrap: this.once(), body: cell });
        }
      }
    };
    for (const v of wanted.values) {
      const p = producer(v);
      if (p) emit(p);
    }
    // (a test the `for` stops at comes first: what follows it then knows how it came out)
    // (and before it, a list that takes the step the `for` stops on as well)
    sinks.filter((u) => u.kind === 'push' && (u.item as Fill).how === 'through').forEach(emit);
    sinks.filter((u) => u.kind === 'push' && ((u.item as Fill).how === 'every' || (u.item as Fill).how === 'first')).forEach(emit);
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
  // A whole loop can wait in a cell the same way, when its lists are needed
  // under such a condition:
  //
  //   const total = once(() => {
  //     let total = 0;
  //     for (const weight of weights) { total += weight; }
  //     return total;
  //   });
  //
  // What only that loop needs is written inside the cell with it, and an
  // `if (list.length > 0)` block for the loop goes inside the cell too.
  //
  // Only costly things ever wait: a call (other than `Math.`) or a loop.
  // Arithmetic, field reads and building lists or records are cheap and
  // nobody can tell whether they ran, so they stay put, unless they need a
  // value that waits, or the block they would join exists anyway.
  //
  // And a loop does not wait for loops that take the same steps (the second
  // loop over what a first one saved, say). Walking a list is free exactly
  // when the list is empty, which is exactly when the `if` would have
  // skipped it.
  //
  // Two questions are kept apart. WHEN a value is needed (`needOf`): every
  // step, when one loop takes a step, when one waiting loop runs, or under
  // a condition only its users know ('lazy'). That decides whether it waits
  // and in which form. WHERE it is written (`homeOf`, `loopBlock`): in the
  // narrowest block that holds every place needing it. A cell can sit
  // inside an `if` block, and has to when it reads a list that lives there.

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
    this.branches();
    /** Loops that walk what a first loop saved, by what they walk. */
    const walked = new Map<Id, ItemOf<'loop'>[]>();
    for (const n of this.fn.items) {
      if (!this.live.has(n.id)) continue;
      if (isOp(n)) {
        const need = this.need(n.id);
        if (need.startsWith('in:') && this.mustWait(n.id)) this.guarded.add(need.slice(3));
      } else if (n.kind === 'loop') {
        const need = this.loopNeed(n.id);
        if (need.startsWith('in:')) this.guarded.add(need.slice(3));
        // What cannot be said yet: one `for` serves all of a loop's lists, wanted or not.
        for (const k of this.riding(n.id)) this.eager.push(k.id);
        // (nor: a test that should stop its `for` and cannot, so that it is put again on steps nobody asked about)
        for (const k of this.filling.get(n.id) ?? []) if (k.how === 'every' && k.outside === n.in.length && !this.stops(k) && !this.costsNothingMore(k, n.id) && !this.eager.includes(k.id)) this.eager.push(k.id);
        if (this.made.reads.has(n.id) && 'ref' in n.over) walked.set(n.over.ref, [...(walked.get(n.over.ref) ?? []), n]);
      }
    }
    // A loop over saved values makes the first loop work all of them out. That is only right
    // if, whenever the first loop runs, some second loop runs too and uses each saved value
    // on every step. Otherwise the first loop may have worked them out for nothing.
    /** Saved lists no reader vouches for. One of them cannot vouch for another: "that work is done anyway, for the other list". */
    const doubtful = new Map<Id, Fill>();
    for (const [list, readers] of walked) {
      const usesAll = (r: ItemOf<'loop'>) => {
        // (the entry of a list the program gave is there whether it is saved or not: saving it worked nothing out)
        const free = (def: Id) => {
          const was = t.item(this.made.aliasOf.get(def) ?? def);
          return was.kind === 'loop' && !this.made.reads.has(was.id);
        };
        const always = (def: Id) => free(def) || this.needOf(def, true) === 'always';
        // (nor was anything worked out to save a value that is only held: its reads are all `ask`s)
        const heldOnly = (def: Id) => this.sure.has(def) || ((this.users.get(def) ?? []).length > 0 && this.users.get(def)!.every(isAsk));
        const all = (this.made.fields.get(r.id) ?? []).filter((f) => this.live.has(f.def));
        const fields = all.filter((f) => !heldOnly(f.def));
        // what a case saved must be read whenever that case comes up: saving it made the first loop work it out then
        const reads = (this.made.caseReads.get(r.id) ?? []).filter((x) => !heldOnly(x.def));
        if (!reads.every((x) => (x.sure ? !this.live.has(x.def) || always(x.def) : this.live.has(x.def) && this.wheneverItsCase(x.def)))) return false;
        if (heldOnly(r.id)) return true;
        return all.length ? fields.every((f) => always(f.def)) : this.needOf(r.id, true) === 'always';
      };
      const saved = t.item(list);
      const first = saved.kind === 'fill' ? saved.site[saved.outside] : undefined;
      let exact: boolean;
      if (first !== undefined && this.celled(first) && (this.filling.get(first) ?? []).length === 1) {
        // the first loop waits until this list is asked for: fine if whoever asks uses it all
        exact = (this.users.get(list) ?? []).every((u) => u.kind === 'loop' && readers.includes(u) && usesAll(u));
      } else {
        const good = (r: ItemOf<'loop'>) => {
          // (a loop that may stop early does not read every saved value)
          if (!usesAll(r) || this.breaks(r.id)) return false;
          const runs = this.loopNeed(r.id);
          if (runs === 'always') return true;
          if (first === undefined || t.loop(first).in.length !== r.in.length) return false;
          const firstRuns = this.loopNeed(first);
          return (runs === firstRuns && runs !== 'lazy') || firstRuns === `cell:${r.id}`;
        };
        // Records with a case in them hold what each reader asked for, so one reader vouches only
        // for its own share: all of them have to. (Plain saved values the first loop works out anyway.)
        exact = readers.some((r) => this.made.caseReads.has(r.id)) ? readers.every(good) : readers.some(good);
      }
      // Still fine if the list is the program's own, handed back whole whoever else walks it.
      if (!exact && this.fn.results.some((r) => sameVal(r.value, { ref: list }))) exact = true;
      if (exact) continue;
      if (saved.kind === 'fill' && first !== undefined) doubtful.set(list, saved);
      else this.eager.push(list);
    }
    // Or if saving took no costly work beyond what the first loop's other wanted lists take anyway.
    for (const [list, saved] of doubtful) if (!this.costsNothingMore(saved, saved.site[saved.outside], undefined, doubtful)) this.eager.push(list);
    // (and the lists that save a value nobody is sure to want, worked out all the same, where `settle` had to say so)
    for (const list of this.forced) if (!this.eager.includes(list)) this.eager.push(list);
  }

  /**
   * Whether a value read out of a case's record is needed on every step that
   * is in that case: by a choice of the same split, picking the same case,
   * that is itself needed that often. A choice of any other split will not
   * do (the read then also waits for that one), nor one that picks another
   * case of its own split (it never comes up there).
   */
  private wheneverItsCase(id: Id, own = this.casesRead(id), seen = new Set<Id>(), strictly = true): boolean {
    if (seen.has(id)) return false;
    seen.add(id);
    const need = this.needOf(id, strictly);
    if (need === 'always') return true;
    if (!need.startsWith('pick:') && !need.startsWith('arm:')) return false;
    const at = need.slice(need.indexOf(':') + 1, need.lastIndexOf(':')), which = Number(need.slice(need.lastIndexOf(':') + 1));
    const choice = this.t.item(at);
    const op = choice.kind === 'def' ? choice.op : undefined;
    if (op?.kind !== 'choose' || own.get(op.split) !== casesOf(op.how)[which]) return false;
    if (need.startsWith('pick:')) return this.wheneverItsCase(at, own, seen, strictly);
    // (one `if` settles several values: it is only sure that the one reading this is wanted if all of them are)
    return this.groups.get(at)!.every((m) => this.wheneverItsCase(m.id, own, seen, strictly));
  }

  /** The cases a read out of a saved record is in: those of each `as` on the way to the record. */
  private casesRead(id: Id, found = new Map<Id, string>()): Map<Id, string> {
    const n = this.t.item(id);
    if (n.kind !== 'def' || (n.op.kind !== 'as' && n.op.kind !== 'field')) return found;
    if (n.op.kind === 'as') found.set(n.op.split, n.op.case);
    const from = n.args[0];
    return 'ref' in from ? this.casesRead(from.ref, found) : found;
  }

  /**
   * The costly work a value brings with it: calls, and loops taking a step.
   * Each piece comes with where it is reached, outermost first: the cases
   * (`split:case`) and the loops (`@loop`) it is inside.
   */
  private costly(v: Val, ctx: string[] = [], found = new Map<Id, string[][]>(), seen = new Set<string>()): Map<Id, string[][]> {
    if ('lit' in v || seen.has(`${v.ref}@${ctx.join(' ')}`)) return found;
    seen.add(`${v.ref}@${ctx.join(' ')}`);
    const n = this.t.item(v.ref);
    const note = (what: string = n.id) => found.set(what, [...(found.get(what) ?? []), ctx]);
    // A record an earlier loop saved stands for the work that went into it: all of it if the record is
    // used whole, one field's worth if a field is read.
    const savedEntry = (x: Val) => 'ref' in x && this.t.item(x.ref).kind === 'loop' && this.made.reads.has(x.ref);
    if (n.kind === 'loop' && this.made.reads.has(n.id)) note(`${n.id}.*`);
    else if (n.kind === 'def' && n.op.kind === 'field' && savedEntry(n.args[0])) note(`${(n.args[0] as { ref: Id }).ref}.${n.op.name}`);
    else if (n.kind === 'fill') {
      // each loop that fills it, taking a step, and inside them all the value
      let at = ctx;
      for (const h of n.site.slice(n.outside)) {
        this.costly(this.t.loop(h).over, at, found, seen);
        at = [...at, `@${h}`];
        if (!this.t.loop(h).maybe) found.set(h, [...(found.get(h) ?? []), at]); // (asking whether a value is there is no work)
      }
      this.costly(n.value, at, found, seen);
    } else if (n.kind === 'def') {
      if (isHold(n)) return found; // held: nothing is worked out for it
      // asking a held value is the work; carrying it along is none
      if (isAsk(n)) return void note(`ask ${[...this.sources(n.args[0])].sort().join(' ')}`), found;
      if (this.made.cells.has(n.id)) return found;
      if (isCostly(n)) note();
      const op = n.op;
      n.args.forEach((arg, i) => {
        if (op.kind !== 'choose' || i === 0) return this.costly(arg, ctx, found, seen);
        const here = `${op.split}:${casesOf(op.how)[i - 1]}`;
        const known = ctx.find((one) => one.startsWith(`${op.split}:`));
        if (known === undefined || known === here) this.costly(arg, known ? ctx : [...ctx, here], found, seen);
      });
    }
    return found;
  }

  /** Whether filling `k` takes no costly work that the wanted fills of the same loop do not take too, in the same cases. */
  private costsNothingMore(k: Fill, loop: Id, orElse: (ctx: string[]) => boolean = () => false, doubtful?: Map<Id, Fill>): boolean {
    const loose = this.loose(loop);
    const wanted = new Map<Id, string[][]>(), seen = new Set<string>();
    // (wanted: asked for whenever the loop runs, by something that reads all of it)
    // (or: a test the `for` stops at, where `k` is only read if it never said stop. The test is put
    // on every step the `for` takes, whoever it runs for.)
    // (not wanted, for this: a saved list that nothing is known to read all of)
    const wants = (other: Fill) => !doubtful?.has(other.id) && ((!loose.includes(other) && this.pull(loop, other) === 'always') || (other.how === 'every' && this.gated(k, other)) || (other.how === 'first' && k.by === other.id));
    for (const other of this.filling.get(loop) ?? []) if (other !== k && wants(other)) this.costOf(other, loop, wanted, seen);
    const starts = (had: string[], ctx: string[]) => had.length <= ctx.length && had.every((one, i) => one === ctx[i]);
    // (A loop taking its steps is one piece of work wherever its list is asked for from. Each place
    // ends with the loops that fill the list, `@rows @cells`: those are set aside, and what is left
    // is where the asking is done.)
    const asked = (had: string[], ctx: string[]) => {
      let n = 0;
      while (n < had.length && n < ctx.length && had[had.length - 1 - n].startsWith('@') && had[had.length - 1 - n] === ctx[ctx.length - 1 - n]) n++;
      return n > 0 && starts(had.slice(0, had.length - n), ctx.slice(0, ctx.length - n));
    };
    const covered = (id: Id, ctx: string[]) => (wanted.get(id) ?? []).some((had) => starts(had, ctx) || (ctx[ctx.length - 1] === `@${id}` && asked(had, ctx)));
    return [...this.costOf(k, loop)].every(([id, ctxs]) => ctxs.every((ctx) => covered(id, ctx) || orElse(ctx)));
  }

  /** The costly work of one step of `loop` for fill `k`: that of its value, and of the loops inside `loop` that its yield is in. */
  private costOf(k: Fill, loop: Id, found = new Map<Id, string[][]>(), seen = new Set<string>()): Map<Id, string[][]> {
    let at: string[] = [];
    for (const h of k.site.slice(k.site.indexOf(loop) + 1)) {
      this.costly(this.t.loop(h).over, at, found, seen);
      at = [...at, `@${h}`];
      if (!this.t.loop(h).maybe) found.set(h, [...(found.get(h) ?? []), at]);
    }
    return this.costly(k.value, at, found, seen);
  }

  /**
   * A name shared by loops that take the same steps in the same block: two
   * loops over one list, or a loop over a list that another loop filled with
   * one entry per step (as a second loop over saved values does).
   */
  private sameSteps(loop: Id): string {
    const u = this.t.loop(loop), depth = u.in.length;
    const source = 'ref' in u.over ? this.t.item(u.over.ref) : undefined;
    if (source?.kind === 'fill' && this.oneEach(source, u) && source.site.length === source.outside + 1 && source.outside === depth) return this.sameSteps(source.site[source.outside]);
    return `${'ref' in u.over ? u.over.ref : JSON.stringify(u.over.lit)}${u.maybe ? '?' : ''}@${depth}`;
  }

  /**
   * Whether a loop over what `source` gathered takes one step for each value
   * yielded to it: a list loop over a list, or a `maybe` loop over the one
   * record a first `maybe` loop saved (the compiler made that record, so it
   * is there whenever that loop took its step).
   */
  private oneEach(source: Fill, reader: ItemOf<'loop'>): boolean {
    return reader.maybe ? source.how === 'maybe' && this.made.saved.has(source.id) : source.how === 'list';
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
      const fills = (this.filling.get(loop) ?? []).filter((k) => k.outside === depth);
      // A loop in a cell runs when any one of its lists is asked for. Then nothing is filled for
      // nothing only if asking for one is asking for all: one list, or several fed the same values.
      const asOne = fills.every((k) => JSON.stringify(k.site) === JSON.stringify(fills[0].site) && sameVal(k.value, fills[0].value));
      // Otherwise a list is wanted every time the loop runs if what makes the loop run is that list.
      // (Wanted by something that is itself wanted: a list only gathered, whole, into a list nobody
      // may read is no more wanted than that one.)
      found = fills.filter((k) => (this.untestable(need) ? !asOne : this.pull(loop, k, true) !== need));
      this.looseFills.set(loop, found);
    }
    return found;
  }

  /**
   * The fills of a loop that ride along in its `for` at a cost: not wanted
   * every time the loop runs (`loose`), and filling them takes work that
   * would not be done otherwise.
   */
  private riding(loop: Id): Fill[] {
    return this.loose(loop).filter((k) => {
      // Not a loss if the value it gathers is worked out on every step anyway, for something
      // that is wanted whenever the loop runs: then the push costs nothing.
      // (Only said of a yield in the loop's own body. One inside a loop further in is made by that
      // loop, which is work the next check counts: the inner loop, and the list it walks.)
      const direct = k.site[k.site.length - 1] === loop;
      const madeAnyway = direct && ('lit' in k.value || (this.live.has(k.value.ref) && (!isOp(this.t.item(k.value.ref)) || this.needOf(k.value.ref, true) === 'always')));
      // Nor if filling it takes no costly work beyond what the loop's wanted lists take anyway:
      // a total of fees that a saved record holds too, each in its case.
      // Nor if each piece of that work is either of those, or is only done on a step where the list is read.
      return !madeAnyway && !this.costsNothingMore(k, loop, this.readWhereItCosts(k, loop));
    });
  }

  /**
   * Says, for work reached in given cases and loops, whether it is only
   * ever done on a step where a second loop reads `k`: a total of fees, each fetched only for a
   * courier, read by a loop with the same steps, and there for every
   * courier. If any of the work is done, the total is wanted, so none of it
   * is done for nothing.
   *
   * The work may be inside loops of its own (a total of each path's
   * segments). Then the read has to be on that same step of those loops,
   * or further out.
   */
  private readWhereItCosts(k: Fill, loop: Id): (ctx: string[]) => boolean {
    const depth = this.t.loop(loop).in.length;
    // the reads, in a loop that takes the same steps and runs whenever this one does
    const readers = (this.users.get(k.id) ?? []).filter((u): u is Def => u.kind === 'def' && u.in.length > depth && this.runsWith(u.in[depth], loop));
    const covers = (u: Def, ctx: string[]): boolean => {
      const loops = ctx.filter((one) => one.startsWith('@')).map((one) => one.slice(1));
      const own = new Map(ctx.filter((one) => !one.startsWith('@')).map((one) => [one.slice(0, one.indexOf(':')), one.slice(one.indexOf(':') + 1)] as [Id, string]));
      const inner = u.in.slice(depth + 1);
      // (as the value for one case of a choice, it is read only when that case comes up)
      const op = u.op;
      if (op.kind === 'choose' && !u.args.some((arg, i) => sameVal(arg, { ref: k.id }) && (i === 0 || own.get(op.split) === casesOf(op.how)[i - 1]))) return false;
      if (inner.length > loops.length || !this.wheneverItsCase(u.id, own, new Set(), true)) return false;
      // each loop around the read takes the steps of the loop the work is in, and what it makes is wanted whenever its case comes up
      // (before a loop has its second pass, the read may be in the very loop the work is in)
      return inner.every((r, i) => {
        const wanted = (this.filling.get(r) ?? []).filter((f) => !this.loose(r).includes(f));
        return (r === loops[i] || this.stepsOf(r) === loops[i]) && wanted.some((f) => this.wheneverItsCase(f.id, own, new Set(), true));
      });
    };
    return (ctx) => readers.some((u) => covers(u, ctx));
  }

  /** The loop whose steps loop `r` takes again, one for one: `r` walks the one list that loop filled, read back out of a saved record. */
  private stepsOf(r: Id): Id | undefined {
    const from = [...this.sources(this.t.loop(r).over)];
    const list = from.length === 1 ? this.t.item(from[0]) : undefined;
    return list?.kind === 'fill' && this.oneEach(list, this.t.loop(r)) && list.site.length === list.outside + 1 ? list.site[list.outside] : undefined;
  }

  /** The cases a need stands for, if it is simply "in these cases": none for 'always'. */
  private inCases(need: Need): Map<Id, string> | undefined {
    if (need === 'always') return new Map();
    if (!need.startsWith('pick:') && !need.startsWith('arm:')) return undefined;
    const at = need.slice(need.indexOf(':') + 1, need.lastIndexOf(':')), which = Number(need.slice(need.lastIndexOf(':') + 1));
    const choice = this.t.item(at);
    if (choice.kind !== 'def' || choice.op.kind !== 'choose') return undefined;
    let up: Need | undefined;
    for (const one of need.startsWith('pick:') ? this.reasons(at) : this.splitReasons(at)) up = this.both(up, one);
    return this.inCases(up ?? 'always')?.set(choice.op.split, casesOf(choice.op.how)[which]);
  }

  /**
   * Whether loop `r` takes every step loop `first` takes. Either they are
   * in one block and `runsWith` says so, or `r` is inside a second loop and
   * walks the list `first` filled inside the first: then `first` only runs
   * where that list is saved, `r` runs wherever it was saved, and the loops
   * around them match in the same way.
   */
  private walksAll(r: Id, first: Id, strictly: boolean): boolean {
    if (this.runsWith(r, first)) return true;
    if (this.breaks(r)) return false;
    const depth = this.t.loop(first).in.length;
    if (depth === 0 || this.t.loop(r).in.length !== depth || this.stepsOf(r) !== first) return false;
    const where = this.savedWhere([...this.sources(this.t.loop(r).over)][0]), runs = this.inCases(this.loopNeed(first));
    const fills = this.filling.get(r) ?? [];
    if (!where || !runs || fills.length !== 1 || ![...where].every(([split, name]) => runs.get(split) === name)) return false;
    return this.wheneverItsCase(fills[0].id, where, new Set(), strictly) && this.walksAll(this.t.loop(r).in[depth - 1], this.t.loop(first).in[depth - 1], strictly);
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
    let need = cache.get(id);
    if (need) return need;
    for (const one of this.reasons(id, strictly)) need = this.both(need, one);
    // (while judging, a value nothing reads is one that is only held: nothing works it out)
    need ??= strictly || this.judging ? 'lazy' : 'always';
    cache.set(id, need);
    return need;
  }

  /** Each separate reason a value is needed, before `needOf` adds them up into one answer. */
  private reasons(id: Id, strictly = false): Set<Need> {
    const cache = strictly ? this.strictReasons : this.allReasons;
    const had = cache.get(id);
    if (had) return had;
    const found = new Set<Need>();
    cache.set(id, found);
    const depth = this.t.depth({ ref: id });
    // In a loop that stops early: read by a held value and otherwise only past the stop. It has to be
    // there before the stop for the held value to read, and nothing before the stop works it out.
    const self = this.t.item(id), heldToo = { any: false };
    if (self.kind === 'def' && !isHold(self) && this.pastStop(self, heldToo) && heldToo.any) return found.add('lazy'), found;
    // One `if` may settle several values. That the `if` is written does not mean each of them is
    // wanted, so strictly a reason "in this branch of that `if`" keeps track of which value it is for.
    const via = new Map<Need, Set<Id>>();
    if (strictly) this.strictVia.set(id, via);
    const forValue = (one: Need, m: Id) => void (via.get(one)?.add(m) ?? via.set(one, new Set([m])));
    const passOn = (m: Item) => {
      if (strictly && m.kind === 'def') for (const [one, members] of this.strictVia.get(m.id) ?? []) for (const x of members) forValue(one, x);
    };
    // A use in the same block passes its own reasons on. Uses further in are gathered per loop of this
    // block that they are under, and judged together below: the reasons of a use one loop down, and
    // "no telling" for anything deeper.
    const under = new Map<Id, Set<Need>>();
    const into = (path: Path): Set<Need> => {
      if (path.length === depth) return found;
      if (!under.has(path[depth])) under.set(path[depth], new Set());
      return under.get(path[depth])!;
    };
    const from = (path: Path, reasons: () => Iterable<Need>, m?: Item) => {
      const set = into(path);
      if (path.length > depth + 1) return void set.add('lazy');
      let any = false;
      for (const one of reasons()) {
        set.add(one);
        any = true;
      }
      // (a use nothing needs: not strictly a reason; for writing the code, it is there on every step)
      if (!any && m && path.length > depth && !strictly && !this.judging) set.add('always');
      if (m) passOn(m);
    };
    if (this.fn.results.some((r) => 'ref' in r.value && r.value.ref === id)) found.add('always');
    let past = false;
    for (const m of this.users.get(id) ?? []) {
      if (m.kind === 'def' && m.op.kind === 'choose') {
        // The value that says which case: needed whenever the choice is. A case's own value: only when that case comes up.
        if (sameVal(m.args[0], { ref: id })) from(m.in, () => this.reasons(m.id, strictly), m);
        m.args.forEach((arg, i) => {
          if (i === 0 || !sameVal(arg, { ref: id })) return;
          if (m.in.length > depth + 1) return void into(m.in).add('lazy');
          // (a choice made only past the stop of its loop: no telling from outside whether a step gets that far)
          if (m.in.length > depth && this.pastStop(m, { any: false })) return void into(m.in).add('lazy');
          // counted per `if` statement where the split is written as one, else per choice
          const g = this.groupOf.get(m.id)!;
          into(m.in).add(this.stmts.has(g) ? `arm:${g}:${i - 1}` : `pick:${m.id}:${i - 1}`);
          if (this.stmts.has(g)) forValue(`arm:${g}:${i - 1}`, m.id);
        });
      } else if (isHold(m)) {
        if (!this.judging) found.add('lazy'); // held: needed whenever someone asks what was held, wherever that is
      } else if (m.kind === 'def' && m.in.length === depth && this.pastStop(m)) past = true;
      else if (m.kind === 'def') from(m.in, () => {
          const held = { any: false };
          // (only for lists cut short before the step their loop stops on: from outside that loop there is no telling
          // whether any step gets that far; and beside a held value in the loop, only the two readers can say)
          if (this.pastStop(m, held) && (m.in.length > depth || held.any)) return ['lazy'];
          return this.reasons(m.id, strictly);
        }, m);
      else if (m.kind === 'fill') {
        if (strictly && this.loose(m.site[m.outside]).includes(m)) continue;
        // (a list cut short before the step its loop stops on is not given a value on that step: read from
        // outside the loop, there is no telling whether any step will get as far as the push)
        if (m.how === 'before' && m.site.length === depth) past = true;
        else from(m.site, () => [m.how === 'before' ? 'lazy' : 'always']);
      } else if (m.kind === 'loop') from(m.in, () => [this.runs(m.id)]);
    }
    // Needed in every case of a choice, one way or another: needed whenever the choice is.
    const whole = (found: Set<Need>) => {
      for (;;) {
        const cases = new Map<string, Need[]>();
        for (const one of found) if (one.startsWith('pick:') || one.startsWith('arm:')) cases.set(one.slice(0, one.lastIndexOf(':')), [...(cases.get(one.slice(0, one.lastIndexOf(':'))) ?? []), one]);
        const all = [...cases].find(([choice, seen]) => seen.length === choices(this.t.item(choice.slice(choice.indexOf(':') + 1))));
        if (!all) break;
        for (const one of all[1]) found.delete(one);
        const choice = all[0].slice(all[0].indexOf(':') + 1);
        if (strictly && all[0].startsWith('arm:')) {
          // wanted whenever one of the `if`'s values is that needs it in every branch; failing that, always
          // if every branch has a value that is always wanted and needs it; and otherwise there is no telling
          const members = all[1].map((one) => via.get(one) ?? new Set<Id>());
          const full = this.groups.get(choice)!.filter((m) => members.every((ms) => ms.has(m.id)));
          for (const m of full) for (const one of this.reasons(m.id, true)) found.add(one);
          if (!full.length) found.add(members.every((ms) => [...ms].some((m) => this.needOf(m, true) === 'always')) ? 'always' : 'lazy');
          continue;
        }
        for (const one of this.splitReasons(choice, strictly)) found.add(one);
      }
    };
    whole(found);
    // Read past the stop of its loop: on every step that gets that far. If something before the stop reads it
    // too, but not on every step, no one place serves both.
    if (past && !found.has('always')) found.add(found.size ? 'lazy' : 'always');
    // Under one loop: if the uses there add up to "on every step of that loop", the value is needed
    // when that loop takes a step. (A total read in both branches of a choice in the loop, say, or read
    // on every step and once more somewhere deeper.) Anything less is only known at the use.
    for (const [loop, uses] of under) {
      whole(uses);
      let need: Need | undefined;
      for (const one of uses) need = this.both(need, one);
      found.add(need === 'always' ? `in:${loop}` : 'lazy');
    }
    return found;
  }

  /** The reasons a choice is needed: for a split written as an `if`, the reasons any of its values is. */
  private splitReasons(choose: Id, strictly = false): Set<Need> {
    if (!this.stmts.has(choose)) return this.reasons(choose, strictly);
    return new Set(this.groups.get(choose)!.flatMap((m) => [...this.reasons(m.id, strictly)]));
  }

  /**
   * Where a value is used, for deciding where it may be written: like
   * `reasons`, except that a use somewhere inside a loop names that loop
   * (`in:<loop>`) even when the loop may not reach it on every step.
   */
  private places(id: Id): Set<Need> {
    const had = this.allPlaces.get(id);
    if (had) return had;
    const found = new Set<Need>();
    this.allPlaces.set(id, found);
    const depth = this.t.depth({ ref: id });
    if (this.fn.results.some((r) => 'ref' in r.value && r.value.ref === id)) found.add('always');
    let past = false;
    for (const m of this.users.get(id) ?? []) {
      const path = m.kind === 'fill' ? m.site : m.kind === 'param' ? [] : m.in;
      if (path.length > depth) found.add(`in:${path[depth]}`);
      else if (m.kind === 'fill') found.add('always');
      else if (m.kind === 'loop') found.add(this.runs(m.id));
      else if (m.kind === 'def') {
        const g = this.groupOf.get(m.id);
        if (g !== undefined && this.stmts.has(g)) {
          m.args.forEach((arg, i) => {
            if (!sameVal(arg, { ref: id })) return;
            if (i === 0) for (const one of this.splitReasons(g)) found.add(one);
            else found.add(`arm:${g}:${i - 1}`);
          });
        } else if (this.held(m.id)) found.add('always'); // a held value is a cell written in this very block, and may be asked at any time
        else for (const one of this.places(m.id)) found.add(one);
      }
    }
    return found;
  }

  /** When a loop is needed, per step of the block it is written in: when any of its lists is. */
  private loopNeed(loop: Id): Need {
    let need = this.loopNeeds.get(loop);
    if (need) return need;
    // (two loops that wait on each other, as they may before they are given second passes: no telling)
    if (this.asking.has(loop)) return 'lazy';
    this.asking.add(loop);
    for (const one of this.pulls(loop)) need = this.both(need, one);
    this.asking.delete(loop);
    need ??= 'always';
    // a `maybe` loop with no costly work in it never waits, any more than arithmetic does
    if (this.free(loop)) need = 'always';
    this.loopNeeds.set(loop, need);
    return need;
  }
  private asking = new Set<Id>();

  /**
   * Whether a loop can run without anyone being able to tell: it is a
   * `maybe` loop (asking whether a value is there is no work), and what it
   * hands back brings no costly work with it, inside the loop or outside.
   * Not so if any of that only exists in one case of a split: then running
   * it in another case is wrong, however cheap.
   */
  private free(loop: Id): boolean {
    let is = this.frees.get(loop);
    if (is === undefined) {
      is = this.t.loop(loop).maybe === true && (this.filling.get(loop) ?? []).every((k) => !this.bound(k.id) && this.costly({ ref: k.id }).size === 0);
      this.frees.set(loop, is);
    }
    return is;
  }
  private frees = new Map<Id, boolean>();

  /** Each separate reason a loop runs: the reasons its lists are needed. */
  private pulls(loop: Id): Need[] {
    const depth = this.t.loop(loop).in.length;
    // a list that belongs further out is being filled for an outer loop: that is why this block runs at all
    return (this.filling.get(loop) ?? []).flatMap((k) => (k.outside < depth ? ['always' as Need] : this.pulled(loop, k)));
  }

  /**
   * The reasons one of a loop's lists makes the loop run: the reasons the
   * list is needed. Except that a loop never waits for a step of another
   * loop that takes the same steps (the second loop over what a first one
   * saved, say). Walking a list costs nothing when the list is empty, so
   * when that one takes no steps, neither does this. It just runs whenever
   * that one does.
   */
  private pulled(loop: Id, k: Fill, strictly = false): Need[] {
    return [...this.reasons(k.id, strictly)].flatMap((one) => {
      const other = one.startsWith('in:') ? one.slice(3) : undefined;
      // (read on every step of its own loop, as it may be before the loop is given a second pass: no reason of its own to run)
      if (other === loop) return [];
      return [other !== undefined && this.sameSteps(other) === this.sameSteps(loop) ? this.runs(other) : one];
    });
  }

  /** When one of a loop's lists makes the loop run. */
  private pull(loop: Id, k: Fill, strictly = false): Need {
    let need: Need | undefined;
    for (const one of this.pulled(loop, k, strictly)) need = this.both(need, one);
    // (read on every step of its own loop: wanted whenever the loop runs, whatever it runs for)
    if (this.reasons(k.id, strictly).has(`in:${loop}`)) need = this.both(need, this.loopNeed(loop));
    return need ?? (strictly ? 'lazy' : 'always');
  }

  // Reasons nest. A step of a loop only happens where that loop is written:
  // if the loop itself waits for a step of another, so does everything that
  // waits for it. `above` climbs that chain one link at a time.

  /** What a reason itself waits on, if anything. */
  private above(one: Need): Need | undefined {
    const next = one.startsWith('in:')
      ? this.runs(one.slice(3))
      : one.startsWith('cell:')
        ? this.where(one.slice(5))
        : one.startsWith('pick:')
          ? this.around(this.reasons(one.slice(5, one.lastIndexOf(':')))) // a case is only picked where its choice is made
          : one.startsWith('arm:')
            ? this.around(this.splitReasons(one.slice(4, one.lastIndexOf(':'))))
            : undefined;
    return next === 'always' || next === 'lazy' ? undefined : next;
  }

  /** A reason, then what it waits on, and so on outward. */
  private chain(one: Need): Need[] {
    const found: Need[] = [];
    for (let at: Need | undefined = one === 'always' || one === 'lazy' ? undefined : one; at && !found.includes(at); at = this.above(at)) found.push(at);
    return found;
  }

  /** Two reasons as one: "when either holds". If one can only hold when the other does, that is the other. */
  private both(x: Need | undefined, y: Need): Need {
    if (x === undefined || x === y) return y;
    if (x === 'always' || y === 'always') return 'always';
    if (this.chain(x).includes(y)) return y;
    if (this.chain(y).includes(x)) return x;
    return 'lazy';
  }

  /**
   * The narrowest single reason that holds whenever any of these does:
   * 'always' if there is none. Something needed for these reasons can be
   * written in that reason's block (and has to be, if it reads something
   * that lives there), even when it must still wait there to be asked.
   */
  private around(reasons: Iterable<Need>): Need {
    let common: Need[] | undefined;
    for (const one of reasons) {
      const chain = this.chain(one);
      common = common ? common.filter((c) => chain.includes(c)) : chain;
      if (!common.length) return 'always';
    }
    return common?.[0] ?? 'always';
  }

  /** The reason whose block a loop is written in. For a loop that does not wait in a cell, that is simply when it runs. */
  private where(loop: Id): Need {
    if (this.placing.has(loop)) return 'always'; // (loops that wait on each other, before their second passes)
    this.placing.add(loop);
    const found = this.around(this.pulls(loop));
    this.placing.delete(loop);
    return found;
  }
  private placing = new Set<Id>();

  /** When a loop runs, as something others can wait for with it: a loop in a cell runs when the cell is asked. */
  private runs(loop: Id): Need {
    const need = this.loopNeed(loop);
    return this.untestable(need) ? `cell:${loop}` : need;
  }

  /** Whether a need is one that no `if` in the block can test up front: something needed so has to wait to be asked. */
  private untestable(need: Need): boolean {
    return need === 'lazy' || need.startsWith('pick:');
  }

  /** Whether a loop waits in a `once` cell: its lists are needed under a condition no `if` here can test. */
  private celled(loop: Id): boolean {
    return this.planned && this.untestable(this.loopNeed(loop));
  }

  /** The name of the cell a loop waits in: the list's own name if the loop fills one list, else a name for them all. */
  private cellName(loop: Id): string {
    let name = this.cellNames.get(loop);
    if (!name) {
      const fills = this.filling.get(loop) ?? [];
      const over = this.t.loop(loop).over;
      const source = 'ref' in over ? this.t.item(over.ref) : undefined;
      const of = source && this.names.has(source) ? this.nameOf(source) : undefined;
      name = fills.length === 1 ? this.nameOf(fills[0]) : this.names.fresh(of ? `from${of[0].toUpperCase()}${of.slice(1)}` : 'results');
      this.cellNames.set(loop, name);
    }
    return name;
  }

  /** Reads a list filled by a loop that waits in a cell: `total()`, or `fromOrders().total` when the cell hands back several. */
  private askCell(k: Fill): js.Expr {
    const loop = k.site[k.outside];
    const asked: js.Expr = { t: 'call', callee: js.id(this.cellName(loop)), args: [] };
    return (this.filling.get(loop) ?? []).length === 1 ? asked : { t: 'member', object: asked, name: this.nameOf(k) };
  }

  /** Whether a definition has to wait until it is needed: it is costly, or it needs something that waits. */
  private mustWait(id: Id): boolean {
    const had = this.waits.get(id);
    if (had !== undefined) return had;
    const n = this.t.item(id);
    let waits = false;
    // (holding a value works nothing out; asking for it may)
    if (isOp(n) && !isHold(n) && this.need(id) !== 'always') {
      const costly = isCostly(n) || isAsk(n);
      const waiting = (v: Val) => {
        if (!('ref' in v)) return false;
        const m = this.t.item(v.ref);
        if (m.kind === 'fill') return this.celled(m.site[m.outside]); // reading it runs the loop
        return m.kind === 'def' && (this.t.depth(v) === n.in.length ? this.mustWait(v.ref) : this.isLazy(v.ref));
      };
      // An `if` statement is as costly as what its blocks hold.
      const g = this.branched(id) ? this.groupOf.get(id)! : undefined;
      waits = costly || n.args.some(waiting) || (g !== undefined && this.heavy(g));
    }
    this.waits.set(id, waits);
    return waits;
  }

  /**
   * Whether a value only exists in one case of a split: it is `shape as
   * circle`, or is worked out from something that is. Working it out in any
   * other case is not just wasted, it is wrong (`shape.radius.length` of a
   * square), so it is kept from running early however cheap it is.
   */
  private bound(id: Id): boolean {
    return this.cases(id).size > 0;
  }

  /**
   * The cases a value only exists in, each as `split:case`. `shape as
   * circle` is in the circle case, and so is whatever reads it, until a
   * `choose` over the same split takes it as the value for that case: what
   * the choice hands on exists whichever case came up.
   */
  private cases(id: Id): Set<string> {
    const had = this.bounds.get(id);
    if (had) return had;
    const found = new Set<string>();
    this.bounds.set(id, found);
    const n = this.t.item(id);
    if (isHold(n)) return found; // held, it is not read: it can be carried anywhere
    const from = (dep: Id, closes?: string) => {
      for (const one of this.cases(dep)) if (one !== closes) found.add(one);
    };
    if (n.kind === 'def' && n.op.kind === 'as') found.add(`${n.op.split}:${n.op.case}`);
    if (n.kind === 'def' && n.op.kind === 'choose') {
      const op = n.op, names = casesOf(op.how);
      n.args.forEach((arg, i) => 'ref' in arg && from(arg.ref, i === 0 ? undefined : `${op.split}:${names[i - 1]}`));
    } else needs(n).forEach((dep) => from(dep));
    return found;
  }

  /** Whether a definition must not run before it is needed: it has to wait, or it only exists in one case. */
  private hides(id: Id): boolean {
    return this.mustWait(id) || (isOp(this.t.item(id)) && this.bound(id));
  }

  /**
   * Whether a definition is written inside the one expression that uses it,
   * because that is the only way it runs exactly when it is needed: it is
   * the value for one case of a choice, `test ? here : other`, or part of
   * such a value.
   */
  private folded(id: Id): boolean {
    if (!this.planned) return false;
    let is = this.folds.get(id);
    if (is === undefined) {
      const n = this.t.item(id);
      const users = this.users.get(id) ?? [];
      const user = users[0];
      is =
        isOp(n) && !isAs(n) && !isHold(n) && !isAsk(n) && !this.held(id) && !n.name && this.need(id).startsWith('pick:') && this.hides(id) &&
        users.length === 1 && user.kind === 'def' && user.in.length === n.in.length &&
        user.args.filter((v) => sameVal(v, { ref: id })).length === 1 &&
        !this.fn.results.some((r) => sameVal(r.value, { ref: id })) &&
        // not if its user writes it more than once
        !isAs(user) && !(isTagged(user) && sameVal(user.args[0], { ref: id })) && !this.inPlace(user.id);
      this.folds.set(id, is);
    }
    return is;
  }

  /**
   * Whether a value that only exists in one case is safe as a plain `const`
   * after all: every use of it is inside the branch for its case of an `if`
   * statement, so it can be written in that branch. (It is cheap: it was
   * only kept from running early because of its case.) A branch of some
   * other split's `if` is no shelter: `piece.r.n` under `if (piece.kind ===
   * 'c')` still runs when the side is not `r`.
   */
  private sheltered(id: Id): boolean {
    let is = this.shelters.get(id);
    if (is === undefined) {
      const branches = new Set<string>();
      for (const one of this.chain(this.around(this.places(id)))) {
        if (!one.startsWith('arm:')) continue;
        const cut = one.lastIndexOf(':');
        const op = this.groups.get(one.slice(4, cut))![0].op;
        if (op.kind === 'choose') branches.add(`${op.split}:${casesOf(op.how)[Number(one.slice(cut + 1))]}`);
      }
      const bound = this.cases(id);
      is = !this.mustWait(id) && !this.held(id) && bound.size > 0 && [...bound].every((one) => branches.has(one));
      this.shelters.set(id, is);
    }
    return is;
  }

  /** Whether a value is held for later (`hold`): then it is a `once` cell whatever else needs it, because the cell is what is kept. */
  private held(id: Id): boolean {
    return !this.judging && (this.users.get(id) ?? []).some(isHold);
  }

  /** Whether a definition is written as a `once` cell. */
  private isLazy(id: Id): boolean {
    const n = this.t.item(id);
    if (!this.planned || !isOp(n) || isAs(n) || isHold(n)) return false;
    if (isAsk(n)) return this.mustWait(id);
    if (this.held(id)) return true;
    const need = this.need(id);
    if (!this.hides(id) || !this.untestable(need)) return false;
    return !(need.startsWith('pick:') && this.folded(id)) && !this.sheltered(id);
  }

  // -- A split as an `if` statement ---------------------------------------------
  //
  // A `choose` on its own is an expression: `test ? a : b`. That is the
  // whole story when each case's value is an expression too. It stops being
  // enough when a case needs statements of its own: a costly value used
  // twice in the case, or a loop. As expressions those would each have to
  // wait in a `once` cell. Written as a statement, the case is a block and
  // they are ordinary statements in it:
  //
  //   let cost;
  //   if (order.express) {
  //     const rate = fetchRate(order.region);
  //     cost = order.weight * rate + rate;
  //   } else {
  //     cost = 5;
  //   }
  //
  // One `if` serves every value merged from the same split, as one `for`
  // serves every list of a loop. So it is only used when all those values
  // are needed together (otherwise one of them would be worked out for
  // nothing), and when none of them needs another.

  /** Whether the blocks of a split's `if` statement hold costly work: a loop, or a definition that has to wait. */
  private heavy(g: Id): boolean {
    const inside = (need: Need) => need.startsWith(`arm:${g}:`);
    return this.fn.items.some((x) => {
      if (!this.live.has(x.id) || this.groupOf.get(x.id) === g) return false;
      return x.kind === 'loop' ? inside(this.loopNeed(x.id)) : isOp(x) && inside(this.need(x.id)) && this.mustWait(x.id);
    });
  }

  /** Whether a definition is a `choose` settled by an `if` statement. */
  private branched(id: Id): boolean {
    const g = this.groupOf.get(id);
    return this.planned && g !== undefined && this.stmts.has(g);
  }

  /** Decides which splits are written as `if` statements. Each one decided changes when other things are needed, so they are taken one at a time. */
  private branches() {
    for (const n of this.fn.items) {
      if (!this.live.has(n.id) || n.kind !== 'def' || n.op.kind !== 'choose') continue;
      const key = this.groupKey(n.id);
      const lead = [...this.groups.keys()].find((g) => this.groupKey(g) === key) ?? n.id;
      this.groups.set(lead, [...(this.groups.get(lead) ?? []), n]);
      this.groupOf.set(n.id, lead);
    }
    for (;;) {
      const next = [...this.groups.keys()].find((g) => !this.stmts.has(g) && this.wantsStatement(g));
      if (next === undefined) break;
      this.stmts.add(next);
      for (const cache of [this.needs, this.strictNeeds, this.allReasons, this.strictReasons, this.strictVia, this.looseFills, this.loopNeeds, this.waits, this.folds, this.shelters, this.allPlaces]) cache.clear();
    }
  }

  private groupKey(g: Id): string {
    const n = this.t.item(g) as Def;
    if (n.op.kind !== 'choose') return '';
    let key = this.groupKeys.get(g);
    if (key === undefined) {
      key = `${n.op.split} ${n.in.join(' ')}${this.ownIf(n) ? ' past' : ''}`;
      this.groupKeys.set(g, key);
    }
    return key;
  }
  private groupKeys = new Map<Id, string>();

  /**
   * A choice made only past the stop of its loop is not settled by an `if`
   * before the stop: a step that stops there would work it out for nothing.
   * Unless it costs that step nothing: each case's value takes no work that
   * a choice before the stop does not do in that case anyway.
   */
  private ownIf(n: Def): boolean {
    if (n.op.kind !== 'choose' || !this.pastStop(n, { any: false })) return false;
    const split = n.op.split;
    const before = this.fn.items.filter((m): m is Def => m.kind === 'def' && m.op.kind === 'choose' && m.op.split === split && m.in.join(' ') === n.in.join(' ') && this.live.has(m.id) && !this.pastStop(m, { any: false }));
    return n.args.some((arg, i) => {
      if (i === 0) return false;
      const done = new Set(before.flatMap((m) => [...this.costly(m.args[i]).keys(), ...this.costly(m.args[0]).keys()]));
      return [...this.costly(arg).keys()].some((what) => !done.has(what));
    });
  }

  private wantsStatement(g: Id): boolean {
    const members = this.groups.get(g)!;
    // Possible: its values are all needed together, at a time an `if` here can be reached...
    const need = this.need(members[0].id);
    if (this.untestable(need) || members.some((m) => this.need(m.id) !== need)) return false;
    // (a value that is held is a cell, and a cell is an expression)
    if (members.some((m) => this.held(m.id))) return false;
    // ...and none needs another, which one statement could not give it. "Needs" as statements do:
    // a list brings with it everything else its `for` fills, and a value settled by another `if`
    // everything that `if` settles.
    const ids = new Set(members.map((m) => m.id));
    const seen = new Set<Id>();
    const reaches = (id: Id): boolean => {
      if (ids.has(id)) return true;
      if (seen.has(id)) return false;
      seen.add(id);
      const n = this.t.item(id);
      const together =
        n.kind === 'fill'
          ? n.site.slice(n.outside).flatMap((h) => this.filling.get(h) ?? [])
          : this.branched(id)
            ? this.groups.get(this.groupOf.get(id)!)!
            : [];
      return [...needs(n), ...together.map((x) => x.id)].some(reaches);
    };
    if (members.length > 1 && members.some((m) => needs(m).some(reaches))) return false;
    // Worth it: several values to settle, a tagged record (a test per case, and an `else` for a tag
    // that is none of them), or a case that needs statements of its own.
    if (members.length > 1 || isTagged(members[0])) return true;
    const picks = (need: Need) => need.startsWith('pick:') && ids.has(need.slice(5, need.lastIndexOf(':')));
    return this.fn.items.some((n) => {
      if (!this.live.has(n.id)) return false;
      if (n.kind === 'loop') return picks(this.loopNeed(n.id));
      return isOp(n) && !isAs(n) && !isHold(n) && !isAsk(n) && picks(this.need(n.id)) && this.hides(n.id) && !this.folded(n.id);
    });
  }

  /**
   * Whether a waiting definition is written out at each use instead of in a
   * cell of its own: `shares().length`, not `once(() => shares().length)`.
   * It does no costly work itself. It waits only because it reads something
   * that waits, and that something already remembers its value, so a second
   * cell would remember nothing new. A value the program named keeps its
   * cell, and with it the name.
   */
  private inPlace(id: Id): boolean {
    const n = this.t.item(id);
    if (isAsk(n)) return true; // `fee()` at each use: the cell that is asked remembers
    return this.isLazy(id) && isOp(n) && !n.name && !isCostly(n) && !this.held(id);
  }

  /**
   * The block something with this need is written in, if not simply the body
   * it belongs to: `if:<loop>`, the `if` around a loop, or `cell:<loop>`, the
   * cell a loop waits in. Something that waits for a loop with no block of
   * its own goes where that loop goes.
   */
  private blockFor(need: Need | undefined): string | undefined {
    if (!need || need.startsWith('cell:') || need.startsWith('arm:')) return need;
    if (need.startsWith('pick:')) return this.blockFor(this.above(need)); // no block of its own: where its choice is
    if (!need.startsWith('in:')) return undefined;
    return this.guarded.has(need.slice(3)) ? `if:${need.slice(3)}` : this.blockFor(this.above(need));
  }

  /** The block a definition is written in. */
  private homeOf(id: Id): string | undefined {
    if (!this.planned) return undefined;
    if (this.branched(id)) return this.blockFor(this.around(this.splitReasons(this.groupOf.get(id)!)));
    return this.blockFor(this.around(isOp(this.t.item(id)) && this.bound(id) && this.sheltered(id) ? this.places(id) : this.reasons(id)));
  }

  /** The block a whole loop is written in, when its lists are only needed by another loop. */
  private loopBlock(loop: Id): string | undefined {
    return this.planned ? this.blockFor(this.where(loop)) : undefined;
  }

  private once(): string {
    return (this.onceName ??= this.names.fresh('once'));
  }

  private unknown(): string {
    return (this.unknownName ??= this.names.fresh('unknownCase'));
  }

  /** The helper functions the compiled code calls, as source text: empty unless one was used. */
  helpers(): string {
    return [this.onceName ? onceHelper(this.onceName) : '', this.unknownName ? unknownHelper(this.unknownName) : ''].filter(Boolean).join('\n');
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
      // (a list cut short is made by the `for` that says where: ready when that fill is, not before)
      const by = u.kind === 'target' ? units.find((x) => x.kind === 'target' && x.item.id === (u.item as Fill).by) : undefined;
      if (by) for (const x of reach(by)) s.add(x);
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

  /** A value as something to ask later: the name of its `once` cell. (`() => value` for what has no cell: a constant, a name.) */
  private cellOf(v: Val, value: (v: Val) => js.Expr): js.Expr {
    // (a field unpacked in the loop header is a plain value, whatever else it is)
    const unpacked = 'ref' in v && this.made.fieldOf.has(v.ref) && this.unpacked.has(this.made.fieldOf.get(v.ref)!.loop);
    return 'ref' in v && !unpacked && this.isLazy(v.ref) && !this.inPlace(v.ref) ? js.id(this.nameOf(this.t.item(v.ref))) : { t: 'arrow', body: value(v) };
  }

  /** The JavaScript a definition stands for. */
  private expression(n: Def, value: (v: Val) => js.Expr): js.Expr {
    const op = n.op;
    if (op.kind === 'const') return js.lit(op.value);
    if (op.kind === 'as') return value(n.args[0]);
    if (op.kind === 'hold') return this.cellOf(n.args[0], value);
    if (op.kind === 'ask') return { t: 'call', callee: value(n.args[0]), args: [] };
    if (op.kind === 'there') return { t: 'there', arg: value(n.args[0]) };
    if (op.kind === 'choose') {
      // Yes/no: `test ? a : b`. A tagged record: `test1 ? a : test2 ? b : unknownCase(...)`, every case
      // tested, and a call that stops the program for a tag that is none of them.
      const names = casesOf(op.how);
      const how = op.how;
      const none: js.Expr | undefined =
        how.kind === 'tagged' && !op.closed
          ? { t: 'call', callee: js.id(this.unknown()), args: [js.lit(how.field), { t: 'member', object: value(n.args[0]), name: how.field }] }
          : undefined;
      return names.reduceRight<js.Expr | undefined>(
        (rest, name, i) => (rest === undefined ? value(n.args[i + 1]) : { t: 'cond', test: caseTest(op.how, value(n.args[0]), name), then: value(n.args[i + 1]), otherwise: rest }),
        none,
      )!;
    }
    return js.op(op, n.args.map(value));
  }

  // -- Held values that need not be held ----------------------------------------
  //
  // store.ts holds every value it saves for a second loop: saved as it is,
  // the value would be worked out on every step, and store.ts cannot tell
  // whether anything wants that. Here it can be told. A held value is saved
  // as it is after all (`hold(cost)` becomes `cost`, and each `ask` of it a
  // plain read) when working it out there costs nothing that was not going
  // to be spent anyway:
  //
  //   - nothing costly goes into it; or
  //   - the first loop needs it for itself, on every step it is saved in
  //     (every step, or every step of the case whose record holds it); or
  //   - a second loop asks for it on every such step, and runs whenever the
  //     first does; or
  //   - nobody is sure to want it, but the code as it stands works it out on
  //     every such step all the same: a total that rides along in its `for`
  //     adds it up, wanted or not. Holding it would change nothing. (Work
  //     may then be done for nothing, and `eager` says so: it names the
  //     total, or the saved list where its readers do not use the value
  //     every time.)
  //
  // What is left held is what nothing works out for sure: those become
  // `once` cells. So a cell in the output means "this may never be run".
  //
  // The question is put to a second compiler that reads the same function
  // with every `hold` counting for nothing (`judging`). Which `ask` goes
  // with which `hold` is found by following the saved records back
  // (`sources`), and a `hold` and its `ask`s change together or not at all.

  /** Takes the hold off every held value that is worked out anyway. */
  private settle(last: boolean) {
    if (!this.fn.items.some(isHold)) return;
    const judge = new Compiler(nest(this.fn));
    judge.made = this.made;
    judge.judging = true;
    judge.plan();
    const { verdict, used } = judge.workedOutAnyway();
    // An `ask` may be handed what any of several `hold`s held, and one `hold` may be asked in several
    // places: all of them change together, or none does.
    const group = new Map<Id, Id>();
    const top = (id: Id): Id => {
      const up = group.get(id);
      if (up === undefined || up === id) return id;
      const found = top(up);
      group.set(id, found);
      return found;
    };
    const kept = new Set<Id>(), unwanted = new Set<Id>();
    const asks = this.fn.items.filter(anAsk).map((ask) => ({ ask, from: [...this.sources(ask.args[0])] }));
    for (const { from } of asks) for (const id of from) group.set(top(id), top(from[0]));
    for (const { from } of asks) if (!from.every((id) => isHold(this.t.item(id)))) kept.add(top(from[0]));
    for (const n of this.fn.items) {
      if (!aHold(n)) continue;
      const is = verdict.get(n.id) ?? 'held';
      // (worked out all the same, with nobody sure to want it: left held until the lists that ride along have loops of their own)
      if (is === 'held' || (is === 'unwanted' && !last)) kept.add(top(n.id));
      if (is === 'unwanted') unwanted.add(top(n.id));
    }
    for (const id of kept) kept.add(top(id));
    for (const id of unwanted) unwanted.add(top(id));
    const sub = new Map<Id, Val>();
    // A value worked out all the same, with nobody sure to want it. Whether the loop that walks its list
    // reads it every time is looked at when the lists are reported (`usesAll`). That cannot see a read by
    // a later loop still, out of a record carried along whole: then the list is reported here and now.
    const listsOf = (id: Id, seen = new Set<Id>()): Id[] =>
      (judge.users.get(id) ?? []).flatMap((u) => {
        if (u.kind === 'fill') return this.made.saved.has(u.id) ? [u.id] : [];
        if (u.kind !== 'def' || (u.op.kind !== 'object' && u.op.kind !== 'choose' && u.op.kind !== 'hold') || seen.has(u.id)) return [];
        seen.add(u.id);
        return listsOf(u.id, seen);
      });
    for (const n of this.fn.items) {
      if (!aHold(n) || kept.has(top(n.id))) continue;
      sub.set(n.id, n.args[0]);
      if (!unwanted.has(top(n.id)) || !judge.live.has(n.id)) continue;
      const lists = listsOf(n.id);
      const direct = ({ ask }: { ask: Def }) => {
        const loop = ask.in[ask.in.length - 1];
        return loop !== undefined && [...this.sources(this.t.loop(loop).over)].every((id) => lists.includes(id));
      };
      // (not if that loop itself uses the value whenever it is saved: then a later reader changes nothing)
      const mine = asks.filter((a) => judge.live.has(a.ask.id) && a.from.includes(n.id));
      if (mine.some((a) => !direct(a)) && !mine.some((a) => direct(a) && used.get(n.id)?.has(a.ask.id))) for (const list of lists) this.forced.add(list);
    }
    for (const { ask, from } of asks) {
      if (!from.length || kept.has(top(from[0]))) continue;
      sub.set(ask.id, ask.args[0]);
      if (!unwanted.has(top(from[0])) && 'ref' in ask.args[0]) this.sure.add(ask.args[0].ref);
    }
    if (!sub.size) return;
    // (reads of what is no longer held are plain reads)
    for (const id of [...this.made.cells]) {
      const from = [...this.sources({ ref: id })];
      if (from.length && from.every((x) => sub.has(x))) this.made.cells.delete(id);
    }
    const fix = (v: Val): Val => {
      while ('ref' in v && sub.has(v.ref)) v = sub.get(v.ref)!;
      return v;
    };
    this.fn = {
      ...this.fn,
      items: this.fn.items
        .filter((n) => !sub.has(n.id))
        .map((n) => (n.kind === 'def' ? { ...n, args: n.args.map(fix) } : n.kind === 'loop' ? { ...n, over: fix(n.over) } : n.kind === 'fill' ? { ...n, value: fix(n.value) } : n)),
      results: this.fn.results.map((r) => ({ ...r, value: fix(r.value) })),
    };
    // what stood for a hold now stands for the value itself
    const moved = new Set<Id>();
    for (const names of [this.made.aliasOf, this.made.elementIs]) {
      for (const [id, of] of names) {
        if (!sub.has(of)) continue;
        const to = fix({ ref: of });
        if ('ref' in to) names.set(id, to.ref);
        else names.delete(id);
        if (names === this.made.aliasOf) moved.add(id);
      }
    }
    // (A record may now hold one value twice: once held, once as the value a split tested. Two reads
    // in one block cannot both go by its name, so the one that just changed goes by its field's.)
    const root = (id: Id): Id => {
      for (let was = this.made.aliasOf.get(id); was !== undefined; was = this.made.aliasOf.get(id)) id = was;
      return id;
    };
    const named = new Set<string>();
    for (const pass of [false, true]) {
      for (const n of this.fn.items) {
        if (n.kind !== 'def' || !this.made.aliasOf.has(n.id) || moved.has(n.id) !== pass) continue;
        const as = `${root(n.id)} ${n.in.join(' ')}`;
        if (named.has(as) && pass) this.made.aliasOf.delete(n.id);
        named.add(as);
      }
    }
    this.sourcesOf.clear();
    this.t = table(this.fn);
  }

  /**
   * Whether a definition inside a loop is there only for lists cut short
   * before the step the loop stops on: then it is not worked out on that
   * step, and a loop that stops on its first step never works it out.
   */
  private pastStop(m: Item, held?: { any: boolean }, seen = new Set<Id>()): boolean {
    if (seen.has(m.id)) return true;
    seen.add(m.id);
    const users = this.users.get(m.id) ?? [];
    if (m.kind !== 'def' || !users.length || this.fn.results.some((r) => 'ref' in r.value && r.value.ref === m.id)) return false;
    let cut = false;
    const ok = users.every((u) => {
      if (u.kind === 'fill') return (cut = u.how === 'before' && u.site.join(' ') === m.in.join(' '));
      if (u.kind !== 'def' || u.in.join(' ') !== m.in.join(' ')) return false;
      // (a held value is worked out where it is asked for; `held` says one was met)
      if (isHold(u)) return held !== undefined && (this.judging || (held.any = cut = true));
      return this.pastStop(u, held, seen) && (cut = true);
    });
    return ok && cut;
  }

  private sourcesOf = new Map<Id, Set<Id>>();
  /**
   * Where a value read back from saved records came from: followed through
   * field reads, the entries of saved lists, records and the choices
   * between them, back to what was put in. For the argument of an `ask`,
   * that is the `hold`s whose held value it may be.
   */
  private sources(v: Val): Set<Id> {
    if ('lit' in v) return new Set();
    const had = this.sourcesOf.get(v.ref);
    if (had) return had;
    const found = new Set<Id>();
    this.sourcesOf.set(v.ref, found); // (nothing here goes round in a circle; if it did, it would add nothing)
    const n = this.t.item(v.ref);
    const all = (x: Val) => this.sources(x).forEach((id) => found.add(id));
    if (n.kind === 'loop') {
      // the entry of a list: what was yielded to it. (Of a `maybe` loop: the record a first loop saved, or else the value itself.)
      for (const id of this.sources(n.over)) {
        const list = this.t.item(id);
        // (a list cut short is still one entry for each value put in it)
        if (list.kind === 'fill' && (this.oneEach(list, n) || (!n.maybe && isCut(list)))) all(list.value);
        else found.add(n.maybe ? id : n.id);
      }
    } else if (n.kind === 'def' && n.op.kind === 'field') {
      // (a record without the field is another case's: not the one this reads)
      const name = n.op.name;
      const from = [...this.sources(n.args[0])].map((id) => this.t.item(id));
      const records = from.filter((r): r is Def => r.kind === 'def' && r.op.kind === 'object');
      for (const r of records) {
        const at = (r.op as Extract<Work, { kind: 'object' }>).keys.indexOf(name);
        if (at >= 0) all(r.args[at]);
      }
      if (records.length < from.length || !found.size) found.add(n.id);
    } else if (n.kind === 'def' && n.op.kind === 'ask') {
      // asking gives what was held
      for (const id of this.sources(n.args[0])) {
        const hold = this.t.item(id);
        if (aHold(hold)) all(hold.args[0]);
        else found.add(n.id);
      }
    } else if (n.kind === 'def' && n.op.kind === 'as') all(n.args[0]);
    else if (n.kind === 'def' && n.op.kind === 'choose') n.args.slice(1).forEach(all);
    // (what a loop that stops early found: one of the records yielded to it)
    else if (n.kind === 'fill' && n.how === 'first') all(n.value);
    else found.add(n.id);
    return found;
  }

  /**
   * For each `hold`: whether its value is worked out anyway, so that holding
   * it changes nothing (see `settle`). `wanted`: it is needed whenever it is
   * saved. `unwanted`: it is not, but the code as it stands works it out all
   * the same. `held`: neither. Asked of a compiler that is `judging`.
   */
  private workedOutAnyway(): { verdict: Map<Id, 'wanted' | 'unwanted' | 'held'>; used: Map<Id, Set<Id>> } {
    const verdict = new Map<Id, 'wanted' | 'unwanted' | 'held'>();
    /** Per `hold`: its `ask`s that are sure to be needed whenever the value is saved (whether or not their loop runs). */
    const used = new Map<Id, Set<Id>>();
    const asks = new Map<Id, Def[]>();
    for (const n of this.fn.items) {
      if (!this.live.has(n.id) || !anAsk(n)) continue;
      for (const hold of this.sources(n.args[0])) asks.set(hold, [...(asks.get(hold) ?? []), n]);
    }
    // real work: a costly definition, a loop's list or total, asking a held value (reading a saved field is none)
    const ids = new Set(this.fn.items.map((n) => n.id));
    const works = (v: Val) => [...this.costly(v).keys()].some((what) => ids.has(what) || what.startsWith('ask '));
    for (const h of this.fn.items) {
      if (!aHold(h) || !this.live.has(h.id)) continue;
      const v = h.args[0];
      if ('lit' in v) {
        verdict.set(h.id, 'wanted');
        continue;
      }
      // the cases its record is built in: a value that only exists in a case cannot be read anywhere else
      const where = this.savedWhere(h.id);
      const first = h.in[h.in.length - 1];
      // worked out as the code stands, wanted or not: a total that rides along in its `for` works out what it adds
      // (as against wanted: then the list it is saved in may still have been filled for nothing, and is reported)
      // (a value nothing reads but the hold is not worked out by anything)
      // (nor is a value read only past the stop of its loop: the step that stops does not get that far)
      const whenever = (id: Id, wanted: boolean) => (wanted || this.reasons(id).size > 0) && !this.pastStop(this.t.item(id), { any: false }) && this.wheneverItsCase(id, where!, new Set(), wanted);
      /** An `ask` of what left a loop in the record of the case the loop stopped on, read just outside that loop: needed whenever the loop stopped on that case. */
      const left = (a: Def, wanted: boolean): boolean => {
        const read = 'ref' in a.args[0] ? this.t.item(a.args[0].ref) : undefined;
        const of = read?.kind === 'def' && read.op.kind === 'field' && 'ref' in read.args[0] ? this.t.item(read.args[0].ref) : undefined;
        // (the loop that stopped being the one the value was held in: not a loop that walks records saved earlier)
        const stop = of?.kind === 'def' && 'ref' in of.args[0] ? this.t.item(of.args[0].ref) : undefined;
        if (stop?.kind !== 'fill' || stop.site[stop.outside] !== first) return false;
        return of?.kind === 'def' && of.op.kind === 'as' && a.in.join(' ') === h.in.slice(0, -1).join(' ') && this.wheneverItsCase(a.id, new Map([[of.op.split, of.op.case]]), new Set(), wanted);
      };
      const asked = (wanted: boolean) =>
        (asks.get(h.id) ?? []).some((a) => (a.in.length === h.in.length && first !== undefined && this.walksAll(a.in[a.in.length - 1], first, wanted) && whenever(a.id, wanted)) || left(a, wanted));
      // (not counting the cases its whole block is in: a loop inside a case has every step in that case)
      const around = first === undefined ? new Set<string>() : this.cases(first);
      const there = where !== undefined && [...this.cases(v.ref)].every((one) => around.has(one) || where.get(one.slice(0, one.indexOf(':'))) === one.slice(one.indexOf(':') + 1));
      if (there) used.set(h.id, new Set((asks.get(h.id) ?? []).filter((a) => a.in.length === h.in.length && whenever(a.id, true)).map((a) => a.id)));
      verdict.set(h.id, there && (!works(v) || whenever(v.ref, true) || asked(true)) ? 'wanted' : there && (whenever(v.ref, false) || asked(false)) ? 'unwanted' : 'held');
    }
    return { verdict, used };
  }

  /**
   * The cases in which a value is put into a saved list: none (every step),
   * or the case whose record holds it. Nothing if it is not simply saved.
   */
  private savedWhere(id: Id, hows = new Map<Id, SplitKind>()): Map<Id, string> | undefined {
    const found: Array<Map<Id, string>> = [];
    for (const u of this.users.get(id) ?? []) {
      // (or handed out of a loop that stops early, in the record of the case it stopped on)
      if (u.kind === 'fill' && (this.made.saved.has(u.id) || u.how === 'first')) found.push(new Map());
      else if (u.kind === 'def' && (u.op.kind === 'object' || u.op.kind === 'hold')) {
        const up = this.savedWhere(u.id, hows);
        if (!up) return undefined;
        found.push(up);
      } else if (u.kind === 'def' && u.op.kind === 'choose' && !sameVal(u.args[0], { ref: id })) {
        const up = this.savedWhere(u.id, hows), op = u.op;
        if (!up) return undefined;
        hows.set(op.split, op.how);
        u.args.forEach((arg, i) => i > 0 && sameVal(arg, { ref: id }) && found.push(new Map(up).set(op.split, casesOf(op.how)[i - 1])));
      } else return undefined;
    }
    if (!found.length) return undefined;
    const same = (a: Map<Id, string>, b: Map<Id, string>) => a.size === b.size && [...a].every(([s, c]) => b.get(s) === c);
    if (found.every((m) => same(m, found[0]))) return found[0];
    // in every case's record of one split: saved whenever that split's record is
    for (const s of found[0].keys()) {
      const without = found.map((m) => new Map([...m].filter(([x]) => x !== s)));
      const all = hows.get(s);
      if (all && without.every((m) => same(m, without[0])) && casesOf(all).every((c) => found.some((m) => m.get(s) === c))) return without[0];
    }
    return undefined;
  }

  /** Whether loop `r` takes the same steps as `first`, and runs whenever `first` does. */
  private runsWith(r: Id, first: Id): boolean {
    if (r === first) return true;
    // (a loop that may stop early does not take every step)
    if (this.breaks(r)) return false;
    if (this.t.loop(first).in.length !== this.t.loop(r).in.length || this.sameSteps(r) !== this.sameSteps(first)) return false;
    const runs = this.loopNeed(r);
    if (runs === 'always') return true;
    const firstRuns = this.loopNeed(first);
    return (runs === firstRuns && runs !== 'lazy') || firstRuns === `cell:${r}`;
  }

  // -- A loop that stops early ---------------------------------------------------
  //
  // "Every line has a number: the list of them. Any line without: nothing."
  //
  //   complete (every), numbers <- loop line in lines:
  //       yield complete: line.number != null
  //       loop number in maybe line.number:
  //           yield numbers: number
  //   result (maybe) <- loop when complete:
  //       yield result: numbers
  //
  // An `every` fill asks its steps in order, and none after the first that
  // says no. Nothing else here is read unless `complete` came out true, and
  // then the loop ran to its end. So the `for` may leave at the first no:
  //
  //   const numbers = [];
  //   let complete = true;
  //   for (const line of lines) {
  //     const number = line.number;
  //     if (number == null) {
  //       complete = false;
  //       break;
  //     }
  //     numbers.push(number);
  //   }
  //   return complete ? numbers : null;
  //
  // The `break` is right exactly when everything else the `for` fills is
  // read only inside a loop `when` this fill is true (`gated`): the lists
  // may then be cut short, and nobody sees a short one. A list that is read
  // anyway (the lengths of all the lines, say) must not be cut short, so it
  // does not share the `for`: the test, with what is only read when it
  // holds, gets a loop of its own (`rider`), made the way a second pass is.
  // A loop that breaks never shares a `for` with one that has to finish.
  //
  // What is costly and only wanted when the test holds for every step does
  // not ride along either, as no costly list does that may not be wanted
  // (see the next section): it gets a second loop, over what the first one
  // saved, and that loop waits in the `if (complete)`. So the costly work
  // is not begun before it is known that every step passed.
  //
  // Should a `for` end up with an `every` fill beside something that must
  // run to the end all the same, the test is written without the `break`
  // (`if (number == null) complete = false`): right, if not the least work.

  /** Whether a loop declares an `every` fill: its `for` may stop before the end of its list. */
  private breaks(loop: Id): boolean {
    const depth = this.t.loop(loop).in.length;
    return this.fn.items.some((k) => k.kind === 'fill' && (k.how === 'every' || k.how === 'first') && k.outside === depth && k.site[depth] === loop && (!this.planned || this.live.has(k.id)));
  }

  /**
   * Whether a fill is read only where an `every` fill of the same loop came
   * out true: every place it is used is inside a loop `when` that fill is
   * true, or in something written with such a loop.
   */
  private gated(k: Fill, every: Fill): boolean {
    if (k.outside !== every.outside || k.site[k.outside] !== every.site[every.outside]) return false;
    const places = this.places(k.id);
    return places.size > 0 && [...places].every((one) => this.chain(one).some((up) => this.gate(up, every)));
  }

  /** Whether a need is "when a loop takes its step that only does so if this `every` fill is true". */
  private gate(one: Need, every: Fill): boolean {
    if (!one.startsWith('in:')) return false;
    const w = this.t.loop(one.slice(3));
    return w.when === true && sameVal(w.over, { ref: every.id });
  }

  /**
   * Whether a value is known to be there because of where it came from: it
   * is (or was saved from) a value that a `for` tests on every step, and
   * leaves at the first one missing. The test is the first thing in that
   * `for`, so whatever else gets hold of the value, on that step or out of
   * a list saved there, has one that passed.
   */
  private passedThere(v: Val): boolean {
    const from = [...this.sources(v)];
    /** The test a loop stops at, if it asks whether `x`, a value of its step, is there. */
    const stopsAt = (loop: Id, x: Id) =>
      (this.filling.get(loop) ?? []).find((k) => {
        const test = 'ref' in k.value ? this.t.item(k.value.ref) : undefined;
        return k.how === 'every' && k.site[k.site.length - 1] === loop && test?.kind === 'def' && test.op.kind === 'there' && sameVal(test.args[0], { ref: x }) && this.stops(k);
      });
    return (
      from.length > 0 &&
      from.every((x) => {
        const path = this.t.path({ ref: x });
        if (!path.length) return false;
        if (stopsAt(path[path.length - 1], x)) return true;
        // Or: the entry of a loop that walks a list again, after a loop over the same list tested
        // every entry and left at the first one missing, and that only runs if none was.
        const again = this.t.item(x);
        if (again.kind !== 'loop' || again.maybe) return false;
        return this.fn.items.some((first) => {
          if (first.kind !== 'loop' || first.maybe || first.id === x || first.in.join(' ') !== again.in.join(' ') || !sameVal(first.over, again.over)) return false;
          const every = stopsAt(first.id, first.id);
          return every !== undefined && this.chain(this.runs(x)).some((one) => this.gate(one, every));
        });
      })
    );
  }

  /** Whether the `for` of an `every` fill may stop at the first step where it turns false: all else that `for` fills is read only where it stayed true. */
  private stops(every: Fill): boolean {
    const loop = every.site[every.outside];
    return (this.filling.get(loop) ?? []).every((k) => k.id === every.id || this.rides(k, every));
  }

  /**
   * Whether fill `k` can share the `for` that leaves where `stop` says. With
   * an `every` fill: what is read only where it came out true. With a
   * `first` fill: the lists it cuts short, which are meant to end there.
   * Nothing else, and never a second fill that stops the loop.
   */
  private rides(k: Fill, stop: Fill): boolean {
    if (stop.how === 'first') return k.by === stop.id;
    return !isCut(k) && k.how !== 'first' && this.gated(k, stop);
  }

  // -- A list that may not be wanted gets a loop of its own ----------------------
  //
  // One `for` serves every list of its loop. That is right when they are
  // wanted together, and when the extra ones cost nothing. It is wrong for
  // a list or a total that takes work of its own and may not be wanted when
  // the loop runs: the labels are always returned, the total of the fees is
  // only read for a gift.
  //
  //   for (const order of orders) {
  //     labels.push(order.name);
  //     total += courierFee(order.region);   // for nothing, if no order is a gift
  //   }
  //
  // No test up front can say whether it will be wanted, so it is not put to
  // one. The total gets a loop of its own, and that loop then waits like
  // any other (in a `once` cell, or in the `if` of the loop that reads it):
  //
  //   const total = once(() => {
  //     let total = 0;
  //     for (const order of orders) {
  //       total += courierFee(order.region);
  //     }
  //     return total;
  //   });
  //
  // The loop of its own is made the way a second pass is (store.ts): it
  // walks the list again, or what the first loop saved if the two share a
  // value, and a shared value nobody is sure to want is saved held. So
  // nothing is worked out twice, and nothing for nothing.

  /**
   * A list that rides along in a `for` at a cost, as a loop to split: it
   * goes last, alone. Judged on a copy of the function in which the hold is
   * off whatever is sure to be worked out as things stand, so that a total
   * of values a second loop needs on every step anyway is seen to cost
   * nothing. (Only on a copy: a later split may change what is sure, so the
   * holds themselves stay until the end.)
   */
  private rider(): Split | undefined {
    if (this.fn.items.every((n) => n.kind !== 'loop')) return undefined;
    const trial = new Compiler(nest(this.fn));
    trial.made = copyMade(this.made);
    trial.settle(false);
    const judge = new Compiler(nest(trial.fn));
    judge.made = trial.made;
    judge.judging = true;
    judge.plan();
    for (const n of trial.fn.items) {
      if (n.kind !== 'loop' || !judge.live.has(n.id)) continue;
      const fills = judge.filling.get(n.id) ?? [];
      if (fills.length < 2) continue; // alone already
      const mine = (x: Fill) => this.t.item(x.id) as Fill;
      // A test that stops its `for`, beside something that has to run to the end: the test goes to
      // a loop of its own, with what is only read where it holds.
      const every = fills.find((k) => (k.how === 'every' || k.how === 'first') && k.outside === n.in.length && !judge.stops(k));
      if (every) {
        const late = fills.filter((k) => k === every || judge.rides(k, every));
        if (late.length === fills.length) continue; // (nothing to part it from)
        return { depth: n.in.length, loop: n.id, early: fills.filter((k) => !late.includes(k)).map(mine), late: late.map(mine) };
      }
      // (a list the compiler saves values in is never split off: what is costly in it is held)
      // (nor is a fill that stops the `for`: the lists it cuts short need it there)
      const k = judge.riding(n.id).find((k) => !this.made.saved.has(k.id) && k.how !== 'first');
      if (k) return { depth: n.in.length, loop: n.id, early: fills.filter((x) => x.id !== k.id).map(mine), late: [mine(k)] };
    }
    return undefined;
  }

  /**
   * A list saved for a second loop that holds exactly what another list of
   * the same loop holds: one list will do. The program's own list of each
   * cost is the storage for the costs, and two loops that were handed the
   * same records walk one list of them.
   */
  private shareLists() {
    const t = this.t;
    const same = (a: Val, b: Val): boolean => {
      if (sameVal(a, b)) return true;
      if ('lit' in a || 'lit' in b) return false;
      // (two records with the same things in them, or two choices between such records)
      const x = t.item(a.ref), y = t.item(b.ref);
      if (x.kind !== 'def' || y.kind !== 'def' || x.in.join(' ') !== y.in.join(' ') || x.args.length !== y.args.length) return false;
      if (x.op.kind !== 'object' && x.op.kind !== 'choose') return false;
      return JSON.stringify(x.op) === JSON.stringify(y.op) && x.args.every((arg, i) => same(arg, y.args[i]));
    };
    const sub = new Map<Id, Id>();
    // (and a list the rewrites made by walking another and keeping each entry is that other list)
    for (const s of this.fn.items) {
      if (s.kind !== 'fill' || s.how !== 'list' || s.site.length !== s.outside + 1 || !(this.made.saved.has(s.id) || this.made.aliasOf.has(s.id))) continue;
      const loop = t.loop(s.site[s.outside]);
      if (sameVal(s.value, { ref: loop.id }) && 'ref' in loop.over) sub.set(s.id, loop.over.ref);
    }
    for (const s of this.fn.items) {
      // (not a list cut short where its loop stops: no whole list is that)
      if (s.kind !== 'fill' || s.how !== 'list' || !this.made.saved.has(s.id) || sub.has(s.id)) continue;
      const p = this.fn.items.find((n): n is Fill => n.kind === 'fill' && n !== s && !sub.has(n.id) && n.how === 'list' && n.outside === s.outside && n.site.join(' ') === s.site.join(' ') && same(n.value, s.value));
      if (!p) continue;
      // (of two saved lists, the first one written stays)
      if (this.made.saved.has(p.id) && t.position(p.id) > t.position(s.id)) sub.set(p.id, s.id);
      else sub.set(s.id, p.id);
    }
    // Where a `for` leaves at the first value missing, the program's list of the values that were
    // there holds every value the `for` saw. A list saved beside it, of each step's value, is that
    // list wherever it is read: both are read only where none was missing.
    let judge: Compiler | undefined;
    for (const s of this.fn.items) {
      if (s.kind !== 'fill' || s.how !== 'list' || !this.made.saved.has(s.id) || sub.has(s.id) || s.site.length !== s.outside + 1) continue;
      const loop = s.site[s.outside], v = s.value;
      const p = this.fn.items.find((n): n is Fill => {
        if (n.kind !== 'fill' || n.how !== 'list' || sub.has(n.id) || this.made.saved.has(n.id) || n.outside !== s.outside || n.site.length !== s.site.length + 1 || n.site[n.outside] !== loop) return false;
        const m = t.loop(n.site[n.site.length - 1]);
        return m.maybe === true && !m.when && sameVal(m.over, v) && (sameVal(n.value, v) || sameVal(n.value, { ref: m.id }));
      });
      const every = this.fn.items.find((n): n is Fill => {
        if (n.kind !== 'fill' || n.how !== 'every' || n.outside !== s.outside || n.site.length !== s.site.length || n.site[n.outside] !== loop || !('ref' in n.value)) return false;
        const test = t.item(n.value.ref);
        return test.kind === 'def' && test.op.kind === 'there' && sameVal(test.args[0], v);
      });
      if (!p || !every) continue;
      judge ??= this.planOf(this.fn, copyMade(this.made), new Set(this.sure), new Set(this.forced));
      if (judge.stops(judge.t.item(every.id) as Fill)) sub.set(s.id, p.id);
    }
    if (!sub.size) return;
    const fix = (v: Val): Val => {
      while ('ref' in v && sub.has(v.ref)) v = { ref: sub.get(v.ref)! };
      return v;
    };
    // (the list that stays goes by the name the other was already written under, in the keys of saved records)
    for (const [from] of sub) {
      const to = (fix({ ref: from }) as { ref: Id }).ref;
      if (t.item(to).kind !== 'fill') continue;
      this.names.pass(from, to);
      // (and is reported in its place)
      for (const said of [this.made.repeated, this.forced]) if (said.has(from)) said.add(to);
    }
    for (const said of [this.made.repeated, this.forced]) for (const from of sub.keys()) said.delete(from);
    this.fn = {
      ...this.fn,
      items: this.fn.items
        .filter((n) => !sub.has(n.id))
        .map((n) => (n.kind === 'def' ? { ...n, args: n.args.map(fix) } : n.kind === 'loop' ? { ...n, over: fix(n.over) } : n.kind === 'fill' ? { ...n, value: fix(n.value) } : n)),
      results: this.fn.results.map((r) => ({ ...r, value: fix(r.value) })),
    };
    for (const names of [this.made.aliasOf, this.made.elementIs]) for (const [id, to] of names) if (sub.has(to)) names.set(id, (fix({ ref: to }) as { ref: Id }).ref);
    this.sourcesOf.clear();
    this.t = table(this.fn);
  }

  /**
   * Two things that stand for one original share its name, which is fine
   * while neither can see the other: a cost in the first loop and the same
   * cost read back in the second. Where one is written inside the block of
   * the other, the later one gets a name of its own.
   */
  private apartNames() {
    const live = this.reachable(), made = this.made;
    const root = (id: Id): Id => {
      // (a value held for later, and what asking for it gives, go by the value's own name: names.ts)
      const named = (id: Id): Id | undefined => {
        const up = made.aliasOf.get(id) ?? made.elementIs.get(id);
        if (up !== undefined) return up;
        const n = this.names.find(id);
        return n.kind === 'def' && (n.op.kind === 'hold' || n.op.kind === 'ask') && 'ref' in n.args[0] ? n.args[0].ref : undefined;
      };
      for (let up = named(id); up !== undefined; up = named(id)) id = up;
      return id;
    };
    const seen = new Map<Id, Path[]>();
    for (const n of this.fn.items) {
      if (!live.has(n.id) || n.kind === 'param' || isAs(n) || isHold(n) || isAsk(n)) continue;
      const path = this.t.path({ ref: n.id }), of = root(n.id);
      const others = seen.get(of) ?? [];
      const clash = others.some((p) => p.every((h, i) => path[i] === h) || path.every((h, i) => p[i] === h));
      if (clash && of !== n.id) {
        made.aliasOf.delete(n.id);
        made.elementIs.delete(n.id);
      }
      seen.set(of !== n.id && clash ? n.id : of, [...(clash && of !== n.id ? [] : others), path]);
    }
  }

  // -- Loops that were one loop go back into one `for` ----------------------------
  //
  // Giving a list a loop of its own can leave more loops than are needed.
  // One loop filled the names, a total and the shares. The shares read the
  // total, so they went to a second loop; the total may not be wanted, so
  // it went to a third. That leaves the names and the shares in a loop
  // each, over the same orders, both always wanted, neither reading the
  // other. A person would write one `for` for the two, and so does this:
  //
  //   for (const order of orders) {
  //     names.push(order.name);
  //     shares.push(order.gift ? order.price / total() : 0);
  //   }
  //
  // Two loops are put back together only when all of this holds:
  //
  //   - they came from one loop of the function as it was given (two loops
  //     the program wrote stay two loops, as in the diagram);
  //   - they are in one block and walk the same list, and neither may stop
  //     early;
  //   - neither reads, however indirectly, a list the other fills (one
  //     `for` cannot read its own finished list);
  //   - nothing would then be worked out that is not sure to be wanted:
  //     the report of such things (`eager`) is no longer for the function
  //     with the two loops as one.
  //
  // Like sharing a `for` in the first place, this is the clever form, and
  // it is only taken when it is sure to cost nothing.

  /**
   * Whether something inside loop `b` needs, however indirectly, a list
   * that loop `a` helps to fill. A list is taken to need everything its
   * `for` does: whatever the other lists of that loop need as well.
   */
  private feeds(a: Id, b: Id, live: Set<Id>): boolean {
    const seen = new Set<Id>();
    const fills = this.fn.items.filter((n): n is Fill => n.kind === 'fill' && live.has(n.id));
    const reach = (id: Id): boolean => {
      if (seen.has(id)) return false;
      seen.add(id);
      const n = this.t.item(id);
      if (n.kind !== 'fill') return needs(n).some(reach);
      if (n.site.includes(a)) return true;
      const loop = n.site[n.outside];
      return needs(n).some(reach) || fills.some((k) => k.site.includes(loop) && reach(k.id));
    };
    const inside = (n: Item) => (n.kind === 'def' || n.kind === 'loop' ? n.in.includes(b) : n.kind === 'fill' && n.site.includes(b));
    return this.fn.items.some((n) => live.has(n.id) && inside(n) && reach(n.id));
  }

  /**
   * The function with loop `b` folded into loop `a`, which is in the same
   * block and walks the same list: everything in `b` is now in `a`, and the
   * entry of `b` is the entry of `a`. Two reads of one field of a saved
   * record become one read, and so do two copies the rewrites made of one
   * definition. `made` and `said` (sets of ids) are changed to match.
   * Returns the function, and what took the place of what.
   */
  private fold(fn: Flat, a: Id, b: Id, made: Made, said: Array<Set<Id>>): { fn: Flat; sub: Map<Id, Id> } {
    const sub = new Map<Id, Id>([[b, a]]);
    const mine = made.fields.get(a) ?? [];
    for (const f of made.fields.get(b) ?? []) {
      const has = mine.find((x) => x.key === f.key);
      if (has) sub.set(f.def, has.def);
      else mine.push(f);
    }
    if (mine.length) made.fields.set(a, mine);
    const fix = (v: Val): Val => {
      while ('ref' in v && sub.has(v.ref)) v = { ref: sub.get(v.ref)! };
      return v;
    };
    const path = (p: Path): Path => p.map((h) => (h === b ? a : h));
    const moved = (n: Item): Item =>
      n.kind === 'def' ? { ...n, args: n.args.map(fix), in: path(n.in) } : n.kind === 'loop' ? { ...n, over: fix(n.over), in: path(n.in) } : n.kind === 'fill' ? { ...n, value: fix(n.value), site: path(n.site) } : n;
    let items = fn.items.filter((n) => !sub.has(n.id)).map(moved);
    // Two copies of one definition, now side by side and reading the same things, are one definition.
    // (Only copies the rewrites made: two nodes the program wrote alike stay two.)
    const origin = (id: Id): Id => {
      for (let up = made.aliasOf.get(id); up !== undefined && up !== id; up = made.aliasOf.get(id)) id = up;
      return id;
    };
    for (let again = true; again; ) {
      again = false;
      const first = new Map<string, Def>();
      for (const n of items) {
        if (n.kind !== 'def' || !n.in.includes(a)) continue;
        const key = JSON.stringify([n.in, n.op, n.args]);
        const one = first.get(key);
        if (!one) first.set(key, n);
        else if (n.op.kind === 'as' || n.op.kind === 'ask' || n.op.kind === 'hold' || origin(one.id) === origin(n.id)) {
          sub.set(n.id, one.id);
          again = true;
        }
      }
      if (again) items = items.filter((n) => !sub.has(n.id)).map(moved);
    }
    // what is remembered about the things that went, now said of what took their place
    const to = (id: Id) => (fix({ ref: id }) as { ref: Id }).ref;
    for (const names of [made.aliasOf, made.elementIs]) {
      for (const [id, up] of [...names]) {
        if (sub.has(id) || to(up) === id) names.delete(id);
        else names.set(id, to(up));
      }
    }
    for (const set of [made.reads, made.repeated, made.cells, ...said]) for (const id of [...set]) if (sub.has(id)) (set.delete(id), set.add(to(id)));
    for (const [loop, fields] of [...made.fields]) {
      made.fields.delete(loop);
      for (const f of fields) {
        const at = made.fields.get(to(loop)) ?? [];
        if (!at.some((x) => x.def === to(f.def))) at.push({ ...f, def: to(f.def) });
        made.fields.set(to(loop), at);
      }
    }
    for (const id of [...made.fieldOf.keys()]) if (sub.has(id)) made.fieldOf.delete(id);
    for (const [loop, fields] of made.fields) for (const f of fields) made.fieldOf.set(f.def, { loop, key: f.key, at: f.at });
    for (const [loop, reads] of [...made.caseReads]) {
      made.caseReads.delete(loop);
      for (const r of reads) {
        const at = made.caseReads.get(to(loop)) ?? [];
        if (!at.some((x) => x.def === to(r.def))) at.push({ ...r, def: to(r.def) });
        made.caseReads.set(to(loop), at);
      }
    }
    return { fn: { ...fn, items, results: fn.results.map((r) => ({ ...r, value: fix(r.value) })) }, sub };
  }

  /** The function as given, planned: for asking what it would work out without being sure. */
  private planOf(fn: Flat, made: Made, sure: Set<Id>, forced: Set<Id>): Compiler {
    const c = new Compiler(nest(fn));
    c.made = made;
    c.sure = sure;
    c.forced = forced;
    c.plan();
    return c;
  }

  /** Puts loops that came from one loop back into one `for`, wherever that is sure to cost nothing. */
  private together() {
    for (let round = 0; ; round++) {
      if (round > 500) throw new Error('compile: putting loops back together did not finish');
      const made = this.made, live = this.reachable();
      const origin = (id: Id): Id => {
        for (let up = made.aliasOf.get(id); up !== undefined; up = made.aliasOf.get(id)) id = up;
        return id;
      };
      const loops = this.fn.items.filter((n): n is ItemOf<'loop'> => n.kind === 'loop' && live.has(n.id));
      const pairs = loops.flatMap((a, i) =>
        loops
          .slice(i + 1)
          // (never one that may stop early with another: see "A loop that stops early")
          .filter((b) => a.in.join(' ') === b.in.join(' ') && sameVal(a.over, b.over) && (origin(a.id) === origin(b.id) || (made.reads.has(a.id) && made.reads.has(b.id))) && !this.breaks(a.id) && !this.breaks(b.id))
          .map((b) => [a, b] as const),
      );
      let before: Set<Id> | undefined;
      let done = false;
      for (const [a, b] of pairs) {
        if (this.feeds(a.id, b.id, live) || this.feeds(b.id, a.id, live)) continue;
        before ??= new Set(this.planOf(this.fn, copyMade(made), new Set(this.sure), new Set(this.forced)).eager);
        const trialMade = copyMade(made), sure = new Set(this.sure), forced = new Set(this.forced);
        const trial = this.fold(this.fn, a.id, b.id, trialMade, [sure, forced]);
        if (!this.planOf(trial.fn, trialMade, sure, forced).eager.every((id) => before!.has(id))) continue;
        const { fn, sub } = this.fold(this.fn, a.id, b.id, made, [this.sure, this.forced]);
        for (const [from, to] of sub) this.names.pass(from, to);
        this.fn = fn;
        this.t = table(fn);
        this.sourcesOf.clear();
        this.rejoined++;
        done = true;
        break;
      }
      if (!done) return;
    }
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
      this.split = undefined;
      this.dry = true;
      this.top();
      this.dry = false;
      // No loop needs a second pass: see whether a list rides along at a cost. That one gets a loop of its own.
      this.split ??= this.rider();
      if (!this.split) break;
      this.fn = replay(this.t, this.split, this.made, (n, find) => {
        this.names.find = find;
        return this.nameOf(n);
      });
      this.rewrites++;
      this.t = table(this.fn);
      this.names.find = (id) => this.t.item(id);
    }
    this.settle(true);
    this.shareLists();
    this.together();
    this.apartNames();
    // A loop over saved records unpacks them in its header, as long as the record is not also used whole.
    const live = this.reachable();
    for (const [loop, fields] of this.made.fields) {
      const used = fields.filter((f) => live.has(f.def)).sort((x, y) => x.at - y.at);
      const whole = [...live].some((id) => !used.some((f) => f.def === id) && reads(this.t.item(id)).some((v) => 'ref' in v && v.ref === loop));
      // (a `maybe` loop has no header to unpack in: its record is read field by field, `saved.rate`)
      if (used.length && !whole && !this.t.loop(loop).maybe) this.unpacked.set(loop, used);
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
 * The entry of a `maybe` loop is the very value the loop tested, so a read
 * of the entry is written as a read of that value. Nothing changes in what
 * the function means: the read is still in the loop's body, so it still
 * only happens when the value is there. What it saves is a special case
 * everywhere else: the value sits outside the loop, where a second loop can
 * read it without anything being saved for it.
 *
 * (A `maybe` loop the back end makes later, over a record a first loop
 * saved, keeps its entry: that entry is the record.)
 */
function entriesAsValues(fn: Flat): Flat {
  const tested = new Map<Id, Val>(fn.items.flatMap((n) => (n.kind === 'loop' && n.maybe ? [[n.id, n.over] as [Id, Val]] : [])));
  if (!tested.size) return fn;
  const fix = (v: Val): Val => {
    while ('ref' in v && tested.has(v.ref)) v = tested.get(v.ref)!;
    return v;
  };
  return {
    ...fn,
    items: fn.items.map((n) => (n.kind === 'def' ? { ...n, args: n.args.map(fix) } : n.kind === 'loop' ? { ...n, over: fix(n.over) } : n.kind === 'fill' ? { ...n, value: fix(n.value) } : n)),
    results: fn.results.map((r) => ({ ...r, value: fix(r.value) })),
  };
}

/**
 * The function as it is after step 1: the same meaning, with every second
 * pass over a loop turned into a loop of its own that walks what the first
 * pass saved (store.ts). `rewrites` counts how many times that was done,
 * `saved` the lists introduced to do it, and `rejoined` how many times two
 * of the loops were put back into one. For tests and for looking at.
 */
export function lowerIL(fn: Fn): { fn: Fn; rewrites: number; saved: number; rejoined: number; text: string } {
  const c = new Compiler(fn);
  return { ...c.lowered(), rewrites: c.rewrites, saved: c.savedLists, rejoined: c.rejoined };
}

/** The compiled function as a syntax tree: one function declaration. Any helper it calls is not included. */
export function compileILToAst(fn: Fn): js.Stmt {
  return new Compiler(fn).compile();
}

/**
 * The compiled function, with what the back end can say about it:
 *   source  the JavaScript, as `compileIL` returns it
 *   eager   lists that may be filled, and saved values that may be worked
 *           out, when nothing turns out to need them: one `for` serves all
 *           the lists of its loop, wanted or not. Empty for most functions.
 *   twice   costly values, and lists, that may be worked out a second time:
 *           a second loop over what a first one saved needs them too, and
 *           the first loop only works them out in one case of a split.
 *           Empty for most functions.
 */
export function compileILDetails(fn: Fn): { source: string; eager: Id[]; twice: Id[] } {
  const c = new Compiler(fn);
  const ast = c.compile();
  const helpers = c.helpers();
  return { source: (helpers ? `${helpers}\n` : '') + js.print(ast), eager: [...new Set(c.eager)], twice: c.twice };
}

/**
 * The compiled function as JavaScript source: one function, taking the
 * parameters in order. It returns the result, or an object of the results
 * if there are several. If it needs the `once` helper, that comes first.
 */
export function compileIL(fn: Fn): string {
  return compileILDetails(fn).source;
}
