/**
 * Copper tape router: a 2-opted tour past every LED, PWR and GND on its two banks, two strips total.
 * Never over an LED body, crossings reduced but not eliminated where the tour meets a hinge end-on.
 */
import {
  type Battery,
  type Circuit,
  type FlatFace,
  type GapEdge,
  type PlacedPart,
  type Vec2,
  dist2,
  gapForLed,
  pointInFace,
} from "./electronics.js";
import { DEFAULT_PRINT_SIZE } from "./stl-export.js";
import { RESISTOR, SPDT, acrossPart, inlineTerminals, padAxis } from "./parts.js";
import { footprintById } from "./library.js";
import {
  DEFAULT_SHEET,
  creaseCostFraction,
  maxTraceWidthMm,
  minWebMm,
  overStrainLimit,
  type SheetSpec,
} from "./fold-strain.js";
import { CALIBRATED_DEMAND, tapeMmForDemand, traceDemand } from "./tape-demand.js";
import { resolveNetlist, type NetlistFault } from "./netlist.js";
import { planNets, type RoutedNet } from "./net-routing.js";
import { type Box, type Footprint, type Pad, padAt, padSize } from "./footprint.js";

/** One strip of copper tape: centreline and net */
export interface Trace2D {
  pts: Vec2[];
  /** Net id. "pwr"/"gnd" for the two-rail bus, a Net.id for planNets runs, so both routers share a type. */
  net: string;
  /** Width in pattern units when not ordinary tape, so lands under switch pads do not touch the next one */
  width?: number;
  /**
   * Per-point width, index-aligned with pts. Overrides width.
   * Set by planNets to taper a leg down to a part's pad width.
   */
  widths?: number[];
}

/** LED copper ends per net, aligned with circuit.leds. LedSeat.gap apart, legs sit outboard at pitch. */
export interface PadPair {
  pwr: Vec2;
  gnd: Vec2;
  /** Component.id seated here. Absent on a zeroed entry. */
  component?: string;
}

export interface RoutedCircuit {
  traces: Trace2D[];
  /** Aligned with circuit.leds, unroutable ones get zeroed pads */
  pads: PadPair[];
  /** LEDs with no copper: no battery, no gap, no path, or no seat (see seatLed). Their pads are zeroed. */
  unreachable: number[];
  /** Where each resistor landed: the two ends of the break its leads bridge */
  resistors: PartSpan[];
  /** Same for each switch: the break between its second and third pin */
  switches: PartSpan[];
  /** Every other library part, with the component id it was placed from. Empty array if none. */
  parts: PartPlacement[];
  /** Per declared net: copper laid and unreached terminals. Empty if the circuit has no nets. */
  nets: RoutedNet[];
  /** Netlist faults, separate from routing faults. Always an array. */
  netFaults: NetlistFault[];
  /** LEDs whose package does not fit their hinge. Subset of unreachable, since the fix differs. */
  unseated: number[];
}

/** Where a placed library part landed */
export interface PartPlacement extends PartSpan {
  /** Component.id it was placed from */
  component: string;
  /** Index into circuit.parts, translated from the per-group index */
  source: number;
}

/** Gap a part bridges. a and b are the cut ends of the run where its contacts land. */
export interface PartSpan {
  a: Vec2;
  b: Vec2;
  /** Net it was placed on, so land copper joins it. See Trace2D.net. */
  net: string;
  /** Which side of the rail the live throw takes. Set at placement by idleSide and used everywhere. */
  flip?: boolean;
  /** Index of the placed part in breakRuns' input. Spans are not index-aligned, too-short runs drop parts. */
  source: number;
}

/** @deprecated alias of PartSpan */
export type ResistorSpan = PartSpan;

export const EMPTY_ROUTE: RoutedCircuit = {
  traces: [], pads: [], unreachable: [], unseated: [], resistors: [], switches: [], parts: [], nets: [], netFaults: [],
};

/** Extra cost to pass a hinge with an LED on it. Finite so dead-end tiles stay reachable. */
const OCCUPIED_TOLL = 500;

/** Crossing points along a shared edge, symmetric and away from the chip at the midpoint */
const EDGE_CROSSINGS = [1 / 4, 3 / 4];

/**
 * Cost of crossing a mountain, cut or valley past 170 degrees, as a fraction of the bbox diagonal.
 * Half of Nakaya et al.'s full diagonal. At the saturation knee for 1.5mm tape, see crease-price.test.ts.
 */
export const FOLD_PENALTY_FRAC = 0.5;

/** Toll per previous use of a waypoint by the other net, so the nets take different routes */
const SHARED_TOLL = 2;

/**
 * Copper tape width in mm. All router clearances, preview and export derive from it.
 * Absolute, so patterns must be at real scale. 1.5mm is a stocked roll width.
 */
export const TAPE_MM = 1.5;

/** Sheet size assumed for scale-less patterns, same as the STL export's DEFAULT_PRINT_SIZE */
export const PRINT_SHEET_MM = DEFAULT_PRINT_SIZE;

/**
 * Tape width in pattern units. Scale-less patterns are read as cut at PRINT_SHEET_MM.
 * Pass circuit whenever there is one, or canvas, preview and cut file can disagree on width.
 */
export function tapeWidthFor(
  faces: FlatFace[],
  sheetMm: number = PRINT_SHEET_MM,
  sheet: SheetSpec = DEFAULT_SHEET,
  circuit?: Circuit,
): number {
  return tapeMmFor(faces, sheetMm, sheet, circuit) * unitsPerMm(faces, sheetMm);
}

/** Tape width in mm. Always use together with tapeWidthFor for mm to pattern unit conversion. */
export function tapeMmFor(
  faces: FlatFace[],
  sheetMm: number = PRINT_SHEET_MM,
  sheet: SheetSpec = DEFAULT_SHEET,
  circuit?: Circuit,
): number {
  return widthMmFor(faces, unitsPerMm(faces, sheetMm), sheet, circuit);
}

/**
 * Pattern units per mm. Scale-less patterns are read as cut at sheetMm.
 * Uses the longest axis to match buildStlExport.
 */
function unitsPerMm(faces: FlatFace[], sheetMm: number): number {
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
  const longest = Math.max(maxX - minX, maxY - minY);
  if (!(longest > 0)) return 1;
  return longest < sheetMm ? longest / sheetMm : 1;
}

/**
 * Tape roll width to plan for in mm. Under tapeChoice "area", from tile size and circuit demand.
 * Also capped by maxTraceWidthMm at the shortest crease. Default "roll" gives TAPE_MM.
 */
function widthMmFor(
  faces: FlatFace[],
  perMm: number,
  sheet: SheetSpec,
  circuit?: Circuit,
): number {
  let shortest = Infinity;
  let area2 = 0;
  for (const f of faces) {
    const n = f.poly.length;
    for (let i = 0; i < n; i++) {
      const a = f.poly[i]!, b = f.poly[(i + 1) % n]!;
      const d = Math.hypot(b.x - a.x, b.y - a.y);
      if (d > 0 && d < shortest) shortest = d;
      area2 += a.x * b.y - b.x * a.y; // shoelace, twice the signed area
    }
  }
  if (!Number.isFinite(shortest) || !(perMm > 0)) return TAPE_MM;
  const roll = sheet.tapeChoice === "area" && faces.length > 0
    ? tapeMmForDemand(
        Math.sqrt(Math.abs(area2) / 2 / faces.length) / perMm,
        circuit ? traceDemand(circuit) : CALIBRATED_DEMAND,
        sheet,
      )
    : TAPE_MM;
  return Math.min(roll, maxTraceWidthMm(shortest / perMm, sheet));
}

/** Pad step-off and max shortcut reach toward the mate pad, as fractions of the LED's pad gap */
const PAD_STEP_OFF = 0.5;
const PAD_INTRUDE_MAX = 0.35;

/** Max fold a landing may make to come in along the chip axis, as a cosine. -1 straight, +1 doubled back. */
const LANDING_FOLD_MAX = 0.3;

/** Cost factor for stepping along this net's own tape, so branches merge into the trunk */
const OWN_TAPE_DISCOUNT = 0.2;

/** How much nearer (squared) an earlier pad must be before a branch leaves it. Below 1. */
const BRANCH_GAIN = 0.25;

/** Cost multiplier for routing in the other net's lane, tuned for 3.25mm tape */
const LANE_TOLL = 3;

/** Cost to pass the other net's battery terminal. Large (shorts the source), finite so it stays reachable. */
const TERMINAL_TOLL = 400;

/** Position key for marking occupied hinges, rounded well below feature size */
export const ptKey = (p: Vec2): string => `${Math.round(p.x * 1e6)}_${Math.round(p.y * 1e6)}`;

// ---- small vector helpers ---------------------------------------------------

const sub = (a: Vec2, b: Vec2): Vec2 => ({ x: a.x - b.x, y: a.y - b.y });
const add = (a: Vec2, b: Vec2): Vec2 => ({ x: a.x + b.x, y: a.y + b.y });
const scale = (a: Vec2, k: number): Vec2 => ({ x: a.x * k, y: a.y * k });
const cross = (a: Vec2, b: Vec2): number => a.x * b.y - a.y * b.x;
const len = (a: Vec2): number => Math.hypot(a.x, a.y);

function unit(a: Vec2): Vec2 {
  const l = len(a);
  return l < 1e-12 ? { x: 1, y: 0 } : { x: a.x / l, y: a.y / l };
}

/** Left normal (90° CCW) */
const leftOf = (d: Vec2): Vec2 => ({ x: -d.y, y: d.x });

/** Side of the ray origin + t·dir that p is on: +1 left, -1 right */
function sideOf(origin: Vec2, dir: Vec2, p: Vec2): number {
  const c = cross(dir, sub(p, origin));
  return c >= 0 ? 1 : -1;
}

/** Does segment ab properly cross any of the polylines */
export function crossesAny(a: Vec2, b: Vec2, lines: Vec2[][]): boolean {
  for (const line of lines) {
    for (let i = 1; i < line.length; i++) {
      if (segsCross(a, b, line[i - 1]!, line[i]!)) return true;
    }
  }
  return false;
}

/** Proper crossing of ab and cd. Shared endpoints and collinear touches do not count. */
export function segsCross(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const d1 = cross(sub(b, a), sub(c, a));
  const d2 = cross(sub(b, a), sub(d, a));
  const d3 = cross(sub(d, c), sub(a, c));
  const d4 = cross(sub(d, c), sub(b, c));
  if (d1 === 0 || d2 === 0 || d3 === 0 || d4 === 0) return false;
  return (d1 > 0) !== (d2 > 0) && (d3 > 0) !== (d4 > 0);
}

/** Does polyline pts properly cross segment cd */
function polyCrosses(pts: Vec2[], c: Vec2, d: Vec2): boolean {
  for (let i = 1; i < pts.length; i++) {
    if (segsCross(pts[i - 1]!, pts[i]!, c, d)) return true;
  }
  return false;
}

// ---- battery ----------------------------------------------------------------

/** Battery terminals either side of the face centroid. Shared by preview and router so they match. */
/** Battery terminal positions and pad size */
export interface Terminals {
  pwr: Vec2;
  gnd: Vec2;
  /** Half-width of each pad after clamping to the tile */
  half: number;
}

/** Bare gap between the two nets' copper under an LED, as a fraction of tape width */
export const LED_GAP_FRAC = 0.35;

/** Tape width where it lands on pad, narrowed to leave the gap to mate, down to a cuttable floor */
export function landingWidth(pad: Vec2, mate: Vec2, tapeW: number, weed?: number): number {
  return landingWidthFor(Math.hypot(pad.x - mate.x, pad.y - mate.y), tapeW, weed);
}

/** MIN_WEED_MM in pattern units, so landings and part refusals use the same gap */
export function weedGapFor(tapeW: number, tapeMm: number, sheet: SheetSpec = DEFAULT_SHEET): number {
  if (!(tapeMm > 0) || !(tapeW > 0)) return tapeW * LED_GAP_FRAC;
  return (minWebMm(sheet) * tapeW) / tapeMm;
}

/** Narrowest copper worth cutting, as a fraction of tape width. Equal to LED_GAP_FRAC by coincidence. */
export const MIN_LAND_FRAC = 0.35;

/** landingWidth from a separation. Shared by LED legs and multi-pin terminals. */
export function landingWidthFor(sep: number, tapeW: number, weed?: number): number {
  return Math.max(tapeW * MIN_LAND_FRAC, Math.min(tapeW, padRoomFor(sep, tapeW, weed)));
}

/** A piece of part metal and how wide copper may be near it */
export interface PadField {
  /** Position in pattern units */
  at: Vec2;
  /** Max copper width at that point, landingWidthFor of the room around it */
  safe: number;
  /** Range in pattern units beyond which the field has no effect */
  reach: number;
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

/** Narrowest bare substrate strip the process can produce, in mm. From the sheet via minWebMm. */
export const MIN_WEED_MM = minWebMm();

/** LED part when the circuit does not specify one */
export const DEFAULT_LED = "LED_1206";

/** What an LED's footprint needs from the copper, in mm */
export interface LedSeat {
  /** Component.id it came from */
  component: string;
  footprint: Footprint;
  /** Leg centre to centre */
  pitch: number;
  /** Length of that line one leg covers */
  padW: number;
  /** Bare pattern between the legs, the strip to weed. The two nets' copper ends are this far apart. */
  gap: number;
}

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
  }
  return { pwr: { x: centre.x + h, y: centre.y }, gnd: { x: centre.x - h, y: centre.y }, half };
}

