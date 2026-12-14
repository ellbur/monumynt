// Seeded random graphs, for robustness checks (not for looking at).
import type { Edge, Graph, GraphNode, OrderConstraint } from '../model.js';
import { barrier, textNode } from '../svg/index.js';

export function randomGraph(seed: number, size: number): Graph<string> {
  let s = seed;
  const rand = () => {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return s / 0x80000000;
  };
  const pick = <T>(xs: T[]) => xs[Math.floor(rand() * xs.length)];
  const nodes: GraphNode<string>[] = [];
  const edges: Edge[] = [];
  const outs: Array<{ node: string; port: string }> = [];
  for (let i = 0; i < size; i++) {
    const id = `n${i}`;
    const nIn = i === 0 ? 0 : Math.floor(rand() * 3) + (rand() < 0.8 ? 1 : 0);
    const nOut = Math.floor(rand() * 3) + (i < size - 2 ? 1 : 0);
    if (i > 2 && rand() < 0.12) {
      // a barrier with pass-through columns
      const k = 2 + Math.floor(rand() * 2);
      const ins = Array.from({ length: k }, (_, j) => `i${j}@c${j}`);
      const os = Array.from({ length: k }, (_, j) => `o${j}@c${j}`);
      nodes.push(barrier(id, { inputs: ins, outputs: os, orderedPorts: rand() < 0.5, label: 'b' }));
      for (let j = 0; j < k; j++) edges.push({ from: pick(outs), to: { node: id, port: `i${j}` } });
      for (let j = 0; j < k; j++) outs.push({ node: id, port: `o${j}` });
      continue;
    }
    const ins = Array.from({ length: nIn }, (_, j) => `i${j}`);
    const os = Array.from({ length: nOut }, (_, j) => (j === 0 && rand() < 0.3 ? `o${j}:flow` : `o${j}`));
    nodes.push(textNode(id, `node ${i}`, { inputs: ins, outputs: os }));
    for (let j = 0; j < nIn; j++) if (outs.length) edges.push({ from: pick(outs), to: { node: id, port: `i${j}` }, cut: rand() < 0.1 });
    for (const o of os) outs.push({ node: id, port: o.split(':')[0] });
  }
  // a couple of back edges into fresh-ish targets
  const textIds = nodes.filter((n) => n.type === 'fixed' && n.inputs.length).map((n) => n.id);
  for (let k = 0; k < 2 && outs.length > 4 && textIds.length; k++) {
    const tid = pick(textIds);
    const target = nodes.find((n) => n.id === tid)!;
    const from = outs[outs.length - 1 - Math.floor(rand() * 3)];
    if (target.inputs.length && !edges.some((e) => e.to.node === target.id && e.to.port === target.inputs[0].id && e.back))
      edges.push({ from, to: { node: target.id, port: target.inputs[0].id }, back: true });
  }
  const constraints: OrderConstraint[] = [];
  for (let k = 0; k < 3; k++) constraints.push({ left: { node: pick(nodes).id }, right: { node: pick(nodes).id } });
  return { nodes, edges, constraints: constraints.filter((c) => (c.left as any).node !== (c.right as any).node) };
}
