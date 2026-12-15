// The generic input to the layout: a directed graph of nodes with ordered
// ports, plus barriers (elastic nodes), ordering constraints, and threads.
//
// Nothing here knows about Monumynt's language constructs. A "kind" on a
// port is an opaque style tag that the layout carries through to the
// renderer untouched.
//
// Rendering is generic over R, following the old a-visual-language design:
// each node carries its own render function, so any node look can be
// plugged in (text boxes are just the first implementation). Wires and
// threads are rendered by a Renderer<R> supplied at render time.

export type NodeId = string;
export type PortId = string;

export interface Point {
  x: number;
  y: number;
}

/** A port on a node. Port ids are unique within a node (inputs and outputs together). */
export interface PortRef {
  node: NodeId;
  port: PortId;
}

// ---------------------------------------------------------------------------
// Nodes
// ---------------------------------------------------------------------------

export interface FixedPort {
  id: PortId;
  /** Horizontal offset from the node's left edge. */
  x: number;
  /** Opaque style tag (e.g. "value", "flow", "case"), passed to the renderer. */
  kind?: string;
}

/**
 * A node with a fixed size and fixed port positions. Inputs sit on the top
 * edge, outputs on the bottom edge.
 */
export interface FixedNode<R> {
  type: 'fixed';
  id: NodeId;
  width: number;
  height: number;
  inputs: FixedPort[];
  outputs: FixedPort[];
  /** Room wanted beside this node on its level (default: the layout's nodeGap); two neighbours get the larger of theirs. */
  spacing?: number;
  /**
   * Pin to the first level (`top`: a wire coming in from elsewhere) or the
   * last level (`bottom`: a wire going on elsewhere).
   */
  pin?: 'top' | 'bottom';
  render: (placed: PlacedNode) => R;
}

export interface ElasticPort {
  id: PortId;
  kind?: string;
  /**
   * Ports sharing a column share an x position: an input and an output in
   * the same column are a wire passing straight through the barrier.
   * A column holds at most one input and one output. Ports without a column
   * get a column of their own.
   */
  column?: string;
}

/**
 * A barrier: a segment that stretches horizontally. The layout chooses its
 * width and where each column sits along it, and (within the allowed
 * partial order) the order of the columns. It occupies a single level,
 * below all of its inputs.
 */
export interface ElasticNode<R> {
  type: 'elastic';
  id: NodeId;
  height: number;
  inputs: ElasticPort[];
  outputs: ElasticPort[];
  /**
   * If true (the default), the listed order of `inputs` is a required
   * left-to-right order, and likewise for `outputs`. If false, only the
   * explicit `order` pairs constrain the columns.
   */
  orderedPorts?: boolean;
  /**
   * [input, output] pairs that are the same wire through the barrier. A
   * pair sharing a column passes straight through; a pair in different
   * columns crosses inside the barrier (the layout keeps it short).
   */
  links?: Array<[PortId, PortId]>;
  /**
   * Ports that sit together as a unit, left to right (e.g. a value and the
   * case right of it): their columns stay adjacent, exactly `groupGap`
   * apart, while groups float freely at least 1.5 x `groupGap` apart.
   */
  groups?: PortId[][];
  /** Spacing inside a group (default 34). */
  groupGap?: number;
  /** Extra [left, right] port pairs: left's column must be left of right's. */
  order?: Array<[PortId, PortId]>;
  /** Minimum gap between adjacent columns. */
  columnGap?: number;
  /** Extra length past the outermost columns on each side (or per side). */
  padding?: number | { left: number; right: number };
  minWidth?: number;
  /**
   * Pin to the first level (`top`: a wire coming in from elsewhere) or the
   * last level (`bottom`: a wire going on elsewhere).
   */
  pin?: 'top' | 'bottom';
  render: (placed: PlacedNode) => R;
}

export type GraphNode<R> = FixedNode<R> | ElasticNode<R>;

// ---------------------------------------------------------------------------
// Edges, constraints, threads
// ---------------------------------------------------------------------------

export interface Edge {
  from: PortRef;
  to: PortRef;
  /**
   * A back edge (e.g. a loop) is left out of level assignment and routed
   * up the side of the diagram. Cycles not marked are found and treated as
   * back edges automatically.
   */
  back?: boolean;
  /**
   * Draw this edge as a cut: instead of a line all the way, a labelled stub
   * just below the source port and a matching stub just above the sink.
   * All cut edges from one output port share one source stub and one
   * label. `true` gets an automatic label (#1, #2, ...); a string is used
   * as the label. The sink still sits below the source (unless the edge is
   * also `back`), but the two ends no longer pull toward each other.
   * `false` forbids the layout from cutting this edge automatically.
   */
  cut?: boolean | string;
  /** How strongly this edge wants to be straight (default 1). */
  weight?: number;
}

