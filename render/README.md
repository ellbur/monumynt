# render/ — diagram layout and SVG rendering

Draws Monumynt-style diagrams in the browser. The layout is **generic**: it knows about nodes with ordered ports, wires, barriers, ordering constraints and threads, but nothing about uncollect, join, or any other language construct. Language-level meaning only enters through port *kinds* (style tags like `flow`) and through constraints the caller supplies.

TypeScript, no framework. The layout is pure (graph in, geometry out); rendering is generic over the output type `R`, with an SVG-string implementation included.

```
npm install
npm run dev        # gallery of test diagrams at http://localhost:5173 (click wires/nodes)
npm run check      # invariant checks over the examples + 30 seeded random graphs
npm run diagrams   # renders ```diagram blocks in the repo's .md files (-- --check: only report)
npx tsx scripts/compare-cuts.ts [-v]  # automatic-cut modes compared on finished geometry
npx tsx scripts/compare-ordering.ts   # ordering variants compared on finished geometry
npm run gallery    # writes out/<example>.svg and out/index.html (Node, no browser)
node scripts/shoot.cjs [prefix]   # screenshots out/*.svg to out/png (uses the preinstalled Playwright)
```

## What goes in

`src/model.ts` has the full input types. In short:

- **Fixed node** — a box with a size and port positions: inputs on top, outputs at the bottom, in a fixed left-to-right order. It carries its own `render(placed) => R`, so any node look can be plugged in. `textNode` (src/svg) is the first implementation.
- **Elastic node (barrier)** — a segment with no fixed width. Its ports sit in *columns*. An input and an output in the same column are one wire passing straight through. The layout chooses where each column goes and how wide the barrier is. Column order is either the listed order or only the pairs you require (`orderedPorts: false` + `order`). That lets, say, two value columns with no required order be swapped to avoid a crossing. A barrier is a single level, below all its inputs.
- **Edge** — output port → input port. All edges from one output port form **one wire**, drawn as a tree that stays joined until it has to split. `back: true` marks a back edge. It is left out of level assignment and routed up the side with an arrowhead. Unmarked cycles get back edges chosen automatically.
- **Cut** — `cut: true` (or `cut: 'label'`) on an edge draws it as two labelled stubs instead of a line: one just below the source port, one just above the sink. All cut edges from one port share one source stub and one label (`#1`, `#2`, … by default), and only the cut branches leave the wire's tree, while the rest stays joined. The sink still sits below the source, but the two ends stop pulling toward each other. With `back: true` as well, a back edge is drawn as stubs instead of up the side. Stubs are drawn by the `Renderer` (`cutStub`), not by the nodes.
- **Automatic cuts** — on by default (`autoCut: false` turns them off; `cut: false` on an edge protects it). After ordering, before any geometry, the layout looks at each wire's *tail* options (cut its deepest sink, its two deepest, …) and scores each by the crossings on the wire pieces it would remove, plus a little credit per level removed. It takes the best cut if that beats `threshold` (default: 3 crossings), recounts, and repeats. Short wires (`minSpan`, default 3 levels) are never cut. How much layout is redone afterwards is the `mode` option, described below.
- **Ordering constraint** — `left` must be left of `right` on every level where both appear. Either side can be a node or a *wire* (named by its source port), so "this flow wire stays left of that value wire all the way down" can be stated directly. Inside one barrier, a wire constraint becomes a column-order constraint.
- **Thread** — a dotted connector between two anchors (a port, or a wire), with an optional label. It is drawn on top of the finished layout and does not change it.
- **Below** — `[upper, lower]` node pairs with no wire between them, where `lower` must still sit on a lower level.

## Diagram syntax (for design docs)

