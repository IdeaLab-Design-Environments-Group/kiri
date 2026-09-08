/** Fold-adaptive tile subdivision shared by STL export and sim. Harder-folding faces get smaller tiles. */

/** Fraction each tile shrinks toward its centroid, opening the hinge gaps */
export const TILE_INSET_FRAC = 0.16;
/** Range of the sim's Gap slider, same fraction as TILE_INSET_FRAC. Stops tiles vanishing or fusing. */
export const MIN_TILE_GAP = 0.02;
export const MAX_TILE_GAP = 0.45;
/** Printed tile thickness as a fraction of the flat bbox diagonal. Shared by render and closure limit. */
export const TILE_THICK_FRAC = 0.018;
/** Subdivision cap = detail level + DETAIL_OFFSET, so the 0–4 slider spans caps 1–5 */
export const DETAIL_OFFSET = 1;
/** Default detail level, a cap of DETAIL_OFFSET with the offset */
export const DEFAULT_MAX_SUBDIV = 0;
/** Peak fold angle in rad below which the model counts as flat, no subdivision */
export const MIN_FOLD = 0.05;

/** Barycentric weight over a parent triangle's three corners. */
export type Bary = [number, number, number];
/** A sub-triangle expressed in the parent triangle's barycentric coordinates. */
export type BaryTri = [Bary, Bary, Bary];

/** Per-face subdivision depth from fold scores, relative to the sharpest fold. All 0 if cap ≤ 0 or flat. */
export function foldDepths(scores: number[], cap: number): number[] {
  if (cap <= 0) return scores.map(() => 0);
  const peak = scores.reduce((m, s) => Math.max(m, s), 0);
  if (peak < MIN_FOLD) return scores.map(() => 0);
  return scores.map((s) => Math.min(cap, Math.max(0, Math.round((s / peak) * cap))));
}

const baryCache = new Map<number, BaryTri[]>();

/** Sub-triangles in parent barycentric coords after 4-way midpoint subdivision to depth */
export function subdivBary(depth: number): BaryTri[] {
  const d = Math.max(0, Math.floor(depth));
  let r = baryCache.get(d);
  if (!r) {
    r = subdivide([[1, 0, 0], [0, 1, 0], [0, 0, 1]], d);
    baryCache.set(d, r);
  }
  return r;
}

function subdivide(tri: BaryTri, depth: number): BaryTri[] {
  if (depth <= 0) return [tri];
  const [a, b, c] = tri;
  const ab = mid(a, b), bc = mid(b, c), ca = mid(c, a);
  return [
    ...subdivide([a, ab, ca], depth - 1),
    ...subdivide([ab, b, bc], depth - 1),
    ...subdivide([ca, bc, c], depth - 1),
    ...subdivide([ab, bc, ca], depth - 1),
  ];
}

const mid = (a: Bary, b: Bary): Bary => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
