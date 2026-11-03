/**
 * Routing corridor graph: waypoints on faces and edges priced by crossing cost, searched with Dijkstra.
 * Knows nothing of nets. Prices are fractions of the pattern diagonal, see FOLD_PENALTY_FRAC.
 */
import {
  type FlatFace,
  type GapEdge,
  type Vec2,
  dist2,
  pointInFace,
} from "./electronics.js";
import type { Corridor, CorridorBridge } from "./trace-types.js";
import {
  DEFAULT_SHEET,
  creaseCostFraction,
  foldStrain,
  traceformCreaseFraction,
  STRAIN_BAND_CAP,
  strainBand,
  overStrainLimit,
  type SheetSpec,
} from "./fold-strain.js";
import { FOLD_PENALTY_FRAC, TAPE_MM, bridgeSpanFor } from "./tape-width.js";
import {
  add,
  cross,
  crossesAny,
  intersection,
  meetsAny,
  segPointDist,
  len,
  ptKey,
  scale,
  segsCross,
  sub,
  unit,
} from "./trace-geometry.js";

const OCCUPIED_TOLL = 500;

/** Crossing points along a shared edge, symmetric and away from the chip at the midpoint */
const EDGE_CROSSINGS = [1 / 4, 3 / 4];

const SHARED_TOLL = 2;
/** Band weight in the packed heap priority. Far above any path cost so band sorts first. */
const BAND_STRIDE = 1e12;


const OWN_TAPE_DISCOUNT = 0.2;

/** How much nearer (squared) an earlier pad must be before a branch leaves it. Below 1. */

export const TERMINAL_TOLL = 400;



/**
 * Zero-width cuts: faces touching along an edge that is not a shared hinge. Containment cannot see them.
 * A hinge shares vertex indices, a seam is two coincident edges with different indices.
 */
export function seamsOf(faces: FlatFace[]): [Vec2, Vec2][] {
  const hit = SEAM_CACHE.get(faces);
  if (hit) return hit;
  const at = (p: Vec2): string => `${Math.round(p.x * 1e6)}_${Math.round(p.y * 1e6)}`;
  const byLine = new Map<string, { idx: string; seg: [Vec2, Vec2] }[]>();
  for (const f of faces) {
    const n = f.poly.length;
    for (let i = 0; i < n; i++) {
      const pa = f.poly[i]!, pb = f.poly[(i + 1) % n]!;
      const va = f.verts[i], vb = f.verts[(i + 1) % n];
      const ka = at(pa), kb = at(pb);
      const line = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
      const idx = va == null || vb == null ? "?" : String(Math.min(va, vb)) + "_" + String(Math.max(va, vb));
      const list = byLine.get(line) ?? [];
      list.push({ idx, seg: [pa, pb] });
      byLine.set(line, list);
    }
  }
  const out: [Vec2, Vec2][] = [];
  for (const list of byLine.values()) {
    if (list.length < 2) continue;
    const names = new Set(list.map((e) => e.idx));
    if (names.size > 1) out.push(list[0]!.seg); // same line, different vertices: a cut, not a hinge
  }
  SEAM_CACHE.set(faces, out);
  return out;
}

/** Cached per pattern. flatFaces returns a fresh array, so identity is a safe key. */
const SEAM_CACHE = new WeakMap<FlatFace[], [Vec2, Vec2][]>();

/** Point where a strip from a to b spans an unopened cut, or null. Used by wire-rules.ts. */
export function seamCrossing(faces: FlatFace[], a: Vec2, b: Vec2): Vec2 | null {
  for (const [p, q] of seamsOf(faces)) {
    if (!segsCross(a, b, p, q)) continue;
    // proper crossings are never parallel, seam midpoint fallback so it never reads as no crossing
    return intersection(a, b, p, q) ?? { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 };
  }
  return null;
}

/** Does a strip from a to b cross a cut. See seamCrossing. */
export function crossesSeam(faces: FlatFace[], a: Vec2, b: Vec2): boolean {
  return seamCrossing(faces, a, b) !== null;
}

