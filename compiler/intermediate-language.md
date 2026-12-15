# An intermediate language for the compiler

**Status: a proposal to talk through. Nothing here is built.** The notation below exists only for this page. Like programs, the intermediate language would be plain TypeScript data with no text form.

## The problem, in plain terms

Today the compiler goes from the diagram straight to JavaScript, and on the way it does two quite different jobs at once.

One job is about the visual language: which flows a wire is inside, whether the wiring makes sense, what a collect over a join means.

The other job has nothing to do with diagrams. Take this:

```js
const rates = loadRates(region);
for (const order of orders) { ... rates ... }
```

Should the call be made if there are no orders? Where does it go if two loops use it? If a loop needs a total that the same loop produces, how many loops do we write, and what is carried from the first to the second? Every compiler for a *lazy* language answers questions like these. A lazy language is one where a value is worked out only when something needs it, which is exactly the rule a diagram gives us, because a diagram has no order of statements.

The last two rounds of work on this compiler (saving values for a second loop, and making costly values wait) were this second job, written by hand and tangled into the first. The proposal is to pull them apart.

## The idea

Put a small lazy language in the middle.

1. **Front end: diagram to intermediate language.** Says what the program *means*. No order, no placement, no decisions about when anything runs. This is the part that knows about flows.
2. **Back end: intermediate language to JavaScript.** Decides *when and where*: how many loops, what is saved between them, what waits, in what order statements go, what gets a name. This part knows nothing about flows.

The front end becomes small. The back end is where known techniques from lazy-language compilers apply (the last section says which, and how far they go).

## The language by one example

Each order's share of the total cost. In the diagram: one flow of orders, one cost node per order, two collects. One collect gathers the costs, they are summed, and the sum is wired back into the same flow to divide each cost.

In the intermediate language:

```
costShares(orders):
  costs, result <- loop order in orders:
      cost = order.price * order.quantity
      yield costs: cost
      yield result: cost / total
  total = sum(costs)
  return result
```

Read it as a set of facts, not as steps:

- `loop order in orders` is the uncollect. It is written once, because the diagram has one.
- Each `yield` is a collect. `costs, result <-` says which lists this loop fills and that they belong to the function body.
- `cost` is a value that exists once per order.
- `total` is a value that exists once.

It cannot be run top to bottom: the loop mentions `total`, and `total` is defined after it and needs one of the loop's own lists. That is fine. Nothing here says "run the loop". It says what `result` is, and working out `result` asks for `total`, which asks for `costs`, which asks for each `cost`. Nothing asks for something that is still waiting on itself.

## The pieces

There are few of them.

- **A block** is a set of definitions and loops with no order among them. The function body is a block, and so is the body of each loop.
- **A definition** `name = expression` gives a name to the result of one op or one call. In the data, every node of the diagram is its own definition. The examples here write small expressions in place to stay readable; whether a value ends up with a name in the JavaScript is decided at the very end.
- **A loop** `loop x in list:` has a block as its body, which is run once per entry of the list.
- **A yield** `yield name: value` adds the value to a list, once per step.
- **`names <-`** in front of a loop declares the lists that loop fills, and puts them in the block where the loop is written. A yield can fill a list that belongs further out than its own loop. That is how a join shows up: the inner loop yields straight to the outer list.

And three rules of meaning.

1. **No order.** Definitions in a block can be written in any order and mean the same.
2. **Only if needed, and once.** A definition is worked out only if something needs its value, and at most once per step of the block it is written in. So where a definition is written says how widely it is shared: in the function body, once; in a loop body, once per step. This is the diagram's "outside the flow wire" carried over exactly.
3. **A list is needed whole, and alone.** Needing a list needs every value yielded to it. It does not need the other lists the same loop fills. This is what lets `total` need `costs` without needing `result`.

One allowance sits beside rule 2: the back end may work something out early when nobody could tell that it did. That covers arithmetic, field reads, and work that is free in exactly the case where it turns out not to be needed (see "When things run" below).

## The twelve examples

