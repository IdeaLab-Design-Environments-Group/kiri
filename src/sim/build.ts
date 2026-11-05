import type { KirigamiState } from "@kirigami/model/types.js";
import { buildFoldNet, foldNetFromMesh, type FoldNet } from "./foldnet.js";
import { buildModel, DEFAULT_PARAMS, type BarHingeModel, type SolverParams } from "./model.js";
import { FoldSolver } from "./solver.js";
import { add, distance, dot, normalize, scale, sub, vec3, type Vec3 } from "./vec3.js";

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
 * Lateral faces map rigidly onto pyramid faces, molecules fold flat into fins inside.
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

/** Isometric folded position of every FoldNet node, see setupGuidedFold. */
export function pyramidGoal(net: FoldNet): Vec3[] {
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

  // Molecules: a flat-folded fin in Σ_k, tucked inside.
  for (let k = 0; k < N; k++) {
    const [oR, oL2] = net.basePairs[k];
    const f = net.valleyOuter[k];
    const t = net.tips[k];
    const t2 = net.tips[(k + 1) % N];
    const m = net.edges.find((e) => e.assignment === "V" && (e.a === f || e.b === f));
    if (!m) throw new Error(`pyramidGoal: molecule ${k} has no valley`);
    const mid = m.a === f ? m.b : m.a;

    const u = vec3(Math.cos(baseAngle[k]), Math.sin(baseAngle[k]), 0);
    const n = vec3(-u.y, u.x, 0);
    const inPlane = (rho: number, z: number): Vec3 => vec3(rho * u.x, rho * u.y, z);
    const B = { rho: R, z: 0 };
    const tg = goal[t]!;
    const tOff = dot(tg, n);
    const tIn = { rho: dot(tg, u), z: tg.z };
    const midToTip = Math.sqrt(Math.max(0, flatDist(mid, t) ** 2 - tOff * tOff)); // in-plane reach to the tip
    goal[mid] = inPlane(...tuckedIntersection(tIn, midToTip, B, flatDist(mid, oR), R, H));
    const mg = goal[mid]!;
    goal[f] = inPlane(...tuckedIntersection({ rho: dot(mg, u), z: mg.z }, flatDist(f, mid), B, flatDist(f, oR), R, H));

    // inner-rim corners keep their flat place in the (mid, outer, tip) plane, overlapping as in the flat net
    for (const [tip, outer] of [
      [t, oR],
      [t2, oL2],
    ]) {
      const rim = other(mid, tip, outer);
      const fe = normalize(sub(flat[tip], flat[mid]));
      const fo = sub(flat[outer], flat[mid]);
      const fw = normalize(sub(fo, scale(fe, dot(fo, fe))));
      const fr = sub(flat[rim], flat[mid]);
      const ge = normalize(sub(goal[tip]!, mg));
      const go = sub(goal[outer]!, mg);
      const gw = normalize(sub(go, scale(ge, dot(go, ge))));
      goal[rim] = add(mg, add(scale(ge, dot(fr, fe)), scale(gw, dot(fr, fw))));
    }
  }

  return goal.map((g, i) => {
    if (!g) throw new Error(`pyramidGoal: node ${i} has no goal`);
    return g;
  });
}

/** Point in plane Σ (ρ, z) at r1 from c1 and r2 from c2, picking the one deeper inside the pyramid. */
function tuckedIntersection(
  c1: { rho: number; z: number },
  r1: number,
  c2: { rho: number; z: number },
  r2: number,
  R: number,
  H: number,
): [number, number] {
  const dx = c2.rho - c1.rho;
  const dz = c2.z - c1.z;
  const d = Math.hypot(dx, dz);
  const a = (r1 * r1 - r2 * r2 + d * d) / (2 * d);
  const h2 = r1 * r1 - a * a;
  // no intersection means no isometric fold, so throw
  if (!(h2 > -1e-12 * r1 * r1)) throw new Error("pyramidGoal: molecule cannot fold flat isometrically");
  const h = Math.sqrt(Math.max(0, h2));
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