/**
 * Whether tape a-b lies on the material, or bridges an opening up to `bridgeW`. Never across a seam.
 * Strict by default for router legs. Hand wires get the bridge allowance via wire-rules.ts.
 */
export function tapeOnBody(faces: FlatFace[], tapeW: number, a: Vec2, b: Vec2, bridgeW = 0): boolean {
  // check seams first, sampling cannot see a zero-width cut
  if (crossesSeam(faces, a, b)) return false;
  return tapeOffBodyAt(faces, tapeW, a, b, bridgeW) === null;
}

/** First point where strip a-b leaves the material for over `bridgeW`, or null. Checks both edges. */
export function tapeOffBodyAt(faces: FlatFace[], tapeW: number, a: Vec2, b: Vec2, bridgeW = 0): Vec2 | null {
  const L = Math.hypot(b.x - a.x, b.y - a.y);
  const half = tapeW * 0.5;
  const nx = L < 1e-12 ? 0 : (-(b.y - a.y) / L) * half;
  const ny = L < 1e-12 ? 0 : ((b.x - a.x) / L) * half;
  const steps = Math.max(9, Math.ceil(L / half));
  if (!(bridgeW > 0)) {
    // strict: first sample with nothing under the centreline or either edge, centre catches narrow slits
    for (let k = 0; k <= steps; k++) {
      const u = k / steps;
      const m = { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
      if (pointInFace(faces, m) < 0) return m;
      if (pointInFace(faces, { x: m.x + nx, y: m.y + ny }) < 0) return m;
      if (pointInFace(faces, { x: m.x - nx, y: m.y - ny }) < 0) return m;
    }
    return null;
  }
  const coarse = L / steps;
  for (const [ox, oy] of [[0, 0], [nx, ny], [-nx, -ny]] as const) {
    const p = { x: a.x + ox, y: a.y + oy }, q = { x: b.x + ox, y: b.y + oy };
    const off = offBodyRun(faces, p, q, coarse, bridgeW, true);
    if (off) return { x: off.x - ox, y: off.y - oy }; // reported on the centreline, where the author drew it
  }
  return null;
}

/**
 * First point on ab off the material for longer than `allow`, or null. Coarse samples, fine walk only
 * around holes. With `ends`, a run reaching a segment end is always refused.
 */
export function offBodyRun(
  faces: FlatFace[], a: Vec2, b: Vec2, coarse: number, allow: number, ends: boolean,
): Vec2 | null {
  const L = Math.hypot(b.x - a.x, b.y - a.y);
  const at = (t: number): Vec2 => (L < 1e-12 ? a : { x: a.x + ((b.x - a.x) * t) / L, y: a.y + ((b.y - a.y) * t) / L });
  const off = (t: number): boolean => pointInFace(faces, at(t)) < 0;
  if (L < 1e-12) return ends && off(0) ? a : null;
  const step = Math.min(coarse, L);
  const fine = Math.min(Math.max((allow > 0 ? allow : step) / 16, L * 1e-9), L / 8);
  const first = ends ? 0 : step, last = ends ? L : L - step;
  for (let t = first; t <= last + 1e-9 * L; t += step) {
    if (!off(t)) continue;
    // walk the run out until it lands or exceeds the allowance
    let lo = t, hi = t;
    while (lo - fine >= 0 && off(lo - fine)) {
      lo -= fine;
      if (hi - lo > allow) return at(t);
    }
    while (hi + fine <= L && off(hi + fine)) {
      hi += fine;
      if (hi - lo > allow) return at(t);
    }
    const reachesEnd = lo - fine < 0 || hi + fine > L;
    if (ends && reachesEnd) return at(t);
    // resume sampling past the run
    t = hi + fine - step;
  }
  return null;
}


class MinHeap {
  private readonly keys: string[] = [];
  private readonly cost: number[] = [];

  push(key: string, c: number): void {
    this.keys.push(key);
    this.cost.push(c);
    let i = this.keys.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.cost[p]! <= this.cost[i]!) break;
      this.swap(i, p);
      i = p;
    }
  }

  pop(): string | null {
    if (!this.keys.length) return null;
    const top = this.keys[0]!;
    const lastKey = this.keys.pop()!;
    const lastCost = this.cost.pop()!;
    if (this.keys.length) {
      this.keys[0] = lastKey;
      this.cost[0] = lastCost;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < this.keys.length && this.cost[l]! < this.cost[m]!) m = l;
        if (r < this.keys.length && this.cost[r]! < this.cost[m]!) m = r;
        if (m === i) break;
        this.swap(i, m);
        i = m;
      }
    }
    return top;
  }

  private swap(a: number, b: number): void {
    [this.keys[a], this.keys[b]] = [this.keys[b]!, this.keys[a]!];
    [this.cost[a], this.cost[b]] = [this.cost[b]!, this.cost[a]!];
  }
}

