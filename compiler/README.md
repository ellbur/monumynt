# compiler/ — programs, their diagrams, and their JavaScript

A program in the core language is a diagram: nodes joined by value wires, flow wires and case wires. This folder holds:

- an **encoding** of such a program as plain TypeScript data,
- a transform from a program to a **diagram** (drawn by [`render/`](../render/README.md)),
- a transform from a program to **JavaScript**, in two halves with a small **intermediate language** between them.

So far it covers the **iter flow** (opened from a list, collected into a list or a total), the **option flow** (one step or none; opened so far from a value that may be `null`; joined into an iter flow, it filters), **case splits** (a value split into cases and merged again), one **commute** (an option flow taken out of an iter flow: "every step had its value", a loop that stops at the first one missing), one **stop** (a flow ended on a case, with the value of that step leaving the loop and the lists of the steps before it), and pure operations on values. No threads.

[`EXAMPLES.md`](EXAMPLES.md) shows thirty-three programs, each as its diagram, in the intermediate language, and as its compiled code. It is the quickest way to see what this does.

```
npm install          # here, and once in ../render (the diagrams are drawn there)
npm test             # typecheck, then every test
npm run examples     # rewrite EXAMPLES.md and its pictures
npm run compiled     # rewrite the compiled code shown in the design docs (../plans)
```

**Compiled code in the design docs.** The docs under `plans/` show, under a figure, the JavaScript the diagram compiles to. That code is never typed in: `npm run compiled` writes it. A doc asks for it with a comment line and an empty `js` block:

````
<!-- compiled: fahrenheit -->
```js
```
````

The name is a program in [`src/figures.ts`](src/figures.ts) or an example in `src/examples.ts`. If the same doc has a ```` ```diagram fahrenheit ```` block, its text is written from the same program, so the picture and the code cannot drift apart; run `npm run diagrams` in `../render` afterwards to draw it. A test fails when a doc is out of date, and another runs every figure's program against the interpreter.

## One program, four ways

Written with the builder:

```ts
const b = new Builder('fahrenheit');
const temp = b.uncollect(b.input('temps'));
const f = b.binary('+', b.binary('/', b.binary('*', temp.el, 9), 5), 32);
const program = b.finish({ result: b.collect(temp.flow, f) });
```

As a diagram (`toDiagram(program)` gives the text; `render/` draws it):

![diagram fahrenheit](diagrams/fahrenheit.svg)

In the intermediate language (`toIL(program)` gives the data; `printIL` writes it out to read):

```
fahrenheit(temps):
  result <- loop temp in temps:
      yield result: temp * 9 / 5 + 32
  return result
```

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
| `commute` | an outer flow and an inner flow | `outside` and `inside` (two flows: the inner one, now around the other; and the outer one, now within it) |
| `stop` | a flow, and per case to stop on: a name, a case wire, and the values to take out | `flow`; `done.case`; per name: a case wire and the values, now outside the loop |
| `split` | a value to split; optionally a flow or case to split it `within` | per case: a case wire, and for a tagged split the value in that case |
| `merge` | per case of one split: its case wire and a value | `out` |

An `op` is a pure operation, described by the JavaScript it stands for: `a + b`, `fn(a, b)`, `a.name(b)`, `a.name`, `a[b]`, `[a, b]`, `{ key: a }`. One op is built in, because the compiler has to know what it does: `sum`, the total of a list of numbers (see "A sum is a running total").

There are two kinds of flow: **iter** (any number of steps) and **option** (one step or none). A flow is control, not data: it has no encoding, and a kind of flow does not come with a type of value (see "An option flow"). So an `uncollect` says how it gets a flow out of a value, and a `collect` says what it makes of the flow:

- `from: 'list'` opens a list into an iter flow; `from: 'nullable'` opens a value that may be `null` into an option flow.
- `how: 'list'` gathers an iter flow into a list; `how: 'nullable'` gives an option flow's value, or `null`.

One kind of flow can have several of each. These are the ones built. A list collect of the flow a stop hands on can also say `steps: 'before'` or `steps: 'through'`: the steps before the one that stopped the loop, or those and it (see "A stop"). A `join` has no kind of its own: two option flows make an option flow, and with an iter flow on either side the result is an iter flow.

A `split` takes one value and nothing else: the value itself says which case it is in. There are two kinds so far. A **yes/no** split has the cases `yes` and `no` (is the value true, as JavaScript's `if` takes it). A **tagged** split is for a record that names its case in a field, like `{ kind: 'circle', radius: 2 }`. See "A case split".

The builder (`src/build.ts`) is the comfortable way to write a program. It hands back typed handles, so TypeScript stops you wiring a flow where a value belongs, and a plain number or string given as an argument becomes a `const` node. Use a handle twice to share a wire.

## Which flows is a wire inside?

Before either transform, `analyze` works out the **flow stack** of every value wire: the list of flows it sits in, outermost first. An input has an empty stack. The element of an uncollect has its source's stack plus the new flow. An op's result has the deepest stack among its arguments. A collect's result steps back out of the flows it closed.

The stack is the same thing in both pictures. In the diagram it is the flow wires to the left of a value. In the code it is the loops a statement sits inside.

A case split adds to the stack as well. The value on a case's wire is inside that case, and so is whatever is worked out from it, until a merge closes the split. So a stack is really "everything this value is inside": flows and cases, outermost first. In the diagram a case is the case wire to the right of a value. In the code it is the branch of an `if` (or of `? :`) that the statement belongs to.

Programs that do not make sense are reported here, in plain words, as data (`check`) or as one thrown `ProgramError` (`analyze`, `compile`):

- **Two unrelated flows combined.** Adding an element of `xs` to an element of `ys`, when neither list was opened inside the other, is a *time-travel program*: it needs a nesting that nobody stated. The fix is to open one uncollect `within` the other's flow. (The design has the editor work this out; here it must be said.)
- **Closing the outer flow first.** Collecting the flow of rows while the value is still inside the flow of cells.
- **An output still inside a flow.** It has to be collected.
- **A join of flows that are not directly nested.**
- **A commute that is not built**: so far a commute takes one option flow out of the one iter flow it was opened in. The flow it hands back inside can be collected, and not yet joined or commuted again. (See "A commute: a loop that stops early".)
- **A stop that is not built, or does not fit**: a stop ends one iter flow on cases of its own steps. A collect beside it may only gather a value from a case if every step it gathers is sure to be in that case. The flow it hands on can be collected and stopped again, and not yet joined or commuted. (See "A stop".)
- **A collect that does not fit its flow**: a list collect on an option flow, or a nullable collect on an iter flow. (Neither is built. Nothing in the language rules them out.)
- **A value in two cases at once.** Adding a circle's radius to a square's side: no shape is both.
- **A value still inside a case** where it has to be out of it: an output, or a value collected by a flow from outside the case. It has to be merged first.
- **A merge that does not close one split exactly**: a case left out, a case twice, or arms from two different splits.
- Wiring mistakes: a missing node, a flow where a value belongs, a loop of wires.

## The diagram

`toDiagram` writes the program in `render/`'s diagram syntax, one drawn node per program node and one wire per output port. The text can be pasted into a design doc as a ```` ```diagram ```` block; `scripts/examples.ts` shows how to turn it straight into SVG. Inputs and outputs are labels on wire ends. A plain constant that feeds a single op is written into that op's label (`× 9`) instead of being drawn as a box. The transform also asks the layout to keep each flow wire to the left of the boxes inside it.

