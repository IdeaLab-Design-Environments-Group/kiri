/**
 * Flat-pattern geometry for the LED tool, no DOM. Routes on the dual gap graph:
 * face centroids plus gap midpoints, in flat pattern mm.
 */
import type { FoldFile } from "./fold-file.js";
import { TILE_INSET_FRAC } from "./tile-subdiv.js";

export interface Vec2 {
  x: number;
  y: number;
}

/** LED bridging the gap between faces a and b (a < b). Body at the hinge midpoint. */
export interface Led {
  a: number;
  b: number;
}

/** The single power source, pinned to a face */
export interface Battery {
  face: number;
}

/** Two-net circuit: every LED bridges PWR and GND. Tape is insulated underneath, so crossings are allowed. */
export interface Circuit {
  leds: Led[];
  battery: Battery | null;
}

/** A routed copper trace as a flat-mm polyline, tagged by the net it belongs to (PWR or GND). */
export interface Trace2D {
  net: "pwr" | "gnd";
  points: Vec2[];
}

/** Copper tape width in mm, shared by view and export */
export const TAPE_W = 1.6;

/**
 * Tape width as a fraction of the bbox diagonal. Flat patterns have arbitrary scale,
 * so a relative width keeps preview and SVG export matched. TAPE_W still caps waypoint clearance.
 */
export const TAPE_W_FRAC = 0.016;

/** Copper-tape width for a pattern whose bounding-box diagonal is `diag` (same units as `diag`). */
export function tapeWidthForDiag(diag: number): number {
  return (diag || 1) * TAPE_W_FRAC;
}

/** Bounding-box diagonal of a point set, the scale for tapeWidthForDiag */
export function boundsDiagonal(points: Vec2[]): number {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  if (!Number.isFinite(minX)) return 1;
  return Math.hypot(maxX - minX, maxY - minY) || 1;
}

/** The planner's output: where LEDs/battery sit and the traces connecting them. */
export interface RoutedCircuit {
  /** Body centre (gap midpoint, flat mm) of each LED, in `circuit.leds` order. */
  ledPoints: Vec2[];
  /** Centroid (flat mm) of the battery face, or null. */
  batteryPoint: Vec2 | null;
  /** Battery terminal pads in flat mm, PWR (+) and GND (−). Each net's tape leaves its own. */
  terminals: { pwr: Vec2; gnd: Vec2 } | null;
  /** Each LED's pads as the router assigned them, aligned with circuit.leds. Views must read polarity here. */
  ledPads: { pwr: Vec2; gnd: Vec2 }[];
  traces: Trace2D[];
  /** Indices into `circuit.leds` the planner could not connect to the battery. */
  unreachable: number[];
}

export const EMPTY_CIRCUIT: Circuit = { leds: [], battery: null };

/** A single flat face: its polygon (mm) and centroid (mm). */
export interface FlatFace {
  /** Vertex indices into `vertices_coords`. */
  verts: number[];
  /** Polygon corners in flat mm. */
  poly: Vec2[];
  centroid: Vec2;
}

/** One traversable gap between two tiles: the midpoint node and the faces it joins. */
export interface GapEdge {
  /** Node index of this gap's midpoint in GapGraph.pos */
  mid: number;
  faceA: number;
  faceB: number;
  /** Shared edge midpoint in flat mm, where the trace crosses the hinge */
  point: Vec2;
  /** The shared edge's two endpoints (flat mm), for lateral rail offsetting. */
  ends: [Vec2, Vec2];
  /** The shared edge's vertex ids, to find the hinge's slot in a face ring by index */
  verts: [number, number];
  /** Pinched edge midpoint on faceA's tile, the leg landing pad */
  legA: Vec2;
  /** Pinched edge midpoint on faceB's tile, the leg landing pad */
  legB: Vec2;
}

/** One gray rigid tile (the printed inset hexagon/polygon) in flat mm, aligned 1:1 with the faces. */
export interface TilePoly {
  face: number;
  /** Pinched-inward polygon ring (corners full, joint-edge midpoints pulled in to open the gaps). */
  ring: Vec2[];
}

/** Dual gap graph: nodes 0..F-1 face centroids, F..F+G-1 gap midpoints, weighted by flat distance */
export interface GapGraph {
  faceCount: number;
  pos: Vec2[];
  adj: { to: number; w: number }[][];
  gaps: GapEdge[];
}

