/**
 * Faults in a hand-drawn wire, reported as the delta over the routed circuit so router faults aren't blamed.
 * Pattern units throughout, MIN_WEED_MM converted by toFlat.
 */
import { pointInFace, type FlatFace, type GapEdge, type Vec2 } from "./electronics.js";
import {
  MIN_WEED_MM,
  batteryTerminals,
  countAcuteJoins,
  countNetCrossings,
  countOverLed,
  countUnderLed,
  countUnderTerminal,
  overlapLength,
  patternDiag,
  segsCross,
  seamCrossing,
  tapeOffBodyAt,
  type PadPair,
  type RoutedCircuit,
  type Trace2D,
} from "./electronics-routing.js";
import { DEFAULT_SHEET, closureFraction, foldStrain } from "./fold-strain.js";
import { toFlat, type WireContext } from "./manual-wire.js";
import { padPin, resolveNetlist } from "./netlist.js";
import { segNearSeg } from "./trace-geometry.js";
import { TAPE_MM, bridgeSpanFor } from "./tape-width.js";

/** What can be wrong with a hand-drawn wire. First four are errors, last four warnings. */
export type WireFaultKind =
  | "off-body" | "spans-cut" | "over-led" | "crosses-net" | "too-close"  // errors: not buildable
  | "unweedable" | "fold-fatigue" | "acute-join" | "dangling";           // warnings: allowed, costly

/** One thing wrong with one wire, and the point on the pattern to show the author. */
export interface WireFault {
  kind: WireFaultKind;
  /** Where on the flat pattern, in pattern units. */
  at: Vec2;
  /** One sentence, in the author's terms, saying what is wrong. */
  why: string;
  /** The other net involved, where the fault is a fault about two nets meeting. */
  net?: string;
  /** Index into `circuit.leds`, where the fault is about one chip. */
  led?: number;
}

/** Faults that make the wire unbuildable. A circuit carrying one of these must not be cut. */
export const ERRORS: ReadonlySet<WireFaultKind> = new Set<WireFaultKind>([
  "off-body", "spans-cut", "over-led", "crosses-net", "too-close",
]);

/** Buildable but costly faults: weaker sheet, harder weed, shorter fold life */
export const WARNINGS: ReadonlySet<WireFaultKind> = new Set<WireFaultKind>([
  "unweedable", "fold-fatigue", "acute-join", "dangling",
]);

/** Every kind, written out so the test that the severity split is total isn't circular */
export const ALL_WIRE_FAULT_KINDS: readonly WireFaultKind[] = [
  "off-body", "spans-cut", "over-led", "crosses-net", "too-close",
  "unweedable", "fold-fatigue", "acute-join", "dangling",
];

/** Buildable when no fault is in ERRORS. Warnings don't block. */
export function isBuildable(faults: WireFault[]): boolean {
  return !faults.some((f) => ERRORS.has(f.kind));
}

/** Below this angle between two strips leaving a point, the wedge of substrate between them tears. */
const MIN_JOIN_ANGLE = Math.PI / 6;

/** Every fault of wire t against routed. An unnamed wire uses its id as net, so it may touch nothing. */
export function checkWire(t: Trace2D, ctx: WireContext, routed: RoutedCircuit): WireFault[] {
  const faults: WireFault[] = [];
  if (t.pts.length < 2) return faults;

  const tapeW = t.width ?? ctx.tapeW;
  const before = routed.traces;
  const after = [...routed.traces, t];

  offBody(t, ctx, tapeW, faults);
  overLed(t, ctx, routed, before, after, faults);
  crossesNet(t, ctx, before, faults);
  padShorts(t, ctx, faults);
  proximity(t, ctx, before, after, faults);
  foldFatigue(t, ctx, faults);
  acuteJoins(t, before, after, faults);
  dangling(t, ctx, routed, faults);

  return faults;
}

/**
 * Off-sheet or across-cut copper by tapeOnBody, at tape width. Seam crossings reported as spans-cut.
 * Openings narrower than BRIDGE_MM are allowed, as for the router.
 */
