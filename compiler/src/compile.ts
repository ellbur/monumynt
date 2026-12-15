// Program -> JavaScript.
//
// The aim is code a person would write, shaped like the diagram:
//
//   an uncollect   is a `for ... of` loop
//   a collect      is a list declared before the loop and a `push` inside it
//   an op          is an expression: written where it is used if it is used
//                  once, otherwise a `const`
//
// What the compiler has to decide is *where each statement goes*. A value's
// flow stack (analyze.ts) says which loops it sits inside, so a node lands
// in the loop body for its stack and nowhere deeper: something worked out
// from inputs alone stays outside every loop, as the diagram shows it.
// Inside one body, statements are ordered so each comes after what it uses.
//
// Two things need more care, both to do with loops:
//
// 1. One uncollect, several collects. They share one loop, because that is
//    what the diagram shows: one flow, read more than once.
//
// 2. A collect that feeds back into its own flow. If the list gathered by
//    one collect is used inside the same flow (say, to divide each element
//    by the total), no single loop can do it: the list is not finished
//    until the loop ends. The flow then needs two passes. `phases` below
//    finds this; store.ts rewrites the program so the second pass walks
//    what the first one saved, and nothing is worked out twice. That is
//    repeated until no flow needs a second pass, and only then is code
//    emitted.
//
// Ops are taken to be pure, so leaving one out when nothing uses it changes
// nothing.

import { analyze, isIdentifier, type Analysis, type FlowId } from './analyze.js';
import * as js from './js.js';
import { inputRefs, refKey, type Node, type NodeId, type NodeOf, type Program, type Ref } from './program.js';
import { nothingMade, replay, type Split } from './store.js';

type Collect = NodeOf<'collect'>;

/** What a loop body (or the function body) has been asked to produce. */
interface Wanted {
  /** Values to hand back: the program's outputs. Only at the top. */
  values: Ref[];
  /** Collects that push in this very body. */
  pushes: Collect[];
  /** Collects that push somewhere deeper: their loops run through this body. */
  through: Collect[];
}

/**
 * A thing to place in one body.
 *   op:     a `const` (or an expression written inline at its one use)
 *   push:   `list.push(value)`
 *   target: a collect that needs a loop in this body. Targets over the same
 *           flow share a loop where they can.
 */
interface Unit {
  key: string;
  kind: 'op' | 'push' | 'target';
  node: Node;
  /** Values used right here, in this body. */
  uses: Ref[];
  /** Values used from inside the target's loop: they must have a name out here. */
  usesInside: Ref[];
  /** For a target: the flow to loop over in this body, and the list being walked. */
  flow?: FlowId;
  source?: Ref;
}

interface Loop {
  key: string;
  flow: FlowId;
  /** 0 for a flow's first loop in a body; more if it has to wait for an earlier one. */
  pass: number;
  source: Ref;
  targets: Unit[];
}

const RESERVED = new Set(
  ('break case catch class const continue debugger default delete do else enum export extends false finally for function if import in ' +
    'instanceof new null return super switch this throw true try typeof var void while with yield let static await async of ' +
    'undefined NaN Infinity arguments eval').split(' '),
);

class Compiler {
  private a: Analysis;
  private names = new Map<string, string>();
  private taken = new Set<string>(RESERVED);
  /** Unnamed nodes that are outputs borrow the output's name. */
  private outputName = new Map<string, string>();
  /** Nodes made while giving second passes their saved values (store.ts). */
  private made = nothingMade();
  /** While looking for a flow that needs a second pass: walk the bodies, emit nothing. */
  private dry = false;
  private split: Split | undefined;
  /** Loops over saved records that unpack them in the loop header: the field reads, per uncollect. */
  private unpacked = new Map<NodeId, Array<{ key: string; node: NodeId }>>();
  /** How many times a flow was given a second pass of its own. */
  rewrites = 0;
  /** How many lists were introduced to carry values to a second pass. */
  get savedLists(): number {
    return this.made.saved.size;
  }

  constructor(private program: Program) {
    this.a = analyze(program);
    // Names the compiled code must not shadow: the function itself, inputs, and anything a call reaches for.
    this.taken.add(program.name);
    for (const n of program.nodes) {
      if (n.kind === 'input') this.taken.add(n.name);
      if (n.kind === 'op' && n.op.kind === 'call') this.taken.add(n.op.fn.split('.')[0]);
    }
    for (const o of program.outputs) if (isIdentifier(o.name) && !this.outputName.has(refKey(o.value))) this.outputName.set(refKey(o.value), o.name);
  }

