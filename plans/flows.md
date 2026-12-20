# Flows in Detail

In [core-model.md](core-model.md), we introduced flow wires (on the left of values) and case wires (on the right of values). This document covers how flows are operated on, how they relate to one another, how time-travel authoring works, and an important implementation constraint for lazy streams.

---

## Natural operations on flows

Most routine control flow in functional programming is monadic plumbing — `map`, `flatMap`, `filter`, `sequence`. In Haskell, those combinators often end up woven throughout your business logic. In Monumynt, flow wires pull that plumbing off to the side so the value wires stay focused on the actual computation.

The four basic ("natural") flow operations are:

### Uncollect and collect (families)

- **Uncollect** creates a new flow from a value. Different kinds of uncollect create different kinds of flows — a list uncollect opens a list into a list flow and an element wire; an option uncollect opens an optional value into an option flow and an inner value wire; an async uncollect opens a promise into an async flow; and so on.
- **Collect** closes a flow once all the steps inside it have been wired up. There can be multiple kinds of collect for the same flow: for example, collecting a list flow back into a list, versus collecting only the final value reached (such as a sum). Some flows, like I/O, have no collect operation at all.

**A flow is control, not data** (thinking of 2026-12-17; the rest of this document still says "list flow" and has not been reworked). Take a lookup that can fail. Draw it as a function with two output ports: an option flow, and the value. The caller wires the value on and closes the flow however suits. No "optional value" was ever made, so nothing had to be decided about how one is encoded.

- A kind of flow does not come with a type of value. We were importing the Haskell idea that the type *is* the control behaviour (the list type is the list monad). This language has no types so far, and its control works without them.
- A flow has no encoding of its own. An uncollect and a collect together are a rule for how to build the program between them.
- So there is no one collect that belongs to a flow. An option flow can be closed into a nullable value, joined into the flow around it, closed with a default value (the same as turning it into cases and merging), or, if the language gets an option value one day, closed into one.
- A JavaScript value that may be `null` gets into an option flow by a case split on it and then turning the case into an option flow, or by a shortcut straight from the nullable value. (The compiler has the shortcut: a nullable uncollect.)
- Function ports that give a flow are wanted: they say what the function means. A function with an option flow output port reads as "this can fail".
- The option flow stays a kind of its own. It steps like an iter flow of at most one step, but nobody reads an iter flow as "this can fail".
- Perhaps there is no list flow either, only an **iter flow**, with the list uncollect as one way of making it and the list collect as one way of closing it (a collect that keeps only the last result would be another). Then the list flow and the stream flow may not be different flows, only different uncollects and collects of the iter flow.
- None of this rules out a standard option encoding, or static analysis, later. They are just not needed to build flows.

### Join (pure flow operation)

**Join** is monadic `join`. It takes two nested flow wires — an outer flow and an inner flow — and produces a single combined flow wire. Crucially, **no value wires participate**: the values keep flowing untouched to the right.

```diagram join
j join
"outer flow" -> j.outer
"inner flow" -> j.inner
j -> "combined flow"
"value" -> "value"
```

![diagram join](diagrams/join.svg)

Join works in two ways:

- **Same flow kind:** flattening a nested list (`flatMap`), or sequencing two I/O flows into one.
- **Different flow kinds (filtering):** joining a list flow with a nested option flow keeps only the elements where the option was defined. Filtering is not a separate construct — it is just a cross-kind join.

Here is the same-kind join in a small program: every tag of every post, in one list. Each post's tags are opened as an inner list flow, the join makes one flow of the two, and a single collect closes it:

```diagram allTags
uncollect1 uncollect
op1 ".tags" (a) -> (out)
uncollect2 uncollect
join1 join
collect1 collect
"posts" -> uncollect1.in
uncollect1.flow -> join1.outer
uncollect1.el -> op1.a
op1.out -> uncollect2.in
uncollect2.flow -> join1.inner
uncollect2.el -> collect1.el
join1.out -> collect1.flow
collect1.out -> "result"
order wire uncollect1.flow < op1
order wire uncollect1.flow < wire uncollect2.flow
```

![diagram allTags](diagrams/allTags.svg)

Compiled to JavaScript, the join is not a step that runs. It only says which list the collect fills: one list, declared outside both loops. Nothing is flattened afterwards, because no list of lists was ever built:

<!-- compiled: allTags -->
```js
function allTags(posts) {
  const result = [];
  for (const post of posts) {
    for (const tag of post.tags) {
      result.push(tag);
    }
  }
  return result;
}
```

And here is the cross-kind join, the filter: the addresses of the people who have one. Each person's email may be missing. It is opened as an option flow inside the list flow of people, the join makes one flow of the two, and a single collect closes it:

