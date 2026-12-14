# render/ — diagram layout and SVG rendering

Draws Monumynt-style diagrams in the browser. The layout is **generic**: it knows about nodes with ordered ports, wires, barriers, ordering constraints and threads, but nothing about uncollect, join, or any other language construct. Language-level meaning only enters through port *kinds* (style tags like `flow`) and through constraints the caller supplies.

TypeScript, no framework. The layout is pure (graph in, geometry out); rendering is generic over the output type `R`, with an SVG-string implementation included.

```
npm install
npm run dev        # gallery of test diagrams at http://localhost:5173 (click wires/nodes)
npm run check      # invariant checks over the examples + 30 seeded random graphs
npm run gallery    # writes out/<example>.svg and out/index.html (Node, no browser)
node scripts/shoot.cjs [prefix]   # screenshots out/*.svg to out/png (uses the preinstalled Playwright)
```

## What goes in

`src/model.ts` has the full input types. In short:

- **Fixed node** — a box with a size and port positions: inputs on top, outputs at the bottom, in a fixed left-to-right order. It carries its own `render(placed) => R`, so any node look can be plugged in. `textNode` (src/svg) is the first implementation.
- **Elastic node (barrier)** — a segment with no fixed width. Its ports sit in *columns*. An input and an output in the same column are one wire passing straight through. The layout chooses where each column goes and how wide the barrier is. Column order is either the listed order or only the pairs you require (`orderedPorts: false` + `order`). That lets, say, two value columns with no required order be swapped to avoid a crossing. A barrier is a single level, below all its inputs.
- **Edge** — output port → input port. All edges from one output port form **one wire**, drawn as a tree that stays joined until it has to split. `back: true` marks a back edge. It is left out of level assignment and routed up the side with an arrowhead. Unmarked cycles get back edges chosen automatically.
- **Ordering constraint** — `left` must be left of `right` on every level where both appear. Either side can be a node or a *wire* (named by its source port), so "this flow wire stays left of that value wire all the way down" can be stated directly. Inside one barrier, a wire constraint becomes a column-order constraint.
- **Thread** — a dotted connector between two anchors (a port, or a wire), with an optional label. It is drawn on top of the finished layout and does not change it.

## How the layout works, in plain terms

1. **Levels.** Each node gets a level (row). Every wire goes down at least one level, and wires are kept short; a wire with several sinks costs only as much as its deepest sink, because it is one trunk. This is a small linear program (`src/layout/levels.ts`).
2. **Conflicts push nodes down.** Ordering constraints are turned into "A left of B" pairs on each level. If one level's pairs form a cycle, two of the nodes involved can't share that level. One gets pushed down a level and the levels are solved again. Orders are never broken to make things fit. (A cycle that involves only wires, where no node can move, is the one case where a constraint is dropped, with a warning.)
3. **Order within each level.** The usual layer-by-layer sweeps that pull each node toward what it connects to. The difference is that every reordering is a *constrained* sort, so the constraints can't be violated even temporarily. Barrier columns are reordered the same way. Several starting orders are tried and the one with the fewest crossings wins, then neighbouring swaps clean up (`order.ts`).
4. **Horizontal positions.** A second linear program keeps the order and minimum gaps, and lets barriers stretch. It makes wires as vertical as possible, weighting long trunks most so they run straight. A small pass afterwards removes tiny jogs and stops different wires running almost on top of each other (`xcoord.ts`).
5. **Routing.** Between each pair of levels is a *channel*. A wire that has to move sideways gets a horizontal track there, and each channel is only as tall as its tracks need. That is how routing room is made, instead of inserting synthetic levels. Tracks are stacked in the order that causes the fewest crossings (`route.ts`). Wires come out as polylines plus junction points. The SVG renderer rounds the corners.

## Layout of the code

```
src/model.ts            input types, output geometry, generic render()
src/lp.ts               thin builder over javascript-lp-solver
src/layout/structure.ts wires (nets), back edges, barrier columns
src/layout/levels.ts    level LP, trunk points, constraints per level, push-down
src/layout/order.ts     constrained crossing reduction (elements + barrier columns)
src/layout/xcoord.ts    x-coordinate LP + straightening pass
src/layout/route.ts     channel tracks, y positions, wire trees, back edges, threads
src/svg/index.ts        R = string: textNode, barrier, wire/thread renderers, stylesheet
src/examples/           test diagrams (index.ts) and seeded random graphs (random.ts)
gallery/                Vite page showing every example
scripts/                check.ts (invariants), build-gallery.ts, shoot.cjs
```

## Known gaps / next steps

- Back edges always route up the outside of the diagram; long horizontal runs to the side cross everything in their channel.
- Threads route around their own endpoint nodes and nodes directly in the way, but not around everything. Labels sit on the side run.
- Dense graphs (see the random ones) get long full-width horizontal runs. A wire with sinks far apart is still one trunk; splitting a trunk earlier would sometimes be better.
- Barriers stay where the LP puts them; the straightening pass only moves fixed nodes.
- Layout is from scratch every time (no stability across edits yet).
