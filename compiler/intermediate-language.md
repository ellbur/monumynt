# An intermediate language for the compiler

**Status: built (2026-12-15).** This page began as a proposal and is now the record of what was built and why. The compiler goes diagram → intermediate language → JavaScript, and the two halves know nothing about each other.

The notation below is only for reading. Like programs, the intermediate language is plain TypeScript data (`src/il.ts`) with no text form anyone writes; `src/il-print.ts` writes it out, and every listing on this page is its output. [EXAMPLES.md](EXAMPLES.md) shows all fourteen example programs this way.

## The problem, in plain terms

A compiler that goes from the diagram straight to JavaScript does two quite different jobs at once.

One job is about the visual language: which flows a wire is inside, whether the wiring makes sense, what a collect over a join means.

The other job has nothing to do with diagrams. Take this:

```js
const rates = loadRates(region);
for (const order of orders) { ... rates ... }
```

Should the call be made if there are no orders? Where does it go if two loops use it? If a loop needs a total that the same loop produces, how many loops do we write, and what is carried from the first to the second? Every compiler for a *lazy* language answers questions like these. A lazy language is one where a value is worked out only when something needs it, which is exactly the rule a diagram gives us, because a diagram has no order of statements.

Two rounds of work on this compiler (saving values for a second loop, and making costly values wait) were this second job, written by hand and tangled into the first. They are now pulled apart.

## The idea

Put a small lazy language in the middle.

1. **Front end: diagram to intermediate language** (`src/front.ts`). Says what the program *means*. No order, no placement, no decisions about when anything runs. This is the part that knows about flows.
2. **Back end: intermediate language to JavaScript** (`src/store.ts`, `src/compile.ts`). Decides *when and where*: how many loops, what is saved between them, what waits, in what order statements go, what gets a name. This part knows nothing about flows.

The front end is small, about a hundred lines beyond the analysis that already existed. The back end is where known techniques from lazy-language compilers apply (a later section says which, and how far they go).

## The language by one example

Each order's share of the total cost. In the diagram: one flow of orders, one cost node per order, two collects. One collect gathers the costs, they are summed, and the sum is wired back into the same flow to divide each cost.

In the intermediate language:

```
costShares(orders):
  costs, total (sum), result <- loop order in orders:
      cost = order.price * order.quantity
      yield costs: cost
      yield total: cost
      yield result: cost / total
  return result
```

Read it as a set of facts, not as steps:

- `loop order in orders` is the uncollect. It is written once, because the diagram has one.
- `costs, total (sum), result <-` says what this loop builds up. Each of them belongs to the function body: out there it is one finished value.
- Each `yield` adds a value, once per order. `costs` and `result` are lists, so every value is kept. `total` is marked `(sum)`: it is a running total.
- `cost` is a value that exists once per order.

It cannot be run top to bottom: the loop yields `cost / total`, and `total` is something the same loop is still adding up. That is fine. Nothing here says "run the loop". It says what `result` is, and working out `result` asks for each `cost / total`, which asks for `total`, which asks for each `cost`. Nothing asks for something that is still waiting on itself.

(Nothing reads `costs` here. It is in the listing because it is in the diagram, where it is the list the `sum` box is fed. Nothing needs it, so by rule 2 below it costs nothing. The back end turns out to have a use for it; see step 1.)

## The pieces

There are few of them.

- **A block** is a set of entries with no order among them. The function body is a block, and so is the body of each loop.
- **A definition** `name = expression` gives a name to the result of one op or one call. In the data, every op node of the diagram is its own definition. The listings write an unnamed, single-use one in place to stay readable; whether a value ends up with a name in the JavaScript is decided at the very end.
- **A loop** `loop x in list:` has a block as its body, which is run once per entry of the list.
- **A fill** is something a loop builds up. `names <-` in front of a loop declares its fills, and puts them in the block where the loop is written. There are two kinds: a **list** keeps every value yielded to it, in order; a **sum** keeps a running total, starting from 0.
- **A yield** `yield name: value` adds the value to a fill, once per step. A yield can add to a fill that belongs further out than its own loop. That is how a join shows up: the inner loop yields straight to the outer loop's list.

And three rules of meaning.

