// Internal structures: nets (wires), back-edge detection, columns of
// elastic nodes.

import type { CutStubInfo, Edge, Graph, GraphNode, NodeId, PortId, PortRef } from '../model.js';

export const portKey = (r: PortRef) => `${r.node}\u0000${r.port}`;

/** One wire: all edges leaving one output port. */
export interface Net {
  id: string;
  source: PortRef;
  sinks: PortRef[];
  kind?: string;
  weight: number;
  back: boolean;
  /** For the wire from a sink stub to its sink: the wire that was cut. */
  cutFrom?: PortRef;
}

export interface Column {
  id: string;
  input?: PortId;
  output?: PortId;
}

export interface NodeInfo<R> {
  id: NodeId;
  node: GraphNode<R>;
  /** Elastic nodes only: the columns and their required [left,right] pairs. */
  columns: Column[];
  columnOf: Map<PortId, string>;
  columnOrder: Array<[string, string]>;
  /** Elastic nodes only: columns that sit together, left to right. */
  columnGroups: string[][];
  inPorts: Set<PortId>;
  outPorts: Set<PortId>;
  portKind: Map<PortId, string | undefined>;
  /** Set for stub nodes added for cut edges. */
  cut?: CutStubInfo;
}

export interface Structure<R> {
  nodes: Map<NodeId, NodeInfo<R>>;
  nodeOrder: NodeId[];
  nets: Net[];
  netBySource: Map<string, Net>;
  /** Required [upper, lower] node pairs: a cut edge's sink stays below its source. */
  separations: Array<[NodeId, NodeId]>;
  /** Edges marked `cut: false`: never cut automatically (keys from edgeKey). */
  noCut: Set<string>;
  /** Next number for an automatic cut label (#n). */
  nextLabel: number;
  warnings: string[];
}

export const edgeKey = (from: PortRef, to: PortRef) => `${portKey(from)}\u0001${portKey(to)}`;

/** The node record for a cut stub: a small fixed box with one port in the middle. */
export function stubNodeInfo<R>(id: NodeId, info: CutStubInfo, labelCharWidth: number): NodeInfo<R> {
  const width = Math.max(26, info.label.length * labelCharWidth + 14), height = 18;
  const port = { id: info.end === 'source' ? 'in' : 'out', x: width / 2, kind: info.kind };
  const node: GraphNode<R> = {
    type: 'fixed',
    id,
    width,
    height,
    inputs: info.end === 'source' ? [port] : [],
    outputs: info.end === 'sink' ? [port] : [],
    render: () => {
      throw new Error('cut stubs are drawn by the Renderer');
    },
  };
  return {
    id,
    node,
    columns: [],
    columnOf: new Map(),
    columnOrder: [],
    columnGroups: [],
    inPorts: new Set(node.inputs.map((p) => p.id)),
    outPorts: new Set(node.outputs.map((p) => p.id)),
    portKind: new Map([[port.id, info.kind]]),
    cut: info,
  };
}

export interface StructureOptions {
  labelCharWidth: number;
}

/** How strongly stubs keep to the port they belong to. */
export const STUB_WEIGHT = 4;

/**
 * No column may land inside a group: anything required right of a group's
 * first column must be right of its last, and anything required left of
 * its last must be left of its first.
 */
function keepGroupsTogether<R>(info: NodeInfo<R>) {
  if (!info.columnGroups.length) return;
  const ids = info.columns.map((c) => c.id);
  const reach = (from: string) => {
    const seen = new Set<string>(), stack = [from];
    while (stack.length) {
      const x = stack.pop()!;
      for (const [a, b] of info.columnOrder) if (a === x && !seen.has(b)) (seen.add(b), stack.push(b));
    }
    return seen;
  };
  for (const g of info.columnGroups) {
    const first = g[0], last = g[g.length - 1];
    const right = reach(first);
    for (const x of ids) {
      if (g.includes(x)) continue;
      // (never adding a pair that would make the order cyclic)
      if (right.has(x)) {
        if (!reach(x).has(last)) info.columnOrder.push([last, x]);
      } else if (reach(x).has(last) && !right.has(x)) {
        if (!reach(first).has(x)) info.columnOrder.push([x, first]);
      }
    }
  }
}