const GAP_ASSIGNMENTS = new Set(["M", "V", "C"]);

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

export function sub2(a: Vec2, b: Vec2): Vec2 {
  return { x: a.x - b.x, y: a.y - b.y };
}
export function dist2(a: Vec2, b: Vec2): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}
export function mid2(a: Vec2, b: Vec2): Vec2 {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

const edgeKey = (a: number, b: number): string => (a < b ? `${a}_${b}` : `${b}_${a}`);

/** Read flat 2D points (x,y; z ignored) from a FoldFile. */
export function flatPoints(fold: FoldFile): Vec2[] {
  const coords = fold.vertices_coords;
  if (!Array.isArray(coords)) return [];
  return coords.map((c) => ({ x: num(c?.[0]), y: num(c?.[1]) }));
}

/** Build the flat-face polygons + centroids, aligned 1:1 with `faces_vertices`. */
export function flatFaces(fold: FoldFile): FlatFace[] {
  const pts = flatPoints(fold);
  const faces = fold.faces_vertices;
  if (!Array.isArray(faces) || pts.length === 0) return [];
  const out: FlatFace[] = [];
  for (const f of faces) {
    if (!Array.isArray(f) || f.length < 3) {
      out.push({ verts: [], poly: [], centroid: { x: 0, y: 0 } });
      continue;
    }
    const poly: Vec2[] = [];
    let cx = 0, cy = 0;
    for (const vi of f) {
      const p = pts[vi] ?? { x: 0, y: 0 };
      poly.push(p);
      cx += p.x;
      cy += p.y;
    }
    out.push({ verts: f.slice(), poly, centroid: { x: cx / f.length, y: cy / f.length } });
  }
  return out;
}

/** edgeKey to incident faces and endpoint vertex ids */
function sharedEdges(faces: FlatFace[]): Map<string, { faces: number[]; a: number; b: number }> {
  const shared = new Map<string, { faces: number[]; a: number; b: number }>();
  faces.forEach((f, fi) => {
    const v = f.verts;
    for (let k = 0; k < v.length; k++) {
      const a = v[k]!, b = v[(k + 1) % v.length]!;
      const key = edgeKey(a, b);
      let rec = shared.get(key);
      if (!rec) shared.set(key, (rec = { faces: [], a, b }));
      rec.faces.push(fi);
    }
  });
  return shared;
}

/** edgeKey to assignment, from the FOLD edge list */
function assignmentMap(fold: FoldFile): Map<string, string> {
  const assignOf = new Map<string, string>();
  const ev = fold.edges_vertices;
  const ea = (fold.edges_assignment as string[] | undefined) ?? [];
  if (Array.isArray(ev)) {
    ev.forEach((e, i) => {
      if (Array.isArray(e) && e.length >= 2) assignOf.set(edgeKey(e[0]!, e[1]!), String(ea[i] ?? ""));
    });
  }
  return assignOf;
}

/**
 * Whether a shared edge is an openable gap: exactly two faces and assignment M, V, C or untagged.
 * Untagged interior edges count since closed nets don't always tag them. F and B are never gaps.
 */
function isGapEdge(rec: { faces: number[] }, asg: string | undefined): boolean {
  if (rec.faces.length !== 2) return false;
  if (asg != null && asg !== "" && !GAP_ASSIGNMENTS.has(asg)) return false;
  return true;
}

/** Inward pinch for a tile: gap * inradius * 2, inradius ≈ 2 * area / perimeter. Matches printed-joinery. */
function tilePinch(poly: Vec2[], gap: number): number {
  let peri = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i]!, b = poly[(i + 1) % poly.length]!;
    peri += dist2(a, b);
  }
  let area2 = 0; // shoelace ×2 (unsigned)
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i]!, b = poly[(i + 1) % poly.length]!;
    area2 += a.x * b.y - b.x * a.y;
  }
  area2 = Math.abs(area2);
  return peri > 0 ? gap * (area2 / peri) * 2 : 0;
}

/** Pinch an edge midpoint inward toward g by d. Mirrors printed-joinery.ts so preview and print line up. */
export function pinchMid(p: Vec2, q: Vec2, g: Vec2, d: number): Vec2 {
  const m = mid2(p, q);
  if (d <= 0) return m;
  let px = -(q.y - p.y), py = q.x - p.x; // in-plane ⟂ to the edge
  const l = Math.hypot(px, py) || 1;
  px /= l;
  py /= l;
  if (px * (g.x - m.x) + py * (g.y - m.y) < 0) {
    px = -px;
    py = -py;
  }
  return { x: m.x + px * d, y: m.y + py * d };
}

