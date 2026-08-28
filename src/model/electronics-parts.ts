/**
 * Placed part with its pads baked once from one transform, in flat pattern units. Port of svg-pcb
 * makeComponent. Rebuilt per pass and never cached, since tapeW moves every pad.
 */
import type { PlacedPart, Vec2 } from "./electronics.js";
import {
  carriesCopper, isTerminal, padAt, padNamed, padPoints, padSize, terminals,
  type Box, type Footprint,
} from "./footprint.js";
import { acrossPart, padAxis, seatSigns } from "./parts.js";
// circular import with electronics-routing.js, as netlist.ts has, to share partFit and acrossRun
import { acrossRun, partFit } from "./electronics-routing.js";

/** Placement `at = origin + m · padLocal`, m a row-major 2x2 since two-row parts can be mirrored. */
export interface Placement {
  origin: Vec2;
  m: [number, number, number, number];
}

/** One pad of a placed part, in flat units. */
export interface PlacedPad {
  /** Pad name in its footprint, e.g. "1", "GND", "throw_a". */
  name: string;
  /** Centre. */
  at: Vec2;
  /** True datasheet outline, placed. */
  outline: Vec2[];
  /** Extents, `w` across the long axis and `h` along it (see padRunBox). */
  size: Box;
  /** Whether it's copper, as opposed to a mechanical hole. */
  onCopper: boolean;
}

/** A placed part and all its pads, wired or not. */
export interface PlacedComponent {
  /** Index into Circuit.parts, the only link back since routed spans aren't index-aligned. */
  source: number;
  /** Library Component.id. */
  component: string;
  footprint: Footprint;
  placement: Placement;
  /** Every terminal in terminals(fp) order, unwired ones included since copper over them still shorts. */
  pads: PlacedPad[];
  /** Placed mounting holes. Drawn only, never cut. */
  drills: { at: Vec2; r: number }[];
}

/** Map a point in the footprint frame onto the sheet */
export function applyPlacement(p: Placement, local: Vec2): Vec2 {
  return {
    x: p.origin.x + p.m[0] * local.x + p.m[1] * local.y,
    y: p.origin.y + p.m[2] * local.x + p.m[3] * local.y,
  };
}

/** True when the placement is a reflection */
export function isMirrored(p: Placement): boolean {
  return p.m[0] * p.m[3] - p.m[1] * p.m[2] < 0;
}

/** Where a part's own frame lands on the sheet. Same result as netlist.ts padPosition, as one transform. */
export function placementOf(
  part: PlacedPart,
  fp: Footprint,
  tapeW: number,
  tapeMm: number,
): Placement {
  const k = tapeW / tapeMm;        // footprint mm → flat pattern units
  const s = part.flip ? -1 : 1;    // the authored half-turn: both axes negated, determinant +1
  const at = { x: part.x, y: part.y };

  // Seated part saved before seated parts had a rot: keep the old unrotated placement.
  // Moving parts in a file whose copper is already cut would be worse. Re-dropping the part fixes it.
  if (!part.free && part.rot === undefined) {
    return { origin: at, m: [k * s, 0, 0, k * s] };
  }

  const th = ((part.rot ?? 0) * Math.PI) / 180;
  const u = { x: Math.cos(th), y: Math.sin(th) };
  const across = acrossPart(fp);
  const ax = padAxis(fp);

  // In line: part lies along the run, turned by rot about the drop point.
  // Uses padAxis so footprints whose terminals run down y are not placed a quarter turn off.
  if (!across) {
    const c = k * s;
    const p0 = { x: -u.y, y: u.x };   // across the run
    // anchor on the middle of the pad span, since the drop point centres the part by its terminals
    const alongs = terminals(fp).map(([, q]) => ax.along(q));
    const mid = alongs.length ? (Math.min(...alongs) + Math.max(...alongs)) / 2 : 0;
    const origin = { x: at.x - u.x * c * mid, y: at.y - u.y * c * mid };
    // Columns are the images of footprint x and y. x is negated when along is y so this stays a rotation.
    return ax.alongIsY
      ? { origin, m: [-c * p0.x, c * u.x, -c * p0.y, c * u.y] }  // along = y, so y maps to the run
      : { origin, m: [c * u.x, c * p0.x, c * u.y, c * p0.y] };   // along = x
  }

  // Two rows: part is seated turned to the rail, anchored on the common pad half a gap back along rot
  const half = (partFit(fp).gap * k) / 2;
  const common = padNamed(fp, across.names.common);
  const c0 = ax.across(common), a0 = ax.along(common);
  // Signs come from seatSigns, shared with rowLeads. A real two-row part is seated by a rotation and
  // flip is a half-turn. A fabricated second row (three-terminal switch) keeps acrossRun's reading.
  const { sC, sA, fabricated } = seatSigns(fp, across)!;
  const turn = !fabricated && part.flip ? -1 : 1;
  // perpendicular turns the other way when alongIsY swaps axes, or one case becomes a reflection
  const q = ax.alongIsY ? { x: -u.y, y: u.x } : { x: u.y, y: -u.x };
  // Fabricated row keeps acrossRun's flip side. That is a reflection, but the part is symmetric.
  const p = fabricated && part.flip ? { x: -q.x, y: -q.y } : q;

  // u carries the footprint's across coordinate and p its along one, so columns swap with alongIsY
  const cu = sC * turn * k, cp = sA * turn * k;
  const m: [number, number, number, number] = ax.alongIsY
    ? [u.x * cu, p.x * cp, u.y * cu, p.y * cp]     // across = x, along = y
    : [p.x * cp, u.x * cu, p.y * cp, u.y * cu];    // across = y, along = x

  // fold the anchor offsets into origin so applyPlacement needs no special case
  const origin = {
    x: at.x - u.x * (c0 * cu + half) - p.x * (a0 * cp),
    y: at.y - u.y * (c0 * cu + half) - p.y * (a0 * cp),
  };
  return { origin, m };
}

/** A part with all its pads placed, like svg-pcb's makeComponent. Pure, rebuild per pass. */
export function placeComponent(
  part: PlacedPart,
  fp: Footprint,
  tapeW: number,
  tapeMm: number,
  source = 0,
): PlacedComponent {
  const placement = placementOf(part, fp, tapeW, tapeMm);
  const ax = padAxis(fp);
  const k = tapeW / tapeMm;

  const pads: PlacedPad[] = terminals(fp).map(([name, pad]) => {
    const local = padAt(pad);
    // Pad outline placed with the same transform as its centre.
    // padPoints is relative to the pad origin, padAt to the footprint's, and they add.
    const outline = padPoints(pad).map((q) =>
      applyPlacement(placement, { x: local.x + q.x, y: local.y + q.y }),
    );
    const raw = padSize(pad);
    return {
      name,
      at: applyPlacement(placement, local),
      outline,
      // normalised to the run: w across the rail, h along it
      size: ax.alongIsY ? { w: raw.h * k, h: raw.w * k } : { w: raw.w * k, h: raw.h * k },
      onCopper: carriesCopper(pad),
    };
  });

  const drills = Object.entries(fp)
    .filter(([name, pad]) => !isTerminal(name, pad) && pad.drill !== undefined)
    .map(([, pad]) => ({
      at: applyPlacement(placement, padAt(pad)),
      r: (pad.drill!.diameter * 25.4 * k) / 2,
    }));

  return { source, component: part.component, footprint: fp, placement, pads, drills };
}

/** Pad by name, or undefined. Like svg-pcb's Component.pad(name). */
export function padOf(c: PlacedComponent, name: string): PlacedPad | undefined {
  return c.pads.find((p) => p.name === name);
}
