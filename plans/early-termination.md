# Stopping Early

Suppose a program reads a list of files and processes their lines. File 1 contains a malformed line, while file 3 cannot be read at all. Which error should the program report?

Both answers — "report the first problem encountered in order" and "check whether all files are readable before reporting line errors" — are useful programs. Both produce the same three possible outcomes: a file error, a line error, or a flat list of results. Yet they behave differently, and a reader should be able to tell them apart both inside the diagram and from the outside when the program is wrapped in a reusable sub-diagram.

[flows.md](flows.md#the-election-rule) introduces the election rule that governs multiple stopping conditions on the same flow. This document develops how early termination, prefix collection, error priority, and open-wire relationships at a diagram's boundary should look and behave. (The figures below use the current diagram notation, with labels standing in for the proposed wire and port markings described in the text.)

---

## What crosses out of a loop

To see how early termination works visually, start with a simpler example: read tokens until a line break, and return that break token's spelling — or `"EOF"` if the input runs out of tokens first.

```diagram firstBreak
uncollect1 uncollect
split1 "kind: break | other" (in) -> (v0 c0:case v1 c1:case)
barrier stop1 "stop" (f:flow v0_0 c0:case) -> (v0_0' c0':case f':flow) { f -> f', v0_0 -> v0_0', c0 -> c0' }
barrier stop1_close "close" (flow:flow) -> (done:case) { }
op1 ".spelling" (a) -> (out)
const1 "'EOF'" -> (out)
merge1 "merge" (v0 c0:case v1 c1:case) -> (out) { v0 -> out, v1 -> out }
"tokens" -> uncollect1.in
uncollect1.flow -> stop1.f
uncollect1.el -> split1.in
split1.v0 -> stop1.v0_0
split1.c0 -> stop1.c0
stop1.v0_0' -> op1.a
stop1.c0' -> merge1.c0
stop1.f' -> stop1_close.flow
stop1_close.done -> merge1.c1
op1.out -> merge1.v0
const1.out -> merge1.v1
merge1.out -> "result"
order wire uncollect1.flow < split1
```

![diagram firstBreak](diagrams/firstBreak.svg)

<!-- compiled: firstBreak -->
```js
function firstBreak(tokens) {
  let stopped = { kind: 'done' };
  for (const token of tokens) {
    if (token.kind === 'break') {
      stopped = { kind: 'break', token };
      break;
    } else if (token.kind !== 'other') {
      throw new Error(`unknown kind: ${token.kind}`);
    }
  }
  return stopped.kind === 'break' ? stopped.token.spelling : 'EOF';
}
```

Follow the break token's value wire through the stop barrier. Above the crossing it represents a break token inside the iteration; below the crossing it is that same token outside the iteration. The case wire to its right now means "the iteration stopped on a break." Only cases that can stop the iteration meet the flow wire from above.

The "ran to completion" case is a fresh case produced at the close of the iteration, even when nothing is gathered there. An empty input completes without ever taking the `other` branch, and in a three-way split (`A`, `B`, `C`) that stops on `A`, neither `B` nor `C` alone is the complement of `A`. For that reason, complement case wires do not connect into the close — connecting them would make them look like additional stop conditions.

### Adding a second stop and keeping the prefix

To stop on either a break or an invalid token, extend the same crossing across both `(value, case)` pairs. Each stopping value continues out on its own wire, and each case can be handled separately. Together with completion, the crossing now produces three alternatives.

If the program also needs the characters that appeared before the stop, add a **list before** port on the right:

```diagram firstBreakOrInvalid
uncollect1 uncollect
split1 "kind: break | invalid | character" (in) -> (v0 c0:case v1 c1:case v2 c2:case)
barrier stop1 "first" (f:flow v0_0 c0:case v1_0 c1:case) -> (v0_0' c0':case v1_0' c1':case f':flow) { f -> f', v0_0 -> v0_0', c0 -> c0', v1_0 -> v1_0', c1 -> c1' }
op1 ".text" (a) -> (out)
barrier collect1 "list before" (flow:flow el) -> (done:case out) { el -> out }
op2 ".text" (a) -> (out)
op3 "'invalid: ' +" (b) -> (out)
const2 "'break'" -> (out)
const3 "'complete'" -> (out)
merge1 "merge" (v0 c0:case v1 c1:case v2 c2:case) -> (out) { v0 -> out, v1 -> out, v2 -> out }
"tokens" -> uncollect1.in
uncollect1.flow -> stop1.f
uncollect1.el -> split1.in
split1.v0 -> stop1.v0_0
split1.c0 -> stop1.c0
split1.v1 -> stop1.v1_0
split1.c1 -> stop1.c1
split1.v2 -> op1.a
stop1.c0' -> merge1.c0
stop1.v1_0' -> op2.a
stop1.c1' -> merge1.c1
stop1.f' -> collect1.flow
collect1.done -> merge1.c2
op1.out -> collect1.el
collect1.out -> "characters"
op2.out -> op3.b
op3.out -> merge1.v1
const2.out -> merge1.v0
const3.out -> merge1.v2
merge1.out -> "ended"
order wire uncollect1.flow < split1
order wire uncollect1.flow < op1
order op1 < wire split1.c2
```

![diagram firstBreakOrInvalid](diagrams/firstBreakOrInvalid.svg)

<!-- compiled: firstBreakOrInvalid -->
```js
function firstBreakOrInvalid(tokens) {
  let stopped = { kind: 'done' };
  const characters = [];
  for (const token of tokens) {
    if (token.kind === 'break') {
      stopped = { kind: 'break', token };
      break;
    } else if (token.kind === 'invalid') {
      stopped = { kind: 'invalid', token };
      break;
    } else if (token.kind !== 'character') {
      throw new Error(`unknown kind: ${token.kind}`);
    }
    characters.push(token.text);
  }
  let ended;
  if (stopped.kind === 'break') {
    ended = 'break';
  } else if (stopped.kind === 'invalid') {
    ended = 'invalid: ' + stopped.token.text;
  } else {
    ended = 'complete';
  }
  return { ended, characters };
}
```

(In this figure the three ways out are merged into one `ended` value, so that the program has something to return.)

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

## What building it showed

The first part of this document is now built in the new compiler (`compiler/`, 2026-12-20): a **stop** node that ends an iter flow on one or more cases, the values that leave with each case, the fresh `done` case, and the collects *before* and *through* the stop. The two token figures above are compiled programs, and the code under them is what the compiler writes. This section says what was built, what was not, and what the building showed about the design. Each point marked **Proposed** is a suggested change or addition to the text above, not yet agreed.

### What is built

A stop takes a flow wire and any number of `(case, values…)` groups. It gives back the values and a case wire for each group, a `done` case, and the flow, which can then be collected three ways: every step *before* the stop, every step *through* it, or (an ordinary collect) every step, which exists only in the `done` case.

The first policy of the file example can already be written with it, without a barrier commute. An inner stop ends the lines of one file on a bad line. Its `bad` case is then a case of the file's step, just as `unreadable` is, so one outer stop takes both:

```diagram firstProblem
uncollect1 uncollect
split1 "kind: unreadable | ok" (in) -> (v0 c0:case v1 c1:case)
op1 ".lines" (a) -> (out)
uncollect2 uncollect
split2 "kind: bad | good" (in) -> (v0 c0:case v1 c1:case)
barrier stop1 "stop" (f:flow v0_0 c0:case) -> (v0_0' c0':case f':flow) { f -> f', v0_0 -> v0_0', c0 -> c0' }
barrier stop1_close "close" (flow:flow) -> (done:case) { }
op2 ".value" (a) -> (out)
collect1 collect
barrier stop2 "first" (f:flow v0_0 c0:case v1_0 c1:case) -> (v0_0' c0':case v1_0' c1':case f':flow) { f -> f', v0_0 -> v0_0', c0 -> c0', v1_0 -> v1_0', c1 -> c1' }
barrier stop2_close "close" (flow:flow) -> (done:case) { }
collect2 collect
op3 ".name" (a) -> (out)
op4 "'cannot read ' +" (b) -> (out)
op5 ".text" (a) -> (out)
op6 "'bad line: ' +" (b) -> (out)
merge1 "merge" (v0 c0:case v1 c1:case v2 c2:case) -> (out) { v0 -> out, v1 -> out, v2 -> out }
"files" -> uncollect1.in
uncollect1.flow -> stop2.f
uncollect1.el -> split1.in
split1.v0 -> stop2.v0_0
split1.c0 -> stop2.c0
split1.v1 -> op1.a
op1.out -> uncollect2.in
uncollect2.flow -> stop1.f
uncollect2.el -> split2.in
split2.v0 -> stop1.v0_0
split2.c0 -> stop1.c0
split2.v1 -> op2.a
stop1.v0_0' -> stop2.v1_0
stop1.c0' -> stop2.c1
stop1.f' -> collect1.flow, stop1_close.flow
op2.out -> collect1.el
collect1.out -> collect2.el
stop2.v0_0' -> op3.a
stop2.c0' -> merge1.c0
stop2.v1_0' -> op5.a
stop2.c1' -> merge1.c1
stop2.f' -> collect2.flow, stop2_close.flow
stop2_close.done -> merge1.c2
collect2.out -> merge1.v2
op3.out -> op4.b
op4.out -> merge1.v0
op5.out -> op6.b
op6.out -> merge1.v1
merge1.out -> "result"
order wire uncollect1.flow < split1
order wire uncollect1.flow < op1
order wire uncollect1.flow < wire uncollect2.flow
order wire uncollect1.flow < split2
order wire uncollect1.flow < op2
order wire uncollect2.flow < split2
order wire uncollect2.flow < op2
order op1 < wire split1.c1
order split2 < wire split1.c1
order op2 < wire split1.c1
order op2 < wire split2.c1
```

![diagram firstProblem](diagrams/firstProblem.svg)

<!-- compiled: firstProblem -->
```js
function firstProblem(files) {
  let fileStop = { kind: 'done' };
  const all = [];
  for (const file of files) {
    let t2;
    if (file.kind === 'unreadable') {
      fileStop = { kind: 'unreadable', file };
      break;
    } else if (file.kind === 'ok') {
      let lineStop = { kind: 'done' };
      const values = [];
      for (const line of file.lines) {
        if (line.kind === 'bad') {
          lineStop = { kind: 'bad', line };
          break;
        } else if (line.kind !== 'good') {
          throw new Error(`unknown kind: ${line.kind}`);
        }
        values.push(line.value);
      }
      let t5;
      if (lineStop.kind === 'bad') {
        fileStop = { kind: 'bad', value: lineStop.line };
        break;
      } else {
        t5 = values;
      }
      t2 = t5;
    } else {
      throw new Error(`unknown kind: ${file.kind}`);
    }
    all.push(t2);
  }
  let result;
  if (fileStop.kind === 'unreadable') {
    result = 'cannot read ' + fileStop.file.name;
  } else if (fileStop.kind === 'bad') {
    result = 'bad line: ' + fileStop.value.text;
  } else {
    result = all;
  }
  return result;
}
```

Also built: several separate stops on one flow wire (each is its own loop), a stop on the flow an earlier stop hands on (the series of the second file policy: two loops, the second one run only if the first was done), and a stop inside another loop or a case, or on a flow that also has option flows and commutes on it.

### What is not built

- **The barrier commute of the two file figures.** Those figures move an *error flow* out of a loop and get the error back out below. The compiler's option flow carries no value on its failing side (a nullable uncollect only says "missing"), so there is nothing for `read error` or `line error` to be once it is outside. The stop does carry a value out, which is why the file example above is written with stops. See the first proposal below.
- A join or a commute of the flow a stop hands on, and a stop of two joined flows (stopping rows and cells as one iteration).
- Using what a stop hands on back inside a step of the flow it stopped (a loop that needs its own stopping point). The checker refuses it with a "not built yet" message.
- `last` and `sum` as ways of combining beside a stop. Only lists are gathered there. (A `sum` of a "list before" works, as a list and then a total.)
- The subordination arrow, and the **or** / **otherwise** relations at a boundary. Nothing in the program encoding records them yet; they can be read off the wiring (which stop's flow feeds which).

### What the building showed

**1. A stop and a barrier commute are the same crossing, seen from two sides. Proposed: say so, and draw the file figures with one notation.** The token figures use a crossing that takes `(value, case)` pairs. The file figures use a commute that takes error *flows*. Building the first showed they do the same job: "a case of a step, with a value" and "an option flow that took no step, with the reason why" are both *a step that ends the loop and something that leaves with it*. The file example compiles today in the first form. The document would be simpler with one crossing and a stated way to turn a failing flow into a stopping case (and back). This is the same gap as "turning any case into an option flow" already on the wanted list.

**2. Where `done` comes from. Proposed: the stop owns `done`; the close only shows it.** The text says the ran-to-completion case is "produced at the close of the iteration". That works when there is one close. But two collects can sit beside one stop (a "list before" and an ordinary collect), and separate collects of one flow wire are separate traversals elsewhere in the language. If each close made its own `done`, two closes would give two cases that always agree, and a merge would have to know that. In the compiler `done` is a port of the stop itself, one per stop, and every collect beside it reads that one. In the drawing it still comes out at a close (a collect, or a bare close bar when nothing is gathered), so the figures do not change.

**3. A value that leaves with a stop is not worked out unless it is read. Proposed: state it.** The drawing puts the leaving value *at* the stopping step, which suggests it is computed there. But the language's rule is that a node runs only if its value is needed, and a value that left on the `break` case may never be read below (the merge may only want to know *that* the loop stopped). So the compiler tests the case in the loop and holds the value: cheap values are just carried out, costly ones are worked out below only when something reads them. This costs nothing in the drawing; it is worth one sentence so nobody reads the crossing as "evaluate, then leave".

**4. "List before" needs a rule about which values it may gather, and the rule is checkable. Proposed: adopt the rule below.** The text already notes that the character wire qualifies for "before" but not "through". Stated as a rule the checker applies:

- *Through* may gather a value that exists on every step, whatever its case.
- *Before*, and the ordinary collect, may also gather a value from a case, as long as every case the step could be in **other than that one** stops the loop. (In the three-way split, the text of a `character` is fine when both `break` and `invalid` stop. If only `break` stops, it is refused: an `invalid` step goes on and has no text.)
- Values from outside the flow can be gathered by any of them.

The refusal message says which case is in the way and offers the two fixes: merge first, or stop on the other cases too.

**5. The same-step tie-break falls out of port order with no extra machinery.** Two independent tests on one stop are written as one `if … else if …` chain in port order, so the leftmost case wins a tie. Cases of one split can never tie, and the compiler writes those as one chain over the split. Nothing to change; the text's rule held up.

**6. Series needs no mark to compile, only to read.** A stop on the flow another stop hands on compiles to two loops: the first finds whether and where the first stop happens, and the second runs only if it did not. So the second policy's "can never report even a malformed first line on an infinite stream" is exactly what the code does. The subordination arrow is purely a reading aid, as the text says.

**7. A loop that stops never shares its loop with one that has to finish.** The same ruling as for the commute. A plain collect of the original flow wire beside a stop is two loops over one list. Lists gathered *beside the stop* (before, through) do share its loop, because they are meant to end there.

**8. Work past the stop is not work on the stopping step.** Inside one step the drawing gives no order, but a stop does: anything only a "list before" needs is not needed on the step that stops. The compiler places such work after the test that leaves the loop. Where a value is needed both by something that leaves with the stop and by the prefix, it waits in a `once` cell. This is the need-only-if-needed rule again, with one new fact: *the stopping step does not need what the prefix needs*.

### Still open after building

- **`last before` on an empty prefix.** Unchanged. With an option flow as a first-class result this could be an option flow port rather than a nullable value.
- **Is `done` a case of the stop or of each collect?** (Point 2 picks the stop. The other choice makes parallel collects truly independent, at the price of cases that are equal but not known to be.)
- **A stop across a join.** Stopping "the cells of all rows" as one iteration is the natural next step, and it is where the barrier commute figures need it.
- **Feeding the stopping point back into the loop.** Refused for now. It is the stop's version of "a loop that needs its own result".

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