An option flow is drawn with the same two brackets as an iter flow, with "uncollect nullable" and "collect nullable" written beside them. How an option flow *should* look different from an iter flow is not settled.

A commute is `render/`'s commute node: the two flow wires cross, and each comes out on the other side of the other.

A stop is a barrier across the flow wire and the `(value, case)` pairs that stop it, labelled "stop" for one case and "first" for several ("then stop" when it stops a flow an earlier stop handed on). Each pair comes out below it, now outside the loop. A collect of the steps before or through the stop is a second barrier to its right, labelled "list before" or "list through", and the `done` case comes out of it; when nothing is gathered there, a bare "close" bar gives `done`. This follows the figures of `plans/early-termination.md`.

A split is a box that names its cases, left to right. Under it each case has its case wire, with the case's value (if it has one) just left of it. A merge is drawn as the cases' values running into one, with each case wire ending beside its value. How these *should* look is not settled; this is a first drawing that keeps the rule that a case wire sits right of its values.

## Two halves, and a language between them

Compiling a diagram is two quite different jobs.

One is about the visual language: which flows a wire is inside, whether the wiring makes sense, what a collect over a join means. The other has nothing to do with diagrams: should a slow call be made if the loop that uses it takes no steps? If a loop needs a total that the same loop produces, how many `for` loops are written, and what is carried from the first to the second?

So there is a small language in the middle, and the two jobs sit on either side of it:

- **The front end** (`src/front.ts`) writes the program in the intermediate language. It says what the program *means* and decides nothing about when anything runs. An op becomes a definition, an uncollect a loop, a collect a list the loop fills and a `yield` in the loop's body. It is about a hundred lines.
- **The back end** (`src/store.ts`, `src/compile.ts`) turns that into JavaScript. Everything about *when and where* is here, and none of it knows what a flow is.

The intermediate language is lazy: a block is a set of definitions with no order, and a definition is worked out only if something needs it. That is exactly the rule a diagram gives, because a diagram has no order of statements either. Here is "each order's share of the total cost":

```
costShares(orders):
  costs, total (sum), result <- loop order in orders:
      cost = order.price * order.quantity
      yield costs: cost
      yield total: cost
      yield result: cost / total
  return result
```

It cannot be run top to bottom: the loop uses `total`, which the same loop is still adding up. It does not have to be. It says what `result` is; working out how to get there with real loops is the back end's job, described in the sections below. [intermediate-language.md](intermediate-language.md) has the full account: the pieces, the three rules of meaning, and what is borrowed from compilers for lazy languages.

Like programs, the intermediate language is plain data (`src/il.ts`) with no text form anyone writes. It has its own interpreter (`src/il-interpret.ts`), so the two halves can be checked separately.

## How the compiler decides where statements go

The target is code a person would write, shaped like the diagram:

- an **uncollect** is a `for ... of` loop,
- a **collect** is a list declared just before the loop, and a `push` inside it,
- an **op** is an expression.

The rules, in the order they matter:

1. **A statement goes in the loops of its flow stack, and no deeper.** Something worked out from inputs alone stays outside every loop, even if its only use is inside one. Something that belongs to the outer flow stays in the outer loop body. This is what the diagram shows: the value is not to the right of the inner flow wire. (If it is costly and only the loop needs it, it also waits for the loop: see "A value runs only if it is needed".)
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
let total = 0;
for (const order of orders) {
  const cost = order.price * order.quantity;
  costs.push(cost);
  total += cost;
}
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

How it is done (`src/store.ts`): before any code is written, the function is rewritten, intermediate language in and intermediate language out. The yields that have to wait are moved into a new loop over the saved list, and the rewrite repeats until no loop needs a second one. What is left means the same and has no loop that needs its own result, and rules 1 to 4 place it. So the two loops being *aligned* (same steps, same order) is true by construction: the second loop walks a list the first loop filled. Because the result is still the intermediate language, it can be run and compared with the original (`lower(program)`; EXAMPLES.md shows it for the three examples that need it).

Sometimes two different flows wait on each other: the loop over `xs` needs a total from the loop over `ys`, which needs a different list from the loop over `xs`. Loops are therefore scheduled one at a time: a collect is ready when every list it waits for is finished, and each round one flow gets a loop holding all its ready collects (a flow whose collects are all ready, if there is one).

## A sum is a running total

Adding up a list is so common, and so cheap to do on the way past, that the compiler knows what it is. In the diagram a sum is still a box with a list wired in. In the intermediate language it is a second way for a loop to gather values: not every value in a list, but a running total.

```
teamTotals(teams):
  result <- loop team in teams:
      scores, total (sum) <- loop member in team.members:
          score = member.score
          yield scores: score
          yield total: score
      yield result: total
  return result
```

Nothing reads `scores`, so it is never built, and the loop just adds:

```js
for (const team of teams) {
  let total = 0;
  for (const member of team.members) {
    total += member.score;
  }
  result.push(total);
}
```

If the list being summed did not come from a loop (an input, say), the sum gets a loop of its own to add it up.

This also removes a wart. When `sum` was an ordinary call it counted as costly, so a total that only a second loop needed was wrapped in `if (costs.length > 0)`. That `if` guarded nothing: summing an empty list is free. A running total has no such problem. It costs one addition per step, and with no steps it costs nothing.

How a sum should *look* in the diagram is a separate question, and an open one: it belongs with collects that keep only a final value, and with state carried from one step to the next (threads). Nothing here settles that. The compiler only assumes that whatever the picture becomes, it will mean a running total.

## A value runs only if it is needed

The diagram has no order of statements. It says what feeds what, and nothing about when. So the meaning is: a node runs if something needs its value, and otherwise it does not run. Rule 1 puts a value that sits outside a flow before the loop, and that alone would break this:

```js
const rates = loadRates(region);     // a slow call
for (const order of orders) { ... rates ... }
```

With no orders, nothing needs the rates, and the call must not be made. The list says in advance whether the loop will take a step, so the code asks it:

```js
const result = [];
if (orders.length > 0) {
  const rates = loadRates(region);
  for (const order of orders) {
    result.push(order.price * (1 + rates[order.band]));
  }
}
```

How this is kept tidy:

