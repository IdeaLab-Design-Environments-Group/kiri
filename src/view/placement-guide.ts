/** First-step hint on an empty electronics sheet, naming the Parts go control (#57) */
import { type Circuit, type GapEdge, type Vec2, nearestGap } from "../model/electronics.js";

/** Where a tap seats an LED or a part: across the nearest fold, or on the tile under it. */
export type PlaceMode = "gap" | "free";

/** The first step, for the Parts go setting in force. */
export function firstStep(mode: PlaceMode): string {
  return mode === "free"
    ? "Tap a tile to place an LED, then pick battery and tap a tile. " +
      "Parts go › across a fold puts an LED across a hinge instead."
    : "Tap near a fold to place an LED, then pick battery and tap a tile. " +
      "Parts go › on a tile puts an LED anywhere on a tile instead.";
}

/** Whether the sheet is still empty: no LED, battery, part or hand-drawn wire of any kind. */
export function nothingPlaced(circuit: Circuit): boolean {
  return !circuit.leds.length && !circuit.battery && !(circuit.parts ?? []).length &&
    !(circuit.resistors ?? []).length && !(circuit.switches ?? []).length && !(circuit.wires ?? []).length;
}

/** Show the first step on an empty sheet for the current Parts go setting, hide it otherwise */
export function syncFirstStep(
  el: { hidden: boolean; textContent: string | null } | null | undefined,
  circuit: Circuit,
  mode: PlaceMode,
): void {
  if (!el) return;
  el.hidden = !nothingPlaced(circuit);
  if (!el.hidden) el.textContent = firstStep(mode);
}

/** Nearest hinge within reach of a tap. Shared by tap and hover so they agree (#58) */
export function foldInReach(gaps: GapEdge[], at: Vec2, reach: number): GapEdge | null {
  const hit = nearestGap(gaps, at);
  return hit && hit.dist <= reach ? hit.gap : null;
}

/** Lit hinge under the pointer with a ghost LED's pads, or empty when no fold is in reach */
export function foldHover(gaps: GapEdge[], at: Vec2, reach: number, tp: (p: Vec2) => Vec2): string {
  const gap = foldInReach(gaps, at, reach);
  if (!gap) return "";
  const [p, q] = gap.ends.map(tp) as [Vec2, Vec2];
  const m = tp(gap.point);
  // one pad each side of the hinge, offset by 1/20 of its length
  // zero-length round-cap lines so the dot is sized in screen px
  const pad = (s: number) => {
    const x = m.x - (q.y - p.y) * 0.05 * s, y = m.y + (q.x - p.x) * 0.05 * s;
    return `<line class="el-fold-hover-pad" x1="${x}" y1="${y}" x2="${x}" y2="${y}" vector-effect="non-scaling-stroke" />`;
  };
  return `<g class="el-fold-hover">` +
    `<line class="el-fold-hover-hinge" x1="${p.x}" y1="${p.y}" x2="${q.x}" y2="${q.y}" ` +
    `vector-effect="non-scaling-stroke" />${pad(1)}${pad(-1)}</g>`;
}

/** Message for a tap that missed every fold (#58) */
export function missedFold(what: string): string {
  return `Tap closer to a fold to place ${what}, or set Parts go to 'on a tile'.`;
}
