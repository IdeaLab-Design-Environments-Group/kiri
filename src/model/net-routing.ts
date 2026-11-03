/**
 * Netlist router: each net is a tree over the corridor graph, routed one at a time, hardest first.
 * Used nodes only get a toll, so the clearOf gate alone prevents shorts. Unroutable nets are reported.
 */
import type { FlatFace, GapEdge, Vec2 } from "./electronics.js";
import { pointInFace } from "./electronics.js";
// import from the owning modules, the router imports this file
import { FOLD_PENALTY_FRAC, TAPE_MM, bridgeSpanFor, weedGapFor } from "./tape-width.js";
import { STRAIN_BAND_CAP } from "./fold-strain.js";
import { buildCorridor, crossesSeam, searchCorridor } from "./corridor.js";
import { patternDiag, ptKey } from "./trace-geometry.js";
import { narrowedTo } from "./pad-landing.js";
import type { Corridor, PadField, Trace2D } from "./trace-types.js";
import { DEFAULT_SHEET, minWebMm, type SheetSpec } from "./fold-strain.js";
import type { NetPoint, PadObstacle, ResolvedNet } from "./netlist.js";
import { foreignPads, nearestOn, nearLeg, padCapAt, padHitBy, type ForeignPad } from "./pad-clearance.js";

/** Result for one net */
export interface RoutedNet {
  id: string;
  name: string;
  /** Copper laid. Empty if unroutable. */
  traces: Trace2D[];
  /** Indices into points of unreached terminals. Partial routes are kept. */
  stranded: number[];
  /** User-facing reason when anything is stranded */
  why?: string;
  /** Tap onto the same-id bus rail. Kept out of stranded since a failed tap strands no pad. */
  railTap: "none" | "laid" | "failed";
  /**
   * Ratsnest lines for connections that were not made, absent when the net routed whole.
   * Computed here since stranded indexes ResolvedNet.points, which the view lacks.
   */
  ratsnest?: [Vec2, Vec2][];
}

export interface NetRouting {
  nets: RoutedNet[];
  /** All nets' copper, flattened for cut files and canvas */
  traces: Trace2D[];
  /** Number of orderings tried. Diagnostic for the rip-up search. */
  orders: number;
}

/** Rotations of the hardest-first order to try */
const MAX_ORDERS = 4;

/** Extra orders the rip-up search may request. Cheap when routing succeeds, and blame names the blocker. */
const RIPUP_TRIES = 6;

/** Face under a terminal, -1 if the pad is off every face */
function faceOfPoint(faces: FlatFace[], p: Vec2): number {
  return pointInFace(faces, p);
}

/** Minimum spanning tree over straight-line distance, approximating corridor cost */
function spanningEdges(points: NetPoint[], root = 0): [number, number][] {
  const inTree = [root];
  const out: [number, number][] = [];
  const rest = points.map((_, i) => i).filter((i) => i !== root);
  while (rest.length) {
    let best = Infinity, bi = 0, bj = 0;
    for (const i of inTree) {
      for (let k = 0; k < rest.length; k++) {
        const j = rest[k]!;
        const d = Math.hypot(points[i]!.at.x - points[j]!.at.x, points[i]!.at.y - points[j]!.at.y);
        if (d < best) { best = d; bi = i; bj = k; }
      }
    }
    const j = rest.splice(bj, 1)[0]!;
    out.push([bi, j]);
    inTree.push(j);
  }
  return out;
}

/** True if leg a-b stays at least min from every line. Clearance, since non-crossing runs can still touch. */
function clearOf(
  a: Vec2, b: Vec2, lines: Laid[], weed: number, wa: number, wb: number, full: number,
): boolean {
  return hitBy(a, b, lines, weed, wa, wb, full) === null;
}

/** Copper on the sheet and its net. null for the bus and hand wires, which can't be blamed. */
interface Laid {
  net: string | null;
  pts: Vec2[];
  /** Width at each point, aligned with pts. Absent means full tape width. */
  widths?: number[];
  /** Rail id when this run is a bus rail. net stays null (no blame), but a same-id net may tap it. */
  rail?: string;
}

/** Net whose copper leg a-b comes too close to, or null if clear. Used to reorder. */
function blamedFor(
  a: Vec2, b: Vec2, lines: Laid[], weed: number, wa: number, wb: number, full: number,
): string | null {
  return hitBy(a, b, lines, weed, wa, wb, full)?.net ?? null;
}

/**
 * The run leg a-b comes too close to, or null if clear.
 * Kept apart from blamedFor, whose null also meant a hit on unblamable copper and let it through.
 */