/** Unordered key for a chord between two midpoints */
export function chordKey(a: Vec2, b: Vec2): string {
  const ka = ptKey(a), kb = ptKey(b);
  return ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
}

/** Does a chord between two boundary points stay on the face. Sampled to catch concave faces. */
function chordInside(f: FlatFace, a: Vec2, b: Vec2, faces: FlatFace[], tapeW: number): boolean {
  // no chord across a cut, even when its lips still line up, see seamsOf
  if (crossesSeam(faces, a, b)) return false;
  const L = Math.hypot(b.x - a.x, b.y - a.y);
  const half = tapeW * 0.5;
  const nx = L < 1e-12 ? 0 : (-(b.y - a.y) / L) * half;
  const ny = L < 1e-12 ? 0 : ((b.x - a.x) / L) * half;
  // sample by tape width so long chords cannot skip off the material between samples
  const steps = Math.max(8, Math.ceil(L / half));
  for (let k = 1; k < steps; k++) {
    const u = k / steps;
    const m = { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
    if (!pointInPolyLocal(f.poly, m)) return false;
    // strip edges may cross into a neighbour tile but not off the material, chords never bridge
    if (pointInFace(faces, { x: m.x + nx, y: m.y + ny }) < 0) return false;
    if (pointInFace(faces, { x: m.x - nx, y: m.y - ny }) < 0) return false;
  }
  return true;
}

/** Even-odd point in polygon, independent of face indices */
function pointInPolyLocal(poly: Vec2[], p: Vec2): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]!, b = poly[j]!;
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

/** Faces reachable from `start` over the material, walked node to node with the search's own moves. */
export function reachableFaces(
  c: Corridor,
  start: number,
  origin: Vec2 | null = null,
  legOk: ((a: Vec2, b: Vec2) => boolean) | null = null,
): Set<number> {
  const seen = new Set<number>([start]);
  const visited = new Set<string>();
  const queue: string[] = [];
  const visit = (k: string): void => {
    // refused nodes block passage, must match searchCorridor or an LED shows as wired with no copper
    if (visited.has(k) || c.refused.has(k)) return;
    visited.add(k);
    queue.push(k);
    for (const f of c.faceOf.get(k) ?? []) seen.add(f);
  };
  for (const m of c.mids.get(start) ?? []) {
    if (origin && legOk && !legOk(origin, m)) continue;
    visit(ptKey(m));
  }
  while (queue.length) {
    const at = queue.shift()!;
    const here = c.point.get(at)!;
    for (const f of c.faceOf.get(at) ?? []) {
      const ok = c.chords.get(f);
      for (const m of c.mids.get(f) ?? []) {
        if (ok && !ok.has(chordKey(here, m))) continue;
        visit(ptKey(m));
      }
    }
    // plus tiles across any cut this node bridges
    for (const b of c.bridges.get(at) ?? []) visit(b.to);
  }
  return seen;
}

/** Move waypoints on occupied hinges to the nearer end corner when that clears the chip. */

