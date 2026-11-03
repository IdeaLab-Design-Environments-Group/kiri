/** Where copper may stop: pad landings, LED seats, battery terminals. Widths come from tape-width.ts. */
import { type FlatFace, type GapEdge, type Vec2, pointInFace } from "./electronics.js";
import type { LedSeat, PadField, Terminals, Trace2D } from "./trace-types.js";
import { footprintById } from "./library.js";
import { type Pad, padAt, padSize } from "./footprint.js";
import { LED_GAP_FRAC, MIN_LAND_FRAC, MIN_WEED_MM, TAPE_MM, weedGapFor } from "./tape-width.js";
import { add, leftOf, len, scale, segPointDist, sub, unit } from "./trace-geometry.js";
import { inlineTerminals } from "./parts.js";

/** Tape width where it lands on pad, narrowed to leave the gap to mate, down to a cuttable floor */
export function landingWidth(pad: Vec2, mate: Vec2, tapeW: number, weed?: number): number {
  return landingWidthFor(Math.hypot(pad.x - mate.x, pad.y - mate.y), tapeW, weed);
}

/** landingWidth from a separation. Shared by LED legs and multi-pin terminals. */
export function landingWidthFor(sep: number, tapeW: number, weed?: number): number {
  return Math.max(tapeW * MIN_LAND_FRAC, Math.min(tapeW, padRoomFor(sep, tapeW, weed)));
}

/** Copper width at p: base narrowed by every field it is in. Shared by LED legs and multi-pin pads. */
export function narrowedTo(base: number, p: Vec2, fields: PadField[]): number {
  let w = base;
  for (const f of fields) {
    if (Math.hypot(p.x - f.at.x, p.y - f.at.y) > f.reach) continue;
    w = Math.min(w, f.safe);
  }
  return w;
}

/** Landing room before clamping, may be zero or negative. Use to report impossible landings. */
export function padRoomFor(sep: number, tapeW: number, weed = tapeW * LED_GAP_FRAC): number {
  return sep - weed;
}

/**
 * Tape width at each point of a run, narrowed on an LED pad whose partner leg is close.
 * Uses narrowedTo, the same rule as legWidths in net-routing.ts.
 */
export function stripWidths(
  t: Trace2D, tapeW: number, pads: { pwr: Vec2; gnd: Vec2 }[], tapeMm = TAPE_MM,
): number[] {
  const last = t.pts.length - 1;
  // tapeMm only converts the weed floor, which is fixed in mm. See weedGapFor.
  const weed = weedGapFor(tapeW, tapeMm);
  // reach tapeW: past a tape width the pad has no effect
  const fields = pads.map((pad) => {
    const own = t.net === "pwr" ? pad.pwr : pad.gnd;
    const mate = t.net === "pwr" ? pad.gnd : pad.pwr;
    return { at: own, safe: landingWidth(own, mate, tapeW, weed), reach: tapeW, mate };
  });
  return t.pts.map((p, i) => {
    // run ends square to the leg axis aren't narrowed, exempt per (point, pad) before narrowedTo
    const here =
      i === 0 || i === last
        ? fields.filter((f) => !squareToAxis(t.pts, i, f.at, f.mate))
        : fields;
    return narrowedTo(tapeW, p, here);
  });
}

/** Whether the run end at `i` lies along the line between an LED's two legs. */
function squareToAxis(pts: Vec2[], i: number, own: Vec2, mate: Vec2): boolean {
  const prev = i === 0 ? pts[1] : pts[pts.length - 2];
  if (!prev) return false;
  const seg = Math.hypot(pts[i]!.x - prev.x, pts[i]!.y - prev.y);
  const axisLen = Math.hypot(own.x - mate.x, own.y - mate.y);
  if (seg < 1e-12 || axisLen < 1e-12) return false;
  const dot =
    ((pts[i]!.x - prev.x) / seg) * ((own.x - mate.x) / axisLen) +
    ((pts[i]!.y - prev.y) / seg) * ((own.y - mate.y) / axisLen);
  return Math.abs(dot) > 0.99;   // within about 8 degrees of the axis
}

export const DEFAULT_LED = "LED_1206";

