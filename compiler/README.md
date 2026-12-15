# compiler/ — programs, their diagrams, and their JavaScript

A program in the core language is a diagram: nodes joined by value wires and flow wires. This folder holds:

- an **encoding** of such a program as plain TypeScript data,
- a transform from a program to a **diagram** (drawn by [`render/`](../render/README.md)),
- a transform from a program to **JavaScript**.

So far it covers the **list flow** only: uncollect, collect and join over lists, and pure operations on values. No cases, no option flow, no commute, no early stop, no threads.

[`EXAMPLES.md`](EXAMPLES.md) shows nine programs, each as its diagram and its compiled code. It is the quickest way to see what this does.

```
npm install          # here, and once in ../render (the diagrams are drawn there)
npm test             # typecheck, then every test
npm run examples     # rewrite EXAMPLES.md and its pictures
```

## One program, three ways

Written with the builder:

```ts
const b = new Builder('fahrenheit');
const temp = b.uncollect(b.input('temps'));
const f = b.binary('+', b.binary('/', b.binary('*', temp.el, 9), 5), 32);
const program = b.finish({ result: b.collect(temp.flow, f) });
```

As a diagram (`toDiagram(program)` gives the text; `render/` draws it):

![diagram fahrenheit](diagrams/fahrenheit.svg)

As JavaScript (`compile(program)`):

```js
function fahrenheit(temps) {
  const result = [];
  for (const temp of temps) {
    result.push(temp * 9 / 5 + 32);
  }
  return result;
}
```

## The encoding

A program is a list of nodes and a list of named outputs (`src/program.ts`). It is plain data: no functions, no classes. Each node says where its inputs come from by naming another node's output port, so a wire is just a reference, and one port feeding several nodes is one wire with several ends.

| Node | Inputs | Output ports |
| --- | --- | --- |
| `input` | none | `out` (a value) |
| `const` | none | `out` |
| `op` | values | `out` |
| `uncollect` | a value to open; optionally a flow to open it `within` | `flow`, `el` |
| `collect` | a flow and a value | `out` |
| `join` | an outer flow and an inner flow | `out` (a flow) |

An `op` is a pure operation, described by the JavaScript it stands for: `a + b`, `fn(a, b)`, `a.name(b)`, `a.name`, `a[b]`, `[a, b]`, `{ key: a }`.

The builder (`src/build.ts`) is the comfortable way to write a program. It hands back typed handles, so TypeScript stops you wiring a flow where a value belongs, and a plain number or string given as an argument becomes a `const` node. Use a handle twice to share a wire.

## Which flows is a wire inside?

Before either transform, `analyze` works out the **flow stack** of every value wire: the list of flows it sits in, outermost first. An input has an empty stack. The element of an uncollect has its source's stack plus the new flow. An op's result has the deepest stack among its arguments. A collect's result steps back out of the flows it closed.

The stack is the same thing in both pictures. In the diagram it is the flow wires to the left of a value. In the code it is the loops a statement sits inside.

Programs that do not make sense are reported here, in plain words, as data (`check`) or as one thrown `ProgramError` (`analyze`, `compile`):

- **Two unrelated flows combined.** Adding an element of `xs` to an element of `ys`, when neither list was opened inside the other, is a *time-travel program*: it needs a nesting that nobody stated. The fix is to open one uncollect `within` the other's flow. (The design has the editor work this out; here it must be said.)
- **Closing the outer flow first.** Collecting the flow of rows while the value is still inside the flow of cells.
- **An output still inside a flow.** It has to be collected.
- **A join of flows that are not directly nested.**
- Wiring mistakes: a missing node, a flow where a value belongs, a loop of wires.

## The diagram

`toDiagram` writes the program in `render/`'s diagram syntax, one drawn node per program node and one wire per output port. The text can be pasted into a design doc as a ```` ```diagram ```` block; `scripts/examples.ts` shows how to turn it straight into SVG. Inputs and outputs are labels on wire ends. A plain constant that feeds a single op is written into that op's label (`× 9`) instead of being drawn as a box. The transform also asks the layout to keep each flow wire to the left of the boxes inside it.

## How the compiler decides where statements go

The target is code a person would write, shaped like the diagram:

- an **uncollect** is a `for ... of` loop,
- a **collect** is a list declared just before the loop, and a `push` inside it,
- an **op** is an expression.

The rules, in the order they matter:

1. **A statement goes in the loops of its flow stack, and no deeper.** Something worked out from inputs alone stays outside every loop, even if its only use is inside one. Something that belongs to the outer flow stays in the outer loop body. This is what the diagram shows: the value is not to the right of the inner flow wire.
2. **Inside one body, each statement comes after what it uses**, and as close to its use as that allows. So a list sits right above its loop.
3. **Used once, written in place.** An unnamed op with exactly one use, in the same body, is written inside the expression that uses it. Two uses, or a name given by the author, or a use from inside a deeper loop, and it becomes a `const`.
4. **One uncollect, one loop.** Collects that read the same flow share its loop: one `for`, several pushes.
5. **Unless a collect feeds back into its own flow.** If a list gathered from a flow is used inside that same flow (each cost divided by the total cost), one loop cannot do it, because the list is not finished until the loop ends. Then there are two loops, and the second reads what the first one saved. The next section says how.
6. **Nothing unused is emitted.** Code is produced by walking back from the outputs.

