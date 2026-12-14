// Test diagrams. Built from generic text nodes and barriers; the node
// names echo the design docs, but the layout knows nothing about them.

import type { Edge, Graph, OrderConstraint, PortRef, Thread } from '../model.js';
import { barrier, textNode } from '../svg/index.js';
import type { LayoutOptions } from '../layout/index.js';
import { randomGraph } from './random.js';

export interface Example {
  name: string;
  title: string;
  description: string;
  graph: Graph<string>;
  /** Layout options for this example (e.g. to turn automatic cuts off). */
  options?: Partial<LayoutOptions>;
}

const ref = (s: string): PortRef => {
  const i = s.lastIndexOf('.');
  return { node: s.slice(0, i), port: s.slice(i + 1) };
};
const E = (from: string, to: string, extra: Partial<Edge> = {}): Edge => ({ from: ref(from), to: ref(to), ...extra });
const src = (id: string, label: string, outs: string[] = ['out']) => textNode(id, label, { outputs: outs, className: 'source' });
const sink = (id: string, label: string, ins: string[] = ['in']) => textNode(id, label, { inputs: ins, className: 'sink' });
const op = (id: string, label: string, ins: string[], outs: string[], className?: string) =>
  textNode(id, label, { inputs: ins, outputs: outs, className });

