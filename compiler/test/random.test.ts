// Random programs: the compiled JavaScript must agree with the reference
// interpreter on every one. The interpreter places nothing and shares
// nothing, so any mistake in where the compiler puts a statement, or in how
// it gives a flow a second pass, shows up as a different answer (or as code
// that does not run).
//
// Each program is also run with every arithmetic node counting its calls.
// No node may run more often than its place in the diagram says: once per
// step of the flows it is inside. That is what catches a second pass
// working a value out again instead of reading what the first pass saved.
//
// Programs are built as plain data, one random node at a time, keeping a
// node only if the program is still well formed. Seeded, so a failure names
// the seed that reproduces it.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyze, check, compile, compileDetails, flowKind, inputRefs, interpret, interpretIL, lower, toIL, type Node, type Program, type Ref } from '../src/index.js';
import { externs } from '../src/examples.js';
import { run } from '../src/run.js';

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A value wire and how many lists deep its type is: 0 a number, 1 a list of numbers, ... With `record`, the numbers are tagged records instead. */
interface Typed {
  ref: Ref;
  depth: number;
  record?: boolean;
  /** For a record on a case's wire: the case it is known to be in. */
  tag?: string;
  /**
   * The value may be missing (`null`). A list or a record that may be
   * missing is only ever opened into an option flow: anything else would
   * stop the program. A number that may be missing is used like any other,
   * since arithmetic on `null` gives a number in the interpreter and in the
   * compiled code alike.
   */
  maybe?: boolean;
}

/**
 * A tagged record: `kind` and `side` each name a case. Besides the fields
 * every piece has, it has one named after each of its cases (`piece.a` for
 * kind a), and only that one. So reading `piece.a.n` of a piece that is not
 * of kind a does not give a wrong number: it stops the program.
 */
const piece = (kind: string, side: string, n: number, items: number[]) => ({ kind, side, n, items, [kind]: { n: n + 1, items: [...items, n] }, [side]: { n: n + 2, items } });
const inputs = {
  xs: [1, 2, 3], ys: [4, 5], grid: [[1, 2], [3], [], [4, 5, 6]], k: 10, none: [], zero: 0,
  pieces: [piece('a', 'l', 2, [1, 2]), piece('b', 'r', 0, []), piece('c', 'l', 5, [3]), piece('a', 'r', 7, [4, 5, 6])],
  piece: piece('b', 'l', 3, [7, 8]),
  // for option flows: values that are there, values that are missing, and lists of both
  some: 6, nothing: null, gaps: [3, null, 0, null, 8], maybeList: [2, 9], noList: null,
  maybePieces: [piece('c', 'r', 4, [1]), null, piece('a', 'l', 1, [2, 3]), null],
};
const TAGS = { kind: ['a', 'b', 'c'], side: ['l', 'r'] };

