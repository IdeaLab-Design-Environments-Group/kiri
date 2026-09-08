import type { FoldNet, EdgeAssignment } from "./foldnet.js";
import type { CollisionState } from "./collision.js";

/**
 * Bar-and-hinge model in SoA form, matching Gershenfeld's GPU textures: beams (Eq 1),
 * creases (Eqs 2–6) and face angle springs (§2.4). Cuts soften creases by
 * k_crease = (1 − cutRatio)·l0·k_fold (DETC2019-97557 Eq 6).
 */
export interface SolverParams {
  /** Axial EA (constant; k_axial = EA/l0). Paper default 20. */
  EA: number;
  /** Mountain/valley fold stiffness scale. Paper default 0.7. */
  kFold: number;
  /** Facet (triangulation) crease stiffness scale. Paper default 0.7. */
  kFacet: number;
  /** Face interior-angle stiffness. Paper default 0.2. */
  kFace: number;
  /** Damping ratio ζ (OrigamiSimulator `percentDamping`). Paper ~0.45; OS default 0.85. */
  zeta: number;
  /** Beam damping scale. Origami Simulator uses beam.getD() * 0.5, so 0.5 on the plain FOLD path. */
  beamDampingScale: number;
  /** Mountain fold angle (rad) for the slants. Empirical until the DETC closure solve (Eqs 1–2) */
  foldMountain: number;
  /** Valley fold angle (rad), near π so molecules tuck flat and the perimeter shrinks from s to R */
  foldValley: number;
  /** Goal spring stiffness for soft-driven nodes. Used by vinyl and printed scenes. */
  kGoal?: number;
  /** Printed mode: one-sided hinge barrier stiffness past creases.thetaMax. Keep ≫ kGoal. */
  kBarrier?: number;
  /** Printed mode: brace facet diagonals so panels fold rigid and only M/V hinges bend. */
  rigidFacets?: boolean;
  /** Seam spring constant, same order as the axial bars. */
  kSeam?: number;
  /** Seam capture distance in model units (radius 1), grip fades linearly to zero. Default SEAM_CAPTURE. */
  seamCapture?: number;
  /** Free edge compression stiffness as a fraction of tensile. Default FREE_EDGE_SLACK, 1 disables. */
  freeEdgeSlack?: number;
}

export const DEFAULT_PARAMS: SolverParams = {
  EA: 20,
  kFold: 0.7,
  kFacet: 0.7,
  kFace: 0.2,
  // Origami Simulator values: under-damped, needed for free folds to buckle up
  zeta: 0.85,
  beamDampingScale: 0.5,
  foldMountain: 1.2,
  foldValley: 2.9,
};

/** Printed mode: tiles sit on the +normal side, only that closure is capped at thetaMax. Flip if not. */
export const TILE_COLLIDE_SIGN = 1;

/** How a fold is driven, see BarHingeModel.foldDrive */
export type FoldDrive = "kinematic" | "chord";

export interface BarHingeModel {
  numNodes: number;

  // node components (xyz interleaved where 3-wide)
  position: Float32Array; // 3N, current (starts as the flat net)
  rest: Float32Array; // 3N, flat rest positions p0
  velocity: Float32Array; // 3N
  force: Float32Array; // 3N (scratch)
  mass: Float32Array; // N
  fixed: Uint8Array; // N (1 = pinned)
  /** 3N goal positions for driven boundary nodes (DETC goal mesh M0) */
  goal: Float32Array;
  /** N, 1 = boundary node driven rest→goal by foldPercent */
  driven: Uint8Array;
  /** Driven nodes follow a goal spring so sheet physics sets the pose */
  softDriven?: boolean;
  /** Guide strength 0 to 1, scales kGoal. Viewer holds at 1, then releases to 0. Undefined = 1 (hold). */
  guideWeight?: number;

  /**
   * Seams: cut lips joined in the declared goal (same point there). Without them a cut pattern hangs open.
   * Springs ramp in with foldPercent² so the guide can be released and the shape still stands.
   */
  seams?: {
    count: number;
    n0: Int32Array;
    n1: Int32Array;
    /** Separation in the declared goal (≈ 0 for a closed seam). */
    rest: Float32Array;
    /** Spring constant, shared (see `SolverParams.kSeam`). */
    k: number;
  };

