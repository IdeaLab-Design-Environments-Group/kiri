/**
 * Copper width from how many runs share a tile. Demand is counted from the circuit before planning,
 * since the width shapes the plan.
 */
import { GND_NET_ID, PWR_NET_ID } from "./net-palette.js";
import { STOCK_TAPE_MM, TAPE_TILE_SHARE, minWebMm, type SheetSpec, DEFAULT_SHEET } from "./fold-strain.js";
import type { Circuit } from "./electronics.js";

/** Demand TAPE_TILE_SHARE was calibrated at: the bundled patterns all carry PWR and GND */
export const CALIBRATED_DEMAND = 2;

/**
 * Runs a circuit will need, counted before planning. Over-estimates on purpose, too wide won't fit.
 * Bus counts two with a battery, plus each net with 2+ terminals and each drawn wire. Never below 1.
 */
export function traceDemand(circuit: Circuit): number {
  const bus = circuit.battery ? 2 : 0;
  const terminals = circuit.terminals ?? [];
  let declared = 0;
  for (const net of circuit.nets ?? []) {
    // same 2-terminal bar resolveNetlist uses
    if (terminals.filter((t) => t.net === net.id).length < 2) continue;
    // the bus already counted PWR and GND
    if (bus > 0 && (net.id === PWR_NET_ID || net.id === GND_NET_ID)) continue;
    declared++;
  }
  return Math.max(1, bus + declared + (circuit.wires ?? []).length);
}

/**
 * Widest run in mm when demand runs share a tile tileMm across. Holds the corridor budget at
 * CALIBRATED_DEMAND fixed: w = (k₀·share·tile − (k−k₀)·web) / k. Continuous, clamped to
 * [TAPE_FLOOR_MM, widest stocked roll].
 */
export function tapeMmForDemand(
  tileMm: number,
  demand: number,
  spec: SheetSpec = DEFAULT_SHEET,
): number {
  const want = continuousMmForDemand(tileMm, demand, spec);
  const widest = STOCK_TAPE_MM[STOCK_TAPE_MM.length - 1]!;
  return Math.min(widest, Math.max(TAPE_FLOOR_MM, want));
}

/** False when even the narrowest width leaves strips closer than a weedable web */
export function tapeFitsDemand(
  tileMm: number,
  demand: number,
  spec: SheetSpec = DEFAULT_SHEET,
): boolean {
  return continuousMmForDemand(tileMm, demand, spec) >= TAPE_FLOOR_MM;
}

/** Narrowest planned strip in mm. A process margin above MIN_CUTTABLE_MM (3mm), tested to stay above it. */
export const TAPE_FLOOR_MM = 3.25;

/** The raw rule, unclamped, shared so both exports agree */
function continuousMmForDemand(tileMm: number, demand: number, spec: SheetSpec): number {
  const k = Math.max(1, Math.floor(demand));
  const web = minWebMm(spec);
  const budget = CALIBRATED_DEMAND * TAPE_TILE_SHARE * Math.max(tileMm, 0);
  return (budget - (k - CALIBRATED_DEMAND) * web) / k;
}