Every example in [EXAMPLES.md](EXAMPLES.md), written this way. Each line corresponds to a node of its diagram.

**One list in, one list out**

```
fahrenheit(temps):
  result <- loop temp in temps:
      yield result: temp * 9 / 5 + 32
  return result
```

**One flow, collected twice**

```
shout(words):
  loud, lengths <- loop word in words:
      yield loud: word.toUpperCase()
      yield lengths: word.length
  return { loud, lengths }
```

**A wire with two ends**

```
rectangles(shapes, limit):
  areas, roomy <- loop shape in shapes:
      area = shape.width * shape.height
      yield areas: area
      yield roomy: area > limit
  return { areas, roomy }
```

**Outside the flow means outside the loop**

```
withTax(prices, taxPercent):
  factor = 1 + taxPercent / 100
  result <- loop price in prices:
      yield result: price * factor
  return result
```

**A costly value waits until the loop needs it**

```
priced(region, orders):
  rates = loadRates(region)
  result <- loop order in orders:
      yield result: order.price * (1 + rates[order.band])
  return result
```

Note that this and the one before have the same shape. Nothing in the intermediate language says the call must wait and the arithmetic need not. Both are "worked out if needed". The difference is made later, by the back end, from what each one costs.

**A flow inside a flow**

```
squareTable(rows):
  result <- loop row in rows:
      squares <- loop cell in row:
          yield squares: cell * cell
      yield result: squares
  return result
```

`squares <-` is written inside the outer loop's body, so there is one `squares` per row.

**Join: two flows become one**

```
tagIndex(posts):
  result <- loop post in posts:
      title = post.title
      loop tag in post.tags:
          yield result: { tag, title }
  return result
```

The inner loop declares no list of its own. It yields to `result`, which belongs to the function body. That is the whole of the join.

**Two unrelated lists**

```
menu(sizes, drinks):
  result <- loop size in sizes:
      loop drink in drinks:
          yield result: { size, drink }
  return result
```

Which loop is inside which is simply how they are written. Working that out from the diagram (today stated with `within`, later inferred) is the front end's job, and by this point it is settled.

**A collected list used in the outer flow**

```
teamTotals(teams):
  result <- loop team in teams:
      scores <- loop member in team.members:
          yield scores: member.score
      yield result: sum(scores)
  return result
```

**A collect that feeds back into its own flow**

```
costShares(orders):
  costs, result <- loop order in orders:
      cost = order.price * order.quantity
      yield costs: cost
      yield result: cost / total
  total = sum(costs)
  return result
```

**Several values carried to the second loop**

```
invoice(orders):
  costs, result <- loop order in orders:
      cost = order.price * order.quantity
      yield costs: cost
      yield result: { name: order.name, cost, share: cost / total }
  total = sum(costs)
  return result
```

**Carrying values across a flow inside a flow**

```
gridShares(rows):
  all, result <- loop row in rows:
      shares <- loop cell in row:
          size = Math.abs(cell)
          yield all: size
          yield shares: size / total
      yield result: shares
  total = sum(all)
  return result
```

The inner loop fills two lists that belong to different places: `all` to the function body, `shares` to the row.

In all twelve, the front end has made no decision about how many `for` loops there will be, what is saved, or what waits. The last three do not even say that a second loop exists.

## What each side does

### The front end (knows about flows)

- Works out which flows each wire is inside. This already exists (`analyze.ts`). It decides which block each definition is written in and which loop is inside which.
- Refuses programs that do not make sense: two unrelated flows combined, a flow closed in the wrong order, an output still inside a flow.
- Writes each node as one piece: an op as a definition, an uncollect as a loop, a collect as a yield and a list.

That is all. It should come to something like a hundred lines beyond the analysis that already exists.

Later work on the visual language lands here too, and stays out of the back end: accepting time-travel programs (choosing the nesting), and new kinds of flow, each of which needs only a way to be written in the middle language.

### The back end (knows nothing about flows)

