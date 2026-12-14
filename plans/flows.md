# Flows in Detail

In [core-model.md](core-model.md), we introduced flow wires (on the left of values) and case wires (on the right of values). This document covers how flows are operated on, how they relate to one another, how time-travel authoring works, and an important implementation constraint for lazy streams.

---

## Natural operations on flows

Most routine control flow in functional programming is monadic plumbing — `map`, `flatMap`, `filter`, `sequence`. In Haskell, those combinators often end up woven throughout your business logic. In Monumynt, flow wires pull that plumbing off to the side so the value wires stay focused on the actual computation.

The four basic ("natural") flow operations are:

### Uncollect and collect (families)

- **Uncollect** creates a new flow from a value. Different kinds of uncollect create different kinds of flows — a list uncollect opens a list into a list flow and an element wire; an option uncollect opens an optional value into an option flow and an inner value wire; an async uncollect opens a promise into an async flow; and so on.
- **Collect** closes a flow once all the steps inside it have been wired up. There can be multiple kinds of collect for the same flow: for example, collecting a list flow back into a list, versus collecting only the final value reached (such as a sum). Some flows, like I/O, have no collect operation at all.

### Join (pure flow operation)

**Join** is monadic `join`. It takes two nested flow wires — an outer flow and an inner flow — and produces a single combined flow wire. Crucially, **no value wires participate**: the values keep flowing untouched to the right.

```
  outer   inner   value
    │       │       │
    └───┬───┘       │
      join          │
        │           │
    combined      value
```

```diagram join
outer "outer flow" -> (f:flow)
inner "inner flow" -> (f:flow)
value "value"
join "join" (outer:flow inner:flow) -> (f:flow)
outer -> join.outer
inner -> join.inner
join -> combined "combined flow"
value -> v "value"
order outer < inner < value
order combined < v
```

![diagram join](diagrams/join.svg)

Join works in two ways:

- **Same flow kind:** flattening a nested list (`flatMap`), or sequencing two I/O flows into one.
- **Different flow kinds (filtering):** joining a list flow with a nested option flow keeps only the elements where the option was defined. Filtering is not a separate construct — it is just a cross-kind join.

### Sequencing commute (pure flow operation)

**Sequencing commute** is monadic `sequence`. Like join, it operates purely on flow wires with no value wires participating, reordering two nested flows:

```
  list    option   value
    │        │       │
    └───┬────┘       │
     commute         │
    ┌───┴────┐       │
  option   list    value
```

```diagram commute
list "list flow" -> (f:flow)
option "option flow" -> (f:flow)
value "value"
commute "commute" (inL:flow inO:flow) -> (outO:flow outL:flow)
list -> commute.inL
option -> commute.inO
commute.outO -> o "option flow"
commute.outL -> l "list flow"
value -> v "value"
order list < option < value
order o < l < v
```

![diagram commute](diagrams/commute.svg)

Notice the contrast with join on the exact same pair of flows (`list` with a nested `option`):

- `join(list, option)` **filters** the list, keeping only the defined elements (result: a list).
- `commute(list, option)` **sequences** the option out of the list, stopping on the first undefined element (result: an option of a list).

### No dangling flow operations

Flow operations are pure, just like value operations in a functional language: an unused output has no effect. You cannot leave a `join` or `commute` dangling as a side-effecting "assertion" — its output flow wire must actually feed downstream into a `collect` (or into the top-level I/O flow) to take effect.

---

## The election rule

There is one important safety check on sequencing commutes.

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

We call a program like this a **time-travel program**. Imagine compiling the diagram top-to-bottom into JavaScript or C: you have to write the outer and inner loops *before* you write `x + y`. Writing `x + y` over two previously independent flows feels like reaching back in time to say, *"earlier, when I opened those two lists, I actually needed one of them nested inside the other."*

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