function randomProgram(seed: number, size: number, cases: boolean | 'feedback' = false, options = false, commutes = false, stops = false): Program {
  const rand = rng(seed);
  const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)];
  const out = (node: string, port = 'out'): Ref => ({ node, port });

  const nodes: Node[] = [
    { id: 'xs', kind: 'input', name: 'xs' },
    { id: 'ys', kind: 'input', name: 'ys' },
    { id: 'grid', kind: 'input', name: 'grid' },
    { id: 'k', kind: 'input', name: 'k' },
    { id: 'none', kind: 'input', name: 'none' }, // an empty list: loops over it take no steps
  ];
  const values: Typed[] = [
    { ref: out('xs'), depth: 1 }, { ref: out('ys'), depth: 1 }, { ref: out('grid'), depth: 2 }, { ref: out('k'), depth: 0 }, { ref: out('none'), depth: 1 },
  ];
  if (cases) {
    nodes.push({ id: 'zero', kind: 'input', name: 'zero' }, { id: 'pieces', kind: 'input', name: 'pieces' }, { id: 'piece', kind: 'input', name: 'piece' }); // `zero`: a number that is "no" when split
    values.push({ ref: out('zero'), depth: 0 }, { ref: out('pieces'), depth: 1, record: true }, { ref: out('piece'), depth: 0, record: true });
  }
  if (options) {
    for (const name of ['some', 'nothing', 'gaps', 'maybeList', 'noList']) nodes.push({ id: name, kind: 'input', name });
    values.push({ ref: out('some'), depth: 0, maybe: true }, { ref: out('nothing'), depth: 0, maybe: true }, { ref: out('gaps'), depth: 1 });
    values.push({ ref: out('maybeList'), depth: 1, maybe: true }, { ref: out('noList'), depth: 1, maybe: true });
    if (cases) {
      // a list of records, some missing: its entries are records that may be missing
      nodes.push({ id: 'maybePieces', kind: 'input', name: 'maybePieces' }, { id: 'maybeEach', kind: 'uncollect', from: 'list', source: out('maybePieces') });
      values.push({ ref: out('maybeEach', 'el'), depth: 0, record: true, maybe: true });
    }
  }
  const flows: Ref[] = [];
  /** The iter flows that commutes handed back, now inside the option flow taken out: only ever collected. */
  const insides: Ref[] = [];
  /** The flows that stops handed on: collected before or through the stop, or stopped again. */
  const shortened: Ref[] = [];
  if (options && cases) flows.push(out('maybeEach', 'flow'));
  /** The kind of flow on a flow wire made so far. */
  const kindOf = (f: Ref) => flowKind(f, (id) => nodes.find((n) => n.id === id));
  /** The one collect built so far for each kind of flow. */
  const closerOf = (f: Ref) => (kindOf(f) === 'option' ? ('nullable' as const) : ('list' as const));
  /** The splits made so far, each with its case wires. */
  const splits: Array<{ id: string; cases: Ref[] }> = [];
  const of = (depth: (d: number) => boolean) => values.filter((v) => depth(v.depth));

  if (cases === 'feedback') {
    // start inside a flow with a split in it, so that even a small program can have the shape
    if (rand() < 0.6) {
      const field = pick(['kind', 'side'] as const);
      nodes.push({ id: 'each', kind: 'uncollect', from: 'list', source: out('pieces') }, { id: 'which', kind: 'split', how: { kind: 'tagged', field, cases: TAGS[field] }, source: out('each', 'el') });
      values.push({ ref: out('each', 'el'), depth: 0, record: true }, ...TAGS[field].map((name) => ({ ref: out('which', name), depth: 0, record: true, tag: name })));
      splits.push({ id: 'which', cases: TAGS[field].map((name) => out('which', `${name}.case`)) });
    } else {
      nodes.push({ id: 'each', kind: 'uncollect', from: 'list', source: out(pick(['xs', 'ys'])) }, { id: 'which', kind: 'split', how: { kind: 'yesNo' }, source: out('each', 'el') });
      values.push({ ref: out('each', 'el'), depth: 0 });
      splits.push({ id: 'which', cases: [out('which', 'yes.case'), out('which', 'no.case')] });
    }
    flows.push(out('each', 'flow'));
  }
  const given = nodes.length;
  const isPrefix = (x: string[], y: string[]) => x.length <= y.length && x.every((f, i) => f === y[i]);
  const related = (x: string[], y: string[]) => isPrefix(x, y) || isPrefix(y, x);
  /** Mostly the newest few, so programs grow on from what was just made instead of starting over. */
  const recent = <T>(xs: T[]): T => (rand() < 0.6 ? pick(xs.slice(-4)) : pick(xs));

  for (let i = 0; nodes.length < size + given && i < size * 20; i++) {
    const id = `n${nodes.length}`;
    const a = analyze({ name: 'p', nodes, outputs: [] });
    let node!: Node, made: Typed | undefined, flow: Ref | undefined, inside: Ref | undefined, loose = false;
    const before: Array<{ node: Node; made?: Typed }> = [];
    const also: Typed[] = [];
    /** Things to note once the node is kept. */
    const accepted: Array<() => void> = [];
    // (a list or a record that may be missing is not one yet: only an option flow may open it)
    const numbers = of((d) => d === 0).filter((v) => !v.record), lists = of((d) => d >= 1).filter((v) => !v.maybe), records = of((d) => d === 0).filter((v) => v.record && !v.maybe);
    /** Flow wires and case wires a new uncollect or split could be opened within, given where its source is. */
    const around = (source: Ref) => [...flows.filter((f) => related(a.flowWire(f).stack, a.stack(source))), ...splits.flatMap((s) => s.cases).filter((c) => related(a.caseWire(c), a.stack(source)))];
    const kinds = ['op', 'op', 'op', 'uncollect', 'uncollect', 'uncollect', 'collect', 'collect', 'collect', 'collect', 'join', 'join', 'sum', 'sum', 'length', 'feedback'];
    if (cases) kinds.push('yesNo', 'tagged', 'tagged', 'field', 'field', 'field', 'merge', 'merge', 'merge', 'merge');
    if (cases === 'feedback') kinds.push('uncollect', 'tagged', 'field', 'field', ...Array(6).fill('caseFeedback'));
    // (more of them where there is more else to pick from, so that they still turn up)
    if (options) for (let n = cases === 'feedback' ? 4 : cases ? 2 : 1; n > 0; n--) kinds.push(...Array(5).fill('option'), 'collect', 'collect', 'join', 'join', 'join', 'feedback');
    if (commutes) for (let n = cases === 'feedback' ? 4 : cases ? 2 : 1; n > 0; n--) kinds.push(...Array(3).fill('commute'), ...Array(4).fill('gather'), ...Array(5).fill('allThere'), 'option', 'collect', 'join');
    if (stops) for (let n = options ? 2 : 1; n > 0; n--) kinds.push(...Array(cases === 'feedback' ? 8 : 5).fill('stop'), ...Array(cases === 'feedback' ? 8 : 5).fill('beside'), ...Array(cases === 'feedback' ? 10 : 6).fill('firstThat'), 'yesNo', 'yesNo', 'merge', 'merge', 'merge');
    switch (pick(kinds)) {
      case 'stop': {
        // An iter flow (or the flow another stop handed on), stopped on one or two cases of splits
        // inside it, each with a value of its step or without.
        const plain = flows.filter((g) => kindOf(g) === 'iter' && a.flowWire(g).stack.length - a.flowWire(g).outside === 1 && nodes.find((n) => n.id === g.node)!.kind === 'uncollect');
        const from = [...plain, ...shortened];
        if (!from.length) continue;
        const f = recent(from), stack = a.flowWire(f).stack;
        const inStep = splits.flatMap((s) => s.cases).filter((c) => isPrefix(stack, a.caseWire(c)) && a.caseWire(c).slice(stack.length).every((entry) => a.isCase(entry)));
        if (!inStep.length) continue;
        const on = [...new Set(rand() < 0.3 ? [recent(inStep), pick(inStep)] : [recent(inStep)])];
        const leaving = on.map((c) => {
          const fits = values.filter((v) => isPrefix(a.stack(v.ref), a.caseWire(c)) && (!v.maybe || (v.depth === 0 && !v.record)));
          return fits.length && rand() < 0.75 ? [recent(fits)] : [];
        });
        node = { id, kind: 'stop', flow: f, stops: on.map((c, n) => ({ name: `on${n}`, case: c, values: leaving[n].map((v) => v.ref) })) };
        accepted.push(() => splits.push({ id, cases: [...on.map((_, n) => out(id, `on${n}.case`)), out(id, 'done.case')] }));
        leaving.forEach((vs, n) => vs.forEach((v, j) => also.push({ ...v, ref: out(id, `on${n}.${j}`) })));
        accepted.push(() => shortened.push(out(id, 'flow')));
        loose = true;
        break;
      }
      case 'firstThat': {
        // The whole shape at once: inside an iter flow, a number of the step is split yes/no; the flow
        // stops on one of the two, and a number of that step leaves with it; something per step is
        // gathered beside the stop; and outside, the cases are merged into one number.
        const iters = flows.filter((g) => kindOf(g) === 'iter' && a.flowWire(g).stack.length - a.flowWire(g).outside === 1 && nodes.find((n) => n.id === g.node)!.kind === 'uncollect');
        if (!iters.length) continue;
        const g = recent(iters), stack = a.flowWire(g).stack;
        const inFlow = numbers.filter((v) => isPrefix(a.stack(v.ref), stack));
        const here = inFlow.filter((v) => a.stack(v.ref).length === stack.length);
        if (!here.length) continue;
        const letter = () => 'abcdefghijklmnopqrstuvwxyz'[before.length];
        let tested = recent(here).ref;
        if (rand() < 0.6) {
          const step: Node = { id: `${id}${letter()}`, kind: 'op', op: { kind: 'binary', operator: pick(['+', '-', '*'] as const) }, args: [tested, recent(inFlow).ref] };
          before.push({ node: step, made: { ref: out(step.id), depth: 0 } });
          tested = out(step.id);
        }
        const split: Node = { id: `${id}${letter()}`, kind: 'split', how: { kind: 'yesNo' }, source: tested };
        before.push({ node: split });
        const on = pick(['yes', 'no']);
        let leaves = recent(here).ref;
        if (rand() < 0.5) {
          const step: Node = { id: `${id}${letter()}`, kind: 'op', op: { kind: 'binary', operator: pick(['+', '-', '*'] as const) }, args: [leaves, recent(inFlow).ref] };
          before.push({ node: step, made: { ref: out(step.id), depth: 0 } });
          leaves = out(step.id);
        }
        const stop: Node = { id: `${id}${letter()}`, kind: 'stop', flow: g, stops: [{ name: 'hit', case: out(split.id, `${on}.case`), values: [leaves] }] };
        before.push({ node: stop });
        accepted.push(() => splits.push({ id: stop.id, cases: [out(stop.id, 'hit.case'), out(stop.id, 'done.case')] }));
        accepted.push(() => shortened.push(out(stop.id, 'flow')));
        let gathered: Ref | undefined;
        if (rand() < 0.7) {
          let each = recent(here).ref;
          if (rand() < 0.5) {
            const step: Node = { id: `${id}${letter()}`, kind: 'op', op: { kind: 'binary', operator: pick(['+', '-', '*'] as const) }, args: [each, recent(inFlow).ref] };
            before.push({ node: step });
            each = out(step.id);
          }
          const list: Node = { id: `${id}${letter()}`, kind: 'collect', how: 'list', flow: out(stop.id, 'flow'), value: each, steps: pick(['before', 'before', 'through'] as const) };
          before.push({ node: list, made: { ref: out(list.id), depth: 1 } });
          gathered = out(list.id);
          if (rand() < 0.5) {
            const total: Node = { id: `${id}${letter()}`, kind: 'op', op: { kind: 'sum' }, args: [gathered] };
            before.push({ node: total, made: { ref: out(total.id), depth: 0 } });
            gathered = out(total.id);
          } else gathered = undefined;
        }
        const outer = numbers.filter((v) => isPrefix(a.stack(v.ref), stack.slice(0, -1)));
        const otherwise = gathered && rand() < 0.5 ? gathered : outer.length ? recent(outer).ref : out('k');
        let found: Ref = out(stop.id, 'hit.0');
        if (rand() < 0.4) {
          const step: Node = { id: `${id}${letter()}`, kind: 'op', op: { kind: 'binary', operator: pick(['+', '-', '*'] as const) }, args: [found, outer.length ? recent(outer).ref : out('k')] };
          before.push({ node: step });
          found = out(step.id);
        }
        node = { id, kind: 'merge', arms: [{ case: out(stop.id, 'hit.case'), value: found }, { case: out(stop.id, 'done.case'), value: otherwise }] };
        made = { ref: out(id), depth: 0 };
        loose = true;
        break;
      }
      case 'beside': {
        // a collect of the flow a stop handed on: before the stop, through it, or (an ordinary one) only where nothing stopped it
        if (!shortened.length) continue;
        const f = recent(shortened), stack = a.flowWire(f).stack;
        const steps = pick(['before', 'before', 'through', undefined] as const);
        const inside = values.filter((v) => (isPrefix(a.stack(v.ref), stack) || (steps !== 'through' && isPrefix(stack, a.stack(v.ref)))) && (!v.maybe || (v.depth === 0 && !v.record)));
        if (!inside.length) continue;
        const deepest = inside.filter((v) => a.stack(v.ref).length >= stack.length);
        const value = deepest.length && rand() < 0.8 ? recent(deepest) : recent(inside);
        node = { id, kind: 'collect', how: 'list', flow: f, value: value.ref, ...(steps ? { steps } : {}) };
        made = { ref: out(id), depth: value.depth + 1, record: value.record };
        loose = true;
        break;
      }
      case 'op': {
        const left = recent(numbers);
        const right = recent(numbers.filter((v) => related(a.stack(v.ref), a.stack(left.ref))));
        node = { id, kind: 'op', op: { kind: 'binary', operator: pick(['+', '-', '*'] as const) }, args: rand() < 0.5 ? [left.ref, right.ref] : [right.ref, left.ref] };
        made = { ref: out(id), depth: 0 };
        break;
      }
      case 'uncollect': {
        const source = recent(lists);
        const within = around(source.ref);
        node = { id, kind: 'uncollect', from: 'list', source: source.ref, ...(within.length && rand() < 0.4 ? { within: recent(within) } : {}) };
        made = { ref: out(id, 'el'), depth: source.depth - 1, record: source.record };
        flow = out(id, 'flow');
        break;
      }
      case 'option': {
        // mostly something that may be missing; sometimes a plain number, which is simply always there
        const missing = values.filter((v) => v.maybe);
        const source = missing.length && rand() < 0.8 ? recent(missing) : recent(numbers);
        const within = around(source.ref);
        node = { id, kind: 'uncollect', from: 'nullable', source: source.ref, ...(within.length && rand() < 0.3 ? { within: recent(within) } : {}) };
        made = { ref: out(id, 'el'), depth: source.depth, record: source.record };
        flow = out(id, 'flow');
        break;
      }
      case 'collect': {
        if (!flows.length) continue;
        const f = recent(flows), stack = a.flowWire(f).stack;
        // (a list of lists or records that may be missing would have entries nothing here knows to be careful with)
        const inside = values.filter((v) => isPrefix(a.stack(v.ref), stack) && (kindOf(f) === 'option' || !v.maybe || (v.depth === 0 && !v.record)));
        if (!inside.length) continue;
        const deepest = inside.filter((v) => a.stack(v.ref).length === stack.length);
        const value = deepest.length && rand() < 0.8 ? recent(deepest) : recent(inside);
        node = { id, kind: 'collect', how: closerOf(f), flow: f, value: value.ref };
        made = kindOf(f) === 'option' ? { ref: out(id), depth: value.depth, record: value.record, maybe: true } : { ref: out(id), depth: value.depth + 1, record: value.record };
        break;
      }
      case 'commute': {
        // an option flow, out of the iter flow it was opened directly inside
        const covers = (f: Ref) => a.flowWire(f).stack.length - a.flowWire(f).outside;
        const inner = flows.filter((f) => kindOf(f) === 'option' && covers(f) === 1 && a.flowWire(f).outside > 0);
        if (!inner.length) continue;
        const f = recent(inner), wire = a.flowWire(f);
        const outer = flows.filter((g) => kindOf(g) === 'iter' && covers(g) === 1 && a.flowWire(g).stack.length === wire.outside && isPrefix(a.flowWire(g).stack, wire.stack));
        if (!outer.length) continue;
        node = { id, kind: 'commute', outer: pick(outer), inner: f };
        flow = out(id, 'outside');
        inside = out(id, 'inside');
        break;
      }
      case 'allThere': {
        // The whole shape at once: inside an iter flow, a value that may be missing is opened; the
        // option flow is taken out; something per step is collected through the iter flow inside;
        // and that list (or something made of it) comes out of the option flow, or nothing does.
        const iters = flows.filter((g) => kindOf(g) === 'iter' && a.flowWire(g).stack.length - a.flowWire(g).outside === 1);
        if (!iters.length) continue;
        const g = recent(iters), stack = a.flowWire(g).stack;
        const inFlow = values.filter((v) => isPrefix(a.stack(v.ref), stack));
        const here = inFlow.filter((v) => a.stack(v.ref).length === stack.length);
        const missing = (here.length && rand() < 0.8 ? here : inFlow).filter((v) => v.maybe || (v.depth === 0 && !v.record));
        if (!missing.length) continue;
        const source = recent(missing.some((v) => v.maybe) && rand() < 0.85 ? missing.filter((v) => v.maybe) : missing);
        const opened: Node = { id: `${id}a`, kind: 'uncollect', from: 'nullable', source: source.ref, within: g };
        const el: Typed = { ref: out(opened.id, 'el'), depth: source.depth, record: source.record };
        const taken: Node = { id: `${id}b`, kind: 'commute', outer: g, inner: out(opened.id, 'flow') };
        // what is gathered: the value that was there, or a number worked out on the step
        const numbers = [...inFlow, el].filter((v) => v.depth === 0 && !v.record);
        let each = el.depth === 0 && !el.record && rand() < 0.5 ? el : numbers.length ? recent(numbers) : el;
        if (each.depth === 0 && !each.record && rand() < 0.6) {
          const step: Node = { id: `${id}c`, kind: 'op', op: { kind: 'binary', operator: pick(['+', '-', '*'] as const) }, args: [each.ref, recent(numbers).ref] };
          before.push({ node: opened, made: el }, { node: taken }, { node: step, made: { ref: out(step.id), depth: 0 } });
          each = { ref: out(step.id), depth: 0 };
        } else before.push({ node: opened, made: el }, { node: taken });
        const list: Node = { id: `${id}d`, kind: 'collect', how: 'list', flow: out(taken.id, 'inside'), value: each.ref };
        before.push({ node: list, made: { ref: out(list.id), depth: each.depth + 1, record: each.record } });
        let result: Ref = out(list.id), depth = each.depth + 1;
        if (depth === 1 && !each.record && rand() < 0.4) {
          const total: Node = { id: `${id}e`, kind: 'op', op: { kind: 'sum' }, args: [out(list.id)] };
          before.push({ node: total, made: { ref: out(total.id), depth: 0 } });
          [result, depth] = [out(total.id), 0];
        }
        flow = out(taken.id, 'outside');
        inside = out(taken.id, 'inside');
        node = { id, kind: 'collect', how: 'nullable', flow: out(taken.id, 'outside'), value: result };
        made = { ref: out(id), depth, record: each.record && depth > 0, maybe: true };
        loose = true;
        break;
      }
      case 'gather': {
        // a collect through the iter flow a commute handed back: only good inside the option flow taken out
        if (!insides.length) continue;
        const f = recent(insides), stack = a.flowWire(f).stack;
        const within = values.filter((v) => isPrefix(a.stack(v.ref), stack) && (!v.maybe || (v.depth === 0 && !v.record)));
        if (!within.length) continue;
        const deepest = within.filter((v) => a.stack(v.ref).length === stack.length);
        const value = deepest.length && rand() < 0.8 ? recent(deepest) : recent(within);
        node = { id, kind: 'collect', how: 'list', flow: f, value: value.ref };
        made = { ref: out(id), depth: value.depth + 1, record: value.record };
        break;
      }
      case 'join': {
        const inner = flows.filter((f) => a.flowWire(f).outside > 0);
        if (!inner.length) continue;
        const f = recent(inner), wire = a.flowWire(f);
        const outer = flows.filter((g) => a.flowWire(g).stack.length === wire.outside && isPrefix(a.flowWire(g).stack, wire.stack));
        if (!outer.length) continue;
        node = { id, kind: 'join', outer: pick(outer), inner: f };
        flow = out(id);
        break;
      }
      case 'sum': {
        node = { id, kind: 'op', op: { kind: 'sum' }, args: [recent(of((d) => d === 1).filter((v) => !v.record && !v.maybe)).ref] };
        made = { ref: out(id), depth: 0 };
        break;
      }
      case 'feedback': {
        // A value of the flow that needs the whole flow first: something made per step is
        // collected and summed, and the sum is combined with a per-step value again. This is
        // the shape where a second pass wants values the first pass worked out.
        if (!flows.length) continue;
        const f = recent(flows), stack = a.flowWire(f).stack;
        const here = numbers.filter((v) => a.stack(v.ref).length === stack.length && isPrefix(a.stack(v.ref), stack));
        if (!here.length) continue;
        const operator = () => pick(['+', '-', '*'] as const);
        const step: Node = { id: `${id}a`, kind: 'op', op: { kind: 'binary', operator: operator() }, args: [recent(here).ref, recent(here).ref] };
        const list: Node = { id: `${id}b`, kind: 'collect', how: closerOf(f), flow: f, value: out(step.id) };
        // (the same shape over an option flow: what is collected is one number or nothing, and there is nothing to sum)
        const total: Node = kindOf(f) === 'option' ? { id: `${id}c`, kind: 'op', op: { kind: 'binary', operator: '+' }, args: [out(list.id), out('k')] } : { id: `${id}c`, kind: 'op', op: { kind: 'sum' }, args: [out(list.id)] };
        before.push({ node: step, made: { ref: out(step.id), depth: 0 } }, { node: list, made: { ref: out(list.id), depth: kindOf(f) === 'option' ? 0 : 1, maybe: kindOf(f) === 'option' } }, { node: total, made: { ref: out(total.id), depth: 0 } });
        node = { id, kind: 'op', op: { kind: 'binary', operator: operator() }, args: [rand() < 0.5 ? out(step.id) : recent(here).ref, out(total.id)] };
        made = { ref: out(id), depth: 0 };
        break;
      }
      case 'caseFeedback': {
        // The feedback shape with a split in it. A split inside a flow; a value for each case, most
        // of them worked out in that case only; the merged values collected and summed; and the
        // total combined, case by case, with the same values again. This is the shape where a
        // second pass wants what the first pass worked out in one case.
        const within = (s: { cases: Ref[] }) => a.caseWire(s.cases[0]).slice(0, -1).join(' ');
        const inFlow = splits.filter((s) => flows.some((f) => a.flowWire(f).stack.join(' ') === within(s)));
        if (!inFlow.length) continue;
        const split = recent(inFlow);
        const f = recent(flows.filter((g) => a.flowWire(g).stack.join(' ') === within(split)));
        if (kindOf(f) === 'option') continue;
        const binary = (x: Ref, y: Ref): Node => ({ id: `${id}${'abcdefghijklmnopqrstuvwxyz'[before.length]}`, kind: 'op', op: { kind: 'binary', operator: pick(['+', '-', '*'] as const) }, args: rand() < 0.5 ? [x, y] : [y, x] });
        const reach = split.cases.map((c) => numbers.filter((v) => isPrefix(a.stack(v.ref), a.caseWire(c))));
        if (reach.some((vs) => !vs.length)) continue;
        const first = split.cases.map((c, n) => {
          const deep = reach[n].filter((v) => a.stack(v.ref).length === a.caseWire(c).length);
          const x = deep.length && rand() < 0.8 ? recent(deep) : recent(reach[n]);
          if (rand() > 0.75) return x.ref;
          const step = binary(x.ref, recent(reach[n].filter((v) => related(a.stack(v.ref), a.stack(x.ref)))).ref);
          before.push({ node: step, ...(rand() < 0.4 ? { made: { ref: out(step.id), depth: 0 } } : {}) });
          return out(step.id);
        });
        const merged: Node = { id: `${id}${'abcdefghijklmnopqrstuvwxyz'[before.length]}`, kind: 'merge', arms: split.cases.map((c, n) => ({ case: c, value: first[n] })) };
        before.push({ node: merged, made: { ref: out(merged.id), depth: 0 } });
        const list: Node = { id: `${id}${'abcdefghijklmnopqrstuvwxyz'[before.length]}`, kind: 'collect', how: 'list', flow: f, value: out(merged.id) };
        before.push({ node: list });
        const total: Node = { id: `${id}${'abcdefghijklmnopqrstuvwxyz'[before.length]}`, kind: 'op', op: { kind: 'sum' }, args: [out(list.id)] };
        before.push({ node: total, made: { ref: out(total.id), depth: 0 } });
        const second = split.cases.map((_, n) => {
          if (rand() > 0.8) return rand() < 0.5 ? first[n] : recent(reach[n]).ref;
          const late = binary(first[n], out(total.id));
          before.push({ node: late });
          return out(late.id);
        });
        const again: Node = { id: `${id}${'abcdefghijklmnopqrstuvwxyz'[before.length]}`, kind: 'merge', arms: split.cases.map((c, n) => ({ case: c, value: second[n] })) };
        before.push({ node: again, made: { ref: out(again.id), depth: 0 } });
        node = { id, kind: 'collect', how: 'list', flow: f, value: out(again.id) };
        made = { ref: out(id), depth: 1 };
        loose = true;
        break;
      }
      case 'length':
        node = { id, kind: 'op', op: { kind: 'field', name: 'length' }, args: [recent(lists).ref] };
        made = { ref: out(id), depth: 0 };
        break;
      case 'yesNo': {
        const source = recent(numbers);
        const within = around(source.ref);
        node = { id, kind: 'split', how: { kind: 'yesNo' }, source: source.ref, ...(within.length && rand() < 0.4 ? { within: recent(within) } : {}) };
        accepted.push(() => splits.push({ id, cases: [out(id, 'yes.case'), out(id, 'no.case')] }));
        break;
      }
      case 'tagged': {
        const source = recent(records);
        const within = around(source.ref);
        const field = pick(['kind', 'side'] as const);
        node = { id, kind: 'split', how: { kind: 'tagged', field, cases: TAGS[field] }, source: source.ref, ...(within.length && rand() < 0.3 ? { within: recent(within) } : {}) };
        accepted.push(() => splits.push({ id, cases: TAGS[field].map((name) => out(id, `${name}.case`)) }));
        for (const name of TAGS[field]) also.push({ ref: out(id, name), depth: 0, record: true, tag: name });
        break;
      }
      case 'field': {
        // a number or a list read out of a record: most useful on a record that is in a case
        const source = recent(records);
        const name = pick(['n', 'n', 'items']);
        let from = source.ref;
        if (source.tag && rand() < 0.7) {
          // through the field only this case has
          before.push({ node: { id: `${id}a`, kind: 'op', op: { kind: 'field', name: source.tag }, args: [source.ref] } });
          from = out(`${id}a`);
        }
        node = { id, kind: 'op', op: { kind: 'field', name }, args: [from] };
        made = { ref: out(id), depth: name === 'n' ? 0 : 1 };
        break;
      }
      case 'merge': {
        // one value per case, all of one type, each in its case or outside it
        if (!splits.length) continue;
        const split = recent(splits);
        const fits = split.cases.map((c) => values.filter((v) => isPrefix(a.stack(v.ref), a.caseWire(c))));
        const type = (v: Typed) => `${v.depth}${v.record ? 'r' : ''}${v.maybe && (v.record || v.depth > 0) ? '?' : ''}`;
        const types = [...new Set(fits[0].map(type))].filter((ty) => fits.every((vs) => vs.some((v) => type(v) === ty)));
        if (!types.length) continue;
        const ty = rand() < 0.7 && types.includes('0') ? '0' : pick(types);
        const arms = split.cases.map((c, n) => {
          const all = fits[n].filter((v) => type(v) === ty);
          const inCase = all.filter((v) => a.stack(v.ref).length === a.caseWire(c).length);
          return { case: c, value: (inCase.length && rand() < 0.8 ? recent(inCase) : recent(all)).ref };
        });
        node = { id, kind: 'merge', arms };
        made = { ref: out(id), depth: Number(ty[0]), record: ty.includes('r'), maybe: ty.endsWith('?') };
        break;
      }
    }
    const problems = check({ name: 'p', nodes: [...nodes, ...before.map((x) => x.node), node], outputs: [] });
    // (nor is what the compiler says it has not built yet a mistake of the generator's)
    if (problems.length && (loose || (stops && problems.every((p) => p.message.includes('not built yet'))))) continue;
    assert.deepEqual(problems, [], `seed ${seed}: the generator made an ill-formed program`);
    nodes.push(...before.map((x) => x.node), node);
    values.push(...before.flatMap((x) => x.made ?? []));
    if (made) values.push(made);
    values.push(...also);
    if (flow) flows.push(flow);
    if (inside) insides.push(inside);
    for (const note of accepted) note();
  }

  // Outputs: the values outside every flow that have the most behind them.
  const a = analyze({ name: 'p', nodes, outputs: [] });
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const behind = (r: Ref, seen = new Set<string>()): Set<string> => {
    if (seen.has(r.node)) return seen;
    seen.add(r.node);
    for (const i of inputRefs(byId.get(r.node)!)) behind(i.ref, seen);
    return seen;
  };
  const outside = values
    .filter((v) => a.stack(v.ref).length === 0)
    .map((v) => ({ v, weight: behind(v.ref).size }))
    .sort((x, y) => y.weight - x.weight);
  const count = 1 + Math.floor(rand() * 3);
  return { name: 'p', nodes, outputs: outside.slice(0, count).map(({ v }, i) => ({ name: `out${i + 1}`, value: v.ref })) };
}