/** Pattern diagonal, the scale for all relative lengths here */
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

// ---- the router -------------------------------------------------------------

/** A routed net: its walk and the corridor waypoints it used */
interface Rail {
  /** One polyline per branch, each starting at a point the net already reached */
  paths: Vec2[][];
  used: Map<string, number>;
}

/** An LED that will be wired */
interface Target {
  /** Index into circuit.leds */
  slot: number;
  /** Hinge midpoint, where the bus passes */
  hinge: Vec2;
  /** Hinge end corners. Running along this puts the LED's pads on opposite banks. */
  ends: [Vec2, Vec2];
  /** The two copper ends at this part's pad spacing, see seatLed */
  legs: [Vec2, Vec2];
  /** Component.id seated here */
  component: string;
  /** How far each leg reaches outboard of its copper end, in pattern units (padW). Used by landPads. */
  reach: number;
  /** Face of each leg, to join a pad to the corridor graph */
  legFaces: [number, number];
  /** Orientation fixed by the author. The search may not change it. */
  pinned?: boolean;
}

/** Plan copper for circuit. Deterministic, since preview and SVG export route separately and must agree. */
export function planRoutes(
  faces: FlatFace[],
  gaps: GapEdge[],
  circuit: Circuit,
  /** Sheet size a scale-less pattern is cut at. All clearances scale from it via the tape width. */
  sheetMm: number = PRINT_SHEET_MM,
  /** Substrate sheet: sets crease cost, max tape width and net clearance. See creaseFraction, fold-strain.ts */
  sheet: SheetSpec = DEFAULT_SHEET,
  /** Crease price as a fraction of the bbox diagonal. 0 gives a length-only baseline. */
  creasePenaltyFrac: number = FOLD_PENALTY_FRAC,
): RoutedCircuit {
  // append new optional params, never insert: an inserted one compiles and silently gets the wrong argument
  const pads: PadPair[] = circuit.leds.map(() => ({ pwr: { x: 0, y: 0 }, gnd: { x: 0, y: 0 } }));
  const unreachable: number[] = [];
  const battery: Battery | null = circuit.battery;
  if (!battery || !faces[battery.face]) {
    circuit.leds.forEach((_, i) => unreachable.push(i));
    // still route the netlist, it needs no battery
    const only = routeDeclaredNets(
      circuit, faces, gaps, tapeWidthFor(faces, sheetMm, sheet, circuit), [], sheet,
      tapeMmFor(faces, sheetMm, sheet, circuit),
    );
    return {
      traces: only.traces, pads, unreachable, unseated: [], resistors: [], switches: [], parts: [],
      nets: only.nets, netFaults: only.faults,
    };
  }

  const diag = patternDiag(faces);
  const tapeW = tapeWidthFor(faces, sheetMm, sheet, circuit); // tape in this pattern's units, see tapeWidthFor
  // tapeMm from the same call as tapeW, their ratio converts every mm figure below
  const tapeMm = tapeMmFor(faces, sheetMm, sheet, circuit);
  const centre = faces[battery.face]!.centroid;
  const term = batteryTerminals(centre, diag, faces[battery.face]!.poly, tapeW);

  // wirable LEDs, skip a missing gap or a part that does not seat (seatLed)
  const targets: Target[] = [];
  const unseated: number[] = [];
  circuit.leds.forEach((led, slot) => {
    const gap = gapForLed(gaps, led);
    const seat = ledSeat(led.component);
    const legs = gap && seat ? seatLed(gap, faces, seat, tapeW, tapeMm) : null;
    if (!gap || !seat || !legs) {
      unreachable.push(slot);
      // package does not fit the tile, reported apart from unreachable
      if (gap && seat && !legs) unseated.push(slot);
      return;
    }
    targets.push({
      pinned: led.flip,
      slot,
      hinge: gap.point,
      ends: gap.ends,
      legs,
      legFaces: [gap.faceA, gap.faceB],
      component: seat.component,
      reach: (seat.padW * tapeW) / tapeMm,
    });
  });
  if (!targets.length) {
    // no LEDs, but declared nets still get routed
    const only = routeDeclaredNets(circuit, faces, gaps, tapeW, [], sheet, tapeMm);
    return {
      traces: only.traces, pads, unreachable, unseated: [], resistors: [], switches: [], parts: [],
      nets: only.nets, netFaults: only.faults,
    };
  }

  // Drop LEDs on islands the battery cannot reach. Crease crossing penalty scales with the diagonal.
  const corridor = buildCorridor(faces, gaps, patternDiag(faces) * creasePenaltyFrac, tapeW, sheet, tapeMm);
  const reach = reachableFaces(corridor, battery.face);
  for (let i = targets.length - 1; i >= 0; i--) {
    const t = targets[i]!;
    if (reach.has(t.legFaces[0]) || reach.has(t.legFaces[1])) continue;
    unreachable.push(t.slot);
    targets.splice(i, 1);
  }
  unreachable.sort((a, b) => a - b);
  if (!targets.length) {
    // no LEDs, but declared nets still get routed
    const only = routeDeclaredNets(circuit, faces, gaps, tapeW, [], sheet, tapeMm);
    return {
      traces: only.traces, pads, unreachable, unseated: [], resistors: [], switches: [], parts: [],
      nets: only.nets, netFaults: only.faults,
    };
  }

  // Tour: nearest neighbour from the battery, then 2-opt.
  // A 2-opt optimum has no self-crossings, and the rails only cross where the tour does.
  const order = twoOpt(nearestTour(centre, targets), centre, targets);

  // each net takes the pad on its own bank of the travel direction
  const dirs: Vec2[] = [];
  for (let i = 0; i < order.length; i++) {
    const prev = i === 0 ? centre : targets[order[i - 1]!]!.hinge;
    const next = i === order.length - 1 ? null : targets[order[i + 1]!]!.hinge;
    const here = targets[order[i]!]!.hinge;
    dirs.push(unit(next ? sub(next, prev) : sub(here, prev)));
  }

  // PWR bank is the side the + terminal is on as the bus leaves the battery
  const bank = sideOf(centre, dirs[0]!, term.pwr) || 1;

  const spine: Vec2[] = [centre, ...order.map((oi) => targets[oi]!.hinge)];
  const laneOf = (p: Vec2): number => {
    let best = Infinity, side = 1;
    for (let i = 1; i < spine.length; i++) {
      const a = spine[i - 1]!, b = spine[i]!;
      const d = segPointDist(a, b, p);
      if (d < best) { best = d; side = sideOf(a, unit(sub(b, a)), p); }
    }
    return side;
  };
  const lanePref = new Map<string, { pwr: number; gnd: number }>();
  for (const [key, p] of corridor.point) {
    const lane = laneOf(p);
    lanePref.set(key, {
      pwr: lane === bank ? 0 : LANE_TOLL,
      gnd: lane === bank ? LANE_TOLL : 0,
    });
  }

  // flip[i] swaps LED i's pads between banks, a local change on a chain
  /** Force pinned LEDs to their authored orientation */
  const pin = (f: boolean[]): boolean[] => {
    for (let i = 0; i < order.length; i++) {
      const p = targets[order[i]!]!.pinned;
      if (p !== undefined) f[i] = p;
    }
    return f;
  };

  const seeds: boolean[][] = [
    // geometric seed: each pad on the bank it already faces
    order.map((oi, i) => sideOf(targets[oi]!.hinge, dirs[i]!, targets[oi]!.legs[0]!) !== bank),
    order.map(() => false),
    order.map(() => true),
  ];

  // Each net runs pad to pad in tour order on its own bank, through the corridor graph to stay on the body.
  // Occupied hinges are expensive to pass, so tiles behind them stay reachable.
  const occupied = new Set(targets.map((t) => ptKey(t.hinge)));
  let dirPwr = false, dirGnd = false;
  const padsFor = (f: boolean[]): PadPair[] => {
    const out = pads.map((p) => p);
    for (let i = 0; i < order.length; i++) {
      const t = targets[order[i]!]!;
      const [l0, l1] = t.legs;
      out[t.slot] = f[i]
        ? { pwr: l1, gnd: l0, component: t.component }
        : { pwr: l0, gnd: l1, component: t.component };
    }
    return out;
  };

  // Rank: over-LED, then crossings, then overlap. Overlap is never traded for the other two.
  const clearW = tapeW * 0.5; // half a tape width: closer than this and copper is under the chip
  // pad half-width plus half a strip, so copper clears the pad itself
  const termClear = term.half + clearW;
  const overlapTol = tapeW * 0.75; // closer than this and the strips are on each other
  const score = (tr: Trace2D[], f: boolean[]): PlanKey => [
    // Chips first, then terminals, weighted apart so one fault is never traded for the other.
    countUnderLed(tr, padsFor(f), clearW, clearW * 1.2) + countOverLed(tr, padsFor(f)),
    countUnderTerminal(tr, term, termClear),
    countNetCrossings(tr),
    // One summed tier: acute joins (as length, overlapTol * 4), cross-net overlap and self overlap.
    // Splitting them into separate tuple entries would change the objective.
    countAcuteJoins(tr) * overlapTol * 4 + overlapLength(tr, overlapTol) + selfOverlapLength(tr, overlapTol),
    // length ranks last, shorter wins a tie
    totalLength(tr),
  ];

  const onBody = (a: Vec2, b: Vec2): boolean => tapeOnBody(faces, tapeW, a, b);

  /** Each LED body as a segment between its copper ends, and each pad with its mate */
  const bodies = targets.map((t) => [t.legs[0], t.legs[1]] as [Vec2, Vec2]);
  const padOf = new Map<string, { own: Vec2; mate: Vec2; reach: number }>();
  for (const t of targets) {
    padOf.set(ptKey(t.legs[0]), { own: t.legs[0], mate: t.legs[1], reach: t.reach });
    padOf.set(ptKey(t.legs[1]), { own: t.legs[1], mate: t.legs[0], reach: t.reach });
  }
  const hitsAnyBody = (a: Vec2, b: Vec2): boolean => bodies.some(([c, d]) => segsCross(a, b, c, d));

  /**
   * Bring each landing in along the chip axis over the leg length, so the outboard leg sits on copper.
   * Skipped where the straight run in would leave the material or cross a chip.
   */
  /** Is there material all round c out to r, the mitre's worst reach */
  const clearAround = (c: Vec2, r: number): boolean => {
    for (let k = 0; k < 8; k++) {
      const a = (k / 8) * Math.PI * 2;
      if (pointInFace(faces, { x: c.x + Math.cos(a) * r, y: c.y + Math.sin(a) * r }) < 0) return false;
    }
    return true;
  };

  const landPads = (t: Trace2D): Trace2D => {
    if (t.pts.length < 2) return t;
    const pts = t.pts.slice();
    // Last end first: splicing at the front would shift the back one's index.
    for (const end of [pts.length - 1, 0]) {
      if (pts.length < 2) break;
      const pad = padOf.get(ptKey(pts[end]!));
      if (!pad) continue;
      const anchor = add(pad.own, scale(unit(sub(pad.own, pad.mate)), pad.reach));
      const nb = pts[end === 0 ? 1 : pts.length - 2]!;
      if (dist2(nb, anchor) < pad.reach * 0.05) continue; // the run already comes in along the axis
      // bend at the anchor must be a corner or it tears and the mitre leaves the shape
      const toNb = unit(sub(nb, anchor));
      const toPad = unit(sub(pad.own, anchor));
      if (toNb.x * toPad.x + toNb.y * toPad.y > LANDING_FOLD_MAX) continue;
      if (!onBody(nb, anchor) || !onBody(anchor, pad.own) || hitsAnyBody(nb, anchor)) continue;
      // the mitre sticks out past both arms, so check clearance around the bend itself
      if (!clearAround(anchor, tapeW * 0.75)) continue;
      pts.splice(end === 0 ? 1 : pts.length - 1, 0, anchor);
    }
    return { ...t, pts };
  };



  // memoise tours by pads, the descent revisits the same assignments
  const tourCache = new Map<string, number[]>();
  const cachedTour = (from: Vec2, pts: Vec2[]): number[] => {
    const key = `${ptKey(from)}|${pts.map(ptKey).join(",")}`;
    const hit = tourCache.get(key);
    if (hit) return hit;
    const made = tourOf(from, pts);
    tourCache.set(key, made);
    return made;
  };

  // branching off earlier pads is tried once after the polarity search, kept if it scores better
  let branching = false;
  // cheap travel along own tape, tried after the polarity search and kept if it scores better
  let merging = false;
  const build = (f: boolean[], perNetOrder = false): Trace2D[] => {
    // what the first net routed, the second pays a toll to reuse it
    /** Route one net with a toll on waypoints in avoid. Returns the route and its waypoints. */
    const railPts = (
      net: "pwr" | "gnd",
      rev: boolean,
      avoid: Map<string, number>,
      theirTape: Vec2[][] | null,
      perNet: boolean,
      mayBranch: boolean,
      merging: boolean,
    ): { paths: Vec2[][]; used: Map<string, number> } => {
      const lane = (key: string): number => (net === "pwr" ? lanePref.get(key)?.pwr : lanePref.get(key)?.gnd) ?? 0;
      // never route through the other net's terminal
      const forbidden = net === "pwr" ? term.gnd : term.pwr;
      // this net's own pad order, see tourOf
      const mineFirst = net === "pwr" ? term.pwr : term.gnd;
      const myPads = order.map((oi, i) => {
        const t = targets[oi]!;
        const swap = net === "pwr" ? f[i]! : !f[i]!;
        return swap ? t.legs[1] : t.legs[0];
      });
      const own = perNet ? cachedTour(mineFirst, myPads) : order.map((_, k) => k);
      const seq = rev ? own.slice().reverse() : own;
      const pick = (i: number): { pad: Vec2; face: number } => {
        const t = targets[order[i]!]!;
        const swap = net === "pwr" ? f[i]! : !f[i]!;
        return swap
          ? { pad: t.legs[1], face: t.legFaces[1] }
          : { pad: t.legs[0], face: t.legFaces[0] };
      };
      const mine = net === "pwr" ? term.pwr : term.gnd;
      const paths: Vec2[][] = [];
      // Hops start from the nearest point already reached, so the net stays one piece without doubling back.
      const reached: { pt: Vec2; face: number }[] = [{ pt: mine, face: battery.face }];
      // Escape point off the terminal, away from the other one. Spliced in only if the first segment sweeps it.
      const escape = add(mine, scale(unit(sub(mine, forbidden)), termClear * 0.9));
      const used = new Map<string, number>();
      for (const i of seq) {
        const { pad, face } = pick(i);
        // the LED being landed on is allowed
        const t = targets[order[i]!]!;
        const blocked = new Set(occupied);
        blocked.delete(ptKey(t.hinge));
        // toll the other net's route and this net's own so far, so neither doubles back
        const toll = new Map(avoid);
        for (const k of lanePref.keys()) toll.set(k, (toll.get(k) ?? 0) + lane(k));
        for (const [k, p] of corridor.point) {
          if (Math.sqrt(dist2(p, forbidden)) < termClear) toll.set(k, (toll.get(k) ?? 0) + TERMINAL_TOLL);
        }
        // branch off an earlier pad only when clearly nearer, to keep the nets running parallel
        const last = reached[reached.length - 1]!;
        let from = last;
        if (mayBranch) {
          for (const r of reached) {
            if (dist2(r.pt, pad) < dist2(from.pt, pad) * BRANCH_GAIN) from = r;
          }
        }
        const branch: Vec2[] = [from.pt];
        for (const p of corridorPath(corridor, from.face, face, blocked, toll, {
          at: forbidden,
          r: termClear,
        }, from.pt, onBody, merging ? new Set(used.keys()) : null, theirTape)) {
          branch.push(p);
          used.set(ptKey(p), (used.get(ptKey(p)) ?? 0) + 1);
        }
        branch.push(pad);
        paths.push(branch);
        reached.push({ pt: pad, face });
      }
      // only the branch starting at the terminal can cross the other one
      for (const b of paths) {
        if (b.length >= 2 && ptKey(b[0]!) === ptKey(mine) &&
            segPointDist(b[0]!, b[1]!, forbidden) < termClear && onBody(mine, escape)) {
          b.splice(1, 0, escape);
        }
      }
      if (!paths.length) paths.push([mine]);
      return { paths, used };
    };

    // PWR routes first, GND pays a toll on PWR's waypoints to go round the other way
    /** Route both nets: PWR first, GND paying a toll on PWR's waypoints */
    const routeBoth = (perNet: boolean, mayBranch: boolean): { pwr: Rail; gnd: Rail } => {
      const a = railPts("pwr", dirPwr, new Map(), null, perNet, mayBranch, merging);
      // GND routes knowing where PWR's tape is, so it can go round it
      return { pwr: a, gnd: railPts("gnd", dirGnd, a.used, a.paths, perNet, mayBranch, merging) };
    };
    /** Pads this net must reach, the only valid branch ends */
    const padsOf = (fl: boolean[], net: "pwr" | "gnd"): Vec2[] =>
      order.map((oi, i) => {
        const t = targets[oi]!;
        const swap = net === "pwr" ? fl[i]! : !fl[i]!;
        return swap ? t.legs[1] : t.legs[0];
      });

    const finish = (r: { pwr: Rail; gnd: Rail }): Trace2D[] => {
      const keepPwr = [term.pwr, ...padsOf(f, "pwr")];
      const keepGnd = [term.gnd, ...padsOf(f, "gnd")];
      // Push runs that pass too close to the other net's terminal out around it.
      // Pad-landing segments are not covered by the corridor or straightening.
      /** Push spans that end up too close to a chip out around it, on finished geometry. Own pads exempt. */
      const clearChips = (rail: Vec2[], net: "pwr" | "gnd", f: boolean[]): Vec2[] => {
        const pads = padsFor(f).filter((p) => !(isOrigin(p.pwr) && isOrigin(p.gnd)));
        const out: Vec2[] = [rail[0]!];
        for (let i = 1; i < rail.length; i++) {
          const a = out[out.length - 1]!;
          const b = rail[i]!;
          const hit = pads.find((p) => {
            const own = net === "pwr" ? p.pwr : p.gnd;
            if (len(sub(a, own)) < clearW * 1.2 || len(sub(b, own)) < clearW * 1.2) return false;
            return segNearSeg(a, b, p.pwr, p.gnd) < clearW;
          });
          if (hit) {
            const c = { x: (hit.pwr.x + hit.gnd.x) / 2, y: (hit.pwr.y + hit.gnd.y) / 2 };
            const d = unit(sub(b, a));
            const n = leftOf(d);
            const side = sideOf(a, d, c) > 0 ? -1 : 1;
            const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
            const w = add(mid, scale(n, side * clearW * 1.6));
            const better =
              segNearSeg(a, w, hit.pwr, hit.gnd) >= clearW &&
              segNearSeg(w, b, hit.pwr, hit.gnd) >= clearW &&
              onBody(a, w) && onBody(w, b);
            if (better) out.push(w);
          }
          out.push(b);
        }
        return out;
      };

      const clearTerm = (rail: Vec2[], forbidden: Vec2): Vec2[] => {
        const out: Vec2[] = [rail[0]!];
        for (let i = 1; i < rail.length; i++) {
          const a = out[out.length - 1]!, b = rail[i]!;
          if (segPointDist(a, b, forbidden) >= termClear) {
            out.push(b);
            continue;
          }
          // Step aside, perpendicular to the run, on the far side from the terminal.
          const d = unit(sub(b, a));
          const n = leftOf(d);
          const side = sideOf(a, d, forbidden) > 0 ? -1 : 1;
          const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
          const w = add(mid, scale(n, side * termClear * 1.2));
          const ok =
            segPointDist(a, w, forbidden) >= termClear &&
            segPointDist(w, b, forbidden) >= termClear &&
            onBody(a, w) && onBody(w, b);
          if (ok) out.push(w);
          out.push(b);
        }
        return out;
      };
      /**
       * Pull a run back out of the chip it just landed on. If a pad segment reaches past PAD_INTRUDE_MAX
       * across the chip, step off on the far side first. Skipped when the detour leaves material or hits a chip.
       */
      const clearPads = (rail: Vec2[]): Vec2[] => {
        const out: Vec2[] = [rail[0]!];
        for (let i = 1; i < rail.length; i++) {
          const a = out[out.length - 1]!, b = rail[i]!;
          // pad can be at either end: leaving it, or arriving over the chip
          const pad = padOf.get(ptKey(a)) ?? padOf.get(ptKey(b));
          if (!pad) {
            out.push(b);
            continue;
          }
          const gap2 = dist2(pad.own, pad.mate);
          if (gap2 < 1e-18) {
            out.push(b);
            continue;
          }
          // How far along its own chip's axis does this departure reach?
          const ax = sub(pad.mate, pad.own);
          let reach = 0;
          for (let k = 0; k <= 12; k++) {
            const u = k / 12;
            const m = { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
            reach = Math.max(reach, ((m.x - pad.own.x) * ax.x + (m.y - pad.own.y) * ax.y) / gap2);
          }
          if (reach <= PAD_INTRUDE_MAX) {
            out.push(b);
            continue;
          }
          const away = add(pad.own, scale(unit(sub(pad.own, pad.mate)), Math.sqrt(gap2) * PAD_STEP_OFF));
          if (onBody(a, away) && onBody(away, b) && !hitsAnyBody(a, away) && !hitsAnyBody(away, b)) out.push(away);
          out.push(b);
        }
        return out;
      };
      const padClear = (ts: Trace2D[]): Trace2D[] => ts.map((t) => ({ ...t, pts: clearPads(t.pts) }));

      const rawGnd = asTree(r.gnd.paths.map((b: Vec2[]) => dedupe(dodgeChips(b, targets, onBody))), "gnd", term.gnd, padsOf(f, "gnd"))
        .map((t) => ({ ...t, pts: clearChips(clearTerm(t.pts, term.pwr), "gnd", f) }));
      const rawPwr = asTree(r.pwr.paths.map((b: Vec2[]) => dedupe(dodgeChips(b, targets, onBody))), "pwr", term.pwr, padsOf(f, "pwr"))
        .map((t) => ({ ...t, pts: clearChips(clearTerm(t.pts, term.gnd), "pwr", f) }));
      const outPwr = straighten(
        rawPwr, [...keepPwr, ...junctions(rawPwr)], bodies, onBody, rawGnd, clearW, overlapTol,
        term.gnd, termClear, [term.pwr, term.gnd], termClear * 2.5,
      );
      const outGnd = straighten(
        rawGnd, [...keepGnd, ...junctions(rawGnd)], bodies, onBody, outPwr, clearW, overlapTol,
        term.pwr, termClear, [term.pwr, term.gnd], termClear * 2.5,
      );
      // pad clearance on both candidates before scoring, so neither wins with an overshoot
      const straightened = padClear([...outPwr, ...outGnd]);
      const asRouted = padClear([...rawPwr, ...rawGnd]);
      const keep = [...keepPwr, ...keepGnd];
      const a = trimAtOwnJoins(straightened, keep);
      const b = trimAtOwnJoins(asRouted, keep);
      return lexLess(score(b, f), score(a, f)) ? b : a;
    };
    // Shared hinge order keeps nets parallel, per-net order stops zigzags. Neither wins everywhere.
    if (perNetOrder) return finish(routeBoth(true, branching));
    // try both visiting orders and let the score pick
    const shared = finish(routeBoth(false, branching));
    const perNet = finish(routeBoth(true, branching));
    return lexLess(score(perNet, f), score(shared, f)) ? perNet : shared;
  };


  // First-improvement flips from each seed, keep the best. No one seed wins everywhere.
  let flip = pin(seeds[0]!.slice());
  let best = build(flip);
  let bestS = score(best, flip);
  for (const seed of seeds) {
    const f = pin(seed.slice());
    let tr = build(f);
    let sc = score(tr, f);
    for (let sweep = 0; sweep < order.length && !flawless(sc); sweep++) {
      let moved = false;
      for (let i = 0; i < order.length && !flawless(sc); i++) {
        if (targets[order[i]!]!.pinned !== undefined) continue; // the author fixed this one
        f[i] = !f[i];
        const cand = build(f);
        const cs = score(cand, f);
        if (lexLess(cs, sc)) {
          tr = cand;
          sc = cs;
          moved = true;
        } else {
          f[i] = !f[i];
        }
      }
      if (!moved) break;
    }
    if (lexLess(sc, bestS)) {
      bestS = sc;
      best = tr;
      flip = f.slice();
    }
  }

  // pad-to-pad branching cuts overlap and copper but can add crossings, so keep it only if it scores better
  merging = true;
  const merged = build(flip);
  if (lexLess(score(merged, flip), bestS)) {
    best = merged;
    bestS = score(merged, flip);
  } else {
    merging = false;
  }

  branching = true;
  const branched = build(flip);
  if (lexLess(score(branched, flip), bestS)) {
    best = branched;
    bestS = score(branched, flip);
  } else {
    branching = false;
  }

  // with polarity fixed, try each net in both directions (four builds)
  for (const [dp, dg] of [[false, false], [true, false], [false, true], [true, true]] as [boolean, boolean][]) {
    const keepP: boolean = dirPwr;
    const keepG: boolean = dirGnd;
    dirPwr = dp;
    dirGnd = dg;
    const cand = build(flip);
    const sc = score(cand, flip);
    if (lexLess(sc, bestS)) {
      bestS = sc;
      best = cand;
    } else {
      dirPwr = keepP;
      dirGnd = keepG;
    }
  }

  // Land pads on the finished plan, run by run, kept only where the objective does not get worse.
  // landPads guards folds, this catches terminal sweeps and self overlap visible only in the whole plan.
  for (let i = 0; i < best.length; i++) {
    const landed = landPads(best[i]!);
    if (landed === best[i]) continue;
    const cand = best.slice();
    cand[i] = landed;
    // compare only up to the length term, a squared landing is always a little longer
    if (!lexLess(score(best, flip), score(cand, flip), 4)) best = cand;
  }

  // Square runs as a post-step, kept only if the score does not get worse.
  // Inside the polarity search it pushed the descent into worse optima.
  for (let i = 0; i < order.length; i++) {
    const t = targets[order[i]!]!;
    const [l0, l1] = t.legs;
    pads[t.slot] = flip[i]
      ? { pwr: l1, gnd: l0, component: t.component }
      : { pwr: l0, gnd: l1, component: t.component };
  }

  const withRes = breakForResistors(best, circuit.resistors ?? [], tapeW, tapeMm);
  // turning a resistor round swaps which terminal lands on which cut end, matters for polarised parts
  const resistorFlips = circuit.resistors ?? [];
  withRes.placed = withRes.placed.map((s) => (resistorFlips[s.source]?.flip ? turnRound(s) : s));
  // terminals run across the rail, so the part needs only its half-gap plus a pad each side
  const toFlat = (mm: number): number => (mm * tapeW) / tapeMm;
  const swPad = SPDT.pad;
  const swReach = toFlat(SWITCH_GAP_MM / 2 + swPad.w);
  const withSw = breakRuns(withRes.traces, circuit.switches ?? [], toFlat(SWITCH_GAP_MM), {
    before: swReach,
    after: swReach,
  });
  // pick switch facing before laying lands, so its own lands do not vote
  const switchFlips = circuit.switches ?? [];
  for (const span of withSw.placed) {
    // author's choice if set, otherwise the side with free copper
    span.flip = switchFlips[span.source]?.flip ?? idleSide(
      span,
      withSw.traces,
      toFlat(SWITCH_PITCH_MM),
      toFlat(swPad.w) / 2,
      toFlat(SWITCH_ROW_MM),
    );
  }
  // drop seats that short the two nets through the part
  withSw.placed = withSw.placed.filter((span) =>
    clearOfOtherNet(span, withSw.traces, tapeW, toFlat(SWITCH_PITCH_MM),
      { w: toFlat(swPad.w), h: toFlat(swPad.h) }, toFlat(SWITCH_ROW_MM)),
  );
  const swLands = withSw.placed.flatMap((span) =>
    switchLand(
      span,
      toFlat(SWITCH_PITCH_MM),
      toFlat(swPad.w),
      toFlat(swPad.h),
      toFlat(SWITCH_ROW_MM),
    ),
  );

  // Other library parts, grouped by component and broken in drop order, each group after the last one's breaks.
  const placedParts: PartPlacement[] = [];
  const partLands: Trace2D[] = [];
  let partTraces = withSw.traces;
  for (const [id, group] of byComponent(circuit.parts ?? [])) {
    const fp = footprintById(id);
    // part missing from the library is left unplaced and reported
    if (!fp) continue;
    const fit = partFit(fp);
    if (!(fit.gap > 0)) continue; // nothing to break a rail for
    const drops = group.map((g) => g.part);
    const broke = breakRuns(partTraces, drops, toFlat(fit.gap), {
      before: toFlat(fit.before),
      after: toFlat(fit.after),
    });
    partTraces = broke.traces;
    const across = fit.rows === 2 ? acrossPart(fp) : null;
    if (across) {
      // against current copper, own lands excluded, other parts' lands included
      const laid = [...partTraces, ...swLands, ...partLands];
      for (const span of broke.placed) {
        // The author's choice where there is one, as with the switch above.
        span.flip = drops[span.source]?.flip ?? idleSide(
          span,
          laid,
          toFlat(across.pitch),
          toFlat(across.pad.w) / 2,
          toFlat(across.rowSep),
        );
      }
      broke.placed = broke.placed.filter((span) =>
        clearOfOtherNet(span, laid, tapeW, toFlat(across.pitch),
          { w: toFlat(across.pad.w), h: toFlat(across.pad.h) }, toFlat(across.rowSep)),
      );
      for (const span of broke.placed) {
        partLands.push(
          ...switchLand(
            span,
            toFlat(across.pitch),
            toFlat(across.pad.w),
            toFlat(across.pad.h),
            toFlat(across.rowSep),
          ),
        );
      }
    }
    for (const span of broke.placed) {
      // in-line parts have no idle terminal, so a turn just swaps the two ends
      const turned = !across && drops[span.source]?.flip ? turnRound(span) : span;
      placedParts.push({ ...turned, component: id, source: group[span.source]!.at });
    }
  }

  const busTraces = [...seatLedLegs(partTraces, targets, pads), ...swLands, ...partLands];
  // Route declared nets after the bus, around it. Bus copper is pinned to hinges, nets can go anywhere.
  const netted = routeDeclaredNets(circuit, faces, gaps, tapeW, busTraces, sheet, tapeMm);

  return {
    traces: [...busTraces, ...netted.traces],
    pads,
    unreachable,
    unseated,
    resistors: withRes.placed,
    switches: withSw.placed,
    parts: placedParts,
    nets: netted.nets,
    netFaults: netted.faults,
  };
}

/** Does a tape strip from a to b stay on the material. Checks both strip edges. Shared with wire rules. */
/**
 * Zero-width cuts: faces touching along an edge that is not a shared hinge. Containment cannot see them.
 * A hinge shares vertex indices, a seam is two coincident edges with different indices.
 */
function seamsOf(faces: FlatFace[]): [Vec2, Vec2][] {
  const hit = SEAM_CACHE.get(faces);
  if (hit) return hit;
  const at = (p: Vec2): string => `${Math.round(p.x * 1e6)}_${Math.round(p.y * 1e6)}`;
  const byLine = new Map<string, { idx: string; seg: [Vec2, Vec2] }[]>();
  for (const f of faces) {
    const n = f.poly.length;
    for (let i = 0; i < n; i++) {
      const pa = f.poly[i]!, pb = f.poly[(i + 1) % n]!;
      const va = f.verts[i], vb = f.verts[(i + 1) % n];
      const ka = at(pa), kb = at(pb);
      const line = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
      const idx = va == null || vb == null ? "?" : String(Math.min(va, vb)) + "_" + String(Math.max(va, vb));
      const list = byLine.get(line) ?? [];
      list.push({ idx, seg: [pa, pb] });
      byLine.set(line, list);
    }
  }
  const out: [Vec2, Vec2][] = [];
  for (const list of byLine.values()) {
    if (list.length < 2) continue;
    const names = new Set(list.map((e) => e.idx));
    if (names.size > 1) out.push(list[0]!.seg); // same line, different vertices: a cut, not a hinge
  }
  SEAM_CACHE.set(faces, out);
  return out;
}

/** Cached per pattern. flatFaces returns a fresh array, so identity is a safe key. */
const SEAM_CACHE = new WeakMap<FlatFace[], [Vec2, Vec2][]>();

/** Point where a strip from a to b spans an unopened cut, or null. Used by wire-rules.ts. */
export function seamCrossing(faces: FlatFace[], a: Vec2, b: Vec2): Vec2 | null {
  for (const [p, q] of seamsOf(faces)) {
    if (!segsCross(a, b, p, q)) continue;
    // proper crossings are never parallel, seam midpoint fallback so it never reads as no crossing
    return intersection(a, b, p, q) ?? { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 };
  }
  return null;
}

/** Does a strip from a to b cross a cut. See seamCrossing. */
function crossesSeam(faces: FlatFace[], a: Vec2, b: Vec2): boolean {
  return seamCrossing(faces, a, b) !== null;
}

export function tapeOnBody(faces: FlatFace[], tapeW: number, a: Vec2, b: Vec2): boolean {
  // check seams first, sampling cannot see a zero-width cut
  if (crossesSeam(faces, a, b)) return false;
  const L = Math.hypot(b.x - a.x, b.y - a.y);
  const half = tapeW * 0.5;
  const nx = L < 1e-12 ? 0 : (-(b.y - a.y) / L) * half;
  const ny = L < 1e-12 ? 0 : ((b.x - a.x) / L) * half;
  const steps = Math.max(9, Math.ceil(L / half));
  for (let k = 0; k <= steps; k++) {
    const u = k / steps;
    const m = { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
    if (pointInFace(faces, { x: m.x + nx, y: m.y + ny }) < 0) return false;
    if (pointInFace(faces, { x: m.x - nx, y: m.y - ny }) < 0) return false;
  }
  return true;
}

/**
 * Route the author's declared nets clear of the bus and each other.
 * Bus runs come tagged with their rail net, so a net named pwr or gnd taps that rail.
 */
function routeDeclaredNets(
  circuit: Circuit,
  faces: FlatFace[],
  gaps: GapEdge[],
  tapeW: number,
  bus: Trace2D[],
  sheet: SheetSpec = DEFAULT_SHEET,
  tapeMm: number = TAPE_MM,
): { traces: Trace2D[]; nets: RoutedNet[]; faults: NetlistFault[] } {
  if (!circuit.nets?.length) return { traces: [], nets: [], faults: [] };
  // keep rail widths so nets clear the narrowed rail
  const rails = bus.map((t) => ({
    net: t.net,
    pts: t.pts,
    ...(t.widths ? { widths: t.widths } : t.width !== undefined ? { widths: t.pts.map(() => t.width!) } : {}),
  }));
  const { nets, faults, fields, pads } = resolveNetlist(circuit, tapeW, tapeMm, new Set(rails.map((r) => r.net)));
  if (!nets.length) return { traces: [], nets: [], faults };
  // Bus goes in as rails only. Passed also as obstacles, the untagged copy blocks every tap.
  const routed = planNets(nets, faces, gaps, tapeW, [], sheet, tapeMm, rails, fields, pads);
  return { traces: routed.traces, nets: routed.nets, faults };
}

/**
 * Copper under each LED leg, laid as an extension of the rail that ends on the pad.
 * Always laid, outboard of where the rail stops, skipped where the rail already runs down the leg.
 */
function seatLedLegs(laid: Trace2D[], targets: Target[], pads: PadPair[]): Trace2D[] {
  // Worked on a copy: `laid` is the routed set and the caller still holds it.
  const runs: Trace2D[] = laid.map((t) => ({ ...t, pts: [...t.pts] }));
  for (const t of targets) {
    const pair = pads[t.slot];
    if (!pair?.component) continue;
    for (const net of ["pwr", "gnd"] as const) {
      const own = net === "pwr" ? pair.pwr : pair.gnd;
      const mate = net === "pwr" ? pair.gnd : pair.pwr;
      const axis = unit(sub(own, mate));
      const anchor = add(own, scale(axis, t.reach));
      const already = runs.some(
        (r) =>
          r.net === net &&
          r.pts.some(
            (p, i) =>
              i > 0 &&
              ((near(p, own) && near(r.pts[i - 1]!, anchor)) ||
                (near(p, anchor) && near(r.pts[i - 1]!, own))),
          ),
      );
      if (already) continue;
      // Extend the run ending on this pad, but only if the leg continues the run's direction.
      // A run arriving from outboard would fold back and spike copper into the chip's body gap.
      const host = runs.find((r) => r.net === net && (near(r.pts[0]!, own) || near(r.pts[r.pts.length - 1]!, own)));
      if (host) {
        const atEnd = near(host.pts[host.pts.length - 1]!, own);
        const prev = atEnd ? host.pts[host.pts.length - 2] : host.pts[1];
        // Which way the run was travelling as it arrived, against the way the leg goes.
        const came = prev ? unit(sub(own, prev)) : axis;
        const carriesOn = came.x * axis.x + came.y * axis.y > 0;
        if (carriesOn) {
          if (atEnd) host.pts.push(anchor);
          else host.pts.unshift(anchor);
          continue;
        }
        // Run reaches the pad at an angle, so its square end cap pokes into the body gap.
        // Bring the last stretch onto the LED axis so the cap sits square to the gap.
        if (prev && Math.abs(came.x * axis.x + came.y * axis.y) < 0.999) {
          // outboard side, inboard would lay copper across the gap
          const along = anchor;
          if (atEnd) host.pts.splice(host.pts.length - 1, 0, along);
          else host.pts.splice(1, 0, along);
        }
      } else {
        // Separate full-width stub along the leg where no run ends on this pad.
        // A run passing the pad is narrowed by landingWidth, which leaves the pad under-covered.
        runs.push({ net, pts: [own, anchor] });
      }
    }
  }
  return runs;
}

/** Same point within the tolerance ptKey rounds at */
const near = (a: Vec2, b: Vec2): boolean => Math.hypot(a.x - b.x, a.y - b.y) < 1e-6;

/** Placed parts by component id in drop order. Each keeps at, its index in circuit.parts. */
function byComponent(parts: PlacedPart[]): [string, { part: PlacedPart; at: number }[]][] {
  const by = new Map<string, { part: PlacedPart; at: number }[]>();
  parts.forEach((part, at) => {
    // free parts get no rail break. Skip in place, PartPlacement.source needs the list index
    if (part.free) return;
    const group = by.get(part.component);
    if (group) group.push({ part, at });
    else by.set(part.component, [{ part, at }]);
  });
  return [...by];
}

/**
 * Span of a free part: partFit.gap long, centred on the drop point, along rot. Flat pattern units.
 * Follows the seated path's flip rule: in-line parts flip by reversing the span, two-row parts via acrossRun.
 */
export function freeSpan(
  part: { x: number; y: number; rot?: number; flip?: boolean },
  fp: Footprint,
  tapeW: number,
  tapeMm: number,
): { a: Vec2; b: Vec2 } {
  const half = ((partFit(fp).gap * tapeW) / tapeMm) / 2;
  const th = ((part.rot ?? 0) * Math.PI) / 180;
  const ux = Math.cos(th), uy = Math.sin(th);
  const a = { x: part.x - ux * half, y: part.y - uy * half };
  const b = { x: part.x + ux * half, y: part.y + uy * half };
  return !acrossPart(fp) && part.flip ? { a: b, b: a } : { a, b };
}

/** Same part end for end */
function turnRound<T extends PartSpan>(span: T): T {
  return { ...span, a: span.b, b: span.a };
}

/** Bare span between the pads of a 1206 resistor in mm, from its KiCad footprint (parts.ts) */
export const RESISTOR_MM = RESISTOR.gap;

/** Switch pad pitch in mm from the C&K AYZ0102AGRLC footprint. Break is one pitch, between pads 2 and 3. */
export const SWITCH_PITCH_MM = SPDT.pitch;

/** Distance between the switch's two pad rows in mm. The break adds a neck so the idle throw is clear. */
export const SWITCH_ROW_MM = SPDT.rowSep;

/**
 * Keep-out around the idle throw in mm. The neck is solved from it: lateral clearance and pull-back
 * are legs of a right angle whose hypotenuse must clear the pad by this much.
 */
const SWITCH_KEEPOUT_MM = 1;

/** Neck for any part the rail steps across, from its pitch and pad. See SWITCH_NECK_MM. */
function neckFor(part: { pitch: number; pad: Box }): number {
  const reach = part.pad.h / 2 + SWITCH_KEEPOUT_MM;
  // Sideways clearance past the tape edge. Uses TAPE_MM since the neck constants are computed at load.
  // Wider "area" tape just gives a slightly generous neck.
  const lateral = Math.max(0, part.pitch - TAPE_MM / 2);
  // lateral clearance alone may suffice, then the neck only keeps the tape out of the housing
  const along = reach * reach - lateral * lateral;
  return along > 0 ? Math.sqrt(along) : part.pad.h / 2;
}

export const SWITCH_NECK_MM = neckFor({ pitch: SWITCH_PITCH_MM, pad: SPDT.pad });

export const SWITCH_GAP_MM = SWITCH_ROW_MM + SWITCH_NECK_MM;

/**
 * How a part meets the rail, read from its footprint. One row: rail runs along it, gap between the
 * outer pads. Two rows: rail steps across, gap is row separation plus a neck.
 */
export interface PartFit {
  rows: 1 | 2;
  /** Copper removed, in mm */
  gap: number;
  /** Copper needed either side of the break centre, in mm */
  before: number;
  after: number;
}

export function partFit(fp: Footprint): PartFit {
  const across = acrossPart(fp);
  if (!across) {
    const row = inlineTerminals(fp);
    // fewer than two terminals, nothing to bridge
    if (row.length < 2) return { rows: 1, gap: 0, before: 0, after: 0 };
    const [first, last] = [row[0]!, row[row.length - 1]!];
    // Centre to centre less half of each outer pad, measured along the part's own axis.
    // Along a y axis the pad's along-rail extent is h.
    const ax = padAxis(fp);
    const alongExt = (pad: Pad): number => (ax.alongIsY ? padSize(pad).h : padSize(pad).w);
    const gap = Math.abs(ax.along(last) - ax.along(first)) - (alongExt(first) + alongExt(last)) / 2;
    return { rows: 1, gap, before: gap, after: gap };
  }
  const gap = across.rowSep + neckFor(across);
  // Part's half-gap plus a pad each side. Uses pad.h: a two-row part is turned to the rail,
  // so its along-run extent is h. The one-row branch above is the opposite case.
  const reach = gap / 2 + across.pad.h;
  return { rows: 2, gap, before: reach, after: reach };
}

/**
 * Cut the run each resistor sits on, or the copper underneath shorts it out. Either rail works.
 * Halves come back as ordinary runs. Resistors snap to the nearest run.
 */
export function breakForResistors(
  traces: Trace2D[],
  resistors: { x: number; y: number }[],
  tapeW: number,
  /** Tape width in mm, see seatLed */
  tapeMm: number = TAPE_MM,
): { traces: Trace2D[]; placed: ResistorSpan[] } {
  // body length in pattern units, scaled by tapeW / tapeMm
  return breakRuns(traces, resistors, (RESISTOR_MM * tapeW) / tapeMm);
}

/** Break each run where a part sits, leaving gap of bare pattern. Shared by resistors and switches. */
export function breakRuns(
  traces: Trace2D[],
  parts: { x: number; y: number }[],
  gap: number,
  /** Copper the part needs either side of the break centre. A switch's terminals run past its gap. */
  reach: { before: number; after: number } = { before: gap, after: gap },
): { traces: Trace2D[]; placed: PartSpan[] } {
  const placed: PartSpan[] = [];
  if (!parts.length) return { traces, placed };
  const body = gap;
  let out = traces;
  for (const [at, r] of parts.entries()) {
    let bestRun = -1, bestSeg = -1, bestT = 0, bestD = Infinity;
    out.forEach((t, ti) => {
      for (let i = 1; i < t.pts.length; i++) {
        const a = t.pts[i - 1]!, b = t.pts[i]!;
        // squared length by hand, dist2 returns the distance
        const dx = b.x - a.x, dy = b.y - a.y;
        const l2 = dx * dx + dy * dy;
        if (l2 < 1e-18) continue;
        const u = Math.max(0, Math.min(1, ((r.x - a.x) * dx + (r.y - a.y) * dy) / l2));
        const p = { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
        const d = Math.hypot(r.x - p.x, r.y - p.y);
        if (d < bestD) { bestD = d; bestRun = ti; bestSeg = i; bestT = u; }
      }
    });
    if (bestRun < 0) continue; // no copper here, nothing to break
    // slide inboard if dropped near an end, turning the part round if only the other way fits
    const forward = fitWithin(out[bestRun]!, bestSeg, bestT, reach.before, reach.after);
    const moved = forward ?? fitWithin(out[bestRun]!, bestSeg, bestT, reach.after, reach.before);
    const split = moved
      ? splitRun(out, bestRun, moved.seg, moved.t, body)
      : { traces: out, span: null };
    out = split.traces;
    // turned round, the span is reported end for end
    if (split.span) {
      const span = split.span;
      placed.push(forward ? { ...span, source: at } : { a: span.b, b: span.a, net: span.net, source: at });
    }
  }
  return { traces: out, placed };
}

/**
 * Land copper under a switch: a stub to the common and an L to one throw. The other throw stays off
 * the copper, which opens the circuit. Stubs are pad width so they do not short across terminals.
 */
/** Across the run, toward the live throw side. PartSpan.flip swaps it. */
export function acrossRun(u: Vec2, flip?: boolean): Vec2 {
  return flip ? { x: u.y, y: -u.x } : { x: -u.y, y: u.x };
}

/**
 * Seat a three-terminal part so the idle throw is furthest from other copper. Ties stay unflipped.
 * Cannot help where both sides are bad, sliding along the run would.
 */
function idleSide(span: PartSpan, traces: Trace2D[], pitch: number, over: number, rowSep: number): boolean {
  const d = sub(span.b, span.a);
  const L = len(d);
  if (L < 1e-12) return false;
  const u = { x: d.x / L, y: d.y / L };
  const row = { x: span.a.x + u.x * rowSep, y: span.a.y + u.y * rowSep };
  const clearance = (flip: boolean): number => {
    // The idle throw is opposite the live one.
    const p = acrossRun(u, !flip);
    const c = { x: row.x + p.x * (pitch + over), y: row.y + p.y * (pitch + over) };
    let nearest = Infinity;
    for (const t of traces) {
      for (let i = 1; i < t.pts.length; i++) {
        nearest = Math.min(nearest, distToSeg(c, t.pts[i - 1]!, t.pts[i]!));
      }
    }
    return nearest;
  };
  return clearance(true) > clearance(false) + 1e-9;
}

/**
 * Does a three-terminal part seated here keep every terminal off the other net's copper?
 * A veto: if not, the part is not placed and is reported as not fitting.
 */
function clearOfOtherNet(
  span: PartSpan, traces: Trace2D[], tapeW: number,
  pitch: number, pad: { w: number; h: number }, rowSep: number,
): boolean {
  const d = sub(span.b, span.a);
  const L = len(d);
  if (L < 1e-12) return false;
  const u = { x: d.x / L, y: d.y / L };
  const p = acrossRun(u, span.flip);
  const row = { x: span.a.x + u.x * rowSep, y: span.a.y + u.y * rowSep };
  const centres = [
    span.a,                                                                        // common
    { x: row.x + p.x * pitch, y: row.y + p.y * pitch },                            // live throw
    { x: row.x - p.x * pitch, y: row.y - p.y * pitch },                            // idle throw
  ];
  const other = traces.filter((t) => t.net !== span.net);
  for (const c of centres) {
    // check all four pad corners
    for (const sx of [-1, 1]) {
      for (const sy of [-1, 1]) {
        const q = {
          x: c.x + (p.x * sx * pad.w + u.x * sy * pad.h) / 2,
          y: c.y + (p.y * sx * pad.w + u.y * sy * pad.h) / 2,
        };
        for (const t of other) {
          const half = (t.width ?? tapeW) / 2;
          for (let i = 1; i < t.pts.length; i++) {
            if (distToSeg(q, t.pts[i - 1]!, t.pts[i]!) < half) return false;
          }
        }
      }
    }
  }
  return true;
}

/** Distance from a point to a segment */
function distToSeg(r: Vec2, a: Vec2, b: Vec2): number {
  const dx = b.x - a.x, dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  if (l2 < 1e-18) return len(sub(r, a));
  const t = Math.max(0, Math.min(1, ((r.x - a.x) * dx + (r.y - a.y) * dy) / l2));
  return Math.hypot(r.x - (a.x + t * dx), r.y - (a.y + t * dy));
}

/**
 * The common and live-throw lands of an across-the-rail part.
 * padW is the pad extent across the run (land width), padL along it (how far past the terminal).
 */
function switchLand(
  span: PartSpan,
  pitch: number,
  padW: number,
  padL: number,
  rowSep: number,
): Trace2D[] {
  const { a, b } = span;
  const d = sub(b, a);
  const L = len(d);
  if (L < 1e-12) return [];
  const u = { x: d.x / L, y: d.y / L };
  const p = acrossRun(u, span.flip);
  // Common at the near cut end, throws a row along. One throw gets a land, the other stays bare.
  // over is half the along-run extent, reach half the across-run extent: different axes.
  const over = padL / 2;
  const reach = padW / 2;
  const row = { x: a.x + u.x * rowSep, y: a.y + u.y * rowSep };
  const live = { x: row.x + p.x * (pitch + reach), y: row.y + p.y * (pitch + reach) };
  // land centred on the terminal, half a pad each way, so the whole pad has copper under it
  const commonStart = { x: a.x - u.x * over, y: a.y - u.y * over };
  const commonEnd = { x: a.x + u.x * over, y: a.y + u.y * over };
  return [
    { net: span.net, pts: [commonStart, commonEnd], width: padW },
    { net: span.net, pts: [b, live], width: padW },
  ];
}

/** Move a break inboard until a half-body fits each side, measured along the run. Null if too short. */
function fitWithin(
  run: Trace2D,
  seg: number,
  t: number,
  before: number,
  after: number,
): { seg: number; t: number } | null {
  const segs: number[] = [];
  let total = 0;
  for (let i = 1; i < run.pts.length; i++) {
    const l = len(sub(run.pts[i]!, run.pts[i - 1]!));
    segs.push(l);
    total += l;
  }
  // Enough copper either side of the break's centre to seat the part.
  if (total <= before + after) return null;
  let at = 0;
  for (let i = 0; i < seg - 1; i++) at += segs[i]!;
  at += (segs[seg - 1] ?? 0) * t;
  const want = Math.min(Math.max(at, before), total - after);
  // Back to a segment and a fraction along it.
  let acc = 0;
  for (let i = 0; i < segs.length; i++) {
    if (want <= acc + segs[i]! || i === segs.length - 1) {
      const f = segs[i]! > 0 ? Math.min(Math.max((want - acc) / segs[i]!, 0), 1) : 0;
      return { seg: i + 1, t: f };
    }
    acc += segs[i]!;
  }
  return null;
}

/** Split run ri at a point, leaving body of bare pattern between the halves */
function splitRun(
  traces: Trace2D[],
  ri: number,
  seg: number,
  t: number,
  body: number,
): { traces: Trace2D[]; span: Omit<ResistorSpan, "source"> | null } {
  const run = traces[ri]!;
  const a = run.pts[seg - 1]!, b = run.pts[seg]!;
  const at = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
  // walk half the body each way so the gap is centred on the resistor
  const head = [...run.pts.slice(0, seg), at];
  const tail = [at, ...run.pts.slice(seg)];
  const first = trimEnd(head, body / 2);
  const second = trimEnd([...tail].reverse(), body / 2).reverse();
  const kept: Trace2D[] = [];
  for (const pts of [first, second]) if (pts.length >= 2) kept.push({ net: run.net, pts });
  // run too short to break keeps its copper so the branch keeps its supply
  if (kept.length < 2) return { traces, span: null };
  const span = { a: first[first.length - 1]!, b: second[0]!, net: run.net };
  return { traces: [...traces.slice(0, ri), ...kept, ...traces.slice(ri + 1)], span };
}

/** Trim back of length off the end of a polyline */
function trimEnd(pts: Vec2[], back: number): Vec2[] {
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

/** Turn a net's walk into tape to lay: drop retraced segments and split the tree into long chains. */
function asTree(branches: Vec2[][], net: "pwr" | "gnd", first: Vec2, required: Vec2[]): Trace2D[] {
  const flat = branches.filter((b) => b.length >= 2);
  if (!flat.length) return branches.length ? [{ pts: branches[0]!, net }] : [];

  const nodes = new Map<string, Vec2>();
  const edges = new Map<string, { a: string; b: string; w: number }>();
  for (const pts of flat) {
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1]!, b = pts[i]!;
      const ka = ptKey(a), kb = ptKey(b);
      if (ka === kb) continue;
      nodes.set(ka, a);
      nodes.set(kb, b);
      // Keyed, so a segment walked twice is stored once.
      edges.set(chordKey(a, b), { a: ka, b: kb, w: Math.sqrt(dist2(a, b)) });
    }
  }
  if (!edges.size) return [{ pts: flat[0]!, net }];

  // spanning tree, shortest edges first, drops cycles so each pad has one path
  const parent = new Map<string, string>();
  const find = (k: string): string => {
    let r = k;
    while (parent.get(r) !== r) r = parent.get(r)!;
    while (parent.get(k) !== r) { const nxt = parent.get(k)!; parent.set(k, r); k = nxt; }
    return r;
  };
  for (const k of nodes.keys()) parent.set(k, k);

  const adj = new Map<string, Set<string>>();
  for (const k of nodes.keys()) adj.set(k, new Set());
  const sorted = [...edges.values()].sort((x, y) => x.w - y.w || (x.a < y.a ? -1 : 1));
  for (const e of sorted) {
    const ra = find(e.a), rb = find(e.b);
    if (ra === rb) continue; // would close a loop: that is the double connection
    parent.set(ra, rb);
    adj.get(e.a)!.add(e.b);
    adj.get(e.b)!.add(e.a);
  }

  // prune dead ends that are not pads or the terminal
  const keep = new Set(required.map(ptKey));
  keep.add(ptKey(first));
  for (;;) {
    const dead = [...adj.keys()].filter((k) => adj.get(k)!.size === 1 && !keep.has(k));
    if (!dead.length) break;
    for (const k of dead) {
      for (const n of adj.get(k)!) adj.get(n)!.delete(k);
      adj.get(k)!.clear();
    }
  }

  // longest runs from this net's terminal
  const out: Trace2D[] = [];
  const firstKey = ptKey(first);
  const starts = [...adj.keys()].sort((a, b) => {
    if (a === firstKey) return -1;
    if (b === firstKey) return 1;
    return (adj.get(a)!.size - adj.get(b)!.size) || (a < b ? -1 : 1);
  });
  for (const from of starts) {
    while (adj.get(from)!.size) {
      const chain: Vec2[] = [nodes.get(from)!];
      let at = from;
      for (;;) {
        const options = [...adj.get(at)!];
        if (!options.length) break;
        // at a junction, carry straight on so a strip does not turn at every fork
        let to = options[0]!;
        if (options.length > 1 && chain.length >= 2) {
          const came = unit(sub(nodes.get(at)!, chain[chain.length - 2]!));
          let bestDot = -Infinity;
          for (const cand of options) {
            const d = unit(sub(nodes.get(cand)!, nodes.get(at)!));
            const dot = came.x * d.x + came.y * d.y;
            if (dot > bestDot) { bestDot = dot; to = cand; }
          }
        }
        adj.get(at)!.delete(to);
        adj.get(to)!.delete(at);
        chain.push(nodes.get(to)!);
        at = to;
      }
      if (chain.length >= 2) out.push({ pts: chain, net });
    }
  }
  return out.length ? out : [{ pts: flat[0]!, net }];
}

/** Points where one run of a net joins another. Straightening must keep these or the circuit opens. */
function junctions(traces: Trace2D[]): Vec2[] {
  const count = new Map<string, { p: Vec2; n: number }>();
  for (const t of traces) {
    // count a point once per run
    for (const key of new Set(t.pts.map(ptKey))) {
      const at = t.pts.find((p) => ptKey(p) === key)!;
      const rec = count.get(key);
      if (rec) rec.n++;
      else count.set(key, { p: at, n: 1 });
    }
  }
  return [...count.values()].filter((r) => r.n > 1).map((r) => r.p);
}

/**
 * Pull runs straight where the direct line is legal: on the body, a tape width off chips,
 * not crossing the other net. Pads and terminals are anchors a shortcut may not skip.
 */
function straighten(
  traces: Trace2D[],
  keep: Vec2[],
  bodies: [Vec2, Vec2][],
  onBody: (a: Vec2, b: Vec2) => boolean,
  others: Trace2D[],
  clear: number,
  apart: number,
  forbidden: Vec2,
  forbiddenClear: number,
  terminals: [Vec2, Vec2],
  near: number,
): Trace2D[] {
  const anchors = new Set(keep.map(ptKey));
  const legal = (a: Vec2, b: Vec2): boolean => {
    if (!onBody(a, b)) return false;
    // A shortcut may not sweep across the other net's battery terminal.
    if (segPointDist(a, b, forbidden) < forbiddenClear) return false;
    const L = Math.sqrt(dist2(a, b));
    const steps = Math.max(2, Math.ceil(L / (clear * 0.5)));
    for (const [c, d] of bodies) {
      // no shortcut may cross a chip, pad exemption or not
      if (segsCross(a, b, c, d)) return false;
      // only the landing pad's neighbourhood is exempt, same rule as the under-chip measure
      const own = anchors.has(ptKey(c)) ? c : anchors.has(ptKey(d)) ? d : null;
      for (let k = 0; k <= steps; k++) {
        const u = k / steps;
        const m = { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
        if (own && Math.sqrt(dist2(m, own)) <= clear * 1.2) continue;
        if (segPointDist(c, d, m) < clear) return false;
      }
    }
    // near the terminals the nets are always close, so only crossing is forbidden there
    const nearBattery =
      len(sub(a, terminals[0])) < near || len(sub(a, terminals[1])) < near ||
      len(sub(b, terminals[0])) < near || len(sub(b, terminals[1])) < near;

    // shortcut must stay a tape width from the other net, or straightening makes them shadow each other
    for (const o of others) {
      for (let i = 1; i < o.pts.length; i++) {
        const gap = segNearSeg(a, b, o.pts[i - 1]!, o.pts[i]!);
        if (nearBattery ? gap <= 0 : gap < apart) return false;
      }
    }
    return true;
  };

  return traces.map((t) => {
    const pts = t.pts;
    const out: Vec2[] = [pts[0]!];
    let i = 0;
    while (i < pts.length - 1) {
      // reach as far ahead as the direct line allows, stopping at the first anchor
      let best = i + 1;
      for (let j = i + 2; j < pts.length; j++) {
        if (anchors.has(ptKey(pts[j - 1]!))) break; // cannot skip past a pad or a terminal
        if (!legal(pts[i]!, pts[j]!)) continue;
        best = j;
      }
      out.push(pts[best]!);
      i = best;
    }
    return { pts: out, net: t.net };
  });
}

/** Binary min-heap keyed by string, for the corridor search */
class MinHeap {
  private readonly keys: string[] = [];
  private readonly cost: number[] = [];

  push(key: string, c: number): void {
    this.keys.push(key);
    this.cost.push(c);
    let i = this.keys.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.cost[p]! <= this.cost[i]!) break;
      this.swap(i, p);
      i = p;
    }
  }

  pop(): string | null {
    if (!this.keys.length) return null;
    const top = this.keys[0]!;
    const lastKey = this.keys.pop()!;
    const lastCost = this.cost.pop()!;
    if (this.keys.length) {
      this.keys[0] = lastKey;
      this.cost[0] = lastCost;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < this.keys.length && this.cost[l]! < this.cost[m]!) m = l;
        if (r < this.keys.length && this.cost[r]! < this.cost[m]!) m = r;
        if (m === i) break;
        this.swap(i, m);
        i = m;
      }
    }
    return top;
  }

  private swap(a: number, b: number): void {
    [this.keys[a], this.keys[b]] = [this.keys[b]!, this.keys[a]!];
    [this.cost[a], this.cost[b]] = [this.cost[b]!, this.cost[a]!];
  }
}