export const examples: Example[] = [
  {
    name: 'map',
    title: 'Uncollect / collect',
    description: 'Doubling a list: the flow wire runs down the left, the element wire on the right.',
    graph: {
      nodes: [
        src('list', 'list'),
        op('unc', 'uncollect', ['l'], ['f:flow', 'e'], 'flowop'),
        op('dbl', '× 2', ['a'], ['r']),
        op('col', 'collect', ['f:flow', 'v'], ['l'], 'flowop'),
        sink('out', 'doubled'),
      ],
      edges: [E('list.out', 'unc.l'), E('unc.e', 'dbl.a'), E('unc.f', 'col.f'), E('dbl.r', 'col.v'), E('col.l', 'out.in')],
    },
  },
  {
    name: 'multi-collect',
    title: 'Multi-collect',
    description: 'One uncollect, two collects: the flow wire is one wire, split as late as possible.',
    graph: {
      nodes: [
        src('list', 'list'),
        op('unc', 'uncollect', ['l'], ['f:flow', 'e'], 'flowop'),
        op('dbl', '× 2', ['a'], ['r']),
        op('tpl', '× 3', ['a'], ['r']),
        op('c1', 'collect', ['f:flow', 'v'], ['l'], 'flowop'),
        op('c2', 'collect', ['f:flow', 'v'], ['l'], 'flowop'),
        sink('o1', 'doubled'),
        sink('o2', 'tripled'),
      ],
      edges: [
        E('list.out', 'unc.l'),
        E('unc.e', 'dbl.a'),
        E('unc.e', 'tpl.a'),
        E('unc.f', 'c1.f'),
        E('unc.f', 'c2.f'),
        E('dbl.r', 'c1.v'),
        E('tpl.r', 'c2.v'),
        E('c1.l', 'o1.in'),
        E('c2.l', 'o2.in'),
      ],
    },
  },
  {
    name: 'fan-out',
    title: 'One wire, many levels',
    description: 'x is used on three different levels: one trunk with branches, not three wires.',
    graph: {
      nodes: [
        src('x', 'x'),
        src('a0', 'a'),
        op('f', 'f', ['a', 'b'], ['r']),
        op('g', 'g', ['a'], ['r']),
        op('h', 'h', ['a', 'b'], ['r']),
        op('k', 'k', ['a'], ['r']),
        op('m', 'm', ['a', 'b'], ['r']),
        sink('out', 'result'),
      ],
      edges: [
        E('a0.out', 'f.a'),
        E('x.out', 'f.b'),
        E('f.r', 'g.a'),
        E('g.r', 'h.a'),
        E('x.out', 'h.b'),
        E('h.r', 'k.a'),
        E('k.r', 'm.a'),
        E('x.out', 'm.b'),
        E('m.r', 'out.in'),
      ],
    },
  },
  {
    name: 'product-barrier',
    title: 'Product barrier (all)',
    description: 'Three async results meet at a barrier: the flows merge, each value passes straight through in its own column.',
    graph: {
      nodes: [
        op('fa', 'fetch a', [], ['f:flow', 'v']),
        op('fb', 'fetch b', [], ['f:flow', 'v']),
        op('fc', 'fetch c', [], ['f:flow', 'v']),
        barrier('all', {
          label: 'all',
          inputs: ['f1:flow@F', 'v1@A', 'f2:flow', 'v2@B', 'f3:flow', 'v3@C'],
          outputs: ['f:flow@F', 'v1@A', 'v2@B', 'v3@C'],
        }),
        op('comb', 'combine', ['a', 'b', 'c'], ['r']),
        op('aw', 'collect', ['f:flow', 'v'], ['r'], 'flowop'),
        sink('out', 'result'),
      ],
      edges: [
        E('fa.f', 'all.f1'),
        E('fa.v', 'all.v1'),
        E('fb.f', 'all.f2'),
        E('fb.v', 'all.v2'),
        E('fc.f', 'all.f3'),
        E('fc.v', 'all.v3'),
        E('all.v1', 'comb.a'),
        E('all.v2', 'comb.b'),
        E('all.v3', 'comb.c'),
        E('all.f', 'aw.f'),
        E('comb.r', 'aw.v'),
        E('aw.r', 'out.in'),
      ],
    },
  },
  {
    name: 'alternative-barrier',
    title: 'Alternative barrier (race)',
    description: 'A race: one settled flow on the left; each value continues paired with its case wire on its right.',
    graph: {
      nodes: [
        op('ta', 'timer', [], ['f:flow', 'v']),
        op('tb', 'fetch', [], ['f:flow', 'v']),
        op('tc', 'click', [], ['f:flow', 'v']),
        barrier('race', {
          label: 'race',
          className: 'alternative',
          inputs: ['f1:flow@F', 'v1@A', 'f2:flow', 'v2@B', 'f3:flow', 'v3@C'],
          outputs: ['f:flow@F', 'v1@A', 'c1:case', 'v2@B', 'c2:case', 'v3@C', 'c3:case'],
        }),
        op('h1', 'timeout', ['v'], ['r']),
        op('h2', 'show', ['v'], ['r']),
        op('h3', 'cancel', ['v'], ['r']),
        op('m', 'case collect', ['f:flow', 'r1', 'c1:case', 'r2', 'c2:case', 'r3', 'c3:case'], ['r'], 'flowop'),
        sink('out', 'result'),
      ],
      edges: [
        E('ta.f', 'race.f1'),
        E('ta.v', 'race.v1'),
        E('tb.f', 'race.f2'),
        E('tb.v', 'race.v2'),
        E('tc.f', 'race.f3'),
        E('tc.v', 'race.v3'),
        E('race.v1', 'h1.v'),
        E('race.v2', 'h2.v'),
        E('race.v3', 'h3.v'),
        E('race.f', 'm.f'),
        E('h1.r', 'm.r1'),
        E('race.c1', 'm.c1'),
        E('h2.r', 'm.r2'),
        E('race.c2', 'm.c2'),
        E('h3.r', 'm.r3'),
        E('race.c3', 'm.c3'),
        E('m.r', 'out.in'),
      ],
    },
  },
  ...barrierOrderPair(),
  {
    name: 'join-commute',
    title: 'Join and commute',
    description: 'Flow-only operations: join flattens two nested flows; commute swaps them. Values pass by untouched on the right.',
    graph: {
      nodes: [
        src('rows', 'list of lists'),
        op('u1', 'uncollect', ['l'], ['f:flow', 'e']),
        op('u2', 'uncollect', ['l'], ['f:flow', 'e']),
        op('j', 'join', ['outer:flow', 'inner:flow'], ['f:flow'], 'flowop'),
        op('dbl', '× 2', ['a'], ['r']),
        op('c', 'collect', ['f:flow', 'v'], ['l'], 'flowop'),
        sink('o', 'flat doubled'),
        src('xs', 'strings'),
        op('u3', 'uncollect', ['l'], ['f:flow', 'e']),
        op('p', 'parse', ['s'], ['f:flow', 'n']),
        op('cm', 'commute', ['outer:flow', 'inner:flow'], ['outer:flow', 'inner:flow'], 'flowop'),
        op('cl', 'collect', ['f:flow', 'v'], ['l'], 'flowop'),
        op('co', 'collect', ['f:flow', 'v'], ['o'], 'flowop'),
        sink('o2', 'option of list'),
      ],
      edges: [
        E('rows.out', 'u1.l'),
        E('u1.e', 'u2.l'),
        E('u1.f', 'j.outer'),
        E('u2.f', 'j.inner'),
        E('u2.e', 'dbl.a'),
        E('j.f', 'c.f'),
        E('dbl.r', 'c.v'),
        E('c.l', 'o.in'),
        E('xs.out', 'u3.l'),
        E('u3.e', 'p.s'),
        E('u3.f', 'cm.outer'),
        E('p.f', 'cm.inner'),
        E('cm.inner', 'cl.f'),
        E('p.n', 'cl.v'),
        E('cm.outer', 'co.f'),
        E('cl.l', 'co.v'),
        E('co.o', 'o2.in'),
      ],
    },
  },
  {
    name: 'early-exit',
    title: 'Case on the right: early termination',
    description: 'Each element splits into cases A and B. Terminating on A catches the A value between the list flow (left) and the A case (right).',
    graph: {
      nodes: [
        src('list', 'list'),
        op('unc', 'uncollect', ['l'], ['f:flow', 'e']),
        op('cls', 'classify', ['e'], ['a', 'ca:case', 'b', 'cb:case']),
        op('stop', 'stop on A', ['f:flow', 'a', 'ca:case'], ['f:flow', 'found'], 'flowop'),
        op('fmt', 'format', ['b'], ['r']),
        op('col', 'collect', ['f:flow', 'v', 'cb:case'], ['l'], 'flowop'),
        sink('o1', 'found A'),
        sink('o2', 'formatted Bs'),
      ],
      edges: [
        E('list.out', 'unc.l'),
        E('unc.e', 'cls.e'),
        E('unc.f', 'stop.f'),
        E('cls.a', 'stop.a'),
        E('cls.ca', 'stop.ca'),
        E('cls.b', 'fmt.b'),
        E('stop.f', 'col.f'),
        E('fmt.r', 'col.v'),
        E('cls.cb', 'col.cb'),
        E('stop.found', 'o1.in'),
        E('col.l', 'o2.in'),
      ],
    },
  },
  {
    name: 'threads',
    title: 'Threads',
    description: 'A running sum: a thread says the add’s input is its own output from the previous iteration; a second thread gives the first-iteration value.',
    graph: {
      nodes: [
        src('list', 'list'),
        src('zero', '0'),
        op('unc', 'uncollect', ['l'], ['f:flow', 'e']),
        op('add', '+', ['prev', 'e'], ['s']),
        op('col', 'collect last', ['f:flow', 'v'], ['r'], 'flowop'),
        sink('out', 'total'),
      ],
      edges: [E('list.out', 'unc.l'), E('unc.e', 'add.e'), E('unc.f', 'col.f'), E('add.s', 'col.v'), E('col.r', 'out.in')],
      threads: [
        { id: 'prev', from: { wire: ref('add.s') }, to: { port: ref('add.prev') }, label: 'previous' },
        { id: 'init', from: { port: ref('zero.out') }, to: { port: ref('add.prev') }, label: 'first' },
      ] satisfies Thread[],
    },
  },
  {
    name: 'back-edge',
    title: 'Back edge',
    description: 'A marked back edge is left out of level assignment and routed up the side.',
    graph: {
      nodes: [
        src('init', 'init'),
        op('merge', 'merge', ['a', 'b'], ['r']),
        op('body', 'step', ['x'], ['r']),
        op('test', 'test', ['x'], ['again', 'done']),
        sink('out', 'result'),
      ],
      edges: [
        E('init.out', 'merge.a'),
        E('merge.r', 'body.x'),
        E('body.r', 'test.x'),
        E('test.again', 'merge.b', { back: true }),
        E('test.done', 'out.in'),
      ],
    },
  },
  {
    name: 'push-down',
    title: 'Conflicting order: push down a level',
    description:
      'Three consumers of one source with cyclic left-of constraints (p < q, q < r, r < p). They cannot share a level, so one is pushed down instead of breaking an order.',
    graph: {
      nodes: [src('s', 'source'), op('p', 'p', ['a'], ['r']), op('q', 'q', ['a'], ['r']), op('r', 'r', ['a'], ['r']), sink('o', 'out', ['a', 'b', 'c'])],
      edges: [E('s.out', 'p.a'), E('s.out', 'q.a'), E('s.out', 'r.a'), E('p.r', 'o.a'), E('q.r', 'o.b'), E('r.r', 'o.c')],
      constraints: [
        { left: { node: 'p' }, right: { node: 'q' } },
        { left: { node: 'q' }, right: { node: 'r' } },
        { left: { node: 'r' }, right: { node: 'p' } },
      ] satisfies OrderConstraint[],
    },
  },
  ...wireConstraintPair(),
  kitchenSink(false),
  ...cutExamples(),
  ...autoCutPair(),

];

