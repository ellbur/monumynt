# Core Model

Monumynt is a visual, dataflow-based programming language designed around a single guiding problem: avoiding what we call **the functional bottleneck**.

This document introduces the core visual model for someone new to the language. It assumes familiarity with functional programming concepts (monads, `map`/`fold`, product and sum types, referential transparency), while keeping language-specific terminology to a minimum.

---

## The problem: the functional bottleneck

Functional programming has clean abstractions for control flow — `map`, `filter`, `fold`, `Promise.all`, `Promise.race`, monadic combinators — but two recurring annoyances show up as soon as programs get slightly more complex.

The first is **packing and unpacking data just to get past a control construct**:

- **The product bottleneck (tuples).** Suppose you want to walk a list while tracking two or three running values (say, a sum, a count, and a maximum). With `fold`, you have to pack them into a tuple on the way in, unpack the tuple inside the step function, and re-pack a new tuple on the way out. The same thing happens with `Promise.all`: several independent async results get packed into a tuple or array only to be immediately destructured on the next line. Each value loses its individual identity just to cross a combining point.
- **The sum bottleneck (tagged unions).** The mirror image happens with `Promise.race` or branching choices. To keep track of which contender won, you wrap each branch in a tagged union (`Either`, or a custom ADT) and immediately pattern-match on the tag on the other side. The direct connection between each contender and the code that handles it is broken into tag names.

The second annoyance is **cliffs between simple and slightly harder code**. Conventional `map` and `filter` do not grow gracefully: the moment a `map` needs to see the previous element or track a running value, you cannot just add that to the `map` — you have to throw it away and rewrite the loop as a `fold` (and step straight into the tuple bottleneck).

Monumynt is an attempt to solve both problems visually.

---

## Visual first: nodes and wires

A Monumynt program is a static diagram of **nodes** connected by **wires**. Wires run top to bottom, and — importantly — **left-to-right order carries meaning**.

The visual diagram is the real language. We may eventually use a textual encoding to store, diff, or edit diagrams, but any text format must be a faithful encoding of the visual diagram. It should never grow operations or shortcuts that do not have a clear visual counterpart.

---

## Three kinds of wires: values, flows, and cases

Every wire in a diagram is either a **value wire** (carrying ordinary data) or a **control wire** (representing control structure).

Control wires come in two complementary kinds, placed on **opposite sides** of the values they govern:

- **Flow wires** sit to the **left** of their value wires.
- **Case wires** sit to the **right** of their value wires.

### Flow wires (on the left)

A flow wire represents the enclosing control context that a value belongs to — much like a value living inside a monad in Haskell:

```
  error flow   value              list flow   value
      │          │                    │         │
```

```diagram wire-sides
risky "might fail" -> (err:flow val)
open "uncollect list" -> (lf:flow el)
risky.err -> ef "error flow"
risky.val -> v "value"
open.lf -> lf "list flow"
open.el -> e "element"
order ef < v < lf < e
```

![diagram wire-sides](diagrams/wire-sides.svg)

Two examples show the range of what a flow wire can represent:

- **An error flow.** A computation that might fail produces a value wire on the right and an error flow wire on the left. Here the two wires are *complementary*: the value exists whenever there is no error, and the flow wire represents the possible error state.
- **A list flow.** Opening a list produces a list flow wire on the left and an element value wire on the right. Here the two wires are *not* complementary — the flow wire simply represents the iteration that each element belongs to.

Other control contexts — such as async computations, lazy streams, or I/O — are also flow wires.

### Case wires (on the right)

When you branch on a sum type (a case split), each branch produces a value wire and a **case wire**. Case wires are complementary to flow wires, and they sit on the **right** of their value wire instead of the left.

Why put cases on the right instead of treating them as another flow wire on the left? Two reasons:

1. **Polarity.** With an error flow on the left (`error flow | value`), the flow wire represents the *absence* of the value (error happened, so the value is undefined). With a case branch `A`, the case represents when `A`'s value *is* defined. If you forced case `A` to behave like a left-side flow wire, that wire would actually have to mean "not `A`" (i.e., "`B` or `C`") — the complement of `A`.
2. **Geometry.** Suppose you are iterating over a list, you split each element into cases `A`, `B`, and `C`, and you want to terminate the list early when case `A` occurs. A terminating node needs to connect the list flow wire and the `A` case wire. Look at what happens to the `A` value wire depending on which side the case wire sits on:

