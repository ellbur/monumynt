# Design Documents

A fresh, plain-English specification of Monumynt's core ideas.

## Reading order

1. **[core-model.md](core-model.md)** — The problem (the functional bottleneck), visual-first diagrams, value/flow/case wires and their left/right polarity, product and alternative barriers, avoiding first-class functions, and guiding principles.
2. **[flows.md](flows.md)** — Natural operations on flows (`uncollect`, `collect`, `join`, filtering as cross-kind `join`, sequencing `commute`), the election rule and barrier commutes, I/O as a flow, time-travel vs. no-time-travel programs, relationships between flows, and lazy-stream multi-collect / garbage collection.
3. **[early-termination.md](early-termination.md)** — Drawing early termination and prefixes, making error priority visible, and displaying and checking relationships between open wires at a diagram's boundary. The stop (a flow ended on a case, with prefix lists) is built in `compiler/`; the doc's section "What building it showed" lists what was and was not built and the refinements that proposes.
4. **[open-design.md](open-design.md)** — The four core areas still being designed (threads for state and recursion, non-natural flow operations like early termination and backtracking search, reusable sub-diagrams, and facets), plus ideas parked for later.

Where a figure is a program the compiler in [`../compiler/`](../compiler/README.md) can compile, the generated JavaScript appears directly beneath it (produced via `npm run compiled`).

---

Earlier design explorations and history are kept for reference in [`../old-plans/`](../old-plans/).