function barrierOrderPair(): Example[] {
  const make = (free: boolean): Example => ({
    name: free ? 'barrier-free-order' : 'barrier-fixed-order',
    title: free ? 'Barrier, value columns unordered' : 'Barrier, all columns ordered',
    description: free
      ? 'Same diagram, but only "each flow left of its value" and "merged flow leftmost" are required: the barrier puts y first and nothing crosses.'
      : 'The consumer wants y’s value on its left. With the barrier’s columns in a fixed order (x first), wires must cross.',
    graph: {
      nodes: [
        op('rx', 'read x', [], ['f:flow', 'v']),
        op('ry', 'read y', [], ['f:flow', 'v']),
        barrier('all', {
          label: 'all',
          inputs: ['fx:flow', 'vx@X', 'fy:flow', 'vy@Y'],
          outputs: ['f:flow', 'vx@X', 'vy@Y'],
          orderedPorts: !free,
          order: free ? [['fx', 'vx'], ['fy', 'vy'], ['f', 'vx'], ['f', 'vy']] : undefined,
        }),
        op('sub', 'y − x', ['a', 'b'], ['r']),
        op('col', 'collect', ['f:flow', 'v'], ['r'], 'flowop'),
      ],
      edges: [
        E('rx.f', 'all.fx'),
        E('ry.f', 'all.fy'),
        E('rx.v', 'all.vx'),
        E('ry.v', 'all.vy'),
        E('all.vy', 'sub.a'),
        E('all.vx', 'sub.b'),
        E('all.f', 'col.f'),
        E('sub.r', 'col.v'),
      ],
    },
  });
  return [make(false), make(true)];
}