1. **No order.** The entries of a block can be written in any order and mean the same.
2. **Only if needed, and once.** A definition is worked out only if something needs its value, and at most once per step of the block it is written in. So where a definition is written says how widely it is shared: in the function body, once; in a loop body, once per step. This is the diagram's "outside the flow wire" carried over exactly.
3. **A fill is needed whole, and alone.** Needing a list or a total needs every value yielded to it. It does not need the other fills of the same loop. This is what lets `result` need `total` without `total` needing `result`.

One allowance sits beside rule 2: the back end may work something out early when nobody could tell that it did. That covers arithmetic, field reads, and work that is free in exactly the case where it turns out not to be needed (see "When things run" below).

`src/il-interpret.ts` is these three rules and nothing else: about a hundred lines that work a value out when it is asked for and remember it for the step of the block it is written in.

## More examples

**Outside the flow means outside the loop.** `rates` is written in the function body, so it exists once.

```
priced(region, orders):
  rates = loadRates(region)
  result <- loop order in orders:
      yield result: order.price * (1 + rates[order.band])
  return result
```

Nothing here says the call must wait until the loop needs it. It is "worked out if needed", like everything else. Making it wait is the back end's doing.

**Join: two flows become one.** The inner loop declares no list of its own. It yields to `result`, which belongs to the outer loop. That is the whole of the join.

```
tagIndex(posts):
  result <- loop post in posts:
      title = post.title
      loop tag in post.tags:
          yield result: { tag, title }
  return result
```

Which loop is inside which is simply how they are written. Working that out from the diagram (today stated with `within`, later inferred) is the front end's job, and by this point it is settled.

**Carrying values across a flow inside a flow.** The inner loop adds to three things that belong to different places: `all` and `total` to the function body, `shares` to the row.

```
gridShares(rows):
  all, total (sum), result <- loop row in rows:
      shares <- loop cell in row:
          size = Math.abs(cell)
          yield all: size
          yield total: size
          yield shares: size / total
      yield result: shares
  return result
```

In every example the front end has made no decision about how many `for` loops there will be, what is saved, or what waits. This one does not even say that a second pair of loops exists.

## What each side does

### The front end (knows about flows)

- Works out which flows each wire is inside (`analyze.ts`). That decides which block each definition is written in and which loop is inside which.
- Refuses programs that do not make sense: two unrelated flows combined, a flow closed in the wrong order, an output still inside a flow.
- Writes each node as one piece: an op as a definition, an uncollect as a loop, a collect as a fill and a yield, a sum as a fill that keeps a total. A join writes nothing of its own; it only decided where a yield goes.

That is all. Later work on the visual language lands here too, and stays out of the back end: accepting time-travel programs (choosing the nesting), and new kinds of flow, each of which needs only a way to be written in the middle language.

### The back end (knows nothing about flows)

Four steps.

**Step 1. Give a loop that needs its own result a second loop** (`src/store.ts`). When a yield needs a fill of its own loop, one `for` cannot do it. The loop is split, and the first part saves what the second part needs. The result is still the intermediate language:

```
costShares(orders):
  costs, total (sum) <- loop order in orders:
      cost = order.price * order.quantity
      yield costs: cost
      yield total: cost
  result <- loop cost in costs:
      yield result: cost / total
  return result
```

The second loop needs each `cost`. There was already a list of exactly that, so it is the one walked. With two values to carry, the first loop saves a small record per step:

```
invoice(orders):
  total (sum), savedOrders <- loop order in orders:
      cost = order.price * order.quantity
      yield total: cost
      yield savedOrders: { order, cost }
  result <- loop { order, cost } in savedOrders:
      yield result: { name: order.name, cost, share: cost / total }
  return result
```

And a loop inside the loop is treated the same way, one level down:

```
gridShares(rows):
  total (sum), saved <- loop row in rows:
      sizes <- loop cell in row:
          size = Math.abs(cell)
          yield total: size
          yield sizes: size
      yield saved: sizes
  result <- loop sizes in saved:
      shares <- loop size in sizes:
          yield shares: size / total
      yield result: shares
  return result
```

Because the result is the same language with the same meaning, it is checked by running both forms through the interpreter and comparing.

**Step 2. Decide when things run.** For each definition and each loop: in place, in an `if` with the loop that needs it, or in a `once` cell. See the next section.

**Step 3. Order the statements** in each block so each comes after what it uses.

**Step 4. Names, and writing single-use values in place.** Then print.

## When things run, and the trouble with `sum`