/** One width-wide quad per straight segment, in flat mm. Zero-length segments skipped. */
export function tapeQuads(points: Vec2[], width: number): Vec2[][] {
  const quads: Vec2[][] = [];
  const h = width / 2;
  for (let i = 0; i + 1 < points.length; i++) {
    const p0 = points[i]!, p1 = points[i + 1]!;
    const dx = p1.x - p0.x, dy = p1.y - p0.y;
    const len = Math.hypot(dx, dy);
    if (len < 1e-9) continue; // zero-length segment, no quad
    const nx = (-dy / len) * h, ny = (dx / len) * h; // perpendicular, scaled to half-width
    quads.push([
      { x: p0.x + nx, y: p0.y + ny },
      { x: p1.x + nx, y: p1.y + ny },
      { x: p1.x - nx, y: p1.y - ny },
      { x: p0.x - nx, y: p0.y - ny },
    ]);
  }
  return quads;
}

/** tapeQuads plus a bevel wedge at every bend so corners have no notch. Use wherever tape is drawn. */
export function tapeRibbon(points: Vec2[], width: number): Vec2[][] {
  const polys = tapeQuads(points, width);
  const h = width / 2;
  // Unit direction of each non-degenerate segment, indexed alongside `points`.
  const dirs: (Vec2 | null)[] = [];
  for (let i = 0; i + 1 < points.length; i++) {
    const p0 = points[i]!, p1 = points[i + 1]!;
    const dx = p1.x - p0.x, dy = p1.y - p0.y;
    const len = Math.hypot(dx, dy);
    dirs.push(len < 1e-9 ? null : { x: dx / len, y: dy / len });
  }
  for (let i = 1; i + 1 <= dirs.length; i++) {
    const uPrev = dirs[i - 1], uCur = dirs[i];
    if (!uPrev || !uCur) continue; // zero-length segment, no bend to fill
    const p = points[i]!;
    const nPrev = { x: -uPrev.y * h, y: uPrev.x * h };
    const nCur = { x: -uCur.y * h, y: uCur.x * h };
    // Collinear: no wedge needed (and the triangle would be degenerate).
    if (Math.abs(uPrev.x * uCur.y - uPrev.y * uCur.x) < 1e-12) continue;
    // both sides: one fills the outer notch, the other is absorbed by the nonzero fill rule
    polys.push([p, { x: p.x + nPrev.x, y: p.y + nPrev.y }, { x: p.x + nCur.x, y: p.y + nCur.y }]);
    polys.push([p, { x: p.x - nPrev.x, y: p.y - nPrev.y }, { x: p.x - nCur.x, y: p.y - nCur.y }]);
  }
  return polys;
}

/** Gray rigid tiles: one pinched polygon per face, the cut build at 0% fold */
export function tilePolys(
  fold: FoldFile,
  faces: FlatFace[] = flatFaces(fold),
  gap: number = TILE_INSET_FRAC,
): TilePoly[] {
  const shared = sharedEdges(faces);
  const assignOf = assignmentMap(fold);
  const pinches = (a: number, b: number): boolean => {
    const key = edgeKey(a, b);
    const rec = shared.get(key);
    return rec ? isGapEdge(rec, assignOf.get(key)) : false;
  };
  return faces.map((f, fi) => {
    if (f.poly.length < 3) return { face: fi, ring: [] };
    const d = tilePinch(f.poly, gap);
    const v = f.verts;
    const ring: Vec2[] = [];
    for (let k = 0; k < v.length; k++) {
      const a = v[k]!, b = v[(k + 1) % v.length]!;
      const pa = f.poly[k]!, pb = f.poly[(k + 1) % v.length]!;
      ring.push(pa);
      ring.push(pinches(a, b) ? pinchMid(pa, pb, f.centroid, d) : mid2(pa, pb));
    }
    return { face: fi, ring };
  });
}