export function buildStructure<R>(graph: Graph<R>, o: StructureOptions): Structure<R> {
  const warnings: string[] = [];
  const nodes = new Map<NodeId, NodeInfo<R>>();
  for (const n of graph.nodes) {
    if (nodes.has(n.id)) throw new Error(`duplicate node id ${n.id}`);
    const info: NodeInfo<R> = {
      id: n.id,
      node: n,
      columns: [],
      columnOf: new Map(),
      columnOrder: [],
      columnGroups: [],
      inPorts: new Set(n.inputs.map((p) => p.id)),
      outPorts: new Set(n.outputs.map((p) => p.id)),
      portKind: new Map([...n.inputs, ...n.outputs].map((p) => [p.id, p.kind])),
    };
    if (n.type === 'elastic') {
      const cols = new Map<string, Column>();
      const colFor = (p: { id: string; column?: string }) => {
        const cid = p.column ?? `port:${p.id}`;
        let c = cols.get(cid);
        if (!c) {
          c = { id: cid };
          cols.set(cid, c);
          info.columns.push(c);
        }
        info.columnOf.set(p.id, cid);
        return c;
      };
      for (const p of n.inputs) {
        const c = colFor(p);
        if (c.input) throw new Error(`column ${c.id} of ${n.id} has two inputs`);
        c.input = p.id;
      }
      for (const p of n.outputs) {
        const c = colFor(p);
        if (c.output) throw new Error(`column ${c.id} of ${n.id} has two outputs`);
        c.output = p.id;
      }
      if (n.orderedPorts !== false) {
        for (const list of [n.inputs, n.outputs])
          for (let i = 0; i + 1 < list.length; i++)
            info.columnOrder.push([info.columnOf.get(list[i].id)!, info.columnOf.get(list[i + 1].id)!]);
      }
      for (const [a, b] of n.order ?? []) {
        const ca = info.columnOf.get(a), cb = info.columnOf.get(b);
        if (!ca || !cb) throw new Error(`order pair ${a},${b} names unknown port of ${n.id}`);
        info.columnOrder.push([ca, cb]);
      }
      for (const g of n.groups ?? []) {
        const cg = [...new Set(g.map((p) => {
          const c = info.columnOf.get(p);
          if (!c) throw new Error(`group names unknown port ${p} of ${n.id}`);
          return c;
        }))];
        // a column belongs to at most one group (a case passing straight through
        // would otherwise pair with its value on both sides)
        if (cg.length < 2 || cg.some((c) => info.columnGroups.some((h) => h.includes(c)))) continue;
        for (let i = 0; i + 1 < cg.length; i++) info.columnOrder.push([cg[i], cg[i + 1]]);
        info.columnGroups.push(cg);
      }
      keepGroupsTogether(info);
    }
    nodes.set(n.id, info);
  }

  const checkRef = (r: PortRef, out: boolean) => {
    const info = nodes.get(r.node);
    if (!info) throw new Error(`edge names unknown node ${r.node}`);
    if (!(out ? info.outPorts : info.inPorts).has(r.port))
      throw new Error(`edge names unknown ${out ? 'output' : 'input'} port ${r.node}.${r.port}`);
  };
  for (const e of graph.edges) {
    checkRef(e.from, true);
    checkRef(e.to, false);
  }

  const back = findBackEdges(graph, nodes);

  // Cuts: every cut edge leaving a port shares one source stub (one label);
  // each cut edge gets its own sink stub. The edge itself is replaced by
  // port -> source stub and sink stub -> sink, both ordinary forward edges.
  const nodeOrder = graph.nodes.map((n) => n.id);
  const separations: Array<[NodeId, NodeId]> = [];
  const edges: Array<{ e: Edge; back: boolean; weight: number; cutFrom?: PortRef }> = [];
  const sourceStub = new Map<string, { id: NodeId; label: string }>();
  let autoLabel = 0, sinkStubs = 0;
  const addStub = (id: NodeId, info: CutStubInfo, after: NodeId) => {
    nodes.set(id, stubNodeInfo<R>(id, info, o.labelCharWidth));
    // Keep stubs next to their node in the initial order.
    nodeOrder.splice(nodeOrder.indexOf(after) + 1, 0, id);
  };
  const noCut = new Set<string>();
  for (const e of graph.edges) {
    if (e.cut === false) noCut.add(edgeKey(e.from, e.to));
    if (!e.cut) {
      edges.push({ e, back: back.has(e), weight: e.weight ?? 1 });
      continue;
    }
    const key = portKey(e.from);
    const kind = nodes.get(e.from.node)!.portKind.get(e.from.port);
    let src = sourceStub.get(key);
    if (!src) {
      const label = typeof e.cut === 'string' ? e.cut : `#${++autoLabel}`;
      src = { id: `cut-source:${e.from.node}.${e.from.port}`, label };
      sourceStub.set(key, src);
      addStub(src.id, { label, end: 'source', wire: e.from, kind }, e.from.node);
      edges.push({ e: { from: e.from, to: { node: src.id, port: 'in' } }, back: false, weight: STUB_WEIGHT });
    }
    const sinkId = `cut-sink:${++sinkStubs}:${e.to.node}.${e.to.port}`;
    addStub(sinkId, { label: src.label, end: 'sink', wire: e.from, kind }, e.to.node);
    edges.push({ e: { from: { node: sinkId, port: 'out' }, to: e.to }, back: false, weight: STUB_WEIGHT, cutFrom: e.from });
    if (!back.has(e)) separations.push([e.from.node, e.to.node]);
  }

  // Asked-for level order between nodes no wire joins. One that would close a
  // loop with the forward wires (or with an earlier pair) cannot be met.
  const downstream = (from: NodeId, to: NodeId, pairs: Array<[NodeId, NodeId]>) => {
    const seen = new Set<NodeId>([from]);
    for (const todo = [from]; todo.length; ) {
      const n = todo.pop()!;
      if (n === to) return true;
      for (const { e, back: b } of edges) if (!b && e.from.node === n && !seen.has(e.to.node)) seen.add(e.to.node), todo.push(e.to.node);
      for (const [a, b] of pairs) if (a === n && !seen.has(b)) seen.add(b), todo.push(b);
    }
    return false;
  };
  for (const [upper, lower] of graph.below ?? []) {
    if (!nodes.has(upper) || !nodes.has(lower)) throw new Error(`below: unknown node ${nodes.has(upper) ? lower : upper}`);
    if (downstream(lower, upper, separations)) warnings.push(`dropped "${lower} below ${upper}": ${upper} is already below ${lower}`);
    else separations.push([upper, lower]);
  }

  // Group edges into nets by source port; back edges get their own nets.
  const nets: Net[] = [];
  const netBySource = new Map<string, Net>();
  const backNets = new Map<string, Net>();
  for (const { e, back: isBack, weight, cutFrom } of edges) {
    const key = portKey(e.from);
    const table = isBack ? backNets : netBySource;
    let net = table.get(key);
    if (!net) {
      net = {
        id: `${isBack ? 'back' : 'wire'}:${e.from.node}.${e.from.port}`,
        source: e.from,
        sinks: [],
        kind: nodes.get(e.from.node)!.portKind.get(e.from.port),
        weight,
        back: isBack,
        cutFrom,
      };
      table.set(key, net);
      nets.push(net);
    }
    net.sinks.push(e.to);
    net.weight = Math.max(net.weight, weight);
  }

  return { nodes, nodeOrder, nets, netBySource, separations, noCut, nextLabel: autoLabel + 1, warnings };
}

/** Edges marked back, plus a DFS-based choice of back edges for unmarked cycles. */
function findBackEdges<R>(graph: Graph<R>, nodes: Map<NodeId, NodeInfo<R>>): Set<Edge> {
  const back = new Set<Edge>(graph.edges.filter((e) => e.back));
  const succ = new Map<NodeId, Edge[]>();
  for (const e of graph.edges) {
    if (back.has(e)) continue;
    if (!succ.has(e.from.node)) succ.set(e.from.node, []);
    succ.get(e.from.node)!.push(e);
  }
  const state = new Map<NodeId, 1 | 2>();
  const visit = (n: NodeId) => {
    state.set(n, 1);
    for (const e of succ.get(n) ?? []) {
      const s = state.get(e.to.node);
      if (s === 1) back.add(e);
      else if (s === undefined) visit(e.to.node);
    }
    state.set(n, 2);
  };
  for (const id of nodes.keys()) if (!state.has(id)) visit(id);
  return back;
}
