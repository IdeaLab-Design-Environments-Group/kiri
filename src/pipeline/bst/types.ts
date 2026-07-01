/** BST kirigami types (Toyooka & Tachi, DETC2022/MESA-88761). mm and radians. */
import type { Vec2 } from "../types.js";
import type { Vec3 } from "../../core/vec3.js";

export interface BstParams {
  /** Contracted slit angle α in rad. 0 is square, −π/4 < α < 0 concave star. */
  alpha: number;
  /** Slit edge length ratio γ. 1 is square, above √2 star. */
  gamma: number;
  /** Planar expanded slit angle β0 in rad, α < β0 ≤ π/2 */
  beta0: number;
  /** Tile grid size. */
  grid: { nx: number; ny: number };
  /** Bar strain target ε, negative is compression (P3) */
  epsilon: number;
  /** Dynamic-relaxation iteration cap (P2). */
  relaxIters: number;
}

export const DEFAULT_BST: BstParams = {
  alpha: 0, // square tiling, star is α<0
  gamma: 1,
  beta0: (80 * Math.PI) / 180,
  grid: { nx: 5, ny: 5 },
  epsilon: -0.1,
  relaxIters: 400,
};

/** A parallelogram void, a 4-bar linkage between its 4 tiles */
export interface VoidCell {
  /** The 4 corner vertex ids around the void, CCW */
  corners: number[];
  /** Barycenter, derived from corners */
}

/** Planar tiling at one θ: rigid tiles and voids over shared vertices */
export interface BstTiling {
  /** Deduped vertex positions at this θ */
  vertices: Vec2[];
  /** Per tile: its 4 corner vertex ids, CCW. */
  tiles: number[][];
  /** Parallelogram voids between tiles. */
  voids: VoidCell[];
  /** θ this tiling was built at (rad). */
  theta: number;
}

/** A kept bar: connector vertices E, F flat and deployed, plus void ABCD */
export interface ResultBar {
  /** Void corner vertex ids A,B,C,D (CCW). Connectors: ABE, CDF. */
  corners: [number, number, number, number];
  Ec: Vec2; // contracted (flat) E
  Fc: Vec2; // contracted (flat) F
  Ee: Vec3; // deployed E
  Fe: Vec3; // deployed F
}

/** What emit-bst needs: flat crease pattern, deployed goal and driven set */
export interface BstResult {
  /** Flat contracted pattern at θ=α, the crease pattern */
  contracted: BstTiling;
  /** Deployed 3D position per vertex, the foldedForm goal. Indexed like contracted.vertices. */
  expandedCurved: Vec3[];
  /** Per-vertex driven flag (1 = kinematically driven to the goal). */
  driven: boolean[];
  /** Kept bistable bars (P3). */
  bars: ResultBar[];
}
