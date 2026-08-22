/**
 * Maps footprint pad numbers to roles for the router.
 * The SPDT's common is reflected to the opposite edge so the rail runs straight through.
 */
import { LED_1206, R_1206, SW_SPDT } from "./footprints.generated.js";
import { padAt, padNamed, padSize, type Footprint, type Vec2 } from "./footprint.js";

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