  /** Self-collision state, undefined = off. Set via FoldSolver.enableCollision. */
  collide?: CollisionState;

  beams: {
    count: number;
    n0: Int32Array;
    n1: Int32Array;
    rest: Float32Array; // l0
    k: Float32Array; // EA/l0
    /** 1 = bar on a free edge (boundary or cut lip), goes slack in compression. */
    free?: Uint8Array;
  };

  creases: {
    count: number;
    n1: Int32Array; // wing vertex opposite, on face1
    n2: Int32Array; // wing vertex opposite, on face2
    n3: Int32Array; // crease edge node a
    n4: Int32Array; // crease edge node b
    face1: Int32Array;
    face2: Int32Array;
    k: Float32Array; // crease stiffness (incl. kirigami cut coupling)
    targetTheta: Float32Array; // design fold angle (signed); scaled by foldPercent at solve
    assignment: EdgeAssignment[];
    /** Printed mode: per-crease max |fold angle|, θ_max = 2·atan(g/t). Undefined = vinyl. */
    thetaMax?: Float32Array;
    /** Printed mode: unclipped fold angles, so re-deriving the gap limit doesn't ratchet targets down. */
    designTheta?: Float32Array;
    /** Seam hinges only: far-lip node taped to n3/n4, or −1. Their gap gates the hinge moment. */
    seamPeer3?: Int32Array;
    seamPeer4?: Int32Array;
  };

  /** Number of seam hinges at the end of the crease arrays. Undefined = none. */
  seamCreases?: number;

  /** "kinematic" follows panel tree kinematics (tree nets only), "chord" blends rest to goal. */
  foldDrive?: FoldDrive;
  /** Kinematic fold's distance from the declared form as a fraction of span, the value the gate used. */
  foldClosure?: number;
  /** Panel tree the fold follows, absent means chord fallback. */
  creaseTree?: import("./fold-kinematics.js").CreaseTree;
  /** Scratch for the guide's target pose (one per model, rebuilt when `foldPercent` moves). */
  guideScratch?: Float32Array;
  /** The `foldPercent` `guideScratch` currently holds. */
  guideScratchFold?: number;

  faces: {
    count: number;
    a: Int32Array;
    b: Int32Array;
    c: Int32Array;
    nominalAngles: Float32Array; // 3F, flat interior angles at a,b,c
    normal: Float32Array; // 3F (scratch)
  };

  params: SolverParams;
  meta: FoldNet["meta"];
}

interface V3 {
  x: number;
  y: number;
  z: number;
}
function nodeP(arr: Float32Array, i: number): V3 {
  return { x: arr[3 * i], y: arr[3 * i + 1], z: arr[3 * i + 2] };
}
function sub(a: V3, b: V3): V3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}
function norm(a: V3): number {
  return Math.hypot(a.x, a.y, a.z);
}
function angleBetween(u: V3, v: V3): number {
  const lu = norm(u);
  const lv = norm(v);
  if (lu < 1e-12 || lv < 1e-12) return 0;
  const c = (u.x * v.x + u.y * v.y + u.z * v.z) / (lu * lv);
  return Math.acos(Math.max(-1, Math.min(1, c)));
}

/** The third vertex of triangle `face` that is not `x` or `y`. */
function oppositeVertex(face: [number, number, number], x: number, y: number): number {
  for (const v of face) if (v !== x && v !== y) return v;
  return face[0];
}