/** Build the dual gap graph. Each gap carries the leg pads legA/legB on the two tiles. */
export function gapGraph(
  fold: FoldFile,
  faces: FlatFace[] = flatFaces(fold),
  gap: number = TILE_INSET_FRAC,
): GapGraph {
  const pts = flatPoints(fold);
  const faceCount = faces.length;
  const pos: Vec2[] = faces.map((f) => f.centroid);
  const adj: { to: number; w: number }[][] = faces.map(() => []);
  const gaps: GapEdge[] = [];

  const shared = sharedEdges(faces);
  const assignOf = assignmentMap(fold);
  const pinchD = faces.map((f) => (f.poly.length >= 3 ? tilePinch(f.poly, gap) : 0));

  for (const [key, rec] of shared) {
    if (!isGapEdge(rec, assignOf.get(key))) continue;
    const pa = pts[rec.a] ?? { x: 0, y: 0 };
    const pb = pts[rec.b] ?? { x: 0, y: 0 };
    const point = mid2(pa, pb);
    const [fA, fB] = rec.faces as [number, number];
    const legA = pinchMid(pa, pb, faces[fA]!.centroid, pinchD[fA]!);
    const legB = pinchMid(pa, pb, faces[fB]!.centroid, pinchD[fB]!);
    const midNode = pos.length;
    pos.push(point);
    adj.push([]);
    const link = (face: number) => {
      const w = dist2(pos[face]!, point);
      adj[face]!.push({ to: midNode, w });
      adj[midNode]!.push({ to: face, w });
    };
    link(fA);
    link(fB);
    gaps.push({
      mid: midNode, faceA: fA, faceB: fB, point, ends: [pa, pb], verts: [rec.a, rec.b], legA, legB,
    });
  }

  return { faceCount, pos, adj, gaps };
}

/** Graph for routing copper inside the body: face centroids plus every interior edge midpoint */
export interface RouteGraph {
  faceCount: number;
  /** Node positions in flat mm: 0..faceCount-1 centroids, the rest interior edge midpoints */
  pos: Vec2[];
  adj: { to: number; w: number }[][];
}

/** Like gapGraph but crosses every interior edge, F facets included, so copper stays inside the silhouette */
export function faceRouteGraph(fold: FoldFile, faces: FlatFace[] = flatFaces(fold)): RouteGraph {
  const pts = flatPoints(fold);
  const pos: Vec2[] = faces.map((f) => f.centroid);
  const adj: { to: number; w: number }[][] = faces.map(() => []);
  const shared = sharedEdges(faces);
  for (const [, rec] of shared) {
    if (rec.faces.length !== 2) continue; // boundary or non-manifold edge
    const pa = pts[rec.a] ?? { x: 0, y: 0 };
    const pb = pts[rec.b] ?? { x: 0, y: 0 };
    const mid = mid2(pa, pb);
    const [fA, fB] = rec.faces as [number, number];
    const midNode = pos.length;
    pos.push(mid);
    adj.push([]);
    const link = (face: number) => {
      const w = dist2(pos[face]!, mid);
      adj[face]!.push({ to: midNode, w });
      adj[midNode]!.push({ to: face, w });
    };
    link(fA);
    link(fB);
  }
  return { faceCount: faces.length, pos, adj };
}

/**
 * Corner routing graph that keeps copper on the gray tiles. Each tile is an inset copy of its pinched ring.
 * Tiles join only at shared corners. ringNodes is the whole ring, cornerNodes the crossing corners.
 */
export interface CornerRouteGraph {
  faceCount: number;
  pos: Vec2[];
  adj: { to: number; w: number }[][];
  cornerNodes: number[][];
  ringNodes: number[][];
}

/**
 * Offset a simple ring inward by t perpendicular to each edge. A radial pull clears edges by only t·cos θ.
 * Null when the ring is too small to erode.
 */