const edgeKeyOf = (a: number, b: number): string => (a < b ? `${a}_${b}` : `${b}_${a}`);

/**
 * Cost of one crossing of this hinge as a fraction of the full crease price, from crease strain.
 * Cuts pay full (currently unreachable). No fold angle: mountain pays full, others free.
 */
/**
 * Whether copper may not cross this hinge, see SheetSpec.strainLimit.
 * Cuts always refused. Creases with no recorded angle never refused.
 */
function creaseRefused(g: GapEdge, tapeW: number, tapeMm: number, sheet: SheetSpec): boolean {
  if (sheet.strainLimit == null) return false;
  if (g.dihedral == null) return false;
  const hingeMm = measuredHingeMm(g, tapeW, tapeMm);
  if (hingeMm == null) return false; // no bending member stated: no strain to be over the limit
  return overStrainLimit(hingeMm, g.dihedral, sheet);
}

/**
 * Bend zone width in mm for this crossing, or null if unknown. Measured on printed builds from the
 * cut gap. Vinyl is scored, so no width, and it falls back to mountain full price, else free.
 */
function measuredHingeMm(g: GapEdge, tapeW: number, tapeMm: number): number | null {
  const mmPerUnit = tapeW > 0 ? tapeMm / tapeW : 0;
  const w = Math.hypot(g.legB.x - g.legA.x, g.legB.y - g.legA.y) * mmPerUnit;
  return w > 0 ? w : null;
}

function creaseBand(
  g: GapEdge,
  tapeW: number,
  tapeMm: number,
  sheet: SheetSpec,
  cap: number,
): number {
  // a cut is severed material, always the top band
  if (g.assignment === "C") return cap;
  const hingeMm = g.dihedral == null ? null : measuredHingeMm(g, tapeW, tapeMm);
  // no fold angle or no measured hinge: fall back to the M/V classification
  if (hingeMm == null) return g.assignment === "M" ? cap : 0;
  return strainBand(hingeMm, g.dihedral!, sheet, undefined, cap);
}

/** Largest tensile strain on any crease in the pattern, for traceformCreaseFraction. */
function patternEpsMax(gaps: GapEdge[], tapeW: number, tapeMm: number, sheet: SheetSpec): number {
  let max = 0;
  for (const g of gaps) {
    if (g.dihedral == null) continue;
    const hingeMm = measuredHingeMm(g, tapeW, tapeMm);
    if (hingeMm == null) continue; // nothing measurable to grade against -- see `measuredHingeMm`
    const eps = foldStrain(hingeMm, g.dihedral, sheet);
    if (eps > max) max = eps;
  }
  return max;
}

/** With `epsMax > 0` grade creases against the worst one, else clip at fatigue. Closure is full price. */
function creaseFraction(
  g: GapEdge, tapeW: number, tapeMm: number, sheet: SheetSpec, epsMax = 0,
): number {
  if (g.assignment === "C") return 1;
  const hingeMm = g.dihedral == null ? null : measuredHingeMm(g, tapeW, tapeMm);
  if (hingeMm == null) return g.assignment === "M" ? 1 : 0;
  if (epsMax > 0) {
    return traceformCreaseFraction(hingeMm, g.dihedral!, epsMax, sheet);
  }
  return creaseCostFraction(hingeMm, g.dihedral!, sheet);
}