function wireConstraintPair(): Example[] {
  const make = (constrained: boolean): Example => ({
    name: constrained ? 'wire-order-constrained' : 'wire-order-free',
    title: constrained ? 'Wire order: flow kept left' : 'Wire order: unconstrained',
    description: constrained
      ? 'Same diagram with "the flow wire stays left of k’s wire" required on every level where both exist: k’s wire now runs right of the flow trunk, at the cost of a crossing.'
      : 'k is used at the top-left and the bottom-left. Unconstrained, its long wire runs left of the flow trunk, crossing nothing.',
    graph: {
      nodes: [
        src('k', 'k'),
        sink('hdr', 'header', ['k', 'l']),
        src('list', 'list'),
        op('unc', 'uncollect', ['l'], ['f:flow', 'e']),
        op('g', 'g', ['a'], ['r']),
        op('h', 'h', ['a'], ['r']),
        op('col', 'collect', ['f:flow', 'v'], ['l'], 'flowop'),
        sink('out', 'tag', ['k', 'l']),
      ],
      edges: [
        E('k.out', 'hdr.k'),
        E('list.out', 'hdr.l'),
        E('k.out', 'out.k'),
        E('list.out', 'unc.l'),
        E('unc.e', 'g.a'),
        E('g.r', 'h.a'),
        E('unc.f', 'col.f'),
        E('h.r', 'col.v'),
        E('col.l', 'out.l'),
      ],
      constraints: constrained ? [{ left: { wire: ref('unc.f') }, right: { wire: ref('k.out') } }] : [],
    },
  });
  return [make(false), make(true)];
}