function offBody(t: Trace2D, ctx: WireContext, tapeW: number, out: WireFault[]): void {
  const bridgeW = bridgeSpanFor(tapeW, ctx.tapeMm);
  for (let i = 1; i < t.pts.length; i++) {
    const a = t.pts[i - 1]!, b = t.pts[i]!;
    // check the cut first, it's the more specific fault
    const seam = seamCrossing(ctx.faces, a, b);
    if (seam) {
      out.push({
        kind: "spans-cut",
        at: seam,
        why: "the wire spans a cut — the material is severed along this line, so the tape is bridging a hole",
      });
      continue;
    }
    const off = tapeOffBodyAt(ctx.faces, tapeW, a, b, bridgeW);
    if (off) {
      out.push({
        kind: "off-body",
        at: off,
        why: "the wire runs off the edge of the sheet — at this width part of the tape has no material under it",
      });
    }
  }
}

/** Chips this wire newly puts copper under, per pad as a boolean so already-spoiled chips aren't charged. */
function overLed(
  t: Trace2D,
  ctx: WireContext,
  routed: RoutedCircuit,
  before: Trace2D[],
  after: Trace2D[],
  out: WireFault[],
): void {
  const clear = ctx.tapeW * 0.5;
  const padR = clear * 1.2;
  routed.pads.forEach((pad, i) => {
    if (isOrigin(pad.pwr) && isOrigin(pad.gnd)) return; // an LED that got no copper at all
    const one: PadPair[] = [pad];
    const spoiled = (tr: Trace2D[]): boolean =>
      countOverLed(tr, one) > 0 || countUnderLed(tr, one, clear, padR) > 0;
    if (spoiled(before) || !spoiled(after)) return;
    out.push({
      kind: "over-led",
      at: { x: (pad.pwr.x + pad.gnd.x) / 2, y: (pad.pwr.y + pad.gnd.y) / 2 },
      why: "the wire passes under this chip's body — the part cannot sit flat and its two legs are bridged",
      led: i,
    });
  });
}

/** Where this wire shorts another net: a crossing or a run across the battery's other terminal */
function crossesNet(t: Trace2D, ctx: WireContext, before: Trace2D[], out: WireFault[]): void {
  for (const other of before) {
    if (other.net === t.net) continue; // one net may cross itself freely: single-sided tape, one potential
    for (let i = 1; i < t.pts.length; i++) {
      for (let j = 1; j < other.pts.length; j++) {
        const a = t.pts[i - 1]!, b = t.pts[i]!, c = other.pts[j - 1]!, d = other.pts[j]!;
        if (!segsCross(a, b, c, d)) continue;
        out.push({
          kind: "crosses-net",
          at: crossPoint(a, b, c, d),
          why: `the wire crosses the ${other.net} run — single-sided tape cannot pass over another net`,
          net: other.net,
        });
      }
    }
  }

  const term = terminalsOf(ctx);
  if (!term) return;
  // pad half-width plus half a strip, same as the router's termClear
  const clear = term.half + ctx.tapeW * 0.5;
  if (countUnderTerminal([...before, t], term, clear) <= countUnderTerminal(before, term, clear)) return;
  // an unnamed wire owns neither pole, so check both
  const forbidden = t.net === "pwr" ? [term.gnd] : t.net === "gnd" ? [term.pwr] : [term.pwr, term.gnd];
  for (const pole of forbidden) {
    if (nearPolyline(t.pts, pole) >= clear) continue;
    out.push({
      kind: "crosses-net",
      at: pole,
      why: "the wire runs across a battery terminal it does not belong to — this shorts the cell",
      net: pole === term.pwr ? "pwr" : "gnd",
    });
  }
}

/** Part pads this wire shorts: a pad on another net, or two pins joined where one is off the wire's net */
function padShorts(t: Trace2D, ctx: WireContext, out: WireFault[]): void {
  if (!ctx.circuit.parts?.length) return;
  const { pads } = resolveNetlist(ctx.circuit, ctx.tapeW, ctx.tapeMm ?? TAPE_MM);
  const half = (t.width ?? ctx.tapeW) / 2;
  const touched = pads.filter((p) => onPolygon(t.pts, p.outline, half));
  for (const part of new Set(touched.map((p) => p.part))) {
    const here = touched.filter((p) => p.part === part);
    const foreign = here.find((p) => p.net !== null && p.net !== t.net);
    if (foreign) {
      out.push({
        kind: "crosses-net",
        at: foreign.at,
        why: `the wire lands on a pad wired to ${foreign.net} — this shorts the two nets together`,
        net: foreign.net!,
      });
      continue;
    }
    if (new Set(here.map((p) => padPin(p.pad))).size < 2 || here.every((p) => p.net === t.net)) continue;
    out.push({
      kind: "crosses-net",
      at: here[0]!.at,
      why: "the wire joins two pins of one part — this shorts the part out",
    });
  }
}