The rule sorts work into costly (calls, loops) and cheap (everything else), and makes costly work wait until something needs it. When `sum` was an ordinary call, that put an `if` around every total that only a second loop needed:

```js
if (costs.length > 0) {
  const total = sum(costs);
  for (const cost of costs) { ... }
}
```

The `if` guards nothing. `sum(costs)` is free exactly when `costs` is empty, which is exactly when the `if` skips it. The trouble was never whether summing is costly. It is that summing is not costly in precisely the case the `if` exists for.

The better rule is about *what the work walks*:

> Work that walks a list costs nothing when that list is empty. So it never has to wait for a loop that takes the same steps as that list.

Two things were done to get there.

**A sum is a fill, not a call.** A running total kept by the loop that yields the values. It is then plainly "work that walks the list", because it *is* part of the walk: one addition per step, and none when there are no steps. No `if`, no `once` cell:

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

In the grid example the total used to wait in a `once` cell, because it is needed only if some row has a cell and no one list says so. Now it is two lines inside the loops that were running anyway.

This is a decision about how a sum is *compiled*, not about how it is *drawn*. In the diagram it is still a box with a list wired in. How it should look belongs with collects that keep only a final value, and those are really shorthand for state carried from one step to the next, which needs the thread mechanism that is not designed yet. The compiler assumes only that whatever the picture becomes, it will mean a running total. In the program encoding a sum is marked as a built-in op (`{ kind: 'sum' }`) so the front end can tell it from an opaque call; that marker is a stopgap for the same reason.

**A loop does not wait for another loop with the same steps.** A second loop over what a first loop saved takes the same steps as the first. So the first is never put inside the second's `if`: with no entries it does nothing anyway. (It does go wherever the second one goes, if that one is itself waiting inside some other block.)

`loadRates(region)` still waits, correctly: it costs the same whether or not there are orders.

What the rule does not reach yet:

- **Other work that walks a list.** A maximum, a count, a `join` are still opaque calls and still wait in an `if` that may guard nothing. Each could be another kind of fill, or all of them one general kind (a fold with a starting value and a step). That is best decided together with how they are drawn.
- **Sets of loops with the same steps.** Two loops over one list are recognised, and a loop over a list another loop filled one entry per step. A pair of nested loops that takes the same steps as another pair is not.

### A loop that waits

Each expense as a share of the total budget, month by month:

```
budgetShares(months, budgets):
  total (sum) <- loop budget in budgets:
      yield total: budget
  result <- loop month in months:
      shares <- loop expense in month:
          yield shares: expense / total
      yield result: shares
  return result
```

The total is needed only if some month has an expense. `if (months.length > 0)` does not say that: a year of empty months needs no total. Nothing in this block says it. So the loop waits to be asked:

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

The rules that keep it tidy are the ones the `if` block already had, applied to the cell:

- **What only the waiting loop needs waits with it.** A call that fetches the list it walks is written inside the cell. A call it needs on each step goes in an `if (list.length > 0)` inside the cell. Another loop whose list only this one reads goes inside too. One cell, however much is in it.
- **One loop, one cell.** A loop that hands back a list and its total is one cell that returns both (`fromWeights().total`).
- **Only when no `if` will do.** A loop needed by one loop one level down still goes in that loop's `if` block, as before.
- **A loop needed only by loops that take its own steps does not wait at all**, however many of them there are. The total of `weights`, read by two loops over `weights`, is a plain loop in front of them.

Behind this are two questions the back end now keeps apart. *When* is a value needed: on every step, when one loop takes a step, or under a condition only its users know. That decides whether it waits, and how. *Where* must it be written: in the narrowest block that holds every place that needs it. That is what lets a waiting value read a list that itself sits inside an `if` block: the cell is written in that block, next to the list. Reasons nest for this purpose: a step of a loop only happens where the loop is written, so anything needed "when the inner loop takes a step" is also inside whatever block the inner loop is in.

## What is borrowed, and what is not

It matters to be exact here, because "lazy languages already do this" is only half true.

**Borrowed directly.** The meaning in rule 2 is ordinary call-by-need. Moving a definition to where it is needed, or out of a loop so it is shared, is well-trodden: it is called let-floating (floating in, and floating out, which is also known as full laziness), and the standard account is Peyton Jones, Partain and Santos, 1996. Working out early what is cheap and harmless is standard practice too.

