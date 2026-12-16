// Program -> JavaScript, end to end: the front end writes the program in the
// intermediate language (front.ts), and the back end compiles that
// (compile.ts). Neither half knows about the other.

import { compileILDetails, compileILToAst, lowerIL } from './compile.js';
import { toIL } from './front.js';
import type { Fn } from './il.js';
import type * as js from './js.js';
import type { NodeId, Program } from './program.js';

/**
 * The compiled program as JavaScript source: one function, named after the
 * program, taking the inputs in order. It returns the output, or an object
 * of the outputs if there are several. If the function needs the `once`
 * helper, that comes first. Throws ProgramError if the program is not well
 * formed.
 */
export function compile(program: Program): string {
  return compileDetails(program).source;
}

/**
 * The compiled program, with what the compiler can say about it:
 *   source  the JavaScript, as `compile` returns it
 *   eager   collects (by node id) whose lists may be filled, and saved
 *           values that may be worked out, when nothing turns out to need
 *           them. Empty for most programs.
 *   twice   ops and collects (by node id) that may be worked out a second
 *           time, where a flow needs its own result and the value is inside
 *           a case. Empty for most programs.
 */
export function compileDetails(program: Program): { source: string; eager: NodeId[]; twice: NodeId[] } {
  return compileILDetails(toIL(program));
}

/** The compiled program as a syntax tree: one function declaration. Any helper it calls is not included. */
export function compileToAst(program: Program): js.Stmt {
  return compileILToAst(toIL(program));
}

/**
 * The program in the intermediate language, after the back end has given
 * every loop that needs one a second loop over what the first saved.
 * `rewrites` counts how many times that was done, `saved` the lists
 * introduced to do it, and `rejoined` how many times two of those loops
 * were put back into one. For tests and for looking at.
 */
export function lower(program: Program): { fn: Fn; rewrites: number; saved: number; rejoined: number; text: string } {
  return lowerIL(toIL(program));
}
