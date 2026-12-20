# Stopping Early

Suppose a program reads a list of files and processes their lines. File 1 contains a malformed line, while file 3 cannot be read at all. Which error should the program report?

Both answers — "report the first problem encountered in order" and "check whether all files are readable before reporting line errors" — are useful programs. Both produce the same three possible outcomes: a file error, a line error, or a flat list of results. Yet they behave differently, and a reader should be able to tell them apart both inside the diagram and from the outside when the program is wrapped in a reusable sub-diagram.

[flows.md](flows.md#the-election-rule) introduces the election rule that governs multiple stopping conditions on the same flow. This document develops how early termination, prefix collection, error priority, and open-wire relationships at a diagram's boundary should look and behave. (The figures below use the current diagram notation, with labels standing in for the proposed wire and port markings described in the text.)

---

## What crosses out of a loop

To see how early termination works visually, start with a simpler example: read tokens until a line break, and return that break token's spelling — or `"EOF"` if the input runs out of tokens first.

```diagram first-break
u uncollect
s "break | other" (token) -> (v c:case other oc:case)
barrier stop "stop" (f:flow v c:case) -> (v' c':case f':flow) { f -> f', v -> v', c -> c' }
barrier end "close" (f:flow) -> (done:case) { }
m "merge" (a ac:case b bc:case) -> (out)
"tokens" -> u
u.el -> s
u.flow -> stop.f
s.v -> stop.v
s.c -> stop.c
stop.v' -> spelling ".spelling" -> m.a
stop.c' -> m.ac
stop.f' -> end.f
fallback "EOF" -> m.b
end.done -> m.bc
m.out -> "result"
```

![diagram first-break](diagrams/first-break.svg)

Follow the break token's value wire through the stop barrier. Above the crossing it represents a break token inside the iteration; below the crossing it is that same token outside the iteration. The case wire to its right now means "the iteration stopped on a break." Only cases that can stop the iteration meet the flow wire from above.

The "ran to completion" case is a fresh case produced at the close of the iteration, even when nothing is gathered there. An empty input completes without ever taking the `other` branch, and in a three-way split (`A`, `B`, `C`) that stops on `A`, neither `B` nor `C` alone is the complement of `A`. For that reason, complement case wires do not connect into the close — connecting them would make them look like additional stop conditions.

### Adding a second stop and keeping the prefix

To stop on either a break or an invalid token, extend the same crossing across both `(value, case)` pairs. Each stopping value continues out on its own wire, and each case can be handled separately. Together with completion, the crossing now produces three alternatives.

If the program also needs the characters that appeared before the stop, add a **list before** port on the right:

```diagram first-break-or-invalid
u uncollect
s "break | invalid | character" (token) -> (a ac:case b bc:case ch cc:case)
barrier stop "first" (f:flow a ac:case b bc:case) -> (a' ac':case b' bc':case f':flow) { f -> f', a -> a', ac -> ac', b -> b', bc -> bc' }
barrier k "list before" (f:flow ch) -> (done:case list) { ch -> list }
"tokens" -> u
u.el -> s
u.flow -> stop.f
s.a -> stop.a
s.ac -> stop.ac
s.b -> stop.b
s.bc -> stop.bc
stop.a' -> "token"
stop.ac' -> "break"
stop.b' -> "token"
stop.bc' -> "invalid"
stop.f' -> k.f
s.ch -> k.ch
k.done -> "complete"
k.list -> "characters"
```

![diagram first-break-or-invalid](diagrams/first-break-or-invalid.svg)

The crossing and **list before** belong to the same early-termination boundary. The prefix list is produced unconditionally, whichever outcome wins: for `a b ↵ c` it is `[a, b]`; for `a b` it is also `[a, b]`; stopping on the very first token yields `[]`.

Notice the contrast with an ordinary collect on the continuing iteration wire. An ordinary collect only produces the full list in the ran-to-completion case, never a partial prefix on early exit. (The same holds after sequencing an option out of an iteration: the iteration inside the option exists only on success, where it can still be joined or filtered.) To obtain the prefix even when the loop stops early, it must be gathered alongside the stop.

### Which value, which steps, which collect

The source wire alone does not determine what a crossing should extract. Suppose a wire carries the position of every token, and we fork it into two ports of the crossing. With a line break at position 4, one port might extract `4` in the break case while another collects `[1, 2, 3]` unconditionally:

| Crossing port | With a break at 4 | With three tokens and no break |
|---|---|---|
| At the break | `4` | No break case |
| List before | `[1, 2, 3]` | `[1, 2, 3]` |
| List through | `[1, 2, 3, 4]` | `[1, 2, 3]` |
| Last before | `3` | `3` |

The left-to-right wire discipline stays consistent on both sides of the crossing:

- **Case-specific values** sit immediately to the left of their stopping case wire (a plain crossing naturally extracts the value *at* the stopping step).
- **Unconditional collections** sit to the right of the terminating cases. Any value available on every preceding step can be gathered there. In the token example above, every non-stopping step is a character, so the character wire qualifies for "before" even though it originated from a case branch — whereas it would not qualify for "through," because the stopping token itself is not a character.
- **Per-port markings** separate *which steps* are included (`before`, `through`, `at`) from *how they are combined* (`list`, `last`, `sum`). The exact port symbols — and how to represent a missing "last" value on an empty prefix — remain open design details.

A few related boundaries are worth keeping distinct:

- Stopping on `A` rules out `A` on the prefix, but in a three-way split (`A`, `B`, `C`) it does not rule out `C`; gathering a `B`-only value across the prefix still requires deciding how to handle `C` steps.
- Nothing in this crossing supplies the *suffix* of elements after the stop.
- Multiple collects can sit side by side on the same crossing, and separate early-termination crossings can also be wired in parallel from the same input flow and case wires. Reusing an input wire does not force its consumers to share a single traversal — parallel reuse is distinct from feeding one shortened iteration into a second shortening.

---

## Two ways to read the files

Returning to the file-processing problem, the two diagrams below show only the flow wiring. Reading a file produces a read-error flow and a list of lines; uncollecting those lines produces the inner iteration; processing each line produces a line-error flow and a result value. The exact same four flow wires enter both diagrams, and the same result wire enters the final list collect.

### First problem in file order

To report whichever problem occurs first as files and lines are read in order, commute the line error out of the lines of a single file. Both the read error and the per-file line error now sit at the file level, so they can enter a single **barrier commute** across the files before the surviving iterations are joined:

```diagram errors-together
c commute "within file"
barrier both "first in file order" (files:flow read:flow bad:flow) -> (read':flow bad':flow files':flow) { files -> files', read -> read', bad -> bad' }
j join
k collect
"files" -> both.files
"read error" -> both.read
"lines" -> c.outer
"line error" -> c.inner
c.inner' -> both.bad
both.files' -> j.outer
c.outer' -> j.inner
j.out -> k.flow
"result" -> k.el
both.read' -> "read error"
both.bad' -> "line error"
k.out -> "results"
order wire both.read' < wire both.bad'
order wire both.bad' < j
order wire both.bad' < k
```

![diagram errors-together](diagrams/errors-together.svg)

Here the read error goes straight into the barrier while the line error arrives by way of the inner commute. The diagram imposes ordering only where necessary, without packing the two errors into a union and unpacking them again. With a malformed line in file 1 and an unreadable file 3, the malformed line in file 1 wins.

### Check readability across all files first

To check whether every file can be read before reporting any line errors, commute the read error out of the files on its own, join the iterations, and then commute the line error out of the joined iteration:

```diagram errors-in-series
r commute "all files readable"
j join
b commute "then check lines"
k collect
"files" -> r.outer
"read error" -> r.inner
r.outer' -> j.outer
"lines" -> j.inner
j.out -> b.outer
"line error" -> b.inner
b.outer' -> k.flow
"result" -> k.el
r.inner' -> "read error"
b.inner' -> "line error"
k.out -> "results"
order wire r.inner' < j
order wire r.inner' < b
order wire r.inner' < wire b.inner'
order wire b.inner' < k
```

![diagram errors-in-series](diagrams/errors-in-series.svg)

Here the second commute is **subordinate** to the first: its iteration exists only if every file was readable. Unreadable file 3 now wins over the malformed line in file 1. On an infinite stream of readable files, this policy can never report even a malformed first line — a difference in semantics, not merely in performance.

In a joint barrier election (as in the first diagram), iteration steps are compared first. If two independent checks can both fail on the same step, left-to-right port order on the barrier breaks the tie. (Cases of a single split are mutually exclusive and can never tie.) Because port order carries this tie-breaking meaning, an editor must not silently reorder ports just to tidy a drawing — and a within-step tie-break should not be confused with giving one error global priority across all steps.

---

## Making the difference visible

To make it easy to draw the intended policy and hard to misread the other, the difference between a joint election and a prioritized series should be visible in three places.

### 1. Along the iteration wire

When one commute is subordinate to an earlier one, a derived visual mark should trace along the iteration wire from the first commute — passing through any intervening `join` — and end in an arrow pointing at the subordinate commute. (In the figures above, text labels stand in for this mark.)

This arrow is a derived indicator, not an extra flow input, and it appears only on paths leading to a subordinate shortening. A lone commute, unrelated parallel uses of the same flow, and participants in a single joint barrier carry no arrow. Crucially, the mark reflects the subordination relationship rather than merely counting crossings: in the joint-election diagram, the line error crosses two levels to reach the barrier without gaining global priority, whereas in the serial diagram, inserting a `join` between the two commutes does not erase priority.

### 2. While editing

The editor should keep three authoring actions distinct:

1. **Requesting a swap (time-travel).** A programmer can wire an error out of an iteration to handle it later without specifying how the nesting is achieved (see [time-travel programs](flows.md#time-travel-vs-no-time-travel-programs)). The editor displays the inferred wiring faintly and prefers a single joint commute at the shared level whenever possible.
2. **Extending an earlier commute.** A programmer can reach back and add a new participant to an existing commute — for instance, lifting the line error out of the inner iteration, widening the file barrier, and leaving the `join` inside, even if the `join` was drawn before the second error was discovered.
3. **Drawing a separate sequencing commute.** Explicitly placing a second commute on an already-shortened iteration establishes a subordinate condition. Under the election rule, that precedence must be explicit (with the subordination arrow shown), and the editor must not silently reinterpret an explicit series as a joint election.

An abstract swap request is weaker than an explicit sequencing commute. Commuting two flows is not in general its own inverse — for example, sequencing a list of lists produces combinations, and sequencing again produces even more — so two explicit commutes do not cancel out. Neither file-processing policy requires a new error-propagation primitive: thinking in terms of "work on values and handle errors at the end" is helpful during authoring, while `join` and sequencing `commute` already express both resolved programs.

Inference must also respect other consumers of the same flow. Suppose another branch of the diagram already collects line counts for an inventory using the read-error commute alone. That inventory branch must still report the unreadable file even if the main processing branch reports the malformed line — so extending the processing branch keeps the original commute for the inventory and grows a separate barrier for processing, sharing the input wires. Conversely, if processing each line genuinely depends on the total line count across all files, that data dependency already requires establishing readability across all files first, and inference must respect it.

An uncollect fixes the elements, their order, and the correspondence between values on each step, without forcing every downstream consumer to share one traversal. A good litmus test for natural inference is that adding an independent consumer never alters an existing answer, and making an inferred operation explicit never accidentally expresses a stronger program.

### 3. At the diagram boundary

Although the two file-processing programs have isomorphic ordinary result types, the **spaces between outgoing ports** can display the priority relationship that a plain type discards:

| Read-error wire | Between | Line-error wire | Between | Result wire |
|---|:---:|---|:---:|---|
| file error | **or** | line error | **otherwise** | list |
| file error | **otherwise** | line error | **otherwise** | list |

The first row reads "any of these errors, otherwise the list." The second reads "any file error, otherwise any line error, otherwise the list." Visually, a grouping bracket can express **or** and a directional separator can express **otherwise** (with labels where helpful), without packing the alternatives into a single tagged-union value.

The editor can check requested relationships at a merge or boundary against where the wires actually came from:

- When the relationship is left open, the editor infers and displays it.
- When a merge explicitly asks for competing errors (**or**) but the wires actually passed through successive commutes (**otherwise**), the editor flags the mismatch, identifies which error has priority, and points to the commutes responsible.
- Changing a boundary separator alone does not silently alter the election; instead, the editor can offer to enlarge the earlier barrier if the wiring permits it.

The same notation applies to the bottom edge of an unfinished diagram and to the interface of a reusable sub-diagram, so a caller never has to open a sub-diagram to discover which error wins. For the joint election:

| What is still open | What the boundary says |
|---|---|
| Both errors and the joined iteration | Any file or line error, otherwise the iteration with its per-line value |
| The list has been collected | Any file or line error, otherwise the list value |
| All alternatives have been merged into one value | Just that value |

Notice that in the middle row, no iteration wire remains, yet the error wires still stand in a well-defined relationship to one another and to the result value. More broadly, a set of open wires can carry checkable structural relationships without ever being bundled into a tuple or tagged union — sitting naturally alongside the pairings of a flow with its elements and a case with its values.

---

## Open questions for the notation

Error priority can also be nested across scopes. Suppose each line can fail with either a syntax error or an invalid value, and all files are readable. A program might check lines in reading order, check syntax throughout *each file* before validating that file's values, or check syntax across *all files* before validating any values. Given an invalid value on the first line of file 1:

| Location of the syntax error | First in reading order | Syntax first per file | Syntax first globally |
|---|---|---|---|
| Next line of the same file | Value | Syntax | Syntax |
| First line of the next file | Value | Value | Syntax |

A flat priority numbering on outgoing error wires cannot capture the scope of each election. A reusable per-file checker can have an internal **otherwise** (syntax before value within one file) and still participate in a first-in-file-order election across multiple files.

Two notation questions remain open:

- How much election nesting should be shown at an outer boundary, and how can it be drawn compactly?
- Should ordinary mutually exclusive cases (from a single split) and competing alternatives (from a joint election) use distinct grouping symbols, so the distinction stays available even when they look similar?

---

## Where to go next

- [flows.md](flows.md) — natural flow operations, the election rule, I/O as a flow, and time-travel authoring.
- [open-design.md](open-design.md) — threads (state and recursion), non-natural flow operations, reusable sub-diagrams, and facets.