- **One block per loop, not one per value.** Everything that only this loop needs goes in the same `if`: several calls, the cheap steps between them, even a whole other loop whose list is only used here.
- **Only costly things make a block.** A call (other than `Math.`) or a loop is costly. Arithmetic, field reads, and building lists or records are not: they cost nothing, and nobody can tell whether they ran, so `const factor = 1 + taxPercent / 100;` stays in front of its loop as before. (A JavaScript exception does not count as "telling": errors are not part of the language yet, and only its own error handling will have to be respected.)
- **Needed anyway means no waiting.** If the value is also an output, or used by something that always runs, it is worked out where rule 1 puts it.
- **The same inside a loop.** A call per post that only the post's tags need waits in `if (tags.length > 0)` inside the loop over posts.
- **All the uses in one loop are taken together.** If the rates are read in both branches of a choice in the loop (`order.taxed ? order.price * rate : order.price + rate`), or on every step and once more inside a branch, then every step reads them, and they wait in the loop's `if` like anything else. Judged one use at a time, a use inside a branch would say "maybe never", and the value would become a cell for nothing.
- **A loop never waits for loops that take the same steps.** Walking a list costs nothing when the list is empty, which is exactly when the `if` would have skipped it. So a first loop is not put inside its second loop's `if`, and the total of a list read by two loops over that same list is a plain loop in front of them.

One `if` cannot always say it. A value used by two unrelated loops, or only by a loop inside a loop, is needed under a condition no single list can answer in advance. Such a value becomes a **`once` cell**:

```js
const table = once(() => loadTable(region));
for (const name of names) { byName.push(table()[name]); }
for (const code of codes) { byCode.push(table()[code]); }
```

`table()` works the value out the first time it is asked and hands back the same value after that. `once` is a small helper, written above the function when the function uses it. This is always right, and it is the fallback, not the first choice: it is the look the `if` block exists to avoid.

**A whole loop can wait too.** Take each expense as a share of the total budget, month by month. Adding up the budgets is a loop, and its total is needed only if some month has an expense. `if (months.length > 0)` does not say that (a year of empty months needs no total), and nothing else in sight does. So the loop goes in a cell:

```js
const total = once(() => {
  let total = 0;
  for (const budget of budgets) {
    total += budget;
  }
  return total;
});
const result = [];
for (const month of months) {
  const shares = [];
  for (const expense of month) {
    shares.push(expense / total());
  }
  result.push(shares);
}
```

The cell is kept as tidy as the `if` block is, by the same rules:

- **What only the waiting loop needs waits inside the cell with it**: a call that fetches its list, another loop whose list only it reads, and an `if (list.length > 0)` for a call it needs on each step.
- **One loop, one cell.** A loop that hands back two things (a list and its total, say) is one cell returning both, read as `fromWeights().total`.
- **Only when no `if` will do.** A loop needed by one loop one level down still goes in that loop's `if` block.
- **No cell for a value that only reads a cell.** A cheap value worked out from a waiting one is written out at each use: `shares().length`, not `once(() => shares().length)`. The costly part is already remembered. (A value the program named keeps its cell, to keep the name.)

Two questions are kept apart to make this work. *When* a value is needed decides whether it waits and how. *Where* it must be written is the narrowest block holding every place that needs it, so a waiting value that reads a list sitting inside an `if` block is written in that block too, next to the list.

**A list that may not be wanted gets a loop of its own.** One `for` serves every list of its loop. That is the wrong thing when one of them takes real work and may not be wanted. Take a function that hands back each order's name and, for a gift, the order's share of the postage:

```js
function giftPostage(orders) {
  const total = once(() => {
    let total = 0;
    for (const order of orders) {
      total += courierFee(order.region);
    }
    return total;
  });
  const names = [];
  const shares = [];
  for (const order of orders) {
    names.push(order.name);
    shares.push(order.gift ? order.price / total() : 0);
  }
  return { names, shares };
}
```

The names are always wanted. The total postage is only wanted if some order is a gift, and adding it up means a `courierFee` call per order. Written as one `for`, the names and the total would be filled together, and the fees looked up for nothing when there is no gift. So the total gets a loop of its own, and that loop waits in a `once` cell like any other waiting loop.

The rule is "lazy unless sure". Sharing a `for` is the clever form. It is kept only where the compiler is sure it wastes nothing:

- the list is wanted whenever the loop runs (an output, or read on every step of a loop that takes the same steps); or
- it takes no work of its own (`names.push(order.name)` rides for free); or
- every costly thing it reads is worked out for a wanted list of the same `for` anyway; or
- its work is only done on steps where a second loop over the same steps reads it.

Anything else is split off. The loop of its own is made the same way a second loop is (see "A flow that needs its own result"): it walks the list again, or what the first loop saved when the two share a value, so nothing is worked out twice.

What is left to report: `compileDetails(program).eager` lists the nodes the compiler still works out without being sure they are wanted. It is empty for every example here, and for about 996 in 1,000 random programs. The report is cautious: across 40,000 random programs, with and without splits, it named something in 96, and the count of what actually ran found work done for nothing in one.

**Loops that were one loop go back into one `for`.** Splitting can leave more loops than are needed. In the example the shares read the total, so they were given a second loop; then the total, which may not be wanted, was given a third. That left the names and the shares in a loop each, over the same orders. Both are always wanted and neither reads the other, so they are put back together, which is the code above: one `for` for the two, and the total alone in its cell.

Two loops are put back together only when all of this holds:

- they came from one loop of the program (two loops the program drew over one list stay two loops, as in the diagram);
- they are in one block and walk the same list;
- neither reads, however indirectly, a list the other fills;
- nothing would then be worked out that is not sure to be wanted. The check is the same report as before: `eager` must not grow.

This is the same rule again, lazy unless sure. In the random programs nearly every pair that could be put together is turned down, and for a good reason: one reads the other's list (that is why it was split), or one of them is the total that was split off on purpose.

What it does not do: a loop over a list the compiler saved is not folded back into the loop that fills that list. Usually it cannot be (a total in between reads the saved list, as in `giftShares` below), but where it could, the two stay apart.

**An `if` instead of a cell, more often? No.** A cell is always right but wordy; an `if` is plain but only right when the code can tell in advance, cheaply, whether anything will ask. More such cases could be found (for the budgets: `if (months.some((month) => month.length > 0))`), and it was decided not to chase them: a total like this usually feeds a result that waits in a cell itself, so the `if` would rarely make the code plainer. The reasoning is the first entry under open questions in [intermediate-language.md](intermediate-language.md).

## A case split

Take a list of shapes, each a square or a rectangle, and their areas. A shape says which it is in its `kind`. In the diagram the shape goes into a split, and two pairs of wires come out: the shape known to be a square, with the square case's wire beside it, and the same for a rectangle. The side is read from the square's wire and the width and height from the rectangle's. A merge takes one value per case and hands on whichever belongs to the case that came up.

**The diagram has no test in it.** The split says how a value shows its case (`how` in the data): a tagged record names it in a field. Nothing is wired in to decide. The tests are written only when the JavaScript is written, by the back end.

```js
for (const shape of shapes) {
  let area;
  if (shape.kind === 'square') {
    area = shape.side ** 2;
  } else if (shape.kind === 'rect') {
    area = shape.width * shape.height;
  } else {
    throw new Error(`unknown kind: ${shape.kind}`);
  }
  result.push(area);
}
```