```
Case on the left (broken):           Case on the right (works):

list flow   A case   A value         list flow   A value   A case
    │          │        │                │          │        │
    └──────────┘        │                └──────────┼────────┘
                 (dangles off!)                 (caught between them)
```

```diagram case-on-left
u "uncollect list" -> (f:flow e)
split "case split" (x) -> (ac:case av)
u.e -> split
barrier stop "stop at A" {
  f:flow -> f2:flow
  c:case ->
}
u.f -> stop.f
split.ac -> stop.c
stop.f2 -> rest "list flow"
split.av -> dangle "A value (dangles)"
```

![diagram case-on-left](diagrams/case-on-left.svg)

```diagram case-on-right
u "uncollect list" -> (f:flow e)
split "case split" (x) -> (av ac:case)
u.e -> split
barrier stop "stop at A" {
  f:flow -> f2:flow
  v -> v2
  c:case ->
}
u.f -> stop.f
split.av -> stop.v
split.ac -> stop.c
stop.f2 -> rest "flow"
stop.v2 -> caught "A value (caught)"
```

![diagram case-on-right](diagrams/case-on-right.svg)

With the case wire on the right, the `A` value is **sandwiched** between the list flow and the `A` case wire. When those two control wires meet, the `A` value is naturally caught between them and moved out of the list — instead of dangling off to the side as if the list had never stopped.

### Multiple values per flow or case

Flow wires and case wires act like left and right brackets. Any number of value wires can sit to the right of a flow wire (all belonging to that flow) or to the left of a case wire (all belonging to that case).

---

## Barriers: combining flows without packing values

Sometimes an operation has to coordinate several flows at once — like `Promise.all` or `Promise.race` over three async computations. Because all three flows participate simultaneously, this has to be a single node.

To avoid the functional bottleneck, Monumynt uses a **barrier**: a single node stretched horizontally across multiple columns of wires. Each value wire passes straight through the barrier in its own column, keeping its separate identity — never packed into a tuple or wrapped in a tagged union.

There are two kinds of barriers:

### Product barrier (like `Promise.all`)

Three async `(flow, value)` pairs enter the barrier. Coming out, the three flow wires have merged into **one** async flow wire on the left, while the three value wires continue straight down as themselves:

```
  f1  v1     f2  v2     f3  v3
  │   │      │   │      │   │
  ├───┼──────┴───┼──────┴───┼──  product barrier (all)
  │   │          │          │
  f   v1         v2         v3
```

```diagram product-barrier
a1 "async 1" -> (f:flow v)
a2 "async 2" -> (f:flow v)
a3 "async 3" -> (f:flow v)
barrier all "all" {
  f1:flow -> f:flow
  v1 -> w1
  f2:flow ->
  v2 -> w2
  f3:flow ->
  v3 -> w3
}
a1.f -> all.f1
a1.v -> all.v1
a2.f -> all.f2
a2.v -> all.v2
a3.f -> all.f3
a3.v -> all.v3
all.f -> f "f"
all.w1 -> v1 "v1"
all.w2 -> v2 "v2"
all.w3 -> v3 "v3"
order f < v1 < v2 < v3
```

![diagram product-barrier](diagrams/product-barrier.svg)

All three values now sit to the right of the single combined flow `f` — meaning all three have arrived together, with no tuple created or unpacked.

### Alternative barrier (like `Promise.race`)

The same three async `(flow, value)` pairs enter an alternative barrier. Coming out, there is **one** async flow wire on the left (representing that the race has settled), and each value wire continues straight down paired with its own **case wire** on the right:

```
  f1  v1     f2  v2     f3  v3
  │   │      │   │      │   │
  ├───┼──────┴───┼──────┴───┼──  alternative barrier (race)
  │   │  │       │  │       │  │
  f   v1 c1      v2 c2      v3 c3
```

```diagram alternative-barrier
a1 "async 1" -> (f:flow v)
a2 "async 2" -> (f:flow v)
a3 "async 3" -> (f:flow v)
barrier race "race" {
  f1:flow -> f:flow
  v1 -> w1
  -> c1:case
  f2:flow ->
  v2 -> w2
  -> c2:case
  f3:flow ->
  v3 -> w3
  -> c3:case
}
a1.f -> race.f1
a1.v -> race.v1
a2.f -> race.f2
a2.v -> race.v2
a3.f -> race.f3
a3.v -> race.v3
race.f -> f "f"
race.w1 -> v1 "v1"
race.c1 -> c1 "c1"
race.w2 -> v2 "v2"
race.c2 -> c2 "c2"
race.w3 -> v3 "v3"
race.c3 -> c3 "c3"
order f < v1 < c1 < v2 < c2 < v3 < c3
```

