/**
 * Port of Origami Simulator model build (MIT): FOLD/FKLD to bar-and-hinge scene, scaled to radius 1.
 * Forward fold scales every crease target by foldPercent, cuts open via splitCuts.
 */
import type { FoldFile } from "../model/fold-file.js";
import { TILE_INSET_FRAC, TILE_THICK_FRAC } from "../model/tile-subdiv.js";
import { type CreaseParams, processFold, type WorkFold } from "./fold-ops.js";
import { type BarHingeModel, DEFAULT_PARAMS, type SolverParams, TILE_COLLIDE_SIGN } from "./model.js";
import type { EdgeAssignment, FoldNet, FoldNetEdge } from "./foldnet.js";
import { FoldSolver, measureTheta } from "./solver.js";
import { buildCreaseTree, kinematicPose, spreadAnchors, type CreaseTree } from "./fold-kinematics.js";
import { type Vec3, vec3 } from "./vec3.js";
import type { FoldScene, SimMaterial } from "./build.js";

export type { FoldScene, SimMaterial };

/** Origami Simulator constants from js/globals.js, used for every fold (origami and kirigami) */
export const ORIGAMI_PARAMS: SolverParams = {
  ...DEFAULT_PARAMS,
  EA: 20,
  kFold: 0.7,
  kFacet: 0.7,
  kFace: 0.2,
  zeta: 0.85,
  beamDampingScale: 0.5,
  // Soft guide toward the declared form. Below the axial bars (≈40–100) so bars and creases
  // decide the shape, but enough to pick the right fold branch. Released once the fold lands.
  kGoal: 4,
  // seam springs (glued tab, taped edge), same order as the axial bars
  kSeam: 20,
};

/**
 * 3D-printed material: rigid tiles on soft fabric hinges. kFacet/kFace ≫ kFold keeps faces flat,
 * kBarrier ≫ kGoal so contact wins. Printed path only, vinyl uses ORIGAMI_PARAMS.
 */
export const PRINTED_PARAMS: SolverParams = {
  ...ORIGAMI_PARAMS,
  EA: 40, // stiffer panels, kept modest so the explicit integrator stays stable
  // Facet diagonals must stay flat so polygons fold only at M/V hinges. kFacet 8 keeps facet
  // buckling under 10°, and being torsional it does not shrink computeDt.
  kFold: 0.12,
  kFacet: 8.0,
  kFace: 0.5,
  zeta: 1.0,
  beamDampingScale: 0.8,
  kGoal: 0.6,
  kBarrier: 1.5,
  // brace facet diagonals so each polygon folds as one rigid tile
  rigidFacets: true,
};

/** Printed tile geometry as fractions of the flat pattern, matching the render and STL export */
export interface PrintedTiles {
  /** Tile shrink toward its centroid: the Gap slider, `TILE_INSET_FRAC` by default. */
  gapFrac: number;
  /** Tile height as a fraction of the flat pattern's bounding-box diagonal. */
  thickFrac: number;
  /** Per-face Detail split depth, a tile split d times opens 1/2^d of the gap. Default one tile */
  subdivDepths?: number[];
}
export const DEFAULT_PRINTED_TILES: PrintedTiles = { gapFrac: TILE_INSET_FRAC, thickFrac: TILE_THICK_FRAC };

/** Tile-side fold limit θ_max = 2·atan(g/t), any units as long as g and t agree */
export function printedThetaMax(gap: number, thickness: number): number {
  return 2 * Math.atan(Math.max(gap, 0) / Math.max(thickness, 1e-9));
}

/** True when a fold file has the vertices/faces/edges needed to simulate. */
export function isFoldable(fold: FoldFile): boolean {
  return (
    Array.isArray(fold.vertices_coords) &&
    fold.vertices_coords.length >= 3 &&
    Array.isArray(fold.faces_vertices) &&
    fold.faces_vertices.length >= 1 &&
    Array.isArray(fold.edges_vertices) &&
    fold.edges_vertices.length >= 1
  );
}

const mapAssignment = (a: string | undefined): EdgeAssignment => {
  switch (a) {
    case "M":
    case "V":
    case "F":
    case "B":
    case "C":
      return a;
    default:
      return "B"; // "U"/unassigned/border → free boundary beam
  }
};

/**
 * Per-edge target dihedral (rad), parallel to the original edges_vertices. Priority:
 * edges_foldAngles, then edges_foldAngle (deg), then M −π / V +π / F 0. Same as OS importer.js.
 */