**A tag that is none of the cases stops the program.** The diagram says a shape is a square or a rectangle. Nothing yet checks that the data agrees, so the compiled code does not take it on trust: every case is tested, and the `else` throws (decided 2026-12-15). The check is only a safety net, though. When the compiler decides what must run and when, it assumes the error never happens: a split nobody needs is not run just to check its tag, and the check may come earlier or later than a reader of the diagram might guess.

**A case's value is the same value.** The shape on the square's wire is the same record, so in JavaScript it is the same variable. What the wire adds is knowledge, and the compiler uses it for one thing: whatever is read from that wire is never worked out outside its case. `shape.side` is cheap, and cheap things normally do not wait, but this one must: reading `shape.centre.x` of something with no centre does not give a wrong number, it stops the program. This holds however far inside loops the read is used.

**Only the case that came up is needed.** This is the same rule as everywhere else (a node runs only if its value is needed), and a merge needs one case's value. So a slow lookup wired only into the yes case's value does not run for a no.

There are two ways to write a split, and the compiler picks per split.

**As an expression, `test ? a : b`,** for a yes/no split when each case's value can be written in place. A costly call used once in one case goes right inside: `order.rush ? fetchFee(order.id) : 0`.

**As an `if` statement,** when a case needs statements of its own: a value used twice there (so it needs a name), or a loop. Also when the split has more than one merge, and whenever it is of a tagged record: with a test per case and the `else` for an unknown tag there are at least three ways out, and an `if` chain reads better than a chain of `? :`. (Where a tagged split cannot be a statement, for the reasons below, it is still an expression, and ends in a call that throws: `shape.kind === 'ring' ? a : shape.kind === 'dot' ? b : unknownCase('kind', shape.kind)`.)

```js
let tax;
if (order.taxed) {
  const rates = loadRates(order.region);
  tax = order.price * rates.standard + order.shipping * rates.reduced;
} else {
  tax = 0;
}
```

The rules that keep this right and tidy:

- **One split, one `if`.** Every merge of the same split is settled by the same statement, as every collect of a flow shares one `for`.
- **Only when the merges are needed together.** One `if` settles all of them or none. If one merge is needed every time and another only now and then, an `if` would work the second out for nothing, so they stay expressions. The same if one merge needs another's result, which one statement could not give it.
- **Needed in every case means needed whenever the choice is.** A value used by all the cases is worked out before the `if`, once, like anything else.
- **What only one case needs is written in that case's block**: calls, loops, the cheap steps between them. A loop in a case is an ordinary `for` in that block.
- **Where no block can say it, a `once` cell.** A costly value that one case needs, where the split is inside a loop and the value is outside it, waits in a cell and is read inside the choice: `member ? price * rate() : price`. The same fallback as for loops.

**A second loop that needs what one case worked out.** Take parcels: a courier parcel has a fee that is costly to look up, a pickup parcel costs nothing, and the result is each parcel's share of the total. The total needs every fee, so a first loop has to finish before any share is known, and a second loop works out the shares. That second loop needs each courier fee again, and only courier parcels have one. So the first loop cannot save "the fee" on every step. It saves a small record per step that says which case the step was in and holds what that case worked out:

```js
function feeShares(parcels) {
  let total = 0;
  const savedParcels = [];
  for (const parcel of parcels) {
    let cost;
    let savedParcel;
    if (parcel.kind === 'courier') {
      const fee = courierFee(parcel.region);
      cost = fee;
      savedParcel = { kind: 'courier', fee };
    } else if (parcel.kind === 'pickup') {
      cost = 0;
      savedParcel = { kind: 'pickup' };
    } else {
      throw new Error(`unknown kind: ${parcel.kind}`);
    }
    total += cost;
    savedParcels.push(savedParcel);
  }
  const result = [];
  for (const savedParcel of savedParcels) {
    result.push(savedParcel.kind === 'courier' ? savedParcel.fee / total : 0);
  }
  return result;
}
```

Each fee is looked up once. The second loop asks the saved record which case it is, not the parcel, so the two can never disagree, and it needs no check for an unknown tag: the compiler wrote every record itself.

- **A yes/no split** has no tag to copy, so the record holds the tested value under its own name: `{ rush, fee }` when it was a yes, `{ rush }` when not, read back as `savedOrder.rush ? savedOrder.fee / total : 0`.
- **Records nest the way the program does.** A loop inside a case saves its list in that case's record (`{ kind: 'path', lengths }`). A split inside a case saves its record inside the outer one.
- **One record per step.** Values every step works out go in the same record, in every case, so the first loop still pushes one thing.
**A value nobody is sure to want is held, not worked out.** Say a rush order pays a fee on top of its price, and the result is each order's share of all costs: the price's share, or for a gift the share the fee would be. The first loop needs an order's fee only for rush orders, and the second loop needs it only for gifts. Nothing says any one order's fee will be wanted at all. So the step saves the fee *without working it out*, as a `once` cell, and both loops ask the same cell:

```js
function giftShares(orders) {
  let total = 0;
  const savedOrders = [];
  for (const order of orders) {
    const fee = once(() => fetchFee(order.id));
    const cost = order.rush ? order.price + fee() : order.price;
    total += cost;
    savedOrders.push({ order, fee });
  }
  const result = [];
  for (const { order, fee } of savedOrders) {
    result.push((order.gift ? fee() : order.price) / total);
  }
  return result;
}
```

Whichever loop asks first works the fee out, the other gets the same value, and a fee nobody asks for is never fetched. This is what a lazy language such as Haskell does with every value; here it is the fallback, used only where the plain forms cannot be exact.

**Every saved value starts out held, and the hold comes off wherever it changes nothing.** Saving a value as it is works it out, on every step of the first loop. That is only right if something was going to work it out anyway. So the compiler begins by holding everything it saves, then takes the hold off again where the value is worked out regardless:

- nothing costly goes into it (holding `price + 1` saves nothing); or
- the first loop needs it for itself on every step it is saved in; or
- the second loop asks for it on every such step, and runs whenever the first does; or
- the code as it stands works it out on every such step all the same (a total that is itself always wanted, in the same `for`, adds it up regardless).

Change the example so that the second loop needs every order's fee, and the third rule applies. The cell is gone, and the first loop simply fetches each fee:

```js
function outside(orders) {
  let total = 0;
  const fees = [];
  for (const order of orders) {
    const fee = fetchFee(order.id);
    const cost = order.rush ? order.price + fee : order.price;
    total += cost;
    fees.push(fee);
  }
  const result = [];
  for (const fee of fees) {
    result.push(fee / total);
  }
  return result;
}
```

So a `once` cell around a saved value always means the same thing: this may never be run. The saved records above (`{ kind: 'courier', fee }`) are what is left when the hold comes off a value one case worked out.

Some values are held for a second reason: no record could carry them even if they were worked out. A value needed in two cases of three, or one that sits outside an inner loop and is needed only in a case inside it (the cell is saved with the outer step).

