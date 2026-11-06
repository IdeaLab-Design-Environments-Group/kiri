import type { KirigamiState } from "@kirigami/model/types.js";
import { buildFoldNet, foldNetFromMesh, type FoldNet } from "./foldnet.js";
import { buildModel, DEFAULT_PARAMS, type BarHingeModel, type SolverParams } from "./model.js";
import { FoldSolver } from "./solver.js";
import { add, cross, distance, dot, length, normalize, scale, sub, vec3, type Vec3 } from "./vec3.js";

/** Sim material: vinyl is a flexible sheet, printed is rigid tiles on fabric hinges with thickness. */
export type SimMaterial = "vinyl" | "printed";

/** A ready-to-run folding simulation: topology + bar-and-hinge model + solver. */
export interface FoldScene {
  net: FoldNet;
  model: BarHingeModel;
  solver: FoldSolver;
  /** Material the scene was built for, picks the thick-tile renderer. Default "vinyl". */
  material?: SimMaterial;
}

/** Forward-fold sim from a kirigami state, nodes driven to the goal mesh M0 as foldPercent goes 0 to 1. */
export function buildFoldScene(state: KirigamiState, params: SolverParams = DEFAULT_PARAMS): FoldScene {
  const net = buildFoldNet(state);
  const model = buildModel(net, params);
  setupGuidedFold(model, net);
  const solver = new FoldSolver(model);
  return { net, model, solver };
}

/**
 * Drive every node to an isometric goal pose built from the pyramid geometry (#14), in net units.
 * Rim corners swing inward by a shared φ so molecule valleys fold to VALLEY_FOLD, short of π.
 */
export function setupGuidedFold(model: BarHingeModel, net: FoldNet): void {
  const goal = pyramidGoal(net);
  for (let i = 0; i < net.vertices.length; i++) {
    model.driven[i] = 1;
    model.fixed[i] = 1; // forces never move a driven node; its position is set kinematically
    model.goal[3 * i] = goal[i].x;
    model.goal[3 * i + 1] = goal[i].y;
    model.goal[3 * i + 2] = goal[i].z;
  }
}

/** Goal valley fold per molecule (rad), under the sim's MAX_FOLD of 2.7 with margin. */
export const VALLEY_FOLD = 2;

/** Isometric folded position of every FoldNet node with each valley folded to valleyFold rad. */
export function pyramidGoal(net: FoldNet, valleyFold = VALLEY_FOLD): Vec3[] {
  // valley fold drops from π as φ grows, scan for the first φ reaching valleyFold, then bisect
  const STEP = 0.01;
  let lo = -1;
  let hi = -1;
  for (let phi = STEP; phi < Math.PI / 2; phi += STEP) {
    const placed = placePyramid(net, phi);
    if (!placed) continue;
    if (placed.valleyFold > valleyFold) lo = phi;
    else if (lo >= 0) {
      hi = phi;
      break;
    }
  }
  if (hi < 0) throw new Error(`pyramidGoal: no rim swing folds the valleys to ${valleyFold}`);
  for (let i = 0; i < 50; i++) {
    const mid = 0.5 * (lo + hi);
    const placed = placePyramid(net, mid);
    if (placed && placed.valleyFold > valleyFold) lo = mid;
    else hi = mid;
  }
  return placePyramid(net, hi)!.goal;
}

