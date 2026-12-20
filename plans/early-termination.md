# Stopping early

Read a list of files and process their lines. File 1 contains a malformed line. File 3 can't be read. **Which error do you get?** Both “the first problem I come to” and “tell me about unreadable files first” are useful programs. Both give you a file error, a line error, or a flat list of results. A reader should be able to tell them apart even with the whole program hidden inside a box.

**Status (2026-12-20):** design direction for the diagrams, not implemented notation. The examples use the existing drawing vocabulary; the proposed marks on wires and between ports are described below. [Flows](flows.md#the-election-rule) gives the election rule. The question here is how to make it easy to draw the intended program and hard to misread the other one.

## What crosses out of a loop?

Start smaller. Read tokens until a line break. Give its spelling, or `"EOF"` if we run out of tokens.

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

Follow the value wire through the crossing. It was a break token above and it's **that same token** below. The case wire to its right now says “the iteration stopped on a break”. Only a case that can stop the iteration meets the flow from above.

“Ran to completion” is a fresh case at the ultimate iteration collect, even if there's nothing left to gather there. An empty input completes without ever taking the `other` case. And if we split into A, B and C and stop on A, neither B nor C is *the* complement. Don't run a complement case wire into the close. It would look like another stop.

### Add a second stop, then keep the prefix

Stop on a break **or** an invalid token. Extend the same crossing across both value/case pairs. Each value comes out on its own wire; each case can be handled separately. The two stop cases and completion are now three alternatives. To also keep the preceding characters, add a **list before** port on the right.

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

The crossing and **list before** are parts of the same early termination site. The prefix is available whichever outcome wins. For `a b ↵ c` it's `[a,b]`; for `a b` it's also `[a,b]`. A stop on the first token gives `[]`.

**An ordinary collect on the continuing iteration does not give the prefix.** It gives the entire list in the ran-to-completion case. To get the prefix on early exit, gather it alongside the stop. Likewise, after sequencing an option out of an iteration, the iteration inside the option is available only on success. It can still be joined or filtered there.

### Which value, which steps, which collect?

Fork a wire carrying the position of **every** token. With a break at position 4, one branch can give `4` in the break case, another `[1,2,3]` unconditionally. The source alone can't say which one we want.

| Crossing port | With a break at 4 | With three tokens and no break |
|---|---|---|
| At the break | `4` | No break case |
| List before | `[1,2,3]` | `[1,2,3]` |
| List through | `[1,2,3,4]` | `[1,2,3]` |
| Last before | `3` | `3` |

Keep the usual left/right discipline on **both** sides of the crossing:

- Put the values to take out in a particular case just **left** of its case wire. A plain crossing is a good candidate for “at”.
- Put unconditional collections **right** of the terminating cases. A value available on every preceding step can be gathered here. Every such step was a character in the example, so the character wire qualifies even though originally it belonged to a case. It wouldn't qualify for “through”: the terminating token isn't a character.
- Mark each port separately, as for an ordinary collect. A little fan-in and “list before” is one possibility. Which steps (*before, through, at*) and what to make of them (*list, last, sum*) are different questions. The symbols and how to express a missing last value on an empty prefix are open.

Stopping on A rules out A on the prefix; it doesn't rule out C. With A, B and C, a B-only value still needs a way to account for C steps. And nothing here supplies the suffix after a stop.

Several collects can sit side by side. Equally, draw separate sites in parallel using the same input flow and case wires. Reusing a wire doesn't require its consumers to make the same traversal. **Parallel reuse is different from feeding one shortened iteration into another shortening.**

## Two ways to read the files

The following figures show just the flow wiring. Reading a file gives a read-error flow and lines. Uncollecting those lines gives the inner iteration. Processing a line gives a line-error flow and a result. The same four flow wires enter both pictures, and the same result wire goes into the final list collect.

### First problem in file order

Commute the line error out of the lines of **one file**. The two errors can now participate in **one barrier** across the files. Join the surviving iterations. The malformed line in file 1 wins.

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

The read error can go straight to the barrier while the line error gets there by way of another commute. The diagram only orders nodes where it has to. No need to pack errors together and split them apart again.

### Check readability across all files first

Commute the read error out of the files **on its own**. Join the iterations. Commute the line error out of that joined iteration. The unreadable file 3 wins, even over a bad line in file 1.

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

The second commute is **subordinate** to the first. Its iteration is only available if *all* files were readable. On an endless supply of readable files, this policy can't report even a malformed first line. That's a difference in answers, not just in how long the work takes.

In a joint election, compare **steps first**, then **left-to-right port order within a step** if independent checks can both fail. Cases of one split are mutually exclusive; their order can't break a tie. Don't confuse a tie-break with giving one kind of error priority over *all* steps. An editor mustn't reorder meaningful ports just to tidy the drawing.

## Make the difference visible in three places

### 1. Along the iteration wire

Make priority visually distinct. In the second figure, a little of the first commute should follow the **iteration** wire through the join and end in an **arrow pointing at the subordinate commute**. This is a derived mark, not another flow input. Only follow the path that leads to a subordinate shortening. No arrow for a lone commute, unrelated parallel uses, or participants in one joint barrier. The figures use labels in place of that proposed mark.

The test is the relationship, not merely counting crossings. In the first figure the line error crosses two levels to reach the joint election. That doesn't give it global priority. In the second, inserting a join between the two shortenings doesn't erase priority.

### 2. While drawing

Keep three actions distinct:

1. **Ask for a swap.** “I want this error outside the iteration; I'll handle it later.” This is a [time-travel program](flows.md#time-travel-vs-no-time-travel-programs). Specify the desired relative nesting without choosing how to achieve it. Show the inferred wiring faintly. Prefer one joint commute at the shared level where possible, as when only the desired end result was drawn.
2. **Extend an earlier commute.** Reach back and add a participant. In the files example, lift the line error out of the inner iteration, enlarge the file barrier, and leave the join on the inside. The programmer can do this even if they drew the join before discovering the second error.
3. **Draw a separate sequencing commute.** This deliberately establishes another condition. Require the precedence to be explicit under the election rule and show the arrow. Don't silently reinterpret an already explicit series as a joint election.

A request to swap is weaker than a sequencing commute. Sequencing lists of alternatives makes combinations; sequencing again can make vastly more combinations. Two explicit crossings aren't generally a no-op. We don't need a new error-propagation primitive to express either file program. The effects-style intuition — work on the values and handle errors at the end — is useful for **authoring**; join and sequencing commute already express the choices in the resolved program.

**Fork test.** Say another branch already collects line counts for an inventory. It must still report the unreadable file even if processing reports the malformed line. Keep the original commute for inventory; grow a separate barrier for processing, sharing the input wires. Conversely, if processing each line actually **needs** the total line count across all files, that dependency may require establishing readability first. Inference must respect it.

An uncollect fixes the elements, order and correspondence between values on a step. It doesn't fix a single traversal for every use. Likewise, later wiring can settle a question an abstract swap left open. A good test for natural inference is whether adding an independent use changes an existing answer, or making an inferred operation explicit accidentally expresses a stronger program.

### 3. Where the wires come together

The two programs have isomorphic ordinary result types. Use the **spaces between the ports** to show what that type forgets. Read the same three wire ends in the two figures as:

| Read-error wire | Between | Line-error wire | Between | Result wire |
|---|:---:|---|:---:|---|
| file error | **or** | line error | **otherwise** | list |
| file error | **otherwise** | line error | **otherwise** | list |

The first reads “any of these errors, otherwise the list”. The second reads “any file error, otherwise any line error, otherwise the list”. The names here stand for the actual wires. Try a grouping bracket for **any … or** and a directional separator for **otherwise**, with words where helpful. No need to invent a value that contains the alternatives.

**Check what the programmer asks for against where the wires came from.** Infer and display the relationship when it's left open. If a merge explicitly asks for competing errors but the wires came through successive conditions, it doesn't fit. Say which error has priority and point to the commutes. Changing a separator alone mustn't change the election. Offer to grow the earlier barrier if the wiring admits it.

Show the same relationships at the bottom of an unfinished diagram and on a reusable sub-diagram's interface. A caller shouldn't have to open the box to find out which problem wins. For the joint election:

| What's still open | What the bottom edge says |
|---|---|
| Both errors and the joined iteration | Any file or line error, otherwise the iteration with its per-line value |
| The list has been collected | Any file or line error, otherwise the list **value** |
| All alternatives have been handled into one value | Just that value |

The middle row has no iteration wire. The error wires still have a relationship to one another and to the value. In general a **set of wires can have checkable structure** without becoming a wire carrying a tuple or tagged union. This goes alongside the familiar pairings of a flow with its element and a case with its values.

## What the notation still has to distinguish

Add syntax errors and invalid values. A file can be checked line by line, checked for syntax throughout **that file** before validating its values, or checked for syntax across **all files** before validating any values. Assume readable files and put an invalid value on the first line.

| Where's the syntax error? | First in reading order | Syntax first per file | Syntax first globally |
|---|---|---|---|
| Next line of the same file | Value | Syntax | Syntax |
| First line of the next file | Value | Value | Syntax |

Numbering the outgoing errors by priority loses the extent of the election. A reusable per-file checker can have an internal “otherwise” and still participate in a first-in-file-order election outside. How much nesting to show at the outer boundary, and how to show it compactly, are open. So is whether ordinary mutually exclusive cases and alternatives that competed need distinct grouping symbols. Keep the distinction available even if they sometimes draw alike.
