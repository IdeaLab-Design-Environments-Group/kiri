/** Where a placed part's pads, body and holes land, at datasheet size. part-render.ts paints them. */
import type { Vec2 } from "./electronics.js";
// DEFAULT_LED comes from the router so there's one definition
import { DEFAULT_LED, acrossRun } from "./electronics-routing.js";
import { type Box, type Footprint, type Pad, holes, MM_PER_INCH, padAt, padSize, terminals } from "./footprint.js";
import { type AcrossPart, acrossPart, inlineNamedTerminals, padAxis, padRunBox, seatSigns } from "./parts.js";
import { R_1206, SW_SPDT } from "./footprints.generated.js";
import { footprintById } from "./library.js";
import { designators, partSvg } from "./part-render.js";

/** Part copper from manufacturer KiCad footprints via ocaml/kicad.ml. Moved common: see parts.ts. */
/** Footprints by component id, the id the circuit stores. */


/** LED for the cut files: cut ends of both nets' tape in flat coords, plus its part */
export interface LedPads {
  pwr: Vec2;
  gnd: Vec2;
  /** A Component.id. Missing means DEFAULT_LED, for LEDs saved before part choice. */
  component?: string;
}

/** Zeroed pads mean the router never reached this LED. */
const unplaced = (p: Vec2): boolean => p.x === 0 && p.y === 0;
/** Resistor drawing: grey leads over the full span onto the copper, black body over the gap. */
export interface ResistorShape {
  /** One contact per terminal: a segment with width. `name` is the footprint terminal name for lookup. */
  leads: {
    a: Vec2; b: Vec2; width: number; name?: string;
    /** Pad's footprint x runs across the run and y along it, for parts whose terminals run down y. */
    swap?: boolean;
  }[];
  /** Body, square across the run. */
  body: { x: number; y: number; w: number; h: number; angle: number; cx: number; cy: number };
  /** Mounting holes, if any. Drawn only, cutting holes is the user's call. */
  holes?: { c: Vec2; r: number }[];
  /** Copper window under an SPDT idle pin, as a closed ring in sheet coords. Doesn't sever the run. */
  notch?: Vec2[];
}

/**
 * Draw a library part on the break it bridges, `a` and `b` being the cut ends in sheet coords.
 * The form comes from acrossPart, which the router also uses. Sizes from the footprint.
 */
export function partShape(
  fp: Footprint, a: Vec2, b: Vec2, flip?: boolean,
  /**
   * Set when the frame of `a` and `b` reverses orientation (see frameMirrored). Sheet frames flip Y,
   * so a perpendicular flips too and the part would come out mirrored vs placementOf.
   */
  frameFlipped?: boolean,
): ResistorShape | null {
  const ts = inlineNamedTerminals(fp);
  if (ts.length < 2) return null;
  const dx = b.x - a.x, dy = b.y - a.y;
  const L = Math.hypot(dx, dy);
  if (L < 1e-9) return null;
  const ux = dx / L, uy = dy / L;
  const across = acrossPart(fp);
  return across
    ? rowShape(fp, across, a, ux, uy, flip, frameFlipped)
    : inlineShape(fp, ts, a, b, ux, uy, dx, dy, frameFlipped);
}

/** Whether a flat-to-sheet transform reverses orientation, found by sampling three points. */
export function frameMirrored(T: (p: Vec2) => Vec2): boolean {
  const o = T({ x: 0, y: 0 }), x = T({ x: 1, y: 0 }), y = T({ x: 0, y: 1 });
  return (x.x - o.x) * (y.y - o.y) - (y.x - o.x) * (x.y - o.y) < 0;
}

/** In-line form: all terminals at part pitch centred on the break, end leads a pad past each cut end. */
function inlineShape(
  fp: Footprint, ts: [string, Pad][],
  a: Vec2, b: Vec2, ux: number, uy: number, dx: number, dy: number,
  frameFlipped?: boolean,
): ResistorShape {
  const ax = padAxis(fp);
  const pad = padSize(ts[0]![1]);
  const L = Math.hypot(dx, dy);
  // across the run, corrected for a mirrored frame
  const fs = frameFlipped ? -1 : 1;
  const px = -uy * fs, py = ux * fs;     // across the run
  const over = ax.alongIsY ? pad.h : pad.w;  // contact length along the run, the pad's own
  const bodyW = (ax.alongIsY ? pad.w : pad.h) * 0.85;  // the body, a little inside its contacts
  // body spans the break and laps onto each contact
  const bodyL = L + over * 0.5;
  const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  // outer two contacts at the cut ends, across the full tape width
  const endA = { x: a.x - ux * (over / 2), y: a.y - uy * (over / 2) };
  const endB = { x: b.x + ux * (over / 2), y: b.y + uy * (over / 2) };
  // Inner terminals in proportion along the part, the datasheet pitch on a library-part break.
  // Fixed-width switch and resistor breaks don't get that guarantee.
  const first = ax.along(ts[0]![1]), last = ax.along(ts[ts.length - 1]![1]);
  const span = last - first;
  const leads = ts.map(([name, t], i) => {
    const size = padSize(t);
    // pad extents by the drawn axis, pin headers run down y
    const alongExt = ax.alongIsY ? size.h : size.w;
    const acrossExt = ax.alongIsY ? size.w : size.h;
    // degenerate part with all terminals at one point, fall back to two contacts
    const f = Math.abs(span) < 1e-9 ? (i === 0 ? 0 : 1) : (ax.along(t) - first) / span;
    const o = ax.across(t);
    const c = {
      x: endA.x + (endB.x - endA.x) * f + px * o,
      y: endA.y + (endB.y - endA.y) * f + py * o,
    };
    return {
      a: { x: c.x - px * acrossExt / 2, y: c.y - py * acrossExt / 2 },
      b: { x: c.x + px * acrossExt / 2, y: c.y + py * acrossExt / 2 },
      width: alongExt,
      name,
      ...(ax.alongIsY ? { swap: true } : {}),
    };
  });
  return {
    leads,
    body: {
      x: mid.x - bodyL / 2, y: mid.y - bodyW / 2, w: bodyL, h: bodyW,
      angle: (Math.atan2(dy, dx) * 180) / Math.PI, cx: mid.x, cy: mid.y,
    },
  };
}