function targetFoldAngles(fold: FoldFile): (number | null)[] {
  const ea = (fold.edges_assignment as string[] | undefined) ?? [];
  const faRad = fold.edges_foldAngles as (number | null)[] | undefined;
  const faDeg = fold.edges_foldAngle as (number | null)[] | undefined;
  return (fold.edges_vertices as number[][]).map((_e, i) => {
    const rad = faRad?.[i];
    if (typeof rad === "number" && Number.isFinite(rad)) return rad;
    const deg = faDeg?.[i];
    if (typeof deg === "number" && Number.isFinite(deg)) return (deg * Math.PI) / 180;
    switch (ea[i]) {
      case "M":
        return -Math.PI;
      case "V":
        return Math.PI;
      case "F":
        return 0;
      default:
        return null;
    }
  });
}

interface V3 {
  x: number;
  y: number;
  z: number;
}
const angleBetween = (u: V3, v: V3): number => {
  const lu = Math.hypot(u.x, u.y, u.z);
  const lv = Math.hypot(v.x, v.y, v.z);
  if (lu < 1e-12 || lv < 1e-12) return 0;
  const c = (u.x * v.x + u.y * v.y + u.z * v.z) / (lu * lv);
  return Math.acos(Math.max(-1, Math.min(1, c)));
};

/** Build the bar-and-hinge model from a processed (cut-split, triangulated) fold + crease params. */
function assembleModel(work: WorkFold, creaseParams: CreaseParams[], params: SolverParams): BarHingeModel {
  const coords = work.vertices_coords;
  const numNodes = coords.length;

  // centre on the bbox centre, scale to bounding-sphere radius 1 (matches OS)
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (const c of coords) {
    for (let d = 0; d < 3; d++) {
      const x = c[d] ?? 0;
      lo[d] = Math.min(lo[d], x);
      hi[d] = Math.max(hi[d], x);
    }
  }
  const ctr = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2];
  let radius = 1e-9;
  for (const c of coords) {
    const dx = (c[0] ?? 0) - ctr[0];
    const dy = (c[1] ?? 0) - ctr[1];
    const dz = (c[2] ?? 0) - ctr[2];
    radius = Math.max(radius, Math.hypot(dx, dy, dz));
  }
  const scale = 1 / radius;

  const position = new Float32Array(3 * numNodes);
  const rest = new Float32Array(3 * numNodes);
  const vertices: Vec3[] = [];
  for (let i = 0; i < numNodes; i++) {
    const x = ((coords[i][0] ?? 0) - ctr[0]) * scale;
    const y = ((coords[i][1] ?? 0) - ctr[1]) * scale;
    const z = ((coords[i][2] ?? 0) - ctr[2]) * scale;
    position[3 * i] = rest[3 * i] = x;
    position[3 * i + 1] = rest[3 * i + 1] = y;
    position[3 * i + 2] = rest[3 * i + 2] = z;
    vertices.push(vec3(x, y, z));
  }
  const p = (i: number): V3 => ({ x: rest[3 * i], y: rest[3 * i + 1], z: rest[3 * i + 2] });
  const dist = (a: number, b: number): number =>
    Math.hypot(rest[3 * a] - rest[3 * b], rest[3 * a + 1] - rest[3 * b + 1], rest[3 * a + 2] - rest[3 * b + 2]);

  // beams: one axial spring per edge, k = EA / l₀
  // Printed mode also braces each facet diagonal so coplanar triangles act as one rigid panel.
  const ev = work.edges_vertices;
  const braces: Array<[number, number]> = [];
  if (params.rigidFacets) {
    for (const [, wing1, , wing2, edgeIndex, angle] of creaseParams) {
      if (angle === 0) braces.push([wing1, wing2]); // angle 0 ⇔ facet "F" crease
    }
  }
  const nBeams = ev.length + braces.length;
  const beams = {
    count: nBeams,
    n0: new Int32Array(nBeams),
    n1: new Int32Array(nBeams),
    rest: new Float32Array(nBeams),
    k: new Float32Array(nBeams),
    // 1 = bar on a free edge (boundary or cut lip), carries no compression (see forces.ts)
    free: new Uint8Array(nBeams),
  };
  for (let i = 0; i < ev.length; i++) {
    const a = work.edges_assignment[i];
    beams.free[i] = a === "B" || a === "C" || a === undefined ? 1 : 0;
  }
  for (let i = 0; i < ev.length; i++) {
    beams.n0[i] = ev[i][0];
    beams.n1[i] = ev[i][1];
    const l0 = Math.max(dist(ev[i][0], ev[i][1]), 1e-9);
    beams.rest[i] = l0;
    beams.k[i] = params.EA / l0;
  }
  for (let b = 0; b < braces.length; b++) {
    const i = ev.length + b;
    beams.n0[i] = braces[b][0];
    beams.n1[i] = braces[b][1];
    const l0 = Math.max(dist(braces[b][0], braces[b][1]), 1e-9);
    beams.rest[i] = l0;
    beams.k[i] = params.EA / l0;
  }

  // creases: one torsional spring per M/V/F edge
  const creases = {
    count: creaseParams.length,
    n1: new Int32Array(creaseParams.length),
    n2: new Int32Array(creaseParams.length),
    n3: new Int32Array(creaseParams.length),
    n4: new Int32Array(creaseParams.length),
    face1: new Int32Array(creaseParams.length),
    face2: new Int32Array(creaseParams.length),
    k: new Float32Array(creaseParams.length),
    targetTheta: new Float32Array(creaseParams.length),
    assignment: new Array<EdgeAssignment>(creaseParams.length),
  };
  for (let i = 0; i < creaseParams.length; i++) {
    const [face1, wing1, face2, wing2, edgeIndex, angle] = creaseParams[i];
    creases.face1[i] = face1;
    creases.face2[i] = face2;
    creases.n1[i] = wing1;
    creases.n2[i] = wing2;
    creases.n3[i] = ev[edgeIndex][0];
    creases.n4[i] = ev[edgeIndex][1];
    const l0 = Math.max(dist(creases.n3[i], creases.n4[i]), 1e-9);
    const type1 = angle !== 0; // type 1 = mountain/valley crease; type 0 = facet driven flat
    creases.k[i] = (type1 ? params.kFold : params.kFacet) * l0;
    creases.targetTheta[i] = angle;
    creases.assignment[i] = mapAssignment(work.edges_assignment[edgeIndex]);
  }

  // --- faces: nominal interior angles in the flat (rest) state ---
  const fv = work.faces_vertices;
  const faces = {
    count: fv.length,
    a: new Int32Array(fv.length),
    b: new Int32Array(fv.length),
    c: new Int32Array(fv.length),
    nominalAngles: new Float32Array(3 * fv.length),
    normal: new Float32Array(3 * fv.length),
  };
  for (let f = 0; f < fv.length; f++) {
    const [ia, ib, ic] = fv[f];
    faces.a[f] = ia;
    faces.b[f] = ib;
    faces.c[f] = ic;
    const A = p(ia);
    const B = p(ib);
    const C = p(ic);
    faces.nominalAngles[3 * f] = angleBetween(sub(B, A), sub(C, A));
    faces.nominalAngles[3 * f + 1] = angleBetween(sub(A, B), sub(C, B));
    faces.nominalAngles[3 * f + 2] = angleBetween(sub(A, C), sub(B, C));
  }

  const meta: FoldNet["meta"] = {
    N: 0,
    scale,
    R: 0,
    s: 1,
    H: 1,
    gamma: Math.PI,
    theta: 0,
    rApex: 0,
  };

  return {
    numNodes,
    position,
    rest,
    velocity: new Float32Array(3 * numNodes),
    force: new Float32Array(3 * numNodes),
    mass: new Float32Array(numNodes).fill(1),
    fixed: new Uint8Array(numNodes),
    goal: rest.slice(),
    driven: new Uint8Array(numNodes),
    beams,
    creases,
    faces,
    params,
    meta,
  };
}

