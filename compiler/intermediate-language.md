# An intermediate language for the compiler

**Status: built (2026-12-15).** This page began as a proposal and is now the record of what was built and why. The compiler goes diagram → intermediate language → JavaScript, and the two halves know nothing about each other.

The notation below is only for reading. Like programs, the intermediate language is plain TypeScript data (`src/il.ts`) with no text form anyone writes; `src/il-print.ts` writes it out, and every listing on this page is its output. [EXAMPLES.md](EXAMPLES.md) shows all twenty example programs this way.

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
- **A loop** `loop x in list:` has a block as its body, which is run once per entry of the list. A loop can also be over one value that may be missing, `loop x in maybe value:`, and then takes one step if the value is there and none if it is not (see "A value that may be missing"). `loop when test:` is the same with a test in place of a value: one step if the test is true (see "A loop that stops early").
- **A fill** is something a loop builds up. `names <-` in front of a loop declares its fills, and puts them in the block where the loop is written. There are seven kinds: a **list** keeps every value yielded to it, in order; a **sum** keeps a running total, starting from 0; a **maybe** is the one value yielded to it, or `null` if none was (only loops of one step at most fill it); an **every** is true if every value yielded to it was true, asked in order and no further than the first that was not (see "A loop that stops early"); a **first** is the first value yielded to it that is not `null`, asked in order and no further, or a stated value if there was none; and a **before** or a **through** is a list cut short where a `first` fill of the same loop found its value, without or with that step's own value (see "A loop that stops on a case").
- **A yield** `yield name: value` adds the value to a fill, once per step. A yield can add to a fill that belongs further out than its own loop. That is how a join shows up: the inner loop yields straight to the outer loop's list.
- **A case split** is two special kinds of definition (see "Case splits" below). `shape as circle` is the shape, known to be a circle; it may only be asked for when it is one. `choose(shape, circle: a, square: b)` is `a` or `b`, whichever the shape's case calls for.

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

## Case splits

**The problem, in plain terms.** A shape is a circle or a square, and its area is worked out differently for each. In the diagram the shape goes into a split, each case has its own wires, and a merge brings one value back out. The middle language has to say that, without yet saying `if`.

**How it is written.** Not as a block per case. A split is two kinds of definition:

```
areas(shapes):
  result <- loop shape in shapes:
      yield result: choose(shape, square: (shape as square).side ** 2, rect: (shape as rect).width * (shape as rect).height)
  return result
```

- `shape as square` is the shape itself, known to be a square. It has a value only when the shape is one, so it may only be asked for then.
- `choose(shape, square: a, rect: b)` looks at which case the shape is in and gives the value for that case. It does not need the others, so by rule 2 they are not worked out.

Each carries `how` the value shows its case (yes/no, or a tag field). **No test is written here.** The intermediate language says "which case", and the back end turns that into `shape.kind === 'square'` when it writes the JavaScript. That is the one place the explicit test exists. It is also where a tag that is none of the cases is caught: the back end tests every case of a tagged record and throws in the `else` (decided 2026-12-15: "I'm not so confident in our ability to rule out unknown tags, so the compiler should probably detect and error. But for strictness, it can be assumed that error never happens"). So the error is a safety net and not part of what a `choose` means: nothing is run just to make the check, and nothing waits on it.

**Why not a block per case?** That was the first sketch: a split with a body per case, each yielding to the merge, the way a loop's body yields to a list. It reads well, and it was dropped for three reasons.

- *Laziness already says it.* "Only the case that came up runs" is rule 2 applied to `choose`: an argument nobody asks for is not worked out. A block per case would say the same thing a second time, in a second way.
- *Cases are values, not scopes.* A value in the yes case of a yes/no split is not derived from anything in that case; it is just a value the merge takes when the answer is yes. As a block, something would have to decide which statements to move inside it. As a `choose`, nothing moves: the value is wherever its own inputs put it, and whether to write it inside a branch is the back end's question, the same one it already answers for loops.
- *The back end's paths stay loops.* Everything there is organised by "which loops is this inside". Blocks for cases would have made every one of those a mixed list.

What the block form would have given for free is the guarantee that a case's value is never read outside its case. Here the back end has to see to that itself (below).

**What the front end does.** Each tagged split writes one `as` per case; each merge writes one `choose`. Something inside a case is written in the block of the *flows* around it, and nothing else marks it: it is in a case exactly because it reads an `as`, or because only one argument of a `choose` needs it. The checks that make this safe are in the front end, in terms of wires: a value in a case can only leave through a merge of that split.

**What the back end does.** Three things, all in `compile.ts`.

1. *When is a case's value needed?* A new kind of reason beside "when that loop takes a step": "when that choice is needed and picks this case". A value needed in every case of a choice is needed whenever the choice is, so it is not held back.
2. *Keeping a case's value in its case.* A value "only exists in a case" if it is an `as` or reads one, up to the `choose` that takes it as that case's value. Such a value is never worked out early, however cheap. The rule that cheap things do not wait is about work nobody can observe; reading `.centre.x` of a shape with no centre stops the program.
3. *Expression or statement.* A `choose` is `test ? a : b`, with a case's value written inside it. When a case needs statements of its own, or the split is of a tagged record (a test per case and a last branch that throws), the split is written as an `if` statement instead, and what only one case needs goes in that case's block. All the `choose`s of one split in one block are settled by one `if`, which is only done when they are all needed together and none needs another. Where neither form can hold a costly value back (the split is inside a loop and the value outside), it waits in a `once` cell.

**The second loop and a split** (`store.ts`). Each parcel's share of the total delivery cost: a courier parcel has a fee to look up, a pickup costs nothing. The second loop needs each courier fee again, and only courier parcels have one, so the first loop cannot save the fee on every step. It saves a record per step that says which case the step was in and holds what that case worked out. That record is an ordinary `choose`, and the second loop's `choose` asks the record, not the parcel:

```
feeShares(parcels):
  total (sum), savedParcels <- loop parcel in parcels:
      fee = courierFee((parcel as courier).region)
      cost = choose(parcel, courier: fee, pickup: 0)
      yield total: cost
      savedParcel = choose(parcel, courier: { kind: 'courier', fee }, pickup: { kind: 'pickup' })
      yield savedParcels: savedParcel
  result <- loop savedParcel in savedParcels:
      yield result: choose(savedParcel, courier: (savedParcel as courier).fee / total, pickup: 0)
  return result
```