/**
 * Two-row form: rail arrives at one row and leaves at the other. Common at the near end, live throw
 * at the far end, idle a pitch the other way. Body offset clear of the pad rows.
 */
/**
 * Every terminal of a two-row part, mapped rigidly from the footprint anchored on the common pad.
 * Returns null for one-row parts, which stay on the switch path. Two USB micro/mini B parts still wrong.
 */
function rowLeads(
  fp: Footprint,
  names: { common: string; live: string; idle: string },
  a: Vec2, ux: number, uy: number, px: number, py: number,
  pad: (c: Vec2, size?: Box) => { a: Vec2; b: Vec2; width: number },
  flip?: boolean,
  frameFlipped?: boolean,
): { a: Vec2; b: Vec2; width: number; name: string }[] | null {
  const ax = padAxis(fp);
  const ts = terminals(fp);
  const common = ts.find(([n]) => n === names.common)?.[1];
  const live = ts.find(([n]) => n === names.live)?.[1];
  if (!common || !live) return null;

  const c0 = ax.across(common), a0 = ax.along(common);
  const dC = ax.across(live) - c0;
  if (Math.abs(dC) < 1e-9) return null; // one row: the separation is fabricated, not measured

  // Signs from parts.ts seatSigns. A local copy read sA off `live` and mirrored 60 of 87 parts.
  const seat = seatSigns(fp);
  if (!seat) return null;
  const { sC, sA } = seat;
  // a rotation, so flip is a half-turn negating both signs. px/py still place body, pegs and fallback
  const turn = flip ? -1 : 1;
  // reversed when alongIsY swaps the footprint axes, same as placementOf
  const fs = frameFlipped ? -1 : 1;
  const qx = (ax.alongIsY ? -uy : uy) * fs, qy = (ax.alongIsY ? ux : -ux) * fs;

  return ts.map(([name, t]) => {
    const along = (ax.across(t) - c0) * sC * turn;   // the part's row axis runs along the rail
    const across = (ax.along(t) - a0) * sA * turn;   // and its pad axis runs across it
    const c = { x: a.x + ux * along + qx * across, y: a.y + uy * along + qy * across };
    // pad sizes normalised to the run axes, see padRunBox
    return { ...pad(c, padRunBox(ax, t)), name };
  });
}

function rowShape(
  fp: Footprint, g: AcrossPart, a: Vec2, ux: number, uy: number, flip?: boolean,
  frameFlipped?: boolean,
): ResistorShape {
  // toward the live throw, router's side was chosen in flat units so correct for a mirrored frame
  const fs = frameFlipped ? -1 : 1;
  const across = acrossRun({ x: ux, y: uy }, flip);
  const px = across.x * fs, py = across.y * fs;
  // common on the near edge, throws a pitch either side on the far edge. Only one gets a land
  const names = g.names;
  const p0 = g.pad;
  const common = a;
  // throws sit rowSep from the common, the far cut end is a neck further back
  const row = { x: a.x + ux * g.rowSep, y: a.y + uy * g.rowSep };
  const live = { x: row.x + px * g.pitch, y: row.y + py * g.pitch };
  const idle = { x: row.x - px * g.pitch, y: row.y - py * g.pitch };
  // The housing spans both rows, centred between them.
  const cx = (a.x + row.x) / 2, cy = (a.y + row.y) / 2;
  // across the rail out to the throw centres, so each terminal half overlaps a housing corner
  const bodyL = 2 * g.pitch;
  // along the rail, edge to edge between the pad rows so each terminal half overhangs
  const bodyW = g.rowSep;
  // A pad at its own size: `w` across the part's long axis, `h` along the rail.
  const pad = (c: Vec2, size: Box = p0): { a: Vec2; b: Vec2; width: number } => {
    const half = size.h / 2;
    return {
      a: { x: c.x - ux * half, y: c.y - uy * half },
      b: { x: c.x + ux * half, y: c.y + uy * half },
      width: size.w,
    };
  };
  // The mounting holes, on the body's own centre line. Drawn, never cut.
  const pegs = holes(fp).map((h) => {
    const at = padAt(h);
    return {
      c: { x: cx + ux * at.x + px * at.y, y: cy + uy * at.x + py * at.y },
      r: (h.drill!.diameter * MM_PER_INCH) / 2,
    };
  });
  return {
    leads: rowLeads(fp, names, a, ux, uy, px, py, pad, flip, frameFlipped) ?? [
      { ...pad(idle), name: names.idle },
      { ...pad(common), name: names.common },
      { ...pad(live), name: names.live },
    ],
    body: {
      x: cx - bodyL / 2, y: cy - bodyW / 2, w: bodyL, h: bodyW,
      angle: (Math.atan2(py, px) * 180) / Math.PI, cx, cy,
    },
    ...(pegs.length ? { holes: pegs } : {}),
  };
}

