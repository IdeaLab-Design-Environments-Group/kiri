/**
 * Netlist resolution: which flat-pattern points each declared net must join, plus every malformed entry.
 * Part x/y are pattern units, footprint pads are mm, converted via TAPE_MM and the tape width.
 */
import type { Circuit, PlacedPart, Terminal, Vec2 } from "./electronics.js";
import { isTerminal, padAt, terminals, type Footprint } from "./footprint.js";
import { componentById } from "./library.js";
import { GND_NET_ID, PWR_NET_ID } from "./net-palette.js";

/** One resolved terminal: part, pad, position and net */
export interface NetPoint {
  /** Index into Circuit.parts */
  part: number;
  /** The pad's own name in its footprint. */
  pad: string;
  /** Pad position in pattern units */
  at: Vec2;
}

/** One resolved net: points that must end up on the same copper */
export interface ResolvedNet {
  id: string;
  name: string;
  points: NetPoint[];
}

/** Why a netlist entry was rejected. Reported so no connection silently disappears. */
export interface NetlistFault {
  kind:
    | "no-such-part"
    | "no-such-pad"
    | "no-such-net"
    | "unknown-component"
    | "duplicate-terminal"
    | "single-terminal-net";
  /** User-facing, specific enough to act on */
  why: string;
  part?: number;
  pad?: string;
  net?: string;
}

export interface Netlist {
  nets: ResolvedNet[];
  faults: NetlistFault[];
}

/** Footprint mm to pattern units, same as the router's private toFlat */
function toFlat(mm: number, tapeW: number, tapeMm: number): number {
  return (mm * tapeW) / tapeMm;
}

/** Pad position on the flat pattern. flip is a half turn about the part origin (no mirroring). */
export function padPosition(
  part: PlacedPart,
  fp: Footprint,
  padName: string,
  tapeW: number,
  tapeMm: number,
): Vec2 | null {
  // only terminals: mounting pads and _1 repeats would give copper routed to a hole
  const pad = fp[padName];
  if (!pad || !isTerminal(padName, pad)) return null;
  const local = padAt(pad);
  const s = part.flip ? -1 : 1;
  return {
    x: part.x + toFlat(local.x * s, tapeW, tapeMm),
    y: part.y + toFlat(local.y * s, tapeW, tapeMm),
  };
}

/**
 * Resolve the netlist into the points each net must join, in declaration order.
 * Nets under two terminals are reported and dropped.
 */
export function resolveNetlist(circuit: Circuit, tapeW: number, tapeMm: number): Netlist {
  const faults: NetlistFault[] = [];
  const parts = circuit.parts ?? [];
  const byId = new Map((circuit.nets ?? []).map((n) => [n.id, n]));
  const points = new Map<string, NetPoint[]>();
  for (const n of circuit.nets ?? []) points.set(n.id, []);

  const seen = new Set<string>();
  for (const t of circuit.terminals ?? []) {
    if (!byId.has(t.net)) {
      faults.push({ kind: "no-such-net", why: `no net "${t.net}"`, net: t.net, part: t.part, pad: t.pad });
      continue;
    }
    const part = parts[t.part];
    if (!part) {
      faults.push({ kind: "no-such-part", why: `no part at index ${t.part}`, part: t.part, pad: t.pad });
      continue;
    }
    const comp = componentById(part.component);
    if (!comp) {
      faults.push({
        kind: "unknown-component",
        why: `part ${t.part} is "${part.component}", which is not in the library`,
        part: t.part,
        pad: t.pad,
      });
      continue;
    }
    // check against terminals, mounting pegs carry no signal
    if (!terminals(comp.footprint).some(([name]) => name === t.pad)) {
      faults.push({
        kind: "no-such-pad",
        why: `${part.component} has no terminal "${t.pad}"`,
        part: t.part,
        pad: t.pad,
      });
      continue;
    }
    const key = `${t.part}:${t.pad}`;
    if (seen.has(key)) {
      faults.push({
        kind: "duplicate-terminal",
        why: `pad "${t.pad}" of part ${t.part} is on more than one net`,
        part: t.part,
        pad: t.pad,
        net: t.net,
      });
      continue;
    }
    seen.add(key);
    const at = padPosition(part, comp.footprint, t.pad, tapeW, tapeMm);
    if (!at) continue; // unreachable: `terminals()` above has already accepted this pad name
    points.get(t.net)!.push({ part: t.part, pad: t.pad, at });
  }

  const nets: ResolvedNet[] = [];
  for (const n of circuit.nets ?? []) {
    const pts = points.get(n.id)!;
    if (pts.length < 2) {
      faults.push({
        kind: "single-terminal-net",
        why:
          pts.length === 0
            ? `net "${n.name}" has no terminals`
            : `net "${n.name}" has only one terminal, so there is nothing to connect it to`,
        net: n.id,
      });
      continue;
    }
    nets.push({ id: n.id, name: n.name, points: pts });
  }
  return { nets, faults };
}

/** Default nets for a new two-terminal part: first pad on PWR, other on GND. Only returned */
export function defaultTerminals(
  partIndex: number,
  fp: Footprint,
  nets: { id: string }[],
): Terminal[] {
  const ts = terminals(fp);
  if (ts.length !== 2) return [];
  // only if both seeded rails still exist by id, else the default would raise no-such-net
  const has = (id: string): boolean => nets.some((n) => n.id === id);
  if (!has(PWR_NET_ID) || !has(GND_NET_ID)) return [];
  return [
    { part: partIndex, pad: ts[0]![0], net: PWR_NET_ID },
    { part: partIndex, pad: ts[1]![0], net: GND_NET_ID },
  ];
}