/** Unordered key for a chord between two midpoints */
function chordKey(a: Vec2, b: Vec2): string {
  const ka = ptKey(a), kb = ptKey(b);
  return ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
}

/** Does a chord between two boundary points stay on the face. Sampled to catch concave faces. */
function chordInside(f: FlatFace, a: Vec2, b: Vec2, faces: FlatFace[], tapeW: number): boolean {
  // no chord across a cut, even when its lips still line up, see seamsOf
  if (crossesSeam(faces, a, b)) return false;
  const L = Math.hypot(b.x - a.x, b.y - a.y);
  const half = tapeW * 0.5;
  const nx = L < 1e-12 ? 0 : (-(b.y - a.y) / L) * half;
  const ny = L < 1e-12 ? 0 : ((b.x - a.x) / L) * half;
  // sample by tape width so long chords cannot skip off the material between samples
  const steps = Math.max(8, Math.ceil(L / half));
  for (let k = 1; k < steps; k++) {
    const u = k / steps;
    const m = { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
    if (!pointInPolyLocal(f.poly, m)) return false;
    // strip edges may cross onto a neighbour tile but not off the material
    if (pointInFace(faces, { x: m.x + nx, y: m.y + ny }) < 0) return false;
    if (pointInFace(faces, { x: m.x - nx, y: m.y - ny }) < 0) return false;
  }
  return true;
}

/** Even-odd point in polygon, independent of face indices */
function pointInPolyLocal(poly: Vec2[], p: Vec2): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]!, b = poly[j]!;
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