/**
 * Copper too near another net, by overlapLength since same-net overlap is allowed.
 * Under a tape width apart is an error, within a weedable web more a warning. Centreline distances.
 */
function proximity(
  t: Trace2D,
  ctx: WireContext,
  before: Trace2D[],
  after: Trace2D[],
  out: WireFault[],
): void {
  // centreline separation under w means the strips share copper
  const touching = ctx.tapeW;
  const weed = ctx.tapeW + toFlat(MIN_WEED_MM, ctx.tapeW);
  const added = (tol: number): number => overlapLength(after, tol) - overlapLength(before, tol);

  if (added(touching) > 1e-9) {
    const near = nearestForeign(t, before);
    out.push({
      kind: "too-close",
      at: near?.at ?? t.pts[0]!,
      why: "the wire lies on top of another net's copper — there is no room to lay the second strip",
      ...(near ? { net: near.net } : {}),
    });
    return; // weeding fault is the same copper at a looser tolerance
  }
  if (added(weed) > 1e-9) {
    const near = nearestForeign(t, before);
    out.push({
      kind: "unweedable",
      at: near?.at ?? t.pts[0]!,
      why: "the wire runs close alongside another net — the strip of backing between them will tear when weeded",
      ...(near ? { net: near.net } : {}),
    });
  }
}

/** Hinges this wire crosses that cut fold life or need bridging, by the same strain reading as badHinge */
function foldFatigue(t: Trace2D, ctx: WireContext, out: WireFault[]): void {
  const seen = new Set<number>();
  for (let i = 1; i < t.pts.length; i++) {
    const a = t.pts[i - 1]!, b = t.pts[i]!;
    for (const g of ctx.gaps) {
      if (!segsCross(a, b, g.ends[0], g.ends[1])) continue;
      if (!badHinge(g, ctx)) continue;
      if (seen.has(g.mid)) continue;
      seen.add(g.mid);
      out.push({
        kind: "fold-fatigue",
        at: g.point,
        why: g.assignment === "C"
          ? "the wire spans a cut — there is no material under the tape here"
          : "the wire crosses a fold steep enough to crack copper within about a hundred folding cycles",
      });
    }
  }
}

/**
 * Fatigue risk by the router's strain model: past routingThresholdStrain or folded shut.
 * Cuts always count. Without fold angle or hinge width, falls back to M.
 */
function badHinge(g: GapEdge, ctx: WireContext): boolean {
  if (g.assignment === "C") return true;
  const tapeMm = ctx.tapeMm ?? TAPE_MM;
  const hingeMm = Math.hypot(g.legB.x - g.legA.x, g.legB.y - g.legA.y) * (ctx.tapeW > 0 ? tapeMm / ctx.tapeW : 0);
  if (g.dihedral == null || !(hingeMm > 0)) return g.assignment === "M";
  const sheet = ctx.sheet ?? DEFAULT_SHEET;
  return foldStrain(hingeMm, g.dihedral, sheet) >= sheet.routingThresholdStrain || closureFraction(g.dihedral) >= 1;
}