  // -- Names ----------------------------------------------------------------

  private fresh(hint: string, numbered = false): string {
    for (let i = 1; ; i++) {
      const name = i === 1 && !numbered ? hint : `${hint}${i}`;
      if (!this.taken.has(name)) {
        this.taken.add(name);
        return name;
      }
    }
  }

  /** The variable that holds a node's value. A node keeps one name wherever it is emitted. */
  private nameOf(n: Node): string {
    if (n.kind === 'input') return n.name;
    const original = this.made.aliasOf.get(n.id);
    if (original !== undefined) return this.nameOf(this.find(original));
    let name = this.names.get(n.id);
    if (name) return name;
    // The element of a saved list is the value that was saved: it keeps that value's name, if the first loop gave it one.
    const was = this.made.elementIs.get(n.id);
    if (was !== undefined && this.hasName(this.find(was))) return this.nameOf(this.find(was));
    const given = n.kind === 'join' ? undefined : n.name;
    const borrowed = n.kind === 'uncollect' ? undefined : this.outputName.get(`${n.id}.out`);
    if (given) name = this.fresh(given);
    else if (borrowed) name = this.fresh(borrowed);
    else if (n.kind === 'uncollect') name = this.fresh(this.elementHint(n));
    else if (n.kind === 'collect') name = this.fresh(this.made.saved.has(n.id) ? this.savedHint(n) : 'list');
    else if (n.kind === 'op' && n.op.kind === 'field') name = this.fresh(n.op.name);
    else name = this.fresh('t', true);
    this.names.set(n.id, name);
    return name;
  }

  /** Whether a node already has a variable, or is sure to get one: false for a value so far only written inline. */
  private hasName(n: Node): boolean {
    const original = this.made.aliasOf.get(n.id);
    if (original !== undefined) return this.hasName(this.find(original));
    return n.kind === 'input' || n.kind === 'collect' || this.names.has(n.id) || (n.kind !== 'join' && n.name !== undefined);
  }

  /** `offsets` for a list that saves each step's `offset`; `savedOrders` for records saved per order; otherwise `saved`. */
  private savedHint(n: Collect): string {
    const value = this.find(n.value.node);
    if (value.kind === 'op' && value.op.kind === 'object') {
      // a record of several values, one per step of the flow: named after the flow's element
      const element = this.nameOf(this.find(n.flow.node));
      return /^(item|t)\d*$/.test(element) ? 'saved' : `saved${element[0].toUpperCase()}${element.slice(1)}s`;
    }
    if (value.kind === 'collect') return 'saved'; // a list of lists
    const of = this.nameOf(value);
    return /^t\d+$/.test(of) || /s$/.test(of) ? 'saved' : `${of}s`;
  }

  /** A node by id, including one a rewrite in progress has just made. */
  private find: (id: NodeId) => Node = (id) => this.a.node(id);

  /** `row` for the elements of `rows`; otherwise `item`. */
  private elementHint(n: NodeOf<'uncollect'>): string {
    const src = this.a.node(n.source.node);
    const of = src.kind === 'join' ? undefined : src.name ?? (src.kind === 'op' && src.op.kind === 'field' ? src.op.name : undefined);
    return of && /[a-z]s$/i.test(of) && !/ss$/i.test(of) && of.length > 1 ? of.slice(0, -1) : 'item';
  }

  // -- What a loop needs from outside it --------------------------------------

  /**
   * The values a collect's loop reaches for from outside, when that loop sits
   * in a body `depth` flows deep: everything with a stack no deeper than
   * that, found by walking back from the pushed value through whatever lives
   * inside the loop. The list the loop itself walks is not included.
   */
  private usedFromOutside(k: Collect, depth: number): Ref[] {
    const found = new Map<string, Ref>();
    const seen = new Set<string>();
    const visit = (r: Ref) => {
      if (seen.has(refKey(r))) return;
      seen.add(refKey(r));
      if (this.a.stack(r).length <= depth) return void found.set(refKey(r), r);
      const n = this.a.node(r.node);
      if (n.kind === 'op') n.args.forEach(visit);
      else if (n.kind === 'collect') this.insideOf(n, this.a.stack(r).length).forEach(visit);
      // an element: the collect that covers its flow has already brought in its source
    };
    this.insideOf(k, depth + 1).forEach(visit);
    return [...found.values()];
  }

