// Monumynt compiler: a program encoding and two transforms.
//
//   Builder / Program   the encoding (build.ts, program.ts)
//   check / analyze     is it well formed; which flows is each wire inside (analyze.ts)
//   toDiagram           program -> diagram text for render/ (diagram.ts)
//   compile             program -> JavaScript source (compile.ts)
//   interpret           the reference meaning, to test the compiler against (interpret.ts)

export * from './program.js';
export { Builder, type Arg, type Case, type Flow, type Value } from './build.js';
export { analyze, check, ProgramError, type Analysis, type FlowId, type FlowWire, type Problem } from './analyze.js';
export { toDiagram, type DiagramOptions } from './diagram.js';
export { compile, compileDetails, compileToAst, lower } from './pipeline.js';
export { compileIL, compileILDetails, compileILToAst, lowerIL } from './compile.js';
export { interpret, type Externs } from './interpret.js';
export { toIL } from './front.js';
export { flatten, nest, type Block, type Def, type Entry, type Fill, type Flat, type Fn, type How, type Id, type Item, type Loop, type Val, type Work, type Yield } from './il.js';
export { interpretIL } from './il-interpret.js';
export { printIL } from './il-print.js';
