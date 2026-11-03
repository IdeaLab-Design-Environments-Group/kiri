import { type BarHingeModel, TILE_COLLIDE_SIGN } from "./model.js";
import { guideTarget } from "./fold-kinematics.js";

/**
 * Gershenfeld bar-and-hinge forces as pure CPU functions, the reference the GLSL passes copy.
 * Fold angle θ = π − γ (DETC2019-97557 Eq 5), measured with signed atan2 so it holds across ±π.
 */

interface V3 {
  x: number;
  y: number;
  z: number;
}
const get = (a: Float32Array, i: number): V3 => ({ x: a[3 * i], y: a[3 * i + 1], z: a[3 * i + 2] });
const sub = (a: V3, b: V3): V3 => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const cross = (a: V3, b: V3): V3 => ({
  x: a.y * b.z - a.z * b.y,
  y: a.z * b.x - a.x * b.z,
  z: a.x * b.y - a.y * b.x,
});
const dot = (a: V3, b: V3): number => a.x * b.x + a.y * b.y + a.z * b.z;
const len = (a: V3): number => Math.hypot(a.x, a.y, a.z);

/** Compression stiffness of free edges as a fraction of tensile, lets edges bow (Wagner) */
export const FREE_EDGE_SLACK = 0.05;

/** Seam capture distance in model units (radius 1). Grip fades linearly to zero here. */
export const SEAM_CAPTURE = 0.35;
/** Seam closure, as a fraction of lip length, before its hinge carries moment. See accumulateForces. */
export const SEAM_HINGE_CLOSE = 0.01;

/** Pass 1: unit face normals n = (b−a) × (c−a) */
export function computeFaceNormals(m: BarHingeModel): void {
  const pos = m.position;
  const normal = m.faces.normal;
  for (let f = 0; f < m.faces.count; f++) {
    const a = get(pos, m.faces.a[f]);
    const b = get(pos, m.faces.b[f]);
    const c = get(pos, m.faces.c[f]);
    const n = cross(sub(b, a), sub(c, a));
    const l = len(n) || 1;
    normal[3 * f] = n.x / l;
    normal[3 * f + 1] = n.y / l;
    normal[3 * f + 2] = n.z / l;
  }
}

const TWO_PI = 2 * Math.PI;

/** Pass 2: signed fold angle per crease, unwrapped against lastTheta (paper §2.3), updated in place */
export function computeThetas(m: BarHingeModel, lastTheta: Float32Array): void {
  const N = m.faces.normal;
  for (let i = 0; i < m.creases.count; i++) {
    const f1 = m.creases.face1[i];
    const f2 = m.creases.face2[i];
    const n1: V3 = { x: N[3 * f1], y: N[3 * f1 + 1], z: N[3 * f1 + 2] };
    const n2: V3 = { x: N[3 * f2], y: N[3 * f2 + 1], z: N[3 * f2 + 2] };
    const p3 = get(m.position, m.creases.n3[i]);
    const p4 = get(m.position, m.creases.n4[i]);
    const e = sub(p4, p3);
    const el = len(e) || 1;
    const ehat = { x: e.x / el, y: e.y / el, z: e.z / el };

    let x = dot(n1, n2);
    x = Math.max(-1, Math.min(1, x));
    const y = dot(cross(n1, ehat), n2);
    let theta = Math.atan2(y, x);

    // seam hinge: take the branch nearest its target, since unjoined lips really pass through ±π
    if ((m.creases.seamPeer3?.[i] ?? -1) >= 0) {
      const target = m.creases.targetTheta[i];
      theta += TWO_PI * Math.round((target - theta) / TWO_PI);
      lastTheta[i] = theta;
      continue;
    }

    // Unwrap relative to the last value (avoid 2π jumps as the fold passes ±π).
    let diff = theta - lastTheta[i];
    if (diff < -5.0) diff += TWO_PI;
    else if (diff > 5.0) diff -= TWO_PI;
    theta = lastTheta[i] + diff;
    lastTheta[i] = theta;
  }
}

