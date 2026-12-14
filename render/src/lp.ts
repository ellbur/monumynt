// A small builder over javascript-lp-solver for the difference-constraint
// LPs the layout uses (level assignment and x coordinates).

import solver from 'javascript-lp-solver';

export class LP {
  private vars = new Map<string, Record<string, number>>();
  private constraints: Record<string, { min?: number; max?: number; equal?: number }> = {};
  private n = 0;

  /** Declare a variable (values are >= 0). Re-declaring adds to its cost. */
  variable(name: string, cost = 0): string {
    let v = this.vars.get(name);
    if (!v) {
      v = { cost: 0 };
      this.vars.set(name, v);
    }
    v.cost += cost;
    return name;
  }

  /** sum(coef * var) >= rhs */
  atLeast(terms: Array<[string, number]>, rhs: number) {
    const c = `c${this.n++}`;
    this.constraints[c] = { min: rhs };
    for (const [name, coef] of terms) {
      const v = this.vars.get(name) ?? (this.variable(name), this.vars.get(name)!);
      v[c] = (v[c] ?? 0) + coef;
    }
  }

  equal(terms: Array<[string, number]>, rhs: number) {
    const c = `c${this.n++}`;
    this.constraints[c] = { equal: rhs };
    for (const [name, coef] of terms) {
      const v = this.vars.get(name) ?? (this.variable(name), this.vars.get(name)!);
      v[c] = (v[c] ?? 0) + coef;
    }
  }

  /** Adds a variable t with cost `weight` and t >= |a + offA - (b + offB)|. */
  absDiff(a: string, offA: number, b: string, offB: number, weight: number, tag: string) {
    const t = this.variable(`abs_${tag}`, weight);
    // t - a + b >= offA - offB ;  t + a - b >= offB - offA
    this.atLeast([[t, 1], [a, -1], [b, 1]], offA - offB);
    this.atLeast([[t, 1], [a, 1], [b, -1]], offB - offA);
  }

  solve(): Map<string, number> | null {
    const model = {
      optimize: 'cost',
      opType: 'min' as const,
      constraints: this.constraints,
      variables: Object.fromEntries(this.vars),
    };
    const res = solver.Solve(model as any) as any;
    if (!res || !res.feasible) return null;
    const out = new Map<string, number>();
    for (const name of this.vars.keys()) out.set(name, typeof res[name] === 'number' ? res[name] : 0);
    return out;
  }
}
