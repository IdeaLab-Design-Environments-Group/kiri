/**
 * Which cut lips the folded artifact rejoins, with endpoint correspondence (lipA[i] welds to lipB[i]).
 * From LIP_PEER_KEY when present and valid, else by welding the goal frame. Non-pairs are dropped.
 */
import type { FoldFile } from "./fold-file.js";
import type { FlatFace, Vec2 } from "./electronics.js";
import { segPointDist } from "./trace-geometry.js";

/**
 * FKLD key emit.ts writes the lip pairing under, duplicated there since model/ can't import pipeline/ (R8).
 * Parallel to edges_vertices: null or [peerEdge, aligned], aligned 1 means endpoint 0 matches endpoint 0.
 */
export const LIP_PEER_KEY = "fkld:edges_lipPeer";

/** One severed edge and the edge it rejoins, with the endpoint correspondence spelled out. */
export interface LipPairFlat {
  /** Edge indices into edges_vertices, each with exactly one incident face */
  edgeA: number;
  edgeB: number;
  faceA: number;
  faceB: number;
  /** Flat endpoints in matching order: lipA[i] welds to lipB[i] */
  lipA: [Vec2, Vec2];
  lipB: [Vec2, Vec2];
  /** Vertex ids, same order. */
  vA: [number, number];
  vB: [number, number];
}

/** The whole relation for one pattern, plus where it came from. */
export interface FoldAdjacency {
  pairs: LipPairFlat[];
  source: "key" | "goal-frame" | "none";
  /** Jump toll override in pattern diagonals, unset uses the default */
  tollDiags?: number;
}

/** No adjacency, for patterns with neither key nor goal frame. Frozen since it is shared. */
export const EMPTY_ADJACENCY: FoldAdjacency = Object.freeze({
  pairs: Object.freeze([]) as readonly LipPairFlat[] as LipPairFlat[],
  source: "none",
});

/** Relative weld tolerance, same as sim/origami-import.ts */
const TOL_REL = 1e-3;

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const edgeKey = (a: number, b: number): string => (a < b ? `${a}_${b}` : `${b}_${a}`);

/** Faces by unordered vertex pair, counted like electronics.ts sharedEdges */
function faceIncidence(faces: FlatFace[]): Map<string, number[]> {
  const out = new Map<string, number[]>();
  faces.forEach((f, fi) => {
    const v = f.verts;
    for (let k = 0; k < v.length; k++) {
      const key = edgeKey(v[k]!, v[(k + 1) % v.length]!);
      const rec = out.get(key);
      if (rec) rec.push(fi);
      else out.set(key, [fi]);
    }
  });
  return out;
}

/** Flat (x,y) endpoints of an edge, or null when the file does not describe it. */
function flatEnds(coords: number[][], e: [number, number]): [Vec2, Vec2] | null {
  const a = coords[e[0]], b = coords[e[1]];
  if (!Array.isArray(a) || !Array.isArray(b)) return null;
  return [{ x: num(a[0]), y: num(a[1]) }, { x: num(b[0]), y: num(b[1]) }];
}

/** The edge's single face, or -1 unless exactly one exists */
function loneFace(inc: Map<string, number[]>, faces: FlatFace[], e: [number, number]): number {
  const f = inc.get(edgeKey(e[0], e[1]));
  if (!f || f.length !== 1) return -1;
  const fi = f[0]!;
  return fi >= 0 && fi < faces.length ? fi : -1;
}

/** Order matters: Jump.pair and the J<n> labels key on it */
function sorted(pairs: LipPairFlat[]): LipPairFlat[] {
  return pairs.sort((p, q) => {
    const pl = Math.min(p.edgeA, p.edgeB), ql = Math.min(q.edgeA, q.edgeB);
    return pl !== ql ? pl - ql : Math.max(p.edgeA, p.edgeB) - Math.max(q.edgeA, q.edgeB);
  });
}

