/** Pure stabilization passes shared by solver and canvas: quench, damp, rigid-body removal, NaN guard */
import type { BarHingeModel } from "./model.js";

/** Total unit-mass kinetic energy Σ|v|² */
export function totalKineticEnergy(m: Pick<BarHingeModel, "velocity">): number {
  const v = m.velocity;
  let ke = 0;
  for (let i = 0; i < v.length; i++) ke += v[i] * v[i];
  return ke;
}

/** Otter quench: zero all velocities when KE stops rising. Returns KE for the next call */
export function kineticDamp(m: Pick<BarHingeModel, "velocity">, prevKE: number): number {
  const v = m.velocity;
  let ke = 0;
  for (let i = 0; i < v.length; i++) ke += v[i] * v[i];
  if (ke < prevKE) {
    v.fill(0);
    return 0;
  }
  return ke;
}

/** Scale every velocity by factor (0 < factor < 1) */
export function dampVelocity(m: Pick<BarHingeModel, "velocity">, factor: number): void {
  const v = m.velocity;
  for (let i = 0; i < v.length; i++) v[i] *= factor;
}

/** Remove mean linear velocity and rigid rotation about the centroid so a free mesh stays put */
export function removeRigidBodyMotion(
  m: Pick<BarHingeModel, "velocity" | "position" | "numNodes" | "fixed">,
): void {
  const v = m.velocity;
  const p = m.position;
  const n = m.numNodes;
  if (n === 0) return;

  let cx = 0, cy = 0, cz = 0;
  for (let i = 0; i < n; i++) { cx += p[3 * i]; cy += p[3 * i + 1]; cz += p[3 * i + 2]; }
  cx /= n; cy /= n; cz /= n;

  let mx = 0, my = 0, mz = 0, lx = 0, ly = 0, lz = 0, inertia = 0;
  for (let i = 0; i < n; i++) {
    const vx = v[3 * i], vy = v[3 * i + 1], vz = v[3 * i + 2];
    mx += vx; my += vy; mz += vz;
    const rx = p[3 * i] - cx, ry = p[3 * i + 1] - cy, rz = p[3 * i + 2] - cz;
    lx += ry * vz - rz * vy; ly += rz * vx - rx * vz; lz += rx * vy - ry * vx;
    inertia += rx * rx + ry * ry + rz * rz;
  }
  mx /= n; my /= n; mz /= n;
  const inv = inertia > 1e-9 ? 1 / inertia : 0;
  const wx = lx * inv, wy = ly * inv, wz = lz * inv;
  for (let i = 0; i < n; i++) {
    if (m.fixed[i]) { v[3 * i] = v[3 * i + 1] = v[3 * i + 2] = 0; continue; }
    const rx = p[3 * i] - cx, ry = p[3 * i + 1] - cy, rz = p[3 * i + 2] - cz;
    v[3 * i] -= mx + (wy * rz - wz * ry);
    v[3 * i + 1] -= my + (wz * rx - wx * rz);
    v[3 * i + 2] -= mz + (wx * ry - wy * rx);
  }
}

/** Zero velocity of non-finite or too-fast nodes. False when a blow-up was caught */
export function guardFinite(
  m: Pick<BarHingeModel, "velocity" | "position" | "numNodes">,
  maxSpeed = Infinity,
): boolean {
  const v = m.velocity;
  const p = m.position;
  const maxSq = maxSpeed === Infinity ? Infinity : maxSpeed * maxSpeed;
  let clean = true;
  for (let i = 0; i < m.numNodes; i++) {
    const vx = v[3 * i], vy = v[3 * i + 1], vz = v[3 * i + 2];
    const px = p[3 * i], py = p[3 * i + 1], pz = p[3 * i + 2];
    const badV = !Number.isFinite(vx) || !Number.isFinite(vy) || !Number.isFinite(vz);
    const badP = !Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz);
    const fast = maxSq !== Infinity && vx * vx + vy * vy + vz * vz > maxSq;
    if (badV || badP || fast) {
      v[3 * i] = 0; v[3 * i + 1] = 0; v[3 * i + 2] = 0;
      clean = false;
    }
  }
  return clean;
}
