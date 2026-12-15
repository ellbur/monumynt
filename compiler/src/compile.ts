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
//    until the loop ends. The loop then runs twice, and the collects are
//    split between the two passes. See `phases` below.
//
// Ops are taken to be pure, so running one again in a second pass, or not
// at all when nothing uses it, changes nothing.

import { analyze, isIdentifier, type Analysis, type FlowId } from './analyze.js';
import * as js from './js.js';
import { refKey, type Node, type NodeOf, type Program, type Ref } from './program.js';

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
    let name = this.names.get(n.id);
    if (name) return name;
    const given = n.kind === 'join' ? undefined : n.name;
    const borrowed = n.kind === 'uncollect' ? undefined : this.outputName.get(`${n.id}.out`);
    if (given) name = this.fresh(given);
    else if (borrowed) name = this.fresh(borrowed);
    else if (n.kind === 'uncollect') name = this.fresh(this.elementHint(n));
    else if (n.kind === 'collect') name = this.fresh('list');
    else if (n.kind === 'op' && n.op.kind === 'field') name = this.fresh(n.op.name);
    else name = this.fresh('t', true);
    this.names.set(n.id, name);
    return name;
  }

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
      const collects = l.targets.map((t) => t.node as Collect);
      const pushDepth = (k: Collect) => a.flowWire(k.flow).stack.length;
      // The lists that begin here: those whose flow wire starts at this body.
      for (const k of collects) if (a.flowWire(k.flow).outside === depth) out.push({ t: 'const', name: this.nameOf(k), init: { t: 'array', items: [] } });
      const inner = this.body([...stack, l.flow], {
        values: [],
        pushes: collects.filter((k) => pushDepth(k) === depth + 1),
        through: collects.filter((k) => pushDepth(k) > depth + 1),
      });
      out.push({ t: 'forOf', name: this.nameOf(a.uncollect(l.flow)), iterable: value(l.source), body: inner });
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
   * that one must run in a later pass over the same flow. So each collect gets
   * a pass number, one more than the latest pass it has to wait for, and the
   * collects with the same flow and pass become one loop.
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
    const pass = new Map<string, number>();
    const passOf = (u: Unit): number => {
      let p = pass.get(u.key);
      if (p === undefined) {
        p = 0;
        for (const d of reach(u)) if (d.flow === u.flow) p = Math.max(p, passOf(d) + 1);
        pass.set(u.key, p);
      }
      return p;
    };
    const loops = new Map<string, Loop>();
    const byUnit = new Map<string, Loop>();
    for (const u of units) {
      if (u.kind !== 'target') continue;
      const key = `loop:${u.flow}:${passOf(u)}`;
      let l = loops.get(key);
      if (!l) loops.set(key, (l = { key, flow: u.flow!, source: u.source!, targets: [] }));
      l.targets.push(u);
      byUnit.set(u.key, l);
    }
    for (const l of loops.values()) l.targets.sort((x, y) => this.a.position(x.node.id) - this.a.position(y.node.id));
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

  compile(): js.Stmt {
    const { program } = this;
    const params = program.nodes.filter((n) => n.kind === 'input').map((n) => n.name);
    const body = this.body([], { values: program.outputs.map((o) => o.value), pushes: [], through: [] }, (value) => {
      if (program.outputs.length === 1) return [{ t: 'return', expr: value(program.outputs[0].value) }];
      return [{ t: 'return', expr: { t: 'object', props: program.outputs.map((o) => [o.name, value(o.value)] as [string, js.Expr]) } }];
    });
    return { t: 'function', name: program.name, params, body };
  }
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