```diagram replyTo
uncollect1 uncollect
op1 ".email" (a) -> (out)
uncollect2 uncollect "uncollect nullable"
join1 join
op2 ".toLowerCase()" (a) -> (out)
collect1 collect
"people" -> uncollect1.in
uncollect1.flow -> join1.outer
uncollect1.el -> op1.a
op1.out -> uncollect2.in
uncollect2.flow -> join1.inner
uncollect2.el -> op2.a
join1.out -> collect1.flow
op2.out -> collect1.el
collect1.out -> "addresses"
order wire uncollect1.flow < op1
order wire uncollect1.flow < wire uncollect2.flow
order wire uncollect1.flow < op2
order wire uncollect2.flow < op2
```

![diagram replyTo](diagrams/replyTo.svg)

Compiled, the list flow is the `for` and the option flow is the `if` inside it. The join again is not a step that runs: it says that the collect's list belongs outside both, so a person with no email simply pushes nothing. ("Missing" is JavaScript's `null` or `undefined`.)

<!-- compiled: replyTo -->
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

Collected on its own, without the join, the same option flow gives one value per person instead: the address, or nothing. That keeps the gaps where the filter drops them.

### Sequencing commute (pure flow operation)

**Sequencing commute** is monadic `sequence`. Like join, it operates purely on flow wires with no value wires participating, reordering two nested flows:

```diagram commute
c commute
"list flow" -> c.outer
"option flow" -> c.inner
c.inner' -> "option flow"
c.outer' -> "list flow"
"value" -> "value"
```

![diagram commute](diagrams/commute.svg)

Notice the contrast with join on the exact same pair of flows (`list` with a nested `option`):

- `join(list, option)` **filters** the list, keeping only the defined elements (result: a list).
- `commute(list, option)` **sequences** the option out of the list, stopping on the first undefined element (result: the whole list inside one option flow, which takes its step only if every element was defined).

A concrete case: a quote is the price of every item, and there is no quote if any item has no price. Each price is opened into an option flow inside the list flow of the items. The commute takes the option flow out; inside it the list flow is collected as usual, and the option flow is collected last.

```diagram priceList
uncollect1 uncollect
op1 ".price" (a) -> (out)
uncollect2 uncollect "uncollect nullable"
commute1 commute
collect1 collect
collect2 collect "collect nullable"
"items" -> uncollect1.in
uncollect1.flow -> commute1.outer
uncollect1.el -> op1.a
op1.out -> uncollect2.in
uncollect2.flow -> commute1.inner
uncollect2.el -> collect1.el
commute1.inner' -> collect2.flow
commute1.outer' -> collect1.flow
collect1.out -> collect2.el
collect2.out -> "quote"
order wire uncollect1.flow < op1
order wire uncollect1.flow < wire uncollect2.flow
```

![diagram priceList](diagrams/priceList.svg)

Compiled, this is a `for` with a `break`. Nothing in the diagram says "stop": the first item with no price settles the answer, so nothing asks about the items after it.

<!-- compiled: priceList -->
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

Two things follow from flow wires being ordinary wires that can be used more than once.

- **The commute does not use the list flow up.** The same flow wire can also be collected as it was, beside the commute, and that collect sees every element. Compiled, the two are separate loops: one that runs to the end, and one that may stop.
- **Work inside the commuted flow waits for the answer** (decided 2026-12-17). Suppose each price is looked up with a slow call, and the lookups are collected through the commute. Should the lookups run as the loop goes, and be thrown away if a later item turns out to have no price? The diagram cannot say: the commute is drawn to the side of the value operations, so neither comes first or second. And an option flow is explicit, so the program may well expect a missing element. So the general rule decides (a node runs only if its value is needed): no lookup runs until every element is known to be there. Compiled, a first loop only tests, and a second loop does the work if the first found nothing missing. Work that costs nothing stays in the one loop, as above.

### No dangling flow operations

Flow operations are pure, just like value operations in a functional language: an unused output has no effect. You cannot leave a `join` or `commute` dangling as a side-effecting "assertion" — its output flow wire must actually feed downstream into a `collect` (or into the top-level I/O flow) to take effect.

---

## The election rule

There is one important design rule for sequencing commutes. [Stopping early](early-termination.md) works through the drawings, how to grow an election while editing, and how to tell the two results apart at a sub-diagram's boundary. The compiler currently refuses the second shortening rather than implementing the choice.

Suppose you are iterating over a list, and each element can fail in two independent ways — say, Error A (from one check) and Error B (from another). What happens if you commute Error A out of the list flow, and then commute Error B out of the list flow?

You do *not* get "stop at the first error, whichever happens first." Instead, commuting Error A first gives Error A global priority over Error B: if element #1 fails with B and element #5 fails with A, Error A wins — silently reversing the order in which things actually happened. (And over an infinite stream, scanning ahead for Error A before noticing Error B at element #1 would never even finish.)