const sub = (a: V3, b: V3): V3 => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });

/** Clamp a measured design target just short of the ±π flat-fold singularity. */
const MAX_FOLD = 2.7;
const clampFold = (t: number): number => Math.max(-MAX_FOLD, Math.min(MAX_FOLD, t));

/** Mean |l/l₀ − 1| over beams at the model's current positions (goal-frame isometry check). */
function beamStrainAt(model: BarHingeModel): number {
  const p = model.position;
  let sum = 0;
  for (let i = 0; i < model.beams.count; i++) {
    const a = model.beams.n0[i];
    const b = model.beams.n1[i];
    const l = Math.hypot(p[3 * a] - p[3 * b], p[3 * a + 1] - p[3 * b + 1], p[3 * a + 2] - p[3 * b + 2]);
    sum += Math.abs(l / model.beams.rest[i] - 1);
  }
  return sum / Math.max(1, model.beams.count);
}

/** A declared folded form sets crease targets and a fading guide spring, printed mode too */
function applyDeclaredGoal(
  fold: FoldFile,
  work: WorkFold,
  model: BarHingeModel,
  softGuide: boolean,
): boolean {
  const f = fold as {
    file_frames?: Array<{ frame_classes?: string[]; vertices_coords?: number[][] }>;
    "fkld:vertices_driven"?: number[];
  };
  const drivenDecl = f["fkld:vertices_driven"];
  const nOrig = (fold.vertices_coords as number[][]).length;
  const folded = f.file_frames?.find(
    (fr) =>
      Array.isArray(fr.vertices_coords) &&
      fr.vertices_coords.length === nOrig &&
      (fr.frame_classes ?? []).includes("foldedForm"),
  );
  if (!folded?.vertices_coords || !Array.isArray(drivenDecl) || !drivenDecl.some((d) => d)) return false;

  const origin = work.originOf ?? Array.from({ length: model.numNodes }, (_v, i) => i);
  const scale = model.meta.scale;
  const g = folded.vertices_coords;
  const goalScaled = (n: number): [number, number, number] => {
    const gv = g[origin[n]] ?? [0, 0, 0];
    return [(gv[0] ?? 0) * scale, (gv[1] ?? 0) * scale, (gv[2] ?? 0) * scale];
  };

  // Align goal to rest by matching the driven nodes' centroids (translation only).
  let rx = 0, ry = 0, rz = 0, gx = 0, gy = 0, gz = 0, cnt = 0;
  for (let n = 0; n < model.numNodes; n++) {
    if (!drivenDecl[origin[n]]) continue;
    rx += model.rest[3 * n]; ry += model.rest[3 * n + 1]; rz += model.rest[3 * n + 2];
    const gs = goalScaled(n);
    gx += gs[0]; gy += gs[1]; gz += gs[2]; cnt++;
  }
  if (cnt === 0) return false;
  const t = [rx / cnt - gx / cnt, ry / cnt - gy / cnt, rz / cnt - gz / cnt];

  for (let n = 0; n < model.numNodes; n++) {
    const gs = goalScaled(n);
    model.goal[3 * n] = gs[0] + t[0];
    model.goal[3 * n + 1] = gs[1] + t[1];
    model.goal[3 * n + 2] = gs[2] + t[2];
    if (drivenDecl[origin[n]]) {
      model.driven[n] = 1;
      // normal scenes are soft-guided, only the verify transport audit asks for a hard pin
      if (!softGuide) model.fixed[n] = 1;
    }
  }
  // Soft guide: pinning every driven vertex turns the fold into a straight-line blend that
  // stretches bars and skips collision. Positions must come out of the force passes.
  if (softGuide) {
    model.softDriven = true;
    model.guideWeight = 1; // the viewer ramps this to 0 at the end of the fold
    buildSeams(model);
  }

  // Measure design crease targets from the goal where it is trustworthy.
  const flat = model.position.slice();
  model.position.set(model.goal);
  const goalConsistent = beamStrainAt(model) < 0.05;
  const c = model.creases;
  for (let i = 0; i < c.count; i++) {
    const allDriven =
      model.driven[c.n1[i]] === 1 &&
      model.driven[c.n2[i]] === 1 &&
      model.driven[c.n3[i]] === 1 &&
      model.driven[c.n4[i]] === 1;
    if (goalConsistent || allDriven) {
      c.targetTheta[i] = clampFold(measureTheta(model, c.face1[i], c.face2[i], c.n3[i], c.n4[i]));
    }
  }
  if (softGuide) buildSeamCreases(model); // measures its own targets in this same goal pose
  model.position.set(flat);
  if (softGuide) adoptFoldKinematics(model);
  return true;
}