/** The same program with each arithmetic node turned into a call `tick.<id>(a, b)`, so runs can be counted. */
function counting(program: Program): Program {
  return { ...program, nodes: program.nodes.map((n) => (n.kind === 'op' && n.op.kind === 'binary' ? { ...n, op: { kind: 'call', fn: `tick.${n.id}` } } : n)) };
}

/** Functions for `counting`, and the tally they keep. */
function ticker(program: Program) {
  const count = new Map<string, number>();
  const tick: Record<string, (a: number, b: number) => number> = {};
  for (const n of program.nodes) {
    if (n.kind !== 'op' || n.op.kind !== 'binary') continue;
    const operator = n.op.operator;
    tick[n.id] = (a, b) => {
      count.set(n.id, (count.get(n.id) ?? 0) + 1);
      return operator === '+' ? a + b : operator === '-' ? a - b : a * b;
    };
  }
  return { tick, count };
}

/**
 * How many steps each arithmetic node's flows take together: found by
 * asking the interpreter for a list with one entry per step.
 */
function steps(program: Program): Map<string, number> {
  const a = analyze(program);
  const nodes: Node[] = [...program.nodes, { id: 'one', kind: 'const', value: 1 }];
  const outputs: Program['outputs'] = [];
  const result = new Map<string, number>();
  const outputOf = new Map<string, string>();
  for (const n of program.nodes) {
    if (n.kind !== 'op' || n.op.kind !== 'binary') continue;
    const stack = a.stack({ node: n.id, port: 'out' });
    if (stack.some((entry) => a.isCase(entry))) continue; // inside a case: no simple count of steps to hold it to
    if (!stack.length) {
      result.set(n.id, 1);
      continue;
    }
    const key = stack.join(' ');
    if (!outputOf.has(key)) {
      /** The flow wire of one entry of a stack: an uncollect's flow, or the flow a commute took out. */
      const wireOf = (entry: string): Ref => ({ node: entry, port: a.commute(entry) ? 'outside' : 'flow' });
      let flow: Ref = wireOf(stack[0]);
      for (const inner of stack.slice(1)) {
        const id = `steps${nodes.length}`;
        nodes.push({ id, kind: 'join', outer: flow, inner: wireOf(inner) });
        flow = { node: id, port: 'out' };
      }
      const id = `steps${nodes.length}`;
      nodes.push({ id, kind: 'collect', how: flowKind(flow, (node) => nodes.find((n) => n.id === node)) === 'option' ? 'nullable' : 'list', flow, value: { node: 'one', port: 'out' } });
      outputs.push({ name: id, value: { node: id, port: 'out' } });
      outputOf.set(key, id);
    }
    outputOf.set(n.id, outputOf.get(key)!);
  }
  const lists = interpret({ name: 'p', nodes, outputs }, inputs, externs);
  // (option flows alone give the one entry or nothing, not a list)
  const count = (gathered: unknown) => (Array.isArray(gathered) ? gathered.length : gathered === null ? 0 : 1);
  for (const n of program.nodes) if (outputOf.has(n.id)) result.set(n.id, count(lists[outputOf.get(n.id)!]));
  return result;
}