Because stacking two shortening commutes like that almost never means what a programmer intended, Monumynt enforces **the election rule**:

> Once a flow has been shortened by a sequencing commute, you cannot shorten it with another sequencing commute without being explicit about how the two stop conditions combine.

One way to combine them would be to merge both errors into a single error flow inside the loop, commute it out once, and split them again outside — but forcing you to merge and split creates a bottleneck. The non-bottleneck solution is a **barrier commute** that commutes both error flows out of the list *in parallel* in one step, preserving each error wire's separate identity while stopping at whichever triggers first in iteration order. Better still, if a user writes a time-travel program that simply handles both errors at the end without drawing explicit commutes, the editor can infer the barrier commute automatically so the user does not even have to think about the election rule.

---

## I/O is a flow

Side effects — reading files, writing to a database, logging — do not use a special handle or token mechanism. **I/O is simply a flow kind.**

- Each I/O operation outputs an I/O flow wire.
- Joining two I/O flows sequences them. Because `join` is asymmetric (it has a first branch and a second branch), the order in which two I/O operations run is completely determined by the join.
- Commuting an I/O flow out of a list flow sequences each iteration's I/O operations in list order. Like other sequencing commutes, this can be drawn explicitly or inferred.
- There is **no `collect` for I/O**. Every I/O flow in a program must ultimately join into one top-level I/O flow.

This is a concrete example of visual correctness: because there is no `collect` for I/O and every `join` is asymmetric, you can look directly at how the I/O wires join together on the diagram and *see* that all I/O operations happen in a single, well-defined sequence.

---

## Time-travel vs. no-time-travel programs

Suppose you have two independent lists, `xs` and `ys`. You uncollect `xs` to get `(f1, x)`, you uncollect `ys` to get `(f2, y)`, and then you add `x + y`.

At the point where you uncollected `xs` and `ys`, neither knew anything about the other. Yet to compute `x + y`, one loop has to be nested inside the other — you just haven't said which one yet. Even if you later collect one flow and then collect the other, that information only arrives *after* the addition.