Four steps. The first two are the hard ones, and both were written in the last two rounds; they would move here.

**Step 1. Give a loop that feeds itself a second loop.** When a yield needs a list that its own loop fills, one `for` cannot do it. The loop is split, and the first part saves what the second part needs. The result is still the intermediate language:

```
costShares(orders):
  costs <- loop order in orders:
      yield costs: order.price * order.quantity
  total = sum(costs)
  result <- loop cost in costs:
      yield result: cost / total
  return result
```

```
invoice(orders):
  costs, saved <- loop order in orders:
      cost = order.price * order.quantity
      yield costs: cost
      yield saved: { order, cost }
  total = sum(costs)
  result <- loop { order, cost } in saved:
      yield result: { name: order.name, cost, share: cost / total }
  return result
```

```
gridShares(rows):
  all, saved <- loop row in rows:
      sizes <- loop cell in row:
          size = Math.abs(cell)
          yield all: size
          yield sizes: size
      yield saved: sizes
  total = sum(all)
  result <- loop sizes in saved:
      shares <- loop size in sizes:
          yield shares: size / total
      yield result: shares
  return result
```

Because the result is the same language with the same meaning, it can be checked the way it is checked today: run both forms through the interpreter and compare.

**Step 2. Decide when things run.** For each definition and each loop: in place, in an `if` with the loop that needs it, or in a `once` cell. See the next section.

**Step 3. Order the statements** in each block so each comes after what it uses.

**Step 4. Names, and writing single-use values in place.** Then print.

## When things run, and the trouble with `sum`

The current rule sorts ops into costly (calls, loops) and cheap (everything else), and makes costly ones wait. That put an `if` around every `sum` that only a second loop needs:

```js
if (costs.length > 0) {
  const total = sum(costs);
  for (const cost of costs) { ... }
}
```

The `if` guards nothing. `sum(costs)` is free exactly when `costs` is empty, which is exactly when the `if` skips it.

The better rule is about *what the work walks*, not whether it is costly:

> Work that walks a list costs nothing when that list is empty. So it never has to wait for a loop that takes the same steps as that list.

With that one rule:

- the `if` around `sum(costs)` goes away;
- the `once` cell in the grid example goes away, with no `if` in its place, because `all` has one entry per cell and the total is needed only if some cell exists;
- a first loop no longer ends up inside its second loop's `if`;
- `loadRates(region)` still waits, correctly: it costs the same whether or not there are orders.

The rule needs two things the back end would own:

- **Knowing what a piece of work walks.** A loop walks its list, plainly. `sum` today is an opaque call. See the first open question.
- **Knowing when two loops take the same steps.** A second loop over saved values takes the same steps as the first, and the pair of loops over `saved` and `sizes` takes the same steps as the pair that filled `all`. The back end makes these lists itself in step 1, so it knows.

## What is borrowed, and what is not

It matters to be exact here, because "lazy languages already do this" is only half true.

**Borrowed directly.** The meaning in rule 2 is ordinary call-by-need. Moving a definition to where it is needed, or out of a loop so it is shared, is well-trodden: it is called let-floating (floating in, and floating out, which is also known as full laziness), and the standard account is Peyton Jones, Partain and Santos, 1996. Working out early what is cheap and harmless is standard practice too.

**Known, but not from mainstream compilers.** The loop that needs its own result is a *circular program*. Bird showed in 1984 how lazy evaluation lets one traversal do the work of two this way. But an ordinary lazy compiler does nothing clever with such a program. It runs it by building a small suspended computation for every element and resolving them afterwards. That is the "list of functions to call later" that was considered and turned down for this compiler, because it hides the second loop's body inside the first.

Turning a circular program into plain passes, with values stored between them, comes from a different corner: attribute grammars. Kastens' ordered attribute grammars (1980) work out, from which values depend on which, a fixed sequence of visits, with each visit computing what it can. A 2011 paper by Fernandes, Saraiva, Seidel and Voigtländer, "Strictification of circular programs", asks precisely our question: going from a circular one-traversal program back to a strict one.