/** Pass 3: axial, crease, face-angle and damping forces into m.force. foldPercent scales targets */
export function accumulateForces(m: BarHingeModel, lastTheta: Float32Array, foldPercent: number): void {
  const F = m.force;
  F.fill(0);
  const pos = m.position;
  const vel = m.velocity;
  const { zeta, kFace } = m.params;

  // axial and viscous damping per beam
  for (let i = 0; i < m.beams.count; i++) {
    const a = m.beams.n0[i];
    const b = m.beams.n1[i];
    let k = m.beams.k[i];
    const l0 = m.beams.rest[i];
    const pa = get(pos, a);
    const pb = get(pos, b);
    const d = sub(pb, pa);
    const l = len(d) || 1e-9;
    if (l < l0 && m.beams.free?.[i]) k *= m.params.freeEdgeSlack ?? FREE_EDGE_SLACK;
    const f = (k * (l - l0)) / l; // force magnitude / length → multiply by d
    // axial: pull both ends toward rest length
    F[3 * a] += f * d.x;
    F[3 * a + 1] += f * d.y;
    F[3 * a + 2] += f * d.z;
    F[3 * b] -= f * d.x;
    F[3 * b + 1] -= f * d.y;
    F[3 * b + 2] -= f * d.z;
    // viscous damping between neighbours: c·(v_neighbor − v), c = 2ζ√(k·m_min)
    const c = 2 * zeta * m.params.beamDampingScale * Math.sqrt(k * Math.min(m.mass[a], m.mass[b]));
    const va = get(vel, a);
    const vb = get(vel, b);
    F[3 * a] += c * (vb.x - va.x);
    F[3 * a + 1] += c * (vb.y - va.y);
    F[3 * a + 2] += c * (vb.z - va.z);
    F[3 * b] += c * (va.x - vb.x);
    F[3 * b + 1] += c * (va.y - vb.y);
    F[3 * b + 2] += c * (va.z - vb.z);
  }

  // seams: grip ramps in with foldPercent⁴ and fades out past SEAM_CAPTURE, so far pairs can't pick the branch
  const seams = m.seams;
  if (seams) {
    const fp2 = foldPercent * foldPercent;
    const kSeam = seams.k * fp2 * fp2;
    const capture = m.params.seamCapture ?? SEAM_CAPTURE;

    for (let i = 0; i < seams.count; i++) {
      const a = seams.n0[i];
      const b = seams.n1[i];
      const pa = get(pos, a);
      const pb = get(pos, b);
      const d = sub(pb, pa);
      const l = len(d) || 1e-9;
      if (l >= capture) continue;
      const grip = 1 - l / capture; // a tab grips as it comes near its slot, not from across the room
      const f = (kSeam * grip * (l - seams.rest[i])) / l;
      F[3 * a] += f * d.x;
      F[3 * a + 1] += f * d.y;
      F[3 * a + 2] += f * d.z;
      F[3 * b] -= f * d.x;
      F[3 * b + 1] -= f * d.y;
      F[3 * b + 2] -= f * d.z;
      // critical damping like a bar, so a closing seam doesn't ring
      const c = 2 * zeta * m.params.beamDampingScale * Math.sqrt(kSeam * grip * Math.min(m.mass[a], m.mass[b]));
      const va = get(vel, a);
      const vb = get(vel, b);
      F[3 * a] += c * (vb.x - va.x);
      F[3 * a + 1] += c * (vb.y - va.y);
      F[3 * a + 2] += c * (vb.z - va.z);
      F[3 * b] += c * (va.x - vb.x);
      F[3 * b + 1] += c * (va.y - vb.y);
      F[3 * b + 2] += c * (va.z - vb.z);
    }
  }

  // crease torsion springs, spread over 4 nodes
  const Nrm = m.faces.normal;
  for (let i = 0; i < m.creases.count; i++) {
    const n1i = m.creases.n1[i];
    const n2i = m.creases.n2[i];
    const n3i = m.creases.n3[i];
    const n4i = m.creases.n4[i];
    const f1 = m.creases.face1[i];
    const f2 = m.creases.face2[i];
    const normal1: V3 = { x: Nrm[3 * f1], y: Nrm[3 * f1 + 1], z: Nrm[3 * f1 + 2] };
    const normal2: V3 = { x: Nrm[3 * f2], y: Nrm[3 * f2 + 1], z: Nrm[3 * f2 + 2] };

    const p3 = get(pos, n3i);
    const p4 = get(pos, n4i);
    const e = sub(p4, p3);
    const el = len(e) || 1e-9;
    const ehat = { x: e.x / el, y: e.y / el, z: e.z / el };

    // seam hinge: face 2's couple must act on the far lip's nodes, else it leaves a net torque
    const peer3 = m.creases.seamPeer3;
    const m3i = peer3 && peer3[i] >= 0 ? peer3[i] : n3i;
    const m4i = peer3 && peer3[i] >= 0 ? m.creases.seamPeer4![i] : n4i;
    const p3b = m3i === n3i ? p3 : get(pos, m3i);
    const p4b = m4i === n4i ? p4 : get(pos, m4i);
    const eb = sub(p4b, p3b);
    const elb = len(eb) || 1e-9;
    const ehatb = { x: eb.x / elb, y: eb.y / elb, z: eb.z / elb };

    // moment arms h1,h2 = perpendicular distance from each wing vertex to its own crease line
    const p1 = get(pos, n1i);
    const p2 = get(pos, n2i);
    const r1 = sub(p1, p3);
    const proj1 = dot(r1, ehat);
    const h1 = Math.max(Math.sqrt(Math.max(0, dot(r1, r1) - proj1 * proj1)), 1e-6);
    const coef1 = proj1 / el; // fraction along crease from n3 → n4
    const r2 = sub(p2, p3b);
    const proj2 = dot(r2, ehatb);
    const h2 = Math.max(Math.sqrt(Math.max(0, dot(r2, r2) - proj2 * proj2)), 1e-6);
    const coef2 = proj2 / elb;

    const target = m.creases.targetTheta[i] * foldPercent;
    let angForce = m.creases.k[i] * (target - lastTheta[i]); // −k(θ − θ_target)

    // seam hinges act only once the lips meet, open lips leave a net torque on the model;
    // fade in cubically over the last SEAM_HINGE_CLOSE of a lip length
    if (peer3 && peer3[i] >= 0) {
      const gap = Math.max(m3i === n3i ? 0 : len(sub(p3b, p3)), m4i === n4i ? 0 : len(sub(p4b, p4)));
      const close = SEAM_HINGE_CLOSE * el;
      if (gap >= close) continue; // joint not made yet
      const grip = 1 - gap / close;
      angForce *= grip * grip * grip;
    }
    // printed mode: one-sided barrier stops tile-side folding past θ_max, fabric side folds freely
    const tmax = m.creases.thetaMax;
    if (tmax) {
      const s = TILE_COLLIDE_SIGN;
      const th = lastTheta[i];
      if (s * th > tmax[i]) angForce += (m.params.kBarrier ?? 0) * (s * tmax[i] - th);
    }

    // wing nodes
    F[3 * n1i] += (angForce / h1) * normal1.x;
    F[3 * n1i + 1] += (angForce / h1) * normal1.y;
    F[3 * n1i + 2] += (angForce / h1) * normal1.z;
    F[3 * n2i] += (angForce / h2) * normal2.x;
    F[3 * n2i + 1] += (angForce / h2) * normal2.y;
    F[3 * n2i + 2] += (angForce / h2) * normal2.z;
    // crease node reactions conserve linear momentum
    const a3_1 = (-angForce * (1 - coef1)) / h1;
    const a3_2 = (-angForce * (1 - coef2)) / h2;
    F[3 * n3i] += a3_1 * normal1.x;
    F[3 * n3i + 1] += a3_1 * normal1.y;
    F[3 * n3i + 2] += a3_1 * normal1.z;
    F[3 * m3i] += a3_2 * normal2.x;
    F[3 * m3i + 1] += a3_2 * normal2.y;
    F[3 * m3i + 2] += a3_2 * normal2.z;
    const a4_1 = (-angForce * coef1) / h1;
    const a4_2 = (-angForce * coef2) / h2;
    F[3 * n4i] += a4_1 * normal1.x;
    F[3 * n4i + 1] += a4_1 * normal1.y;
    F[3 * n4i + 2] += a4_1 * normal1.z;
    F[3 * m4i] += a4_2 * normal2.x;
    F[3 * m4i + 1] += a4_2 * normal2.y;
    F[3 * m4i + 2] += a4_2 * normal2.z;
  }

  // face interior-angle springs (paper §2.4)
  for (let f = 0; f < m.faces.count; f++) {
    const ia = m.faces.a[f];
    const ib = m.faces.b[f];
    const ic = m.faces.c[f];
    const A = get(pos, ia);
    const B = get(pos, ib);
    const C = get(pos, ic);
    const ab = sub(B, A);
    const ac = sub(C, A);
    const bc = sub(C, B);
    const lAB = len(ab) || 1e-9;
    const lAC = len(ac) || 1e-9;
    const lBC = len(bc) || 1e-9;
    const abn = { x: ab.x / lAB, y: ab.y / lAB, z: ab.z / lAB };
    const acn = { x: ac.x / lAC, y: ac.y / lAC, z: ac.z / lAC };
    const bcn = { x: bc.x / lBC, y: bc.y / lBC, z: bc.z / lBC };
    const angA = Math.acos(Math.max(-1, Math.min(1, dot(abn, acn))));
    const angB = Math.acos(Math.max(-1, Math.min(1, -dot(abn, bcn))));
    const angC = Math.acos(Math.max(-1, Math.min(1, dot(acn, bcn))));
    const d0 = kFace * (m.faces.nominalAngles[3 * f] - angA);
    const d1 = kFace * (m.faces.nominalAngles[3 * f + 1] - angB);
    const d2 = kFace * (m.faces.nominalAngles[3 * f + 2] - angC);

    const n: V3 = { x: m.faces.normal[3 * f], y: m.faces.normal[3 * f + 1], z: m.faces.normal[3 * f + 2] };
    const ncAB = scaleV(cross(n, ab), 1 / (lAB * lAB)); // cross(n,ab)/|ab|
    const ncAC = scaleV(cross(n, ac), 1 / (lAC * lAC));
    const ncBC = scaleV(cross(n, bc), 1 / (lBC * lBC));

    // node a
    addScaled(F, ia, ncAC, -(d0) + d2);
    addScaled(F, ia, ncAB, d0 - d1);
    // node b
    addScaled(F, ib, ncAB, -d0 + d1);
    addScaled(F, ib, ncBC, d1 - d2);
    // node c
    addScaled(F, ic, ncAC, d0 - d2);
    addScaled(F, ic, ncBC, -d1 + d2);
  }

  // soft goal spring toward rest→goal·foldPercent, weak vs bars so the pose stays an equilibrium;
  // guideWeight scales it, 1 while driving and 0 once released (undefined = 1)
  if (m.softDriven) {
    const kGoal = (m.params.kGoal ?? 0) * (m.guideWeight ?? 1);
    // aim at the kinematic pose where there is one, the straight chord is the fallback for loop nets
    const aim = guideTarget(m, foldPercent);
    for (let i = 0; i < m.numNodes; i++) {
      if (!m.driven[i]) continue;
      for (let d = 0; d < 3; d++) {
        const tgt = aim
          ? aim[3 * i + d]
          : m.rest[3 * i + d] + (m.goal[3 * i + d] - m.rest[3 * i + d]) * foldPercent;
        F[3 * i + d] += kGoal * (tgt - pos[3 * i + d]);
      }
    }
  }

  // zero out forces on fixed nodes so they never move
  for (let i = 0; i < m.numNodes; i++) {
    if (m.fixed[i]) {
      F[3 * i] = 0;
      F[3 * i + 1] = 0;
      F[3 * i + 2] = 0;
    }
  }
}