/** Travel network over edge midpoints, with chords across each face so a second net has other routes. */
export function buildCorridor(
  faces: FlatFace[],
  gaps: GapEdge[],
  foldPenalty: number,
  tapeW: number,
  sheet: SheetSpec = DEFAULT_SHEET,
  /** Tape width in mm, only used to get the hinge width in mm for crease strain */
  tapeMm: number = TAPE_MM,
  /** Cap for crease severity bands minimised before cost (see strainBand). 0 turns bands off. On by default. */
  bandCap: number = STRAIN_BAND_CAP,
  /** Grade crease prices against the worst crossing. Clipping saturates within a few degrees. */
  graded: boolean = true,
): Corridor {
  const epsMax = graded ? patternEpsMax(gaps, tapeW, tapeMm, sheet) : 0;
  const mids = new Map<number, Vec2[]>();
  const faceOf = new Map<string, number[]>();
  const point = new Map<string, Vec2>();
  const cost = new Map<string, number>();
  const band = new Map<string, number>();

  // Crossing penalties from Nakaya et al., "4D Leaf Circuits" (SCF '25), Algorithm 1.
  // Traces over mountain folds and valleys past 170° fail early. Cuts are added since tape there spans a hole.
  const penaltyOf = new Map<string, number>();
  const bandOf = new Map<string, number>();
  const refusedEdges = new Set<string>();
  for (const g of gaps) {
    const price = foldPenalty * creaseFraction(g, tapeW, tapeMm, sheet, epsMax);
    if (price > 0) penaltyOf.set(edgeKeyOf(g.verts[0], g.verts[1]), price);
    if (bandCap > 0) {
      const b = creaseBand(g, tapeW, tapeMm, sheet, bandCap);
      if (b > 0) bandOf.set(edgeKeyOf(g.verts[0], g.verts[1]), b);
    }
    if (creaseRefused(g, tapeW, tapeMm, sheet)) refusedEdges.add(edgeKeyOf(g.verts[0], g.verts[1]));
  }
  const refused = new Set<string>();
  const gapKeys = new Set(gaps.map((g) => ptKey(g.point)));
  const bridgeW = bridgeSpanFor(tapeW, tapeMm);

  // faces per edge: 1 is a lip or boundary, 2 a hinge
  const facesOn = new Map<string, number>();
  for (const f of faces) {
    const n = f.verts.length;
    for (let k = 0; k < n; k++) {
      const key = edgeKeyOf(f.verts[k]!, f.verts[(k + 1) % n]!);
      facesOn.set(key, (facesOn.get(key) ?? 0) + 1);
    }
  }

  faces.forEach((f, fi) => {
    const list: Vec2[] = [];
    const n = f.verts.length;
    for (let k = 0; k < n; k++) {
      // measure from the lower vertex id so both faces compute identical crossing points
      const va = f.verts[k]!, vb = f.verts[(k + 1) % n]!;
      const fwd = va <= vb;
      const pa = fwd ? f.poly[k]! : f.poly[(k + 1) % n]!;
      const pb = fwd ? f.poly[(k + 1) % n]! : f.poly[k]!;
      // two crossing points per edge so the nets need not meet at every tile boundary
      for (const u of EDGE_CROSSINGS) {
        const m = { x: pa.x + (pb.x - pa.x) * u, y: pa.y + (pb.y - pa.y) * u };
        const key = ptKey(m);
        list.push(m);
        point.set(key, m);
        const owners = faceOf.get(key) ?? [];
        if (!owners.includes(fi)) owners.push(fi);
        faceOf.set(key, owners);
        const pen = penaltyOf.get(edgeKeyOf(va, vb));
        if (pen) cost.set(key, pen);
        const b = bandOf.get(edgeKeyOf(va, vb));
        if (b) band.set(key, b);
        if (refusedEdges.has(edgeKeyOf(va, vb))) refused.add(key);
      }
    }
    mids.set(fi, list);
  });

  // bridges over cuts under bridgeW (5mm), a last resort at BRIDGE_TOLL_DIAGS and top band
  const bridges = new Map<string, CorridorBridge[]>();
  if (bridgeW > 0) {
    const toll = BRIDGE_TOLL_DIAGS * bboxDiag(faces);
    const lips: { face: number; a: Vec2; b: Vec2 }[] = [];
    faces.forEach((f, fi) => {
      const n = f.verts.length;
      for (let k = 0; k < n; k++) {
        if (facesOn.get(edgeKeyOf(f.verts[k]!, f.verts[(k + 1) % n]!)) !== 1) continue;
        lips.push({ face: fi, a: f.poly[k]!, b: f.poly[(k + 1) % n]! });
      }
    });
    const addNode = (fi: number, p: Vec2): string => {
      const key = ptKey(p);
      if (!point.has(key)) {
        point.set(key, p);
        mids.get(fi)!.push(p);
      }
      const owners = faceOf.get(key) ?? [];
      if (!owners.includes(fi)) owners.push(fi);
      faceOf.set(key, owners);
      return key;
    };
    const link = (from: string, to: string): void => {
      const list = bridges.get(from) ?? [];
      if (!list.some((l) => l.to === to)) list.push({ to, price: toll, band: bandCap > 0 ? bandCap : 0 });
      bridges.set(from, list);
    };
    for (let i = 0; i < lips.length; i++) {
      for (let j = i + 1; j < lips.length; j++) {
        const A = lips[i]!, B = lips[j]!;
        if (A.face === B.face) continue;
        for (const [u, v] of bridgeSpans(A, B, bridgeW, faces)) {
          // nudge inside each tile so point-in-face doesn't land on the boundary
          const ka = addNode(A.face, nudgeInto(u, faces[A.face]!));
          const kb = addNode(B.face, nudgeInto(v, faces[B.face]!));
          link(ka, kb);
          link(kb, ka);
        }
      }
    }
  }

  // keep only chords that stay on the tile, concave faces have some that leave it
  const chords = new Map<number, Set<string>>();
  faces.forEach((f, fi) => {
    const list = mids.get(fi) ?? [];
    const ok = new Set<string>();
    for (let a = 0; a < list.length; a++) {
      for (let b = a + 1; b < list.length; b++) {
        if (chordInside(f, list[a]!, list[b]!, faces, tapeW)) {
          ok.add(chordKey(list[a]!, list[b]!));
        }
      }
    }
    chords.set(fi, ok);
  });
  // gap midpoints should already be edge midpoints, drop any that are not
  for (const key of gapKeys) {
    if (!point.has(key)) continue;
  }
  return { mids, faceOf, point, chords, cost, band, refused, bridges };
}