/** What an LED's footprint needs from the copper, in mm */
/** LED seating from its own footprint, or null if the library lacks the part. Read per LED. */
export function ledSeat(component: string = DEFAULT_LED): LedSeat | null {
  const footprint = footprintById(component);
  if (!footprint) return null;
  const ends = inlineTerminals(footprint);
  if (ends.length !== 2) return null;
  const [p, q] = ends as [Pad, Pad];
  const padW = padSize(p).w;
  const pitch = Math.abs(padAt(q).x - padAt(p).x);
  if (!(pitch > 0) || !(padW > 0)) return null;
  return { component, footprint, pitch, padW, gap: pitch - padW };
}

/**
 * Where a part's two copper ends go on this hinge, or null. Ends sit gap apart across the hinge midpoint.
 * Refused if the gap is under MIN_WEED_MM (LED_0603) or the copper end would leave the tile.
 */
export function seatLed(
  gap: GapEdge,
  faces: FlatFace[],
  seat: LedSeat,
  tapeW: number,
  /** Tape width in mm from tapeMmFor. Must come from the same call as tapeW. */
  tapeMm: number = TAPE_MM,
): [Vec2, Vec2] | null {
  if (seat.gap < MIN_WEED_MM) return null;
  const half = (seat.gap * tapeW) / tapeMm / 2; // millimetres into this pattern's units
  const [pa, pb] = gap.ends;
  const n = leftOf(unit(sub(pb, pa))); // unit normal to the hinge, sign fixed per face below
  const toward = (face: number): Vec2 => {
    const c = faces[face]?.centroid;
    const s = c && (n.x * (c.x - gap.point.x) + n.y * (c.y - gap.point.y)) < 0 ? -1 : 1;
    return add(gap.point, scale(n, s * half));
  };
  const padA = toward(gap.faceA);
  const padB = toward(gap.faceB);
  if (pointInFace(faces, padA) !== gap.faceA || pointInFace(faces, padB) !== gap.faceB) return null;
  // both corners of each leg's far end must be on some face, since seatLedLegs always lays the tape
  const reach = (seat.padW * tapeW) / tapeMm;
  const side = scale(unit(sub(pb, pa)), tapeW / 2);
  const legOn = (pad: Vec2, mate: Vec2): boolean => {
    const end = add(pad, scale(unit(sub(pad, mate)), reach));
    return [end, add(end, side), sub(end, side)].every((p) => pointInFace(faces, p) >= 0);
  };
  if (!legOn(padA, padB) || !legOn(padB, padA)) return null;
  return [padA, padB];
}

/** Wanted battery pad half-width, a bit over a trace. batteryTerminals shrinks it to fit the tile. */
export function terminalHalfWidth(tapeW: number): number {
  return tapeW * 0.6;
}

export function batteryTerminals(centre: Vec2, diag: number, poly?: Vec2[], tapeW: number = TAPE_MM): Terminals {
  // Pads either side of the battery centre, spaced in tape widths so a strip fits between them.
  // Size and spacing are clamped to the tile so pads never overhang.
  let half = terminalHalfWidth(tapeW);
  let h = half + tapeW * 0.7; // leaves a strip and 40% clearance between the two pads
  if (poly && poly.length >= 3) {
    let room = Infinity;
    for (let n = 0; n < poly.length; n++) {
      const d = segPointDist(poly[n]!, poly[(n + 1) % poly.length]!, centre);
      if (d < room) room = d;
    }
    // Pad far corner sits at (h + half, half). Shrink the pad to fit, never the spacing.
    const fit = (hh: number): boolean => Math.hypot(2 * hh + tapeW * 0.7, hh) <= room;
    while (half > tapeW * 0.2 && !fit(half)) half *= 0.85;
    h = half + tapeW * 0.7;
    // below the floor the pad stops shrinking, and if it still hangs off that gets reported
    const corners = [h, -h].flatMap((x) =>
      [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([sx, sy]) => ({
        x: centre.x + x + sx! * half,
        y: centre.y + sy! * half,
      })));
    if (corners.some((p) => !inPolygon(p, poly))) {
      return { pwr: { x: centre.x + h, y: centre.y }, gnd: { x: centre.x - h, y: centre.y }, half, overhang: true };
    }
  }
  return { pwr: { x: centre.x + h, y: centre.y }, gnd: { x: centre.x - h, y: centre.y }, half };
}

/** Even-odd point in polygon */
function inPolygon(p: Vec2, poly: Vec2[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]!, b = poly[j]!;
    if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}


// ---- the router -------------------------------------------------------------

/** A routed net: its walk, and the corridor waypoints it took. */
