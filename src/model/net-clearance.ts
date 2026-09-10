/**
 * Clearance gate between runs and pads. gapNeeded is the width rule, weedFloorFor the substrate floor,
 * clearOf and blamedFor answer whether and whose fault. Shared by net-legs.ts and the router.
 */
import type { Vec2 } from "./electronics.js";
import { MIN_LAND_FRAC, weedGapFor } from "./tape-width.js";
import { minWebMm, type SheetSpec } from "./fold-strain.js";
import type { PadObstacle } from "./netlist.js";

/** Segment to segment distance */
/**
 * Closest approach of two segments: distance plus parameters t and u.
 * Handles crossing segments, which a min over endpoint projections gets wrong. t, u give widths at that spot.
 */
function nearestOn(
  p: Vec2, q: Vec2, r: Vec2, s: Vec2,
): { d: number; t: number; u: number } {
  const dx = q.x - p.x, dy = q.y - p.y;
  const ex = s.x - r.x, ey = s.y - r.y;
  const fx = p.x - r.x, fy = p.y - r.y;
  const a = dx * dx + dy * dy, b = dx * ex + dy * ey, c = ex * ex + ey * ey;
  const d = dx * fx + dy * fy, e = ex * fx + ey * fy;
  const den = a * c - b * b;

  let t: number, u: number;
  if (den > 1e-18) {
    // not parallel: unconstrained closest approach, clamped onto both segments
    t = Math.max(0, Math.min(1, (b * e - c * d) / den));
    u = Math.max(0, Math.min(1, (a * e - b * d) / den));
    // clamping t moves the best u, so re-solve u for the clamped t and re-clamp
    u = c > 1e-18 ? Math.max(0, Math.min(1, (b * t + e) / c)) : 0;
    t = a > 1e-18 ? Math.max(0, Math.min(1, (b * u - d) / a)) : 0;
  } else {
    // parallel or degenerate: project endpoints and keep the nearest pairing
    t = 0;
    u = c > 1e-18 ? Math.max(0, Math.min(1, e / c)) : 0;
    const alt = a > 1e-18 ? Math.max(0, Math.min(1, -d / a)) : 0;
    const at = (tt: number, uu: number): number =>
      Math.hypot(p.x + dx * tt - (r.x + ex * uu), p.y + dy * tt - (r.y + ey * uu));
    if (at(alt, 0) < at(t, u)) { t = alt; u = 0; }
  }
  return {
    d: Math.hypot(p.x + dx * t - (r.x + ex * u), p.y + dy * t - (r.y + ey * u)),
    t,
    u,
  };
}

/** Distance only, from nearestOn */
function segSegDist(p: Vec2, q: Vec2, r: Vec2, s: Vec2): number {
  return nearestOn(p, q, r, s).d;
}

/** True if leg a-b stays at least min from every line. Clearance, since non-crossing runs can still touch. */
export function clearOf(
  a: Vec2, b: Vec2, lines: Laid[], weed: number, wa: number, wb: number, full: number,
): boolean {
  return hitBy(a, b, lines, weed, wa, wb, full) === null;
}

/** Edge distance from segment a-b to a closed polygon, 0 if inside */
function segToPoly(a: Vec2, b: Vec2, poly: Vec2[]): number {
  if (poly.length < 2) return Infinity;
  let d = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i]!, q = poly[(i + 1) % poly.length]!;
    d = Math.min(d, segSegDist(a, b, p, q));
    if (d === 0) return 0;
  }
  // segment fully inside touches no edge, so check endpoint winding
  return inPoly(a, poly) || inPoly(b, poly) ? 0 : d;
}

/** Point in closed polygon, crossing rule */
function inPoly(p: Vec2, poly: Vec2[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]!, b = poly[j]!;
    if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) {
      inside = !inside;
    }
  }
  return inside;
}

/** True if the pad is on this net or duplicates one of its pads (XIAO ESP32C3 has 14 such pairs) */
function padIsMine(pad: PadObstacle, mine: string, own: Vec2[]): boolean {
  if (pad.net === mine) return true;
  return own.some((q) => segToPoly(q, q, pad.outline) < 1e-9);
}

/**
 * The pad leg a-b would run over, or null. Own pads pass, other nets' and unwired pads block.
 * Margin is the copper half-width plus PAD_CLEARANCE_MM, read per segment.
 */
export function padHitBy(
  a: Vec2, b: Vec2, pads: PadObstacle[], mine: string, gap: number, wa: number, wb: number,
  own: Vec2[] = [],
): PadObstacle | null {
  for (const pad of pads) {
    if (padIsMine(pad, mine, own)) continue;
    if (segToPoly(a, b, pad.outline) < Math.max(wa, wb) / 2 + gap) return pad;
  }
  return null;
}

/**
 * Widest copper at p before touching a foreign pad: 2 * (room - clearance), floored like landingWidthFor.
 * Lets legs narrow to squeeze between pins. Below the floor the gate refuses.
 */
export function padCapAt(
  p: Vec2, pads: PadObstacle[], mine: string, gap: number, tapeW: number, own: Vec2[],
): number {
  let room = Infinity;
  for (const pad of pads) {
    if (padIsMine(pad, mine, own)) continue;
    room = Math.min(room, segToPoly(p, p, pad.outline));
    if (room <= gap) break;
  }
  if (!Number.isFinite(room)) return tapeW;
  return Math.max(tapeW * MIN_LAND_FRAC, Math.min(tapeW, 2 * (room - gap)));
}

/** Copper on the sheet and its net. null for the bus and hand wires, which can't be blamed. */
export interface Laid {
  net: string | null;
  pts: Vec2[];
  /** Width at each point, aligned with pts. Absent means full tape width. */
  widths?: number[];
  /** Rail id when this run is a bus rail. net stays null (no blame), but a same-id net may tap it. */
  rail?: string;
}

/** Net whose copper leg a-b comes too close to, or null if clear. Used to reorder. */
export function blamedFor(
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
  for (const line of lines) {
    for (let i = 1; i < line.pts.length; i++) {
      const near = nearestOn(a, b, line.pts[i - 1]!, line.pts[i]!);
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
export function padClearanceFor(tapeW: number, tapeMm: number): number {
  return tapeMm > 0 ? (PAD_CLEARANCE_MM * tapeW) / tapeMm : 0;
}

export function weedFloorFor(tapeW: number, tapeMm: number, sheet: SheetSpec): number {
  if (!(tapeW > 0)) return tapeW;
  return weedGapFor(tapeW, tapeMm, sheet);
}

/**
 * Required centreline spacing: max((wA + wB) / 2, weed). Equals tapeW for two full-width runs (tested).
 * Strict rule would be (wA + wB) / 2 + weed. Not used since it would change reach everywhere.
 */
export function gapNeeded(wA: number, wB: number, weed: number): number {
  return Math.max((wA + wB) / 2, weed);
}

/** Run width at fraction t along the segment ending at i, or full if none given */
function widthAt(widths: number[] | undefined, i: number, t: number, full: number): number {
  if (!widths || !widths.length) return full;
  const a = widths[i - 1] ?? widths[widths.length - 1] ?? full;
  const b = widths[i] ?? a;
  return a + (b - a) * t;
}

/** Distance from a point to a segment. */
export function ptSegDist(p: Vec2, a: Vec2, b: Vec2): number {
  const ax = b.x - a.x, ay = b.y - a.y, l2 = ax * ax + ay * ay;
  const t = l2 < 1e-18 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * ax + (p.y - a.y) * ay) / l2));
  return Math.hypot(p.x - (a.x + ax * t), p.y - (a.y + ay * t));
}
