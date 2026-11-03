/**
 * Maps footprint pad numbers to roles for the router.
 * The SPDT's common is reflected to the opposite edge so the rail runs straight through.
 */
import { LED_1206, R_1206, SW_SPDT } from "./footprints.generated.js";
import {
  holes,
  padAt,
  padNamed,
  padSize,
  terminals,
  type Box,
  type Footprint,
  type Pad,
  type Vec2,
} from "./footprint.js";

/** A two-terminal part in line with the rail: the tape runs in one pad and out the other. */
export interface InlinePart {
  footprint: Footprint;
  /** Centre to centre between the terminals, in millimetres. */
  pitch: number;
  /** Bare pattern between them, the copper the part replaces */
  gap: number;
  /** How big one terminal is. */
  pad: { w: number; h: number };
}

function inline(fp: Footprint, a: string, b: string): InlinePart {
  const [p, q] = [padNamed(fp, a), padNamed(fp, b)];
  const pad = padSize(p);
  const pitch = Math.abs(padAt(q).x - padAt(p).x);
  return { footprint: fp, pitch, gap: pitch - pad.w, pad };
}

/** The 1206 LED. Pad 1 is the anode, pad 2 the cathode. */
export const LED = inline(LED_1206, "1", "2");

/** The 1206 chip resistor. */
export const RESISTOR = inline(R_1206, "1", "2");

/** SPDT slide switch with the common moved across, see file header */
export const SPDT = (() => {
  const throwA = padNamed(SW_SPDT, "1");
  const commonPad = padNamed(SW_SPDT, "2");
  const throwB = padNamed(SW_SPDT, "3");
  const pad = padSize(throwA);
  const row = padAt(throwA);
  /** The common, reflected to the far edge: same x, opposite y. */
  const common: Vec2 = { x: padAt(commonPad).x, y: -padAt(commonPad).y };
  return {
    footprint: SW_SPDT,
    /** Centre to centre along the row, throw to the common's column */
    pitch: Math.abs(padAt(throwB).x - padAt(commonPad).x),
    /** Across the part, common row to throw row, set by the reflection */
    rowSep: row.y - common.y,
    /** How far the throws stand off the part's origin. */
    offset: row.y,
    pad,
    common,
    throwA: padAt(throwA),
    throwB: padAt(throwB),
  };
})();

/** Max distance across the part for two terminals to share a row, mm. Closest rows are 5.5mm apart. */
const ROW_TOL_MM = 0.05;

/** Axis a part's terminals run along, read from the pads. Pin headers run down y. */
const AXIS_CACHE = new WeakMap<Footprint, PadAxis>();
const ACROSS_CACHE = new WeakMap<Footprint, { v: AcrossPart | null }>();

export function padAxis(fp: Footprint): PadAxis {
  const hit = AXIS_CACHE.get(fp);
  if (hit) return hit;
  const made = readPadAxis(fp);
  AXIS_CACHE.set(fp, made);
  return made;
}

/** Both readings cached per footprint object, since placement can't change them */
function readPadAxis(fp: Footprint): PadAxis {
  const at = terminals(fp).map(([, p]) => padAt(p));
  // pick the axis giving fewer rows. Largest spread misreads two-row parts.
  const groups = (v: number[]): number => {
    const seen: number[] = [];
    for (const x of v) if (!seen.some((s) => Math.abs(s - x) <= ROW_TOL_MM)) seen.push(x);
    return seen.length;
  };
  // ties go to x
  return groups(at.map((p) => p.x)) < groups(at.map((p) => p.y))
    ? { alongIsY: true, along: (p) => padAt(p).y, across: (p) => padAt(p).x }
    : { alongIsY: false, along: (p) => padAt(p).x, across: (p) => padAt(p).y };
}

/** Footprint orientation and pad accessors. alongIsY says which pad extent runs along the rail. */
export interface PadAxis {
  alongIsY: boolean;
  along: (p: Pad) => number;
  across: (p: Pad) => number;
}

/** The part's terminals grouped into rows across it, near side first. */
function terminalRows(fp: Footprint, ax = padAxis(fp)): { y: number; pads: Pad[] }[] {
  const rows: { y: number; pads: Pad[] }[] = [];
  for (const [, pad] of terminals(fp)) {
    const y = ax.across(pad);
    const row = rows.find((r) => Math.abs(r.y - y) <= ROW_TOL_MM);
    if (row) row.pads.push(pad);
    else rows.push({ y, pads: [pad] });
  }
  return rows.sort((a, b) => a.y - b.y);
}

/** A part the rail steps ACROSS: in at one row, out at the other. The switch, generalised. */
export interface AcrossPart {
  /** The terminals this reading picked, by their own names in the footprint. */
  names: { common: string; live: string; idle: string };
  /** Across the part, common row to throw row, in millimetres. */
  rowSep: number;
  /** Centre to centre along the throw row, the common's column to the throw the rail leaves by. */
  pitch: number;
  /** One terminal in run axes via padRunBox: w across the rail, h along it */
  pad: Box;
}

/** Across-part geometry from the footprint, or null for in-line parts. Router and export share it. */
export function acrossPart(fp: Footprint): AcrossPart | null {
  const hit = ACROSS_CACHE.get(fp);
  if (hit) return hit.v;
  const made = readAcrossPart(fp);
  // boxed so a cached null counts as an answer, and most of the library is null
  ACROSS_CACHE.set(fp, { v: made });
  return made;
}