A small text syntax for drawing figures in markdown. It describes *diagrams*, not programs: boxes, ports, wires, barriers, threads. Write a fenced block with the language `diagram`, then run `npm run diagrams` here. Each block is rendered to `diagrams/<name>.svg` next to its document, and an image link is kept on the line after the block, so the source and the picture sit together. Re-running updates both; `npm run diagrams -- --check` changes nothing and fails if a picture is out of date. A block is named by the word after `diagram` (```` ```diagram map-collect ````), or `<document>-<n>` if unnamed. Name blocks you care about, since numbering shifts when a block is added above.

```diagram readme-example
xs "[1, 2, 3]"
xs -> double -> sum
xs -> count
```

![diagram readme-example](diagrams/readme-example.svg)

**Nodes.** `id` or `id "label"` (the label defaults to the id). Nodes need no declaration; a wire mentioning one creates it. Ports only need declaring when their order matters or one has no wire:
```
add "+" (a b) -> (out)      # inputs a, b in that order; output out
pick (x y spare) -> ()      # `spare` stays empty; no outputs
src "items" -> (each)       # outputs only
```

**Wires.** `a -> b` gives `a` an output and `b` an input, made as they're mentioned. Chains and fan-out are fine: `xs -> f -> g` and `xs -> f, g`. Name ports with a dot: `f.out -> add.a`.
- An unnamed sink takes the node's first unconnected input, or gets a new one, so `x -> add` and `y -> add` give `add` two inputs, in that order.
- An unnamed source uses the node's only output, or makes `out`. If the node has several outputs, you must say which one.
- An input takes at most one wire. An output can feed many: they all form one wire, drawn as a tree.
- A label can be given in passing: `k "key" -> j.b`.
- In the middle of a chain, a port name means the input: in `a -> f.x -> b`, the wire to `b` leaves from f's default output.

**Labels on wire ends.** A bare string at either end of a wire is a label: just text, no box, not an operation. It marks a wire that comes in from elsewhere or goes on elsewhere:
```
"from the caller" -> f      # comes in from elsewhere: pinned to the top row
f.err -> "error flow"       # goes on elsewhere: pinned to the bottom row
"value" -> "value"          # a wire running the full height, beside everything else
g -> ~"note"                # ~ leaves a label unpinned: it sits right by its wire
```
- Each string is its own label; two identical strings are two labels.
- A label can only start or end a wire, never sit in the middle.
- A starting label takes the kind (colour) of the port it feeds, unless the wire says `:kind`.
- Wires to and from labels are never cut automatically, since a label already marks a loose end.

Any node can be pinned like this (`pin: 'top' | 'bottom'` in the model). Every top-pinned node shares the first level, and every bottom-pinned node shares the last.

**Wire options** come after the wire and apply to every hop on the line:
- `:kind`, e.g. `:case`, `:flow`. The kind is a style tag that sets the colour. It belongs to the *source port*, so it colours that port's whole wire.
- `back`: a back edge, drawn up the side.
- `cut`, or `cut "label"`: drawn as two labelled stubs.
- `nocut`: never cut automatically.
- `weight 3`: pull this wire straighter.

**Symbols.** A node drawn as the wires inside it rather than as a box, with its name in italics beside it for readers who don't know the symbol. Four are ready-made (`id kind`, then an optional label: none shows the kind's name, `""` hides it):
```
j join            # inputs outer, inner (flows) merge into out
c commute         # inputs outer, inner cross over: outputs inner', outer'
u uncollect       # input in becomes flow and el
k collect "sum"   # inputs flow and el become out; labelled "sum"
```
`uncollect` and `collect` are drawn as small square brackets in the flow's colour. An uncollect opens downward (⊓): the value passes down through the middle as `el`, and the flow leaves from the left leg. A collect is the mirror image (⊔): the flow arrives at the left leg, and the value passes through the middle as `out`. More wires can pass through beside the value, for example a case: `k collect { c:case -> c':case }`.
Any node can be drawn this way by listing its links (`input -> output`) in braces after its ports:
```
s "swap" (a b c) -> (x y z) { a -> z, b -> x, c -> y }
```
Two links into one output merge, two out of one input split, and links in a different order top and bottom cross. A link's top half has its input's colour and its bottom half its output's, so in an uncollect a value visibly turns into a flow. Like barriers, symbols have exactly the ports they declare.

**Barriers.** A block with one column per line. An input and an output on one line pass straight through:
```
barrier j "all" {
  x -> x'                   # a column: input x, output x'
  y ->                      # input only
  -> z                      # output only
  unordered                 # columns may be reordered (default: as listed)
  order x < y               # ...except for these pairs
}
xs -> j.x
j.x' -> f
```

**Barriers whose wires cross.** When a barrier's outputs come out in a different order from its inputs, write it on one line like a symbol: ports in order on each side, then links saying which input becomes which output:
```
barrier stop "stop at A" (f:flow v c:case) -> (v' c':case f':flow) { f -> f', v -> v', c -> c' }
barrier k "collect" (f:flow v c:case) -> (list c':case) { f -> list, v -> list, c -> c' }
```
The tool keeps as many links straight as it can (they share a column, as in the block form). When there's a choice, it keeps the links whose kind doesn't change straight, so values go straight down while a flow turning into a case crosses. The rest cross between two bars. One shape is drawn specially: if a single link crosses and every other port passes straight through between its two ends, there are no bars. That wire itself turns into a 45° segment and carries the others across, and each carried wire is marked where it passes through (the stop-at above). Two links into one output merge (the collect above). A port with no link starts or ends at the barrier, like the fresh flow coming out of a race.

**A case sits with its values.** On a barrier, a case port and the value ports just to its left form a group. A group's ports sit close together at a fixed spacing (34px), and groups float freely at least 1.5 times that apart (`groups` and `groupGap` on a barrier in the model). Wire-end labels keep a smaller gap between each other than boxes do (14px), so a pair's labels can sit right under its ports.

**Colours: one per flow, one per case.** Every flow and every case gets its own colour, so separate identities are visible: in a commute or a nesting, the two flows differ. The rules:
- A wire keeps one colour end to end, and so does a link through a node. A commute keeps its two flows apart; a diagonal or a collect's pass-through keeps a wire's colour; a race's flow keeps its colour as it becomes its case.
- Links into one output share a colour, which is how a **join** makes its two flows one.
- Everything else is new: each uncollect's flow, each case output of a split.
- Colours come from a fixed palette of eight, checked for colour-blind separation, given out in order of first appearance and never reused. Past eight, identities fall back to a slate grey. Flows are drawn thick and cases thinner, so the kind still shows when colours are close.

The tool doesn't know a list flow from an option flow, so every join merges colours. A cross-kind join (a filter) would also come out as one colour.

**Threads** are dotted grey lines between two ports, or a port and a wire: `f.out ~~ wire g.out "same element"`. Add `:kind` for the colour. A thread marked `:flow` or `:case` takes the colour of the flow or case it is attached to (its start, or else its end), so `wire u.flow ~~ wire v.flow :flow` is a dotted line in the colour of `u`'s flow. A bare node name works when the node has one obvious port.

**Order.** `order a < b < c` keeps those nodes left-to-right wherever they share a level; `order wire f.out < g` orders a wire.

**Below.** `g below f` puts `g` on a lower row than `f` when no wire joins them (`below` in the model). It is for a node that belongs under another by meaning only, usually along with a thread: an uncollect opened inside another flow sits below that flow's uncollect. If the wires already put `f` under `g`, the line is dropped with a warning.

`#` starts a comment. Errors are reported as `file:line: message`. The parser is `src/dsl/index.ts`.

## How the layout works, in plain terms

1. **Levels.** Each node gets a level (row). Every wire goes down at least one level, and wires are kept short; a wire with several sinks costs only as much as its deepest sink, because it is one trunk. This is a small linear program (`src/layout/levels.ts`).
2. **Conflicts push nodes down.** Ordering constraints are turned into "A left of B" pairs on each level. If one level's pairs form a cycle, two of the nodes involved can't share that level. One gets pushed down a level and the levels are solved again. Orders are never broken to make things fit. (A cycle that involves only wires, where no node can move, is the one case where a constraint is dropped, with a warning.)
3. **Order within each level.** The usual layer-by-layer sweeps that pull each node toward what it connects to. The difference is that every reordering is a *constrained* sort, so the constraints can't be violated even temporarily. Barrier columns are reordered the same way. Several starting orders are tried and the one with the fewest crossings wins, then neighbouring swaps clean up (`order.ts`). An optional extra pass, *sifting* (`ordering: {sifting: true}`), moves each element to its best allowed position in its level. Measured (`scripts/compare-ordering.ts`): sifting cuts drawn crossings by about 5% for about 3× the ordering time; 8× more random starts buys only about 2.5%, so the sweeps are not badly stuck.
4. **Horizontal positions.** A second linear program keeps the order and minimum gaps, and lets barriers stretch. It makes wires as vertical as possible, weighting long trunks most so they run straight. A small pass afterwards removes tiny jogs and stops different wires running almost on top of each other (`xcoord.ts`).
5. **Automatic cuts** (between 3 and 4) — see above. Three ways to carry a cut out, by how much is redone:
   - `incremental`: a long wire is already a chain of trunk points, so the cut stretch's points are deleted and the stubs slotted in next to their ports, followed by a local swap tidy. Levels and the rest of the order stay put.
   - `resweep`: the same, then the ordering sweeps re-run from the current order; levels kept.
   - `relayout` (default): the same choices, then the whole layout from scratch as if hand-marked.

   Measured on 57 graphs (`scripts/compare-cuts.ts`, crossings counted on the finished drawing), total crossings: no cuts 4578, incremental 2954, resweep 2795, relayout 2510. Relayout also uses the least wire length, and wins on 27 of the 36 graphs that got cuts, at about 1.5× the time. Most of its advantage comes from re-solving levels: a cut wire's ends stop pulling together, but incremental keeps nodes where those wires put them, so drawings come out wider. Caveat: the cut graphs were all random, since none of the hand-made examples has enough crossings to trigger a cut.
6. **Routing.** Between each pair of levels is a *channel*. A wire that has to move sideways gets a horizontal track there, and each channel is only as tall as its tracks need. That is how routing room is made, instead of inserting synthetic levels. Tracks are stacked in the order that causes the fewest crossings (`route.ts`). Wires come out as polylines plus junction points. The SVG renderer rounds the corners.

## Layout of the code

```
src/model.ts            input types, output geometry, generic render()
src/lp.ts               thin builder over javascript-lp-solver
src/layout/structure.ts wires (nets), back edges, barrier columns, cut stubs
src/layout/levels.ts    level LP, trunk points, constraints per level, push-down
src/layout/order.ts     constrained crossing reduction (elements + barrier columns)
src/layout/xcoord.ts    x-coordinate LP + straightening pass
src/layout/route.ts     channel tracks, y positions, wire trees, back edges, threads
src/svg/index.ts        R = string: textNode, barrier, wire/thread renderers, stylesheet
src/dsl/index.ts        the diagram syntax: text -> Graph (text nodes and barriers)
src/examples/           test diagrams (index.ts) and seeded random graphs (random.ts)
gallery/                Vite page showing every example
scripts/                check.ts (invariants), build-gallery.ts, diagrams.ts (markdown blocks -> SVG), shoot.cjs
```

## Known gaps / next steps

- Back edges route up the outside of the diagram unless also marked `cut`; long horizontal runs to the side cross everything in their channel. On random graphs they cause most of the crossings the ordering step doesn't see (623 of about 780).
- Cuts are hand-marked only; choosing them automatically (scoring awkward wires and cutting the worst) is not done yet.
- Threads route around their own endpoint nodes and nodes directly in the way, but not around everything. Labels sit on the side run.
- Dense graphs (see the random ones) get long full-width horizontal runs. A wire with sinks far apart is still one trunk; splitting a trunk earlier would sometimes be better.
- Barriers stay where the LP puts them; the straightening pass only moves fixed nodes.
- Layout is from scratch every time (no stability across edits yet).
