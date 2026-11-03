/**
 * Netlist resolution: which flat-pattern points each declared net must join, plus every malformed entry.
 * Part x/y are pattern units, footprint pads are mm, converted via TAPE_MM and the tape width.
 */
import {
  BATTERY_GND_PAD,
  BATTERY_PART,
  BATTERY_PWR_PAD,
  type Circuit,
  type GapEdge,
  type PlacedPart,
  type Terminal,
  type Vec2,
} from "./electronics.js";
import {
  isTerminal, nearestTerminalMm, padAt, terminals, type Footprint,
} from "./footprint.js";
import { componentById } from "./library.js";
import {
  applyPlacement, padOf, placeComponent, placementOf, type PlacedComponent,
} from "./electronics-parts.js";
// import from the leaf modules to avoid a cycle with electronics-routing.js, which imports resolveNetlist
import { MIN_LAND_FRAC, weedGapFor } from "./tape-width.js";
import { landingWidthFor, padRoomFor } from "./pad-landing.js";
import type { PadField } from "./trace-types.js";
import { polyCrosses } from "./trace-geometry.js";

/** One resolved terminal: part, pad, position and net */
export interface NetPoint {
  /** Index into Circuit.parts */
  part: number;
  /** The pad's own name in its footprint. */
  pad: string;
  /** Pad position in pattern units */
  at: Vec2;
  /** Pad's smaller dimension in pattern units, for narrowing a leg onto it. Absent lays full tape width. */
  padWidth?: number;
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
    | "bad-placement"
    | "duplicate-terminal"
    | "duplicate-net"
    | "single-terminal-net"
    | "pads-too-close"
    | "pad-on-fold"
    | "wire-short";
  /** User-facing, specific enough to act on */
  why: string;
  part?: number;
  pad?: string;
  net?: string;
}

export interface Netlist {
  nets: ResolvedNet[];
  faults: NetlistFault[];
  /** Every terminal of every wired part, unwired pins included, as metal runs must clear. Derived per call. */
  fields: PadField[];
  /**
   * Every placed part's pads as polygons copper must avoid, with net or null if unwired.
   * Fields limit width near pads, this blocks crossing them. A net only passes its own pads.
   */
  pads: PadObstacle[];
}

/** Pin name with the parser's _N repeat suffix removed. Repeats are one pin and one net. */
export function padPin(name: string): string {
  return name.replace(/_\d+$/, "");
}

/** Pad as an obstacle, pattern units */
export interface PadObstacle {
  at: Vec2;
  /** Placed pad outline polygon */
  outline: Vec2[];
  /** Net wired to it, or null */
  net: string | null;
  /** Part index and pad name, for reporting only */
  part: number;
  pad: string;
}

/** Footprint mm to pattern units, same as the router's private toFlat */
function toFlat(mm: number, tapeW: number, tapeMm: number): number {
  return (mm * tapeW) / tapeMm;
}

/**
 * Pad position on the flat pattern. flip is a half turn about the origin. Free parts also turn by rot,
 * and two-row footprints anchor on the common pad as rowShape/freeParts draw them. Seated parts ignore rot.
 */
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
  // placementOf in electronics-parts.ts does the placement, tested against all library parts
  return applyPlacement(placementOf(part, fp, tapeW, tapeMm), padAt(pad));
}

/**
 * Resolve the netlist into the points each net must join, in declaration order.
 * Nets under two terminals are dropped, except a single pad on a net in railNets, which gets tapped.
 */