/** Place all nodes with rim corners swung out by phi. Null when no isometric fin exists at that angle. */
function placePyramid(net: FoldNet, phi: number): { goal: Vec3[]; valleyFold: number } | null {
  const { N, R, H } = net.meta;
  const flat = net.vertices;
  const goal: (Vec3 | undefined)[] = new Array(flat.length);
  const nbrs: Set<number>[] = flat.map(() => new Set<number>());
  for (const e of net.edges) {
    nbrs[e.a].add(e.b);
    nbrs[e.b].add(e.a);
  }
  const flatDist = (i: number, j: number): number => distance(flat[i], flat[j]);
  const other = (i: number, j: number, not: number): number => {
    for (const n of nbrs[i]) if (n !== not && nbrs[j].has(n)) return n;
    throw new Error(`pyramidGoal: no common neighbour of ${i} and ${j}`);
  };

  // base corner: pair merges at the mid angle of its flat corners, radius R, z = 0
  const baseAngle = net.basePairs.map(([a, b]) => {
    const angA = Math.atan2(flat[a].y, flat[a].x);
    const angB = Math.atan2(flat[b].y, flat[b].x);
    return angA + 0.5 * ((angB - angA + 2 * Math.PI) % (2 * Math.PI));
  });
  const corner = baseAngle.map((ang) => vec3(R * Math.cos(ang), R * Math.sin(ang), 0));
  net.basePairs.forEach(([a, b], k) => {
    goal[a] = corner[k];
    goal[b] = corner[k];
  });

  // lateral faces: rigid map (O, outerL, outerR) to (apex, B_{k−1}, B_k) via the base-edge midpoint frame
  const apex = vec3(0, 0, H);
  const origin = vec3(0, 0, 0);
  for (let k = 0; k < N; k++) {
    const kPrev = (k - 1 + N) % N;
    const oL = net.basePairs[kPrev][1];
    const oR = net.basePairs[k][0];
    const fMid = scale(add(flat[oL], flat[oR]), 0.5);
    const fAlong = normalize(sub(flat[oR], flat[oL]));
    const fUp = normalize(sub(origin, fMid));
    const gMid = scale(add(corner[kPrev], corner[k]), 0.5);
    const gAlong = normalize(sub(corner[k], corner[kPrev]));
    const gUp = normalize(sub(apex, gMid));
    const t = net.tips[k];
    const d = sub(flat[t], fMid);
    goal[t] = add(gMid, add(scale(gAlong, dot(d, fAlong)), scale(gUp, dot(d, fUp))));
  }

  // swing w about edge p→q shared with (third, p, q); 0 keeps them coplanar, positive turns toward inward
  const swing = (w: number, p: number, q: number, third: number, angle: number, inward: Vec3): Vec3 => {
    const fe = normalize(sub(flat[q], flat[p]));
    const fr = sub(flat[w], flat[p]);
    const along = dot(fr, fe);
    const across = length(sub(fr, scale(fe, along)));
    const ge = normalize(sub(goal[q]!, goal[p]!));
    const gt = sub(goal[third]!, goal[p]!);
    const away = normalize(scale(sub(gt, scale(ge, dot(gt, ge))), -1));
    let n = normalize(cross(ge, away));
    if (dot(n, inward) < 0) n = scale(n, -1);
    return add(goal[p]!, add(scale(ge, along), scale(add(scale(away, Math.cos(angle)), scale(n, Math.sin(angle))), across)));
  };

  let valleyFold = 0;
  for (let k = 0; k < N; k++) {
    const kp = (k + 1) % N;
    const [oR, oL2] = net.basePairs[k];
    const f = net.valleyOuter[k];
    const v = net.edges.find((e) => e.assignment === "V" && (e.a === f || e.b === f));
    if (!v) throw new Error(`pyramidGoal: molecule ${k} has no valley`);
    const mid = v.a === f ? v.b : v.a;

    // Σ_k coords: ρ along the corner direction, z up, off = distance out of plane
    const u = vec3(Math.cos(baseAngle[k]), Math.sin(baseAngle[k]), 0);
    const n = vec3(-u.y, u.x, 0);
    const inPlane = ([rho, z]: [number, number]): Vec3 => vec3(rho * u.x, rho * u.y, z);
    const project = (p: Vec3) => ({ rho: dot(p, u), z: p.z, off: dot(p, n) });
    const reach = (len: number, off: number): number => Math.sqrt(len * len - off * off);

    // each half's rim corner, swung inward toward Σ_k
    const rims: number[] = [];
    for (const [t, outer, faceOuter] of [
      [net.tips[k], oR, net.basePairs[(k - 1 + N) % N][1]],
      [net.tips[kp], oL2, net.basePairs[kp][0]],
    ]) {
      const rim = other(t, outer, faceOuter);
      const side = Math.sign(dot(goal[t]!, n));
      goal[rim] = swing(rim, t, outer, faceOuter, phi, scale(n, -side));
      if (Math.sign(dot(goal[rim]!, n)) !== side) return null; // past Σ_k: the halves would cross
      rims.push(rim);
    }

    const rp = project(goal[rims[0]]!);
    const fp = tuckedIntersection(rp, reach(flatDist(f, rims[0]), rp.off), { rho: R, z: 0 }, flatDist(f, oR), R, H);
    if (!fp) return null;
    goal[f] = inPlane(fp);
    const mp = tuckedIntersection(rp, reach(flatDist(mid, rims[0]), rp.off), project(goal[f]!), flatDist(mid, f), R, H);
    if (!mp) return null;
    goal[mid] = inPlane(mp);

    // valley fold = π minus the opening between the rim corners along the valley
    const axis = normalize(sub(goal[f]!, goal[mid]!));
    const [pa, pb] = rims.map((r) => {
      const d = sub(goal[r]!, goal[mid]!);
      return normalize(sub(d, scale(axis, dot(d, axis))));
    });
    valleyFold = Math.max(valleyFold, Math.PI - Math.acos(Math.max(-1, Math.min(1, dot(pa, pb)))));
  }

  return {
    goal: goal.map((g, i) => {
      if (!g) throw new Error(`pyramidGoal: node ${i} has no goal`);
      return g;
    }),
    valleyFold,
  };
}

/** Point in plane Σ (ρ, z) at r1 from c1 and r2 from c2, deeper inside the pyramid. Null if none. */
function tuckedIntersection(
  c1: { rho: number; z: number },
  r1: number,
  c2: { rho: number; z: number },
  r2: number,
  R: number,
  H: number,
): [number, number] | null {
  const dx = c2.rho - c1.rho;
  const dz = c2.z - c1.z;
  const d = Math.hypot(dx, dz);
  const a = (r1 * r1 - r2 * r2 + d * d) / (2 * d);
  const h2 = r1 * r1 - a * a;
  if (!(h2 >= 0)) return null;
  const h = Math.sqrt(h2);
  const px = c1.rho + (a * dx) / d;
  const pz = c1.z + (a * dz) / d;
  const cands: [number, number][] = [
    [px - (h * dz) / d, pz + (h * dx) / d],
    [px + (h * dz) / d, pz - (h * dx) / d],
  ];
  const depth = ([rho, z]: [number, number]): number => H * (1 - rho / R) - z;
  return depth(cands[0]) >= depth(cands[1]) ? cands[0] : cands[1];
}

/** Two triangles sharing edge (0,1) with the crease driven to target, for testing crease forces */
export function singleHingeModel(target: number, kFold = 0.7): BarHingeModel {
  const vertices = [
    vec3(0, 0, 0), // 0: crease node
    vec3(1, 0, 0), // 1: crease node
    vec3(0.5, 1, 0), // 2: wing of face 0
    vec3(0.5, -1, 0), // 3: wing of face 1
  ];
  const faces: [number, number, number][] = [
    [0, 1, 2],
    [1, 0, 3],
  ];
  const net = foldNetFromMesh(vertices, faces, () => "V");
  const model = buildModel(net, { ...DEFAULT_PARAMS, kFold, kFace: 0 });
  // override the design target with the test's requested angle
  for (let i = 0; i < model.creases.count; i++) model.creases.targetTheta[i] = target;
  return model;
}