/** Build one pair from two edges, given which of edge B's vertices matches vA[0] */
function makePair(
  coords: number[][],
  inc: Map<string, number[]>,
  faces: FlatFace[],
  ea: number,
  eb: number,
  ev: [number, number][],
  firstOfB: 0 | 1,
): LipPairFlat | null {
  const a = ev[ea]!, b = ev[eb]!;
  const faceA = loneFace(inc, faces, a), faceB = loneFace(inc, faces, b);
  if (faceA < 0 || faceB < 0 || faceA === faceB) return null;
  const endsA = flatEnds(coords, a), endsB = flatEnds(coords, b);
  if (!endsA || !endsB) return null;
  const vB: [number, number] = firstOfB === 0 ? [b[0], b[1]] : [b[1], b[0]];
  const lipB: [Vec2, Vec2] = firstOfB === 0 ? endsB : [endsB[1], endsB[0]];
  return { edgeA: ea, edgeB: eb, faceA, faceB, lipA: endsA, lipB, vA: [a[0], a[1]], vB };
}

/** Read pairs from LIP_PEER_KEY. Null when absent or malformed so the caller falls back to the weld. */
export function lipPairsFromKey(fold: FoldFile, faces: FlatFace[]): LipPairFlat[] | null {
  const ev = fold.edges_vertices;
  const coords = fold.vertices_coords;
  const raw = (fold as Record<string, unknown>)[LIP_PEER_KEY];
  if (!Array.isArray(ev) || !Array.isArray(coords) || !Array.isArray(raw)) return null;
  if (raw.length !== ev.length) return null;

  const peer: (readonly [number, number] | null)[] = [];
  for (const entry of raw) {
    if (entry === null || entry === undefined) { peer.push(null); continue; }
    if (!Array.isArray(entry) || entry.length !== 2) return null;
    const [p, aligned] = entry as unknown[];
    if (typeof p !== "number" || !Number.isInteger(p) || p < 0 || p >= ev.length) return null;
    if (aligned !== 0 && aligned !== 1) return null;
    peer.push([p, aligned]);
  }

  const inc = faceIncidence(faces);
  const pairs: LipPairFlat[] = [];
  for (let e = 0; e < peer.length; e++) {
    const rec = peer[e]!;
    if (!rec) continue;
    const [p, aligned] = rec;
    if (p === e) return null;                      // an edge cannot rejoin itself
    const back = peer[p];
    if (!back || back[0] !== e || back[1] !== aligned) return null;   // must be symmetric
    if (loneFace(inc, faces, ev[e]!) < 0 || loneFace(inc, faces, ev[p]!) < 0) return null;
    if (p < e) continue;                           // each unordered pair once
    const pair = makePair(coords, inc, faces, e, p, ev, aligned === 1 ? 0 : 1);
    if (!pair) return null;
    pairs.push(pair);
  }
  return sorted(pairs);
}

/** The declared folded form, tested like sim/origami-import.ts applyDeclaredGoal */
function goalFrame(fold: FoldFile): number[][] | null {
  const coords = fold.vertices_coords;
  if (!Array.isArray(coords)) return null;
  const frames = (fold as { file_frames?: Array<{ frame_classes?: string[]; vertices_coords?: number[][] }> })
    .file_frames;
  const folded = frames?.find(
    (fr) =>
      Array.isArray(fr.vertices_coords) &&
      fr.vertices_coords.length === coords.length &&
      (fr.frame_classes ?? []).includes("foldedForm"),
  );
  return folded?.vertices_coords ?? null;
}

/** Union-find over vertices the goal frame puts at the same point, via a grid hash */
function weldClasses(goal: number[][], tolRel: number): number[] {
  const n = goal.length;
  const parent = Array.from({ length: n }, (_v, i) => i);
  const find = (i: number): number => {
    let r = i;
    while (parent[r]! !== r) r = parent[r]!;
    while (parent[i]! !== i) { const nx = parent[i]!; parent[i] = r; i = nx; }
    return r;
  };
  const pt = (i: number): [number, number, number] => {
    const g = goal[i]!;
    return [num(g[0]), num(g[1]), num(g[2])];
  };

  let span = 0;
  for (let axis = 0; axis < 3; axis++) {
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < n; i++) {
      const v = pt(i)[axis]!;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    if (hi - lo > span) span = hi - lo;
  }
  if (!(span > 0)) return parent.map((_p, i) => i);
  const tol = tolRel * span;

  const cell = new Map<string, number[]>();
  const key = (x: number, y: number, z: number): string =>
    `${Math.floor(x / tol)},${Math.floor(y / tol)},${Math.floor(z / tol)}`;
  for (let i = 0; i < n; i++) {
    const [x, y, z] = pt(i);
    const k = key(x, y, z);
    const bucket = cell.get(k);
    if (bucket) bucket.push(i);
    else cell.set(k, [i]);
  }
  for (let i = 0; i < n; i++) {
    const [x, y, z] = pt(i);
    const cx = Math.floor(x / tol), cy = Math.floor(y / tol), cz = Math.floor(z / tol);
    // a point may sit anywhere in its cell, so a neighbour within tol can be one cell over
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dz = -1; dz <= 1; dz++) {
          const bucket = cell.get(`${cx + dx},${cy + dy},${cz + dz}`);
          if (!bucket) continue;
          for (const j of bucket) {
            if (j <= i) continue;
            const [jx, jy, jz] = pt(j);
            if (Math.hypot(x - jx, y - jy, z - jz) > tol) continue;
            const a = find(i), b = find(j);
            if (a !== b) parent[a] = b;
          }
        }
  }
  return parent.map((_p, i) => find(i));
}

