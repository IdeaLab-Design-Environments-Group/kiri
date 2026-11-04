/** Flat-pattern segment math shared by the routing modules. Plain geometry only, pattern units. */
import { type FlatFace, type Vec2, dist2 } from "./electronics.js";

/** Position key for marking occupied hinges, rounded well below feature size */
export const ptKey = (p: Vec2): string => `${Math.round(p.x * 1e6)}_${Math.round(p.y * 1e6)}`;

// ---- small vector helpers ---------------------------------------------------

export const sub = (a: Vec2, b: Vec2): Vec2 => ({ x: a.x - b.x, y: a.y - b.y });
export const add = (a: Vec2, b: Vec2): Vec2 => ({ x: a.x + b.x, y: a.y + b.y });
export const scale = (a: Vec2, k: number): Vec2 => ({ x: a.x * k, y: a.y * k });
export const cross = (a: Vec2, b: Vec2): number => a.x * b.y - a.y * b.x;
export const len = (a: Vec2): number => Math.hypot(a.x, a.y);

export function unit(a: Vec2): Vec2 {
  const l = len(a);
  return l < 1e-12 ? { x: 1, y: 0 } : { x: a.x / l, y: a.y / l };
}

/** Left normal (90° CCW) */
export const leftOf = (d: Vec2): Vec2 => ({ x: -d.y, y: d.x });

/** Midpoint of two points. */
export const mid = (a: Vec2, b: Vec2): Vec2 => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

/** Same point within the tolerance ptKey rounds at */
export const near = (a: Vec2, b: Vec2): boolean => Math.hypot(a.x - b.x, a.y - b.y) < 1e-6;

/** Pattern origin, where an unplaced point sits */
export const isOrigin = (p: Vec2): boolean => p.x === 0 && p.y === 0;

/** Side of the ray origin + t·dir that p is on: +1 left, -1 right */
export function sideOf(origin: Vec2, dir: Vec2, p: Vec2): number {
  const c = cross(dir, sub(p, origin));
  return c >= 0 ? 1 : -1;
}

// ---- crossings --------------------------------------------------------------

/** Does segment ab properly cross any of the polylines */
export function crossesAny(a: Vec2, b: Vec2, lines: Vec2[][]): boolean {
  const minX = Math.min(a.x, b.x), maxX = Math.max(a.x, b.x);
  const minY = Math.min(a.y, b.y), maxY = Math.max(a.y, b.y);

  for (const line of lines) {
    if (line.length < 2) continue;
    for (let i = 1; i < line.length; i++) {
      const c = line[i - 1]!, d = line[i]!;
      if (maxX < Math.min(c.x, d.x) || minX > Math.max(c.x, d.x)) continue;
      if (maxY < Math.min(c.y, d.y) || minY > Math.max(c.y, d.y)) continue;
      if (segsCross(a, b, c, d)) return true;
    }
  }
  return false;
}

/** Proper crossing of ab and cd. Shared endpoints and collinear touches do not count. */
export function segsCross(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  if (Math.max(a.x, b.x) < Math.min(c.x, d.x) || Math.min(a.x, b.x) > Math.max(c.x, d.x)) return false;
  if (Math.max(a.y, b.y) < Math.min(c.y, d.y) || Math.min(a.y, b.y) > Math.max(c.y, d.y)) return false;
  const d1 = cross(sub(b, a), sub(c, a));
  const d2 = cross(sub(b, a), sub(d, a));
  const d3 = cross(sub(d, c), sub(a, c));
  const d4 = cross(sub(d, c), sub(b, c));
  if (d1 === 0 || d2 === 0 || d3 === 0 || d4 === 0) return false;
  return (d1 > 0) !== (d2 > 0) && (d3 > 0) !== (d4 > 0);
}

/** Whether ab touches any of the polylines at all, by segsMeet */
export function meetsAny(a: Vec2, b: Vec2, lines: Vec2[][]): boolean {
  for (const line of lines) {
    for (let i = 1; i < line.length; i++) {
      if (segsMeet(a, b, line[i - 1]!, line[i]!)) return true;
    }
  }
  return false;
}

/** Whether ab and cd share any point: crossing, shared end, end on segment or overlap. Tolerance as near. */
export function segsMeet(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  // bbox reject first, most chord and segment pairs are far apart
  const tol = 1e-6;
  if (Math.max(a.x, b.x) < Math.min(c.x, d.x) - tol || Math.max(c.x, d.x) < Math.min(a.x, b.x) - tol) return false;
  if (Math.max(a.y, b.y) < Math.min(c.y, d.y) - tol || Math.max(c.y, d.y) < Math.min(a.y, b.y) - tol) return false;
  return segNearSeg(a, b, c, d) < tol;
}

/** Does polyline pts properly cross segment cd */
export function polyCrosses(pts: Vec2[], c: Vec2, d: Vec2): boolean {
  for (let i = 1; i < pts.length; i++) {
    if (segsCross(pts[i - 1]!, pts[i]!, c, d)) return true;
  }
  return false;
}

/** Whether two segments share an endpoint, to within a rounding of it. */
export function sharesEnd(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const same = (p: Vec2, q: Vec2): boolean => Math.abs(p.x - q.x) < 1e-9 && Math.abs(p.y - q.y) < 1e-9;
  return same(a, c) || same(a, d) || same(b, c) || same(b, d);
}

