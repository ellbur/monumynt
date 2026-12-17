# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

ReScript 12 project compiling to ES modules and running on Node. Source lives in `src/`; the compiler emits `.res.mjs` files under `lib/es6/` (mirroring the `src/` tree).

This is an experimental sandbox for a visual flow-based programming language. Design docs live under `plans/` (design explorations, most far ahead of the code); `plans/README.md` is the index with reading order and per-document status. Rejected/dissolved ideas are recorded in place in the doc that owns the topic, short and reason-focused — check the relevant doc's rejection notes before proposing a construct, and its status header before treating something as rejected (deferred optimisations and unpicked candidates are not rejections). **The graphical / layout side is explicitly out of scope here** — work in this repo is the non-visual building blocks (data structures, compile pipeline). One refinement (2026-08-12, recorded as the "visual leap" standing constraint in `plans/language-design-philosophy.md`): *implementing* the visual side is out of scope, but *thinking about visual representability* is in scope — no design may corner the language out of its eventual drawing, and "how would this draw?" is a question every proposal owes an answer to. Specifically out of scope: `plans/graph-representation.md`, `plans/visual-layout-guidelines.md`, `plans/rendering-algorithm.md`, `plans/program-to-graph-transformation.md`, and visual sections of the other docs (vertical-segment custom-flow drawings, rail drawings, etc.).