/** Faces reachable from start over the material */
export function reachableFaces(c: Corridor, start: number): Set<number> {
  const seen = new Set<number>([start]);
  const queue = [start];
  while (queue.length) {
    const at = queue.shift()!;
    for (const m of c.mids.get(at) ?? []) {
      // refused nodes block passage, must match searchCorridor or an LED shows as wired with no copper
      if (c.refused.has(ptKey(m))) continue;
      for (const f of c.faceOf.get(ptKey(m)) ?? []) {
        if (seen.has(f)) continue;
        seen.add(f);
        queue.push(f);
      }
    }
  }
  return seen;
}

/** Move waypoints on occupied hinges to the nearer end corner when that clears the chip. */
function dodgeChips(pts: Vec2[], targets: Target[], onBody: (a: Vec2, b: Vec2) => boolean): Vec2[] {
  const byHinge = new Map<string, Target>();
  for (const t of targets) byHinge.set(ptKey(t.hinge), t);
  const out = pts.slice();
  for (let i = 1; i < out.length - 1; i++) {
    const t = byHinge.get(ptKey(out[i]!));
    if (!t) continue;
    const a = out[i - 1]!, b = out[i + 1]!;
    const body: [Vec2, Vec2] = [t.legs[0], t.legs[1]];
    if (!segsCross(a, out[i]!, ...body) && !segsCross(out[i]!, b, ...body)) continue;
    // take the first end corner that clears the chip on both sides
    for (const end of [t.ends[0], t.ends[1]].sort((x, y) => dist2(x, a) - dist2(y, a))) {
      // dodge only counts if it clears the chip and stays on the body
      if (
        !segsCross(a, end, ...body) &&
        !segsCross(end, b, ...body) &&
        onBody(a, end) &&
        onBody(end, b)
      ) {
        out[i] = end;
        break;
      }
    }
  }
  return out;
}