/** Where the infinite lines through ab and cd meet, or null when they are parallel. */
export function intersection(a: Vec2, b: Vec2, c: Vec2, d: Vec2): Vec2 | null {
  const r = sub(b, a), sVec = sub(d, c);
  const den = cross(r, sVec);
  if (Math.abs(den) < 1e-12) return null;
  const t = cross(sub(c, a), sVec) / den;
  return { x: a.x + r.x * t, y: a.y + r.y * t };
}

// ---- distances --------------------------------------------------------------

/** Distance from p to segment ab */
export function segPointDist(a: Vec2, b: Vec2, p: Vec2): number {
  const ab = sub(b, a);
  const L2 = ab.x * ab.x + ab.y * ab.y;
  const t = L2 < 1e-18 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * ab.x + (p.y - a.y) * ab.y) / L2));
  return len(sub(p, { x: a.x + ab.x * t, y: a.y + ab.y * t }));
}

/** Distance from r to segment ab. segPointDist with the point last. */
export function distToSeg(r: Vec2, a: Vec2, b: Vec2): number {
  const dx = b.x - a.x, dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  if (l2 < 1e-18) return len(sub(r, a));
  const t = Math.max(0, Math.min(1, ((r.x - a.x) * dx + (r.y - a.y) * dy) / l2));
  return Math.hypot(r.x - (a.x + t * dx), r.y - (a.y + t * dy));
}

/** Closest approach of segments ab and cd, 0 if they intersect */
export function segNearSeg(a: Vec2, b: Vec2, c: Vec2, d: Vec2): number {
  if (segsCross(a, b, c, d)) return 0;
  return Math.min(
    segPointDist(a, b, c), segPointDist(a, b, d),
    segPointDist(c, d, a), segPointDist(c, d, b),
  );
}

/** Closest approach from `p` to the polyline `pts`. */
export function nearPolyline(pts: Vec2[], p: Vec2): number {
  let best = Infinity;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!, b = pts[i]!;
    if (p.x < Math.min(a.x, b.x) - best || p.x > Math.max(a.x, b.x) + best) continue;
    if (p.y < Math.min(a.y, b.y) - best || p.y > Math.max(a.y, b.y) + best) continue;
    const d = segPointDist(a, b, p);
    if (d < best) best = d;
  }
  return best;
}

/** Whether `p` comes within `tol` of the polyline `pts`. Short-circuits on first hit. */
export function isNearPolyline(pts: Vec2[], p: Vec2, tol: number): boolean {
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!, b = pts[i]!;
    if (p.x < Math.min(a.x, b.x) - tol || p.x > Math.max(a.x, b.x) + tol) continue;
    if (p.y < Math.min(a.y, b.y) - tol || p.y > Math.max(a.y, b.y) + tol) continue;
    if (segPointDist(a, b, p) <= tol) return true;
  }
  return false;
}

// ---- polylines --------------------------------------------------------------

/** Trim back of length off the end of a polyline */
export function trimEnd(pts: Vec2[], back: number): Vec2[] {
  let left = back;
  const out = [...pts];
  while (out.length >= 2) {
    const a = out[out.length - 2]!, b = out[out.length - 1]!;
    const l = len(sub(b, a));
    if (l > left) {
      const f = (l - left) / l;
      out[out.length - 1] = { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f };
      return out;
    }
    left -= l;
    out.pop();
  }
  return out;
}

/** Drop consecutive duplicate points to avoid zero-length segments */
export function dedupe(pts: Vec2[]): Vec2[] {
  const out: Vec2[] = [];
  for (const p of pts) {
    const last = out[out.length - 1];
    if (last && dist2(last, p) < 1e-9) continue; // `dist2` is the distance, not its square
    out.push(p);
  }
  return out;
}

/** Pattern bbox diagonal, the unit router prices are quoted in */
export function patternDiag(faces: FlatFace[]): number {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const f of faces) {
    for (const p of f.poly) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
  }
  if (!Number.isFinite(minX)) return 1;
  return Math.hypot(maxX - minX, maxY - minY) || 1;
}

/** Square-ended strips overlap test (separating axes), or closer than margin if given */
export function stripsOverlap(a: Vec2, b: Vec2, c: Vec2, d: Vec2, wa: number, wb: number, margin = 0): boolean {
  if (len(sub(b, a)) < 1e-12 || len(sub(d, c)) < 1e-12) return false;
  const quad = (p: Vec2, q: Vec2, w: number): Vec2[] => {
    const u = unit(sub(q, p));
    const n = scale({ x: -u.y, y: u.x }, w / 2);
    return [add(p, n), add(q, n), sub(q, n), sub(p, n)];
  };
  const P = quad(a, b, wa), Q = quad(c, d, wb);
  for (const poly of [P, Q]) {
    for (let i = 0; i < 2; i++) {
      const e = sub(poly[i + 1]!, poly[i]!);
      const along = (pts: Vec2[]): number[] => pts.map((p) => p.y * e.x - p.x * e.y);
      const pp = along(P), qq = along(Q);
      if (Math.max(...pp) <= Math.min(...qq) + 1e-12 || Math.max(...qq) <= Math.min(...pp) + 1e-12) {
        return margin > 0 && P.some((p, i) =>
          Q.some((q, j) => segNearSeg(p, P[(i + 1) % 4]!, q, Q[(j + 1) % 4]!) < margin));
      }
    }
  }
  return true;
}