/** Max kinematic miss from the declared form, as a fraction of span. Kept tight to leave no slack */
const CLOSURE_TOL = 0.002;
/** Short seam reach on the kinematic path so seams only hold the lips */
const KINEMATIC_SEAM_CAPTURE = 0.03;
/** Firm guide on the kinematic path, its target is a rigid-panel fold, so it stretches nothing */
const KINEMATIC_KGOAL = 64;

/**
 * If folding every hinge to target reproduces the declared form, re-place the goal at that pose
 * and fold from the lowest panel, held by the guide and not pinned. Otherwise keep the chord guide.
 */
function adoptFoldKinematics(model: BarHingeModel): void {
  const tree = buildCreaseTree(model);
  const pose = new Float32Array(3 * model.numNodes);
  kinematicPose(model, tree, 1, pose);

  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < 3 * model.numNodes; i++) {
    if (model.goal[i] < lo) lo = model.goal[i];
    if (model.goal[i] > hi) hi = model.goal[i];
  }
  const span = hi > lo ? hi - lo : 1;

  // Compare via distances to anchor nodes, which is rigid-invariant. Anchors must be spread out,
  // clustered ones miss sideways error, so take 4 farthest points.
  const anchors = spreadAnchors(model.goal, model.numNodes, 4);
  let closure = 0;
  for (let i = 0; i < model.numNodes; i++) {
    for (const a of anchors) {
      const dp = Math.hypot(
        pose[3 * i] - pose[3 * a],
        pose[3 * i + 1] - pose[3 * a + 1],
        pose[3 * i + 2] - pose[3 * a + 2],
      );
      const dg = Math.hypot(
        model.goal[3 * i] - model.goal[3 * a],
        model.goal[3 * i + 1] - model.goal[3 * a + 1],
        model.goal[3 * i + 2] - model.goal[3 * a + 2],
      );
      closure = Math.max(closure, Math.abs(dp - dg));
    }
  }
  model.foldClosure = closure / span;
  if (closure > CLOSURE_TOL * span) {
    model.foldDrive = "chord";
    return;
  }

  model.foldDrive = "kinematic";
  model.creaseTree = tree;
  // copy, params is the shared ORIGAMI_PARAMS
  model.params = { ...model.params, seamCapture: KINEMATIC_SEAM_CAPTURE, kGoal: KINEMATIC_KGOAL };

  // Crease signs fix which side the fold goes, so if it descends turn the whole scene over by a
  // half-turn about an axis in the root panel plane. Rigid motion, nothing in the model changes.
  if (foldsAwayFromRoot(model, tree, pose)) {
    turnOver(model, tree);
    kinematicPose(model, tree, 1, pose); // hinge axes are read off `rest`, so re-fold after moving it
  }
  model.goal.set(pose);
}