**Known, but not from mainstream compilers.** The loop that needs its own result is a *circular program*. Bird showed in 1984 how lazy evaluation lets one traversal do the work of two this way. But an ordinary lazy compiler does nothing clever with such a program. It runs it by building a small suspended computation for every element and resolving them afterwards. That is the "list of functions to call later" that was considered and turned down for this compiler, because it hides the second loop's body inside the first.

Turning a circular program into plain passes, with values stored between them, comes from a different corner: attribute grammars. Kastens' ordered attribute grammars (1980) work out, from which values depend on which, a fixed sequence of visits, with each visit computing what it can. A 2011 paper by Fernandes, Saraiva, Seidel and Voigtländer, "Strictification of circular programs", asks precisely our question: going from a circular one-traversal program back to a strict one.

So the wheel exists, but it is a specialist's wheel, and it is not built into any language we could simply lean on. What it gives us is the framing and the vocabulary, and some confidence that the approach is sound:

- each fill of a loop is a value attached to that loop;
- the dependencies between them sort them into visits;
- what a later visit needs from an earlier one is stored per step.

That is what `store.ts` and the loop scheduler do, arrived at independently, for the simple case of lists. The attribute grammar work is about trees, which is the harder case.

**Not borrowed: ours to decide.** What shape the stored values take (a list of records walked by the second loop). That loops over one list share a `for`. The rule about work that walks a list. Names. None of the sources settles these.

I have read the abstracts and summaries of these papers for this page, not the papers in full. Step 1 was moved onto the intermediate language as it was, not rebuilt. The 2011 paper and Kastens' are still worth reading properly, to see whether their way of choosing what to store is better than ours.

## How it was built

In five steps, each held steady by the tests: they check the exact JavaScript and the exact number of times each node runs, so a step either leaves the output unchanged or is caught.

1. **The intermediate language, its front end, and its interpreter.** Checked against the interpreter that reads the diagram directly: same results, and the same steps asked of the same nodes, on every example and on thousands of random programs.
2. **Step 1 of the back end** (the second loop) moved onto it.
3. **Steps 2 to 4** moved onto it, and the old path deleted. After steps 2 and 3 every exact-output test and every example gave the same JavaScript as before, byte for byte, and a sweep of 20,000 random programs gave the same counts to within two programs in each column.
4. **The rule changed**: sum as a running total, and loops with the same steps. This is the only step that changed the output. It removed the `if` blocks around totals, the `once` cell from the grid example, and the list of costs from the invoice example. It also had a cost: a total that might never be read ran up front. Step 5 paid it back.
5. **A whole loop can wait in a `once` cell** (decided 2026-12-15: "loops need to be able to go in a once cell when necessary"). See "A loop that waits" above. In a sweep of 20,000 random programs the share the compiler can vouch for as exact went from 86% to 97%.

Two mistakes were caught by the random sweep during step 4, both in what the compiler *reports* rather than in the code it writes. A list and its running total, filled from one value, were each excusing the other ("that value is worked out anyway"). And "the same steps as that loop" was taken to be enough without checking that the other loop runs at all.

Two more were caught during step 5. A first loop was saving values whose only real reader now waited in a cell, so they could be worked out for nothing, and nothing said so (a report mistake again). And a value was written outside the `if` block that held the list it read, which does not run at all. That one came from treating "when is it needed" and "where must it be written" as one question; they are now two (see "A loop that waits").

## Smaller decisions

- **One yield per fill, for now.** Two yields to one list would need an order between them, and a block has none.
- **The data keeps the order things were written in.** It means nothing (rule 1), but the back end follows it where it is free to, so the JavaScript comes out in the order the program was built.
- **Unused entries stay.** The front end writes every node, used or not. "Only if needed" makes them free, and dropping them is not its job.
- **Two shapes for one language.** Nested blocks are the definition. The back end works on the same thing as a flat table, where each entry says which block it is in, because rewriting and asking questions are both easier there. `flatten` and `nest` go between them.
- **Checks live in the front end.** A program that does not make sense is refused there, in terms of wires and flows. The intermediate language only refuses what is malformed as data (a yield to a list no loop declares).

## Open questions