In the intermediate language this is two small pieces: `hold(fee)` is the fee, not worked out yet, and `ask(held)` is its value, worked out the first time anyone asks. One rule goes with it: when a held value is asked for, everything it reads is worked out too, in the first loop's step. So if the second loop needs one of those for itself, that one is held as well.

**A total nobody is sure to want leaves the first loop.** The first loop has to run, to save values. A total that rides along in it would then be added up even when no step of the second loop reads it, and so would every costly value that goes into it. It is split off like any other list that may not be wanted (see "A list that may not be wanted gets a loop of its own"), and the first loop is left only saving:

```js
function giftShares(orders) {
  const savedOrders = [];
  for (const order of orders) {
    const fee = once(() => fetchFee(order.id));
    savedOrders.push({ order, fee });
  }
  const total = once(() => {
    let total = 0;
    for (const { order, fee } of savedOrders) {
      total += order.rush ? order.price + fee() : order.price;
    }
    return total;
  });
  const result = [];
  for (const { order, fee } of savedOrders) {
    result.push(order.gift ? fee() / total() : 0);
  }
  return result;
}
```

Here only a gift reads the total. With no gift among the orders nothing is fetched and nothing added up.

**What is not handled yet.** A *list* is still worked out a second time in one shape: an inner loop whose list both loops need, where no step of the first loop is sure to make it. Lists are not held yet. The answer is right; the work is done twice. The compiler knows and says so: `compileDetails(program).twice` lists the nodes. It was 2 in 20,000 random programs with splits, and 84 in 20,000 programs built to have a split inside a flow that needs its own result.

Work done for nothing is now rare. In those same 20,000 hard programs the compiler names something it is not sure about in 7,200, and the count of what actually ran finds real waste in 15 of them (before lists that may not be wanted got loops of their own, it was about 1,700). What the compiler names is a saved list every time: it could not show that everything the first loop worked out, to save, is then read. That report is cautious, not sharp.

A case wire can stop a flow: see "A stop: a flow ended on a case". Not built: a "may be missing" kind of split. The option flow (next section) now covers a value that may be missing; whether a split kind is wanted as well waits for a look at how cases and the option flow meet.

## An option flow

An option flow takes one step or none. It is what something that can fail gives: a lookup that may find nothing, an order that may have no coupon. Whatever is wired inside the flow only happens if the step is taken.

**A flow is control, not data** (decided 2026-12-17). There is no option *type* behind an option flow, and no option value has to exist anywhere. The picture to have in mind is a function that can fail, with two output ports: an option flow, and the value. The caller wires the value on and closes the flow in whichever way suits. None of that needs an encoding for "an option": an uncollect and a collect together are a rule for building the code between them, here an `if`. (This is not a rule against ever having an option value or a standard encoding. They are just not needed to have the flow.)

The same goes for the iter flow. A list is one thing an iter flow can be opened from and collected into, not what the flow is. A stream would be another opener of the same flow, and "only the last result" another collect.

What is built is what a JavaScript value needs. A **nullable uncollect** opens a value that may be `null` into an option flow and the value known to be there. A **nullable collect** closes the flow into one value: the result, or `null`.

```js
function couponLine(order) {
  const coupon = order.coupon;
  return coupon != null ? coupon.code + ': -' + coupon.amount : null;
}
```

The point of making it a *flow* is the join. Each person's email, opened as an option flow inside the iter flow of people and joined with it, is one flow that takes a step only for a person who has an email. One collect then gathers just those. That is filtering, and no filter node was needed:

```js
function replyTo(people) {
  const addresses = [];
  for (const person of people) {
    const email = person.email;
    if (email != null) {
      addresses.push(email.toLowerCase());
    }
  }
  return addresses;
}
```

What the pieces mean:

- **Missing**, to the nullable uncollect, is JavaScript's `null` or `undefined`. Everything else is there, `0`, `''` and `false` included. The test is `!= null`.
- **The nullable collect** gives the collected value if the flow took its step, and `null` if not. If the value collected is itself `null`, the two look the same afterwards. That is what this one collect does, and it says nothing about option flows in general.
- **A join** of an iter flow with an option flow inside it is an iter flow that skips the steps where the value was missing (the filter above). An option flow with an iter flow inside it is an iter flow too: no steps at all when the value is missing, so the collected list is empty. Two option flows are an option flow that takes its step only when both values are there.
- Closing the option flow with a nullable collect *without* joining keeps the gap: a list collected from those results has a `null` where the value was missing.

**In the intermediate language an option flow is a loop** that takes one step at most: `loop coupon in maybe order.coupon:`. Nothing else is new there except a third kind of fill, `maybe`: the one value yielded, or `null`. The filter is a list loop with such a loop inside it and a yield to the outer loop's list, which is how any join is written. So the back end already knew what to do with nearly all of it.

**The back end writes such a loop as an `if`**, and it knows three things about it that are not true of a `for`:

- The entry of the loop is the very value that was tested. So there is one variable for both (`coupon` above), named after the element if the program named that.
- When all the step does is settle the loop's results, the `if` is written as `? :`, one per result. A result with no name of its own that is used once is written at that use, like any expression.
- Asking whether a value is there is no work. An option flow with nothing costly in it never waits: it is written where it stands, like arithmetic. One with a call in it waits exactly as a loop does, in the `if` block of the one loop that reads it, or in a `once` cell:

```js
function couponPrices(coupon, orders) {
  const prices = [];
  if (orders.length > 0) {
    const rate = coupon != null ? couponRate(coupon.code) : null;
    const factor = 1 - (rate ?? 0);
    for (const order of orders) {
      prices.push(order.price * factor);
    }
  }
  return prices;
}
```

**A second pass** over an option flow (a result of the flow read back inside it, or a result that may not be wanted and so gets a pass of its own) reads what the first pass saved, as for a list. Only it is not a list: the first pass saves one record or nothing, and the second pass is an `if` on that record.

```js
  let savedUser = null;
  if (user != null) {
    const profile = fetchProfile(user);
    name = profile.name;
    savedUser = { profile };
  }
  ...
    badge = savedUser != null ? renderBadge(savedUser.profile) : null;
```

**Rough spots.** When a *filter* needs a second pass, the first loop saves every step's value, there or not, and the second loop asks again whether each is there. Saving only the ones that are there would read better (see the last example in EXAMPLES.md). Two option flows one inside the other are two nested `if`s even when nothing stands between them; `a != null && b != null` is not written. Nor does the compiler write `?.` or `??` of its own accord (the `??` in `couponPrices` above is an op the program used).

**Wanted, not built** (2026-12-17):

- **More ways to close an option flow.** There is no one collect that belongs to a flow. Beside the nullable collect and the join: a collect that takes a default value (the same as turning the flow into cases and merging), and, if the language gets an option value one day, a collect that makes one.
- **A case turned into an option flow**, and **a filter straight from a case** (the first, married to a join). Both need wires to cross in the drawing: a case wire sits right of what is in its case, a flow wire left of what is in its flow. Today a test such as "the order's total is over 100" becomes an option flow by merging to a value that is `null` in the `no` case and opening that, which works but is roundabout:

```js
    const kept = order.total > 100 ? order : null;
    if (kept != null) {
      names.push(kept.name);
    }
```

- **Calls with a flow output port**: the function that can fail, above. Today only an uncollect opens a flow; an uncollect would then be the built-in one.
- **Other openers and collects of the iter flow**: a stream, only the last result.

## A commute: a loop that stops early

A quote is the price of every item, and there is no quote if any item has no price:

```js
function priceList(items) {
  let complete = true;
  const prices = [];
  for (const item of items) {
    const price = item.price;
    if (price == null) {
      complete = false;
      break;
    }
    prices.push(price);
  }
  return complete ? prices : null;
}
```

In the diagram each item's price is opened into an option flow, inside the iter flow of the items. A join of those two flows would be a filter. A **commute** turns them inside out instead: the option flow comes out *around* the iter flow. That one option flow takes its step only if the inner one took its step on every step of the loop. Inside it, the iter flow is the same loop as before, and it is collected in the usual way. Closing the option flow then gives the list of prices, or `null`.

One commute is built: an option flow taken out of the iter flow it was opened in (built 2026-12-17). It is the simplest way a loop can stop early, and it was chosen to go first for that reason.

**The stop is never said. It follows from "only if needed".** Nothing in the diagram says "stop here". The outer option flow needs to know whether every step had its value. The first step without one settles that, and nothing asks about the steps after it. Both interpreters do exactly this, and the compiled code has to match: a costly test (`parseNumber(text)`) is not run on any item after the first that fails.

**In the intermediate language** it is three small things, none of them about flows:

```
priceList(items):
  complete (every), prices <- loop item in items:
      price = item.price
      yield complete: price != null
      loop price in maybe price:
          yield prices: price
  quote (maybe) <- loop when complete:
      yield quote: prices
  return quote
```

- An **`every`** fill is true if every value yielded to it was true. It is asked in order and no further than the first that is not.
- **`x != null`** as a value of its own: "is it there".
- **`loop when complete:`** takes one step if `complete` is true, and none if not. It is the option flow that came out.

The list of prices is the filter's list, written just as a join writes it. What makes it the commute's list is where it is read: only inside `loop when complete`, where nothing was left out.

**The back end writes the `break`.** An `every` fill is `let complete = true;` and, as the first thing in the loop's body, `if (price == null) { complete = false; break; }`. The `break` is allowed when everything else that `for` fills is read only where `complete` stayed true. A list cut short is then a list nobody reads. After the test the value is known to be there, so `prices.push(price)` needs no `if` of its own.

**A loop that breaks never shares a `for` with one that has to finish.** The commute does not use the iter flow up. Its wire is still there and can be collected as it was, beside the commute. That collect needs every step, so it gets a loop of its own:

```js
function stockReport(items) {
  const names = [];
  for (const item of items) {
    names.push(item.name);
  }
  let priced = true;
  let total = 0;
  for (const item of items) {
    const price = item.price;
    if (price == null) {
      priced = false;
      break;
    }
    total += price;
  }
  const total2 = priced ? total : null;
  return { names, total: total2 };
}
```

Four ways to write this were on the table: one loop with an `if` around the part that stops, a loop that breaks and a second loop that picks up where it left off, one loop that builds a list for a second loop, or a lazy stream. What is built is the plainest: two loops over the same list, one that runs to the end and one that may stop. It reuses what the back end already had for a list that cannot ride along in another's `for`.

