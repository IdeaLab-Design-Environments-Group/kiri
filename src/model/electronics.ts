
/**
 * Flat-pattern geometry for the LED tool, no DOM. Routes on the dual gap graph:
 * face centroids plus gap midpoints, in flat pattern mm.
 */
import type { FoldFile } from "./fold-file.js";
import type { ManualWire } from "./manual-wire.js";
import type { ManualJump } from "./manual-jump.js";
import { TILE_INSET_FRAC } from "./tile-subdiv.js";
export interface Vec2 {
  x: number;
  y: number;
}
/** LED bridging the gap between faces a and b (a < b). Body at the hinge midpoint. */export interface Led {
  a: number;
  b: number;
  /** Author's LED orientation. Unset lets the router flip it, set is respected. */
  flip?: boolean;
  /** Library part id for seating at its pad spacing. Absent means LED_1206. */
  component?: string;
}
/** The single power source, pinned to a face */export interface Battery {
  face: number;
}
/** A net: terminals that must share copper. Referred to by id, so renaming doesn't rewire. */
export interface Net {
  id: string;
  /** Display name, e.g. "PWR", "SDA". Unique within a circuit. */
  name: string;
  /** Net colour as CSS, saved with the circuit. Missing falls back to netColour in net-palette.ts. */
  color?: string;
}

/** Terminal.part for battery terminals. Negative so it never collides with a parts index. */
export const BATTERY_PART = -1;

/** The battery's two terminals, named as they are drawn on the sheet. */
export const BATTERY_PWR_PAD = "+";
export const BATTERY_GND_PAD = "−";

/** One pad of one part and its net. Pads are named so footprint regeneration can't repoint them. */
export interface Terminal {
  /** Index into Circuit.parts, or BATTERY_PART for a battery terminal */
  part: number;
  /** The pad's own name in its footprint. */
  pad: string;
  /** A Net.id */
  net: string;
}

/** The circuit. No nets means the two-rail bus planRoutes handles, which covers older files. With nets, PWR and GND are ordinary netlist entries. */export interface Circuit {
  /** The nets the author has declared. Absent or empty means the two-rail bus. */
  nets?: Net[];
  /** Which pad is on which net, only used with nets */
  terminals?: Terminal[];
  /** Copper the author drew by hand. Fixed: the router treats it as an obstacle, never re-plans it. */
  wires?: ManualWire[];
  /** Hand-drawn seam rejoins to solder after folding, see ManualJump. Absent means none. */
  jumps?: ManualJump[];
  leds: Led[];
  battery: Battery | null;
  /** Series resistors. Optional so circuits saved before they existed still load. */
  resistors?: Resistor[];
  /** Switches, an SPDT slide switch in series on a rail */
  switches?: Switch[];
  /** Other library parts in series on a rail, by library id. Resistors and switches keep their own fields. */
  parts?: PlacedPart[];
}

/** Library part dropped on a rail, stored as a point and snapped to the nearest run of its net */
export interface PlacedPart {
  /** Component.id from footprints.generated.ts, e.g. "C_1206" */
  component: string;
  x: number;
  y: number;
  /** Author's orientation, see PartFlip */
  flip?: boolean;
  /**
   * Free-standing part, no rail break cut for it. Its pads are joined by nets or hand-drawn copper.
   * padPosition already resolves its pads without routed copper.
   */
  free?: boolean;
  /** Rotation in degrees anticlockwise, only for free parts */
  rot?: number;
}

/**
 * Author's part orientation. Unset lets the router decide, set is respected.
 * For an in-line part it swaps which terminal lands on which cut end.
 */
export type PartFlip = boolean;

/**
 * Series resistor on PWR. The copper under it must be broken or the tape shorts it out.
 * Stored as a flat point, snapped to the nearest PWR run on each plan.
 */
export interface Resistor {
  x: number;
  y: number;
  /** Author's orientation, see PartFlip */
  flip?: boolean;
}

/**
 * Switch in series on a rail: 1x03 header at 0.1in pitch, copper broken between pins 2 and 3.
 * Stored as a point since routes are re-planned.
 */
export interface Switch {
  x: number;
  y: number;
  /** Author's orientation, see PartFlip */
  flip?: boolean;
}