/** 1206 chip resistor on its break. */
export function resistorShape(a: Vec2, b: Vec2, frameFlipped?: boolean): ResistorShape | null {
  return partShape(R_1206, a, b, undefined, frameFlipped);
}

/** SPDT slide switch on its break. */
export function switchShape(a: Vec2, b: Vec2, flip?: boolean, frameFlipped?: boolean): ResistorShape | null {
  return partShape(SW_SPDT, a, b, flip, frameFlipped);
}

/** One placed part drawn like a PCB tool, via partSvg. This file only owns placement. */
function partMarks(fp: Footprint, sh: ResistorShape, designator: string): string[] {
  return partSvg(fp, sh, designator);
}

/** A library part on a break: component id and the two cut ends. Id so it doesn't go stale on regen. */
export interface PlacedPartMark {
  component: string;
  a: Vec2;
  b: Vec2;
  flip?: boolean;
}

/** partShape for a placed part, or null if its component isn't in the library. */
export function partShapeOf(r: PlacedPartMark, T: (p: Vec2) => Vec2): ResistorShape | null {
  const fp = footprintById(r.component);
  // T flips Y, so pass the orientation in
  return fp ? partShape(fp, T(r.a), T(r.b), r.flip, frameMirrored(T)) : null;
}

/** A part to draw: footprint, component id, and the break. */
export interface DrawnPart {
  component: string;
  fp: Footprint;
  a: Vec2;
  b: Vec2;
  flip?: boolean;
}

/** All parts a cut file draws, in fixed order so designators match. Unknown parts dropped here. */
export function drawnParts(
  resistors: { a: Vec2; b: Vec2 }[],
  switches: { a: Vec2; b: Vec2; flip?: boolean }[],
  parts: PlacedPartMark[],
  leds: LedPads[] = [],
): DrawnPart[] {
  return [
    ...resistors.map((r) => ({ component: "R_1206", fp: R_1206, a: r.a, b: r.b })),
    ...switches.map((s) => ({ component: "SW_SPDT", fp: SW_SPDT, a: s.a, b: s.b, flip: s.flip })),
    ...parts.flatMap((p) => {
      const fp = footprintById(p.component);
      return fp ? [{ component: p.component, fp, a: p.a, b: p.b, flip: p.flip }] : [];
    }),
    // LEDs last, same order as the canvas so designators match. Unseated LEDs dropped.
    ...leds.flatMap((l) => {
      const id = l.component ?? DEFAULT_LED;
      const fp = footprintById(id);
      if (!fp || unplaced(l.pwr) || unplaced(l.gnd)) return [];
      // anode (pad 1) at the PWR end
      return [{ component: id, fp, a: l.pwr, b: l.gnd }];
    }),
  ];
}

/** Parts layer. Designators go only to parts that get a shape, so numbering doesn't skip. */
export function partsLayer(drawn: DrawnPart[], T: (p: Vec2) => Vec2): string[] {
  const placed: { d: DrawnPart; sh: ResistorShape }[] = [];
  for (const d of drawn) {
    const sh = partShape(d.fp, T(d.a), T(d.b), d.flip);
    if (sh) placed.push({ d, sh });
  }
  const names = designators(placed.map((p) => p.d));
  return placed.flatMap((p, i) => partMarks(p.d.fp, p.sh, names[i] ?? ""));
}

/** Winding-number containment, so self-crossing runs count their overlap lobes as copper. */
/** Mean of a ring's corners, enough to find which strip a small window is in. */
export function centreOf(ring: Vec2[]): Vec2 {
  let x = 0, y = 0;
  for (const p of ring) { x += p.x; y += p.y; }
  return { x: x / ring.length, y: y / ring.length };
}

export function pointInRing(p: Vec2, ring: Vec2[]): boolean {
  let wind = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[j]!, b = ring[i]!;
    const side = (b.x - a.x) * (p.y - a.y) - (p.x - a.x) * (b.y - a.y);
    if (a.y <= p.y) {
      if (b.y > p.y && side > 0) wind++;
    } else if (b.y <= p.y && side < 0) wind--;
  }
  return wind !== 0;
}