**Costly work inside waits until the answer is known** (the user's ruling, 2026-12-17: "we need to go with the faithful one"). Each parcel's courier fee is a call, and the fees are only wanted if every parcel has a region. Should the fees be looked up as the loop goes, and thrown away if a later parcel has no region? The diagram cannot say: the commute is drawn beside the values, so neither comes first. An option flow is explicit, so the program may well expect a missing value. So the rule that a node runs only if it is needed decides, and no fee is needed unless every parcel has a region:

```js
function deliveryQuote(parcels) {
  let complete = true;
  const regions = [];
  for (const parcel of parcels) {
    const region = parcel.region;
    if (region == null) {
      complete = false;
      break;
    }
    regions.push(region);
  }
  let quote = null;
  if (complete) {
    const fees = [];
    for (const region of regions) {
      fees.push(courierFee(region));
    }
    quote = fees;
  }
  return quote;
}
```

The first loop only tests, and saves what it saw. The second loop, inside `if (complete)`, does the work. This is the same machinery as a list that may not be wanted: the fees take work of their own and may not be wanted when the loop runs, so they get a loop of their own, and that loop waits. Cheap work (a field read, arithmetic, a `push`) stays in the loop that breaks, as in `priceList`.

**What comes out is an option flow like any other.** Joined into a loop around it, it is a filter: keep the rows with no cell missing.

```js
  for (const row of rows) {
    let complete = true;
    const cells = [];
    for (const cell of row) {
      if (cell == null) {
        complete = false;
        break;
      }
      cells.push(cell);
    }
    if (complete) {
      full.push(cells);
    }
  }
```

Or it can be commuted out again, of the loop around it: "every row is complete". Then one gap anywhere stops both loops (`wholeTable` in EXAMPLES.md). Collected with a nullable collect inside the outer loop, each row gets its own answer, the cells or `null`.

**Rough spots** (tidiness, not correctness):

- `return null` from inside the loop is not written; the flag and the `break` always are. A person would often write the early `return`. It is the same question as whether a merge should pull the code after it into its branches.
- A costly value from outside the loop that only the waiting work reads sits in a `once` cell (`const rate = once(() => loadRate())`), though it could be written inside the `if (complete)` block, before the second loop.
- When the loop that stops walks records another loop saved, it can ask again whether a value is there that the other loop already tested.
- Several commutes of one loop that share a costly value get a first loop that only saves, and a loop each that may stop. A shared value is saved as a `once` cell, so nothing is worked out for a step no loop reaches. The result of an *inner loop* cannot be saved that way yet: it is worked out on every step, which can be work for nothing, and the compiler says so (`compileDetails(program).eager`).

**Not built**, and refused with a message that says so:

- Joining the flow that the commute moved inside, or commuting it again. (Commuting the flow that came *out*, out of a loop around it, is built.) The design's election rule already says that a second shortening commute of a shortened flow must not be allowed without saying how the two stops combine. Two separate commutes of the same flow wire are fine: each is its own loop, and each stops at its own first gap.
- Using a value from inside the outer option flow (the total of the prices, say) back on each step of the loop. That is the loop needing its own result, through the commute. Collecting first and opening the list again works today.
- Every other commute: an iter flow out of an iter flow, an option flow out of an option flow, a case out of a flow.

## A stop: a flow ended on a case

*The problem, in plain terms.* Read tokens up to the first line break or the first invalid token, and keep the characters before it. A person writes a `for` with two `if … break`s and a `push` after them. In the diagram the token is split into its cases, and a **stop** takes the flow wire with the two cases that end it. Below the stop, each of those cases means "the loop stopped on this", and a new case, `done`, means it ran to its end. (Design: `plans/early-termination.md`. Built 2026-12-20.)

```
firstBreakOrInvalid(tokens):
  stopped (first), characters (before stopped) <- loop token in tokens:
      yield stopped: choose(token, break: { kind: 'break', token: (token as break) }, invalid: { kind: 'invalid', token: (token as invalid) }, character: null)
      yield characters: choose(token, break: null, invalid: null, character: (token as character).text)
  token2 = (stopped as break).token
  ended = choose(stopped, break: 'break', invalid: 'invalid: ' + (stopped as invalid).token.text, done: 'complete')
  return { ended, characters }
```

```js
function firstBreakOrInvalid(tokens) {
  let stopped = { kind: 'done' };
  const characters = [];
  for (const token of tokens) {
    if (token.kind === 'break') {
      stopped = { kind: 'break', token };
      break;
    } else if (token.kind === 'invalid') {
      stopped = { kind: 'invalid', token };
      break;
    } else if (token.kind !== 'character') {
      throw new Error(`unknown kind: ${token.kind}`);
    }
    characters.push(token.text);
  }
  let ended;
  if (stopped.kind === 'break') {
    ended = 'break';
  } else if (stopped.kind === 'invalid') {
    ended = 'invalid: ' + stopped.token.text;
  } else {
    ended = 'complete';
  }
  return { ended, characters };
}
```

A stop has no flow kind of its own and makes no option flow. It is written with the builder as `b.stop(flow, { break: [kind.break.case, kind.break.value], … })`, and gives back `flow`, `done`, and `on.break.case` / `on.break.values`.

**What leaves the loop is a small record.** In the intermediate language the stop is one new kind of fill, `first`: the first value yielded to it that is not `null`, asked in order and no further. Each step yields a record naming the case it stopped on, with the values that leave, or `null` to go on. If no step stops, the fill is `{ kind: 'done' }`. Below the loop the record is read like any tagged value: `stopped as break`, and a `choose` over its cases with no check for an unknown tag, since the compiler made it. So the back end learns nothing about flows: it sees a fill that lets a `for` leave early, and a split.

**The lists beside a stop** are two more kinds of fill, `before` and `through`, each tied to its `first` fill. They share its `for`: a `through` push is written before the tests that leave, a `before` push after them. An ordinary collect of the flow the stop hands on is a `before` list that is only read in the `done` case.

**Which values a list may gather.** A step that goes on is in none of the stopping cases. So "before" (and the ordinary collect) may read a value from a case when every other case of that split stops the loop: the text of a character, when both `break` and `invalid` stop. "Through" also gathers the step that stopped, so it may only read what every step has. The checker says which case is in the way otherwise.

**Several cases on one stop** are asked in the order they are written: on a step that is in two of them (two separate tests, both true), the first wins. Cases of one split cannot both hold.

**A value that leaves is worked out only if it is read.** The record is built on the step that stops, and something costly in it would be work for nothing if the code below only asks *whether* the loop stopped. So the front end holds such a value (`hold`, a `once` cell), and the back end takes the hold off wherever the value is sure to be read when the loop stops on that case.

**The step that stops does not need what the prefix needs.** A value read only by a "list before" is worked out after the tests that leave. A choice read only there gets an `if` of its own after them, unless that would save nothing. A value read both by something that leaves and by the prefix waits in a `once` cell.

**A loop that stops never shares a `for` with one that has to finish**, as with a commute. A plain collect of the same flow wire beside a stop is a second loop. Two separate stops of one flow wire are two loops, each leaving at its own place. A stop on the flow another stop hands on (a series) is two loops as well, the second one run only if the first was done: the second stop never speaks for a step the first one did not let through.

**A stop inside a stop.** An inner stop's case (a bad line in this file) is a case of the outer step, so an outer stop can take it beside its own cases (an unreadable file): the first problem in file order (`firstProblem` in EXAMPLES.md).

**Known rough spots** (tidiness, not correctness):

- The record and the `break` are always written. A person would often `return` from inside the loop, or keep the value in a plain variable.
- `let stopped = { kind: 'done' }` is written even when nothing reads how the loop ended (only a prefix list is used).
- A costly list of the steps before a stop that may not be wanted gets a first loop that saves the plain values up to the stop, and a second loop over those. Walking the original list again with the same tests might read better.
- A stop that takes an inner stop's case passes the inner list on through a temporary or two (`t2`, `t5` in `firstProblem`).
- When both arms of a yes/no split stop, the push after them can never run and is written all the same.
- A loop that needs its own result and has a stop in it can save its values as `once` cells where plain values would do, and may report a saved list as `eager`.

**Not built**, and refused with a message that says so:

- A join or a commute of the flow a stop hands on, a stop of the flow a commute moved inside, and a stop of two joined flows.
- Using what a stop hands on (the value that left, or `done`) back in a step of the flow it stopped.
- `last` and `sum` as ways of gathering beside a stop (a `sum` of a "list before" works, as a list and then a total).
- The barrier commute of error flows in `plans/early-termination.md`: an option flow has nothing on its failing side to take out. The file example is written with stops instead.

## Choices worth a second look

These are decisions the code had to make that the design docs do not settle.

- **Hoisting is strict.** `post.title`, used once inside the loop over the post's tags, becomes `const title = post.title;` above that loop (see the join example). A person might well write `post.title` in place. The strict rule was chosen because it matches the diagram exactly: where a node sits says when it runs.
- **A second loop always saves, never recomputes.** Even something as cheap as `order.price` is saved if both loops use it, rather than read from the order again. The rule is the dataflow one: one node, worked out once. A cost rule ("cheap things may be done twice") could be laid on top later.
- **The saved structure is a list of records, walked by the second loop itself.** Two others were considered. Parallel lists read by a shared counter (`costs[i]`, `names[i]`) need an index, which the diagram does not have. A list of functions to call later ("the rest of this step") hides the second loop's body inside the first. The list of records is the closest to "the same steps again, with the old values in view".
- **Saved values use memory for the whole list.** That is the price of not recomputing, and it is the same price a person pays writing this by hand.
- **`within` is how nesting is stated.** The docs say one uncollect must be "identified as descending from" the other but not how. Here it is a flow wire into the uncollect, drawn as a dotted line from the parent flow. It may not be the right picture.
- **Which ops are costly is a fixed guess.** Calls and method calls are, except `Math.` functions; nothing else is. A program cannot yet say "this call is cheap" or "this field read is slow".
- **`sum` is the one op the compiler understands.** It is marked in the program as a built-in op rather than a call, which is a stopgap: the diagram does not yet have a way to draw "keep a running total", so a box is used. Other things that walk a list (a maximum, a count, a `join`) are still opaque calls, and still wait in an `if` they may not need.
- **"The same steps" is only seen in the simple case.** Two loops over one list, or a loop over a list that another loop filled one entry per step. A pair of nested loops that takes the same steps as another pair is not recognised.
- **Values are splittable as they are.** The old compiler wired an explicit test into every split. Here the value itself carries its case, as in ML or Haskell, and the test appears only in the JavaScript. JavaScript has no values like that built in, so `how` has to say how the case shows: by being true or not, or by a tag field. A third kind, "may be missing", would be the option flow said as a split; it is not built, and may not be wanted now that the flow is.
- **The nullable uncollect and collect take JavaScript as it is: missing is `null` or `undefined`, and nothing wraps a value that is there.** That is how JavaScript code carries "may be missing", and it means opening one costs nothing. The price is in the collect: a value that is there and is itself `null` cannot be told from a step not taken. That is a property of this one collect and not of the option flow, which has no encoding to nest. (An earlier version of this note said "an option of an option is just an option". That took an encoding for the language; corrected 2026-12-17.) A nullable collect that got nothing gives `null`, never `undefined`.
- **An option flow is a loop to the compiler, not a kind of split.** It could have been a split with a "there" case and a "missing" case, which would have reused the `? :` and `if`/`else` already there. But a filter is an iter flow that *skips steps*, and a case cannot say that; a loop that takes no step can. So the loop it is, and the `? :` is how the back end writes the simplest ones. (This is about the compiler only. In the language the option flow is a kind of its own, not an iter flow of one step: a port that gives an option flow says "this can fail", and an iter flow does not say that.)
- **A case's value is the whole record,** not a payload taken out of it. `{ kind: 'circle', radius: 2 }` on the circle wire is still that record, read with `.radius`. That is how tagged records are used in JavaScript, and it means entering a case costs nothing.
- **A value with a tag no case names stops the program,** in the compiled code (`throw new Error(...)` in the `else`) as in the interpreter. Types could rule this out one day; until they do it is checked. It is the one error the compiler writes itself, and like JavaScript's own errors it does not count as something that must happen at a set time: placement assumes it never does.
- **An `if` chain, not a `switch`,** for a tagged record. A `switch` on the tag with a `default` that throws would say the same and is common JavaScript; it was not built, to keep one statement form for both kinds of split.
- **A merge settles a variable; it does not move the rest of the code into the branches.** `let cost; if (...) { cost = a; } else { cost = b; }` and then the use of `cost`, not the use repeated in each branch, and not a `return` in each branch. Closest to the diagram, where the merge is one node with one wire out.
- **`within` on a split, as on an uncollect.** Splitting a value from outside a loop, per step of the loop, has to be stated: the split is opened `within` the loop's flow. Likewise a list opened inside a case.
- **Names.** A node's `name` becomes its variable. An unnamed output takes the output's name, an element is the singular of its list (`temp` for `temps`) or `item`, a value gathered into a list takes the singular too (`cost` for `costs`, unless a loop over that list already has it), a field read takes the field's name, a list is `list`, a running total is `total`, anything else is `t1`, `t2`, ...

## How it is checked

- Every example states the exact JavaScript expected and a sample run.
- `src/interpret.ts` is a second, deliberately naive implementation: it reads each output by walking back along the wires and runs a collect's loops afresh every time it is asked. It shares nothing and places nothing.
- `src/il-interpret.ts` is the meaning of the intermediate language, also written the obvious way. It checks each half on its own: the front end is right if the two interpreters agree (same results, and the same steps asked of the same nodes), and the back end's rewrite is right if the function means the same before and after.
- `test/random.test.ts` builds 1000 seeded random programs and requires four things of each. The intermediate language means what the diagram means. Compiled code and interpreter agree. The function as rewritten for its second loops still means the same (`lower`, run through the intermediate language's interpreter). And each node runs exactly when it is needed: every arithmetic node is turned into a counting call, the interpreter (which only works a value out when asked) reports the steps in which each one is needed, and the compiled code must run each exactly that many times. That one count catches a value worked out twice, and a value worked out when nothing needed it. Where the compiler reports `eager` nodes the exact count is not required, only "never more than once per step". The inputs include an empty list. The sample is checked to contain nested loops, second loops, saved lists, `if` blocks and `once` cells, and to be mostly exact. (`COUNT=20000 npm test` runs more, with larger programs.)
- A second set of 1000 random programs has case splits in it: yes/no splits of numbers, tagged splits of records, field reads, merges, and lists opened inside cases. The same four things are required. The records are made so that reading a case's value outside its case would stop the program, not just waste work. Where the compiler reports `twice` nodes, "never more than once per step" is not required of that program.
- A third set of 1000 is built to have a split inside a flow that needs its own result, the shape where a case's values are saved in a record. The general sets reach that shape in fewer than one program in a thousand, which is too few to trust. The same four things are required, and the sample is checked to contain saved records, most of them without anything worked out twice.
- Three more sets of 1000 are the same three kinds of program with option flows added: values that may be missing (some there, some not), option flows opened inside iter flows and inside each other, joins both ways round, and the feedback shape over an option flow. The same four things are required of each.
- Three more sets of 1000 add commutes to the same three kinds of program: an option flow taken out of the iter flow it was opened in, collected through the commute, beside collects of the flow as it was, joined or commuted again into a loop around it, and under the feedback shape. The same four things are required, and the sample is checked to contain loops that leave early.
- Three more sets of 1000 add stops: a flow ended on one or more cases (cases of one split, and separate tests that can tie), values leaving with each, lists before and through the stop, ordinary collects in the `done` case, merges over the ways out, stops in series, beside option flows and commutes, and under the feedback shape. The same four things are required, and the sample is checked to contain programs whose result depends on a stop.
- `test/cases.test.ts` fixes the JavaScript for the shapes of case split the examples do not show, and counts the costly calls each one makes. `test/options.test.ts` does the same for option flows, `test/commute.test.ts` for commutes, and `test/stops.test.ts` for stops.

## Layout of the code

```
The diagram side:
src/program.ts     the encoding: node and wire types
src/build.ts       typed handles for writing programs
src/analyze.ts     which flows and cases each wire is inside; the well-formedness checks
src/diagram.ts     program -> diagram text
src/interpret.ts   the reference meaning of a program
src/front.ts       program -> intermediate language (the front end)

The middle:
src/ops.ts         the ops on plain values, and how a value shows its case; shared by both sides
src/il.ts          the intermediate language as data
src/il-interpret.ts  its meaning
src/il-print.ts    writes it out to read

The back end (knows nothing about flows):
src/store.ts       gives a loop that needs its own result a second loop, over what the first one saved
src/compile.ts     intermediate language -> JavaScript: when things run and where statements go
src/names.ts       variable names
src/js.ts          a small JavaScript syntax tree and printer

src/pipeline.ts    the two halves joined: compile(program)
src/run.ts         load and run compiled code
src/examples.ts    the example programs
src/figures.ts     the programs shown in the design docs, beyond the examples
scripts/examples.ts  writes EXAMPLES.md
scripts/compiled.ts  writes the compiled code (and matching diagrams) into plans/*.md
test/              examples, the intermediate language, placement cases, case splits, option flows, commutes, stops, checker messages, random programs
```