function hitBy(
  a: Vec2, b: Vec2, lines: Laid[], weed: number,
  /** Probe leg widths at each end, see widthAt */
  wa: number, wb: number,
  /** Full tape width, for runs without widths */
  full: number,
): Laid | null {
  const x0 = Math.min(a.x, b.x), x1 = Math.max(a.x, b.x), y0 = Math.min(a.y, b.y), y1 = Math.max(a.y, b.y);
  for (const line of lines) {
    for (let i = 1; i < line.pts.length; i++) {
      const p = line.pts[i - 1]!, q = line.pts[i]!;
      // bbox gap first: too far even at either run's widest means no hit
      const theirsMax = Math.max(widthAt(line.widths, i, 0, full), widthAt(line.widths, i, 1, full));
      const boxGap = Math.max(
        Math.min(p.x, q.x) - x1, x0 - Math.max(p.x, q.x), Math.min(p.y, q.y) - y1, y0 - Math.max(p.y, q.y));
      if (boxGap >= gapNeeded(Math.max(wa, wb), theirsMax, weed)) continue;
      const near = nearestOn(a, b, p, q);
      // use each run's width at the closest approach, or pad-to-tape tapers get refused
      const mine = wa + (wb - wa) * near.t;
      const theirs = widthAt(line.widths, i, near.u, full);
      if (near.d < gapNeeded(mine, theirs, weed)) return line;
    }
  }
  return null;
}

/** Narrowest weedable web in pattern units from minWebMm. Floor only, gapNeeded adds widths */
/** Gap from a run's edge to a foreign pad in mm, KiCad's default. Pads aren't cut, so no weed floor. */
const PAD_CLEARANCE_MM = 0.2;

/** Pad clearance in pattern units */
function padClearanceFor(tapeW: number, tapeMm: number): number {
  return tapeMm > 0 ? (PAD_CLEARANCE_MM * tapeW) / tapeMm : 0;
}

function weedFloorFor(tapeW: number, tapeMm: number, sheet: SheetSpec): number {
  if (!(tapeW > 0)) return tapeW;
  return weedGapFor(tapeW, tapeMm, sheet);
}

/**
 * Required centreline spacing: max((wA + wB) / 2, weed). Equals tapeW for two full-width runs (tested).
 * Strict rule would be (wA + wB) / 2 + weed. Not used since it would change reach everywhere.
 */
function gapNeeded(wA: number, wB: number, weed: number): number {
  return Math.max((wA + wB) / 2, weed);
}

/** Run width at fraction t along the segment ending at i, or full if none given */
function widthAt(widths: number[] | undefined, i: number, t: number, full: number): number {
  if (!widths || !widths.length) return full;
  const a = widths[i - 1] ?? widths[widths.length - 1] ?? full;
  const b = widths[i] ?? a;
  return a + (b - a) * t;
}

/**
 * Candidate tap points onto the net's rail, cheapest first: every pad projected onto every rail segment.
 * The nearest is often pinched against the other rail, so the caller takes the first that routes clear.
 */
function tapCandidates(points: NetPoint[], rails: Vec2[][]): { from: number; at: Vec2 }[] {
  const out: { from: number; at: Vec2; d: number }[] = [];
  points.forEach((p, i) => {
    for (const line of rails) {
      for (let k = 1; k < line.length; k++) {
        const a = line[k - 1]!, b = line[k]!;
        const dx = b.x - a.x, dy = b.y - a.y, L = dx * dx + dy * dy;
        const t = L ? Math.max(0, Math.min(1, ((p.at.x - a.x) * dx + (p.at.y - a.y) * dy) / L)) : 0;
        const at = { x: a.x + t * dx, y: a.y + t * dy };
        out.push({ from: i, at, d: Math.hypot(p.at.x - at.x, p.at.y - at.y) });
      }
    }
  });
  // sort by distance, ties by position, so rail order can't move the tap
  out.sort((x, y) => x.d - y.d || x.at.x - y.at.x || x.at.y - y.at.y || x.from - y.from);
  return out.slice(0, TAP_TRIES).map(({ from, at }) => ({ from, at }));
}

/** Rail anchors to try before the tap fails. Each is one corridor search. */
const TAP_TRIES = 12;

/** Add a polyline's corridor nodes to the claimed set */
function claim(pts: Vec2[], into: Set<string>): void {
  for (const p of pts) into.add(ptKey(p));
}

/**
 * Leg widths per point, narrowed at an end on a real pad. outlineStrip tapers between points.
 * undefined when neither end narrows.
 */
/**
 * Add points where a leg passes near a part, so the width follows the part's pitch.
 * Widths are per point, so a single hop from pad to face centre would smear into a wedge.
 */