![diagram alternative-barrier](diagrams/alternative-barrier.svg)

Each contender's value wire still lines up directly with the wire that entered, and its case wire says when that contender won — no tagged union required.

---

## No first-class functions

Monumynt does **not** have first-class functions (lambdas or function values passed around as data). In a visual dataflow language, a "function waiting to be called" has no honest visual form — and most places where functional languages use lambdas are really about control flow anyway.

Three ideas take over the jobs that first-class functions normally do:

### 1. Uncollect and collect for iteration

Instead of passing a callback to `map`, you **uncollect** a list into a list flow wire and an element value wire, wire ordinary operations directly onto the element, and **collect** the result back up:

```
         list
          │
     ┌────┴────┐
     │uncollect│
     └─┬─────┬─┘
  list │     │ element
  flow │     ▼
       │  ┌─────┐
       │  │ × 2 │
       │  └──┬──┘
       │     │
     ┌─┴─────┴─┐
     │ collect │
     └────┬────┘
          │
      doubled list
```

```diagram uncollect-collect
xs "list"
u "uncollect" (list) -> (flow:flow element)
c "collect" (flow:flow item) -> (list)
xs -> u
u.element -> double "× 2" -> c.item
u.flow -> c.flow
c -> out "doubled list"
```

![diagram uncollect-collect](diagrams/uncollect-collect.svg)

There is no loop body block and no lambda parameter. Between `uncollect` and `collect`, the value wire simply stands for "each element of this list flow."

`uncollect` and `collect` are families of operations, not just two single nodes: different kinds of `uncollect` create different kinds of flows (lists, streams, options, etc.), and different kinds of `collect` finish a flow in different ways (collecting a list flow back into a list vs. collecting just the final value reached, as in a sum).

### 2. Inside-out higher-order operations

In a conventional language, a function like `sort` takes a comparator function as an argument. Monumynt flips that inside out: `sort` exposes an **incomplete computation as a flow**.

Specifically, `sort` uncollects a flow that hands you pairs of elements to compare. You wire your comparison directly in the open diagram, and then collect the comparison result back into `sort` to get the sorted list. No function object is ever constructed or passed.

### 3. Threads (dotted lines) — *still in design*

Some tasks — like accumulating a running sum over a list, or writing a recursive algorithm — need to connect a wire in one iteration or call to the *same* wire in another.

The idea under development for this is a **thread**: a dotted line connecting two wires to say they represent the same wire across stages, iterations, or recursive calls (for example, linking a running sum back to its value from the previous iteration). This avoids `fold` and its tuple bottleneck altogether, though the exact rules for threads still need significant design work.

*(Note: ordinary code reuse — naming a piece of a diagram and calling it in multiple places — is a separate mechanism, envisioned as cutting out a reusable sub-diagram rather than creating a first-class function value. See `open-design.md`.)*

---

## Guiding principles

A few overarching principles tie the model together:

- **Avoid the functional bottleneck.** Whenever multiple wires pass through a combining construct, they should keep their separate identities — never packed into an intermediate tuple or tagged union just to cross a structural boundary.
- **Building blocks must build.** Growing a simple program into a more complex one should mean *adding* structure to the existing diagram, not throwing it away and rewriting in a different construct. Starting with a plain list iteration and later adding a second output, a filter, or a thread to the previous element should all build directly on the original drawing.
- **Referential transparency and multi-collect.** Diagrams are pure dataflow. Collecting a flow does not consume it, so you can collect the same flow more than once independently where that makes sense (for example, computing both a doubled list and a tripled list from one list uncollect).
- **Visual correctness over a formal type system.** Monumynt is not aiming for a heavy formal type system. The editor will still need enough inference to make wiring smooth (such as knowing that a list takes a list uncollect), while important structural properties — like verifying that all I/O operations happen in a single sequence — should be directly visible in the wiring itself.

---

## Where to go next

- [flows.md](flows.md) — flow operations (`join`, filtering as cross-kind `join`, sequencing `commute`), I/O as a flow, time-travel vs. no-time-travel programs, flow relationships, and stream compilation / GC.
- [open-design.md](open-design.md) — the core areas still being designed: threads (state and recursion), non-natural flow operations (early termination, backtracking search), reusable sub-diagrams, and facets.