/** Travel network: face centres joined to their hinge midpoints, so paths stay inside the silhouette. */
export interface Corridor {
  /** Per face: its edge midpoints, the ways in and out */
  mids: Map<number, Vec2[]>;
  /** Faces owning each midpoint. A shared-edge midpoint belongs to both tiles. */
  faceOf: Map<string, number[]>;
  point: Map<string, Vec2>;
  /** Per face: midpoint pairs whose chord stays on the tile */
  chords: Map<number, Set<string>>;
  /** Extra cost to cross at this node: mountain fold, steep valley or cut */
  cost: Map<string, number>;
  /**
   * Nodes copper may not use because the crease strain exceeds SheetSpec.strainLimit.
   * Empty unless a limit is set. A cost means go round, this means no route.
   */
  refused: Set<string>;
}

/** Unordered key for the edge between two vertex ids */
const edgeKeyOf = (a: number, b: number): string => (a < b ? `${a}_${b}` : `${b}_${a}`);

/**
 * Cost of one crossing of this hinge as a fraction of the full crease price, from crease strain.
 * Cuts pay full (currently unreachable). No fold angle: mountain pays full, others free.
 */
/**
 * Whether copper may not cross this hinge, see SheetSpec.strainLimit.
 * Cuts always refused. Creases with no recorded angle never refused.
 */