function densifyNearFields(pts: Vec2[], tapeW: number, fields: PadField[]): Vec2[] {
  if (!fields.length || pts.length < 2) return pts;
  const step = tapeW / 2;
  const out: Vec2[] = [pts[0]!];
  for (let i = 1; i < pts.length; i++) {
    const a = out[out.length - 1]!, b = pts[i]!;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    // only split segments within reach of some field. Box test first.
    const x0 = Math.min(a.x, b.x), x1 = Math.max(a.x, b.x), y0 = Math.min(a.y, b.y), y1 = Math.max(a.y, b.y);
    const near = fields.some((f) => {
      const r = f.reach + tapeW;
      if (f.at.x < x0 - r || f.at.x > x1 + r || f.at.y < y0 - r || f.at.y > y1 + r) return false;
      return ptSegDist(f.at, a, b) <= r;
    });
    if (near && len > step) {
      // cap points per segment
      const n = Math.min(Math.ceil(len / step), 64);
      for (let k = 1; k < n; k++) {
        out.push({ x: a.x + ((b.x - a.x) * k) / n, y: a.y + ((b.y - a.y) * k) / n });
      }
    }
    out.push(b);
  }
  return out;
}

/** Distance from a point to a segment. */
function ptSegDist(p: Vec2, a: Vec2, b: Vec2): number {
  const ax = b.x - a.x, ay = b.y - a.y, l2 = ax * ax + ay * ay;
  const t = l2 < 1e-18 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * ax + (p.y - a.y) * ay) / l2));
  return Math.hypot(p.x - (a.x + ax * t), p.y - (a.y + ay * t));
}

function legWidths(
  pts: Vec2[], tapeW: number, startPad?: number, endPad?: number,
  /** Metal near this leg, see PadField in electronics-routing.ts */
  fields: PadField[] = [],
  /** Max width at each point from foreign pads, see padCapAt */
  cap?: (p: Vec2) => number,
): number[] | undefined {
  const start = startPad !== undefined && startPad < tapeW ? startPad : null;
  const end = endPad !== undefined && endPad < tapeW ? endPad : null;
  // narrow every point by field distance, so the leg stays narrow over the part.
  // fields give the target part's pitch, cap gives room past pads this leg isn't landing on.
  const ws = pts.map((p) => Math.min(narrowedTo(tapeW, p, fields), cap ? cap(p) : tapeW));
  if (start !== null) ws[0] = Math.min(ws[0] ?? tapeW, start);
  if (end !== null) ws[ws.length - 1] = Math.min(ws[ws.length - 1] ?? tapeW, end);
  // no narrowing: return no widths so plain legs render as before
  return ws.some((w) => w < tapeW) ? ws : undefined;
}

/**
 * Ratsnest lines for one net: each stranded terminal to the nearest point on the net's own copper,
 * else to the nearest reached terminal, else to any other terminal.
 */
function ratsnestFor(net: ResolvedNet, stranded: number[], laid: Trace2D[]): [Vec2, Vec2][] {
  if (!stranded.length) return [];
  const ptSeg = (p: Vec2, a: Vec2, b: Vec2): Vec2 => {
    const ax = b.x - a.x, ay = b.y - a.y, l2 = ax * ax + ay * ay;
    const t = l2 < 1e-18 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * ax + (p.y - a.y) * ay) / l2));
    return { x: a.x + ax * t, y: a.y + ay * t };
  };
  const out: [Vec2, Vec2][] = [];
  const isStranded = new Set(stranded);
  for (const i of stranded) {
    const from = net.points[i]?.at;
    if (!from) continue;
    let best: Vec2 | null = null;
    let bestD = Infinity;
    const offer = (q: Vec2): void => {
      const d = Math.hypot(q.x - from.x, q.y - from.y);
      if (d > 1e-12 && d < bestD) { bestD = d; best = q; }
    };
    for (const t of laid) for (let k = 1; k < t.pts.length; k++) offer(ptSeg(from, t.pts[k - 1]!, t.pts[k]!));
    if (!best) {
      // net laid nothing: fall back to a terminal, preferring a reached one
      net.points.forEach((p, j) => { if (j !== i && !isStranded.has(j)) offer(p.at); });
      if (!best) net.points.forEach((p, j) => { if (j !== i) offer(p.at); });
    }
    if (best) out.push([from, best]);
  }
  return out;
}

/** Route one net through the corridor, clear of copper laid so far */
/** Everything a leg is checked against, bundled for layLeg */
interface LegRules {
  others: Laid[];
  clearance: number;
  tapeW: number;
  fields: PadField[];
  /** Pads not on this net, see foreignPads */
  pads: ForeignPad[];
  padGap: number;
  faces: FlatFace[];
  /** Memoised widths by exact point, for this net. See layLeg. */
  widthMemo: Map<number, Map<number, number>>;
  /** Whether a leg's tape stays on the material, see legOnBody */
  onBody: (pts: Vec2[], widths: number[] | undefined) => boolean;
}

