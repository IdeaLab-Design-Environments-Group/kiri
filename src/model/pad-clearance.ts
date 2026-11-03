/** Segment geometry and pad keep-out for the declared-net router. Pure functions. */
import type { Vec2 } from "./electronics.js";
import { MIN_LAND_FRAC } from "./tape-width.js";
import type { NetPoint, PadObstacle } from "./netlist.js";
import type { PadField } from "./trace-types.js";

/**
 * Closest approach of two segments: distance plus parameters t and u.
 * Handles crossing segments, which a min over endpoint projections gets wrong. t, u give widths at that spot.
 */
export function nearestOn(
  p: Vec2, q: Vec2, r: Vec2, s: Vec2,
): { d: number; t: number; u: number } {
  const dx = q.x - p.x, dy = q.y - p.y;
  const ex = s.x - r.x, ey = s.y - r.y;
  const fx = p.x - r.x, fy = p.y - r.y;
  const a = dx * dx + dy * dy, b = dx * ex + dy * ey, c = ex * ex + ey * ey;
  const d = dx * fx + dy * fy, e = ex * fx + ey * fy;
  const den = a * c - b * b;

  if (dx === 0 && dy === 0) {
    // p-q is a point here: inline the degenerate branch, same arithmetic
    const at = (uu: number): number => Math.hypot(p.x - (r.x + ex * uu), p.y - (r.y + ey * uu));
    let w = c > 1e-18 ? Math.max(0, Math.min(1, e / c)) : 0;
    if (at(0) < at(w)) w = 0;
    if (at(1) < at(w)) w = 1;
    return { d: at(w), t: 0, u: w };
  }

  let t: number, u: number;
  if (den > 1e-18) {
    // not parallel: unconstrained closest approach, clamped onto both segments
    t = Math.max(0, Math.min(1, (b * e - c * d) / den));
    u = Math.max(0, Math.min(1, (a * e - b * d) / den));
    // clamping t moves the best u, so re-solve u for the clamped t and re-clamp
    u = c > 1e-18 ? Math.max(0, Math.min(1, (b * t + e) / c)) : 0;
    t = a > 1e-18 ? Math.max(0, Math.min(1, (b * u - d) / a)) : 0;
  } else {
    // parallel or degenerate: project all four endpoints and keep the nearest pairing
    const at = (tt: number, uu: number): number =>
      Math.hypot(p.x + dx * tt - (r.x + ex * uu), p.y + dy * tt - (r.y + ey * uu));
    const onRs = (tt: number): number => (c > 1e-18 ? Math.max(0, Math.min(1, (e + b * tt) / c)) : 0);
    const onPq = (uu: number): number => (a > 1e-18 ? Math.max(0, Math.min(1, (b * uu - d) / a)) : 0);
    t = 0;
    u = onRs(0);
    for (const [tt, uu] of [[1, onRs(1)], [onPq(0), 0], [onPq(1), 1]] as [number, number][]) {
      if (at(tt, uu) < at(t, u)) { t = tt; u = uu; }
    }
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

/** True if the pad is on this net or a same-part duplicate of one of its pads (XIAO ESP32C3) */
function padIsMine(pad: PadObstacle, mine: string, own: NetPoint[]): boolean {
  if (pad.net === mine) return true;
  // same part only, another part's overlapping pad is a different net
  return own.some((q) => q.part === pad.part && segToPoly(q.at, q.at, pad.outline) < 1e-9);
}

/**
 * Pad leg a-b would run over, or null. Own pads pass, other nets' and unwired pads block.
 * Margin is copper half-width plus PAD_CLEARANCE_MM, read per segment. See padCapAt.
 */
export function padHitBy(
  a: Vec2, b: Vec2, pads: ForeignPad[], gap: number, wa: number, wb: number,
): PadObstacle | null {
  const reach = Math.max(wa, wb) / 2 + gap;
  const x0 = Math.min(a.x, b.x), x1 = Math.max(a.x, b.x), y0 = Math.min(a.y, b.y), y1 = Math.max(a.y, b.y);
  for (const f of pads) {
    if (Math.max(f.x0 - x1, x0 - f.x1, f.y0 - y1, y0 - f.y1) >= reach) continue;
    if (segToPoly(a, b, f.pad.outline) < reach) return f.pad;
  }
  return null;
}

/** Foreign pad with its bbox, so far pads skip the outline distance */
export interface ForeignPad { pad: PadObstacle; x0: number; y0: number; x1: number; y1: number }

export function foreignPads(pads: PadObstacle[], mine: string, own: NetPoint[]): ForeignPad[] {
  return pads.filter((pad) => !padIsMine(pad, mine, own)).map((pad) => {
    const xs = pad.outline.map((q) => q.x), ys = pad.outline.map((q) => q.y);
    return { pad, x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
  });
}

/**
 * Widest copper at p before touching a foreign pad: 2 * (room - clearance), floored like landingWidthFor.
 * Lets legs narrow to squeeze between pins. Below the floor the gate refuses.
 */
export function padCapAt(p: Vec2, pads: ForeignPad[], gap: number, tapeW: number): number {
  // past half a tape beyond the clearance copper is full width, ignore farther pads
  const far = gap + tapeW / 2;
  let room = Infinity;
  for (const f of pads) {
    if (Math.max(f.x0 - p.x, p.x - f.x1, f.y0 - p.y, p.y - f.y1) >= Math.min(room, far)) continue;
    room = Math.min(room, segToPoly(p, p, f.pad.outline));
    if (room <= gap) break;
  }
  if (!Number.isFinite(room)) return tapeW;
  return Math.max(tapeW * MIN_LAND_FRAC, Math.min(tapeW, 2 * (room - gap)));
}

/**
 * Fields and foreign pads that can reach pts, filtered by bounding box. Exact, and order is kept.
 * Comparisons are negated so NaN keeps an entry.
 */
export function nearLeg(
  pts: Vec2[], fields: PadField[], pads: ForeignPad[], far: number,
): { fields: PadField[]; pads: ForeignPad[] } {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of pts) {
    x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
  }
  const boxGap = (fx0: number, fy0: number, fx1: number, fy1: number): number =>
    Math.max(fx0 - x1, x0 - fx1, fy0 - y1, y0 - fy1, 0);
  return {
    fields: fields.filter((f) => !(boxGap(f.at.x, f.at.y, f.at.x, f.at.y) > f.reach)),
    pads: pads.filter((f) => !(boxGap(f.x0, f.y0, f.x1, f.y1) >= far)),
  };
}
