/** Fold-adaptive tile subdivision shared by STL export and sim. Harder-folding faces get smaller tiles. */

/** Fraction each tile shrinks toward its centroid, opening the hinge gaps */
export const TILE_INSET_FRAC = 0.16;
/** Range of the sim's Gap slider, same fraction as TILE_INSET_FRAC. Stops tiles vanishing or fusing. */
export const MIN_TILE_GAP = 0.02;
export const MAX_TILE_GAP = 0.45;
/** Printed tile thickness as a fraction of the flat bbox diagonal. Shared by render and closure limit. */
export const TILE_THICK_FRAC = 0.018;
/** Default detail level. Level is the cap, so the default is one tile per face. */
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

/** Max sub-tiles per printed model. fitDepths lowers the cap until the plan fits. */
export const MAX_PRINTED_TILES = 60000;

/** How many sub-tiles a depth plan produces. */
const planSize = (depths: number[]): number => depths.reduce((n, d) => n + 4 ** d, 0);

/** foldDepths, with the cap lowered until the plan fits in budget sub-tiles */
export function fitDepths(scores: number[], cap: number, budget = MAX_PRINTED_TILES): number[] {
  for (let c = Math.max(0, Math.floor(cap)); c > 0; c--) {
    const depths = foldDepths(scores, c);
    if (planSize(depths) <= budget) return depths;
  }
  return scores.map(() => 0);
}

/** One printed tile: where it sits on its parent face, and which of its own edges open a gap. */
export interface SubTile {
  /** Index of the parent face in the net. */
  face: number;
  /** The tile's three corners, in the parent face's barycentric coordinates. */
  bary: BaryTri;
  /** Per edge [AB, BC, CA]: true for a joint between tiles, pinched inward */
  pinch: [boolean, boolean, boolean];
}

/** Parent edge of a sub-edge (0 AB, 1 BC, 2 CA), or −1 if interior. Zero weights stay exact. */
function parentEdgeOf(p: Bary, q: Bary): number {
  if (p[2] === 0 && q[2] === 0) return 0; // AB
  if (p[0] === 0 && q[0] === 0) return 1; // BC
  if (p[1] === 0 && q[1] === 0) return 2; // CA
  return -1;
}

/**
 * Printed tile layout at a detail cap, with per-edge gap flags. Interior sub-edges are new joints.
 * Depths are returned too, since the closure limit scales by 1/2^d.
 */
export function planSubTiles(
  scores: number[],
  parentPinch: readonly (readonly boolean[])[],
  cap: number,
  budget = MAX_PRINTED_TILES,
): { depths: number[]; tiles: SubTile[] } {
  const depths = fitDepths(scores, cap, budget);
  const out: SubTile[] = [];
  for (let f = 0; f < depths.length; f++) {
    const parent = parentPinch[f] ?? [true, true, true];
    for (const bary of subdivBary(depths[f])) {
      const pinch = [0, 1, 2].map((k) => {
        const e = parentEdgeOf(bary[k], bary[(k + 1) % 3]);
        return e < 0 ? true : parent[e] === true;
      }) as [boolean, boolean, boolean];
      out.push({ face: f, bary, pinch });
    }
  }
  return { depths, tiles: out };
}