/** True when the folded shape sits on the far side of the root panel from the root's own normal. */
function foldsAwayFromRoot(model: BarHingeModel, tree: CreaseTree, pose: Float32Array): boolean {
  const { c, n } = rootPlane(model, tree, pose);
  let far = 0;
  for (let i = 0; i < model.numNodes; i++) {
    far +=
      (pose[3 * i] - c[0]) * n[0] + (pose[3 * i + 1] - c[1]) * n[1] + (pose[3 * i + 2] - c[2]) * n[2];
  }
  return far < 0;
}

/** Centroid and outward normal of the root panel, in a given pose. */
function rootPlane(
  model: BarHingeModel,
  tree: CreaseTree,
  pose: Float32Array,
): { c: [number, number, number]; n: [number, number, number]; u: [number, number, number] } {
  const a = model.faces.a[tree.root], b = model.faces.b[tree.root], d = model.faces.c[tree.root];
  const P = (i: number): [number, number, number] => [pose[3 * i], pose[3 * i + 1], pose[3 * i + 2]];
  const pa = P(a), pb = P(b), pd = P(d);
  const c: [number, number, number] = [(pa[0] + pb[0] + pd[0]) / 3, (pa[1] + pb[1] + pd[1]) / 3, (pa[2] + pb[2] + pd[2]) / 3];
  const ux = pb[0] - pa[0], uy = pb[1] - pa[1], uz = pb[2] - pa[2];
  const vx = pd[0] - pa[0], vy = pd[1] - pa[1], vz = pd[2] - pa[2];
  const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
  const nl = Math.hypot(nx, ny, nz) || 1;
  const ul = Math.hypot(ux, uy, uz) || 1;
  return { c, n: [nx / nl, ny / nl, nz / nl], u: [ux / ul, uy / ul, uz / ul] };
}

/** Half-turn of rest, pose and goal about an axis in the root panel's plane. */
function turnOver(model: BarHingeModel, tree: CreaseTree): void {
  const { c, u } = rootPlane(model, tree, model.rest);
  // Rotation by π about a unit axis u is 2uuᵀ − I.
  const R = [
    2 * u[0] * u[0] - 1, 2 * u[0] * u[1], 2 * u[0] * u[2],
    2 * u[1] * u[0], 2 * u[1] * u[1] - 1, 2 * u[1] * u[2],
    2 * u[2] * u[0], 2 * u[2] * u[1], 2 * u[2] * u[2] - 1,
  ];
  for (const arr of [model.rest, model.position, model.goal]) {
    for (let i = 0; i < model.numNodes; i++) {
      const x = arr[3 * i] - c[0], y = arr[3 * i + 1] - c[1], z = arr[3 * i + 2] - c[2];
      arr[3 * i] = c[0] + R[0] * x + R[1] * y + R[2] * z;
      arr[3 * i + 1] = c[1] + R[3] * x + R[4] * y + R[5] * z;
      arr[3 * i + 2] = c[2] + R[6] * x + R[7] * y + R[8] * z;
    }
  }
}

/** Goal distance (relative to span) under which two nodes count as one joint */
const SEAM_TOL_REL = 1e-3;

/**
 * Seams from the declared form: distinct nodes the goal puts at the same point (cut lips, glued
 * tabs, cone apex). Pairs already joined by a bar are skipped. Grid hash keeps it linear.
 */