function kitchenSink(cuts: boolean): Example {
  return {
      name: cuts ? 'kitchen-sink-cuts' : 'kitchen-sink',
      title: cuts ? 'Everything together, with cuts' : 'Everything together',
      description: cuts
        ? 'The same diagram with config’s two far branches cut (one shared label, two sink stubs) and the back edge drawn as a cut instead of a route up the side.'
        : 'Nested iteration, a barrier, fan-out across levels, a thread and a back edge in one diagram.',
      graph: {
        nodes: [
          src('cfg', 'config'),
          src('orders', 'orders'),
          op('unc', 'uncollect', ['l'], ['f:flow', 'o']),
          op('price', 'price', ['o', 'cfg'], ['f:flow', 'p']),
          op('stock', 'stock', ['o'], ['f:flow', 's']),
          barrier('all', { label: 'all', inputs: ['f1:flow@F', 'p@P', 'f2:flow', 's@S'], outputs: ['f:flow@F', 'p@P', 's@S'] }),
          op('j', 'join', ['outer:flow', 'inner:flow'], ['f:flow'], 'flowop'),
          op('line', 'line total', ['p', 's', 'cfg'], ['t']),
          op('acc', 'running +', ['prev', 't'], ['sum']),
          op('col', 'collect', ['f:flow', 'v', 'w'], ['l'], 'flowop'),
          op('rep', 'report', ['l', 'cfg'], ['r', 'retry']),
          sink('out', 'invoice'),
        ],
        edges: [
          E('orders.out', 'unc.l'),
          E('unc.o', 'price.o'),
          E('cfg.out', 'price.cfg'),
          E('unc.o', 'stock.o'),
          E('price.f', 'all.f1'),
          E('price.p', 'all.p'),
          E('stock.f', 'all.f2'),
          E('stock.s', 'all.s'),
          E('unc.f', 'j.outer'),
          E('all.f', 'j.inner'),
          E('all.p', 'line.p'),
          E('all.s', 'line.s'),
          E('cfg.out', 'line.cfg', { cut: cuts }),
          E('line.t', 'acc.t'),
          E('j.f', 'col.f'),
          E('line.t', 'col.v'),
          E('acc.sum', 'col.w'),
          E('col.l', 'rep.l'),
          E('cfg.out', 'rep.cfg', { cut: cuts }),
          E('rep.r', 'out.in'),
          E('rep.retry', 'unc.l', { back: true, cut: cuts ? 'retry' : undefined }),
        ],
        threads: [{ id: 'prev', from: { wire: ref('acc.sum') }, to: { port: ref('acc.prev') }, label: 'previous' }],
      },
    };
}

function cutExamples(): Example[] {
  return [
    {
      name: 'cut-branch',
      title: 'Cutting one branch',
      description: 'The fan-out diagram with only x’s farthest use cut: the nearby branches stay joined to the trunk, the far one becomes a pair of #1 stubs.',
      graph: {
        nodes: [
          src('x', 'x'),
          src('a0', 'a'),
          op('f', 'f', ['a', 'b'], ['r']),
          op('g', 'g', ['a'], ['r']),
          op('h', 'h', ['a', 'b'], ['r']),
          op('k', 'k', ['a'], ['r']),
          op('m', 'm', ['a', 'b'], ['r']),
          sink('out', 'result'),
        ],
        edges: [
          E('a0.out', 'f.a'),
          E('x.out', 'f.b'),
          E('f.r', 'g.a'),
          E('g.r', 'h.a'),
          E('x.out', 'h.b'),
          E('h.r', 'k.a'),
          E('k.r', 'm.a'),
          E('x.out', 'm.b', { cut: true }),
          E('m.r', 'out.in'),
        ],
      },
    },
    kitchenSink(true),
  ];
}

function autoCutPair(): Example[] {
  // A seeded random graph: dense enough that some long wires are worth cutting.
  const g = randomGraph(5026, 24);
  const graph = { ...g, edges: g.edges.map(({ cut, ...e }) => e) };
  return [
    {
      name: 'auto-cut-off',
      title: 'Automatic cuts: off',
      description: 'A random 24-node graph drawn with every wire in full.',
      graph,
      options: { autoCut: false },
    },
    {
      name: 'auto-cut-on',
      title: 'Automatic cuts: on',
      description: 'The same graph with automatic cuts: the long wires causing the most crossings become #n stub pairs.',
      graph,
    },
  ];
}