/** Lip scan samples for finding the stretch in reach of the other lip. */
const LIP_SAMPLES = 32;

/** Bridge hop cost in pattern diagonals. Well above crease prices, below BAND_STRIDE. Not calibrated. */
const BRIDGE_TOLL_DIAGS = 20;

/** Pattern bounding-box diagonal. Copy of patternDiag to avoid an import cycle. */
function bboxDiag(faces: FlatFace[]): number {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const f of faces) for (const p of f.poly) {
    if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y;
  }
  return Number.isFinite(minX) ? Math.hypot(maxX - minX, maxY - minY) : 0;
}

/**
 * Point pairs, one per lip, at most `bridgeW` apart with only air between. Quarter points of the
 * reachable stretch. Drops corner-only contacts, touching points, and pairs with material between.
 */
function bridgeSpans(
  A: { a: Vec2; b: Vec2 }, B: { a: Vec2; b: Vec2 }, bridgeW: number, faces: FlatFace[],
): [Vec2, Vec2][] {
  const L = len(sub(A.b, A.a));
  if (L < 1e-12) return [];
  // The first stretch of A within reach of B, as a parameter range along A.
  let lo = -1, hi = -1;
  for (let k = 0; k <= LIP_SAMPLES; k++) {
    const t = k / LIP_SAMPLES;
    const p = add(A.a, scale(sub(A.b, A.a), t));
    const near = segPointDist(B.a, B.b, p) <= bridgeW;
    if (near && lo < 0) lo = t;
    if (near) hi = t;
    else if (lo >= 0) break;
  }
  if (lo < 0) return [];
  const out: [Vec2, Vec2][] = [];
  for (const q of EDGE_CROSSINGS) {
    const p = add(A.a, scale(sub(A.b, A.a), lo + (hi - lo) * q));
    const foot = footOnSeg(p, B.a, B.b);
    if (!foot) continue; // its perpendicular misses B: a corner contact or a lip that has swung past
    const span = len(sub(foot, p));
    if (span <= 1e-9 * L || span > bridgeW) continue;
    const mid = scale(add(p, foot), 0.5);
    if (pointInFace(faces, mid) >= 0) continue; // material between the lips: not a hole
    out.push([p, foot]);
  }
  return out;
}