function creaseRefused(g: GapEdge, tapeW: number, tapeMm: number, sheet: SheetSpec): boolean {
  if (sheet.strainLimit == null) return false;
  if (g.dihedral == null) return false;
  const mmPerUnit = tapeW > 0 ? tapeMm / tapeW : 0;
  const hingeMm = Math.hypot(g.legB.x - g.legA.x, g.legB.y - g.legA.y) * mmPerUnit;
  return overStrainLimit(hingeMm, g.dihedral, sheet);
}

function creaseFraction(g: GapEdge, tapeW: number, tapeMm: number, sheet: SheetSpec): number {
  if (g.assignment === "C") return 1;
  if (g.dihedral == null) return g.assignment === "M" ? 1 : 0;
  const mmPerUnit = tapeW > 0 ? tapeMm / tapeW : 0;
  const hingeMm = Math.hypot(g.legB.x - g.legA.x, g.legB.y - g.legA.y) * mmPerUnit;
  return creaseCostFraction(hingeMm, g.dihedral, sheet);
}

/** Travel network over edge midpoints, with chords across each face so a second net has other routes. */
export function buildCorridor(
  faces: FlatFace[],
  gaps: GapEdge[],
  foldPenalty: number,
  tapeW: number,
  sheet: SheetSpec = DEFAULT_SHEET,
  /** Tape width in mm, only used to get the hinge width in mm for crease strain */
  tapeMm: number = TAPE_MM,
): Corridor {
  const mids = new Map<number, Vec2[]>();
  const faceOf = new Map<string, number[]>();
  const point = new Map<string, Vec2>();
  const cost = new Map<string, number>();

  // Crossing penalties from Nakaya et al., "4D Leaf Circuits" (SCF '25), Algorithm 1.
  // Traces over mountain folds and valleys past 170° fail early. Cuts are added since tape there spans a hole.
  const penaltyOf = new Map<string, number>();
  const refusedEdges = new Set<string>();
  for (const g of gaps) {
    const price = foldPenalty * creaseFraction(g, tapeW, tapeMm, sheet);
    if (price > 0) penaltyOf.set(edgeKeyOf(g.verts[0], g.verts[1]), price);
    if (creaseRefused(g, tapeW, tapeMm, sheet)) refusedEdges.add(edgeKeyOf(g.verts[0], g.verts[1]));
  }
  const refused = new Set<string>();
  const gapKeys = new Set(gaps.map((g) => ptKey(g.point)));

  faces.forEach((f, fi) => {
    const list: Vec2[] = [];
    const n = f.verts.length;
    for (let k = 0; k < n; k++) {
      // measure from the lower vertex id so both faces compute identical crossing points
      const va = f.verts[k]!, vb = f.verts[(k + 1) % n]!;
      const fwd = va <= vb;
      const pa = fwd ? f.poly[k]! : f.poly[(k + 1) % n]!;
      const pb = fwd ? f.poly[(k + 1) % n]! : f.poly[k]!;
      // two crossing points per edge so the nets need not meet at every tile boundary
      for (const u of EDGE_CROSSINGS) {
        const m = { x: pa.x + (pb.x - pa.x) * u, y: pa.y + (pb.y - pa.y) * u };
        const key = ptKey(m);
        list.push(m);
        point.set(key, m);
        const owners = faceOf.get(key) ?? [];
        if (!owners.includes(fi)) owners.push(fi);
        faceOf.set(key, owners);
        const pen = penaltyOf.get(edgeKeyOf(va, vb));
        if (pen) cost.set(key, pen);
        if (refusedEdges.has(edgeKeyOf(va, vb))) refused.add(key);
      }
    }
    mids.set(fi, list);
  });

  // keep only chords that stay on the tile, concave faces have some that leave it
  const chords = new Map<number, Set<string>>();
  faces.forEach((f, fi) => {
    const list = mids.get(fi) ?? [];
    const ok = new Set<string>();
    for (let a = 0; a < list.length; a++) {
      for (let b = a + 1; b < list.length; b++) {
        if (chordInside(f, list[a]!, list[b]!, faces, tapeW)) {
          ok.add(chordKey(list[a]!, list[b]!));
        }
      }
    }
    chords.set(fi, ok);
  });
  // gap midpoints should already be edge midpoints, drop any that are not
  for (const key of gapKeys) {
    if (!point.has(key)) continue;
  }
  return { mids, faceOf, point, chords, cost, refused };
}