/** Compiles and checks `count` random programs, with or without case splits, and counts what they exercised. */
function sweep(count: number, cases: boolean | 'feedback', options = false, commutes = false, stops = false) {
  let loops = 0, passes = 0, nested = 0, saved = 0, guards = 0, cells = 0, exact = 0, eager = 0, cautious = 0, twice = 0, choices = 0, branches = 0, merged = 0, records = 0, recordsExact = 0, rejoined = 0, tests = 0, filters = 0, commuted = 0, breaks = 0, plain = 0, stopped = 0;
  for (let seed = Number(process.env.FROM ?? 1); seed <= count; seed++) {
    const program = randomProgram(seed, 6 + (seed % 20) + (seed > 1000 ? seed % 37 : 0), cases, options, commutes, stops);
    const asked = new Set<string>(), askedIL = new Set<string>();
    const meaning = interpret(program, inputs, externs, (node, step) => asked.add(`${node}@${step}`));
    const expected = program.outputs.length === 1 ? meaning[program.outputs[0].name] : meaning;
    let source = '';
    try {
      // the intermediate language says the same thing the diagram does, and asks for the same steps of the same nodes
      // (not counting what the front end wrote for itself, such as the record a stop leaves: those ids hold a colon)
      assert.deepEqual(interpretIL(toIL(program), inputs, externs, (id, step) => void (id.includes(':') || askedIL.add(`${id}@${step}`))), meaning, 'the intermediate language means something else');
      assert.deepEqual([...askedIL].sort(), [...asked].sort(), 'the intermediate language asks for different steps');
      source = compile(program);
      assert.deepEqual(run(program, inputs, externs), expected);
      // the program as rewritten for its second passes still means the same
      const lowered = lower(program);
      assert.deepEqual(interpretIL(lowered.fn, inputs, externs), meaning, 'the rewritten program means something else');
      if (lowered.rewrites) passes++;
      if (lowered.saved) saved++;
      if (lowered.rejoined) rejoined++;
      if (process.env.LIST === 'rejoined' && lowered.rejoined) console.log('LIST', seed, lowered.rejoined);

      // Now with every arithmetic node a call that counts. The interpreter works a node out only
      // when something asks for its value, so the steps it visits are the steps the node is needed in.
      const counted = counting(program);
      const needed = new Map<string, Set<string>>();
      interpret(counted, inputs, { ...externs, tick: ticker(program).tick }, (node, step) => needed.set(node, (needed.get(node) ?? new Set()).add(step)));
      const details = compileDetails(counted);
      source = details.source;
      const ran = ticker(program);
      assert.deepEqual(run(counted, inputs, { ...externs, tick: ran.tick }), expected);
      const limits = steps(program);
      const counted_ = program.nodes.flatMap((n) => (n.kind === 'op' && n.op.kind === 'binary' ? [n.id] : []));
      const sure = !details.eager.length && !details.twice.length;
      for (const id of counted_) {
        const times = ran.count.get(id) ?? 0;
        // never more than once per step of its flows: nothing is worked out twice (unless the compiler says it could not manage that here)
        if (limits.has(id) && !details.twice.length) assert.ok(times <= limits.get(id)!, `${id} ran ${times} times, and its flows take ${limits.get(id)} steps`);
        // and, unless the compiler says it could not manage it here, exactly once per step that needs it
        if (sure) assert.equal(times, needed.get(id)?.size ?? 0, `${id} ran ${times} times, and is needed ${needed.get(id)?.size ?? 0} times`);
      }
      if (details.twice.length) twice++;
      if (process.env.LIST === 'eager' && details.eager.length) console.log('LIST', seed, program.nodes.length, details.eager.join(','), counted_.every((id) => (ran.count.get(id) ?? 0) === (needed.get(id)?.size ?? 0)) ? 'cautious' : 'REAL');
      if (process.env.LIST === 'twice' && details.twice.length) console.log('LIST', seed, program.nodes.length, details.twice.join(','));
      if (!sure) eager++;
      else exact++;
      // reported as possibly running something for nothing, but on these inputs nothing did
      if (!sure && counted_.every((id) => (ran.count.get(id) ?? 0) === (needed.get(id)?.size ?? 0))) cautious++;
      if (/^\s*if \(.*length > 0\) \{$/m.test(source)) guards++;
      if (source.includes('once(() =>')) cells++;
      source = compile(program);
      if (source.includes(' ? ')) choices++;
      if (source.includes(' != null')) tests++;
      // a commute the outputs depend on; a `for` that leaves early; a test that could not leave (written without the `break`)
      if (program.outputs.some((o) => reaches(program, o.value, 'commute'))) commuted++;
      if (program.outputs.some((o) => reaches(program, o.value, 'stop'))) stopped++;
      if (/^\s*break;$/m.test(source)) breaks++;
      if (/ = false;\n\s*\}/.test(source)) plain++;
      if (program.nodes.some((n) => n.kind === 'collect' && n.how === 'list' && reachesOption(program, n.flow)) && source.includes(' != null')) filters++;
      if (source.includes('} else ')) branches++;
      if (JSON.stringify(lower(program).fn).includes('"closed":true')) records++;
      if (sure && JSON.stringify(lower(counted).fn).includes('"closed":true')) recordsExact++;
      if (program.nodes.some((n) => n.kind === 'merge') && program.outputs.some((o) => reaches(program, o.value, 'merge'))) merged++;
    } catch (e) {
      throw new Error(`seed ${seed}: ${(e as Error).message}\n${source}\n${JSON.stringify(program)}`);
    }
    if (process.env.SHOW?.split(',').includes(String(seed))) console.log(`${seed}\n${source}`);
    if (process.env.DUMP === String(seed)) console.log(`DUMP ${JSON.stringify(process.env.PLAIN ? program : counting(program))}`);
    loops += source.split('for (').length - 1;
    const headers = source.split('\n').filter((l) => l.trim().startsWith('for ('));
    if (headers.some((l) => l.startsWith('    '))) nested++;
  }
  if (process.env.STATS) console.log({ cases, options, commutes, loops, passes, nested, saved, guards, cells, exact, eager, cautious, twice, choices, branches, merged, records, recordsExact, rejoined, tests, filters, commuted, breaks, plain, stopped });
  return { loops, passes, nested, saved, guards, cells, exact, eager, cautious, twice, choices, branches, merged, records, recordsExact, rejoined, tests, filters, commuted, breaks, plain, stopped };
}