export const EMPTY_CIRCUIT: Circuit = { leds: [], battery: null, resistors: [], switches: [] };
/** A single flat face: its polygon (mm) and centroid (mm). */export interface FlatFace {
  /** Vertex indices into `vertices_coords`. */
  verts: number[];
  /** Polygon corners in flat mm. */
  poly: Vec2[];
  centroid: Vec2;
}
/** One traversable gap between two tiles: the midpoint node and the faces it joins. */export interface GapEdge {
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
  /** FOLD assignment: M mountain, V valley, C cut, "" untagged */
  assignment: string;
  /**
   * Target fold angle in degrees, mountain positive, valley negative, null if unrecorded.
   * Sign comes from the assignment since the sources disagree on convention. See dihedralMap.
   */
  dihedral: number | null;
}
/** One gray rigid tile (the printed inset hexagon/polygon) in flat mm, aligned 1:1 with the faces. */export interface TilePoly {
  face: number;
  /** Pinched-inward polygon ring (corners full, joint-edge midpoints pulled in to open the gaps). */
  ring: Vec2[];
}
/** Dual gap graph: nodes 0..F-1 face centroids, F..F+G-1 gap midpoints, weighted by flat distance */export interface GapGraph {
  faceCount: number;
  pos: Vec2[];
  adj: { to: number; w: number }[][];
  gaps: GapEdge[];
}
const GAP_ASSIGNMENTS = new Set(["M", "V", "C"]);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
export function dist2(a: Vec2, b: Vec2): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}export function mid2(a: Vec2, b: Vec2): Vec2 {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}
const edgeKey = (a: number, b: number): string => (a < b ? `${a}_${b}` : `${b}_${a}`);
/** Read flat 2D points (x,y; z ignored) from a FoldFile. */export function flatPoints(fold: FoldFile): Vec2[] {
  const coords = fold.vertices_coords;
  if (!Array.isArray(coords)) return [];
  return coords.map((c) => ({ x: num(c?.[0]), y: num(c?.[1]) }));
}
/** Build the flat-face polygons + centroids, aligned 1:1 with `faces_vertices`. */export function flatFaces(fold: FoldFile): FlatFace[] {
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
/** edgeKey to incident faces and endpoint vertex ids */function sharedEdges(faces: FlatFace[]): Map<string, { faces: number[]; a: number; b: number }> {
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
/**
 * edgeKey to fold angle magnitude in degrees. edges_foldAngle is degrees, fkld:edges_dihedralTarget radians.
 * Unsigned: the caller signs it from edges_assignment.
 */
function dihedralMap(fold: FoldFile): Map<string, number> {
  const out = new Map<string, number>();
  const ev = (fold.edges_vertices as number[][] | undefined) ?? [];
  const degrees = (fold as Record<string, unknown>).edges_foldAngle as number[] | undefined;
  const radians = (fold as Record<string, unknown>)["fkld:edges_dihedralTarget"] as number[] | undefined;
  const raw = degrees ?? radians ?? [];
  const toDeg = degrees ? 1 : 180 / Math.PI;
  ev.forEach((e, i) => {
    const v = raw[i];
    if (typeof v === "number" && Number.isFinite(v)) {
      out.set(edgeKey(num(e[0]), num(e[1])), Math.abs(v) * toDeg);
    }
  });
  return out;
}

/** edgeKey to assignment, from the FOLD edge list */function assignmentMap(fold: FoldFile): Map<string, string> {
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
/** Whether a shared edge is an openable gap: exactly two faces and assignment M, V, C or untagged. Untagged interior edges count since closed nets don't always tag them. F and B are never gaps. */function isGapEdge(rec: { faces: number[] }, asg: string | undefined): boolean {
  if (rec.faces.length !== 2) return false;
  if (asg != null && asg !== "" && !GAP_ASSIGNMENTS.has(asg)) return false;
  return true;
}
/** Inward pinch for a tile: gap * inradius * 2, inradius ≈ 2 * area / perimeter. Matches printed-joinery. */function tilePinch(poly: Vec2[], gap: number): number {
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
/** Pinch an edge midpoint inward toward g by d. Mirrors printed-joinery.ts so preview and print line up. */export function pinchMid(p: Vec2, q: Vec2, g: Vec2, d: number): Vec2 {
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
/** Gray rigid tiles: one pinched polygon per face, the cut build at 0% fold */export function tilePolys(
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
/** Build the dual gap graph. Each gap carries the leg pads legA/legB on the two tiles. */export function gapGraph(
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
  const dihedralOf = dihedralMap(fold);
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
      assignment: assignOf.get(key) ?? "",
      // sign from assignment: mountain puts copper in tension, valley in compression
      dihedral: signedFold(dihedralOf.get(key), assignOf.get(key)),
    });
  }

  return { faceCount, pos, adj, gaps };
}
/** Fold magnitude signed by assignment, mountain positive. Null stays null. */
function signedFold(deg: number | undefined, assignment: string | undefined): number | null {
  if (deg == null) return null;
  if (assignment === "V") return -deg;
  return deg;
}

/** Gap the LED straddles, or null if it no longer exists */export function gapForLed(gaps: GapEdge[], led: Led): GapEdge | null {
  return (
    gaps.find(
      (g) => (g.faceA === led.a && g.faceB === led.b) || (g.faceA === led.b && g.faceB === led.a),
    ) ?? null
  );
}
/** Nearest gap to point `p` (by its hinge midpoint), or null when there are no gaps. */export function nearestGap(gaps: GapEdge[], p: Vec2): { gap: GapEdge; dist: number } | null {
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
/** Normalise a face pair into an `Led` with `a < b`. */export function ledOf(faceA: number, faceB: number): Led {
  return faceA < faceB ? { a: faceA, b: faceB } : { a: faceB, b: faceA };
}
/** Index of the flat face containing point `p` (even-odd ray test), or -1. */export function pointInFace(faces: FlatFace[], p: Vec2): number {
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