function buildSeams(model: BarHingeModel): void {
  const g = model.goal;
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < 3 * model.numNodes; i++) {
    if (g[i] < lo) lo = g[i];
    if (g[i] > hi) hi = g[i];
  }
  const span = hi - lo;
  if (!(span > 0)) return;
  const tol = SEAM_TOL_REL * span;

  const bonded = new Set<number>();
  for (let i = 0; i < model.beams.count; i++) {
    const a = model.beams.n0[i];
    const b = model.beams.n1[i];
    bonded.add(a < b ? a * model.numNodes + b : b * model.numNodes + a);
  }

  const cell = new Map<string, number[]>();
  const key = (x: number, y: number, z: number): string =>
    `${Math.floor(x / tol)},${Math.floor(y / tol)},${Math.floor(z / tol)}`;
  for (let i = 0; i < model.numNodes; i++) {
    const k = key(g[3 * i], g[3 * i + 1], g[3 * i + 2]);
    const bucket = cell.get(k);
    if (bucket) bucket.push(i);
    else cell.set(k, [i]);
  }

  const n0: number[] = [];
  const n1: number[] = [];
  const rest: number[] = [];
  for (let i = 0; i < model.numNodes; i++) {
    const gx = g[3 * i], gy = g[3 * i + 1], gz = g[3 * i + 2];
    const cx = Math.floor(gx / tol), cy = Math.floor(gy / tol), cz = Math.floor(gz / tol);
    // a point within tol can sit in a neighbouring cell
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dz = -1; dz <= 1; dz++) {
          const bucket = cell.get(`${cx + dx},${cy + dy},${cz + dz}`);
          if (!bucket) continue;
          for (const j of bucket) {
            if (j <= i) continue; // each pair once
            if (bonded.has(i * model.numNodes + j)) continue;
            const d = Math.hypot(gx - g[3 * j], gy - g[3 * j + 1], gz - g[3 * j + 2]);
            if (d > tol) continue;
            n0.push(i);
            n1.push(j);
            rest.push(d);
          }
        }
  }
  if (n0.length === 0) return;
  model.seams = {
    count: n0.length,
    n0: Int32Array.from(n0),
    n1: Int32Array.from(n1),
    rest: Float32Array.from(rest),
    k: model.params.kSeam ?? 0,
  };
}

/**
 * Give each taped seam a torsional spring with the declared dihedral as target, like an "M"
 * crease. Hinge line is lip A, so it relies on buildSeams keeping the lips coincident.
 */
function buildSeamCreases(model: BarHingeModel): void {
  const seams = model.seams;
  if (!seams || seams.count === 0) return;

  // node to the nodes the goal welds it to, itself included (lips can share an endpoint)
  const partners = new Map<number, number[]>();
  const addPartner = (a: number, b: number): void => {
    const list = partners.get(a);
    if (list) list.push(b);
    else partners.set(a, [b]);
  };
  for (let i = 0; i < model.numNodes; i++) addPartner(i, i);
  for (let i = 0; i < seams.count; i++) {
    addPartner(seams.n0[i], seams.n1[i]);
    addPartner(seams.n1[i], seams.n0[i]);
  }

  // edge → the faces on it, with the wing vertex opposite the edge in each.
  const key = (a: number, b: number): string => (a < b ? `${a}_${b}` : `${b}_${a}`);
  const onEdge = new Map<string, { face: number; wing: number }[]>();
  const f = model.faces;
  for (let i = 0; i < f.count; i++) {
    const tri = [f.a[i], f.b[i], f.c[i]];
    for (let k = 0; k < 3; k++) {
      const a = tri[k], b = tri[(k + 1) % 3], wing = tri[(k + 2) % 3];
      const kk = key(a, b);
      const list = onEdge.get(kk);
      if (list) list.push({ face: i, wing });
      else onEdge.set(kk, [{ face: i, wing }]);
    }
  }

  // Pair up free edges (one face) that the goal lays on top of one another.
  const lip = (a: number, b: number): { face: number; wing: number } | null => {
    const list = onEdge.get(key(a, b));
    return list && list.length === 1 ? list[0] : null;
  };
  const paired = new Set<string>();
  const n1: number[] = [], n2: number[] = [], n3: number[] = [], n4: number[] = [];
  const face1: number[] = [], face2: number[] = [], kk: number[] = [];
  const peer3: number[] = [], peer4: number[] = [];
  for (const [ek, list] of onEdge) {
    if (list.length !== 1) continue;
    const [as, bs] = ek.split("_");
    const a0 = Number(as), a1 = Number(bs);
    if (paired.has(ek)) continue;
    let found: { b0: number; b1: number; ek: string; lip: { face: number; wing: number } } | null = null;
    for (const b0 of partners.get(a0) ?? []) {
      for (const b1 of partners.get(a1) ?? []) {
        if (b0 === b1) continue;
        const bk = key(b0, b1);
        if (bk === ek || paired.has(bk)) continue;
        const other = lip(b0, b1);
        if (other) found = { b0, b1, ek: bk, lip: other };
        if (found) break;
      }
      if (found) break;
    }
    if (!found) continue;
    paired.add(ek);
    paired.add(found.ek);
    n3.push(a0);
    n4.push(a1);
    face1.push(list[0].face);
    n1.push(list[0].wing);
    face2.push(found.lip.face);
    n2.push(found.lip.wing);
    kk.push(Math.max(nodeDist(model, a0, a1), 1e-9));
    peer3.push(found.b0);
    peer4.push(found.b1);
  }
  if (n3.length === 0) return;

  // grow the crease arrays, the solver is sized after this
  const c = model.creases;
  const n = c.count + n3.length;
  const grow = <T extends Int32Array | Float32Array>(src: T, make: (len: number) => T): T => {
    const out = make(n);
    out.set(src.subarray(0, c.count));
    return out;
  };
  const next = {
    ...c,
    count: n,
    n1: grow(c.n1, (l) => new Int32Array(l)),
    n2: grow(c.n2, (l) => new Int32Array(l)),
    n3: grow(c.n3, (l) => new Int32Array(l)),
    n4: grow(c.n4, (l) => new Int32Array(l)),
    face1: grow(c.face1, (l) => new Int32Array(l)),
    face2: grow(c.face2, (l) => new Int32Array(l)),
    k: grow(c.k, (l) => new Float32Array(l)),
    targetTheta: grow(c.targetTheta, (l) => new Float32Array(l)),
    assignment: c.assignment.slice(),
    seamPeer3: grow(c.seamPeer3 ?? new Int32Array(c.count).fill(-1), (l) => new Int32Array(l).fill(-1)),
    seamPeer4: grow(c.seamPeer4 ?? new Int32Array(c.count).fill(-1), (l) => new Int32Array(l).fill(-1)),
  };
  for (let i = 0; i < n3.length; i++) {
    const at = c.count + i;
    next.n1[at] = n1[i];
    next.n2[at] = n2[i];
    next.n3[at] = n3[i];
    next.n4[at] = n4[i];
    next.face1[at] = face1[i];
    next.face2[at] = face2[i];
    next.k[at] = model.params.kFold * kk[i];
    next.seamPeer3![at] = peer3[i];
    next.seamPeer4![at] = peer4[i];
    next.assignment[at] = "C"; // a seam: cut in the sheet, hinge in the artifact
  }
  model.creases = next;
  // measured last so measureTheta sees the full arrays, position is the goal pose here
  for (let i = 0; i < n3.length; i++) {
    const at = c.count + i;
    next.targetTheta[at] = clampFold(measureTheta(model, next.face1[at], next.face2[at], next.n3[at], next.n4[at]));
  }
  model.seamCreases = n3.length;
}