export function resolveNetlist(
  circuit: Circuit,
  tapeW: number,
  tapeMm: number,
  /** Nets the bus already laid rails for, by Trace2D.net */
  railNets: ReadonlySet<string> = new Set(),
  /** Battery terminals from batteryTerminals. Absent means no battery, and a terminal naming one is a fault. */
  batteryPads?: { pwr: Vec2; gnd: Vec2 },
): Netlist {
  const faults: NetlistFault[] = [];
  const parts = circuit.parts ?? [];
  const byId = new Map((circuit.nets ?? []).map((n) => [n.id, n]));
  const points = new Map<string, NetPoint[]>();
  /** Parts with a terminal on some net */
  const wiredParts = new Set<number>();
  /** Placement per part, cached so many-pad parts are transformed once */
  const placed = new Map<number, PlacedComponent>();
  // non-finite position or turn: report once and skip
  const unplaceable = new Set<number>();
  parts.forEach((p, i) => {
    const rotOk = p.rot === undefined || (typeof p.rot === "number" && Number.isFinite(p.rot));
    if (Number.isFinite(p.x) && Number.isFinite(p.y) && rotOk) return;
    unplaceable.add(i);
    faults.push({ kind: "bad-placement", why: `part ${i} (${p.component}) has no usable position or turn`, part: i });
  });
  const placeOnce = (i: number): PlacedComponent | undefined => {
    const got = placed.get(i);
    if (got) return got;
    const part = parts[i];
    const comp = part ? componentById(part.component) : undefined;
    if (!part || !comp || unplaceable.has(i)) return undefined;
    const made = placeComponent(part, comp.footprint, tapeW, tapeMm, i);
    placed.set(i, made);
    return made;
  };
  for (const n of circuit.nets ?? []) points.set(n.id, []);

  const seen = new Set<string>();
  /** Nets the battery is on. The bus reaches these at the battery. */
  const batteryNets = new Set<string>();
  /** Net per accepted terminal's pin, see padPin. A pad wired twice keeps the net that was accepted. */
  const wiredTo = new Map<string, string>();
  for (const t of circuit.terminals ?? []) {
    if (!byId.has(t.net)) {
      faults.push({ kind: "no-such-net", why: `no net "${t.net}"`, net: t.net, part: t.part, pad: t.pad });
      continue;
    }
    // battery has no footprint, its terminals are the drawn squares in batteryPads.
    // skip only if the bus already lays a rail for that net, else route to it like any terminal
    if (t.part === BATTERY_PART) {
      // check before the rail check, which would skip an unknown battery pad
      if (t.pad !== BATTERY_PWR_PAD && t.pad !== BATTERY_GND_PAD) {
        faults.push({
          kind: "no-such-part", why: `the battery has no terminal "${t.pad}"`, part: t.part, pad: t.pad, net: t.net,
        });
        continue;
      }
      if (railNets.has(t.net)) {
        batteryNets.add(t.net);
        continue;
      }
      const at = batteryPads && (t.pad === BATTERY_PWR_PAD ? batteryPads.pwr : batteryPads.gnd);
      if (!at) {
        faults.push({
          kind: "no-such-part",
          why: `a terminal is on the battery, and there is no battery on this side`,
          part: t.part,
          pad: t.pad,
          net: t.net,
        });
        continue;
      }
      const batKey = `${t.part}:${t.pad}`;
      if (seen.has(batKey)) {
        faults.push({
          kind: "duplicate-terminal",
          why: `the battery's "${t.pad}" is on more than one net`,
          part: t.part,
          pad: t.pad,
          net: t.net,
        });
        continue;
      }
      seen.add(batKey);
      // full tape width, the terminal square is wider than a tape
      points.get(t.net)!.push({ part: t.part, pad: t.pad, at, padWidth: tapeW });
      continue;
    }
    const part = parts[t.part];
    if (!part) {
      faults.push({ kind: "no-such-part", why: `no part at index ${t.part}`, part: t.part, pad: t.pad });
      continue;
    }
    if (unplaceable.has(t.part)) continue;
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
    // same check per pin: two nets on 1 and 1_1 short
    const pin = `${t.part}\u0000${padPin(t.pad)}`;
    if ((wiredTo.get(pin) ?? t.net) !== t.net) {
      faults.push({
        kind: "duplicate-terminal",
        why: `pad "${t.pad}" of part ${t.part} is the same pin as a pad already on another net`,
        part: t.part,
        pad: t.pad,
        net: t.net,
      });
      continue;
    }
    seen.add(key);
    wiredTo.set(pin, t.net);
    wiredParts.add(t.part);
    const here = placeOnce(t.part);
    const placedPad = here ? padOf(here, t.pad) : undefined;
    if (!placedPad) continue; // unreachable: `terminals()` above has already accepted this pad name
    const at = placedPad.at;
    // skip a same-pin twin at the same point, the net already reaches it
    const twin = (q: NetPoint): boolean => q.part === t.part && padPin(q.pad) === padPin(t.pad);
    if (points.get(t.net)!.some((q) => twin(q) && Math.hypot(q.at.x - at.x, q.at.y - at.y) < 1e-9)) continue;
    // min of pad size and room to the neighbour pad, binds on 2.54mm headers. See nearestTerminalMm.
    const sepMm = nearestTerminalMm(comp.footprint, t.pad);
    // PlacedPad.size is already flat and run-normalised, min of extents needs no transpose
    const padWidth = Math.min(
      Math.min(placedPad.size.w, placedPad.size.h),
      landingWidthFor(toFlat(sepMm, tapeW, tapeMm), tapeW, weedGapFor(tapeW, tapeMm)),
    );
    // report when even the floor can't be weeded, but still route at floor width
    if (padRoomFor(toFlat(sepMm, tapeW, tapeMm), tapeW, weedGapFor(tapeW, tapeMm)) < tapeW * MIN_LAND_FRAC) {
      const needMm = ((tapeW * MIN_LAND_FRAC * 2) * tapeMm) / tapeW;
      faults.push({
        kind: "pads-too-close",
        why:
          `${part.component} pad "${t.pad}" is ${sepMm.toFixed(2)}mm from its nearest neighbour. ` +
          `${tapeMm.toFixed(2)}mm tape needs about ${needMm.toFixed(2)}mm between pad centres to land on ` +
          `one and still leave a strip that can be weeded, and cannot be cut narrower than ` +
          `${(tapeMm * MIN_LAND_FRAC).toFixed(2)}mm. This part cannot be broken out pad by pad on this ` +
          `tape: use a larger pattern, a narrower tape, or bridge these pads by hand.`,
        part: t.part,
        pad: t.pad,
        net: t.net,
      });
    }
    points.get(t.net)!.push({ part: t.part, pad: t.pad, at, padWidth });
  }

  const nets: ResolvedNet[] = [];
  const emitted = new Set<string>();
  for (const n of circuit.nets ?? []) {
    // first declaration keeps the id
    if (emitted.has(n.id)) {
      faults.push({ kind: "duplicate-net", why: `net id "${n.id}" is declared more than once`, net: n.id });
      continue;
    }
    emitted.add(n.id);
    const pts = points.get(n.id)!;
    // a battery net is never short of terminals, the bus rail connects it
    if (pts.length < 2 && !(pts.length === 1 && railNets.has(n.id)) && !batteryNets.has(n.id)) {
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

  // fields from every wired part, so unwired pins count too
  const fields: PadField[] = [];
  for (const idx of wiredParts) {
    const here = placeOnce(idx);
    if (!here) continue;
    for (const pad of here.pads) {
      const sep = toFlat(nearestTerminalMm(here.footprint, pad.name), tapeW, tapeMm);
      // reach is the part's pitch: past it copper can widen to the tape
      fields.push({
        at: pad.at,
        safe: landingWidthFor(sep, tapeW, weedGapFor(tapeW, tapeMm)),
        reach: Number.isFinite(sep) ? sep : 0,
      });
    }
  }
  // pads as obstacles from every part, wired or not
  const padObstacles: PadObstacle[] = [];
  parts.forEach((_, idx) => {
    const here = placeOnce(idx);
    if (!here) return;
    for (const pad of here.pads) {
      // A mechanical hole carries no copper, so nothing can be shorted through it.
      if (!pad.onCopper) continue;
      padObstacles.push({
        at: pad.at,
        outline: pad.outline,
        // look up by pin so 1 and 1_1 share a net, see padPin
        net: wiredTo.get(`${idx}\u0000${padPin(pad.name)}`) ?? null,
        part: idx,
        pad: pad.name,
      });
    }
  });

  return { nets, faults, fields, pads: padObstacles };
}

/** No default nets for a newly placed part. Placing and wiring are separate decisions. */

/** Parts with a pad on a fold line, one fault per part */
export function padsOnFolds(pads: PadObstacle[], gaps: GapEdge[]): NetlistFault[] {
  const byPart = new Map<number, string[]>();
  for (const pad of pads) {
    const ring = [...pad.outline, pad.outline[0]!];
    if (!pad.outline.length || !gaps.some((g) => polyCrosses(ring, g.ends[0], g.ends[1]))) continue;
    byPart.set(pad.part, [...(byPart.get(pad.part) ?? []), pad.pad]);
  }
  return [...byPart].map(([part, names]) => ({
    kind: "pad-on-fold" as const,
    why: `part ${part} has pad${names.length > 1 ? "s" : ""} ${names.join(", ")} across a fold, where the sheet ` +
      `bends under the solder: turn or move the part so each pad sits flat on one tile.`,
    part,
  }));
}