We call a program like this a **time-travel program**. Imagine compiling the diagram top-to-bottom into JavaScript or C: you have to write the outer and inner loops *before* you write `x + y`. Writing `x + y` over two previously independent flows feels like reaching back in time to say, *"earlier, when I opened those two lists, I actually needed one of them nested inside the other."* (The two loops, as compiled, are shown under [Hierarchy](#1-hierarchy-descent) below.)

### The ground-truth rule

The defining feature of a **no-time-travel program** is that every flow's nesting is explicit before its values are combined. A diagram is allowed to violate this — that is what makes it a **time-travel program** — but to define what a program actually does, we always translate it into a no-time-travel program.

### Authoring with time travel

Even though no-time-travel programs define execution, users **should** be able to write time-travel programs — and often will prefer to, because it is much more natural to uncollect two inputs first and combine them later.

The contract between the two:

1. Any completed time-travel program must be convertible into a no-time-travel program. When more than one valid conversion exists (for instance, nesting vs. inserting a sequencing commute), the editor picks one — though deciding which conversion is the simplest will sometimes involve judgment calls.
2. Whatever structure the editor infers (nesting, sequencing commutes, barrier commutes, etc.) is displayed **faintly** on the diagram so you can see what will actually happen and draw it solid if you want something different.

Of course, while you are mid-edit, a diagram will often be unfinished (missing connections or dangling wires). Supporting unfinished diagrams is a broader editing requirement, and its interaction with time travel is straightforward: a program being unfinished is one reason the editor may not yet be able to infer a complete no-time-travel form.

---

## Relationships between flows

Turning a time-travel program into a no-time-travel program raises a broader question: what structural relationships can exist between two flows?

### 1. Hierarchy (descent)

To turn our `xs` + `ys` example into a no-time-travel program, one of the uncollects must be identified as **descending from** the other — placing its flow wire immediately to the right of the parent flow wire on the flow stack:

```
  Independent (time-travel):        Nested (no-time-travel):
    [f1 | x]  and  [f2 | y]           [f1 | f2 | x, y]   (f2 descends from f1)
```

Once `f2` descends from `f1`, their values can be combined, they can be collected in order, or they can be passed to `join` or `commute`.

Here is the `xs` + `ys` example as a no-time-travel program. The dotted line says that the uncollect of `ys` descends from the flow of `xs`: the list `ys` is opened again for every `x`. The inner flow is collected first, into a row of sums, and the outer flow collects the rows:

```diagram sumTable
uncollect1 uncollect
uncollect2 uncollect
op1 "+" (a b) -> (out)
collect1 collect
collect2 collect
"xs" -> uncollect1.in
uncollect1.flow -> collect2.flow
uncollect1.el -> op1.a
"ys" -> uncollect2.in
uncollect2.flow -> collect1.flow
uncollect2.el -> op1.b
op1.out -> collect1.el
collect1.out -> collect2.el
collect2.out -> "result"
wire uncollect1.flow ~~ uncollect2.flow :flow
uncollect2 below uncollect1
order wire uncollect1.flow < wire uncollect2.flow
order wire uncollect1.flow < op1
order wire uncollect2.flow < op1
```

![diagram sumTable](diagrams/sumTable.svg)

The compiled code has exactly the nesting the diagram states, which is why the nesting has to be known before `x + y` can be written:

<!-- compiled: sumTable -->
```js
function sumTable(xs, ys) {
  const result = [];
  for (const x of xs) {
    const row = [];
    for (const y of ys) {
      row.push(x + y);
    }
    result.push(row);
  }
  return result;
}
```

This hierarchy is a **partial order**, not a total order. If two uncollected lists never interact, they stay completely independent with no hierarchy between them.

### 2. Cross (rectangular) vs. ragged nesting

Even when `f2` sits inside `f1`, there is an important distinction between two kinds of nesting:

- **Cross (rectangular):** `f2` does not depend on the elements of `f1` (like uncollecting two independent lists `xs` and `ys`). Because the grid is rectangular, the two flows can be **transposed** — swapping inner and outer order makes complete sense.
- **Ragged:** `f2` *does* depend on the current element of `f1` (like uncollecting a list of lists whose inner lengths vary). Here transposition is meaningless, though `join` (flattening) works naturally.

### 3. Alignment (zipping)

Two flows can extend along the **same iteration axis** — matching one-for-one by position, rather than nesting as a cross product. When two flows are known to align, their values can be zipped together position-by-position.

### 4. Extra structure on specific flows

Beyond these relationships, some flow kinds carry extra structure beyond the basic natural operations. For example, a list flow or stream flow has a built-in sequence order, which makes it meaningful for a thread (see [open-design.md](open-design.md)) to refer to the "previous" or "next" element — whereas an unordered collection or a set of concurrent jobs has no such order.

---

## Multi-collect, lazy streams, and garbage collection

Because Monumynt is referentially transparent, collecting a flow does not consume it. Wherever it makes sense, you can collect the same flow more than once independently. (For flows like I/O, collecting does not exist; for lists or streams, collecting twice simply produces two outputs derived from one uncollect.)

For example, one list of words collected twice, once as the words in capitals and once as their lengths:

```diagram shout
uncollect1 uncollect
op1 ".toUpperCase()" (a) -> (out)
collect1 collect
op2 ".length" (a) -> (out)
collect2 collect
"words" -> uncollect1.in
uncollect1.flow -> collect1.flow, collect2.flow
uncollect1.el -> op1.a, op2.a
op1.out -> collect1.el
collect1.out -> "loud"
op2.out -> collect2.el
collect2.out -> "lengths"
order wire uncollect1.flow < op1
order wire uncollect1.flow < op2
```

![diagram shout](diagrams/shout.svg)

One uncollect is one loop, however many collects close it. The compiled code walks the words once and fills both lists as it goes:

<!-- compiled: shout -->
```js
function shout(words) {
  const loud = [];
  const lengths = [];
  for (const word of words) {
    loud.push(word.toUpperCase());
    lengths.push(word.length);
  }
  return { loud, lengths };
}
```

Lazy, pull-based streams are a particularly natural fit here — among other conveniences, cancellation comes for free when nothing demands a stream anymore. *(Push-based flows may still be supported later once worked out cleanly.)*

However, **multi-collect on lazy streams introduces a real garbage-collection constraint** that matters for both the compiler and the language design:

- Suppose you uncollect a stream, compute some intermediate values along it, and collect the stream twice into two independent output streams.
- Each intermediate value exists along the iteration axis, and may be used by one output stream, the other, or both.
- If one output stream pulls far ahead of the other — or only reads a subset of the intermediates — naive sharing can keep old intermediate values alive indefinitely instead of letting them be garbage-collected.

To ensure that values which can no longer be reached are actually garbage-collected, the compiler splits shared intermediate computations into separate **intermediate streams**, so each consumer only retains references to what it still needs.

This implementation trick connects directly back to the language model above: when the compiler splits a diagram into intermediate streams and recombines them downstream, it has to know which intermediate streams **align** along the same axis so they can be zipped back together.

---

## Where to go next

- [core-model.md](core-model.md) — wires (value, flow, case), barriers, avoiding first-class functions, and guiding principles.
- [open-design.md](open-design.md) — the areas that still need real design work: threads (state and recursion), non-natural operations on flows (early termination, backtracking search), reusable sub-diagrams, and facets.
