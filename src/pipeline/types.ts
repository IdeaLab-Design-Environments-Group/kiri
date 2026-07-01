/**
 * Cross-stage DTOs for the pipeline. Units mm and rad.
 * origVertex maps to the Q vertex (−1 for vent vertices), goalPos gives every vertex its target.
 */

import type { Vec3 } from "../core/vec3.js";
import { AppError } from "../core/errors.js";

export type { Vec3 };

/** 2D point on the flat pattern (mm). */
export interface Vec2 {
  x: number;
  y: number;
}

/** Triangle mesh in mm, used by every pipeline stage. */
export interface TriMesh {
  vertices: Vec3[];
  faces: [number, number, number][];
}

/** Undirected edge with incident faces (1 = boundary, 2 = interior). */
export interface MeshEdge {
  a: number; // min vertex id
  b: number; // max vertex id
  faces: number[];
}

/** Derived adjacency for a TriMesh (see buildTopology), ordered one-ring fans. */
export interface MeshTopology {
  edges: MeshEdge[];
  /** "a_b" with a<b → edge index. */
  edgeIndex: Map<string, number>;
  /** Per vertex: incident faces ordered as a fan (boundary fans start at the boundary). */
  vertexFaces: number[][];
  /** Per vertex: incident edge ids (unordered). */
  vertexEdges: number[][];
  boundaryVertices: Set<number>;
}

/** Audit record for one conditioning pass. */
export interface ConditionReport {
  pass: "weld" | "orient" | "degenerate" | "components" | "handle-cut";
  changed: number;
  notes?: string;
}

/** Per-vertex discrete curvature report (M2, `curvature.ts`). */
export interface DefectReport {
  /** Signed angle defect δ(v) = 2π − Σαᵢ(v) in rad; 0 for boundary vertices. */
  defects: number[];
  /** Matches the fkld:vertices_curvatureClass enum. */
  classes: ("positive" | "negative" | "flat" | "boundary")[];
  /** Σδ over interior vertices, 2πχ for a closed mesh (Gauss–Bonnet). */
  totalDefect: number;
}

/** Output of the cut planner (M2, `plan-cuts.ts`). */
export interface CutPlan {
  /** Edge ids into topo.edges, forming a forest. */
  cutEdges: number[];
  perVertexAction: ("dart" | "slit" | "tuck" | "none")[];
  cost: { length: number; visibility: number; lambda: number };
}

/** A cut edge's two boundary copies after splitting (M3). */
export interface LipPair {
  /** Source edge id in the target-mesh topology. */
  sourceEdge: number;
  /** [a-side, b-side] vertex ids per lip, in the cut/flat mesh. */
  lipA: [number, number];
  lipB: [number, number];
}

/** Vent at a δ<0 vertex (K1): sliver of angle |δ| removed so 2π of material remains. Opens when folded. */
export interface VentRecord {
  /** Source (Q) vertex the vent relieves. */
  sourceVertex: number;
  /** Removed wedge angle = |δ(sourceVertex)| (rad). */
  angle: number;
  /** Sheet edges bounding the removed sliver, cut type "vent". */
  ventEdges: [number, number][];
}

/** Flattened one-piece sheet (M3/K1). Each interior vertex has 2π of material via darts or vents. */
export interface UnfoldResult {
  /** Flat position per cut-mesh vertex (mm). */
  flat: Vec2[];
  /** Cut-mesh triangles (global vertex indices). */
  faces: [number, number, number][];
  /** Component label per face, all 0 for a single sheet. */
  patchOfFace: number[];
  patchCount: number;
  /** Provenance: cut-mesh vertex → Q vertex; −1 for synthesized vertices. */
  origVertex: number[];
  /** Target position on Q per cut vertex (mm), also for vent vertices. Source of the goal frame. */
  goalPos: Vec3[];
  /** Cut-edge lip pairs (global cut-mesh vertex ids). */
  lips: LipPair[];
  /** Vent slivers removed at δ<0 vertices. */
  vents: VentRecord[];
  /** Relief edges (source mesh ids) kept after pruning. */
  reliefEdges: number[];
  /** Relief edges dropped by post-relief pruning (0 when pruning is off). */
  reliefPruned: number;
  /** Sum of source-edge lengths over all cuts incl. relief (mm). */
  totalCutLength: number;
}

export type EdgeAssignment = "M" | "V" | "F" | "B" | "C";
export type CutType = "major" | "minor" | "seam" | "dart" | "auxetic" | "vent" | "tab";

/** Placed flat pattern with classification (M4/K3, `route-seams.ts`). */
export interface Sheet {
  vertices: Vec2[];
  faces: [number, number, number][];
  edges: MeshEdge[];
  assignment: EdgeAssignment[];
  /** Signed dihedral target in rad, mountain positive. null on B/C. */
  foldAngle: (number | null)[];
  cutType: (CutType | null)[];
  /** Provenance: sheet vertex → Q vertex; −1 for synthesized vertices. */
  origVertex: number[];
  /** Target position per sheet vertex (mm) for the goal frame. */
  goalPos: Vec3[];
  lips: LipPair[];
  vents: VentRecord[];
  patchOfFace: number[];
  /** Paper rectangle: pattern bbox plus margin, mm. */
  sheetRect: { widthMm: number; heightMm: number; marginMm: number };
}

/** Metrics of one settled fold (K4, `verify.ts`). */
export interface FoldMetrics {
  /** Symmetric Hausdorff distance to Q after rigid alignment, mm. Q samples inside vent holes are skipped. */
  dH: number;
  /** dH / bbox diagonal of Q. */
  dHRel: number;
  meanStrain: number;
  maxStrain: number;
  /** Mean |θ_measured − θ_target| over creases at the settled pose (rad). */
  creaseResidual: number;
  iterations: number;
  /** solveUntilSettled converged (finite, KE below threshold). */
  settled: boolean;
  /**
   * Max mean tensile bar strain at fp 0.25/0.5/0.75 with vertices driven linearly to goal.
   * Tensile only: an isometric pattern can't stretch a bar along a linear path. Fold-from-flat only.
   */
  pathStrain?: number;
}

/**
 * Sim verification (K4). foldFromFlat is the main gate: drive all vertices to goal (pathStrain),
 * then release and settle. equilibrium is a secondary metric only.
 */
export interface VerifyReport {
  foldFromFlat: FoldMetrics;
  equilibrium: FoldMetrics;
  /** The ε actually used, mm. */
  epsilon: number;
  /** Number of non-driven sheet vertices in the equilibrium (guided) mode. */
  freeVertices: number;
  attempts: number;
  /** foldFromFlat settled, dH ≤ ε, residuals in tolerance and pathStrain ≤ 2× strainTol. */
  converged: boolean;
  /** Q vertex nearest the worst fold-from-flat sample, used as refine terminal. */
  worstSourceVertex: number;
}

/** Stage-tagged pipeline error. Subclass of AppError (domain "pipeline"). */
export class PipelineError extends AppError {
  readonly stage: "import" | "conditioning" | "mesh" | "curvature" | "plan-cuts" | "unfold" | "route-seams" | "emit" | "verify";

  constructor(stage: PipelineError["stage"], message: string, details?: unknown) {
    super("pipeline", `${stage}: ${message}`, details);
    this.name = "PipelineError";
    this.stage = stage;
  }
}
