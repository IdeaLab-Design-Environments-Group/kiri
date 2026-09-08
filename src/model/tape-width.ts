/** Tape width and minimum weeding gap. Converts between mm and pattern units in one place. */
import type { Circuit, FlatFace } from "./electronics.js";
import { DEFAULT_PRINT_SIZE } from "./stl-export.js";
import {
  DEFAULT_SHEET,
  maxTraceWidthMm,
  minWebMm,
  type SheetSpec,
} from "./fold-strain.js";
import { CALIBRATED_DEMAND, tapeMmForDemand, traceDemand } from "./tape-demand.js";

/**
 * Cost of crossing a mountain, cut or valley past 170 degrees, as a fraction of the bbox diagonal.
 * Half of Nakaya et al.'s full diagonal. At the saturation knee for 1.5mm tape, see crease-price.test.ts.
 */
export const FOLD_PENALTY_FRAC = 0.5;

/** Toll per previous use of a waypoint by the other net, so the nets take different routes */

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


/** Bare gap between the two nets' copper under an LED, as a fraction of tape width */
export const LED_GAP_FRAC = 0.35;


/** MIN_WEED_MM in pattern units, so landings and part refusals use the same gap */
export function weedGapFor(tapeW: number, tapeMm: number, sheet: SheetSpec = DEFAULT_SHEET): number {
  if (!(tapeMm > 0) || !(tapeW > 0)) return tapeW * LED_GAP_FRAC;
  return (minWebMm(sheet) * tapeW) / tapeMm;
}

/** Widest opening in mm that tape may bridge unsupported. An allowance, and zero-width seams don't count. */
export const BRIDGE_MM = 5;

/** BRIDGE_MM in pattern units, converted like weedGapFor */
export function bridgeSpanFor(tapeW: number, tapeMm: number = TAPE_MM): number {
  if (!(tapeMm > 0) || !(tapeW > 0)) return 0;
  return (BRIDGE_MM * tapeW) / tapeMm;
}

/** Narrowest copper worth cutting, as a fraction of tape width. Equal to LED_GAP_FRAC by coincidence. */
export const MIN_LAND_FRAC = 0.35;


/** Narrowest bare substrate strip the process can produce, in mm. From the sheet via minWebMm. */
export const MIN_WEED_MM = minWebMm();

/** The part an LED is when its circuit does not say — every LED saved before they had a choice. */