/** Build the SoA model from a FoldNet. cutRatio in [0,1] is ligament loss per DETC Eq 6 */
export function buildModel(
  net: FoldNet,
  params: SolverParams = DEFAULT_PARAMS,
  cutRatio: (e: { assignment: EdgeAssignment; a: number; b: number }) => number = () => 0,
): BarHingeModel {
  const numNodes = net.vertices.length;
  const position = new Float32Array(3 * numNodes);
  const rest = new Float32Array(3 * numNodes);
  for (let i = 0; i < numNodes; i++) {
    const v = net.vertices[i];
    position[3 * i] = v.x;
    position[3 * i + 1] = v.y;
    position[3 * i + 2] = v.z;
    rest[3 * i] = v.x;
    rest[3 * i + 1] = v.y;
    rest[3 * i + 2] = v.z;
  }
  const mass = new Float32Array(numNodes).fill(1); // paper assumes unit mass
  const fixed = new Uint8Array(numNodes);
  const goal = rest.slice(); // default goal = rest (overwritten for driven boundary nodes)
  const driven = new Uint8Array(numNodes);

  // beams: one per edge. Cut edges keep a bar but couple no crease, and their two sides
  // are separate nodes, so the hole and darts can open
  const be = net.edges;
  const beams = {
    count: be.length,
    n0: new Int32Array(be.length),
    n1: new Int32Array(be.length),
    rest: new Float32Array(be.length),
    k: new Float32Array(be.length),
  };
  for (let i = 0; i < be.length; i++) {
    const e = be[i];
    beams.n0[i] = e.a;
    beams.n1[i] = e.b;
    const l0 = Math.max(e.rest, 1e-9);
    beams.rest[i] = l0;
    beams.k[i] = params.EA / l0; // k_axial = EA / l0
  }

  // creases: one per interior edge
  const interior = be.filter((e) => e.faces.length >= 2);
  const creases = {
    count: interior.length,
    n1: new Int32Array(interior.length),
    n2: new Int32Array(interior.length),
    n3: new Int32Array(interior.length),
    n4: new Int32Array(interior.length),
    face1: new Int32Array(interior.length),
    face2: new Int32Array(interior.length),
    k: new Float32Array(interior.length),
    targetTheta: new Float32Array(interior.length),
    assignment: new Array<EdgeAssignment>(interior.length),
  };
  for (let i = 0; i < interior.length; i++) {
    const e = interior[i];
    const [f1, f2] = e.faces;
    creases.n3[i] = e.a;
    creases.n4[i] = e.b;
    creases.face1[i] = f1;
    creases.face2[i] = f2;
    creases.n1[i] = oppositeVertex(net.faces[f1], e.a, e.b);
    creases.n2[i] = oppositeVertex(net.faces[f2], e.a, e.b);
    creases.assignment[i] = e.assignment;

    const c = Math.max(0, Math.min(1, cutRatio(e)));
    const base = e.assignment === "F" ? params.kFacet : params.kFold;
    creases.k[i] = (1 - c) * base * e.rest; // (1 − cutRatio)·l0·k  (DETC Eq 6 coupling)

    // fold directions bias the free apex nodes, the tuck itself comes from setupGuidedFold
    if (e.assignment === "M") creases.targetTheta[i] = +params.foldMountain;
    else if (e.assignment === "V") creases.targetTheta[i] = -params.foldValley;
    else creases.targetTheta[i] = 0; // F (facet): driven flat
  }

  // faces: nominal interior angles in the flat state
  const nf = net.faces.length;
  const faces = {
    count: nf,
    a: new Int32Array(nf),
    b: new Int32Array(nf),
    c: new Int32Array(nf),
    nominalAngles: new Float32Array(3 * nf),
    normal: new Float32Array(3 * nf),
  };
  for (let f = 0; f < nf; f++) {
    const [ia, ib, ic] = net.faces[f];
    faces.a[f] = ia;
    faces.b[f] = ib;
    faces.c[f] = ic;
    const A = nodeP(rest, ia);
    const B = nodeP(rest, ib);
    const C = nodeP(rest, ic);
    faces.nominalAngles[3 * f] = angleBetween(sub(B, A), sub(C, A));
    faces.nominalAngles[3 * f + 1] = angleBetween(sub(A, B), sub(C, B));
    faces.nominalAngles[3 * f + 2] = angleBetween(sub(A, C), sub(B, C));
  }

  return {
    numNodes,
    position,
    rest,
    velocity: new Float32Array(3 * numNodes),
    force: new Float32Array(3 * numNodes),
    mass,
    fixed,
    goal,
    driven,
    beams,
    creases,
    faces,
    params,
    meta: net.meta,
  };
}

/** Pin a set of nodes (mass[i] stays 1 but force/integration skip fixed nodes). */
export function setFixed(model: BarHingeModel, ids: Iterable<number>, pinned = true): void {
  for (const i of ids) model.fixed[i] = pinned ? 1 : 0;
}