function scaleV(v: V3, k: number): V3 {
  return { x: v.x * k, y: v.y * k, z: v.z * k };
}
function addScaled(F: Float32Array, i: number, v: V3, k: number): void {
  F[3 * i] += v.x * k;
  F[3 * i + 1] += v.y * k;
  F[3 * i + 2] += v.z * k;
}

/** Pass 4: forward Euler, v += (F/m)·dt then p += v·dt (paper §2.5) */
export function integrate(m: BarHingeModel, dt: number): void {
  const F = m.force;
  for (let i = 0; i < m.numNodes; i++) {
    if (m.fixed[i]) continue;
    const invM = 1 / m.mass[i];
    m.velocity[3 * i] += (F[3 * i] * invM) * dt;
    m.velocity[3 * i + 1] += (F[3 * i + 1] * invM) * dt;
    m.velocity[3 * i + 2] += (F[3 * i + 2] * invM) * dt;
    m.position[3 * i] += m.velocity[3 * i] * dt;
    m.position[3 * i + 1] += m.velocity[3 * i + 1] * dt;
    m.position[3 * i + 2] += m.velocity[3 * i + 2] * dt;
  }
}

/** Stable dt < 1/(2π·ω_max), paper Eqs 7–8, 0.9 margin, capped by dampedStep. Collision counts too. */
export function computeDt(m: BarHingeModel): number {
  let maxFreq = 0;
  for (let i = 0; i < m.beams.count; i++) {
    const mMin = Math.min(m.mass[m.beams.n0[i]], m.mass[m.beams.n1[i]]);
    const w = Math.sqrt(m.beams.k[i] / mMin);
    if (w > maxFreq) maxFreq = w;
  }
  if (m.collide) {
    let mMin = Infinity;
    for (let i = 0; i < m.numNodes; i++) if (m.mass[i] < mMin) mMin = m.mass[i];
    const w = Math.sqrt(m.collide.params.k / (mMin || 1));
    if (w > maxFreq) maxFreq = w;
  }
  // Seam springs are another spring on their two nodes, at full strength once foldPercent = 1.
  if (m.seams) {
    for (let i = 0; i < m.seams.count; i++) {
      const mMin = Math.min(m.mass[m.seams.n0[i]], m.mass[m.seams.n1[i]]);
      const w = Math.sqrt(m.seams.k / mMin);
      if (w > maxFreq) maxFreq = w;
    }
  }
  if (maxFreq <= 0) return 1e-3;
  return Math.min((1 / (2 * Math.PI * maxFreq)) * 0.9, dampedStep(m) * DAMPED_STEP_MARGIN);
}