/** Whether a flow wire covers an option flow: collected into a list, that is a filter. */
function reachesOption(program: Program, flow: Ref): boolean {
  const n = program.nodes.find((x) => x.id === flow.node)!;
  if (n.kind === 'uncollect') return n.from === 'nullable';
  return n.kind === 'join' && (reachesOption(program, n.outer) || reachesOption(program, n.inner));
}

/** Whether a value depends on a node of some kind. */
function reaches(program: Program, from: Ref, kind: Node['kind']): boolean {
  const byId = new Map(program.nodes.map((n) => [n.id, n]));
  const seen = new Set<string>();
  const visit = (r: Ref): boolean => {
    if (seen.has(r.node)) return false;
    seen.add(r.node);
    const n = byId.get(r.node)!;
    return n.kind === kind || inputRefs(n).some((i) => visit(i.ref));
  };
  return visit(from);
}

test('1000 random programs: compiled code agrees with the interpreter, and each node runs exactly when it is needed', () => {
  const count = Number(process.env.COUNT ?? 1000);
  const { loops, passes, nested, saved, guards, cells, exact } = sweep(count, false);
  // The sample has to exercise what it claims to: plenty of loops, nested loops, flows with a second pass, saved lists,
  // values that wait in an `if` block, and values that wait in a `once` cell.
  assert.ok(loops > 600, `only ${loops} loops`);
  assert.ok(nested > 80, `only ${nested} programs with a loop inside a loop`);
  assert.ok(passes > 40, `only ${passes} programs with a flow walked in more than one pass`);
  assert.ok(saved > 15, `only ${saved} programs where a second pass reads a list the compiler introduced`);
  assert.ok(guards > 100, `only ${guards} programs with an \`if\` block`);
  assert.ok(cells > 3, `only ${cells} programs with a \`once\` cell`);
  assert.ok(exact > count * 0.6, `only ${exact} programs where every node runs exactly when needed`);
});

