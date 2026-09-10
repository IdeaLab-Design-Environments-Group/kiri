/** A routing run's result as a plain record, so consumers can name a plan without importing the router. */
import type { Jump, PadPair, PartPlacement, PartSpan, Trace2D } from "./trace-types.js";
import type { RoutedNet } from "./net-routing.js";
import type { NetlistFault } from "./netlist.js";

/** One strip of copper tape: centreline and net */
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
  /**
   * Whether the plan's circuit had a battery. Recorded since the live circuit may be newer than the plan.
   * Missing reads as no battery.
   */
  battery?: boolean;
  /** LEDs whose package does not fit their hinge. Subset of unreachable, since the fix differs. */
  unseated: number[];
  /** Router-made seam rejoins to solder once folded. Author-drawn ones come through the service. */
  jumps?: Jump[];
}

/** A plan for a circuit with nothing on it: every list empty, no battery. Shared, so never mutated. */
export const EMPTY_ROUTE: RoutedCircuit = {
  traces: [], pads: [], unreachable: [], unseated: [], resistors: [], switches: [], parts: [], nets: [], netFaults: [],
};