  /** What a collect consumes: its value, and the list walked by each flow it covers from stack index `from` on. */
  private insideOf(k: Collect, from: number): Ref[] {
    const wire = this.a.flowWire(k.flow);
    return [k.value, ...wire.stack.slice(Math.max(from, wire.outside)).map((f) => this.a.uncollect(f).source)];
  }

  // -- One body ---------------------------------------------------------------

  /**
   * The statements of one body: the function body (`stack` empty) or the body
   * of the loop over the last flow of `stack`.
   */
  private body(stack: FlowId[], wanted: Wanted, finish?: (value: (r: Ref) => js.Expr) => js.Stmt[]): js.Stmt[] {
    const a = this.a, depth = stack.length;
    const here = (r: Ref) => a.stack(r).length === depth;

    // 1. Find everything that has to be placed in this body.
    const units = new Map<string, Unit>();
    /** The unit that produces a value in this body, if a statement is needed for it at all. */
    const producer = (r: Ref): Unit | undefined => {
      if (!here(r)) return undefined; // it has a name further out already
      const n = a.node(r.node);
      if (this.made.fieldOf.has(n.id) && this.unpacked.has(this.made.fieldOf.get(n.id)!.uncollect)) return undefined; // unpacked in the loop header
      if (n.kind === 'op' || (n.kind === 'const' && n.name)) return units.get(`op:${n.id}`) ?? add({ key: `op:${n.id}`, kind: 'op', node: n, uses: n.kind === 'op' ? n.args : [], usesInside: [] });
      if (n.kind === 'collect') return target(n);
      return undefined; // an input, a plain constant, or this loop's own element
    };
    const add = (u: Unit): Unit => {
      units.set(u.key, u);
      [...u.uses, ...u.usesInside].forEach(producer);
      return u;
    };
    const target = (k: Collect): Unit => {
      const had = units.get(`target:${k.id}`);
      if (had) return had;
      const flow = a.flowWire(k.flow).stack[depth];
      const source = a.uncollect(flow).source;
      return add({ key: `target:${k.id}`, kind: 'target', node: k, uses: [source], usesInside: this.usedFromOutside(k, depth), flow, source });
    };
    wanted.values.forEach(producer);
    const sinks = [
      ...wanted.through.map(target),
      ...wanted.pushes.map((k) => add({ key: `push:${k.id}`, kind: 'push', node: k, uses: [k.value], usesInside: [] })),
    ].sort((x, y) => a.position(x.node.id) - a.position(y.node.id));

    const dependencies = (u: Unit) => [...new Set([...u.uses, ...u.usesInside].map(producer).filter((d): d is Unit => !!d))];

    // 2. Share loops. Collects over one flow go in one loop, unless one of them
    //    needs another's finished list: then it waits for a later pass.
    const loops = this.phases([...units.values()], dependencies);
    const loopOf = (u: Unit) => loops.get(u.key)!;
    const pushDepth = (k: Collect) => a.flowWire(k.flow).stack.length;
    /** What the body of a loop is asked for. */
    const inner = (l: Loop): Wanted => {
      const collects = l.targets.map((t) => t.node as Collect);
      return { values: [], pushes: collects.filter((k) => pushDepth(k) === depth + 1), through: collects.filter((k) => pushDepth(k) > depth + 1) };
    };
    const late = [...loops.values()].find((l) => l.pass > 0);
    if (this.dry) {
      // Looking for a flow that needs a second pass: report the outermost, emit nothing.
      if (late && !this.split) {
        const collects = (pick: (l: Loop) => boolean) => [...new Set(loops.values())].filter((l) => l.flow === late.flow && pick(l)).flatMap((l) => l.targets.map((t) => t.node as Collect));
        this.split = { depth, flow: late.flow, early: collects((l) => l.pass === 0), late: collects((l) => l.pass > 0) };
      }
      if (!this.split) for (const l of new Set(loops.values())) this.body([...stack, l.flow], inner(l));
      return [];
    }
    if (late) throw new Error(`compile: ${late.flow} still needs a second pass`);

    // 3. Decide what gets a name. An unnamed op used exactly once, by something
    //    in this same body, is written at its use. Anything used from inside a
    //    loop keeps a name, so it is worked out once, before the loop.
    const usedHere = new Map<string, number>();
    const pinned = new Set<string>();
    const count = (r: Ref) => {
      const p = producer(r);
      if (p) usedHere.set(p.key, (usedHere.get(p.key) ?? 0) + 1);
    };
    const pin = (r: Ref) => {
      const p = producer(r);
      if (p) pinned.add(p.key);
    };
    for (const u of units.values()) {
      if (u.kind !== 'target') u.uses.forEach(count);
      u.usesInside.forEach(pin);
    }
    for (const l of new Set(loops.values())) count(l.source);
    wanted.values.forEach(wanted.values.length > 1 ? pin : count);
    const inline = (u: Unit) => u.kind === 'op' && u.node.kind === 'op' && !u.node.name && !pinned.has(u.key) && usedHere.get(u.key) === 1;

    const value = (r: Ref): js.Expr => {
      const n = a.node(r.node);
      if (n.kind === 'const' && !n.name) return js.lit(n.value);
      const p = producer(r);
      return p && inline(p) ? this.expression(n as NodeOf<'op'>, value) : js.id(this.nameOf(n));
    };

    // 4. Emit, each thing straight after what it depends on.
    const out: js.Stmt[] = [];
    const done = new Set<string>();
    const emit = (u: Unit) => {
      if (u.kind === 'target') return emitLoop(loopOf(u));
      if (done.has(u.key)) return;
      done.add(u.key);
      dependencies(u).forEach(emit);
      if (u.kind === 'push') out.push({ t: 'expr', expr: { t: 'call', callee: { t: 'member', object: js.id(this.nameOf(u.node)), name: 'push' }, args: [value((u.node as Collect).value)] } });
      else if (!inline(u)) out.push({ t: 'const', name: this.nameOf(u.node), init: u.node.kind === 'const' ? js.lit(u.node.value) : this.expression(u.node as NodeOf<'op'>, value) });
    };
    const emitLoop = (l: Loop) => {
      if (done.has(l.key)) return;
      done.add(l.key);
      l.targets.flatMap(dependencies).forEach(emit);
      // The lists that begin here: those whose flow wire starts at this body.
      for (const t of l.targets) if (a.flowWire((t.node as Collect).flow).outside === depth) out.push({ t: 'const', name: this.nameOf(t.node), init: { t: 'array', items: [] } });
      // A loop over saved records unpacks them in its header: `for (const { order, cost } of saved)`.
      const fields = this.unpacked.get(l.flow);
      const binding = fields
        ? `{ ${fields.map((f) => [f.key, this.nameOf(a.node(f.node))]).map(([key, name]) => (key === name ? key : `${key}: ${name}`)).join(', ')} }`
        : this.nameOf(a.uncollect(l.flow));
      out.push({ t: 'forOf', binding, iterable: value(l.source), body: this.body([...stack, l.flow], inner(l)) });
    };
    for (const r of wanted.values) {
      const p = producer(r);
      if (p) emit(p);
    }
    sinks.forEach(emit);
    if (finish) out.push(...finish(value));
    return out;
  }