/**
 * Sideways detour steps for a refused leg. Inside a tile a leg is a straight chord,
 * so one bend lets it come in clear of the pins either side of its target.
 */
const DETOUR_STEPS = 6;
const DETOUR_STEP_TAPES = 0.6;
/** Single sideways step next to a pad, in tapes. Each costs a whole-path check. */
const PAD_STEP_TAPES = 2.4;

/**
 * Whether a leg's tape (centreline and both edges) stays on material. Openings up to bridgeW are allowed.
 * Read along the whole leg so lip-to-lip hops count as bridges. Leg ends can't be a bridge bank.
 */
function legOnBody(
  faces: FlatFace[], pts: Vec2[], widths: number[] | undefined, tapeW: number, bridgeW: number,
): boolean {
  for (let k = 1; k < pts.length; k++) if (crossesSeam(faces, pts[k - 1]!, pts[k]!)) return false;
  const step = tapeW / 4;
  for (const side of [0, 1, -1]) {
    let s = 0, runFrom = -1, first = true;
    for (let k = 1; k < pts.length; k++) {
      const a = pts[k - 1]!, b = pts[k]!;
      const L = Math.hypot(b.x - a.x, b.y - a.y);
      if (L < 1e-12) continue;
      const n = Math.ceil(L / step), last = k === pts.length - 1;
      for (let i = 0; i <= n; i++) {
        if (i === n && !last) break; // the next segment starts here
        const u = i / n, half = (side * widthAt(widths, k, u, tapeW)) / 2 / L;
        const x = a.x + (b.x - a.x) * u - (b.y - a.y) * half, y = a.y + (b.y - a.y) * u + (b.x - a.x) * half;
        const at = s + L * u;
        if (pointInFace(faces, { x, y }) >= 0) runFrom = -1;
        else if (first || (last && i === n)) return false; // air at a pad or rail: tape ending over nothing
        else if (runFrom < 0) runFrom = at;
        else if (at - runFrom > bridgeW) return false;
        first = false;
      }
      s += L;
    }
  }
  return true;
}

/** True if a path clears other nets and every foreign pad */
function pathOk(
  pts: Vec2[], widths: number[] | undefined, r: LegRules,
  /** False for a leg piece ending on a corridor node, which skips the material test */
  whole = true,
): { ok: true } | { ok: false; cuts: string | null; edge?: true } {
  const wAt = (k: number): number => widths?.[k] ?? r.tapeW;
  for (let k = 1; k < pts.length; k++) {
    const a = pts[k - 1]!, b = pts[k]!;
    // test clear first, only find blame on a hit
    if (!clearOf(a, b, r.others, r.clearance, wAt(k - 1), wAt(k), r.tapeW)) {
      return { ok: false, cuts: blamedFor(a, b, r.others, r.clearance, wAt(k - 1), wAt(k), r.tapeW) };
    }
    // pads too, the check above only sees other nets' runs
    const over = padHitBy(a, b, r.pads, r.padGap, wAt(k - 1), wAt(k));
    // blame the pad's net if any. Unwired pins belong to nobody.
    if (over) return { ok: false, cuts: over.net };
  }
  // a leg along a tile's outer edge can still hang half over air
  if (whole && !r.onBody(pts, widths)) return { ok: false, cuts: null, edge: true };
  return { ok: true };
}