/** Distance between two nodes in the model's current pose. */
function nodeDist(model: BarHingeModel, a: number, b: number): number {
  const p = model.position;
  return Math.hypot(p[3 * a] - p[3 * b], p[3 * a + 1] - p[3 * b + 1], p[3 * a + 2] - p[3 * b + 2]);
}

/** Renderer FoldNet from the model, re-tagging split cut lips back to "C" for display */
function netFromModel(work: WorkFold, model: BarHingeModel, cutPairs: Set<string>): FoldNet {
  const vertices: Vec3[] = [];
  for (let i = 0; i < model.numNodes; i++) {
    vertices.push(vec3(model.position[3 * i], model.position[3 * i + 1], model.position[3 * i + 2]));
  }
  const faces = work.faces_vertices.map((f) => [f[0], f[1], f[2]] as [number, number, number]);
  const origin = work.originOf;
  const edges: FoldNetEdge[] = [];
  for (let i = 0; i < work.edges_vertices.length; i++) {
    const a = work.edges_vertices[i][0];
    const b = work.edges_vertices[i][1];
    let assignment = mapAssignment(work.edges_assignment[i]);
    if (assignment === "B" && origin && cutPairs.size) {
      const oa = origin[a], ob = origin[b];
      if (oa != null && ob != null && cutPairs.has(oa < ob ? `${oa}_${ob}` : `${ob}_${oa}`)) {
        assignment = "C";
      }
    }
    edges.push({
      a: Math.min(a, b),
      b: Math.max(a, b),
      assignment,
      rest: model.beams.rest[i],
      faces: [],
    });
  }
  return {
    vertices,
    faces,
    edges,
    base: [],
    basePairs: [],
    valleyOuter: [],
    tips: [],
    meta: model.meta,
  };
}

/** Build a runnable fold scene from any FOLD/FKLD file, foldPercent 0→1 animates it */
/** splitCuts (default true) opens cuts, verify turns it off to keep the welded-seam fold */
export interface BuildSceneOptions {
  splitCuts?: boolean;
  /** Printed mode: rigid tiles and thickness-limited closure. Default false (vinyl) */
  printed?: boolean;
  /** Hard-pin declared goal vertices, only for the verify.ts transport audit */
  pinDeclaredGoal?: boolean;
  /** Printed tile geometry (fractions of the pattern); defaults to `DEFAULT_PRINTED_TILES`. */
  printedTiles?: PrintedTiles;
}