/**
 * Something that can be ordered horizontally. A wire is named by the
 * output port it leaves from (all edges from one port are one wire).
 */
export type OrderRef = { node: NodeId } | { wire: PortRef };

/**
 * `left` must be left of `right` on every level where both appear.
 * Node-vs-node constraints that cannot be met on one level are met by
 * pushing one node to a lower level.
 */
export interface OrderConstraint {
  left: OrderRef;
  right: OrderRef;
}

/** Where a thread attaches: a port, or a wire (named by its source port). */
export type ThreadAnchor = { port: PortRef } | { wire: PortRef };

/**
 * A thread: a dotted connector saying two parts of the diagram correspond.
 * Threads are drawn over the finished layout and do not affect it.
 */
export interface Thread {
  id: string;
  from: ThreadAnchor;
  to: ThreadAnchor;
  label?: string;
  kind?: string;
}

export interface Graph<R> {
  nodes: GraphNode<R>[];
  edges: Edge[];
  constraints?: OrderConstraint[];
  threads?: Thread[];
  /**
   * [upper, lower] pairs: `lower` sits at least one level below `upper`,
   * though no wire joins them. For a node that belongs under another by
   * meaning only (shown, say, by a thread). A pair that would fight the
   * wires (lower already feeds upper) is dropped with a warning.
   */
  below?: Array<[NodeId, NodeId]>;
}

// ---------------------------------------------------------------------------
// Layout output (pure geometry, no R)
// ---------------------------------------------------------------------------

export interface PlacedPort {
  id: PortId;
  x: number;
  y: number;
  kind?: string;
}

export interface PlacedNode {
  id: NodeId;
  level: number;
  x: number;
  y: number;
  width: number;
  height: number;
  inputs: PlacedPort[];
  outputs: PlacedPort[];
  /** Set on the stub nodes the layout adds for cut edges. */
  cut?: CutStubInfo;
}

export interface CutStubInfo {
  label: string;
  /** 'source': the stub under the source port; 'sink': the stub above a sink. */
  end: 'source' | 'sink';
  /** The wire (source port) that was cut. */
  wire: PortRef;
  kind?: string;
}

/**
 * One wire: everything leaving one output port. Drawn as a tree: `paths`
 * holds one polyline per sink, from the source; shared stretches overlap
 * exactly. `junctions` are the points where the tree branches.
 */
export interface PlacedWire {
  id: string;
  source: PortRef;
  sinks: PortRef[];
  kind?: string;
  back: boolean;
  /** For the stretch from a sink stub to its sink: the source port of the wire that was cut. */
  cutFrom?: PortRef;
  paths: Point[][];
  junctions: Point[];
}

export interface PlacedThread {
  id: string;
  from: Point;
  to: Point;
  /**
   * The route, from `from` to `to`: it leaves an input port upward, an
   * output port downward, a wire sideways, and goes around nodes in the
   * way. Renderers usually round its corners.
   */
  path: Point[];
  labelAt: Point;
  label?: string;
  kind?: string;
}

export interface LayoutResult {
  width: number;
  height: number;
  nodes: PlacedNode[];
  wires: PlacedWire[];
  threads: PlacedThread[];
  /** Diagnostics: constraints that had to be dropped, etc. */
  warnings: string[];
  stats: { crossings: number; levels: number };
  /** Cuts chosen automatically (hand-marked ones are not listed). */
  autoCuts: Array<{ label: string; from: PortRef; to: PortRef[] }>;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

export interface Renderer<R> {
  wire: (wire: PlacedWire) => R;
  /** Draws the stubs of cut edges (placed nodes with `cut` set). */
  cutStub: (stub: PlacedNode & { cut: CutStubInfo }) => R;
  thread: (thread: PlacedThread) => R;
  assemble: (parts: { wires: R[]; nodes: R[]; threads: R[] }, size: { width: number; height: number }) => R;
}

export function render<R>(graph: Graph<R>, layout: LayoutResult, renderer: Renderer<R>): R {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  return renderer.assemble(
    {
      wires: layout.wires.map(renderer.wire),
      nodes: layout.nodes.map((p) => (p.cut ? renderer.cutStub(p as PlacedNode & { cut: CutStubInfo }) : byId.get(p.id)!.render(p))),
      threads: layout.threads.map(renderer.thread),
    },
    { width: layout.width, height: layout.height },
  );
}