/** Lay a leg a to b through mid, narrowed past pads and bent aside if needed. Straight path tried first. */
function layLeg(
  a: Vec2, b: Vec2, mid: Vec2[],
  padWidthA: number | undefined, padWidthB: number | undefined,
  r: LegRules,
): { ok: true; pts: Vec2[]; widths?: number[] } | { ok: false; cuts: string | null; edge?: true } {
  // only metal within reach of the leg. Memoised per net since orders reuse the same points.
  const widthsOf = (pts: Vec2[], wp?: number, wq?: number): number[] | undefined => {
    let near: ReturnType<typeof nearLeg> | undefined;
    const at = (p: Vec2): number => {
      // nested x then y maps, cheaper than string keys
      let row = r.widthMemo.get(p.x);
      if (!row) r.widthMemo.set(p.x, (row = new Map()));
      let w = row.get(p.y);
      if (w === undefined) {
        near ??= nearLeg(pts, r.fields, r.pads, r.padGap + r.tapeW / 2);
        w = Math.min(narrowedTo(r.tapeW, p, near.fields), padCapAt(p, near.pads, r.padGap, r.tapeW));
        row.set(p.y, w);
      }
      return w;
    };
    // fields already applied by at
    return legWidths(pts, r.tapeW, wp, wq, [], at);
  };
  const build = (way: Vec2[]): { pts: Vec2[]; widths?: number[] } => {
    // densify so widths follow the part's pitch and the gate sees the cut copper
    const pts = densifyNearFields([a, ...way, b], r.tapeW, r.fields);
    const widths = widthsOf(pts, padWidthA, padWidthB);
    return { pts, ...(widths ? { widths } : {}) };
  };

  const straight = build(mid);
  const first = pathOk(straight.pts, straight.widths, r);
  if (first.ok) return { ok: true, ...straight };

  // bend last hop first, then first hop, then both. Mid-hop first, then hard by the pad.
  const bends = (from: Vec2, to: Vec2, at: number): Vec2[] => {
    const dx = to.x - from.x, dy = to.y - from.y, L = Math.hypot(dx, dy);
    const out: Vec2[] = [];
    if (L <= 1e-9) return out;
    const px = -dy / L, py = dx / L;
    for (let step = 1; step <= (at === 0.5 ? DETOUR_STEPS : 1); step++) {
      const off = (at === 0.5 ? step * DETOUR_STEP_TAPES : PAD_STEP_TAPES) * r.tapeW;
      for (const sign of [1, -1]) {
        const w = { x: from.x + dx * at + px * sign * off, y: from.y + dy * at + py * sign * off };
        // skip waypoints off the material
        if (faceOfPoint(r.faces, w) >= 0) out.push(w);
      }
    }
    return out;
  };
  // check first-hop bends on their own hop, then one pairing whole
  const hopOk = (way: Vec2[], wp?: number, wq?: number): boolean => {
    const pts = densifyNearFields(way, r.tapeW, r.fields);
    return pathOk(pts, widthsOf(pts, wp, wq), r, false).ok;
  };
  const firstLaid = (ways: Vec2[][]): ReturnType<typeof build> | undefined => {
    for (const way of ways) { const bent = build(way); if (pathOk(bent.pts, bent.widths, r).ok) return bent; }
  };
  const prev = mid.length ? mid[mid.length - 1]! : a, next = mid.length ? mid[0]! : b;
  for (const [lastAt, firstAt] of [[0.5, 0.5], [1, 0]] as const) {
    // bends next to a pad get a hop check first, most fail there
    const lasts = bends(prev, b, lastAt)
      .filter((w) => lastAt < 1 || hopOk([prev, w, b], mid.length ? undefined : padWidthA, padWidthB));
    // no corridor nodes and same spot: bending twice adds nothing
    const firsts = mid.length || firstAt !== lastAt ? bends(a, next, firstAt) : [];
    let got = firstLaid(lasts.map((w) => [...mid, w]));
    if (got) return { ok: true, ...got };
    const clearFirsts = firsts.filter((v) => hopOk([a, v, next], padWidthA, mid.length ? undefined : padWidthB));
    got = firstLaid(clearFirsts.map((v) => [v, ...mid]));
    if (got) return { ok: true, ...got };
    const v = clearFirsts[0], w = v && lasts.find((x) => hopOk([mid.length ? prev : v, x, b], undefined, padWidthB));
    got = v && w ? firstLaid([[v, ...mid, w]]) : undefined;
    if (got) return { ok: true, ...got };
  }
  return { ok: false, cuts: first.cuts, ...(first.edge ? { edge: true as const } : {}) };
}