/** Bends sharp enough to tear when weeding: the wire's own angles plus countAcuteJoins' delta, by point */
function acuteJoins(t: Trace2D, before: Trace2D[], after: Trace2D[], out: WireFault[]): void {
  const at: Vec2[] = [];
  for (let i = 1; i < t.pts.length - 1; i++) {
    const here = t.pts[i]!, prev = t.pts[i - 1]!, next = t.pts[i + 1]!;
    const a = Math.atan2(prev.y - here.y, prev.x - here.x);
    const b = Math.atan2(next.y - here.y, next.x - here.x);
    let d = Math.abs(a - b);
    if (d > Math.PI) d = 2 * Math.PI - d;
    if (d < MIN_JOIN_ANGLE) at.push(here);
  }
  // a join against existing copper is charged to the wire end that made it
  if (countAcuteJoins(after) > countAcuteJoins(before) && at.length === 0) {
    at.push(t.pts[0]!);
  }
  const seen = new Set<string>();
  for (const p of at) {
    const k = `${p.x.toFixed(9)}_${p.y.toFixed(9)}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({
      kind: "acute-join",
      at: p,
      why: "the wire doubles back on itself at a sharp angle — the wedge of backing inside the bend will tear",
    });
  }
}

/** Loose wire ends. A warning, since unfinished wires are normal mid-edit. */
function dangling(t: Trace2D, ctx: WireContext, routed: RoutedCircuit, out: WireFault[]): void {
  const reach = ctx.tapeW;
  const anchors: Vec2[] = [];
  for (const p of routed.pads) {
    if (isOrigin(p.pwr) && isOrigin(p.gnd)) continue;
    anchors.push(p.pwr, p.gnd);
  }
  const term = terminalsOf(ctx);
  if (term) anchors.push(term.pwr, term.gnd);

  for (const end of [t.pts[0]!, t.pts[t.pts.length - 1]!]) {
    const onCopper = routed.traces.some((o) => nearPolyline(o.pts, end) <= reach);
    const onAnchor = anchors.some((a) => Math.hypot(a.x - end.x, a.y - end.y) <= reach);
    if (onCopper || onAnchor) continue;
    out.push({
      kind: "dangling",
      at: end,
      why: "this end of the wire does not reach any copper, pad or terminal — nothing is connected to it",
    });
  }
}

/** The battery's two pads, placed exactly as the router places them, or null when there is no battery. */
function terminalsOf(ctx: WireContext): { pwr: Vec2; gnd: Vec2; half: number } | null {
  const battery = ctx.circuit.battery;
  if (!battery) return null;
  const face = ctx.faces[battery.face];
  if (!face || face.poly.length < 3) return null;
  return batteryTerminals(face.centroid, patternDiag(ctx.faces), face.poly, ctx.tapeW);
}

/** Nearest different-net copper and where, for pointing at a proximity fault */
function nearestForeign(t: Trace2D, others: Trace2D[]): { at: Vec2; net: string } | null {
  let best: { at: Vec2; net: string } | null = null;
  let bestD = Infinity;
  for (const o of others) {
    if (o.net === t.net) continue;
    for (let i = 1; i < t.pts.length; i++) {
      const a = t.pts[i - 1]!, b = t.pts[i]!;
      const steps = 16;
      for (let k = 0; k <= steps; k++) {
        const u = k / steps;
        const m = { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
        const d = nearPolyline(o.pts, m);
        if (d < bestD) { bestD = d; best = { at: m, net: o.net }; }
      }
    }
  }
  return best;
}

/** Where ab and cd meet. Only called after segsCross says they do. */
function crossPoint(a: Vec2, b: Vec2, c: Vec2, d: Vec2): Vec2 {
  const rx = b.x - a.x, ry = b.y - a.y;
  const sx = d.x - c.x, sy = d.y - c.y;
  const den = rx * sy - ry * sx;
  if (Math.abs(den) < 1e-18) return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  const u = ((c.x - a.x) * sy - (c.y - a.y) * sx) / den;
  return { x: a.x + rx * u, y: a.y + ry * u };
}

/** Whether a strip of half-width `half` along `pts` overlaps the closed polygon `poly`. */
function onPolygon(pts: Vec2[], poly: Vec2[], half: number): boolean {
  for (let i = 1; i < pts.length; i++) {
    for (let k = 0; k < poly.length; k++) {
      if (segNearSeg(pts[i - 1]!, pts[i]!, poly[k]!, poly[(k + 1) % poly.length]!) < half) return true;
    }
  }
  // a vertex inside the pad touches no edge, so check containment
  return pts.some((p) => {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const a = poly[i]!, b = poly[j]!;
      if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
    }
    return inside;
  });
}

/** Distance from p to polyline pts */
function nearPolyline(pts: Vec2[], p: Vec2): number {
  let best = Infinity;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!, b = pts[i]!;
    const abx = b.x - a.x, aby = b.y - a.y;
    const L2 = abx * abx + aby * aby;
    const t = L2 < 1e-18 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * abx + (p.y - a.y) * aby) / L2));
    const d = Math.hypot(p.x - (a.x + abx * t), p.y - (a.y + aby * t));
    if (d < best) best = d;
  }
  return best;
}

const isOrigin = (p: Vec2): boolean => p.x === 0 && p.y === 0;