function erodedRing(ring: Vec2[], t: number): Vec2[] | null {
  const n = ring.length;
  if (n < 3 || t <= 0) return null;
  let area2 = 0;
  for (let i = 0; i < n; i++) {
    const a = ring[i]!, b = ring[(i + 1) % n]!;
    area2 += a.x * b.y - b.x * a.y;
  }
  if (Math.abs(area2) < 1e-12) return null;
  const inward = area2 > 0 ? 1 : -1; // CCW ⇒ interior is left of each directed edge
  // Each edge shifted inward: a point on it plus its direction.
  const base: Vec2[] = [], dir: Vec2[] = [];
  for (let i = 0; i < n; i++) {
    const a = ring[i]!, b = ring[(i + 1) % n]!;
    const dx = b.x - a.x, dy = b.y - a.y;
    const l = Math.hypot(dx, dy);
    if (l < 1e-12) return null;
    const ux = dx / l, uy = dy / l;
    base.push({ x: a.x + -uy * inward * t, y: a.y + ux * inward * t });
    dir.push({ x: ux, y: uy });
  }
  const out: Vec2[] = [];
  for (let i = 0; i < n; i++) {
    const j = (i - 1 + n) % n; // vertex i joins edge j and edge i
    const p = base[j]!, u = dir[j]!, q = base[i]!, v = dir[i]!;
    const den = u.x * v.y - u.y * v.x;
    if (Math.abs(den) < 1e-9) {
      out.push({ x: q.x, y: q.y }); // near-collinear: the shifted edges coincide
      continue;
    }
    const s = ((q.x - p.x) * v.y - (q.y - p.y) * v.x) / den;
    out.push({ x: p.x + u.x * s, y: p.y + u.y * s });
  }
  // reject a collapsed or inverted result: same orientation, smaller area
  let a2 = 0;
  for (let i = 0; i < n; i++) {
    const a = out[i]!, b = out[(i + 1) % n]!;
    a2 += a.x * b.y - b.x * a.y;
  }
  if (a2 * area2 <= 0 || Math.abs(a2) > Math.abs(area2)) return null;
  return out;
}

/** Move p toward g by d, at most about halfway */
function insetToward(p: Vec2, g: Vec2, d: number): Vec2 {
  const dx = g.x - p.x, dy = g.y - p.y;
  const l = Math.hypot(dx, dy);
  if (l < 1e-9 || d <= 0) return { x: p.x, y: p.y };
  const t = Math.min(d, l * 0.45) / l;
  return { x: p.x + dx * t, y: p.y + dy * t };
}

export function cornerRouteGraph(
  fold: FoldFile,
  faces: FlatFace[] = flatFaces(fold),
  gap: number = TILE_INSET_FRAC,
): CornerRouteGraph {
  const pos: Vec2[] = [];
  const adj: { to: number; w: number }[][] = [];
  const cornerNodes: number[][] = [];
  const ringNodes: number[][] = [];
  const cornerAt = new Map<string, number>(); // `${face}_${vertId}` -> corner node id

  const addNode = (p: Vec2): number => {
    const n = pos.length;
    pos.push(p);
    adj.push([]);
    return n;
  };
  const link = (u: number, v: number): void => {
    const w = dist2(pos[u]!, pos[v]!);
    adj[u]!.push({ to: v, w });
    adj[v]!.push({ to: u, w });
  };

  // rail offset 0.55 tape widths plus half the tape: 1.05 tape widths of clearance
  const routeClearance = tapeWidthForDiag(boundsDiagonal(faces.flatMap((f) => f.poly))) * 1.05;

  const shared = sharedEdges(faces);
  const assignOf = assignmentMap(fold);
  const edgeIsGap = (a: number, b: number): boolean => {
    const k = edgeKey(a, b);
    const rec = shared.get(k);
    return rec ? isGapEdge(rec, assignOf.get(k)) : false;
  };

  // 1) per tile, the pinched ring inset by a tape clearance and linked in order
  faces.forEach((f, fi) => {
    if (f.poly.length < 3) {
      cornerNodes.push([]);
      ringNodes.push([]);
      return;
    }
    const g = f.centroid;
    const d = tilePinch(f.poly, gap);
    const clear = Math.min(TAPE_W * 0.7, d);
    const v = f.verts;
    // tile ring eroded by the tape clearance, radial pull fallback for tiles too small
    const tileRing: Vec2[] = [];
    for (let k = 0; k < v.length; k++) {
      const Pa = f.poly[k]!, Pb = f.poly[(k + 1) % v.length]!;
      tileRing.push(Pa);
      tileRing.push(edgeIsGap(v[k]!, v[(k + 1) % v.length]!) ? pinchMid(Pa, Pb, g, d) : mid2(Pa, Pb));
    }
    let eroded = erodedRing(tileRing, routeClearance);
    // too tight at full clearance, take what the tile can give
    for (let t = routeClearance / 2; !eroded && t > routeClearance / 16; t /= 2) {
      eroded = erodedRing(tileRing, t);
    }
    const corners: number[] = [];
    const ring: number[] = [];
    for (let k = 0; k < v.length; k++) {
      const Pa = f.poly[k]!, Pb = f.poly[(k + 1) % v.length]!;
      const cNode = addNode(eroded ? eroded[2 * k]! : insetToward(Pa, g, clear));
      cornerAt.set(`${fi}_${v[k]}`, cNode);
      corners.push(cNode);
      ring.push(cNode);
      const m = edgeIsGap(v[k]!, v[(k + 1) % v.length]!) ? pinchMid(Pa, Pb, g, d) : mid2(Pa, Pb);
      ring.push(addNode(eroded ? eroded[2 * k + 1]! : insetToward(m, g, clear)));
    }
    for (let k = 0; k < ring.length; k++) link(ring[k]!, ring[(k + 1) % ring.length]!);
    cornerNodes.push(corners);
    ringNodes.push(ring);
  });

  // 2) Join tiles at shared corners only, F facets included so triangulated quads stay connected.
  // C edges are not joinable: the sheet is severed along them.
  for (const [key, rec] of shared) {
    if (rec.faces.length !== 2) continue; // boundary or non-manifold edge
    if (assignOf.get(key) === "C") continue; // cut edge, tape can't bridge it
    const [fA, fB] = rec.faces as [number, number];
    for (const vid of [rec.a, rec.b]) {
      const na = cornerAt.get(`${fA}_${vid}`);
      const nb = cornerAt.get(`${fB}_${vid}`);
      if (na != null && nb != null) link(na, nb);
    }
  }

  return { faceCount: faces.length, pos, adj, cornerNodes, ringNodes };
}

