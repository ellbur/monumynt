// Runs compiled JavaScript: for tests and for showing sample runs.

import { compile } from './pipeline.js';
import type { Externs } from './interpret.js';
import type { Json, Program } from './program.js';

/** Compiles a program and returns it as a callable function taking the inputs in order. */
export function load(program: Program, externs: Externs = {}): (...inputs: Json[]) => any {
  const source = compile(program);
  return new Function(...Object.keys(externs), `'use strict';\n${source}\nreturn ${program.name};`)(...Object.values(externs));
}

/** The names of a program's inputs, in the order the compiled function takes them. */
export const inputNames = (program: Program) => program.nodes.flatMap((n) => (n.kind === 'input' ? [n.name] : []));

/** Compiles and runs a program on named inputs. */
export function run(program: Program, inputs: Record<string, Json>, externs: Externs = {}): any {
  return load(program, externs)(...inputNames(program).map((name) => inputs[name]));
}