function readAcrossPart(fp: Footprint): AcrossPart | null {
  const ax = padAxis(fp);
  const rows = terminalRows(fp, ax);
  if (rows.length === 1) {
    const row = rows[0]!;
    // exactly three: the switch reflection only, and a rail passes at most three terminals
    if (row.pads.length !== 3 || Math.abs(row.y) <= ROW_TOL_MM || holes(fp).length === 0) return null;
    const byX = [...row.pads].sort((a, b) => ax.along(a) - ax.along(b));
    const common = byX[Math.floor(byX.length / 2)]!;
    const live = byX[byX.length - 1]!;
    const idle = byX[0]!;
    return {
      names: nameOf(fp, common, live, idle),
      // The reflection, and nothing else: same column, opposite side.
      rowSep: ax.across(live) + ax.across(common),
      pitch: Math.abs(ax.along(live) - ax.along(common)),
      pad: padRunBox(ax, live),
    };
  }
  if (rows.length < 2) return null;
  // two rows: rail arrives at the sparser row, leaves at the throw furthest from the common
  const [near, far] = rows[0]!.pads.length <= rows[rows.length - 1]!.pads.length
    ? [rows[0]!, rows[rows.length - 1]!]
    : [rows[rows.length - 1]!, rows[0]!];
  const common = [...near.pads].sort((a, b) => ax.along(a) - ax.along(b))[Math.floor(near.pads.length / 2)]!;
  const byReach = [...far.pads].sort(
    (a, b) => Math.abs(ax.along(a) - ax.along(common)) - Math.abs(ax.along(b) - ax.along(common)),
  );
  const live = byReach[byReach.length - 1]!;
  // with one throw, idle is the live throw so naming stays total
  const idle = byReach.length > 1 ? byReach[0]! : live;
  return {
    names: nameOf(fp, common, live, idle),
    rowSep: Math.abs(ax.across(live) - ax.across(common)),
    pitch: Math.abs(ax.along(live) - ax.along(common)),
    pad: padRunBox(ax, live),
  };
}

/**
 * Pad extents in the run's axes. Across-parts sit turned, so the footprint's along is the run's across.
 * Not for in-line parts, where no transpose happens.
 */
export function padRunBox(ax: PadAxis, p: Pad): Box {
  const s = padSize(p);
  return ax.alongIsY ? { w: s.h, h: s.w } : { w: s.w, h: s.h };
}

/** Look three chosen pads back up by the names the footprint gives them. */
function nameOf(
  fp: Footprint, common: Pad, live: Pad, idle: Pad,
): { common: string; live: string; idle: string } {
  const find = (target: Pad): string => terminals(fp).find(([, p]) => p === target)?.[0] ?? "";
  return { common: find(common), live: find(live), idle: find(idle) };
}

/** In-line terminals, outermost first */
export function inlineTerminals(fp: Footprint): Pad[] {
  return inlineNamedTerminals(fp).map(([, p]) => p);
}

/** Middle of an in-line part's outer-pad gap along its axis, mm. Differs from the pad centres' middle. */
export function inlineGapMid(fp: Footprint): number {
  const row = inlineTerminals(fp), ax = padAxis(fp);
  if (!row.length) return 0;
  const ext = (p: Pad): number => (ax.alongIsY ? padSize(p).h : padSize(p).w);
  const first = row[0]!, last = row[row.length - 1]!;
  return (ax.along(first) + ext(first) / 2 + ax.along(last) - ext(last) / 2) / 2;
}

/** Same, keeping each terminal's name for pad labels */
export function inlineNamedTerminals(fp: Footprint): [string, Pad][] {
  const ax = padAxis(fp);
  return terminals(fp).sort((a, b) => ax.along(a[1]) - ax.along(b[1]));
}

/**
 * Signs for seating a two-row part: sC maps the footprint's across axis along the rail, sA its along axis
 * across it. sA = sC keeps the placement a rotation, never a mirror.
 * fabricated: acrossPart invented the second row, so sA keeps the old live-based reading.
 */
export interface SeatSigns {
  /** The footprint's across-axis, onto the run. */
  sC: number;
  /** Its along-axis, onto the across-run direction. Equal to `sC` unless the second row is fabricated. */
  sA: number;
  /** Whether acrossPart invented the second row, see above */
  fabricated: boolean;
}

/** The signs for this footprint, or `null` if the rail does not step across it. */
export function seatSigns(fp: Footprint, g: AcrossPart | null = acrossPart(fp)): SeatSigns | null {
  if (!g) return null;
  const ax = padAxis(fp);
  const common = padNamed(fp, g.names.common);
  const live = padNamed(fp, g.names.live);
  const dC = ax.across(live) - ax.across(common);
  // same test rowLeads uses to refuse a fabricated row
  if (Math.abs(dC) < 1e-9) {
    return { sC: 1, sA: Math.sign(ax.along(live) - ax.along(common)) || 1, fabricated: true };
  }
  const sC = Math.sign(dC);
  return { sC, sA: sC, fabricated: false };
}

/** Whether a part can sit in series on a rail, and why not. Same rule as acrossPart. */
export type Placement = { placeable: true } | { placeable: false; why: string };

/** How many terminals a rail could reach: two in line, or three where it steps across. */
const MAX_IN_SERIES = 3;

export function placement(fp: Footprint): Placement {
  const n = terminals(fp).length;
  if (n < 2) {
    return { placeable: false, why: n === 1 ? "one terminal — nothing to bridge" : "no terminals" };
  }
  if (n > MAX_IN_SERIES) {
    return { placeable: false, why: `${n} terminals — a rail passes through at most ${MAX_IN_SERIES}` };
  }
  return { placeable: true };
}

/** Whether a part can go on a circuit with nets. Needs only one terminal to wire. */
export function netPlacement(fp: Footprint): Placement {
  return terminals(fp).length >= 1
    ? { placeable: true }
    : { placeable: false, why: "no terminals — nothing to wire to a net" };
}
