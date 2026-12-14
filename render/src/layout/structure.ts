// Internal structures: nets (wires), back-edge detection, columns of
// elastic nodes.

import type { Edge, Graph, GraphNode, NodeId, PortId, PortRef } from '../model.js';

export const portKey = (r: PortRef) => `${r.node}\u0000${r.port}`;

/** One wire: all edges leaving one output port. */
export interface Net {
  id: string;
  source: PortRef;
  sinks: PortRef[];
  kind?: string;
  weight: number;
  back: boolean;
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
  inPorts: Set<PortId>;
  outPorts: Set<PortId>;
  portKind: Map<PortId, string | undefined>;
}

export interface Structure<R> {
  nodes: Map<NodeId, NodeInfo<R>>;
  nodeOrder: NodeId[];
  nets: Net[];
  netBySource: Map<string, Net>;
  warnings: string[];
}

export function buildStructure<R>(graph: Graph<R>): Structure<R> {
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

  // Group edges into nets by source port; back edges get their own nets.
  const nets: Net[] = [];
  const netBySource = new Map<string, Net>();
  const backNets = new Map<string, Net>();
  for (const e of graph.edges) {
    const isBack = back.has(e);
    const key = portKey(e.from);
    const table = isBack ? backNets : netBySource;
    let net = table.get(key);
    if (!net) {
      net = {
        id: `${isBack ? 'back' : 'wire'}:${e.from.node}.${e.from.port}`,
        source: e.from,
        sinks: [],
        kind: nodes.get(e.from.node)!.portKind.get(e.from.port),
        weight: e.weight ?? 1,
        back: isBack,
      };
      table.set(key, net);
      nets.push(net);
    }
    net.sinks.push(e.to);
    net.weight = Math.max(net.weight, e.weight ?? 1);
  }

  return { nodes, nodeOrder: graph.nodes.map((n) => n.id), nets, netBySource, warnings };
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