/**
 * Lip pairs from welding the goal frame. Candidates are C edges with one incident face,
 * keyed by their endpoints' weld classes. Keys with one or three plus edges are dropped.
 */
export function lipPairsFromGoalFrame(fold: FoldFile, faces: FlatFace[], tolRel = TOL_REL): LipPairFlat[] {
  const ev = fold.edges_vertices;
  const coords = fold.vertices_coords;
  const goal = goalFrame(fold);
  if (!Array.isArray(ev) || !Array.isArray(coords) || !goal) return [];
  const assign = fold.edges_assignment;
  if (!Array.isArray(assign)) return [];

  const cls = weldClasses(goal, tolRel);
  const inc = faceIncidence(faces);
  const groups = new Map<string, number[]>();
  for (let e = 0; e < ev.length; e++) {
    if (assign[e] !== "C") continue;
    const edge = ev[e]!;
    if (!Array.isArray(edge) || loneFace(inc, faces, edge) < 0) continue;
    const ca = cls[edge[0]], cb = cls[edge[1]];
    if (ca === undefined || cb === undefined) continue;
    const k = ca < cb ? `${ca}_${cb}` : `${cb}_${ca}`;
    const g = groups.get(k);
    if (g) g.push(e);
    else groups.set(k, [e]);
  }

  const pairs: LipPairFlat[] = [];
  for (const g of groups.values()) {
    if (g.length !== 2) continue;
    const ea = Math.min(g[0]!, g[1]!), eb = Math.max(g[0]!, g[1]!);
    // order B's endpoints to match A's weld classes, so the same u is the same folded point
    const a = ev[ea]!, b = ev[eb]!;
    const firstOfB: 0 | 1 = cls[a[0]] === cls[b[0]] ? 0 : 1;
    const pair = makePair(coords, inc, faces, ea, eb, ev, firstOfB);
    if (pair) pairs.push(pair);
  }
  return sorted(pairs);
}

/** Fold adjacency from the key if valid, else the weld, else empty */
export function foldAdjacency(fold: FoldFile, faces: FlatFace[]): FoldAdjacency {
  const keyed = lipPairsFromKey(fold, faces);
  if (keyed) return { pairs: keyed, source: "key" };
  if (goalFrame(fold)) return { pairs: lipPairsFromGoalFrame(fold, faces), source: "goal-frame" };
  return { pairs: [], source: "none" };
}

/** Nearest lip to p within reach: pair, side, and u in [0,1]. Same u on the peer is the same point. */
export function pairContaining(
  adj: FoldAdjacency,
  p: Vec2,
  reach: number,
): { pair: number; side: "A" | "B"; u: number } | null {
  let best: { pair: number; side: "A" | "B"; u: number } | null = null;
  let bestD = reach;
  adj.pairs.forEach((pair, i) => {
    for (const side of ["A", "B"] as const) {
      const lip = side === "A" ? pair.lipA : pair.lipB;
      const d = segPointDist(lip[0], lip[1], p);
      if (d > bestD) continue;
      const dx = lip[1].x - lip[0].x, dy = lip[1].y - lip[0].y;
      const l2 = dx * dx + dy * dy;
      const u = l2 < 1e-18 ? 0 : Math.max(0, Math.min(1, ((p.x - lip[0].x) * dx + (p.y - lip[0].y) * dy) / l2));
      bestD = d;
      best = { pair: i, side, u };
    }
  });
  return best;
}
