/**
 * Net colours and the two default nets. Ids pwr and gnd match the bus rail tags and the PWR/GND layers.
 * A declared net with a rail's id taps that rail (tapCandidates). Renaming PWR_NET_ID breaks it silently.
 */
import type { Circuit, Net } from "./electronics.js";

/** Bus router's tag for the positive rail, shared by the declared net */
export const PWR_NET_ID = "pwr";
/** Bus router's tag for the return rail */
export const GND_NET_ID = "gnd";

/** Rail colours, pinned to match .el-tape-pwr and .el-tape-gnd in the stylesheet */
export const PWR_COLOUR = "#ff0000";
export const GND_COLOUR = "#222222";

/** Colours for added nets, in order. Picked to stand apart from pads, designators and the rails. */
export const NET_PALETTE: readonly string[] = [
  "#1f6feb", // blue
  "#16a34a", // green
  "#9333ea", // purple
  "#0891b2", // teal
  "#db2777", // magenta
  "#65a30d", // olive
  "#7c3aed", // violet
  "#0369a1", // deep blue
  "#15803d", // deep green
  "#a21caf", // plum
];

/** Default PWR and GND nets, fresh per call */
export function defaultNets(): Net[] {
  return [
    { id: PWR_NET_ID, name: "PWR", color: PWR_COLOUR },
    { id: GND_NET_ID, name: "GND", color: GND_COLOUR },
  ];
}

/** First unused palette colour. Wraps by count once all are taken. */
export function nextNetColour(taken: Iterable<string>): string {
  const used = new Set<string>();
  for (const c of taken) used.add(c.toLowerCase());
  for (const c of NET_PALETTE) {
    if (!used.has(c.toLowerCase())) return c;
  }
  return NET_PALETTE[used.size % NET_PALETTE.length]!;
}

/** Net's own colour, or an index-based fallback so uncoloured nets stay distinct */
export function netColour(net: Net, index = 0): string {
  const own = (net.color ?? "").trim();
  if (own) return own;
  if (net.id === PWR_NET_ID) return PWR_COLOUR;
  if (net.id === GND_NET_ID) return GND_COLOUR;
  return NET_PALETTE[index % NET_PALETTE.length]!;
}

/** Seed the rails if the circuit has no nets, otherwise just fill missing colours. Does not mutate. */
export function withDefaultNets(circuit: Circuit): Circuit {
  const nets = circuit.nets;
  if (!nets || nets.length === 0) {
    return { ...circuit, nets: defaultNets(), terminals: circuit.terminals ?? [] };
  }
  if (nets.every((n) => (n.color ?? "").trim())) return circuit;
  const taken = nets.map((n) => n.color ?? "").filter(Boolean);
  return {
    ...circuit,
    nets: nets.map((n, i) => {
      if ((n.color ?? "").trim()) return n;
      const colour = netColour(n, i) || nextNetColour(taken);
      taken.push(colour);
      return { ...n, color: colour };
    }),
  };
}