Rules 4 and 5 are the same computation at every depth, so an inner flow can get a second loop inside one run of an outer loop.

## A second loop reads what the first one saved

Take "each order's share of the total cost". The total needs every cost, so a first loop has to finish before any share can be worked out, and a second loop does the shares. That second loop needs each order's cost again.

The diagram has *one* cost node per order. It is a dataflow picture: the value exists once and is used in two places. So the code works it out once, in the first loop, and the second loop reads it back:

```js
const costs = [];
for (const order of orders) {
  costs.push(order.price * order.quantity);
}
const total = sum(costs);
const result = [];
for (const cost of costs) {
  result.push(cost / total);
}
```

The way to think about it: *what if you could run a loop a second time and still see the values from the first time?* The second loop here is exactly that. It walks what the first loop saved, in the same order, so step three of the second loop sees the values of step three of the first. Nothing counts positions and nothing looks anything up.

What gets saved, and in what shape:

- **Only what the second loop needs and the first loop worked out anyway.** Nothing is saved just in case. A value only the second loop uses is worked out there, from saved values.
- **One value: a plain list of it.** If the program already collects exactly that value, that list is used and no new one is made (the example above).
- **Several values: a list of small records**, one per step, unpacked in the loop header: `savedOrders.push({ order, cost })`, then `for (const { order, cost } of savedOrders)`.
- **A flow inside the flow: the same thing one level down.** The inner loop's saved list is one of the values the outer step saves, so the saved data has the same shape as the loops that made it, and the second pair of loops walks it the same way.
- **If all the second loop needs is the element, the original list is walked again.** That list is the storage.
- **Three loops** over one flow work the same way: the third reads what the second saved.

How it is done (`src/store.ts`): before any code is written, the *program* is rewritten. The collects that have to wait are moved onto a new flow, opened from the saved list, and the rewrite repeats until no flow needs a second loop. What is left is an ordinary program, and rules 1 to 4 place it. So the two loops being *aligned* (same steps, same order) is true by construction: the second flow is an uncollect of a list the first flow collected.

Sometimes two different flows wait on each other: the loop over `xs` needs a total from the loop over `ys`, which needs a different list from the loop over `xs`. Loops are therefore scheduled one at a time: a collect is ready when every list it waits for is finished, and each round one flow gets a loop holding all its ready collects (a flow whose collects are all ready, if there is one).

## Choices worth a second look

These are decisions the code had to make that the design docs do not settle.

- **Hoisting is strict.** `post.title`, used once inside the loop over the post's tags, becomes `const title = post.title;` above that loop (see the join example). A person might well write `post.title` in place. The strict rule was chosen because it matches the diagram exactly: where a node sits says when it runs.
- **A second loop always saves, never recomputes.** Even something as cheap as `order.price` is saved if both loops use it, rather than read from the order again. The rule is the dataflow one: one node, worked out once. A cost rule ("cheap things may be done twice") could be laid on top later.
- **The saved structure is a list of records, walked by the second loop itself.** Two others were considered. Parallel lists read by a shared counter (`costs[i]`, `names[i]`) need an index, which the diagram does not have. A list of functions to call later ("the rest of this step") hides the second loop's body inside the first. The list of records is the closest to "the same steps again, with the old values in view".
- **Saved values use memory for the whole list.** That is the price of not recomputing, and it is the same price a person pays writing this by hand.
- **`within` is how nesting is stated.** The docs say one uncollect must be "identified as descending from" the other but not how. Here it is a flow wire into the uncollect, drawn as a dotted line from the parent flow. It may not be the right picture.
- **Ops are assumed pure and safe to run.** Hoisting means an op can run even when the loop it feeds runs zero times.
- **Names.** A node's `name` becomes its variable. An unnamed output takes the output's name, an element is the singular of its list (`temp` for `temps`) or `item`, a field read takes the field's name, a list is `list`, anything else is `t1`, `t2`, ...

## How it is checked

- Every example states the exact JavaScript expected and a sample run.
- `src/interpret.ts` is a second, deliberately naive implementation: it reads each output by walking back along the wires and runs a collect's loops afresh every time it is asked. It shares nothing and places nothing.
- `test/random.test.ts` builds 1000 seeded random programs and requires three things of each. Compiled code and interpreter agree. The program as rewritten for its second loops still means the same (`lower`, run through the interpreter). And no arithmetic node runs more often than its place in the diagram says, once per step of the flows it is inside, which is what catches a value being worked out twice. The sample is checked to contain nested loops, flows that need a second loop, and saved lists. (`COUNT=30000 npm test` runs more, with larger programs.)

## Layout of the code

```
src/program.ts     the encoding: node and wire types
src/build.ts       typed handles for writing programs
src/analyze.ts     flow stacks; the well-formedness checks
src/diagram.ts     program -> diagram text
src/js.ts          a small JavaScript syntax tree and printer
src/compile.ts     program -> JavaScript: where statements go
src/store.ts       gives a flow's second loop a flow of its own, over what the first loop saved
src/interpret.ts   the reference meaning
src/run.ts         load and run compiled code
src/examples.ts    the example programs
scripts/examples.ts  writes EXAMPLES.md
test/              examples, placement cases, checker messages, random programs
```
