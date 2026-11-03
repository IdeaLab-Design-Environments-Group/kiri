/** Resolve wire vertices to flat pattern points (pattern units), dropping dangling ones */
import {
  gapForLed,
  type Circuit,
  type FlatFace,
  type GapEdge,
  type Vec2,
} from "./electronics.js";
// import from defining modules: the router resolves these wires, so importing it would be a cycle
import { TAPE_MM } from "./tape-width.js";
import type { SheetSpec } from "./fold-strain.js";
import { batteryTerminals, ledSeat, seatLed } from "./pad-landing.js";
import { patternDiag, segNearSeg } from "./trace-geometry.js";
import type { Trace2D } from "./trace-types.js";
import { padPosition, type NetlistFault } from "./netlist.js";
import { footprintById } from "./library.js";

/**
 * One end of a hand-drawn wire. LED legs are 0 (pad on face a) and 1 (face b),
 * since the router decides which leg is pwr or gnd.
 */
export type WireVertex =
  /** Free point, flat pattern units */
  | { kind: "free"; x: number; y: number }
  /** Pad of a placed part: index into Circuit.parts and pad name */
  | { kind: "pad"; part: number; pad: string }
  /** LED leg: index into Circuit.leds and which leg */
  | { kind: "led"; led: number; leg: 0 | 1 }
  /** Battery terminal */
  | { kind: "battery"; side: "pwr" | "gnd" };

/** A wire the author drew: ordered vertices plus net and width */
export interface ManualWire {
  /** Stable id. Canvas selects by it, and it is the net when none is set. */
  id: string;
  pts: WireVertex[];
  /**
   * Net this wire carries. Falls back to the wire id so unnamed wires stay separate nets.
   * That fallback differs from every net, so each crossing counts as an error. The wire tool should set it.
   */
  net?: string;
  /** Width in pattern units when not plain tape. See Trace2D.width. */
  width?: number;
}

/** Pattern, circuit and tape width needed to resolve a vertex */
export interface WireContext {
  faces: FlatFace[];
  gaps: GapEdge[];
  circuit: Circuit;
  /** Tape width in pattern units, tapeWidthFor(...). Must come from the same circuit as ctx.circuit. */
  tapeW: number;
  /** Tape width in mm, tapeMmFor(faces, sheetMm). Defaults to TAPE_MM. Pass with tapeW or scale is wrong. */
  tapeMm?: number;
  /** Sheet the router planned for, so crease strain matches. Defaults to DEFAULT_SHEET. */
  sheet?: SheetSpec;
}

/** Footprint mm to pattern units, same conversion as the router and netlist */
export function toFlat(mm: number, tapeW: number, tapeMm: number = TAPE_MM): number {
  return (mm * tapeW) / tapeMm;
}

/** Flat position of a wire vertex, or null if it no longer attaches */
export function resolveVertex(v: WireVertex, ctx: WireContext): Vec2 | null {
  switch (v.kind) {
    case "free":
      // copy so callers can't mutate the stored vertex
      return { x: v.x, y: v.y };
    case "pad":
      return padVertex(v.part, v.pad, ctx);
    case "led":
      return ledVertex(v.led, v.leg, ctx);
    case "battery":
      return batteryVertex(v.side, ctx);
  }
}

function padVertex(index: number, pad: string, ctx: WireContext): Vec2 | null {
  const part = (ctx.circuit.parts ?? [])[index];
  if (!part) return null;
  const fp = footprintById(part.component);
  if (!fp) return null;
  // padPosition rejects non-terminal pads and handles mm to flat and the flip
  return padPosition(part, fp, pad, ctx.tapeW, ctx.tapeMm ?? TAPE_MM);
}

/**
 * Flat position of an LED leg from its footprint and hinge, independent of routing.
 * Leg 0 is the pad on face a, so check the gap's own A/B order.
 */
function ledVertex(index: number, leg: 0 | 1, ctx: WireContext): Vec2 | null {
  const led = ctx.circuit.leds[index];
  if (!led) return null;
  const gap = gapForLed(ctx.gaps, led);
  if (!gap) return null; // the pattern changed and this hinge is gone
  const seat = ledSeat(led.component);
  if (!seat) return null;
  const pads = seatLed(gap, ctx.faces, seat, ctx.tapeW);
  if (!pads) return null; // part can't be seated on this hinge, see seatLed
  const [onFaceA, onFaceB] = pads;
  const wantFaceA = gap.faceA === led.a;
  const onLedA = wantFaceA ? onFaceA : onFaceB;
  const onLedB = wantFaceA ? onFaceB : onFaceA;
  return leg === 0 ? onLedA : onLedB;
}

function batteryVertex(side: "pwr" | "gnd", ctx: WireContext): Vec2 | null {
  const battery = ctx.circuit.battery;
  if (!battery) return null;
  const face = ctx.faces[battery.face];
  if (!face || face.poly.length < 3) return null;
  // same call as the router so pads match exactly
  const term = batteryTerminals(face.centroid, patternDiag(ctx.faces), face.poly, ctx.tapeW);
  return side === "pwr" ? term.pwr : term.gnd;
}

/** Wire as copper with dangling vertices dropped, or null below two vertices */
export function resolveWire(w: ManualWire, ctx: WireContext): Trace2D | null {
  const pts: Vec2[] = [];
  for (const v of w.pts) {
    const at = resolveVertex(v, ctx);
    // A non-finite point dangles as surely as a deleted part does.
    if (at && Number.isFinite(at.x) && Number.isFinite(at.y)) pts.push(at);
  }
  if (pts.length < 2) return null;
  const trace: Trace2D = { pts, net: w.net ?? w.id };
  // invalid width falls back to tape width
  if (w.width !== undefined && Number.isFinite(w.width) && w.width > 0) trace.width = w.width;
  return trace;
}

/** All hand-drawn wires as copper. Deterministic, the canvas and export must agree. */
export function manualTraces(ctx: WireContext): Trace2D[] {
  // unnamed wire's id must not collide with a declared net or the pwr/gnd rails
  const taken = new Set(["pwr", "gnd", ...(ctx.circuit.nets ?? []).map((n) => n.id)]);
  const out: Trace2D[] = [];
  for (const w of ctx.circuit.wires ?? []) {
    const t = resolveWire(w, ctx);
    if (t && w.net === undefined && taken.has(t.net)) t.net = `wire ${w.id}`;
    if (t) out.push(t);
  }
  return out;
}

/**
 * Routed copper touching another net's hand-drawn wire, one fault per wire.
 * The bus is laid before and ignores wires. Touching means centrelines closer than half the summed widths.
 */
export function wireShorts(wires: Trace2D[], routed: Trace2D[], tapeW: number): NetlistFault[] {
  const faults: NetlistFault[] = [];
  const touches = (a: Trace2D, b: Trace2D): boolean => {
    const gap = ((a.width ?? tapeW) + (b.width ?? tapeW)) / 2;
    for (let i = 1; i < a.pts.length; i++) {
      for (let j = 1; j < b.pts.length; j++) {
        if (segNearSeg(a.pts[i - 1]!, a.pts[i]!, b.pts[j - 1]!, b.pts[j]!) < gap) return true;
      }
    }
    return false;
  };
  for (const w of wires) {
    const hit = routed.find((o) => o.net !== w.net && touches(w, o));
    if (!hit) continue;
    faults.push({
      kind: "wire-short",
      why: `routed ${hit.net} copper runs into the hand-drawn wire on ${w.net}: move the wire or re-route`,
      net: w.net,
    });
  }
  return faults;
}