test('1000 random programs with case splits: the same, and no value is worked out outside its case', () => {
  const count = Number(process.env.COUNT ?? 1000);
  const { loops, merged, exact } = sweep(count, true);
  assert.ok(loops > 400, `only ${loops} loops`);
  assert.ok(merged > count * 0.4, `only ${merged} programs whose result depends on a merge`);
  assert.ok(exact > count * 0.6, `only ${exact} programs where every node runs exactly when needed`);
});

test('1000 random programs with a split inside a flow that needs its own result: what a case worked out is saved for the second loop', () => {
  const count = Number(process.env.COUNT ?? 1000);
  const { passes, records, recordsExact, twice } = sweep(count, 'feedback');
  assert.ok(passes > count * 0.2, `only ${passes} programs with a flow walked in more than one pass`);
  assert.ok(records > count * 0.1, `only ${records} programs where a second loop reads a record saved for a case`);
  assert.ok(recordsExact > count * 0.1, `only ${recordsExact} such programs where every node is also checked to run exactly when needed`);
  assert.ok(twice < count * 0.15, `${twice} programs where a value is worked out a second time`);
});

test('1000 random programs with option flows: values that may be missing, filters, and options inside options', () => {
  const count = Number(process.env.COUNT ?? 1000);
  const { tests, filters, exact } = sweep(count, false, true);
  assert.ok(tests > count * 0.5, `only ${tests} programs that ask whether a value is there`);
  assert.ok(filters > count * 0.1, `only ${filters} programs with a filter: an option flow inside an iter flow, joined`);
  assert.ok(exact > count * 0.6, `only ${exact} programs where every node runs exactly when needed`);
});

