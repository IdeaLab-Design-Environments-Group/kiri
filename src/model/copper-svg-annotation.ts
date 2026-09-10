/**
 * Carrier SVG annotation layer: part markings and jumps the copper outline can't show.
 * Kept out of the carrier group so it can be switched off before cutting. Sheet mm.
 */
import type { Vec2 } from "./electronics.js";
import type { Trace2D } from "./electronics-routing.js";
import type { Jump } from "./trace-types.js";
import { jumpLabels } from "./manual-jump.js";
import { PCB_COLOURS } from "./part-render.js";
import { type LedPads, type PlacedPartMark, drawnParts, partsLayer } from "./part-shapes.js";

/** 3 decimals, the cut file precision. */
const fmt = (n: number): string => (Number.isFinite(n) ? String(Math.round(n * 1000) / 1000) : "0");

/** Jump marking sizes in sheet mm. Label matches part designators, ring scales with tape width. */
const JUMP_LABEL_MM = 1.5;
const JUMP_LABEL_OFF_MM = 1.2;
const JUMP_RING_TAPES = 0.75;
const JUMP_RING_MIN_MM = 0.6;
/** Dash length in mm, reads as a link and not as a cut line. */
const JUMP_DASH_MM = 1.2;

/**
 * Jump marks: a dashed link between the two lands, a ring on each, and J<n> at both ends.
 * The wire only exists after folding, so the file must pair the lands. Labels come from jumpLabels.
 */
export function jumpMarks(jumps: Jump[], tapeW: number, scale: number, T: (p: Vec2) => Vec2): string[] {
  const labels = jumpLabels(jumps);
  const ring = Math.max(tapeW * scale * JUMP_RING_TAPES, JUMP_RING_MIN_MM);
  const colour = PCB_COLOURS.componentLabel;
  const out: string[] = [];
  for (const [i, j] of jumps.entries()) {
    const a = T(j.a), b = T(j.b);
    out.push(
      `<path d="M ${fmt(a.x)} ${fmt(a.y)} L ${fmt(b.x)} ${fmt(b.y)}" fill="none" stroke="${colour}" ` +
        `stroke-width="${fmt(JUMP_DASH_MM / 4)}" stroke-dasharray="${fmt(JUMP_DASH_MM)} ${fmt(JUMP_DASH_MM)}" />`,
    );
    for (const c of [a, b]) {
      out.push(
        `<circle cx="${fmt(c.x)}" cy="${fmt(c.y)}" r="${fmt(ring)}" fill="none" stroke="${colour}" ` +
          `stroke-width="${fmt(JUMP_DASH_MM / 4)}" />`,
      );
      out.push(
        `<text x="${fmt(c.x + JUMP_LABEL_OFF_MM)}" y="${fmt(c.y - JUMP_LABEL_OFF_MM)}" fill="${colour}" ` +
          `font-family="sans-serif" font-size="${fmt(JUMP_LABEL_MM)}" text-anchor="middle" ` +
          `dominant-baseline="central">${labels[i] ?? ""}</text>`,
      );
    }
  }
  return out;
}

/** Carrier annotation over the solid carrier: runs filled per net at cut width only. Not cut. */
export function annotationLayer(
  traces: Trace2D[],
  pads: LedPads[],
  resistors: { a: Vec2; b: Vec2 }[],
  switches: { a: Vec2; b: Vec2; flip?: boolean }[],
  tapeW: number,
  scale: number,
  T: (p: Vec2) => Vec2,
  parts: PlacedPartMark[] = [],
  /** Jumps to solder after folding (see jumpMarks). Lands come in `traces`, this only pairs them. */
  jumps: Jump[] = [],
): string {
  const marks: string[] = [];

  // only parts here, the carrier shape is already the copper
  marks.push(...partsLayer(drawnParts(resistors, switches, parts, pads), T));
  // after the parts so a jump link isn't drawn under a footprint
  marks.push(...jumpMarks(jumps, tapeW, scale, T));

  if (!marks.length) return "";
  return `  <g id="annotation" stroke-linejoin="round">\n    ${marks.join("\n    ")}\n  </g>\n`;
}