1. **When can an `if` stand in for a `once` cell?** A cell is always right, and it is the wordy form: a helper, a wrapper, and `total()` at every use. An `if` is the plain form, and it is only right when the code can find out, cheaply and in advance, whether anything is going to ask. Today it can in one case: one loop, in the same block, taking a step. (Raised 2026-12-15 with the decision to let loops wait in cells: "in some cases ... it may be possible to replace the once cell with an if, although that won't always be possible". Not decided; the candidates are here so they can be chosen between.)

   Take the budget example. The total is needed exactly when some month has an expense. Three ways an `if` could say more than it does now:

   - **Ask the whole nest.** "Does any month have an expense" can be asked directly, and it stops at the first month that has one:

     ```js
     let total = 0;
     if (months.some((month) => month.length > 0)) {
       for (const budget of budgets) {
         total += budget;
       }
     }
     ```

     Exact, and no `total()` anywhere. It works when each inner list is cheap to reach from the outer entry (the entry itself, or a field of it). It does not work when the inner list comes from a call or from another loop: asking in advance would do that work twice. The price is a second look at `months`, and a callback in the output, which the compiler has so far avoided.

   - **Ask several lists.** A value two unrelated loops need (the table of rates in the "two loops need" example) is needed exactly when either list has an entry:

     ```js
     const charges = [];
     const credits = [];
     if (orders.length > 0 || refunds.length > 0) {
       const rates = loadRates(region);
       for (const order of orders) { ... }
       for (const refund of refunds) { ... }
     }
     ```

     Exact. It pulls both loops into one block and gets heavy past two or three lists. When the loops take the same steps it is one test, `if (xs.length > 0)`, around both.

   - **Settle for close.** `if (months.length > 0)` is right except when every month is empty. That gives up the guarantee, so it is not on the table unless the work is the kind nobody can observe, which is the next point.

   And one way that needs no `if` at all: **decide a loop of cheap steps is itself cheap.** Adding up numbers makes no calls. By the rule that lets arithmetic run early ("nobody can tell whether it ran"), nobody can tell here either, except by the time it takes. Loops are treated as costly because that time has no bound. This was the alternative to cells, and cells were chosen; it is noted because it is the same question as "settle for close".

   Where no `if` can do it: when whether anything asks depends on values only known along the way. An inner list fetched per step is one case. The larger one is still to come: once a flow can skip steps (case and option flows), "needed" will depend on the data in each step, and finding out in advance means running the loop twice. So the cell stays as the form that is always available, and the question is only how many cases are worth lifting out of it.

2. **Saved lists are needed whole.** By rule 3, a second loop that walks saved values needs all of them, even if it uses some only on some steps. The compiler reports these cases (`compileDetails(program).eager`) rather than getting them exactly right. Is "saved values may be worked out for steps that turn out not to use them" acceptable, given the first loop was working most of them out anyway?
3. **One `for`, several fills, not all wanted.** A `for` cannot skip one of its pushes. If a loop fills two lists and only one turns out to be needed, the other is filled for nothing. Also reported, not solved. Splitting the loop would fix it at the price of walking twice.
4. **Is a yield to an outer list the right way to write a join?** It is direct, and it means a join costs nothing: no flattening step to undo. The alternative, inner lists flattened afterwards, would reintroduce the bottleneck the visual language exists to avoid.
5. **Which other kinds of fill?** See "What the rule does not reach yet". A general fold would cover sum, count, maximum and the rest, and is also what state from the previous step will need.
6. **Does it leave room for what is coming?** A sketch, not a plan: an option flow is a loop that takes at most one step, so it could be the same `loop`, printed as an `if`. Two aligned flows are one loop over two lists in step. State from the previous step is a fill whose current value can be read inside the loop (a running total is the simplest one, read only at the end). Early termination is natural in a lazy language, since nothing past the stopping point is ever asked for; whether it prints as a clean `break` is the back end's problem. Each of these should be tried on paper before the language grows.

## Sources

- R. S. Bird, "Using circular programs to eliminate multiple traversals of data", *Acta Informatica* 21 (1984). <https://dx.doi.org/10.1007/BF00264249>
- U. Kastens, "Ordered attributed grammars", *Acta Informatica* 13 (1980). <https://unpaywall.org/10.1007%2FBF00288644>
- J. P. Fernandes, J. Saraiva, D. Seidel, J. Voigtländer, "Strictification of circular programs", PEPM 2011. <https://jvoigtlaender.github.io/FSSV11.html>
- S. Peyton Jones, W. Partain, A. Santos, "Let-floating: moving bindings to give faster programs", ICFP 1996. <https://www.microsoft.com/en-us/research/publication/let-floating-moving-bindings-to-give-faster-programs/>