/** Waypoints from tile from to tile to, pads excluded. taken makes waypoints the other net used dearer. */
export function corridorPath(
  c: Corridor,
  from: number,
  to: number,
  blocked: Set<string>,
  taken: Map<string, number>,
  forbid: { at: Vec2; r: number } | null,
  origin: Vec2 | null,
  legOk: ((a: Vec2, b: Vec2) => boolean) | null,
  mine: Set<string> | null,
  theirs: Vec2[][] | null,
): Vec2[] {
  // Try with terminal-sweeping chords forbidden first, fall back to tolled search if no route.
  if (forbid || theirs?.length) {
    const strict = searchCorridor(c, from, to, blocked, taken, forbid, true, origin, legOk, mine, theirs);
    if (strict.length) return strict;
  }
  return searchCorridor(c, from, to, blocked, taken, forbid, false, origin, legOk, mine, theirs);
}

export function searchCorridor(
  c: Corridor,
  from: number,
  to: number,
  blocked: Set<string>,
  taken: Map<string, number>,
  forbid: { at: Vec2; r: number } | null,
  strict: boolean,
  origin: Vec2 | null,
  legOk: ((a: Vec2, b: Vec2) => boolean) | null,
  mine: Set<string> | null,
  theirs: Vec2[][] | null,
): Vec2[] {
  if (from === to) return [];
  const starts = (c.mids.get(from) ?? []).filter((m) => !c.refused.has(ptKey(m)));
  const goal = new Set((c.mids.get(to) ?? []).map(ptKey).filter((k) => !c.refused.has(k)));
  if (!starts.length || !goal.size) return [];

  const cost = (key: string, step: number): number => {
    // Own tape is discounted so branches merge into the trunk. A discount, since negative weights break Dijkstra.
    const own = mine?.has(key) ? OWN_TAPE_DISCOUNT : 1;
    // fold penalty is a fixed price per crease
    const fold = c.cost.get(key) ?? 0;
    const chip = blocked.has(key) ? OCCUPIED_TOLL : 1;
    const shared = 1 + (taken.get(key) ?? 0) * SHARED_TOLL;
    return step * chip * shared * own + fold;
  };

  const dist = new Map<string, number>();
  const prev = new Map<string, string>();
  const seen = new Set<string>();
  const heap = new MinHeap();
  for (const m of starts) {
    // the origin leg is not a chord, check it stays on the material
    if (origin && legOk && !legOk(origin, m)) continue;
    const k = ptKey(m);
    // price from the actual start so the first leg is not free
    const d = cost(k, origin ? Math.sqrt(dist2(origin, m)) : 0);
    dist.set(k, d);
    heap.push(k, d);
  }

  let end: string | null = null;
  while (true) {
    // binary heap, a linear scan was too slow inside the polarity descent
    const top = heap.pop();
    if (!top) break;
    const at: string | null = top;
    if (seen.has(at)) continue;
    const best = dist.get(at)!;
    if (goal.has(at)) { end = at; break; }
    seen.add(at);
    const here = c.point.get(at)!;
    // neighbours: other midpoints of every face this one belongs to
    for (const f of c.faceOf.get(at) ?? []) {
      const ok = c.chords.get(f);
      for (const m of c.mids.get(f) ?? []) {
        const k = ptKey(m);
        if (k === at) continue;
        if (c.refused.has(k)) continue; // crease would crack the trace, see strainLimit
        if (ok && !ok.has(chordKey(here, m))) continue; // that chord would leave the tile
        // a chord can pass near the terminal with both ends clear, so measure the chord
        const sweeps = forbid ? segPointDist(here, m, forbid.at) < forbid.r : false;
        if (sweeps && strict) continue;
        // Chords crossing the other net are refused on the strict pass and very dear on the fallback.
        const cuts = theirs ? crossesAny(here, m, theirs) : false;
        if (cuts && strict) continue;
        const w = best + cost(k, Math.sqrt(dist2(here, m))) * (sweeps || cuts ? TERMINAL_TOLL : 1);
        if (w < (dist.get(k) ?? Infinity)) {
          dist.set(k, w);
          prev.set(k, at);
          heap.push(k, w);
        }
      }
    }
  }
  if (!end) return [];
  const out: Vec2[] = [];
  let cur: string | undefined = end;
  while (cur) {
    out.push(c.point.get(cur)!);
    cur = prev.get(cur);
  }
  out.reverse();
  return out;
}

/** Greedy nearest-neighbour order from the battery */
/** Nearest-neighbour then 2-opt order over pts from from. Used per net so pads are taken in sequence. */
function tourOf(from: Vec2, pts: Vec2[]): number[] {
  const left = pts.map((_, i) => i);
  const order: number[] = [];
  let at = from;
  while (left.length) {
    let best = 0;
    for (let k = 1; k < left.length; k++) {
      if (dist2(pts[left[k]!]!, at) < dist2(pts[left[best]!]!, at)) best = k;
    }
    const pick = left.splice(best, 1)[0]!;
    order.push(pick);
    at = pts[pick]!;
  }
  // 2-opt: reverse any span that shortens the walk
  const at2 = (i: number): Vec2 => (i < 0 ? from : pts[order[i]!]!);
  const walk = (): number => {
    let sum = 0;
    for (let i = 0; i < order.length; i++) sum += len(sub(at2(i), at2(i - 1)));
    return sum;
  };
  for (let guard = 0, moved = true; moved && guard < 32; guard++) {
    moved = false;
    for (let i = 0; i < order.length - 1 && !moved; i++) {
      for (let j = i + 1; j < order.length && !moved; j++) {
        const before = walk();
        const span = order.slice(i, j + 1).reverse();
        const trial = [...order.slice(0, i), ...span, ...order.slice(j + 1)];
        const keep = order.slice();
        order.splice(0, order.length, ...trial);
        if (walk() < before - 1e-12) moved = true;
        else order.splice(0, order.length, ...keep);
      }
    }
  }
  return order;
}

function nearestTour(centre: Vec2, targets: Target[]): number[] {
  const left = targets.map((_, i) => i);
  const order: number[] = [];
  let at = centre;
  while (left.length) {
    let best = 0;
    for (let k = 1; k < left.length; k++) {
      if (dist2(targets[left[k]!]!.hinge, at) < dist2(targets[left[best]!]!.hinge, at)) best = k;
    }
    const pick = left.splice(best, 1)[0]!;
    order.push(pick);
    at = targets[pick]!.hinge;
  }
  return order;
}

/** 2-opt on the open path from the battery, run to a local optimum to remove self-crossings */
function twoOpt(order: number[], centre: Vec2, targets: Target[]): number[] {
  const pos = (i: number): Vec2 => (i < 0 ? centre : targets[order[i]!]!.hinge);
  const tourLen = (): number => {
    let s = 0;
    for (let i = 0; i < order.length; i++) s += len(sub(pos(i), pos(i - 1)));
    return s;
  };
  let improved = true;
  let guard = 0;
  while (improved && guard++ < 64) {
    improved = false;
    for (let i = 0; i < order.length - 1 && !improved; i++) {
      for (let j = i + 1; j < order.length && !improved; j++) {
        const before = tourLen();
        const span = order.slice(i, j + 1).reverse();
        const trial = [...order.slice(0, i), ...span, ...order.slice(j + 1)];
        const kept = order;
        order = trial;
        if (tourLen() < before - 1e-12) improved = true;
        else order = kept;
      }
    }
  }
  return order;
}

/** Drop consecutive duplicate points to avoid zero-length segments */
function dedupe(pts: Vec2[]): Vec2[] {
  const out: Vec2[] = [];
  for (const p of pts) {
    const last = out[out.length - 1];
    if (last && dist2(last, p) < 1e-18) continue;
    out.push(p);
  }
  return out;
}

/**
 * Plan quality as a tuple ranked worst fault first, compared by lexLess. Lower is better.
 * No amount of a lower tier may outweigh a higher one. Index 3 is a sum, see planRoutes.
 */
export type PlanKey = readonly [
  chips: number,
  terminals: number,
  crossings: number,
  defects: number,
  length: number,
];

/**
 * Whether a is strictly better than b, lexicographically.
 * upto limits the compared entries, e.g. 4 to ignore length. Equal keys give false.
 */
export function lexLess(a: PlanKey, b: PlanKey, upto: number = a.length): boolean {
  for (let i = 0; i < upto; i++) {
    if (a[i] !== b[i]) return a[i]! < b[i]!;
  }
  return false;
}

/** All entries zero, search can stop */
function flawless(k: PlanKey): boolean {
  return k.every((v) => v === 0);
}