export function buildSceneFromFold(
  fold: FoldFile,
  params: SolverParams = ORIGAMI_PARAMS,
  opts: BuildSceneOptions = {},
): FoldScene {
  if (!isFoldable(fold)) throw new Error("FOLD file lacks vertices/faces/edges to simulate.");

  const work: WorkFold = {
    vertices_coords: (fold.vertices_coords as number[][]).map((c) => c.slice()),
    edges_vertices: (fold.edges_vertices as number[][]).map((e) => e.slice()),
    edges_assignment: ((fold.edges_assignment as string[] | undefined) ?? []).slice(),
    edges_foldAngles: targetFoldAngles(fold),
    faces_vertices: (fold.faces_vertices as number[][]).map((f) => f.slice()),
  };

  // original cut edges, so netFromModel can re-tag the split lips as "C"
  const cutPairs = new Set<string>();
  const origEdges = fold.edges_vertices as number[][] | undefined;
  const origAssign = fold.edges_assignment as string[] | undefined;
  if (origEdges && origAssign) {
    for (let i = 0; i < origEdges.length; i++) {
      if (origAssign[i] !== "C") continue;
      const [a, b] = origEdges[i];
      cutPairs.add(a < b ? `${a}_${b}` : `${b}_${a}`);
    }
  }

  const { fold: processed, creaseParams } = processFold(work, { splitCuts: opts.splitCuts ?? true });
  const model = assembleModel(processed, creaseParams, params);
  // drive a declared folded form if the file has one, else free fold
  applyDeclaredGoal(fold, processed, model, !opts.pinDeclaredGoal);

  // Printed: cap creases at θ_max and clamp targets. Guided files fold live, so the barrier
  // acts throughout the fold.
  if (opts.printed) applyPrintedClosure(model, opts.printedTiles);

  const net = netFromModel(processed, model, cutPairs);
  const solver = new FoldSolver(model);
  return { net, model, solver, material: opts.printed ? "printed" : "vinyl" };
}

/**
 * θ_max = 2·atan(g/t) per crease, with t = thickFrac·bbox diagonal and g = gapFrac·(r₁ + r₂), r
 * scaled by 1/2^depth on split faces. M/V get the limit, F gets 0, seams stay unlimited.
 */
export function applyPrintedClosure(model: BarHingeModel, tiles: PrintedTiles = DEFAULT_PRINTED_TILES): void {
  const c = model.creases;
  const rest = model.rest;
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < rest.length; i += 3) {
    for (let d = 0; d < 3; d++) {
      if (rest[i + d] < lo[d]) lo[d] = rest[i + d];
      if (rest[i + d] > hi[d]) hi[d] = rest[i + d];
    }
  }
  const diag = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) || 1;
  const t = Math.max(tiles.thickFrac * diag, 1e-9);
  const gapFrac = Math.max(tiles.gapFrac, 0);

  // Keep the design angles so a Gap change re-clips from them. Re-check size each call since
  // buildSeamCreases grows the arrays.
  if (c.designTheta?.length !== c.count) c.designTheta = Float32Array.from(c.targetTheta);
  if (c.thetaMax?.length !== c.count) c.thetaMax = new Float32Array(c.count);
  const design = c.designTheta;
  const thetaMax = c.thetaMax;
  const seam = c.seamPeer3;
  const depths = tiles.subdivDepths;
  /** Linear shrink of face f's tiles: 2^depth, 1 for a single tile */
  const split = (f: number): number => (depths && f >= 0 && f < depths.length ? 2 ** depths[f] : 1);
  for (let i = 0; i < c.count; i++) {
    const a = c.assignment[i];
    if (seam && seam[i] >= 0) thetaMax[i] = Math.PI; // taped joint, no tile limit
    else if (a === "F") thetaMax[i] = 0; // one fused tile: no gap, nothing to fold about
    else {
      const g = gapFrac * (
        inradius(rest, c.n3[i], c.n4[i], c.n1[i]) / split(c.face1[i])
        + inradius(rest, c.n3[i], c.n4[i], c.n2[i]) / split(c.face2[i])
      );
      thetaMax[i] = printedThetaMax(g, t);
    }
    c.targetTheta[i] = TILE_COLLIDE_SIGN * design[i] > thetaMax[i] ? TILE_COLLIDE_SIGN * thetaMax[i] : design[i];
  }
}

/** Inradius 2·area/perimeter of triangle a,b,c, the tile's pinch depth per unit Gap */
function inradius(p: Float32Array, a: number, b: number, c: number): number {
  const ux = p[3 * b] - p[3 * a], uy = p[3 * b + 1] - p[3 * a + 1], uz = p[3 * b + 2] - p[3 * a + 2];
  const vx = p[3 * c] - p[3 * a], vy = p[3 * c + 1] - p[3 * a + 1], vz = p[3 * c + 2] - p[3 * a + 2];
  const twiceArea = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
  const peri =
    Math.hypot(ux, uy, uz) +
    Math.hypot(vx, vy, vz) +
    Math.hypot(vx - ux, vy - uy, vz - uz);
  return peri > 0 ? twiceArea / peri : 0;
}