function routeOne(
  net: ResolvedNet,
  faces: FlatFace[],
  c: Corridor,
  blocked: Set<string>,
  theirs: Laid[],
  clearance: number,
  /** Owner net of each claimed corridor node, for blame */
  owner: Map<string, string>,
  /** Tape width in pattern units, used wherever the leg isn't tapering */
  tapeW: number,
  /** Metal near these legs, so a run stays narrow while over a part */
  fields: PadField[],
  /** Pads not on this net, found once per net, so legs neither cross one nor run wider than the room. */
  foreign: ForeignPad[],
  /** Min gap from a run's edge to a foreign pad, see PAD_CLEARANCE_MM */
  padGap: number,
  /** Width memo for this net, valid across orders */
  widthMemo: Map<number, Map<number, number>>,
  /** Material test for every leg, see legOnBody */
  onBody: (pts: Vec2[], widths: number[] | undefined) => boolean,
): {
  traces: Trace2D[];
  stranded: number[];
  used: Set<string>;
  /** Laid copper with widths, same objects as traces */
  lines: Trace2D[];
  /** Nets blocking this net's unreached terminals, in blame order */
  blame: string[];
  /** Whether there was a rail to tap and whether the tap leg reached it */
  tapped: "none" | "laid" | "failed";
  /** True if a stranded terminal was blocked by copper or a pad with no net to blame */
  walled: boolean;
  /** True if a stranded terminal was refused for leaving the material */
  edged: boolean;
  /** How many stranded terminals are off the material */
  off: number;
} {
  const traces: Trace2D[] = [];
  const stranded: number[] = [];
  const used = new Set<string>();
  const lines: Trace2D[] = [];
  const blame: string[] = [];
  let walled = false, edged = false;
  const accuse = (who: string | null): void => {
    if (who && who !== net.id && !blame.includes(who)) blame.push(who);
  };
  const faceOf = net.points.map((p) => faceOfPoint(faces, p.at));

  // own rail is not an obstacle since the tap ends on it. Other rails still are.
  const mine = theirs.filter((l) => l.rail === net.id).map((l) => l.pts);
  const others = theirs.filter((l) => l.rail !== net.id);
  const rules: LegRules = {
    others, clearance, tapeW, fields, pads: foreign, padGap, faces, widthMemo, onBody,
  };

  // pads off the material are stranded once
  faceOf.forEach((f, i) => { if (f < 0) stranded.push(i); });

  // root on the material. Edges from an unreached terminal strand their far end too.
  const root = Math.max(0, faceOf.findIndex((f) => f >= 0));
  const reached = new Set([root]);
  for (const [i, j] of spanningEdges(net.points, root)) {
    if (!reached.has(i) || faceOf[i]! < 0 || faceOf[j]! < 0) {
      if (!stranded.includes(j)) stranded.push(j);
      continue;
    }
    const a = net.points[i]!.at, b = net.points[j]!.at;
    // plain searchCorridor: crossing exclusion and per-leg tests gave no extra reach or clearance.
    // The whole-path check below holds the guarantee. blocked is only a toll.
    const mid =
      faceOf[i] === faceOf[j]
        ? []
        : searchCorridor(c, faceOf[i]!, faceOf[j]!, blocked, new Map(), null, false, a, null, used, null);
    if (faceOf[i] !== faceOf[j] && !mid.length) {
      if (!stranded.includes(j)) stranded.push(j);
      // empty route means the faces are disconnected, so blame will usually find nobody
      const free = searchCorridor(c, faceOf[i]!, faceOf[j]!, new Set(), new Map(), null, false, a, null, used, null);
      for (const p of free) accuse(owner.get(ptKey(p)) ?? null);
      continue;
    }
    // last hop onto pad b is appended after the search, so check it here.
    // densify first so widths follow the part's pitch and the gate sees the copper that gets cut
    const leg = layLeg(a, b, mid, net.points[i]!.padWidth, net.points[j]!.padWidth, rules);
    if (!leg.ok) {
      if (!stranded.includes(j)) stranded.push(j);
      accuse(leg.cuts);
      if (leg.edge) edged = true;
      else if (leg.cuts === null) walled = true;
      continue;
    }
    reached.add(j);
    claim(leg.pts, used);
    const trace: Trace2D = { net: net.id, pts: leg.pts, ...(leg.widths ? { widths: leg.widths } : {}) };
    lines.push(trace);
    traces.push(trace);
  }

  // tap: one more leg from a pad onto the net's own rail, same corridor and clearance. See tapCandidates.
  const candidates = tapCandidates(net.points, mine);
  let tapped: "none" | "laid" | "failed" = candidates.length ? "failed" : "none";
  for (const tap of candidates) {
    const from = faceOf[tap.from]!;
    const onto = faceOfPoint(faces, tap.at);
    if (from < 0 || onto < 0) continue;
    const a = net.points[tap.from]!.at;
    const mid =
      from === onto
        ? []
        : searchCorridor(c, from, onto, blocked, new Map(), null, false, a, null, used, null);
    if (from !== onto && !mid.length) continue;
    // only the pad end tapers, tap.at is on the rail
    const tapLeg = layLeg(a, tap.at, mid, net.points[tap.from]!.padWidth, undefined, rules);
    if (!tapLeg.ok) {
      accuse(tapLeg.cuts);
      continue;
    }
    const pts = tapLeg.pts, widths = tapLeg.widths;
    claim(pts, used);
    const trace: Trace2D = { net: net.id, pts, ...(widths ? { widths } : {}) };
    lines.push(trace);
    traces.push(trace);
    tapped = "laid";
    break;
  }
  const off = faceOf.filter((f) => f < 0).length;
  return { traces, stranded, used, lines, blame, tapped, walled, edged, off };
}

