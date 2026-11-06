/** Stale plan with a deleted part removed and later indices shifted (#64). Pure, no re-plan */
import type { PartSpan, RoutedCircuit, Trace2D } from "../model/electronics-routing.js";
import type { Vec2 } from "../model/electronics.js";

/** Indices into a list one entry shorter, once entry `gone` has been taken out of it. */
function closeUp(indices: readonly number[], gone: number): number[] {
  return indices.filter((i) => i !== gone).map((i) => (i > gone ? i - 1 : i));
}

/** Plan without LED index: its pads, reachability and copper within reach of its pads */
export function withoutLed(routed: RoutedCircuit, index: number, reach: number): RoutedCircuit {
  const gone = routed.pads[index];
  const ends: Vec2[] = gone ? [gone.pwr, gone.gnd].filter((p) => p.x !== 0 || p.y !== 0) : [];
  const leadsThere = (t: Trace2D): boolean =>
    t.pts.some((p) => ends.some((e) => Math.hypot(p.x - e.x, p.y - e.y) <= reach));
  return {
    ...routed,
    traces: routed.traces.filter((t) => !leadsThere(t)),
    pads: routed.pads.filter((_, i) => i !== index),
    unreachable: closeUp(routed.unreachable, index),
    ...(routed.unseated ? { unseated: closeUp(routed.unseated, index) } : {}),
  };
}

/** Where the plan keeps each kind of part. */
const FIELD = { part: "parts", resistor: "resistors", switch: "switches" } as const;

/** The plan without placed part `index` of this kind, and the parts after it renumbered to match. */
export function withoutPart(routed: RoutedCircuit, kind: keyof typeof FIELD, index: number): RoutedCircuit {
  const field = FIELD[kind];
  const spans = (routed[field] ?? []) as (PartSpan & { source?: number })[];
  const kept = spans
    .filter((s) => s.source !== index)
    .map((s) => (s.source !== undefined && s.source > index ? { ...s, source: s.source - 1 } : s));
  return { ...routed, [field]: kept };
}
