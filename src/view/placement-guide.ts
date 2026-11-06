/** First-step hint on an empty electronics sheet, naming the Seat control (#57) */
import type { Circuit } from "../model/electronics.js";

/** Where a tap seats an LED or a part: across the nearest fold, or on the tile under it. */
export type PlaceMode = "gap" | "free";

/** The first step, for the Seat setting in force. */
export function firstStep(mode: PlaceMode): string {
  return mode === "free"
    ? "Tap a tile to place an LED, then pick battery and tap a tile. " +
      "Seat › across a fold puts an LED across a hinge instead."
    : "Tap near a fold to place an LED, then pick battery and tap a tile. " +
      "Seat › on a tile puts an LED anywhere on a tile instead.";
}

/** Whether the sheet is still empty: no LED, battery, part or hand-drawn wire of any kind. */
export function nothingPlaced(circuit: Circuit): boolean {
  return !circuit.leds.length && !circuit.battery && !(circuit.parts ?? []).length &&
    !(circuit.resistors ?? []).length && !(circuit.switches ?? []).length && !(circuit.wires ?? []).length;
}

/** Show the first step on an empty sheet for the current Seat, hide it otherwise */
export function syncFirstStep(
  el: { hidden: boolean; textContent: string | null } | null | undefined,
  circuit: Circuit,
  mode: PlaceMode,
): void {
  if (!el) return;
  el.hidden = !nothingPlaced(circuit);
  if (!el.hidden) el.textContent = firstStep(mode);
}