/**
 * Route all nets, hardest first (most terminals, then span), trying rotations and keeping the best.
 * Scored by stranded terminals, then copper. The sort keeps routing independent of declaration order.
 */
export function planNets(
  nets: ResolvedNet[],
  faces: FlatFace[],
  gaps: GapEdge[],
  tapeW: number,
  /** Immovable unowned copper no net may touch. Bus and wires come as rails. A blocked net strands. */
  obstacles: Vec2[][] = [],
  sheet: SheetSpec = DEFAULT_SHEET,
  /** Tape width in mm, from the same call as tapeW. See seatLed. */
  tapeMm: number = TAPE_MM,
  /** Bus runs and author wires tagged by net. A matching net may tap them. Others treat them as obstacles. */
  rails: { net: string; pts: Vec2[]; widths?: number[] }[] = [],
  /**
   * Pad metal for every part, see PadField. Keeps legs narrow over parts so nets reach adjacent pins.
   * Empty plans at full tape width. Append new params, never insert.
   */
  fields: PadField[] = [],
  /**
   * All pads as copper no other net may cross, see PadObstacle in netlist.ts.
   * Refuses legs over a pad and narrows legs passing one. Empty disables. Append params, never insert.
   */
  pads: PadObstacle[] = [],
  /** Cap on crease strain bands minimised first, see strainBand. 0 is plain cost and the default. */
  bandCap: number = STRAIN_BAND_CAP,
  graded: boolean = true,
): NetRouting {
  if (!nets.length) return { nets: [], traces: [], orders: 0 };
  const c = buildCorridor(
    faces, gaps, patternDiag(faces) * FOLD_PENALTY_FRAC, tapeW, sheet, tapeMm, bandCap, graded);
  const clearance = weedFloorFor(tapeW, tapeMm, sheet);
  const padGap = padClearanceFor(tapeW, tapeMm);
  const memo = nets.map(() => new Map<number, Map<number, number>>());
  const foreign = nets.map((n) => foreignPads(pads, n.id, n.points));
  // Remembered, since every order lays most legs again.
  const bridgeW = bridgeSpanFor(tapeW, tapeMm);
  const bodyMemo = new Map<string, boolean>();
  const onBody = (pts: Vec2[], widths: number[] | undefined): boolean => {
    const key = JSON.stringify([pts, widths]);
    let v = bodyMemo.get(key);
    if (v === undefined) bodyMemo.set(key, (v = legOnBody(faces, pts, widths, tapeW, bridgeW)));
    return v;
  };

  const span = (n: ResolvedNet): number => {
    const xs = n.points.map((p) => p.at.x), ys = n.points.map((p) => p.at.y);
    return Math.hypot(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
  };
  const hardest = nets.map((_, i) => i).sort((a, b) =>
    nets[b]!.points.length - nets[a]!.points.length || span(nets[b]!) - span(nets[a]!) ||
    +(nets[a]!.id > nets[b]!.id) - +(nets[a]!.id < nets[b]!.id));

  /** Route all nets in this order */
  const attempt = (order: number[]): {
    nets: RoutedNet[];
    stranded: number;
    copper: number;
    /** Per net index, nets blocking its unreached terminals */
    blame: Map<number, string[]>;
  } => {
    const blocked = new Set<string>();
    // node owner, so a failure can name the blocking net
    const owner = new Map<string, string>();
    // seed with immovable copper, net null since bus and hand wires can't be blamed
    const laid: Laid[] = [
      ...obstacles.map((pts) => ({ net: null, pts })),
      // rails keep their widths so nets can pass close where a rail pinches
      ...rails.map((r) => ({
        net: null,
        pts: r.pts,
        rail: r.net,
        ...(r.widths ? { widths: r.widths } : {}),
      })),
    ];
    const out: RoutedNet[] = new Array(nets.length);
    const blame = new Map<number, string[]>();
    let stranded = 0, copper = 0;
    for (const idx of order) {
      const n = nets[idx]!;
      const r = routeOne(
        n, faces, c, blocked, laid, clearance, owner, tapeW, fields, foreign[idx]!, padGap, memo[idx]!, onBody);
      for (const k of r.used) {
        blocked.add(k);
        if (!owner.has(k)) owner.set(k, n.id);
      }
      // push traces with widths
      laid.push(...r.lines.map((t) => ({ net: n.id, pts: t.pts, ...(t.widths ? { widths: t.widths } : {}) })));
      // failed tap scores as a stranded terminal but isn't added to stranded, see RoutedNet.railTap
      stranded += r.stranded.length + (r.tapped === "failed" ? 1 : 0);
      if (r.blame.length) blame.set(idx, r.blame);
      for (const t of r.traces) {
        for (let k = 1; k < t.pts.length; k++) {
          copper += Math.hypot(t.pts[k]!.x - t.pts[k - 1]!.x, t.pts[k]!.y - t.pts[k - 1]!.y);
        }
      }
      // name the blocking net so the author knows what to move
      const inTheWay = r.blame
        .map((id) => nets.find((x) => x.id === id)?.name)
        .filter((x): x is string => !!x);
      // mention unowned copper or pads too
      if (r.walled) inTheWay.push("other copper or a pad");
      if (r.edged) inTheWay.push("the edge of the material");
      const tapWhy =
        r.tapped === "failed"
          ? `"${n.name}" could not be joined to the ${n.name} rail or wire without crossing other copper. ` +
            `The pads on it are wired to each other but not to that copper: move the part, or bridge it ` +
            `by hand.`
          : "";
      const rats = ratsnestFor(n, r.stranded, r.lines);
      out[idx] = {
        id: n.id,
        name: n.name,
        traces: r.traces,
        stranded: r.stranded,
        railTap: r.tapped,
        ...(rats.length ? { ratsnest: rats } : {}),
        ...(tapWhy && !r.stranded.length ? { why: tapWhy } : {}),
        ...(r.stranded.length
          ? {
              // report off-sheet pads on their own
              why: [
                r.off
                  ? `${r.off} of ${n.points.length} terminals on "${n.name}" ${r.off === 1 ? "is" : "are"} off ` +
                    `the material, where no copper can reach: move the part onto the sheet.`
                  : "",
                r.stranded.length > r.off
                  ? `${r.stranded.length - r.off} of ${n.points.length} terminals on "${n.name}" could not be ` +
                    `reached ` +
                    (inTheWay.length
                      ? `without crossing ${inTheWay.length === 1 ? inTheWay[0] : inTheWay.join(" or ")}. `
                      : `without crossing another net. `) +
                    `Copper tape is single-sided, so there is no layer to cross on: move a part, or bridge ` +
                    `this net by hand.`
                  : "",
                tapWhy,
              ].filter(Boolean).join(" "),
            }
          : {}),
      };
    }
    return { nets: out, stranded, copper, blame };
  };

  const better = (
    a: { stranded: number; copper: number },
    b: { stranded: number; copper: number } | null,
  ): boolean => !b || a.stranded < b.stranded || (a.stranded === b.stranded && a.copper < b.copper);

  /** Move victim in front of blocker. Same as rip-up, since a route depends only on nets routed before it. */
  const promote = (order: number[], victim: number, blocker: number): number[] => {
    const rest = order.filter((i) => i !== victim);
    const at = rest.indexOf(blocker);
    return [...rest.slice(0, at), victim, ...rest.slice(at)];
  };

  const byId = new Map(nets.map((n, i) => [n.id, i]));
  const seen = new Set<string>();
  let best: { nets: RoutedNet[]; stranded: number; copper: number } | null = null;
  let queue: number[][] = [];
  for (let rot = 0; rot < Math.min(MAX_ORDERS, hardest.length); rot++) {
    queue.push([...hardest.slice(rot), ...hardest.slice(0, rot)]);
  }

  // rotations first, then blame-driven orders, capped by RIPUP_TRIES
  for (let tries = 0; queue.length && tries < MAX_ORDERS + RIPUP_TRIES; tries++) {
    const order = queue.shift()!;
    const key = order.join(",");
    if (seen.has(key)) continue; // a tried order gives the same answer, routing is deterministic
    seen.add(key);               // whole of the cycle prevention, and it is enough because the routing
                                 // is deterministic in the order alone.
    const got = attempt(order);
    if (better(got, best)) best = got;
    if (got.stranded === 0) break; // nothing left for another order to improve

    // rip-up: put the worst loser before each of its blockers. Hardest-first wins ties, so it's deterministic.
    let worst = -1, lost = 0;
    for (const [idx, list] of got.blame) {
      // count a failed rail tap as a loss, matching the score
      const net = got.nets[idx];
      const n = (net?.stranded.length ?? 0) + (net?.railTap === "failed" ? 1 : 0);
      const first = worst >= 0 && hardest.indexOf(idx) < hardest.indexOf(worst);
      if (list.length && (n > lost || (n === lost && first))) { worst = idx; lost = n; }
    }
    if (worst < 0) continue;
    for (const who of got.blame.get(worst)!) {
      const blocker = byId.get(who);
      if (blocker === undefined || blocker === worst) continue;
      const next = promote(order, worst, blocker);
      if (!seen.has(next.join(","))) queue.push(next);
    }
  }
  const chosen = best!.nets;
  return { nets: chosen, traces: chosen.flatMap((n) => n.traces), orders: seen.size };
}