/** Foot of the perpendicular from `p` onto ab, or null if outside the segment. */
function footOnSeg(p: Vec2, a: Vec2, b: Vec2): Vec2 | null {
  const d = sub(b, a);
  const l2 = d.x * d.x + d.y * d.y;
  if (l2 < 1e-24) return null;
  const t = ((p.x - a.x) * d.x + (p.y - a.y) * d.y) / l2;
  if (t <= 1e-9 || t >= 1 - 1e-9) return null;
  return add(a, scale(d, t));
}

/** Nudge `p` toward the face centroid so it's inside, off the boundary. */
function nudgeInto(p: Vec2, f: FlatFace): Vec2 {
  const toC = sub(f.centroid, p);
  const d = len(toC);
  if (d < 1e-12) return p;
  return add(p, scale(unit(toC), d * 1e-6));
}

/** Waypoints from tile from to tile to, pads excluded. taken makes waypoints the other net used dearer. */
export function corridorPath(
  c: Corridor,
  from: number,
  to: number,
  blocked: Set<string>,
  taken: Map<string, number>,
  forbid: { at: Vec2; r: number } | null,
  origin: Vec2 | null,
  legOk: ((a: Vec2, b: Vec2) => boolean) | null,
  mine: Set<string> | null,
  theirs: Vec2[][] | null,
): Vec2[] {
  // Try with terminal-sweeping chords forbidden first, fall back to tolled search if no route.
  if (forbid || theirs?.length) {
    const strict = searchCorridor(c, from, to, blocked, taken, forbid, true, origin, legOk, mine, theirs);
    if (strict.length) return strict;
  }
  return searchCorridor(c, from, to, blocked, taken, forbid, false, origin, legOk, mine, theirs);
}

