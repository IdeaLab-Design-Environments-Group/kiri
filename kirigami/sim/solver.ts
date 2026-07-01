import type { BarHingeModel } from "./model.js";
import {
  accumulateForces,
  computeDt,
  computeFaceNormals,
  computeThetas,
  integrate,
} from "./forces.js";

/** CPU reference solver, twin of the GPU path. foldPercent 0→1 scales crease targets to fold the net */
export class FoldSolver {
  readonly dt: number;
  /** Persistent per-crease fold angle, unwrapped across steps. */
  readonly theta: Float32Array;
  foldPercent = 0;

  constructor(readonly model: BarHingeModel) {
    this.dt = computeDt(model);
    this.theta = new Float32Array(model.creases.count);
  }

  /** Advance one explicit step at the current `foldPercent`. */
  step(): void {
    this.driveBoundary();
    computeFaceNormals(this.model);
    computeThetas(this.model, this.theta);
    accumulateForces(this.model, this.theta, this.foldPercent);
    integrate(this.model, this.dt);
  }

  /** Forward process (DETC §3.2): move driven nodes along rest→goal by foldPercent. They are also fixed */
  private driveBoundary(): void {
    const m = this.model;
    const fp = this.foldPercent;
    for (let i = 0; i < m.numNodes; i++) {
      if (!m.driven[i]) continue;
      for (let d = 0; d < 3; d++) {
        m.position[3 * i + d] = m.rest[3 * i + d] + (m.goal[3 * i + d] - m.rest[3 * i + d]) * fp;
      }
    }
  }

  /**
   * Run iters steps, easing foldPercent exponentially toward targetFold.
   * A fast ramp injects energy the explicit integrator can't dissipate.
   */
  solve(iters: number, targetFold = this.foldPercent): void {
    for (let i = 0; i < iters; i++) {
      this.foldPercent += (targetFold - this.foldPercent) * 0.004;
      this.step();
    }
    this.foldPercent = targetFold;
  }

  /** Current measured fold angle θ of crease `i` (signed; dihedral γ = π − θ). */
  thetaOf(i: number): number {
    return this.theta[i];
  }

  /** Copy current node positions out as an [x,y,z][] (e.g. for assertions). */
  positions(): [number, number, number][] {
    const out: [number, number, number][] = [];
    const p = this.model.position;
    for (let i = 0; i < this.model.numNodes; i++) {
      out.push([p[3 * i], p[3 * i + 1], p[3 * i + 2]]);
    }
    return out;
  }
}

/** Measure the dihedral fold angle θ across two faces sharing edge (e0,e1). Test helper. */
export function measureTheta(
  model: BarHingeModel,
  face1: number,
  face2: number,
  e0: number,
  e1: number,
): number {
  computeFaceNormals(model);
  const N = model.faces.normal;
  const n1 = { x: N[3 * face1], y: N[3 * face1 + 1], z: N[3 * face1 + 2] };
  const n2 = { x: N[3 * face2], y: N[3 * face2 + 1], z: N[3 * face2 + 2] };
  const p = model.position;
  const e = {
    x: p[3 * e1] - p[3 * e0],
    y: p[3 * e1 + 1] - p[3 * e0 + 1],
    z: p[3 * e1 + 2] - p[3 * e0 + 2],
  };
  const el = Math.hypot(e.x, e.y, e.z) || 1;
  const eh = { x: e.x / el, y: e.y / el, z: e.z / el };
  const x = Math.max(-1, Math.min(1, n1.x * n2.x + n1.y * n2.y + n1.z * n2.z));
  const cr = {
    x: n1.y * eh.z - n1.z * eh.y,
    y: n1.z * eh.x - n1.x * eh.z,
    z: n1.x * eh.y - n1.y * eh.x,
  };
  const y = cr.x * n2.x + cr.y * n2.y + cr.z * n2.z;
  return Math.atan2(y, x);
}