So the wheel exists, but it is a specialist's wheel, and it is not built into any language we could simply lean on. What it gives us is the framing and the vocabulary, and some confidence that the approach is sound:

- each collect of a flow is a value attached to that flow;
- the dependencies between them sort them into visits;
- what a later visit needs from an earlier one is stored per step.

That is what `store.ts` and the loop scheduler already do, arrived at independently, for the simple case of lists. The attribute grammar work is about trees, which is the harder case.

**Not borrowed: ours to decide.** What shape the stored values take (a list of records walked by the second loop). That loops over one list share a `for`. The rule about work that walks a list. Names. None of the sources settles these.

I have read the abstracts and summaries of these papers for this page, not the papers in full. Before step 1 is rebuilt on the intermediate language, the 2011 paper and Kastens' are worth reading properly, to see whether their way of choosing what to store is better than ours.

## How the code would change

Nothing has to be rewritten at once, and the tests can hold the whole move steady: the forty tests and the random sweep check the exact JavaScript and the exact number of times each node runs, so each step either leaves the output unchanged or is caught.

1. **Add the intermediate language, its front end, and an interpreter for it.** Check that the new interpreter agrees with the existing one (which reads the diagram directly) on every example and every random program. Nothing else changes.
2. **Move step 1** (the second loop) onto it. Same JavaScript out.
3. **Move steps 2 to 4** onto it. Same JavaScript out. The old path is deleted.
4. **Then change the rule** for when things run, to the one about walking a list. This is the first step that changes the output, and it removes most of the `if` blocks and the `once` cell from the examples.

## Open questions

1. **How does the back end know `sum` walks its list?** Three options.
   - Mark the call: "this call walks its first argument". Small, and honest about being a stopgap.
   - Make summing a kind of collect, as [flows.md](../plans/flows.md) already suggests ("collecting only the final value reached, such as a sum"). Then it is `yield total (sum): cost`, it is part of the loop, and no call or list of costs exists at all. This is the real answer, and it is a change to the visual language, not just the compiler.
   - Wait for folds with state, of which a sum is the simplest case.
2. **Saved lists are needed whole.** By rule 3, a second loop that walks saved values needs all of them, even if it uses some only on some steps. Today the compiler reports these cases rather than getting them exactly right. Is "saved values may be worked out for steps that turn out not to use them" acceptable, given the first loop was working most of them out anyway?
3. **Is a yield to an outer list the right way to write a join?** It is direct, and it means a join costs nothing: no flattening step to undo. The alternative, inner lists flattened afterwards, would reintroduce the bottleneck the visual language exists to avoid.
4. **Should the checks live in the front end or on the intermediate language?** "No value waits on itself" could be checked on either side. The messages are better in the front end, where they can speak of wires and flows.
5. **Does it leave room for what is coming?** A sketch, not part of the proposal: an option flow is a loop that takes at most one step, so it could be the same `loop` construct, printed as an `if`. Two aligned flows are one loop over two lists in step. State from the previous step is a definition that may refer to its own last value. Early termination is natural in a lazy language, since nothing past the stopping point is ever asked for; whether it prints as a clean `break` is the back end's problem. Each of these should be tried on paper before the language is fixed.

## Sources

- R. S. Bird, "Using circular programs to eliminate multiple traversals of data", *Acta Informatica* 21 (1984). <https://dx.doi.org/10.1007/BF00264249>
- U. Kastens, "Ordered attributed grammars", *Acta Informatica* 13 (1980). <https://unpaywall.org/10.1007%2FBF00288644>
- J. P. Fernandes, J. Saraiva, D. Seidel, J. Voigtländer, "Strictification of circular programs", PEPM 2011. <https://jvoigtlaender.github.io/FSSV11.html>
- S. Peyton Jones, W. Partain, A. Santos, "Let-floating: moving bindings to give faster programs", ICFP 1996. <https://www.microsoft.com/en-us/research/publication/let-floating-moving-bindings-to-give-faster-programs/>