export function searchCorridor(
  c: Corridor,
  from: number,
  to: number,
  blocked: Set<string>,
  taken: Map<string, number>,
  forbid: { at: Vec2; r: number } | null,
  strict: boolean,
  origin: Vec2 | null,
  legOk: ((a: Vec2, b: Vec2) => boolean) | null,
  mine: Set<string> | null,
  theirs: Vec2[][] | null,
): Vec2[] {
  if (from === to) return [];
  const starts = (c.mids.get(from) ?? []).filter((m) => !c.refused.has(ptKey(m)));
  const goal = new Set((c.mids.get(to) ?? []).map(ptKey).filter((k) => !c.refused.has(k)));
  if (!starts.length || !goal.size) return [];

  const cost = (key: string, step: number): number => {
    // Own tape is discounted so branches merge into the trunk. A discount, since negative weights break Dijkstra.
    const own = mine?.has(key) ? OWN_TAPE_DISCOUNT : 1;
    // fold penalty is a fixed price per crease
    const fold = c.cost.get(key) ?? 0;
    const chip = blocked.has(key) ? OCCUPIED_TOLL : 1;
    const shared = 1 + (taken.get(key) ?? 0) * SHARED_TOLL;
    return step * chip * shared * own + fold;
  };

  // bottleneck order: worst crease band first, then cost, packed via BAND_STRIDE
  const banded = c.band.size > 0;
  const bandAt = (key: string): number => (banded ? (c.band.get(key) ?? 0) : 0);
  const pack = (worst: number, run: number): number => worst * BAND_STRIDE + run;

  const dist = new Map<string, number>();
  const worstOf = new Map<string, number>();
  const prev = new Map<string, string>();
  const seen = new Set<string>();
  const heap = new MinHeap();
  for (const m of starts) {
    // the origin leg is not a chord, check it stays on the material
    if (origin && legOk && !legOk(origin, m)) continue;
    // first leg is checked against the other net's tape like a chord
    const cuts = origin && theirs ? (strict ? meetsAny(origin, m, theirs) : crossesAny(origin, m, theirs)) : false;
    // and against the other net's terminal
    const sweeps = origin && forbid ? segPointDist(origin, m, forbid.at) < forbid.r : false;
    if ((cuts || sweeps) && strict) continue;
    const k = ptKey(m);
    // price from the actual start so the first leg is not free
    const d = cost(k, origin ? Math.sqrt(dist2(origin, m)) : 0) * (cuts || sweeps ? TERMINAL_TOLL : 1);
    const w = bandAt(k);
    if (pack(w, d) < pack(worstOf.get(k) ?? Infinity, dist.get(k) ?? Infinity)) {
      dist.set(k, d);
      worstOf.set(k, w);
      heap.push(k, pack(w, d));
    }
  }

  let end: string | null = null;
  while (true) {
    // binary heap, a linear scan was too slow inside the polarity descent
    const top = heap.pop();
    if (!top) break;
    const at: string | null = top;
    if (seen.has(at)) continue;
    const best = dist.get(at)!;
    const worst = worstOf.get(at) ?? 0;
    if (goal.has(at)) { end = at; break; }
    seen.add(at);
    const here = c.point.get(at)!;
    // neighbours: other midpoints of every face this one belongs to
    for (const f of c.faceOf.get(at) ?? []) {
      const ok = c.chords.get(f);
      for (const m of c.mids.get(f) ?? []) {
        const k = ptKey(m);
        // settled nodes are final, skip before the costly chord checks
        if (k === at || seen.has(k)) continue;
        if (c.refused.has(k)) continue; // crease would crack the trace, see strainLimit
        if (ok && !ok.has(chordKey(here, m))) continue; // that chord would leave the tile
        // a chord can pass near the terminal with both ends clear, so measure the chord
        const sweeps = forbid ? segPointDist(here, m, forbid.at) < forbid.r : false;
        if (sweeps && strict) continue;
        // strict pass refuses touching the other net, fallback only tolls crossings so walled pads stay reachable
        const cuts = theirs ? (strict ? meetsAny(here, m, theirs) : crossesAny(here, m, theirs)) : false;
        if (cuts && strict) continue;
        const w = best + cost(k, Math.sqrt(dist2(here, m))) * (sweeps || cuts ? TERMINAL_TOLL : 1);
        const nextWorst = Math.max(worst, bandAt(k));
        if (pack(nextWorst, w) < pack(worstOf.get(k) ?? Infinity, dist.get(k) ?? Infinity)) {
          dist.set(k, w);
          worstOf.set(k, nextWorst);
          prev.set(k, at);
          heap.push(k, pack(nextWorst, w));
        }
      }
    }
    // across a bridgeable cut from this lip node, priced and banded as a cut
    for (const b of c.bridges.get(at) ?? []) {
      const k = b.to;
      const m = c.point.get(k);
      if (!m || seen.has(k) || c.refused.has(k)) continue;
      const cuts = theirs ? (strict ? meetsAny(here, m, theirs) : crossesAny(here, m, theirs)) : false;
      if (cuts && strict) continue;
      const w = best + cost(k, Math.sqrt(dist2(here, m))) * (cuts ? TERMINAL_TOLL : 1) + b.price;
      const nextWorst = Math.max(worst, banded ? b.band : 0);
      if (pack(nextWorst, w) < pack(worstOf.get(k) ?? Infinity, dist.get(k) ?? Infinity)) {
        dist.set(k, w);
        worstOf.set(k, nextWorst);
        prev.set(k, at);
        heap.push(k, pack(nextWorst, w));
      }
    }
  }
  if (!end) return [];
  const out: Vec2[] = [];
  let cur: string | undefined = end;
  while (cur) {
    out.push(c.point.get(cur)!);
    cur = prev.get(cur);
  }
  out.reverse();
  return out;
}

/** Greedy nearest-neighbour visiting order, starting from the battery. */