/** Gap the LED straddles, or null if it no longer exists */
export function gapForLed(gaps: GapEdge[], led: Led): GapEdge | null {
  return (
    gaps.find(
      (g) => (g.faceA === led.a && g.faceB === led.b) || (g.faceA === led.b && g.faceB === led.a),
    ) ?? null
  );
}

/** Nearest gap to point `p` (by its hinge midpoint), or null when there are no gaps. */
export function nearestGap(gaps: GapEdge[], p: Vec2): { gap: GapEdge; dist: number } | null {
  let best: GapEdge | null = null;
  let bestD = Infinity;
  for (const g of gaps) {
    const d = dist2(g.point, p);
    if (d < bestD) {
      bestD = d;
      best = g;
    }
  }
  return best ? { gap: best, dist: bestD } : null;
}

/** Normalise a face pair into an `Led` with `a < b`. */
export function ledOf(faceA: number, faceB: number): Led {
  return faceA < faceB ? { a: faceA, b: faceB } : { a: faceB, b: faceA };
}

/** Index of the flat face containing point `p` (even-odd ray test), or -1. */
export function pointInFace(faces: FlatFace[], p: Vec2): number {
  for (let i = 0; i < faces.length; i++) {
    if (pointInPoly(p, faces[i]!.poly)) return i;
  }
  return -1;
}

function pointInPoly(p: Vec2, poly: Vec2[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]!, b = poly[j]!;
    const intersect =
      a.y > p.y !== b.y > p.y &&
      p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y || 1e-12) + a.x;
    if (intersect) inside = !inside;
  }
  return inside;
}

/** 2D cross of op and oq, sign gives the turn at o */
function cross3(o: Vec2, p: Vec2, q: Vec2): number {
  return (p.x - o.x) * (q.y - o.y) - (p.y - o.y) * (q.x - o.x);
}

/** Whether a→b and c→d cross strictly. Endpoint touches and collinear overlaps give false. */
export function segsProperlyIntersect(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  // tolerance scaled to coordinate magnitude
  const mag = Math.abs(a.x) + Math.abs(a.y) + Math.abs(b.x) + Math.abs(b.y) +
    Math.abs(c.x) + Math.abs(c.y) + Math.abs(d.x) + Math.abs(d.y);
  const eps = 1e-9 * Math.max(1, mag);
  const d1 = cross3(a, b, c), d2 = cross3(a, b, d);
  const d3 = cross3(c, d, a), d4 = cross3(c, d, b);
  const straddles = (u: number, v: number): boolean => (u > eps && v < -eps) || (u < -eps && v > eps);
  return straddles(d1, d2) && straddles(d3, d4);
}

/**
 * Whether segment a→b lies inside the simple, possibly non-convex polygon.
 * No proper edge crossing and midpoint inside. Vertex touches and edge runs pass.
 */
export function segInsidePolygon(a: Vec2, b: Vec2, poly: Vec2[]): boolean {
  if (poly.length < 3) return false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    if (segsProperlyIntersect(a, b, poly[j]!, poly[i]!)) return false;
  }
  return pointInPoly(mid2(a, b), poly);
}
