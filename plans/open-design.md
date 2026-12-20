# Open Design Areas

[core-model.md](core-model.md) and [flows.md](flows.md) cover the parts of Monumynt that are settled in outline, and [early-termination.md](early-termination.md) develops early termination and error priority in detail. This document collects the **four core ideas that still need real design work**, each anchored by the concrete problems it has to solve — followed by a short list of ideas intentionally parked for later.

---

## 1. Threads (dotted lines)

### The idea

A **thread** is a dotted line connecting two wires to indicate that they represent the **same** wire across some stage, iteration, or replication parameter.

Threads are meant to handle two jobs that functional languages normally solve with `fold` or recursive functions:

- **Loop-carried state.** In a list iteration computing a running sum, a thread connects the wire holding the current running sum back to the wire representing the running sum from the *previous* iteration. That lets you start with a plain list iteration and *add* state to it — without rewriting into a `fold` or packing multiple accumulators into a tuple.
- **Recursion.** In a recursive algorithm (like mergesort), a thread expresses referring to the same piece of a diagram in another context where an input has changed (for example, feeding a smaller half-list back into the same diagram and receiving its sorted result).

Whatever a thread ends up looking like, a running sum must compile to the loop a person would write: one variable, updated on every step, with no tuple and no `fold`. For example, totaling order prices compiles to a plain accumulator loop (currently produced via a temporary `sum` collect until threads can express it directly):

<!-- compiled: orderTotal -->
```js
function orderTotal(orders) {
  let total = 0;
  for (const order of orders) {
    total += order.price;
  }
  return total;
}
```

### Connection to flow structure

Referring to a "previous" or "next" iteration only makes sense on flows that actually carry a sequence order (such as lists or streams), not on unordered collections or concurrent jobs. This is a special case of a broader theme from [flows.md](flows.md): some flows have extra structure beyond the basic natural operations.

### What still needs work

- **How a thread says what it bridges across.** When more than one flow is in play (nested loops, crossed grids, or recursive calls), how does a thread specify which iteration or step it steps across without cluttering the diagram?
- **Boundaries.** How are initial values (the "previous" value on the very first step) and final outputs wired cleanly?
- **Visual design for recursion.** How do threads draw for branching recursion (such as mergesort's two recursive halves) or tree traversals, and how does recursion relate to reusable sub-diagrams?

---

## 2. Non-natural operations on flows

### The idea

The natural flow operations (`uncollect`, `collect`, `join`, and sequencing `commute`) handle routine monadic plumbing off to the side so your value logic stays clean.

Sometimes, however, **control flow itself is the real logic of the program**. In those situations, we still want the control flow to stay visible as flow wires in their own columns rather than hiding it inside opaque combinators — but the flows can no longer just sit passively off to the side doing only their default, natural behavior.

### Motivating examples

- **Early termination and cutting a flow.** Stopping a list or stream walk early when a particular case occurs (catching the triggering value sandwiched between the list flow on the left and its case wire on the right, and moving it out of the list). More broadly, cutting a stream at boundaries to process variable-length chunks such as lines or tokens.
- **Backtracking search.** Regex-style matching — for example, matching repeated `A`s followed by repeated `B`s — where repetition, sequencing, and backtracking are all operations directly on control flow.

### What still needs work

- **Exact shapes for early termination and cuts.** [early-termination.md](early-termination.md) works through the stop crossing, prefix collection, error priority, and the fresh completion case. Still open: the exact collect symbols, how to display nested elections compactly, and how to cut off a remainder for a subsequent traversal.
- **Explicit control-flow composition.** What visual operations let you specify how control wires interact in something like a backtracking search without turning the diagram into a tangle or losing the left/right wire discipline?

---

## 3. Reusable sub-diagrams

### The idea

Monumynt avoids first-class function values, but programs still need a way to name and reuse a piece of a diagram across multiple call sites.

The working direction is **cutting out a region of a diagram**:

- Select a set of nodes; wires crossing the cut become the sub-diagram's ports, while wires left connected stay shared with the surrounding diagram.
- Using the sub-diagram behaves as if its nodes were pasted into the new wiring.
- Because flow wires can cross the cut just like value wires, a sub-diagram can accept or expose flows directly — giving a visual equivalent of call-by-name (operating on control by operating on flow wires) and supporting "inside-out" operations like `sort` where the caller wires logic into an open flow.

### What still needs work

- **Authoring and visual form.** How a cut sub-diagram is defined, displayed at its definition site, and invoked at a call site.
- **Connection to threads.** How reusable sub-diagrams interact with threads — both when reusing stateful loops and when a diagram calls itself recursively.

---

## 4. Facets

### The idea

Real diagrams weave together many concerns at once — validation, formatting, logging, database calls, error handling. A **facet** is a way to project a complex diagram down to a single concern so you can visually check it in isolation.

For example, suppose you want to check only how the **database operations** in a diagram behave:

- Everything outside the database concern gets compacted into a single **ambient flow wire**.
- The view shows only the database operations and the values entering and leaving them along that ambient flow.
- You can immediately see whether the database operations sequence properly without wading through the rest of the diagram's tangle.

### What still needs work

- **Defining and projecting facets.** How a user selects or defines a concern (like "database operations"), and what rules govern collapsing the rest of the diagram into an ambient flow wire without hiding relevant ordering or data dependencies.
- **Beyond read-only views.** Whether facets are purely a visual projection for inspection, or also serve as an interface boundary for swapping implementations (such as plugging in a test double in place of real database operations).

---

## Parked for later

Ideas that are worth keeping in mind, but intentionally outside the core focus right now:

- **Structural uncollect for custom data shapes.** A general way to describe how to uncollect user-defined structures (such as trees) based on the shape of the data, rather than accumulating a pile of one-off uncollect operations.
- **More flow kinds and push-based flows.** Working out concrete designs for reactive values, server/request-response flows, and push-based streams alongside pull-based ones.
- **Example first, then generalise.** Writing a concrete example and generalising it into a reusable structure after the fact — an appealing idea, paused for now because it is very hard to make work cleanly in practice.
- **Step-based editor history.** Treating editing as a recorded sequence of operations over a persistent diagram history (an editor architecture goal rather than a core language question).
- **A fresh textual encoding.** Designing a clean textual format once the visual core is solid — strictly as a faithful encoding of the visual diagram.