test('1000 random programs with option flows and case splits', () => {
  const count = Number(process.env.COUNT ?? 1000);
  const { tests, merged, exact } = sweep(count, true, true);
  assert.ok(tests > count * 0.3, `only ${tests} programs that ask whether a value is there`);
  assert.ok(merged > count * 0.12, `only ${merged} programs whose result depends on a merge`);
  assert.ok(exact > count * 0.6, `only ${exact} programs where every node runs exactly when needed`);
});

test('1000 random programs with option flows, and a split inside a flow that needs its own result', () => {
  const count = Number(process.env.COUNT ?? 1000);
  const { tests, passes } = sweep(count, 'feedback', true);
  assert.ok(tests > count * 0.12, `only ${tests} programs that ask whether a value is there`);
  assert.ok(passes > count * 0.2, `only ${passes} programs with a flow walked in more than one pass`);
});

test('1000 random programs with commutes: an option flow taken out of an iter flow is a loop that leaves early', () => {
  const count = Number(process.env.COUNT ?? 1000);
  const { commuted, breaks, exact } = sweep(count, false, true, true);
  assert.ok(commuted > count * 0.2, `only ${commuted} programs whose result depends on a commute`);
  assert.ok(breaks > count * 0.15, `only ${breaks} programs with a \`for\` that leaves early`);
  assert.ok(exact > count * 0.6, `only ${exact} programs where every node runs exactly when needed`);
});

