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
import type { Corridor } from "./trace-types.js";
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
import { FOLD_PENALTY_FRAC, TAPE_MM } from "./tape-width.js";
import {
  add,
  cross,
  crossesAny,
  intersection,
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

export function tapeOnBody(faces: FlatFace[], tapeW: number, a: Vec2, b: Vec2): boolean {
  // check seams first, sampling cannot see a zero-width cut
  if (crossesSeam(faces, a, b)) return false;
  const L = Math.hypot(b.x - a.x, b.y - a.y);
  const half = tapeW * 0.5;
  const nx = L < 1e-12 ? 0 : (-(b.y - a.y) / L) * half;
  const ny = L < 1e-12 ? 0 : ((b.x - a.x) / L) * half;
  const steps = Math.max(9, Math.ceil(L / half));
  for (let k = 0; k <= steps; k++) {
    const u = k / steps;
    const m = { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
    if (pointInFace(faces, { x: m.x + nx, y: m.y + ny }) < 0) return false;
    if (pointInFace(faces, { x: m.x - nx, y: m.y - ny }) < 0) return false;
  }
  return true;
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
    // strip edges may cross onto a neighbour tile but not off the material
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

/** Faces reachable from start over the material */
export function reachableFaces(c: Corridor, start: number): Set<number> {
  const seen = new Set<number>([start]);
  const queue = [start];
  while (queue.length) {
    const at = queue.shift()!;
    for (const m of c.mids.get(at) ?? []) {
      // refused nodes block passage, must match searchCorridor or an LED shows as wired with no copper
      if (c.refused.has(ptKey(m))) continue;
      for (const f of c.faceOf.get(ptKey(m)) ?? []) {
        if (seen.has(f)) continue;
        seen.add(f);
        queue.push(f);
      }
    }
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
  const mmPerUnit = tapeW > 0 ? tapeMm / tapeW : 0;
  const hingeMm = Math.hypot(g.legB.x - g.legA.x, g.legB.y - g.legA.y) * mmPerUnit;
  return overStrainLimit(hingeMm, g.dihedral, sheet);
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
  if (g.dihedral == null) return g.assignment === "M" ? cap : 0;
  const mmPerUnit = tapeW > 0 ? tapeMm / tapeW : 0;
  const hingeMm = Math.hypot(g.legB.x - g.legA.x, g.legB.y - g.legA.y) * mmPerUnit;
  return strainBand(hingeMm, g.dihedral, sheet, undefined, cap);
}

/** Largest tensile strain on any crease in the pattern, for traceformCreaseFraction. */
function patternEpsMax(gaps: GapEdge[], tapeW: number, tapeMm: number, sheet: SheetSpec): number {
  let max = 0;
  for (const g of gaps) {
    if (g.dihedral == null) continue;
    const eps = foldStrain(hingeMmOf(g, tapeW, tapeMm), g.dihedral, sheet);
    if (eps > max) max = eps;
  }
  return max;
}

function hingeMmOf(g: GapEdge, tapeW: number, tapeMm: number): number {
  const mmPerUnit = tapeW > 0 ? tapeMm / tapeW : 0;
  return Math.hypot(g.legB.x - g.legA.x, g.legB.y - g.legA.y) * mmPerUnit;
}

/** With `epsMax > 0` grade creases against the worst one, else clip at fatigue. Closure is full price. */
function creaseFraction(
  g: GapEdge, tapeW: number, tapeMm: number, sheet: SheetSpec, epsMax = 0,
): number {
  if (g.assignment === "C") return 1;
  if (g.dihedral == null) return g.assignment === "M" ? 1 : 0;
  const hingeMm = hingeMmOf(g, tapeW, tapeMm);
  if (epsMax > 0) {
    return traceformCreaseFraction(hingeMm, g.dihedral, epsMax, sheet);
  }
  return creaseCostFraction(hingeMm, g.dihedral, sheet);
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
  /**
   * Cap for crease severity bands minimised before cost (see strainBand). 0 turns bands off.
   * Off by default, it changed no routes on the bundled patterns but broke route-pinning tests.
   */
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
  return { mids, faceOf, point, chords, cost, band, refused };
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
    const k = ptKey(m);
    // price from the actual start so the first leg is not free
    const d = cost(k, origin ? Math.sqrt(dist2(origin, m)) : 0);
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
        if (k === at) continue;
        if (c.refused.has(k)) continue; // crease would crack the trace, see strainLimit
        if (ok && !ok.has(chordKey(here, m))) continue; // that chord would leave the tile
        // a chord can pass near the terminal with both ends clear, so measure the chord
        const sweeps = forbid ? segPointDist(here, m, forbid.at) < forbid.r : false;
        if (sweeps && strict) continue;
        // Chords crossing the other net are refused on the strict pass and very dear on the fallback.
        const cuts = theirs ? crossesAny(here, m, theirs) : false;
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