  /**
   * Groups the collects that need a loop in one body into loops.
   *
   * Collects over the same flow share a loop when they can. They cannot when
   * one of them depends, however indirectly, on the finished list of another:
   * that one has to wait for a later loop over the same flow. Two flows can
   * also wait on each other: flow A needs a list from flow B, which needs a
   * different list from flow A. Then one of them has to go first with only
   * part of its collects.
   *
   * So the loops are scheduled one at a time. A collect is ready when every
   * list it waits for is finished. Each round picks a flow and gives it a
   * loop holding all its ready collects: a flow whose collects are all ready
   * if there is one (that loop is whole, so nothing is lost by running it),
   * otherwise the flow of the earliest ready collect. A flow's first loop is
   * pass 0, its next pass 1, and so on.
   */
  private phases(units: Unit[], dependencies: (u: Unit) => Unit[]): Map<string, Loop> {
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
    const position = (u: Unit) => this.a.position(u.node.id);
    let waiting = units.filter((u) => u.kind === 'target').sort((x, y) => position(x) - position(y));
    const finished = new Set<Unit>();
    const passes = new Map<FlowId, number>();
    const byUnit = new Map<string, Loop>();
    while (waiting.length) {
      const ready = waiting.filter((u) => [...reach(u)].every((d) => finished.has(d)));
      if (!ready.length) throw new Error('compile: collects wait on each other in a circle');
      const whole = ready.find((u) => waiting.every((w) => w.flow !== u.flow || ready.includes(w)));
      const flow = (whole ?? ready[0]).flow!;
      const targets = ready.filter((u) => u.flow === flow);
      const pass = passes.get(flow) ?? 0;
      passes.set(flow, pass + 1);
      const loop: Loop = { key: `loop:${flow}:${pass}`, flow, pass, source: targets[0].source!, targets };
      for (const u of targets) {
        byUnit.set(u.key, loop);
        finished.add(u);
      }
      waiting = waiting.filter((u) => !finished.has(u));
    }
    return byUnit;
  }