test('1000 random programs with commutes and case splits', () => {
  const count = Number(process.env.COUNT ?? 1000);
  const { commuted, breaks, exact } = sweep(count, true, true, true);
  assert.ok(commuted > count * 0.08, `only ${commuted} programs whose result depends on a commute`);
  assert.ok(breaks > count * 0.05, `only ${breaks} programs with a \`for\` that leaves early`);
  assert.ok(exact > count * 0.6, `only ${exact} programs where every node runs exactly when needed`);
});

test('1000 random programs with commutes, and a split inside a flow that needs its own result', () => {
  const count = Number(process.env.COUNT ?? 1000);
  const { commuted, passes } = sweep(count, 'feedback', true, true);
  assert.ok(commuted > count * 0.05, `only ${commuted} programs whose result depends on a commute`);
  assert.ok(passes > count * 0.2, `only ${passes} programs with a flow walked in more than one pass`);
});

test('1000 random programs with stops: a flow ended early on a case, and the lists gathered beside the stop', () => {
  const count = Number(process.env.COUNT ?? 1000);
  const { stopped, breaks, exact } = sweep(count, true, false, false, true);
  assert.ok(stopped > count * 0.2, `only ${stopped} programs whose result depends on a stop`);
  assert.ok(breaks > count * 0.15, `only ${breaks} programs with a \`for\` that leaves early`);
  assert.ok(exact > count * 0.6, `only ${exact} programs where every node runs exactly when needed`);
});

test('1000 random programs with stops, option flows and commutes', () => {
  const count = Number(process.env.COUNT ?? 1000);
  const { stopped, exact } = sweep(count, true, true, true, true);
  assert.ok(stopped > count * 0.1, `only ${stopped} programs whose result depends on a stop`);
  assert.ok(exact > count * 0.6, `only ${exact} programs where every node runs exactly when needed`);
});

test('1000 random programs with stops, and a split inside a flow that needs its own result', () => {
  const count = Number(process.env.COUNT ?? 1000);
  const { stopped, passes } = sweep(count, 'feedback', false, false, true);
  assert.ok(stopped > count * 0.2, `only ${stopped} programs whose result depends on a stop`);
  assert.ok(passes > count * 0.2, `only ${passes} programs with a flow walked in more than one pass`);
});
