# Flows in Detail

In [core-model.md](core-model.md), we introduced flow wires (on the left of values) and case wires (on the right of values). This document covers how flows are operated on, how they relate to one another, how time-travel authoring works, and an important implementation constraint for lazy streams.

---

## Natural operations on flows

Most routine control flow in functional programming is monadic plumbing — `map`, `flatMap`, `filter`, `sequence`. In Haskell, those combinators often end up woven throughout your business logic. In Monumynt, flow wires pull that plumbing off to the side so the value wires stay focused on the actual computation.

The four basic ("natural") flow operations are:

### Uncollect and collect (families)

- **Uncollect** creates a new flow from a value. Different kinds of uncollect open different kinds of flows — a list uncollect opens a list into an iteration flow (a list flow) and an element wire; a nullable uncollect opens a nullable value into an option flow and an inner value wire; an async uncollect opens a promise into an async flow; and so on.
- **Collect** closes a flow once all the steps inside it have been wired up. There can be multiple kinds of collect for the same flow: for example, collecting an iteration flow back into a list, versus collecting only the final value reached (such as a sum). Some flows, like I/O, have no collect operation at all.

### Flows are control, not data

A flow represents control structure, not a data type or value encoding. Unlike Haskell — where a data type such as `Maybe` or `List` *is* the monad — Monumynt separates control flow from how values are represented.

Consider a lookup that can fail. Rather than returning an "optional value" that has to be encoded and unwrapped, the lookup exposes two output ports: an **option flow** on the left and the **value** on the right. That port pair reads directly as "this can fail," and no wrapper value is ever constructed. The caller wires the value onward and closes the option flow in whatever way fits — turning it into a nullable value, supplying a default (equivalent to converting it to cases and merging), or joining it into an enclosing flow.

Because an uncollect and a collect together simply describe how to build the program between them, no flow kind is tied to a single data representation:

- **No one-to-one pairing with types.** A nullable JavaScript value can enter an option flow either through a case split or via a shortcut nullable uncollect, and an option flow can be closed in multiple ways. Nothing rules out adding standard encodings or static analysis later, but flows do not depend on them.
- **Meaningful flow kinds.** An option flow remains a distinct kind from an iteration flow. Even though an option flow takes at most one step, it communicates failure rather than iteration.
- **Shared iteration flows.** Lists and streams can share the same underlying iteration flow, differing only in which uncollect opens them and which collect closes them. Throughout the examples below, "list flow" refers to an iteration flow opened from a list.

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

- **The commute does not consume the list flow.** The same flow wire can also be collected on its own beside the commute, and that collect sees every element. Compiled, the two become separate loops: one that runs to the end, and one that stops early if an element is missing.
- **Work inside the commuted flow waits for the answer.** Suppose each item's price requires an expensive lookup, and those lookups are collected through the commute. Because the commute sits off to the side of the value operations, the diagram gives no statement order between testing for missing items and running the lookups. By the general rule that a node runs only when its value is needed, no expensive lookup runs until every item is known to be present: the compiled code tests in a first pass and performs the expensive work in a second pass only if nothing was missing. Cheap operations stay in the single loop, as shown above.

### No dangling flow operations

Flow operations are pure, just like value operations in a functional language: an unused output has no effect. You cannot leave a `join` or `commute` dangling as a side-effecting "assertion" — its output flow wire must actually feed downstream into a `collect` (or into the top-level I/O flow) to take effect.

---

## The election rule

There is one important design rule for sequencing commutes.

Suppose you are iterating over a list, and each element can fail in two independent ways — say, Error A (from one check) and Error B (from another). What happens if you commute Error A out of the list flow, and then commute Error B out of the list flow?

You do *not* get "stop at the first error, whichever happens first." Instead, commuting Error A first gives Error A global priority over Error B: if element #1 fails with B and element #5 fails with A, Error A wins — silently reversing the order in which things actually happened. (And over an infinite stream, scanning ahead for Error A before noticing Error B at element #1 would never even finish.)

Because stacking two shortening commutes like that almost never means what a programmer intended, Monumynt enforces **the election rule**:

> Once a flow has been shortened by a sequencing commute, you cannot shorten it with another sequencing commute without being explicit about how the two stop conditions combine.

One way to combine them would be to merge both errors into a single error flow inside the loop, commute it out once, and split them again outside — but forcing you to merge and split creates a bottleneck. The non-bottleneck solution is a **barrier commute** that commutes both error flows out of the list *in parallel* in one step, preserving each error wire's separate identity while stopping at whichever triggers first in iteration order. Better still, if a user writes a time-travel program that simply handles both errors at the end without drawing explicit commutes, the editor can infer the barrier commute automatically so the user does not even have to think about the election rule.

See [early-termination.md](early-termination.md) for how barrier commutes and sequential commutes are drawn, how elections grow while editing, and how error priority is displayed at a diagram's boundary.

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

Lazy, pull-based streams are a particularly natural fit here — among other conveniences, cancellation comes for free when nothing demands a stream anymore. Push-based flows may also be supported later once their design is worked out cleanly.

However, **multi-collect on lazy streams introduces a real garbage-collection constraint** that matters for both the compiler and the language design:

- Suppose you uncollect a stream, compute some intermediate values along it, and collect the stream twice into two independent output streams.
- Each intermediate value exists along the iteration axis, and may be used by one output stream, the other, or both.
- If one output stream pulls far ahead of the other — or only reads a subset of the intermediates — naive sharing can keep old intermediate values alive indefinitely instead of letting them be garbage-collected.

To ensure that values which can no longer be reached are actually garbage-collected, the compiler splits shared intermediate computations into separate **intermediate streams**, so each consumer only retains references to what it still needs.

This implementation trick connects directly back to the language model above: when the compiler splits a diagram into intermediate streams and recombines them downstream, it has to know which intermediate streams **align** along the same axis so they can be zipped back together.

---

## Where to go next

- [core-model.md](core-model.md) — wires (value, flow, case), barriers, avoiding first-class functions, and guiding principles.
- [early-termination.md](early-termination.md) — stopping early, collecting prefixes, making error priority visible, and checking open-wire relationships at diagram boundaries.
- [open-design.md](open-design.md) — the areas that still need real design work: threads (state and recursion), non-natural operations on flows (early termination, backtracking search), reusable sub-diagrams, and facets.