  /** The JavaScript an op stands for. */
  private expression(n: NodeOf<'op'>, value: (r: Ref) => js.Expr): js.Expr {
    const args = n.args.map(value);
    switch (n.op.kind) {
      case 'binary':
        return { t: 'binary', op: n.op.operator, left: args[0], right: args[1] };
      case 'unary':
        return { t: 'unary', op: n.op.operator, arg: args[0] };
      case 'call':
        return { t: 'call', callee: js.path(n.op.fn), args };
      case 'method':
        return { t: 'call', callee: { t: 'member', object: args[0], name: n.op.name }, args: args.slice(1) };
      case 'field':
        return { t: 'member', object: args[0], name: n.op.name };
      case 'index':
        return { t: 'index', object: args[0], index: args[1] };
      case 'array':
        return { t: 'array', items: args };
      case 'object':
        return { t: 'object', props: n.op.keys.map((k, i) => [k, args[i]] as [string, js.Expr]) };
    }
  }

  /** The top of the walk: the function body, asked for the outputs. */
  private top(finish?: (value: (r: Ref) => js.Expr) => js.Stmt[]): js.Stmt[] {
    return this.body([], { values: this.program.outputs.map((o) => o.value), pushes: [], through: [] }, finish);
  }

  /**
   * Rewrites the program until no flow needs a second pass: each one found
   * (outermost first) is given a flow of its own over what the first pass
   * saved. Returns the program that is then emitted.
   */
  lower(): Program {
    for (let round = 0; ; round++) {
      if (round > 500) throw new Error('compile: giving second passes their own flows did not finish');
      this.dry = true;
      this.split = undefined;
      this.top();
      this.dry = false;
      if (!this.split) break;
      this.program = replay(this.a, this.split, this.made, (n, find) => {
        this.find = find;
        return this.nameOf(n);
      });
      this.rewrites++;
      this.a = analyze(this.program);
      this.find = (id) => this.a.node(id);
    }
    // A loop over saved records unpacks them in its header, as long as the record is not also used whole.
    const byId = new Map(this.program.nodes.map((n) => [n.id, n]));
    const live = new Set<NodeId>();
    const reach = (id: NodeId) => {
      if (live.has(id)) return;
      live.add(id);
      for (const i of inputRefs(byId.get(id)!)) reach(i.ref.node);
    };
    this.program.outputs.forEach((o) => reach(o.value.node));
    for (const [u, fields] of this.made.fields) {
      const used = fields.filter((f) => live.has(f.node)).sort((x, y) => x.at - y.at);
      const whole = [...live].some((id) => !used.some((f) => f.node === id) && inputRefs(byId.get(id)!).some((i) => i.ref.node === u && i.ref.port === 'el'));
      if (used.length && !whole) this.unpacked.set(u, used);
    }
    return this.program;
  }

  compile(): js.Stmt {
    const program = this.lower();
    const params = program.nodes.filter((n) => n.kind === 'input').map((n) => n.name);
    const body = this.top((value) => {
      if (program.outputs.length === 1) return [{ t: 'return', expr: value(program.outputs[0].value) }];
      return [{ t: 'return', expr: { t: 'object', props: program.outputs.map((o) => [o.name, value(o.value)] as [string, js.Expr]) } }];
    });
    return { t: 'function', name: program.name, params, body };
  }
}

/**
 * The program as it is just before code is emitted: the same meaning, with
 * every second pass over a flow turned into a flow of its own that walks
 * what the first pass saved (store.ts). `rewrites` counts how many times
 * that was done, and `saved` the lists introduced to do it. For tests and
 * for looking at.
 */
export function lower(program: Program): { program: Program; rewrites: number; saved: number } {
  const c = new Compiler(program);
  return { program: c.lower(), rewrites: c.rewrites, saved: c.savedLists };
}

/** The compiled program as a syntax tree: one function declaration. */
export function compileToAst(program: Program): js.Stmt {
  return new Compiler(program).compile();
}

/**
 * The compiled program as JavaScript source: one function, named after the
 * program, taking the inputs in order. It returns the output, or an object
 * of the outputs if there are several. Throws ProgramError if the program
 * is not well formed.
 */
export function compile(program: Program): string {
  return js.print(compileToAst(program));
}
