# monumynt

An experimental visual dataflow programming language.

In Monumynt, programs are top-to-bottom diagrams of nodes and wires. Ordinary data travels on **value wires**, while control structure travels alongside it on **flow wires** (to the left) and **case wires** (to the right) — avoiding callback plumbing, tuples, and tagged unions.

## What programs look like

### Iteration without lambdas

Uncollect opens a list into a flow wire and an element wire; collect closes it back into a list.

![Fahrenheit conversion diagram](plans/diagrams/fahrenheit.svg)

```js
function fahrenheit(temps) {
  const result = [];
  for (const temp of temps) {
    result.push(temp * 9 / 5 + 32);
  }
  return result;
}
```

### Branching with case wires

A case split gives each branch its own value wire with a case wire on the right, reconverging at a merge.

![Shape area diagram](plans/diagrams/shapeArea.svg)

### Filtering and stopping early

Operations on flow wires alone (`join` and `commute`) control how nested flows combine, without touching value wires.

Joining an option flow into a list flow filters out missing values:

![Filter emails with join](plans/diagrams/replyTo.svg)

Commuting an option flow out of a list flow stops at the first missing value:

![Stop on first missing price with commute](plans/diagrams/priceList.svg)

### Barriers instead of tuples or tagged unions

When multiple flows coordinate at once (like `Promise.all` or `Promise.race`), a horizontal **barrier** stretches across their columns so every value wire keeps its own identity.

![Product barrier](plans/diagrams/product-barrier.svg)

![Alternative barrier](plans/diagrams/alternative-barrier.svg)

## Repository layout

| Folder | What's inside |
|---|---|
| [`plans/`](plans/README.md) | Current language specification (`core-model.md`, `flows.md`, `early-termination.md`, `open-design.md`) |
| [`compiler/`](compiler/README.md) | TypeScript compiler (program → diagram and program → JavaScript) and [33 worked examples](compiler/EXAMPLES.md) |
| [`render/`](render/README.md) | Generic TypeScript diagram layout engine and SVG renderer |
| [`src/`](src/ARCHITECTURE.md) | Earlier ReScript 12 compiler prototype |
| [`old-plans/`](old-plans/) | Earlier design explorations kept for reference |

## Running

- **TypeScript compiler:** `cd compiler && npm install && npm test`
- **Diagram renderer:** `cd render && npm install && npm run dev`
- **Earlier ReScript prototype:** `npm install && npm run build && npm start`
