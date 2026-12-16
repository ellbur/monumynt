// Programs shown in the design docs (plans/*.md), beyond the examples in
// examples.ts. `npm run compiled` writes the JavaScript each one compiles
// to under its figure, so a reader can see what a diagram means.
//
// Each has a sample input, so the tests can check that the code shown
// really does what the diagram says.

import { Builder } from './build.js';
import { examples } from './examples.js';
import type { Json, Program } from './program.js';

export interface Figure {
  program: Program;
  inputs: Record<string, Json>;
  /** The names called by the program, for the sample run. */
  externs?: Record<string, unknown>;
}

/** One value, split by what kind of thing it is, and merged again. */
function shapeArea(): Figure {
  const b = new Builder('shapeArea');
  const shape = b.tagged(b.input('shape'), 'kind', ['square', 'rect']);
  const square = b.binary('**', b.field(shape.square.value, 'side'), 2);
  const rect = b.binary('*', b.field(shape.rect.value, 'width'), b.field(shape.rect.value, 'height'));
  return { program: b.finish({ area: b.merge([[shape.square.case, square], [shape.rect.case, rect]]) }), inputs: { shape: { kind: 'rect', width: 2, height: 5 } } };
}

/** A join: every tag of every post, in one list. */
function allTags(): Figure {
  const b = new Builder('allTags');
  const post = b.uncollect(b.input('posts'));
  const tag = b.uncollect(b.field(post.el, 'tags'));
  return { program: b.finish({ result: b.collect(b.join(post.flow, tag.flow), tag.el) }), inputs: { posts: [{ tags: ['tea', 'cake'] }, { tags: [] }, { tags: ['jam'] }] } };
}

/** Two lists that know nothing of each other, one opened inside the other: every x with every y. */
function sumTable(): Figure {
  const b = new Builder('sumTable');
  const x = b.uncollect(b.input('xs'));
  const y = b.uncollect(b.input('ys'), { within: x.flow });
  const row = b.collect(y.flow, b.binary('+', x.el, y.el), { name: 'row' });
  return { program: b.finish({ result: b.collect(x.flow, row) }), inputs: { xs: [1, 2], ys: [10, 20, 30] } };
}

/** A collect that keeps only the last value reached: a running total. */
function orderTotal(): Figure {
  const b = new Builder('orderTotal');
  const order = b.uncollect(b.input('orders'));
  return { program: b.finish({ total: b.sum(b.collect(order.flow, b.field(order.el, 'price'))) }), inputs: { orders: [{ price: 4 }, { price: 6 }] } };
}

export const figures: Figure[] = [shapeArea(), allTags(), sumTable(), orderTotal()];

/** The program a doc names: one of the figures above, or an example from examples.ts. */
export function figureNamed(name: string): Figure | undefined {
  return figures.find((f) => f.program.name === name) ?? examples.find((e) => e.program.name === name);
}