/** Fraction of the damped stability limit `dampedStep` that `computeDt` will step at. */
const DAMPED_STEP_MARGIN = 0.8;

/**
 * Max step with bar damping: symplectic Euler is stable while Ω²h² + 2Γh < 4.
 * Ω² and Γ are the top eigenvalues of the mass-weighted bar Laplacians, since damping sums at a node.
 */
function dampedStep(m: BarHingeModel): number {
  const { zeta, beamDampingScale } = m.params;
  const n0: number[] = [];
  const n1: number[] = [];
  const k: number[] = [];
  const c: number[] = [];
  const add = (a: number, b: number, ki: number) => {
    n0.push(a);
    n1.push(b);
    k.push(ki);
    c.push(2 * zeta * beamDampingScale * Math.sqrt(ki * Math.min(m.mass[a], m.mass[b])));
  };
  for (let i = 0; i < m.beams.count; i++) add(m.beams.n0[i], m.beams.n1[i], m.beams.k[i]);
  if (m.seams) for (let i = 0; i < m.seams.count; i++) add(m.seams.n0[i], m.seams.n1[i], m.seams.k);
  const omega2 = maxLaplacianEigen(m.mass, n0, n1, k);
  const gamma = maxLaplacianEigen(m.mass, n0, n1, c);
  if (omega2 <= 0 && gamma <= 0) return Infinity;
  return 4 / (gamma + Math.sqrt(gamma * gamma + 4 * omega2));
}