Nothing new was needed in the language for the idea, which is the good news: a value that is there only in some case is a value inside a case of a record, and `as` and `choose` already say how to read one safely. Two small marks were added to the data, neither of them shown in the notation. A `choose` over a record the compiler made is marked `closed`: every tag in it is known, so the back end writes no check for an unknown one. And an `as` can say `at` which field the case shows: a yes/no split has no tag to copy, so its record holds the tested value under its own name (`{ rush, fee }` or `{ rush }`), and the saved order is "in the yes case" when its `rush` field is true.

The record follows the shape of the program. A loop inside a case saves its list in that case's record; a split inside a case saves its record inside the outer one; values every step works out go into every case's record, so a step still saves one thing. A case says something about its own step only: a total over all the steps of an inner loop, read in one case, still adds up every step's value, so that value is in every case's record. What is still worked out twice is open question 7.

**Held values** (2026-12-15: "for cases that can't completely be handled otherwise, do it the Haskell way and make everything lazy"). The first loop needs an order's fee only for rush orders; the second needs it only for gifts. Nothing says any one order's fee will be wanted at all, and saving it as it is would work it out on every step. So the step saves the fee without working it out:

```
giftShares(orders):
  total (sum), savedOrders <- loop order in orders:
      fee = fetchFee(order.id)
      cost = choose(order.rush, yes: order.price + fee, no: order.price)
      yield total: cost
      yield savedOrders: { order, fee: hold(fee) }
  result <- loop { order, fee } in savedOrders:
      yield result: choose(order.gift, yes: ask(fee), no: order.price) / total
  return result
```

`hold(fee)` is the fee, not worked out yet. Holding needs nothing. `ask(held)` is its value: worked out the first time anything asks, in the step it was held in, and the same value for everyone after. The language needed this because its lists and records are not lazy: rule 3 says a list needs every value yielded to it. In Haskell every field of every record is a `hold` and every read an `ask`, and nothing is written; here it is written, and only where it is wanted.

In JavaScript a held value is a `once` cell (`const fee = once(() => fetchFee(order.id))`), `hold(fee)` is the cell itself (`savedOrders.push({ order, fee })`), and `ask` is a call (`fee()`).

One rule goes with it. Asking for a held value works out everything it reads, in the first loop's step, whenever the asking happens. If the second loop also needs one of those things for itself, and worked it out on its own, that would be the same value worked out twice. So what a held value reads is held too, if the second loop needs it. The random sweep found this within two thousand programs.

**Every saved value starts out held** (the second step, same day: "start with values worked out twice, then saved values"). Rule 3 was the reason a first loop could do work nothing needed: saving a value works it out, on every step, and `store.ts` has no way to know whether anything will read it. It no longer has to know. It holds *every* value it saves, which is always right. Then the back end, which does know when things are needed, takes the hold off again (`hold(v)` becomes `v`, each `ask` of it a plain read) wherever the value is worked out anyway:

- nothing costly goes into it; or
- the first loop needs it for itself on every step it is saved in (every step, or every step of the case whose record holds it); or
- a second loop asks for it on every such step, and runs whenever the first does; or
- the code as it stands works it out on every such step all the same: a total in the same `for`, itself always wanted, adds it up regardless. Holding it would change nothing. (A total that is *not* sure to be wanted no longer rides along: it gets a loop of its own, see "A list that may not be wanted". So this rule no longer lets work be done for nothing.)

What is left held is what nothing works out for sure. So a `once` cell around a saved value now always means "this may never be run", and every example that had no such value compiles to exactly what it did before.

Two details of how it is done. The question "is it worked out anyway?" is put to a second copy of the back end that reads the same function with every `hold` counting for nothing, so the answer does not depend on the holds it is deciding about. And which `ask` goes with which `hold` is not written down anywhere: it is found by following the saved records back from the read (through field reads, list entries, records, the choices between records, and other `ask`s). A `hold` and all its `ask`s change together or not at all; several rewrites of one function can otherwise leave a reader calling a value that is no longer a cell, which stops the program.

This keeps the two halves apart in the right way. `store.ts` makes no judgment about need at all now (it used to guess: save what the first pass "has"). All of that judgment is in one place, where the rest of it already was.

### A list that may not be wanted

*The problem, in plain terms.* One `for` fills every list of its loop. Say a function hands back each order's name and, for a gift, the order's share of the postage. The names are always wanted. The postage total is only read for a gift, and adding it up costs a call per order. In one `for`, the calls are made even when there is no gift.

*What is done* (2026-12-16: "after all the cleverness fails, we resort to a fully lazy implementation. That should be the default when we're not sure if the cleverness works"). The total is taken out of the shared loop and given a loop of its own. That loop then waits like any waiting loop: in a `once` cell, or in the `if` of the one loop that reads it.

```
before                                   after
names, total <- loop order in orders:    names <- loop order in orders:
    yield names: order.name                  yield names: order.name
    yield total: courierFee(order.region)  total <- loop order in orders:
                                             yield total: courierFee(order.region)
```

Lazy is the default; sharing the `for` is the cleverness, and it is kept only where it is sure to waste nothing:

- the fill is wanted whenever the loop runs; or
- it takes no work of its own (a loop between the fill and its yield counts as work, and so does the list that loop walks); or
- each costly thing it reads is worked out for a wanted fill of the same loop anyway; or
- each costly thing it reads is only worked out on a step where a second loop, taking the same steps, reads the fill.

The last two are judged piece by piece: each costly piece of the fill's work must be excused by one of them.

Nothing new was needed in the language or in `store.ts`. Taking a fill out of its loop is the rewrite a second pass already gets: the fill is named as the only "late" fill of its loop, and `replay` makes it a loop over what the rest saved, with every shared value saved held. So what the two loops share is worked out once, by whichever asks first, or never.

How it is ordered. Second passes first, until no loop needs its own result; then fills that ride at a cost, one at a time, each followed by any second passes it uncovers. A rider is judged on a trial copy of the function in which the hold is already off whatever is sure to be worked out, so that a total of values a second loop reads on every step anyway is seen to cost nothing. The real holds stay on until the very end, because a later split can change what is sure.

*Then loops that were one loop go back into one `for`* (2026-12-16: "yes, merge the loops back into one for"). Splitting one at a time can leave more loops than are needed. In the example the shares read the total, so they went to a second loop; the total then left for a third; and the names and the shares were left in a loop each over the same orders, both always wanted, neither reading the other. After the last split and after the holds are settled, such loops are put back together:

```
names <- loop order in orders:           names, shares <- loop order in orders:
    yield names: order.name                  yield names: order.name
shares <- loop order in orders:              yield shares: choose(order.gift, ...)
    yield shares: choose(order.gift, ...)
```

Two loops go together only if they came from one loop of the function as it was given, are in one block, walk the same list, neither needs (however indirectly) a list the other helps to fill, and the function with the two as one reports nothing more in `eager` than the function with them apart. The first condition keeps the diagram's shape: two uncollects of one list are two flows, and stay two `for`s. The fourth takes a list to need everything its `for` does, the other lists of its loop included, since that is what running the `for` costs. The last is the rider rule asked the other way round, by trial: plan both functions and compare.

Putting two loops together is a small rewrite, intermediate language in and out: the body of one moves into the other, its entry becomes the other's entry, two reads of one field of a saved record become one read, and so do two copies that earlier rewrites made of one definition (never two definitions the program wrote alike). Names are not touched: a value the program named keeps its `const` when the copy that had lost the name meets the original again.

Not done: folding a loop over a *saved* list back into the loop that fills it. Mostly it cannot be done (something between the two reads the finished list, which is why there are two), but where nothing does, the two loops stay apart.

Two tidy-ups follow the splits, both needed because every split saves into a new list. A saved list with the same values as another list of the same loop is dropped and the other one read (the program's own list is the storage where there is one). And entries of different lists that would share a name inside nested blocks are told apart.

## A value that may be missing

*The problem, in plain terms.* An order may have no coupon. The diagram opens `order.coupon` into an **option flow**: whatever is worked out from the coupon is inside that flow, and only happens when the coupon is there. Joined into an iter flow, an option flow is a filter: the iter flow skips the steps where the value was missing. How should the intermediate language say that?

*What is done.* An option flow is a loop that takes one step at most. Nothing else had to be invented:

```
couponLine(order):
  line (maybe) <- loop coupon in maybe order.coupon:
      yield line: coupon.code + ': -' + coupon.amount
  return line

replyTo(people):
  addresses <- loop person in people:
      loop email in maybe person.email:
          yield addresses: email.toLowerCase()
  return addresses
```

- `loop x in maybe v:` takes one step, with `x` being `v`, if `v` is there, and no step if `v` is `null` or `undefined`.
- A `maybe` fill is the one value yielded, or `null` if none was. Only loops that take one step at most fill it.
- The filter is the second listing: a list loop, a `maybe` loop inside it, and a yield from the inner body to the outer loop's list. That is how every join is written. The three rules need no change: the list needs every value yielded to it, and on a step where the inner loop takes no step, none is.

This is what a lazy functional language would write as a list comprehension over `maybeToList v`.

*Why a loop and not a split.* "There or missing" looks like a split with two cases, and `choose(v, there: ..., missing: null)` would have reused everything a case split already has. It cannot say the filter, though. A `choose` always gives a value; a filter needs a step in which nothing is yielded at all. A loop that takes no step is exactly that. So the option flow is a loop, and the `? :` comes back at the very end, as how the back end *writes* the simplest such loops.

*What the back end does with it.* It is a loop, so second passes, waiting and placement all apply as they stand. Five things are particular to a loop of one step:

1. **It is written as an `if`**: `if (coupon != null) { the step }`. What waits for the loop to take a step goes in that same `if`, before the step.
2. **Its entry is the value it tested.** Before anything else, every read of a `maybe` loop's entry is rewritten as a read of the tested value (`entriesAsValues` in `compile.ts`). The read is still in the loop's body, so it still only happens when the value is there. After this the value sits outside the loop like any other, and a second pass can read it without anything being saved for it.
3. **`? :` where that is all it is.** When the step does nothing but settle the loop's own results, each becomes `const x = v != null ? value : null`. One with no name, used once, is written at its use.
4. **Asking whether a value is there is no work.** A `maybe` loop whose results bring no costly work with them (inside the loop or outside) never waits, as arithmetic never does: it is "needed always". Not so if any of it only exists in one case of a split; then it stays in its case, however cheap. A `maybe` loop taking its step is also not counted as work anywhere costs are compared.
5. **What it saves for a second pass is one record or nothing**, not a list, and the second pass is a `maybe` loop over that record: `if (saved != null) { ... saved.profile ... }`. Always a record, even for one value, so that a saved value that is itself missing is not taken for "no step". (`store.ts`: a `maybe` fill where a list loop gets a `list` fill. A loop over such a record takes the same steps as the loop that saved it, which the back end relies on in the same places as for a list.)

*Not done.* When a filter needs a second pass, the outer loop saves each step's value, there or not, and the second pass tests again. One saved list of just the values that were there, walked by one loop, would be the natural code; it needs the rewrite to treat a joined pair of loops as one, which it does not. Nested `maybe` loops are nested `if`s, never `a != null && b != null`.

*A flow is control, not data* (decided 2026-12-17: "we don't need an option type to have an option flow"). The language has no option type, and the option flow needs none: an uncollect and a collect together are a rule for building the code between them. The intermediate language was already like that. A loop has no encoding. How its steps come (`in list`, `in maybe value`) is one thing; what is gathered from it (a list, a total, the one value or `null`) is another, said by each fill. What had to change was the program encoding in front of it, which tied the kind of a collect to the kind of its flow. Now an uncollect says how it opens a flow (`from: 'list'`, `from: 'nullable'`) and a collect says what it makes of one (`how: 'list'`, `how: 'nullable'`), and one kind of flow can have several of each.

So the `maybe` loop above is the **nullable uncollect**, one way into an option flow, and the `maybe` fill is the **nullable collect**, one way out. A value that is there and is itself `null` looks, after that collect, like a step not taken. That is what this collect does. It is not a fact about option flows, which have nothing to nest.

The same is meant for the iter flow: a list is one opener and one collect of it, a stream would be another opener, "only the last result" another collect. A note for when that comes. To the back end the difference between openers is not a kind of flow but three facts about the source: can it be walked a second time, can it be asked cheaply whether it will take a step, does it take one step at most. A list says yes, yes, no. A nullable value says yes to all three. A stream would say no to the first two: a second pass over it has to read what the first saved, and a value that waits for it needs a cell, not an `if`.

*Wanted, not built* (2026-12-17). A collect of an option flow that takes a default value. Any case turned into an option flow, and a filter made straight from a case: both are sugar for merging to "there" and "missing" and opening that, which works today. How the intermediate language should say "a loop that takes its step when a case comes up" is not worked out; a `maybe` loop over the merged value is right but reads badly in the JavaScript. Calls with a flow output port (a function that can fail gives an option flow and a value): today only an uncollect opens a flow.

## A loop that stops early

*The problem, in plain terms.* A quote is the price of every item, and there is no quote if any item has no price. A person writes a `for` with a `break`: the first item without a price settles it. In the diagram each price is opened into an option flow inside the iter flow of the items, and a **commute** takes the option flow out of the iter flow: outside, it takes its step only if it took one on every step. How should the intermediate language say that, when it has no order and no "stop"?

*What is done* (built 2026-12-17, for this one commute: an option flow out of the iter flow it was opened in).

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

Three small things are new, and none of them is about flows.

- **An `every` fill** is true if every value yielded to it was true. It is asked in order, and no further than the first that is not. Its yield sits in the body of the loop that declares it, so it has one value per step.
- **`x != null` as a value**: "is it there". (A `maybe` loop asks the same thing to decide its step. Here the answer is yielded.)
- **`loop when test:`** takes one step if the test is true and none if not. It is the option flow that came out of the commute.

`prices` is the filter's list, exactly as a join would write it. Nothing marks it as "the list when all were there". It becomes that by where it is read: inside `loop when complete`, and there nothing was left out. So the commuted iter flow needs no loop of its own, and a collect through the commute is an ordinary fill of the ordinary loop.

*The stop is rule 2.* Nothing says "stop". `complete` is needed; by the meaning of `every` it needs the tests in order up to the first false one; nothing needs the steps after that. `il-interpret.ts` says it in one line (`steps.every(...)`), and the interpreter that reads the diagram does the same thing by giving the outer option flow no step as soon as one inner step is missing. This is what a lazy language does with `sequence` over `Maybe`, or with `all`.

There is one thing rule 3 would get wrong if it were read carelessly: `prices` is "needed whole", and the whole list has every step's price in it. It is only *read* where `complete` is true, and there the whole list is what a loop that ran to its end made. That is the fact the back end uses.

*What the back end does with it.* Four things, all in `compile.ts` under "A loop that stops early".

1. **An `every` fill is a flag and a guard.** `let complete = true;`, and first in the loop's body `if (price == null) { complete = false; break; }`.
2. **The `break` is written only if the `for` fills nothing else that anyone reads where the flag may be false** (`stops`, `gated`). Every place each other fill is used has to be inside a `loop when` on this very fill. If not, the flag is still set, with no `break`, and the loop runs on. After the next point that should not arise (it came up in one random program of 60,000); it is kept as the safe reading.
3. **A loop that breaks never shares a `for` with one that has to finish.** Before any other judging of what rides along, a loop with an `every` fill that cannot stop is split: the `every` fill and everything read only where it is true go to one loop, the rest to another (`rider`, with the same `replay` rewrite as any split). They are never put back together (`together`), and a loop that breaks is never taken to "take the same steps" as another loop over its list.
4. **After the guard, the value is there.** A `maybe` loop on the tested value, later in the same body, is written without its `if` (`prices.push(price)`). So is one in a second loop over what the first saved, since only values that passed were saved and the second loop only runs when all passed. And a `loop when` on an `every` fill of an inner loop, after the outer guard on that same flag, drops its `if` too.

*The faithful rule* (the user's ruling, 2026-12-17). Costly work on the values, inside the commuted flow, could be done as the loop goes and thrown away if a later step turns out to be missing. Or it could wait until every step is known to have passed. The diagram does not choose: "the commute is drawn to the side of the value operations so neither comes first or second". And an option flow is explicit, "so we have to assume the user may expect it to be null sometimes". So the need rule decides, and it says wait: the work is needed only if `complete` is true.

Nothing new was built for this. A fill that takes work of its own and may not be wanted when its loop runs already gets a loop of its own (see "A list that may not be wanted"). Here the first loop tests and saves, the second works:

```
deliveryQuote(parcels):
  complete (every), regions <- loop parcel in parcels:
      region = parcel.region
      yield complete: region != null
      yield regions: region
  quote (maybe) <- loop when complete:
      yield quote: fees
  fees <- loop region in regions:
      loop region in maybe region:
          yield fees: courierFee(region)
  return quote
```

and in the JavaScript the second loop sits in `if (complete)`. Work that costs nothing (a field read, arithmetic, the `push`) stays with the test, in the loop that breaks.

*The choice of two loops.* Four ways to write "one collect stops, another of the same flow does not" were considered: one loop with an `if` around the part that has stopped; a loop that breaks and a second that picks up where the first left off; one loop that builds a list a second loop reads; a lazy stream, where finding the gap simply stops asking. The fourth is the general one, and is what the meaning above is. What is written is the plainest: two loops over one list, one running to the end and one that may stop. If the flow is ever opened from something that cannot be walked twice (a stream), the first loop will have to save what it saw; that is the third way, and the rewrite for it exists.

*Commuting again.* The `when` loop is a loop of one step at most, like any `maybe` loop. A filter by it is a yield from inside it to an outer list. A second commute, of the outer option flow out of a loop around it, is an `every` fill of that outer loop whose test is the inner flag:

```
      yield allComplete: rowComplete
      loop when rowComplete:
          yield table: cells
```

*Not done.*

- `return null` from inside the `for`. The flag and `break` are always written. This is open question 8 in a new place: whether code after a choice should be pulled into its branches.
- A costly value from outside the loop that only the waiting work reads is put in a `once` cell, since the second loop is still a loop that may take no step. Writing it in the `if (complete)` block, before that loop, would read better.
- A value from inside the outer option flow used on each step of the commuted flow (a total of the prices, read per price). That is a loop that needs its own result, through a commute; the front end refuses it for now.
- Several loops that may stop, reading what one first loop saved (two or three commutes of one flow that share a value). A plain value is saved held, so a step no loop reaches costs nothing. The result of an inner loop is saved worked out, since a fill cannot be held yet (open question 7), and loops that stop early do not read all of it: that is reported as `eager`.
- A join or a second commute of the flow that was moved inside. The front end refuses both. The second is the design's election rule: two stops stacked on one flow have to say how they combine.
- Other commutes (iter out of iter, option out of option, a case out of a flow), and other ways of stopping early.

## A loop that stops on a case

*The problem, in plain terms.* Read tokens up to the first break or invalid token, and keep the characters before it. The diagram has a **stop**: the flow wire and the two cases that end it cross a barrier, and below it each case means "the loop stopped on this", with one more case, `done`, for a loop that ran to its end. The intermediate language has no order and no "stop", and this time the answer is not yes or no: it is *which* case, and the value that came with it.

*What is done* (built 2026-12-20; the design is `plans/early-termination.md`).

```
firstBreakOrInvalid(tokens):
  stopped (first), characters (before stopped) <- loop token in tokens:
      yield stopped: choose(token, break: { kind: 'break', token: (token as break) }, invalid: { kind: 'invalid', token: (token as invalid) }, character: null)
      yield characters: choose(token, break: null, invalid: null, character: (token as character).text)
  token2 = (stopped as break).token
  ended = choose(stopped, break: 'break', invalid: 'invalid: ' + (stopped as invalid).token.text, done: 'complete')
  return { ended, characters }
```

Three kinds of fill, and nothing else new.

- **`first`** keeps the first value yielded to it that is not `null`. Values are asked for in order, and none after the one it keeps. If every step yields `null` it is the value written with it, here `{ kind: 'done' }`. It is `every` with a value in place of a yes: `every` answers "did all pass", `first` answers "which one did not, and with what".
- **`before`** and **`through`** are lists tied to a `first` fill of the same loop. They hold what was yielded on the steps before the one `first` kept, and `through` holds that step's value as well. A step is not asked for its value if the list does not get that far.

The front end says the rest with pieces that were there already. Each step yields a tagged record of the case it stopped on, or `null`. Outside the loop that record is split like any tagged value, with `as` and a `choose` marked `closed`. A value that takes work is put in the record held (`hold`), and asked for where it is read. A value from a case that a "before" list gathers is written as a `choose` that gives `null` in the other cases, which keeps it inside its case wherever the back end puts it; the back end writes the plain value after the tests that leave.

The back end reads a `first` fill as a `for` that can `break`, and applies the rules it has for `every`: nothing that has to finish shares that `for`, and a list cut short rides along because it is meant to end there. One new fact goes into "needed only if needed": on the step where the loop stops, what only a `before` list reads is not needed.

*Not done.*

- A plain `let` for a single value that leaves (the record is always written), and `return` from inside the loop.
- `last`, `sum` and other ways of gathering beside a `first` fill. A fill cut short is always a list.
- A `first` fill of a loop nested in the loop it should stop (a stop across a join).
- What `first` found, read back on the steps of its own loop. The front end refuses it.

## What each side does

### The front end (knows about flows)

- Works out which flows each wire is inside (`analyze.ts`). That decides which block each definition is written in and which loop is inside which.
- Refuses programs that do not make sense: two unrelated flows combined, a flow closed in the wrong order, an output still inside a flow or a case, a value in two cases at once.
- Writes each node as one piece: an op as a definition, an uncollect as a loop (of an option flow: a `maybe` loop), a collect as a fill and a yield, a sum as a fill that keeps a total, a split as an `as` per case, a merge as a `choose`. A join writes nothing of its own; it only decided where a yield goes. A commute writes an `every` fill of the iter flow's loop, a yield to it of "is the value there", and a `when` loop on the fill.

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
- **No cell for a value that only reads a cell.** A cheap value worked out from a waiting one (`shares().length`, `total() / 2`) is written out at each use. The costly part is already remembered, so a second cell would remember nothing new. A value the program named keeps a cell, and with it the name (`const half = once(() => total() / 2)`).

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

In steps, each held steady by the tests: they check the exact JavaScript and the exact number of times each node runs, so a step either leaves the output unchanged or is caught.

1. **The intermediate language, its front end, and its interpreter.** Checked against the interpreter that reads the diagram directly: same results, and the same steps asked of the same nodes, on every example and on thousands of random programs.
2. **Step 1 of the back end** (the second loop) moved onto it.
3. **Steps 2 to 4** moved onto it, and the old path deleted. After steps 2 and 3 every exact-output test and every example gave the same JavaScript as before, byte for byte, and a sweep of 20,000 random programs gave the same counts to within two programs in each column.
4. **The rule changed**: sum as a running total, and loops with the same steps. This is the only step that changed the output. It removed the `if` blocks around totals, the `once` cell from the grid example, and the list of costs from the invoice example. It also had a cost: a total that might never be read ran up front. Step 5 paid it back.
5. **A whole loop can wait in a `once` cell** (decided 2026-12-15: "loops need to be able to go in a once cell when necessary"). See "A loop that waits" above. In a sweep of 20,000 random programs the share the compiler can vouch for as exact went from 86% to 97%.

6. **Case splits** (2026-12-15). Built in two stages: first every `choose` as an expression, with a `once` cell wherever a case needed more than that, which is always right; then the `if` statement on top. The first stage passed a sweep of 20,000 random programs with splits before the second was begun, so the second could be judged against it: same answers, same counts, fewer cells (about a third fewer programs with a cell, when every arithmetic node is made costly).

7. **Records for what one case worked out** (2026-12-15). See "The second loop and a split". Only `store.ts` changed in kind; the rest of the back end learned to skip the tag check on a record it made, and to report honestly when a saved record makes a first loop do work nothing needed. A third random sweep was added for it, of programs built to have a split inside a flow that needs its own result, because the general sweep reached that shape in fewer than one program in a thousand.

8. **Held values** (2026-12-15). `hold` and `ask`, and the first use of them: a value both loops need that no record can carry. See "Held values". Of 20,000 programs built to have a split inside a flow that needs its own result, those with something worked out twice went from about one in ten to 34. (Part of the earlier figure was a false alarm, found on the way: reading a saved field again had been reported under the name of the costly value the field came from.)

9. **Every saved value starts out held** (2026-12-15). See "Held values". `store.ts` holds whatever it saves; a new last pass of the back end (`settle` in `compile.ts`) takes the hold off wherever the value is worked out anyway. No example changed. Of every hundred values a first loop saves in the third sweep, the hold comes off about ninety-eight: forty-seven because a loop is sure to want the value, twenty-three because nothing costly goes into it, twenty-eight only because a total riding along works it out regardless. Two stay held, in about one program in twenty. The share of that sweep the compiler can vouch for as exact moved only from 5,976 to 6,188 of 20,000, and the number where the count shows wasted work on the inputs tried did not move at all (1,701, then 1,700). That is the twenty-eight: the saved value is no longer what forces the work, the total is. See open question 3.

10. **The uses under one loop are judged together** (2026-12-16: "sharpen the report first"). A total read in both branches of a choice inside a second loop is read on every step of that loop. It was judged as "may never be needed", because each use was looked at alone and a use inside a branch says exactly that. Now the uses of a value under one loop of its block are gathered first: the reasons of the uses one loop down, and "no telling" for anything deeper. If they add up to "every step", the value is needed when that loop takes a step. This is a change to *when a value is needed*, so it changes code as well as reports: a costly value read in both branches of a choice in a loop, or on every step and once more inside a branch, now waits in the loop's `if (list.length > 0)` where it used to become a `once` cell. No example changed. In the third sweep the programs the compiler can vouch for as exact went from 6,188 to 6,915 of 20,000, and those with a saved record among them from 3,542 to 4,261; the number where the count shows wasted work stayed at 1,700, as it should, since only the judging changed. What is still reported there: a total or list riding along in its `for` is named in 7,822 of the 20,000 programs (wasted work shows in 1,316 of them on the inputs tried), and only a saved list in another 5,261 (384).

11. **A list that may not be wanted gets a loop of its own** (2026-12-16). See "A list that may not be wanted". This is the step that makes lazy the default: a fill shares its `for` only where that is sure to waste nothing. No example changed in its code; one was added (`giftPostage`), and three fixed tests now have a total waiting in a cell. In the plain sweep of 20,000 the programs the compiler can vouch for as exact went from 19,489 to 19,930. In the third sweep they went from 6,915 to 12,800, and the programs where the count shows wasted work on the inputs tried from about 1,700 to 15. The other reported ones (7,185) waste nothing on the inputs tried: the report on saved lists is cautious, see open question 10. One figure went the wrong way: programs with an inner list made twice rose from 35 to 84 in the third sweep, because a split-off loop is one more reader for such a list.

12. **Loops that were one loop go back into one `for`** (2026-12-16). See "A list that may not be wanted". One example changed: `giftPostage` went from three loops to two. It is rare in random programs: loops were put back together in 25 of the plain 20,000, 2 of the 20,000 with splits, and 357 of the 20,000 in the third sweep. That is as it should be. Of the pairs that could be put together by shape (same block, same list, from one loop), 98 in 100 in the plain sweep are turned down because one reads the other's list. In the third sweep about half are, and nearly all the rest because one of them would then ride at a cost, which is the reason it was split off; under 2 in 100 go together. Not one was turned down only because of the cautious report on saved lists (3,000 programs of the third sweep looked at). The counts of exact programs did not move in any sweep.

13. **The option flow** (2026-12-16). See "A value that may be missing". The language grew by one word: a loop can be `maybe`, and so can a fill. The front end grew by two lines. The back end needed more than that, though nothing in it is about flows: how such a loop is written (`if`, or `? :`), its entry being the tested value, never waiting when there is nothing costly in it, and one saved record in place of a saved list. Six examples were added and no old one changed. Three sweeps were added, the three old ones with option flows mixed in, so there are six. Of 20,000 programs each: with option flows alone, 15,943 ask whether a value is there, 7,184 have a filter, and 19,941 are vouched for as exact; with case splits too, 13,244, 7,611 and 19,959; with a split inside a flow that needs its own result, 6,925, 2,556 and 16,738 (174 with an inner list made twice). The three old sweeps moved by two programs (the plain one: 19,930 exact to 19,928) and by a few more loops put back together (25 to 37, 2 to 5, 357 to 359), all from the first of the two old mistakes below.

14. **A flow is control, not data** (2026-12-17). See the end of "A value that may be missing". Nothing changed in the intermediate language or the back end, and no example's code changed. The program encoding changed: an uncollect says how it opens a flow and a collect says what it makes of one, where both used to name a kind of flow; the kinds of flow are now `iter` and `option`.

15. **A loop that stops early** (2026-12-17). See "A loop that stops early". The first commute: an option flow taken out of the iter flow it was opened in. The language grew by a kind of fill (`every`), a kind of definition (`x != null`), and a second way for a loop of one step to be decided (`when`). The front end grew by one case. In the back end: the flag and the `break`, the rule for when the `break` may be written, the split that keeps a loop that breaks away from one that has to finish, and dropping a test that the `break` has already settled. The faithful rule (costly work waits until every step is known to pass) needed nothing new: it is step 11 at work. Five examples were added and no old one changed. Three sweeps were added, the three kinds of program with commutes mixed in, so there are nine. Of 20,000 programs each: with commutes alone, 11,270 have a result that depends on a commute, every one of them has a `for` that breaks, and 19,184 are vouched for as exact (of the 816 reported, the count shows wasted work in 2 on the inputs tried); with case splits too, 19,029 depend on a commute, 19,028 break, and 19,572 are exact (428 reported, wasted work in 13); with a split inside a flow that needs its own result, 15,858, 15,858 and 17,768 (2,232 reported, wasted work in 15; 71 with an inner list made twice). The six older sweeps did not move, but for one program (options with feedback: 16,738 exact to 16,739).

Two mistakes were caught by the random sweep during step 4, both in what the compiler *reports* rather than in the code it writes. A list and its running total, filled from one value, were each excusing the other ("that value is worked out anyway"). And "the same steps as that loop" was taken to be enough without checking that the other loop runs at all.

Two more were caught during step 5. A first loop was saving values whose only real reader now waited in a cell, so they could be worked out for nothing, and nothing said so (a report mistake again). And a value was written outside the `if` block that held the list it read, which does not run at all. That one came from treating "when is it needed" and "where must it be written" as one question; they are now two (see "A loop that waits").

Two more during step 6. "Only exists in a case" was at first passed on through a `choose`, so a merged value, and everything after it, was treated as still inside the case. And one `if` for two merges was written even when a loop sat between them (the second merge needed a list, and the loop that filled it needed the first merge), which put the `if` before a list it read. The rule "none needs another" now follows what statements bring with them: a list brings everything its `for` fills.

Two more once the random test was made sharper. At first its records had the same fields in every case, so a read outside its case would have gone unnoticed; now each record carries a field named after its case (`piece.a.n`), and reading it in any other case stops the program. That caught: an `if` statement with loops in its branches was treated as cheap, like a `? :`, and so ran before anything needed it; an `if` statement is now as costly as what its branches hold. And a value from one case was written as a plain `const` inside a branch of a *different* split's `if`, as if any branch would do; only the branch for its own case will.

Eight more during step 7, all found by the third sweep, and all but two in what the compiler reports. The two in the code: a value saved in one case's record was read in the second loop without going through its case, and so was read on steps whose record does not have it, which stops the program (every read of a case's saved value now goes through `as`; values used in several cases but not all, which had been saved in each of those records, are now left alone and reported as worked out twice). And a yes/no record's tested value was read into a name the second loop already used for its own copy of that value; the second loop now uses its own copy when it has one.

Nine more during step 9, again all found by the third sweep. Six were in the code, and five of those stopped the program rather than giving a wrong answer. A held choice was written as an `if` statement, where a cell was expected. A cheap value from one case was written inside its branch while the cell that reads it was written outside. A hold made by an earlier rewrite of the same function was taken for one the first pass still carries (a second loop was then asked to wait on itself). Three times a value was saved plain and read as a cell, or the other way round, after several rewrites of one function: the note of which read goes with which hold was kept beside the function and fell out of step with it. It is no longer kept; the pairing is read off the function itself. And one value was put in a record twice, once held and once as the value a split tested, so that two reads went by one name. The other three were in the report. A value was counted as "needed in every branch of an `if`, so needed whenever the `if` is written", though the `if` settled two values and the one that needed it was not itself sure to be wanted; saved records had hidden this, by needing everything. A total riding along and the record of what it adds were each excusing the other (the same mistake as in step 4, in a new place). And a read that had just lost its hold was still counted as costing nothing.

One more during step 10, and it was older than the step. A value was saved by a first loop, worked out there only because a total riding along added it up, and read only by a *third* loop, out of a record the second loop carried along whole. Nothing reported it: the check on a saved list looks at what the loop walking that list reads, and that loop read nothing of it; it only passed the record on, which costs nothing. Until now another report on the same programs had covered for this, and that other report was the blunt one this step removed. The list is now reported when its hold comes off in that situation. The first version of the fix reported every list whose hold came off for a riding total, which is what the text here had claimed all along; that turned 270 exact programs in 20,000 into reported ones, so it was narrowed to the case the older check cannot see.

About a dozen during step 11, found by all three sweeps; most stopped the program or the compiler rather than giving a wrong answer. The ones worth remembering. Riders were first judged while every saved value was still held, so everything looked unwanted and far too much was split off; then the holds were taken off for good before judging, and a later split removed the reader that had justified one. Hence the trial copy. A split-off total reused, as its saved list, the very list it was being split from. A value saved plain because "its split's record needs it" was saved plain even where no record was made. A compiler-made record forced the test of its split on every step, wanted or not; records are now held like any other saved value. A read of a held value inside a record that a later rewrite moved lost track of its hold. One gave a wrong answer: a compiler-made copy of a list took the name of the loop entry it was read from. And the last: a total read as the value for one case of a choice was counted as read on every step.

One during step 12, caught by a fixed test before any sweep ran. "Neither reads a list the other fills" was first asked list by list. But a total and a list filled by one loop come out of one `for`, so needing the total needs whatever the list needs: the scaled values needed the total of `ys`, the loop over `ys` also needed the squares, and putting the two loops over `xs` together made a loop that waits on itself.

Two during step 13, both found by the new sweeps, and both older than the option flow: each was reproduced on the code as it stood before, with no option flow in the program. Option flows only made the shapes common enough to be drawn, since any number can be opened as an option where a list loop needs a list. The first was wasted work with no report. A list yielded from *inside an inner loop* was taken to cost nothing whenever the value yielded was not an op ("it is worked out anyway"); but the inner loop's entry is not an op, and making it takes the inner loop and the list it walks. So such a list rode along in a `for` that ran for another list's sake. Now "worked out anyway" is only said of a yield in the loop's own body, and the rest is left to the piece-by-piece check, which counts inner loops. The second gave a wrong answer. A total over every step of an inner loop was read, in the second pass, only in one case of a split tested inside that loop; the second pass adds the total up again from saved records (the list made twice of open question 7). The value added up was saved only in that one case's record, because the case of the step that *reads* the total was carried over to every step that *feeds* it. A case is now left behind when a read crosses into a list made by the loop the case was tested in (`follow` in `store.ts`). Both have a fixed test now.

Five during step 15. Three were found by hand-written programs before any sweep ran, and were clumsy code, not wrong code: two commutes one inside the other went through a saved list, because "this work is done anyway" did not recognise a loop's steps when they were asked for from inside a `when` loop; a second loop over values the first had already tested asked again whether each was there; and a program's own result list, walked by a loop that may stop, was reported as possibly wasted, though it is handed back whole. Two were found by the sweeps at 20,000, and neither is about stopping early as such. A saved cell and the same value worked out again were given one name in one block (a held value goes by the name of the value it holds, and the check that keeps such names apart did not look through the hold), so a list meant for cells was handed plain values and the program stopped. And two lists saved by one loop each vouched for the other, "that work is done anyway for the other list", when the only loops reading either may stop before the end: the mistake of steps 4 and 9 a third time. A saved list that no reader vouches for can no longer vouch for another. Both have a fixed test now.

The six in the reports all come from one fact: saving a case's value makes the first loop work it out, so the saving is only free if the second loop then reads it every time that case comes up. Nothing said so at first. Then "every time that case comes up" was judged too kindly, three ways: a read inside a choice that can never pick it (a choice written inside another case of its own split) counted; a read that also waits for a second, unrelated split counted; and when a second loop was itself given a second loop, the reads that moved there were forgotten, so one reader was vouching for a record another reader only partly used. A shortcut took the entry of a *saved* list for something that costs nothing, like the entry of a list the program was given, when reading it is what makes the first loop run. And one hole was older than step 7 and only came to light now: a list whose one use was to be gathered, whole, into a list nobody read counted as wanted. A list is now wanted only by something that is itself wanted.

## Smaller decisions

- **One yield per fill, for now.** Two yields to one list would need an order between them, and a block has none.
- **The data keeps the order things were written in.** It means nothing (rule 1), but the back end follows it where it is free to, so the JavaScript comes out in the order the program was built.
- **Unused entries stay.** The front end writes every node, used or not. "Only if needed" makes them free, and dropping them is not its job.
- **Two shapes for one language.** Nested blocks are the definition. The back end works on the same thing as a flat table, where each entry says which block it is in, because rewriting and asking questions are both easier there. `flatten` and `nest` go between them.
- **Checks live in the front end.** A program that does not make sense is refused there, in terms of wires and flows. The intermediate language only refuses what is malformed as data (a yield to a list no loop declares).

## Open questions

1. **Should an `if` stand in for a `once` cell more often? Decided 2026-12-15: no.** A cell is always right, and it is the wordy form: a helper, a wrapper, and `total()` at every use. An `if` is the plain form, and it is only right when the code can find out, cheaply and in advance, whether anything is going to ask. Today it can in one case (one loop, in the same block, taking a step), and that is where it stays.

   Two ways to widen it were on the table, both exact, and neither is being built:

   - **Ask the whole nest.** In the budget example the total is needed exactly when some month has an expense, and that can be asked directly: `if (months.some((month) => month.length > 0))`. It only works when each inner list is cheap to reach from the outer entry, and it costs a second look at `months` and a callback in the output.
   - **Ask several lists.** A value two unrelated loops need could wait in `if (orders.length > 0 || refunds.length > 0)` around both loops. It gets heavy past two or three lists.

   Why not: it would buy little. A total like this usually feeds a result that is itself only wanted now and then, so the loops around it end up in a cell anyway, and with cells already in sight one more is no loss of readability. The cases an `if` could rescue are the few where the total's cell stands alone. And once flows can skip steps (case and option flows), whether anything asks will depend on the data in each step, which no test in advance can know. The cell is the form that keeps working.

   What was checked while deciding: an inner `once` *is* dropped when the outer cell running makes it certain to be needed (it is then written plainly inside the outer cell; see "A loop that waits"). In the budget shape it is not certain: if the shares are asked for and no month has an expense, the loops run, find nothing, and nobody reads the total. So both cells stay there. Dropping the inner one would mean settling for "right unless every list is empty", which gives up the guarantee and was not chosen.

2. **Saved lists are needed whole.** By rule 3, a second loop that walks saved values needs all of them, even if it uses some only on some steps. *Answered 2026-12-15 by holding them:* a saved value is worked out to be saved only if it was going to be worked out anyway (see "Held values"). A value that a total riding along worked out for nothing was what remained; that total now gets a loop of its own (question 3).
3. **One `for`, several fills, not all wanted.** *Answered 2026-12-16:* a fill that takes work of its own and may not be wanted gets a loop of its own, which waits (see "A list that may not be wanted"). Loops that can share a `for` again after the splits are put back together (step 12). What is left is tidiness, not correctness. A loop over a saved list is never folded back into the loop that fills the list, even where nothing stands between them. A split-off loop that shares a value with its old loop reads a saved list where walking the original list again would often read better. And two splits of one loop can save nearly the same thing in two lists (`savedOrders`, `savedOrders2`).
4. **Is a yield to an outer list the right way to write a join?** It is direct, and it means a join costs nothing: no flattening step to undo. The alternative, inner lists flattened afterwards, would reintroduce the bottleneck the visual language exists to avoid.
5. **Which other kinds of fill?** See "What the rule does not reach yet". A general fold would cover sum, count, maximum and the rest, and is also what state from the previous step will need.
6. **Does it leave room for what is coming?** The option flow was the first test of this, and it held: an option flow is a loop that takes at most one step, the same `loop`, written as an `if` (see "A value that may be missing"; built 2026-12-16). The rest is still a sketch, not a plan. Two aligned flows are one loop over two lists in step. State from the previous step is a fill whose current value can be read inside the loop (a running total is the simplest one, read only at the end). Early termination was the second test: natural in a lazy language, since nothing past the stopping point is ever asked for, and the first kind of it (an option flow commuted out of a loop) does print as a clean `break` (see "A loop that stops early"; built 2026-12-17). It took one new kind of fill and one new way for a loop of one step to be decided. The others should each be tried on paper before the language grows.

7. **Saving a value that only exists in a case: what is left.** The plain shape is handled by a record per case (see "The second loop and a split"). Where no record can carry a value (the second loop needs it in more cases than the first had it in; it is needed in two cases of three; it sits outside an inner loop and is needed only in a case inside it), the value is held: see "Held values" below. What is left is the same for a whole *list*: an inner loop whose list both loops need, where no step of the first is sure to make it. A list cannot be held yet, so it is made twice, and reported (`compileDetails(program).twice`).
   (A total that rode along in a first loop and was worked out for nothing used to be noted here as a price; it now gets a loop of its own, question 3.)
8. **Should a merge pull the code after it into the branches?** Today `let x; if (...) { x = a; } else { x = b; }` and then the use of `x`. A person often writes the use in each branch, or returns from each. That is a different program shape (the continuation copied into every case), and it matters most for early termination: a loop that stops is written with a flag and a `break` today, where a person would often `return` from inside the loop.
9. **A choice inside a case of its own split.** Nothing stops a diagram from merging a split's cases inside one of that split's own cases, and random programs do it often. The inner choice can only ever pick one way, but it is written out in full: `y ? n : f(y ? y : total())`. Worse, the value in the arm that can never be picked may be what makes a flow "need its own result", so a second loop and a saved record are made for a value nobody can ask for (the compiler reports the wasted work as `eager`). Replacing such a choice by the one value it can have, before anything else looks at the function, would fix both. Not done; a person is unlikely to draw it.
10. **The reports are cautious about saved lists.** In the sweep built for saved records (20,000 programs), 7,200 are reported as possibly doing work nothing needed, and the count shows such work in 14 of them on the inputs tried. The report is safe, not sharp. What is named is a saved list every time (in a sample of 600): the compiler could not show that everything the first loop worked out, to save, is then read by the loop that walks the list. Why it cannot is not yet looked into; the place to start is the check on a saved list, which has grown rule by rule. Also still blunt: uses two loops down are "no telling", even when every step of both loops reads the value.

## Sources

- R. S. Bird, "Using circular programs to eliminate multiple traversals of data", *Acta Informatica* 21 (1984). <https://dx.doi.org/10.1007/BF00264249>
- U. Kastens, "Ordered attributed grammars", *Acta Informatica* 13 (1980). <https://unpaywall.org/10.1007%2FBF00288644>
- J. P. Fernandes, J. Saraiva, D. Seidel, J. Voigtländer, "Strictification of circular programs", PEPM 2011. <https://jvoigtlaender.github.io/FSSV11.html>
- S. Peyton Jones, W. Partain, A. Santos, "Let-floating: moving bindings to give faster programs", ICFP 1996. <https://www.microsoft.com/en-us/research/publication/let-floating-moving-bindings-to-give-faster-programs/>