**Rendering now has a home:** `render/` is a TypeScript package (its own `npm` setup, independent of the ReScript build) for generic diagram layout + SVG rendering — see `render/README.md`. Run `npm run check` there after changing it. **Figures in design docs** are written as ```` ```diagram ```` blocks in a small text syntax (described in `render/README.md`, "Diagram syntax"). After adding or editing one, run `npm run diagrams` in `render/`: it renders each block to `diagrams/<name>.svg` next to the doc and keeps an image link under the block. **Compiled code in design docs** (asked for 2026-12-17: "the new docs in plans should show compiled code where it makes sense. This helps explain what the diagram means"): where a figure is a program the new compiler can compile, the doc shows the JavaScript under it. Never type that code in. Write `<!-- compiled: name -->` followed by an empty ```` ```js ```` block and run `npm run compiled` in `compiler/`: it fills the block from the program of that name (`compiler/src/figures.ts`, or an example in `compiler/src/examples.ts`), and also writes the text of a ```` ```diagram name ```` block in the same doc from that program, so picture and code are of one program; then run `npm run diagrams` in `render/`. `npm test` in `compiler/` fails when a doc is out of date.

**The new compiler has a home:** `compiler/` is a TypeScript package (its own `npm` setup, like `render/`) that is replacing the ReScript compiler under `src/` — see `compiler/README.md`. It holds a plain-data encoding of programs, a program → diagram transform (emitting `render/`'s diagram syntax), and a program → JavaScript compiler that aims for idiomatic code shaped like the diagram (an uncollect is a `for` loop, a collect is a list and a `push`). The compiler is two halves with a small lazy **intermediate language** between them (`compiler/intermediate-language.md` is the design record; `src/il.ts` the data): the **front end** (`src/front.ts`) knows about flows and only says what a program means (an op is a definition, an uncollect a loop, a collect a fill and a `yield`); the **back end** (`src/store.ts`, `src/compile.ts`) knows nothing about flows and decides when and where everything runs. Keep that split: flow knowledge stays out of the back end, and placement decisions stay out of the front end. When a loop needs its own result (a collect feeding back into its own flow), the second loop reads what the first one saved rather than working it out again: `src/store.ts` rewrites the function, intermediate language in and out. A node runs only if its value is needed (the diagram gives no statement order, so this is a guarantee, not an optimisation): a costly value used only inside a loop waits in an `if (list.length > 0)` block with that loop, or in a `once` cell where one `if` cannot say when (the uses under one loop are judged together: read in both branches of a choice in the loop, or on every step and again deeper in, is "when that loop takes a step", so the `if`, not a cell), and a whole loop can wait in a `once` cell the same way (`const total = once(() => { let total = 0; for ... ; return total; })`); cheap built-in ops never wait, a loop never waits for loops that take the same steps, and JavaScript exceptions do not count as observable (only the language's own error constructs will). `sum` is a built-in op that compiles to a running total kept by the loop (a `sum` fill in the intermediate language); how a sum is *drawn* is deliberately not settled (it waits for threads). `compileDetails(program).eager` lists what the compiler works out without being sure it is wanted (now nearly always a cautious report about a saved list, not real waste). **Case splits** (added 2026-12-15): values are splittable as they are, Haskell/ML style, with no discriminator wired in. A `split` node says how a value shows its case (yes/no, or a tagged record such as `{ kind: 'circle', ... }`) and gives each case a case wire and, for a tagged split, the value known to be in that case; a `merge` node closes it. In the intermediate language a split is two kinds of definition, not a block: `shape as circle` and `choose(shape, circle: a, square: b)`. The explicit test (`shape.kind === 'circle'`) appears only when the back end writes the JavaScript. A split compiles to `test ? a : b`, or to one `if`/`else` statement per split when a case needs statements of its own, it is a tagged split, or several merges share the split; a tagged split tests every case and throws on a tag that is none of them (a safety net: placement assumes that error never happens, like JavaScript's own); only the case that came up is worked out, and a value read from a case's wire is never read outside its case, however cheap. Not built yet: ways of stopping a loop early other than the one commute below, a "may be missing" split kind (may not be wanted now that the option flow exists). When a second loop needs what the first worked out only in one case of a split, the first loop saves a record per case (`{ kind: 'courier', fee }` or `{ kind: 'pickup' }`; for a yes/no split the record holds the tested value, `{ rush, fee }` or `{ rush }`) and the second loop splits that record, with no tag check since the compiler made it (`closed` on the `choose`). A value saved for a second loop that nothing is sure to work out is saved **held, not worked out**: `hold(fee)` and `ask(held)` in the intermediate language, a `once` cell saved as it is and called by whichever loop asks first in the JavaScript (the lazy-language fallback, asked for 2026-12-15). `store.ts` holds every value it saves and judges nothing about need; the back end's last pass (`settle` in `compile.ts`) takes the hold off wherever the value is worked out anyway (nothing costly goes into it, the first loop needs it for itself, a second loop asks for it on every step, or a total riding along in the same `for` works it out regardless), so a `once` cell around a saved value always means "this may never be run". Also held: a value no record can carry (needed in more cases than the first loop had it in, in several cases but not all, or sitting outside an inner loop and used only in a case inside it). What a held value reads is held too if the second loop needs it. Which `ask` goes with which `hold` is read off the function (following the saved records back), never kept in a side table. **Lazy is the default; sharing a `for` is cleverness kept only where it is sure to waste nothing** (the user's rule, 2026-12-16: "after all the cleverness fails, we resort to a fully lazy implementation. That should be the default when we're not sure if the cleverness works"). A list or total that takes work of its own and may not be wanted when its loop runs does not ride along in the shared `for`: it gets a loop of its own (`rider` in `compile.ts`, split off with the same `replay` rewrite a second loop gets, shared values saved held), and that loop waits in a `once` cell or an `if` like any waiting loop. A fill keeps its place in the `for` only if it is wanted whenever the loop runs, takes no work of its own, or each costly piece of its work is done for a wanted fill anyway or only on steps where a second loop over the same steps reads it. Afterwards **loops that were one loop go back into one `for`** (`together` in `compile.ts`, asked for 2026-12-16) wherever that is sure to cost nothing: same block, same list, both from one loop of the program (two loops the program drew stay two), neither needing a list the other's `for` fills, and `eager` no larger for the function with the two as one. Known rough spots, tidiness not correctness: a loop over a saved list is never folded back into the loop that fills it, and a split-off loop reads a saved list where walking the original again might read better. `compileDetails(program).twice` lists what a second loop still works out again: only an inner loop's list that both loops need and no step is sure to make. It covers the iter flow (opened from lists), the option flow, case splits, and one commute (an option flow out of an iter flow) so far. **A flow is control, not data** (the user's ruling, 2026-12-17: "we don't need an option type to have an option flow"; "control should be explicit rather than buried in data"). A flow has no encoding of its own; an uncollect and a collect together are a rule for building the code between them. So a kind of flow does not come with a type of value: an uncollect says how it gets a flow out of a value and a collect says what it makes of one, and one kind of flow can have several of each ("there doesn't have to be one default collect for a given flow"). The kinds of flow are **iter** and **option** (kept apart on purpose: a port that gives an option flow reads as "this can fail", an iter flow does not). In the program encoding an uncollect has `from: 'list' | 'nullable'` and a collect `how: 'list' | 'nullable'`; the builder has `b.uncollect` / `b.collect` for lists and `b.uncollectNullable` / `b.collectNullable`. Do not talk of "an option of an option" or tie a flow to a value type: no option value exists in the language yet (one may be added some day, with its own collect). Wanted, not built: a collect of an option flow that takes a default value (the same as turning the flow into cases and merging); turning any case into an option flow, and filtering straight from a case (both cross wires in the drawing: a case wire sits right of its values, a flow wire left); calls with a flow output port (a function that can fail gives an option flow port and a value port; "flow output ports are a good thing to have"); other openers and collects of the iter flow (a stream, only the last result; the user's "maybe the list flow and the stream flow aren't different", still a maybe). **Option flow** (added 2026-12-16): a nullable uncollect opens a value that may be missing into an option flow and the value known to be there; a nullable collect gives the value, or `null` if the flow took no step (if the value is itself `null` the two look alike afterwards: a fact about that one collect); a join of an iter flow with an option flow inside it is a filter (no filter node), an option flow with an iter flow inside it is an iter flow, two option flows an option flow. "Missing", to the nullable uncollect, is JavaScript's `null` or `undefined` (test `!= null`). In the intermediate language an option flow is a **loop that takes one step at most** (`loop coupon in maybe order.coupon:`) with a third kind of fill, `maybe`; it is a loop and not a kind of split because a filter has to skip a step, which a `choose` cannot say. The back end writes it as `if (v != null) { ... }`, or `v != null ? x : null` when the step only settles the loop's results; reads the loop's entry as the tested value itself (`entriesAsValues` in `compile.ts`, one variable for both); never makes an option flow with nothing costly in it wait (asking whether a value is there is no work), while one with a call in it waits like any loop; and for a second pass saves one record or nothing, read by an `if` on that record, where a list loop saves a list. Known rough spots: a filter that needs a second pass saves every step's value and tests again (one saved list of the values that were there would read better); nested option flows are nested `if`s, never `&&`, and `?.`/`??` are not written. How an option flow is *drawn* differently from an iter flow is not settled (the diagram writes "uncollect nullable" / "collect nullable" beside the same brackets). **Commute: a loop that stops early** (added 2026-12-17; the user chose it as the first kind of early termination to look at: "the sequence commute of an option flow out of an iter flow"). A `commute` node takes an outer and an inner flow and gives two flow ports: `outside` (the option flow, now around the loop: it takes its step only if the inner one took a step on every step of the iter flow) and `inside` (the iter flow, unchanged, now within it); `b.commute(outer, inner)` in the builder. Only this one commute is built: one option flow out of the one iter flow it was opened in. The stop is never said anywhere; it is the need-only-if-needed guarantee (the first step with no value settles the answer, nothing asks about later steps), and both interpreters do exactly that. In the intermediate language it is three small things, none about flows: an `every` fill (true if every yielded value was true, asked in order and no further than the first false), `x != null` as a value, and `loop when test:` (one step if the test is true). The list collected through the commute is the plain filter's list; it is "the list when all were there" only by being read inside the `when` loop. The back end writes `let complete = true;` and, first in the body, `if (v == null) { complete = false; break; }`; the `break` is written only when everything else that `for` fills is read only where the flag stayed true. **A loop that breaks never shares a `for` with one that has to finish**: the commute does not use the flow up, a collect of the flow as it was needs every step, so the two are two loops over one list (four ways of writing this were weighed; two plain loops was chosen, with saving a list as the fallback). **The faithful rule** (the user's ruling, 2026-12-17: "I think we need to go with the faithful one here. Option is an explicit flow, so we have to assume the user may expect it to be null sometimes, and the visual language offers no way to specify that a later option either does or does not wait to see if any list elements are null, because the commute is drawn to the side of the value operations so neither comes first or second"): costly work on the values inside the commuted flow is not done as the loop goes; a first loop tests and saves, and a second loop inside `if (complete)` does the work (the same machinery as a list that may not be wanted). Cheap work stays in the loop that breaks. The option flow that comes out is like any other: joined into a loop around it, it filters (rows with no cell missing); commuted again out of that loop, one gap stops both loops. Refused for now with a "not built yet" message: a join or a second commute of the `inside` flow (the second is the election rule of `plans/flows.md`; two separate commutes of one flow wire are fine, each its own loop), a value from inside the outer option flow used back on each step (the loop needing its own result through the commute), and every other commute. Known rough spots: the flag and `break` are always written, never `return null` from inside the loop; a costly outer value that only the waiting work reads sits in a `once` cell where the `if (complete)` block would do; a loop that stops while walking another loop's saved records may test `!= null` again; several commutes of one loop that share the result of an inner loop work that result out on every step (a fill cannot be held yet) and report it as `eager`. Set aside by the user until they raise them: other kinds of early termination. Run `npm test` there after changing it, and `npm run examples` to regenerate `compiler/EXAMPLES.md` (diagram + intermediate language + compiled code for each example program). There is no textual syntax for programs or for the intermediate language and none is wanted for now: programs are written with the builder.

`README.md` (root) has the project overview and possible next steps; consult it and `plans/README.md` before proposing big additions.

## Commands

- `npm run build` — one-shot compile (`rescript`)
- `npm run dev` — watch mode (`rescript -w`)
- `npm run clean` — remove generated artifacts
- `npm start` — run `node lib/es6/src/Main.res.mjs` (the compiled entry point — currently the test runner)

## Source layout

- `src/JsAst.res` — typed AST for a useful subset of JavaScript (literals, member/index, calls, arrows, function expressions, binary/unary/update/assignment, ternary, sequence, spread, await; statements covering let/const/var, if, while, do, for/for-of/for-in, return/break/continue/throw, try, function decl, label; ESM import/export; `ERaw` — a verbatim-JS escape hatch for the textual form's `js "…"` externs, printed parenthesized). No classes, generators, JSX, decorators, template-literal substitutions, or destructuring patterns beyond simple parameters.
- `src/JsPrint.res` — precedence-aware pretty-printer. Handles the tricky cases (`**` right-associativity with no-unary-on-the-left, `??` mixing with `&&`/`||`, statement-start ambiguity with `function` and `{`, arrow bodies that begin with `{`). Falls back to bracket notation for property accesses when the name isn't a valid identifier.
- `src/JsBuild.res` — smart constructors mirroring `JsAst` variants for ergonomic construction. `JsBuild` shadows several short names (`add`, `mul`, etc.) — be aware when `open`ing it.
- `src/Program.res` — **the program of record**: the ports-first representation. A program is a **node set + distinguished outputs** (no root expression). Node kinds: `Lit`, `App({fn, args})`, `Uncollect({flowKind, input, nesting})` (flowKind `List` / `Option` / `Stream` / `Case({alts, discriminator})` — the opener; `Stream` is the pulled-on-demand axis, structurally identical to `List`), `Collect({branches})` (the consumer — coverage read off the branches: iter, full case, partial case), binary `Join({outer, inner})`, `Commute`, `Cross({left, right})`, and the `DelayRead`/`DelayWrite` register pair. Ports are named strings: value refs are `ValuePort(node, port)`, flow refs `FlowPort(node, port)`; a Case uncollect has one `<alt>` value port and one `<alt>` flow port per alt (per-alt ports, no Branch node). Canonical `dump`/`equal`.
- `src/Build.res` — typed handles over `Program` ("strings below, typed handles above"): smart constructors return records of pre-built refs so authoring never spells a port string. The builder also *collects the node set* (that is how root-unreachable register write-halves stay in the program); `finish(b, ~outputs)` closes it. Sharing is opt-in: bind a handle once and reuse its refs.
- `src/Context.res` / `src/Poset.res` — flow-context: the ordered path of flows open on a consumer chain (bundle-provenance), with `Poset.res` the series-parallel generalisation (nesting = SERIES, Cross = PARALLEL) providing `≤` and the product `merge`. Shared by Check, Codegen, and TextResolve.
- The compile pipeline as pure passes (`plans/compile-strategy-design.md`): `Derive.res` (0, v0 identity) → `Complete.res` (2, inserts a Cross for a sibling-opens combine) → `Check.res` (1, witnesses: alignment / join-adjacency / invariance / flow-borne / coverage) → `Annotate.res` (3, write index, species, flow-variable sets) → `Codegen.res` (4). `Pipeline.res` orchestrates and returns witnesses as data. **See `src/ARCHITECTURE.md` first** — it records module status, decisions, and the worklist.
- `src/Codegen.res` — the code generator: pure let-floating placement, a `(node, port, context)` memo with prefix reuse, thunk-tagged contexts. Emitters cover the value fragment, iter/case/filter/partial collects, registers, the whole-table Cross at any rank, and the stream collect (a `zipStream` fold over `Delayed` cells — `emitIterCollect` with the loop taken out); the emitters that still raise `Codegen.Todo` are genuine gaps owned by the poset round and by the stream round's steps 3/6. `Runtime.res` is the emitted prelude, layered: three lazy helpers for the eager fragment, plus the `Delayed`-cell stream runtime when a program uses a stream flow.
- `src/Text*.res` — the textual surface (`textual-representation-design.md`): `TextLex` (line-oriented lexer) → `TextParse` → `TextAst` → `TextResolve` (names, taps, implicit flow stack → `Build`), and `TextPrint` (`Program` → text, fused postfix chains).
- `src/Main.res` — the smoke suite / playground (`npm start`). Text and handles building identical wiring, eval'd results validated against author-written expected `JsAst.expr` values, and round-trips through the text surface.

## Compile architecture (current shape)

Every node compiles to a `lazy` JS binding; every reference forces. The compiler decides almost nothing about placement — bindings float to the outermost context that contains all their uses, and runtime laziness handles "compute only when needed" and "compute only once" automatically. **`src/ARCHITECTURE.md` is the deep record**; this is the summary.

Runtime helpers (emitted per output, from `Runtime.res`):

```js
const __lazy__ = (t) => ({v: undefined, t, c: false});
const __lazyDone__ = (v) => ({v, t: null, c: true});
const __force__ = (z) => {
  if (!z.c) { z.v = z.t(); z.t = null; z.c = true; }
  return z.v;
};
```

Key pieces of `Codegen.res`:

- **Pure placement (let-floating).** `compileValue(state, context, valueRef)` returns the statements it wants emitted, each tagged with the context it must live in. Owners claim what is addressed to them — a collect emitter buckets statements into its loop bodies and floats the rest upward; the top level (empty context) keeps everything that reaches it. Loop-invariant hoisting is what floating does by default, not an analysis.
- **Context** is the ordered stack of flows open on the consumer chain, each segment tagged with the collect whose emitted thunk owns that JS scope (`thunkOf`). Two sibling collects over one flow open structurally identical paths but distinct scopes; the tag is what stops a binding emitted in one thunk from being memo-reused in the other.
- **Memo** keys on `(node id, port)`; lookup reuses an entry whose context is a **prefix** of the requesting one. Lits memoise at the empty context (shared everywhere).
- **Dispatch** is by node kind. A `Collect` classifies its branches (iter / full-case / partial-case) and emits one self-contained thunk holding the entire iteration logic (for-of / if-chain / nested combinations); an opener's element / alt-payload value ports exist only inside a consuming collect's thunk, where the collect pre-memoises them. Multi-collect on one opener = one thunk per collect, each iterating independently.

`Pipeline.compile(p)` returns witnesses as data, or per-output compiled IIFEs; a not-yet-written emitter raises `Codegen.Todo` (a compiler gap, surfaced to the caller).

## Conventions

- **Never a function named `double` that multiplies by 2** (the user's standing rule, 2026-12-15). Not in examples, tests, docs or diagrams. Pick an example with some content to it instead.

- **Sharing is opt-in via ReScript-level binding.** Two calls to `Build.lit(b, int_(5))` produce two distinct nodes (different ids, no sharing). To share, bind the handle once and reuse its ref: `let x = Build.lit(b, int_(5)); Build.app(b, f, [x.value, x.value])`.
- **One node = one binding per accessible scope**, including `Lit`s. A shared `Lit` whose payload is non-trivial (e.g. `Math.PI`) evaluates exactly once (Lits are memoised at the empty context). Trivial literals like `5` also get bound — this is uniform and worth the noise. The caveat: a node that depends on a per-iteration value re-emits inside each consuming collect's thunk, so sharing across sibling collects' loops is not preserved (see `plans/lazy-compile-design.md`).
- **Value port vs flow port** is a first-class distinction: value refs are `ValuePort(node, port)`, flow refs `FlowPort(node, port)`. A Case uncollect exposes one `<alt>` value port and one `<alt>` flow port per alt (per-alt ports — no Branch node); a `List`/`Option` uncollect exposes `element` and `flow`. An opener's element / alt-payload value port only exists inside a consuming collect's thunk, so reaching it as a value outside one is an ill-formed reference that `Check`'s flow-borne rule witnesses. (The first-class-ports staging doc was retired 2026-08-12, migration complete; `plans/core-model.md` and `src/ARCHITECTURE.md` carry the record.)
- **Side-effect-during-recursion-with-`||` hazard**: `acc || computeDeps(a)` will skip the right operand once the left is `true`, dropping any side effect (e.g. populating a map). Bind into a `let` first, then OR the values: `let r = computeDeps(a); acc || r`. This bit us once — keep an eye on similar shapes.
- **ReScript Warning 30** ("label X is defined in both types Y and Z") fires when two top-level record types share a field name. Field names on inline records inside variants are scoped and don't conflict. Keep top-level record field names distinct (e.g. `importSpecifier` uses `imported`/`local`; `exportSpecifier` uses `exported`/`as_`).
- **Inline-record-in-variant punning gotcha**: `Join({inner})` (field punning shorthand) sometimes fails to compile with "this use of an inlined record is not allowed: its anonymous type would escape its constructor scope." The fix is to spell it out: `Join({inner: inner})`. We hit this on `join_`'s smart constructor.

## ReScript stdlib lookups

ReScript 12 includes its standard library bundled (no separate `@rescript/core` install). The signatures (`.resi` files) are at `node_modules/@rescript/runtime/lib/ocaml/Stdlib_*.resi`. Useful ones:

- `Stdlib_Array.resi` — `Array.map`, `Array.reduce(arr, init, fn)`, `Array.join(arr, sep)` (strings only; `joinUnsafe` for non-strings), `Array.flat`, `Array.push` (mutating), `Array.pop` (returns option), `Array.forEach`, `Array.forEachWithIndex`, `Array.getUnsafe`.
- `Stdlib_String.resi` — `String.repeat(s, n)`, `String.charAt(s, i)`, `String.length`, `String.split`.
- `Stdlib_Float.resi` — `Float.isNaN`, `Float.isFinite`, `Float.toString`.
- `Stdlib_Map.resi` — JS-Map binding: `Map.make`, `Map.get` (returns option), `Map.set`, `Map.has`, `Map.delete`. Generic over key type; works fine with int keys.
- `failwith` is in `Pervasives` (auto-opened); `Pervasives.res` lives next to the others.

When unsure of an API, grep these `.resi` files rather than guessing.

## Testing approach

In `Main.res`, the runner uses two FFI bindings:

```rescript
@val external evalJs: string => 'a = "eval"
@val external jsonStringify: 'a => string = "JSON.stringify"
```

It wraps the input to `eval` in `(…)` so that expressions starting with `{` (object literals) aren't reinterpreted as blocks. Comparison is via `JSON.stringify` on both sides — robust for numbers, strings, booleans, arrays, plain objects. Doesn't roundtrip functions / `undefined` / `NaN`/`Infinity`, so don't put those in expected values.

Tests are inline in `Main.res`, built via text (`TextResolve.parseProgram`) or handles (`Build`). `expectOutput(program, name, expected)` compiles via `Pipeline.compile`, evals the named output's generated JS, and compares against an author-written `JsAst.expr`; `expectRoundTrip` checks `parse(print(p))` has identical wiring and that the print is stable. Each test prints the textual form and the generated JS so the pieces can be *seen* working.

## Language design philosophy

Seven principles run through the language design; the full statements,
with the design conversations that earned each one, live in
`plans/language-design-philosophy.md`. Read that before evaluating any
new primitive or construct. In one line each:

- **Example first, then generalise.** Write the concrete case, then
  identify what makes it general — never declare structure upfront.
- **Inside-out / cases as values.** No construct makes an expression's
  interior scope differ from its exterior; cases are values you flow
  through, not scopes; no magic names.
- **Foundations before features.** Critiquing and rejecting candidates
  on paper is cheaper than implementing the wrong primitive.
- **Building blocks at the programmer's abstraction level.** Not
  minimal primitives; one obvious *reading* per program, however many
  authoring paths converge to it.
- **No bottlenecks — neither product nor sum.** Wires pass through
  combining constructs as themselves: no tuple packed just to pass a
  join (product), no tagged union packed just to pass a race (sum);
  joins and races are barriers with corresponding inputs and outputs.
- **Abstraction is the source of truth; concreteness is a derived
  view.** Lowerings are read-only derived views you reference, never
  the thing you edit; derivation is free and downward, abstraction
  earned and upward.
- **Building blocks must build (graceful expansion).** The complex
  case must be reachable from the simple case by adding structure,
  never by rewriting into a different construct — `.map()`/`.filter()`
  being unbuildable-upon, and fold's tuple bottleneck, are the
  counterexamples. Check every proposal's "+1 steps."

Alongside the principles there is a **standing method — sample
reality** (adopted 2026-07-09; statement and rules in
`plans/language-design-philosophy.md`, first run in
`plans/real-loop-survey.md`): when a construct's importance is
assumed rather than measured, an inventory needs ranking, or a rule
needs contact evidence, draw a seeded random sample of real code
(corpora installed on this machine work fine), classify it against
the current and candidate vocabulary, and let the frequencies
reweight the agenda. Seeded and documented protocol, no filtering
for interesting, biases stated with their direction, evidence kept
separate from decision. One interpretation rule binds all readings:
frequency is not importance (the 80/20 counterweight) — high
frequency ranks what must be effortless, while a rare painful shape
is a breadth obligation, never a deprioritization candidate; the
most annoying loop to write can break the language even when the
common cases are trivial. Use the method frequently — reach for it
proactively when design discussion is running ahead of evidence.

A companion lens sits beside it — **what does it mean?** (ontology).
Where sampling keeps the design in contact with real code, this keeps
it in contact with *meaning*: two constructs can compute identically
and still differ in what they *are*, and the ontological choice can
select the behaviour where the results did not force it. Reach for it
when a construct is fully pinned at the level of results but you still
cannot say in one sentence what it is (worked instance: what a Delay
is, and which flow its "next iteration" binds to — the collect that
binds it or the uncollect its value descends from — an open problem in
`plans/iteration-with-state-design.md`, where the choice changes
behaviour under a commute or a product).

## Working with the user

The user designs incrementally and likes to think out loud about a step before any code is written. Rough pattern from past sessions:

- They share an intuition or partial design and invite engagement, *not* immediate implementation. ("It seems X. Does that work?" usually means "talk it through first.")
- They prefer "baby steps" — one small, well-understood addition at a time. Don't bring in extra design dimensions ("multi-close at the same time as nested at the same time as join") in one round.
- They have strong design taste — when they say something like "we don't need to walk the stack" or "join is a pure flow operation," it's worth taking literally and working out the implications, not paraphrasing or smoothing over.
- When you see a non-obvious design tradeoff, surface it and let them choose. Multiple options laid out concretely > one chosen for them.
- **Prefer simple English — in the design docs and in chat** (preference recorded 2026-08-16). Lead with the plain-language version: a doc section should open by saying what problem it addresses and how, in words that need none of the record's jargon and with a concrete example first; the dense, cross-referenced record prose follows rather than replaces it. Same in chat — explain in plain terms before (or instead of) the record's shorthand. A reader should never need the jargon to get the gist. (First instance: the "problem, in plain terms" opening of the lifting-law inventory section in `plans/case-commute-polarity-design.md`.)
- Before declaring something done, run the test suite (`npm start`). It currently passes 352 checks; if a change drops that count, something regressed.

## Exploratory mindset

This is a research sandbox, not a codebase with settled requirements. Docs
under `plans/` and rules in this file capture *current* thinking, not
fixed constraints — when a new idea is in tension with something written
down, don't reach for the rule as the answer. Surface the tension, then
explore the idea on its own merits.

Check the record for a logged rejection of the idea — that's worth
knowing, though the reasoning may no longer hold. Don't go looking for
*support* — an idea needs none, and searching for precedent before
taking it seriously just wastes time. The record is residue of the
user's own live thinking, not an authority to satisfy.

## Honoured semantic limitations

Two properties that used to be assumed-but-unchecked are now enforced by `Check` (witnesses returned as data, not crashes):

- **No time travel.** Combining values from incomparable flows (siblings not on the same nesting chain) is ill-formed. `Check`'s alignment rule witnesses it (classifying bundle-mixing vs a completable time-travel gap that `Complete` fills with a Cross); the poset round is extending the context model that backs it.
- **Closed-scope leakage** used to be on this list (referencing a binding emitted inside an already-built thunk from outside it, producing JS with an out-of-scope variable). It's now structurally guarded: the memo only reuses a binding whose context is a prefix of the requesting one, and an opener value port (element / alt payload) reached outside its consuming collect's thunk is witnessed by `Check`'s flow-borne rule. Kept as a note in case a future change bypasses the memo.

## Notes

- `rescript.json` controls the compiler: ESM output, emits under `lib/es6/` (`in-source: false`), `.res.mjs` suffix.
- `package.json` has `"type": "module"` — Node treats the emitted files as ESM.
- `lib/` is gitignored; only `.res` sources are tracked.
- **Reviewing a doc on the phone**: `tools/review-app/` splits a design doc into cards with comment boxes, publishes it as an Artifact page, and writes the comments back into the doc as `- **OH Comment**:` bullets. Its `README.md` has the steps.