/** Largest eigenvalue of M⁻¹L by power iteration on M^(−½)·L·M^(−½), fixed start for determinism. */
function maxLaplacianEigen(mass: Float32Array, n0: number[], n1: number[], w: number[]): number {
  const n = mass.length;
  const s = new Float64Array(n);
  for (let i = 0; i < n; i++) s[i] = 1 / Math.sqrt(mass[i]);
  let x = new Float64Array(n);
  for (let i = 0; i < n; i++) x[i] = Math.sin(1 + 1.7 * i);
  let lambda = 0;
  for (let it = 0; it < 100; it++) {
    const y = new Float64Array(n);
    for (let e = 0; e < n0.length; e++) {
      const a = n0[e];
      const b = n1[e];
      const d = w[e] * (x[a] * s[a] - x[b] * s[b]);
      y[a] += d * s[a];
      y[b] -= d * s[b];
    }
    let xy = 0;
    let xx = 0;
    let yy = 0;
    for (let i = 0; i < n; i++) {
      xy += x[i] * y[i];
      xx += x[i] * x[i];
      yy += y[i] * y[i];
    }
    if (yy === 0) return 0;
    lambda = Math.max(lambda, xy / xx);
    const l = Math.sqrt(yy);
    for (let i = 0; i < n; i++) y[i] /= l;
    x = y;
  }
  return lambda;
}