/** Count proper PWR/GND crossings */
export function countNetCrossings(traces: Trace2D[]): number {
  let n = 0;
  for (let i = 0; i < traces.length; i++) {
    for (let j = i + 1; j < traces.length; j++) {
      const A = traces[i]!, B = traces[j]!;
      if (A.net === B.net) continue; // same net may overlap freely: single-sided tape, one potential
      for (let a = 1; a < A.pts.length; a++) {
        for (let b = 1; b < B.pts.length; b++) {
          if (segsCross(A.pts[a - 1]!, A.pts[a]!, B.pts[b - 1]!, B.pts[b]!)) n++;
        }
      }
    }
  }
  return n;
}

/** Count traces running over an LED body */
export function countOverLed(traces: Trace2D[], pads: PadPair[]): number {
  let n = 0;
  for (const t of traces) {
    for (const p of pads) {
      if (p.pwr.x === 0 && p.pwr.y === 0 && p.gnd.x === 0 && p.gnd.y === 0) continue;
      // landing on its own pad is fine
      if (polyCrosses(t.pts, p.pwr, p.gnd)) n++;
    }
  }
  return n;
}

/**
 * Chips with tape under them: centreline within clear of the body, own pad landing allowed.
 * countOverLed misses these since it ignores tape width. Still violated on bundled models.
 */
export function countUnderLed(
  traces: Trace2D[],
  pads: PadPair[],
  clear: number,
  padR: number,
): number {
  let n = 0;
  for (const pad of pads) {
    if (isOrigin(pad.pwr) && isOrigin(pad.gnd)) continue;
    let bad = false;
    for (const t of traces) {
      // pad this run may land on: its rail's own, none for a declared net
      const own: Vec2 | null =
        t.net === "pwr" ? pad.pwr : t.net === "gnd" ? pad.gnd : null;
      for (let i = 1; i < t.pts.length && !bad; i++) {
        const a = t.pts[i - 1]!, b = t.pts[i]!;
        const L = len(sub(b, a));
        const steps = Math.max(2, Math.ceil(L / (clear * 0.5)));
        for (let k = 0; k <= steps; k++) {
          const u = k / steps;
          const m = { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
          if (own && len(sub(m, own)) <= padR) continue; // landing on its own pad is expected
          if (segPointDist(pad.pwr, pad.gnd, m) < clear) { bad = true; break; }
        }
      }
      if (bad) break;
    }
    if (bad) n++;
  }
  return n;
}

const isOrigin = (p: Vec2): boolean => p.x === 0 && p.y === 0;

/** Closest approach of segments ab and cd, 0 if they intersect */
function segNearSeg(a: Vec2, b: Vec2, c: Vec2, d: Vec2): number {
  if (segsCross(a, b, c, d)) return 0;
  return Math.min(
    segPointDist(a, b, c), segPointDist(a, b, d),
    segPointDist(c, d, a), segPointDist(c, d, b),
  );
}

/** Distance from p to segment ab */
function segPointDist(a: Vec2, b: Vec2, p: Vec2): number {
  const ab = sub(b, a);
  const L2 = ab.x * ab.x + ab.y * ab.y;
  const t = L2 < 1e-18 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * ab.x + (p.y - a.y) * ab.y) / L2));
  return len(sub(p, { x: a.x + ab.x * t, y: a.y + ab.y * t }));
}

/** Runs passing under the other net's battery terminal, which shorts the battery */
export function countUnderTerminal(
  traces: Trace2D[],
  term: PadPair,
  clear: number,
): number {
  let n = 0;
  for (const t of traces) {
    // a rail clears the other rail's terminal, a declared net clears both
    const forbidden =
      t.net === "pwr" ? [term.gnd] : t.net === "gnd" ? [term.pwr] : [term.pwr, term.gnd];
    for (let i = 1; i < t.pts.length; i++) {
      const a = t.pts[i - 1]!, b = t.pts[i]!;
      if (forbidden.some((f) => segPointDist(a, b, f) < clear)) {
        n++;
        break; // one fault per run is enough to report
      }
    }
  }
  return n;
}

/**
 * Length where PWR and GND lie on each other, sampled. Same-net overlap is fine.
 * Unsolved: both nets share one spine through the pattern.
 */
export function overlapLength(traces: Trace2D[], tol: number): number {
  // Each unordered pair of nets once. Counting per run would charge PWR/GND twice and change
  // the score the bus router relies on.
  const nets = [...new Set(traces.map((t) => t.net))];
  const pairs: [string, string][] = [];
  for (let i = 0; i < nets.length; i++) {
    for (let j = i + 1; j < nets.length; j++) {
      // PWR first for the rail pair so the sampled side stays the same
      const [a, b] = [nets[i]!, nets[j]!];
      pairs.push(b === "pwr" ? [b, a] : [a, b]);
    }
  }
  let shared = 0;
  for (const [from, to] of pairs) {
  const gnd = traces.filter((t) => t.net === to);
  for (const a of traces.filter((t) => t.net === from)) {
    for (let i = 1; i < a.pts.length; i++) {
      const p = a.pts[i - 1]!, q = a.pts[i]!;
      const L = len(sub(q, p));
      if (L < 1e-12) continue;
      const steps = Math.max(2, Math.ceil(L / tol));
      let hits = 0;
      for (let k = 0; k < steps; k++) {
        const u = (k + 0.5) / steps;
        const m = { x: p.x + (q.x - p.x) * u, y: p.y + (q.y - p.y) * u };
        if (gnd.some((b) => nearPolyline(b.pts, m) <= tol)) hits++;
      }
      shared += (L * hits) / steps;
    }
  }
  }
  return shared;
}

/** Distance from p to polyline pts */
function nearPolyline(pts: Vec2[], p: Vec2): number {
  let best = Infinity;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!, b = pts[i]!;
    const ab = sub(b, a);
    const L2 = ab.x * ab.x + ab.y * ab.y;
    const t = L2 < 1e-18 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * ab.x + (p.y - a.y) * ab.y) / L2));
    const d = len(sub(p, { x: a.x + ab.x * t, y: a.y + ab.y * t }));
    if (d < best) best = d;
  }
  return best;
}

/** Length a net lays within tol of a non-adjacent part of itself. Adjacent segments are skipped. */
export function selfOverlapLength(traces: Trace2D[], tol: number): number {
  let sum = 0;
  // every net present, so declared nets also pay for overlapping themselves
  for (const net of new Set(traces.map((t) => t.net))) {
    const mine = traces.filter((t) => t.net === net);
    for (let ti = 0; ti < mine.length; ti++) {
      const a = mine[ti]!;
      for (let i = 1; i < a.pts.length; i++) {
        const p = a.pts[i - 1]!, q = a.pts[i]!;
        const L = len(sub(q, p));
        if (L < 1e-12) continue;
        const steps = Math.max(2, Math.ceil(L / tol));
        let hits = 0;
        for (let k = 0; k < steps; k++) {
          const u = (k + 0.5) / steps;
          const m = { x: p.x + (q.x - p.x) * u, y: p.y + (q.y - p.y) * u };
          let near = false;
          for (let tj = 0; tj < mine.length && !near; tj++) {
            const b = mine[tj]!;
            for (let j = 1; j < b.pts.length && !near; j++) {
              if (tj === ti && Math.abs(j - i) <= 1) continue;
              const c = b.pts[j - 1]!, d = b.pts[j]!;
              // bounding-box reject before the distance test
              if (m.x < Math.min(c.x, d.x) - tol || m.x > Math.max(c.x, d.x) + tol) continue;
              if (m.y < Math.min(c.y, d.y) - tol || m.y > Math.max(c.y, d.y) + tol) continue;
              if (sharesEnd(p, q, c, d)) continue;
              if (segPointDist(c, d, m) <= tol) near = true;
            }
          }
          if (near) hits++;
        }
        sum += (L * hits) / steps;
      }
    }
  }
  return sum;
}

function sharesEnd(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const same = (p: Vec2, q: Vec2): boolean => Math.abs(p.x - q.x) < 1e-9 && Math.abs(p.y - q.y) < 1e-9;
  return same(a, c) || same(a, d) || same(b, c) || same(b, d);
}

/** Joins where two runs of one net leave a point at a sharp angle. The wedge tears on weeding. */
export function countAcuteJoins(traces: Trace2D[], minAngle = Math.PI / 6): number {
  let n = 0;
  // every net present, for a bus circuit this is just {pwr, gnd}
  for (const net of new Set(traces.map((t) => t.net))) {
    const mine = traces.filter((t) => t.net === net);
    const at = new Map<string, Vec2[]>();
    for (const t of mine) {
      for (let i = 0; i < t.pts.length; i++) {
        const here = t.pts[i]!;
        const away = t.pts[i === 0 ? 1 : i - 1];
        if (!away) continue;
        const k = ptKey(here);
        at.set(k, [...(at.get(k) ?? []), { x: away.x - here.x, y: away.y - here.y }]);
      }
    }
    for (const dirs of at.values()) {
      for (let i = 0; i < dirs.length; i++) {
        for (let j = i + 1; j < dirs.length; j++) {
          const a = Math.atan2(dirs[i]!.y, dirs[i]!.x);
          const b = Math.atan2(dirs[j]!.y, dirs[j]!.x);
          let d = Math.abs(a - b);
          if (d > Math.PI) d = 2 * Math.PI - d;
          if (d < minAngle) n++;
        }
      }
    }
  }
  return n;
}

/**
 * Where two runs of one net cross, cut the redundant tail at the crossing.
 * Tails carrying a pad or terminal stay. Parallel runs are not trimmed.
 */
export function trimAtOwnJoins(traces: Trace2D[], required: Vec2[]): Trace2D[] {
  const needed = new Set(required.map(ptKey));
  const out = traces.map((t) => ({ ...t, pts: t.pts.slice() }));

  // junctions are required too, cutting one strands the run attached there
  const seen = new Map<string, number>();
  for (const t of out) {
    for (const k of new Set(t.pts.map(ptKey))) seen.set(k, (seen.get(k) ?? 0) + 1);
  }
  for (const [k, n] of seen) if (n > 1) needed.add(k);

  // trim the longest redundant tail first, rechecking each round
  for (;;) {
    let best: { i: number; fromEnd: boolean; cut: { index: number; at: Vec2 }; saved: number } | null = null;
    for (let i = 0; i < out.length; i++) {
      const t = out[i]!;
      const others = out.filter((o, k) => k !== i && o.net === t.net);
      if (!others.length) continue;
      for (const fromEnd of [true, false]) {
        const cut = firstJoin(t.pts, others, fromEnd);
        if (!cut) continue;
        const tail = fromEnd ? t.pts.slice(cut.index + 1) : t.pts.slice(0, cut.index + 1);
        if (!tail.length || tail.some((p) => needed.has(ptKey(p)))) continue;
        const from = fromEnd ? cut.at : cut.at;
        let saved = len(sub(tail[fromEnd ? 0 : tail.length - 1]!, from));
        for (let k = 1; k < tail.length; k++) saved += len(sub(tail[k]!, tail[k - 1]!));
        if (!best || saved > best.saved) best = { i, fromEnd, cut, saved };
      }
    }
    if (!best) break;
    const t = out[best.i]!;
    t.pts = best.fromEnd
      ? [...t.pts.slice(0, best.cut.index + 1), best.cut.at]
      : [best.cut.at, ...t.pts.slice(best.cut.index + 1)];
    // rebuild junctions each round as runs shorten
    const again = new Map<string, number>();
    for (const o of out) for (const k of new Set(o.pts.map(ptKey))) again.set(k, (again.get(k) ?? 0) + 1);
    for (const [k, n] of again) if (n > 1) needed.add(k);
  }

  return out.filter((t) => t.pts.length >= 2);
}

const mid = (a: Vec2, b: Vec2): Vec2 => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

/** Is p on pts within tol */
function onRun(p: Vec2, pts: Vec2[], tol: number): boolean {
  for (let i = 1; i < pts.length; i++) {
    if (segPointDist(pts[i - 1]!, pts[i]!, p) <= tol) return true;
  }
  return false;
}

/** Crossing nearest the chosen end of pts: segment index before it and the point */
function firstJoin(
  pts: Vec2[],
  others: Trace2D[],
  fromEnd: boolean,
): { index: number; at: Vec2 } | null {
  const order = fromEnd
    ? [...Array(pts.length - 1).keys()].reverse()
    : [...Array(pts.length - 1).keys()];
  for (const i of order) {
    const a = pts[i]!, b = pts[i + 1]!;
    for (const o of others) {
      for (let j = 1; j < o.pts.length; j++) {
        const c = o.pts[j - 1]!, d = o.pts[j]!;
        if (!segsCross(a, b, c, d)) continue;
        const at = intersection(a, b, c, d);
        if (at) return { index: i, at };
      }
    }
  }
  return null;
}

/** Intersection point of two crossing segments */
function intersection(a: Vec2, b: Vec2, c: Vec2, d: Vec2): Vec2 | null {
  const r = sub(b, a), sVec = sub(d, c);
  const den = cross(r, sVec);
  if (Math.abs(den) < 1e-12) return null;
  const t = cross(sub(c, a), sVec) / den;
  return { x: a.x + r.x * t, y: a.y + r.y * t };
}

/** Total copper length */
export function totalLength(traces: Trace2D[]): number {
  let s = 0;
  for (const t of traces) {
    for (let i = 1; i < t.pts.length; i++) s += len(sub(t.pts[i]!, t.pts[i - 1]!));
  }
  return s;
}
