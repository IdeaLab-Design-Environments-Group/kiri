/**
 * Seating a part by breaking a run. partFit holds the pitch, pad and keep-out arithmetic
 * so canvas, router and netlist agree.
 */
import type { PlacedPart, Vec2 } from "./electronics.js";
import type { PartFit, PartSpan, ResistorSpan, Trace2D } from "./trace-types.js";
import { RESISTOR, SPDT, acrossPart, inlineTerminals, padAxis } from "./parts.js";
import { type Box, type Footprint, type Pad, padSize } from "./footprint.js";
import { footprintById } from "./library.js";
import { TAPE_MM } from "./tape-width.js";
import {
  add,
  cross,
  distToSeg,
  len,
  scale,
  segsCross,
  sub,
  trimEnd,
  unit,
} from "./trace-geometry.js";

/** Placed parts by component id in drop order. Each keeps at, its index in circuit.parts. */
export function byComponent(parts: PlacedPart[]): [string, { part: PlacedPart; at: number }[]][] {
  const by = new Map<string, { part: PlacedPart; at: number }[]>();
  parts.forEach((part, at) => {
    // free parts get no rail break. Skip in place, PartPlacement.source needs the list index
    if (part.free) return;
    const group = by.get(part.component);
    if (group) group.push({ part, at });
    else by.set(part.component, [{ part, at }]);
  });
  return [...by];
}

/**
 * Span of a free part: partFit.gap long, centred on the drop point, along rot. Flat pattern units.
 * Follows the seated path's flip rule: in-line parts flip by reversing the span, two-row parts via acrossRun.
 */
export function freeSpan(
  part: { x: number; y: number; rot?: number; flip?: boolean },
  fp: Footprint,
  tapeW: number,
  tapeMm: number,
): { a: Vec2; b: Vec2 } {
  const half = ((partFit(fp).gap * tapeW) / tapeMm) / 2;
  const th = ((part.rot ?? 0) * Math.PI) / 180;
  const ux = Math.cos(th), uy = Math.sin(th);
  const a = { x: part.x - ux * half, y: part.y - uy * half };
  const b = { x: part.x + ux * half, y: part.y + uy * half };
  return !acrossPart(fp) && part.flip ? { a: b, b: a } : { a, b };
}

/** Same part end for end */
export function turnRound<T extends PartSpan>(span: T): T {
  return { ...span, a: span.b, b: span.a };
}

/** Bare span between the pads of a 1206 resistor in mm, from its KiCad footprint (parts.ts) */
export const RESISTOR_MM = RESISTOR.gap;

/** Switch pad pitch in mm from the C&K AYZ0102AGRLC footprint. Break is one pitch, between pads 2 and 3. */
export const SWITCH_PITCH_MM = SPDT.pitch;

/** Distance between the switch's two pad rows in mm. The break adds a neck so the idle throw is clear. */
export const SWITCH_ROW_MM = SPDT.rowSep;

/**
 * Keep-out around the idle throw in mm. The neck is solved from it: lateral clearance and pull-back
 * are legs of a right angle whose hypotenuse must clear the pad by this much.
 */
export const SWITCH_KEEPOUT_MM = 1;

/** Neck for any part the rail steps across, from its pitch and pad. See SWITCH_NECK_MM. */
export function neckFor(part: { pitch: number; pad: Box }): number {
  const reach = part.pad.h / 2 + SWITCH_KEEPOUT_MM;
  // Sideways clearance past the tape edge. Uses TAPE_MM since the neck constants are computed at load.
  // Wider "area" tape just gives a slightly generous neck.
  const lateral = Math.max(0, part.pitch - TAPE_MM / 2);
  // lateral clearance alone may suffice, then the neck only keeps the tape out of the housing
  const along = reach * reach - lateral * lateral;
  return along > 0 ? Math.sqrt(along) : part.pad.h / 2;
}

export const SWITCH_NECK_MM = neckFor({ pitch: SWITCH_PITCH_MM, pad: SPDT.pad });

export const SWITCH_GAP_MM = SWITCH_ROW_MM + SWITCH_NECK_MM;

export function partFit(fp: Footprint): PartFit {
  const across = acrossPart(fp);
  if (!across) {
    const row = inlineTerminals(fp);
    // fewer than two terminals, nothing to bridge
    if (row.length < 2) return { rows: 1, gap: 0, before: 0, after: 0 };
    const [first, last] = [row[0]!, row[row.length - 1]!];
    // Centre to centre less half of each outer pad, measured along the part's own axis.
    // Along a y axis the pad's along-rail extent is h.
    const ax = padAxis(fp);
    const alongExt = (pad: Pad): number => (ax.alongIsY ? padSize(pad).h : padSize(pad).w);
    const gap = Math.abs(ax.along(last) - ax.along(first)) - (alongExt(first) + alongExt(last)) / 2;
    return { rows: 1, gap, before: gap, after: gap };
  }
  const gap = across.rowSep + neckFor(across);
  // Part's half-gap plus a pad each side. Uses pad.h: a two-row part is turned to the rail,
  // so its along-run extent is h. The one-row branch above is the opposite case.
  const reach = gap / 2 + across.pad.h;
  return { rows: 2, gap, before: reach, after: reach };
}

/**
 * Cut the run each resistor sits on, or the copper underneath shorts it out. Either rail works.
 * Halves come back as ordinary runs. Resistors snap to the nearest run.
 */
export function breakForResistors(
  traces: Trace2D[],
  resistors: { x: number; y: number }[],
  tapeW: number,
  /** Tape width in mm, see seatLed */
  tapeMm: number = TAPE_MM,
): { traces: Trace2D[]; placed: ResistorSpan[] } {
  // body length in pattern units, scaled by tapeW / tapeMm
  return breakRuns(traces, resistors, (RESISTOR_MM * tapeW) / tapeMm);
}

/** Break each run where a part sits, leaving gap of bare pattern. Shared by resistors and switches. */
export function breakRuns(
  traces: Trace2D[],
  parts: { x: number; y: number }[],
  gap: number,
  /** Copper the part needs either side of the break centre. A switch's terminals run past its gap. */
  reach: { before: number; after: number } = { before: gap, after: gap },
): { traces: Trace2D[]; placed: PartSpan[] } {
  const placed: PartSpan[] = [];
  if (!parts.length) return { traces, placed };
  const body = gap;
  let out = traces;
  for (const [at, r] of parts.entries()) {
    let bestRun = -1, bestSeg = -1, bestT = 0, bestD = Infinity;
    out.forEach((t, ti) => {
      for (let i = 1; i < t.pts.length; i++) {
        const a = t.pts[i - 1]!, b = t.pts[i]!;
        // squared length by hand, dist2 returns the distance
        const dx = b.x - a.x, dy = b.y - a.y;
        const l2 = dx * dx + dy * dy;
        if (l2 < 1e-18) continue;
        const u = Math.max(0, Math.min(1, ((r.x - a.x) * dx + (r.y - a.y) * dy) / l2));
        const p = { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
        const d = Math.hypot(r.x - p.x, r.y - p.y);
        if (d < bestD) { bestD = d; bestRun = ti; bestSeg = i; bestT = u; }
      }
    });
    if (bestRun < 0) continue; // no copper here, nothing to break
    // slide inboard if dropped near an end, turning the part round if only the other way fits
    const forward = fitWithin(out[bestRun]!, bestSeg, bestT, reach.before, reach.after);
    const moved = forward ?? fitWithin(out[bestRun]!, bestSeg, bestT, reach.after, reach.before);
    const split = moved
      ? splitRun(out, bestRun, moved.seg, moved.t, body)
      : { traces: out, span: null };
    out = split.traces;
    // turned round, the span is reported end for end
    if (split.span) {
      const span = split.span;
      placed.push(forward ? { ...span, source: at } : { a: span.b, b: span.a, net: span.net, source: at });
    }
  }
  return { traces: out, placed };
}

/**
 * Land copper under a switch: a stub to the common and an L to one throw. The other throw stays off
 * the copper, which opens the circuit. Stubs are pad width so they do not short across terminals.
 */
/** Across the run, toward the live throw side. PartSpan.flip swaps it. */
export function acrossRun(u: Vec2, flip?: boolean): Vec2 {
  return flip ? { x: u.y, y: -u.x } : { x: -u.y, y: u.x };
}

/**
 * Seat a three-terminal part so the idle throw is furthest from other copper. Ties stay unflipped.
 * Cannot help where both sides are bad, sliding along the run would.
 */
export function idleSide(span: PartSpan, traces: Trace2D[], pitch: number, over: number, rowSep: number): boolean {
  const d = sub(span.b, span.a);
  const L = len(d);
  if (L < 1e-12) return false;
  const u = { x: d.x / L, y: d.y / L };
  const row = { x: span.a.x + u.x * rowSep, y: span.a.y + u.y * rowSep };
  const clearance = (flip: boolean): number => {
    // The idle throw is opposite the live one.
    const p = acrossRun(u, !flip);
    const c = { x: row.x + p.x * (pitch + over), y: row.y + p.y * (pitch + over) };
    let nearest = Infinity;
    for (const t of traces) {
      for (let i = 1; i < t.pts.length; i++) {
        nearest = Math.min(nearest, distToSeg(c, t.pts[i - 1]!, t.pts[i]!));
      }
    }
    return nearest;
  };
  return clearance(true) > clearance(false) + 1e-9;
}

/**
 * Does a three-terminal part seated here keep every terminal off the other net's copper?
 * A veto: if not, the part is not placed and is reported as not fitting.
 */
export function clearOfOtherNet(
  span: PartSpan, traces: Trace2D[], tapeW: number,
  pitch: number, pad: { w: number; h: number }, rowSep: number,
): boolean {
  const d = sub(span.b, span.a);
  const L = len(d);
  if (L < 1e-12) return false;
  const u = { x: d.x / L, y: d.y / L };
  const p = acrossRun(u, span.flip);
  const row = { x: span.a.x + u.x * rowSep, y: span.a.y + u.y * rowSep };
  const centres = [
    span.a,                                                                        // common
    { x: row.x + p.x * pitch, y: row.y + p.y * pitch },                            // live throw
    { x: row.x - p.x * pitch, y: row.y - p.y * pitch },                            // idle throw
  ];
  const other = traces.filter((t) => t.net !== span.net);
  for (const c of centres) {
    // check all four pad corners
    for (const sx of [-1, 1]) {
      for (const sy of [-1, 1]) {
        const q = {
          x: c.x + (p.x * sx * pad.w + u.x * sy * pad.h) / 2,
          y: c.y + (p.y * sx * pad.w + u.y * sy * pad.h) / 2,
        };
        for (const t of other) {
          const half = (t.width ?? tapeW) / 2;
          for (let i = 1; i < t.pts.length; i++) {
            if (distToSeg(q, t.pts[i - 1]!, t.pts[i]!) < half) return false;
          }
        }
      }
    }
  }
  return true;
}


/**
 * The common and live-throw lands of an across-the-rail part.
 * padW is the pad extent across the run (land width), padL along it (how far past the terminal).
 */
export function switchLand(
  span: PartSpan,
  pitch: number,
  padW: number,
  padL: number,
  rowSep: number,
): Trace2D[] {
  const { a, b } = span;
  const d = sub(b, a);
  const L = len(d);
  if (L < 1e-12) return [];
  const u = { x: d.x / L, y: d.y / L };
  const p = acrossRun(u, span.flip);
  // Common at the near cut end, throws a row along. One throw gets a land, the other stays bare.
  // over is half the along-run extent, reach half the across-run extent: different axes.
  const over = padL / 2;
  const reach = padW / 2;
  const row = { x: a.x + u.x * rowSep, y: a.y + u.y * rowSep };
  const live = { x: row.x + p.x * (pitch + reach), y: row.y + p.y * (pitch + reach) };
  // land centred on the terminal, half a pad each way, so the whole pad has copper under it
  const commonStart = { x: a.x - u.x * over, y: a.y - u.y * over };
  const commonEnd = { x: a.x + u.x * over, y: a.y + u.y * over };
  return [
    { net: span.net, pts: [commonStart, commonEnd], width: padW },
    { net: span.net, pts: [b, live], width: padW },
  ];
}

/** Move a break inboard until a half-body fits each side, measured along the run. Null if too short. */
export function fitWithin(
  run: Trace2D,
  seg: number,
  t: number,
  before: number,
  after: number,
): { seg: number; t: number } | null {
  const segs: number[] = [];
  let total = 0;
  for (let i = 1; i < run.pts.length; i++) {
    const l = len(sub(run.pts[i]!, run.pts[i - 1]!));
    segs.push(l);
    total += l;
  }
  // Enough copper either side of the break's centre to seat the part.
  if (total <= before + after) return null;
  let at = 0;
  for (let i = 0; i < seg - 1; i++) at += segs[i]!;
  at += (segs[seg - 1] ?? 0) * t;
  const want = Math.min(Math.max(at, before), total - after);
  // Back to a segment and a fraction along it.
  let acc = 0;
  for (let i = 0; i < segs.length; i++) {
    if (want <= acc + segs[i]! || i === segs.length - 1) {
      const f = segs[i]! > 0 ? Math.min(Math.max((want - acc) / segs[i]!, 0), 1) : 0;
      return { seg: i + 1, t: f };
    }
    acc += segs[i]!;
  }
  return null;
}

/** Split run ri at a point, leaving body of bare pattern between the halves */
export function splitRun(
  traces: Trace2D[],
  ri: number,
  seg: number,
  t: number,
  body: number,
): { traces: Trace2D[]; span: Omit<ResistorSpan, "source"> | null } {
  const run = traces[ri]!;
  const a = run.pts[seg - 1]!, b = run.pts[seg]!;
  const at = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
  // walk half the body each way so the gap is centred on the resistor
  const head = [...run.pts.slice(0, seg), at];
  const tail = [at, ...run.pts.slice(seg)];
  const first = trimEnd(head, body / 2);
  const second = trimEnd([...tail].reverse(), body / 2).reverse();
  const kept: Trace2D[] = [];
  for (const pts of [first, second]) if (pts.length >= 2) kept.push({ net: run.net, pts });
  // run too short to break keeps its copper so the branch keeps its supply
  if (kept.length < 2) return { traces, span: null };
  const span = { a: first[first.length - 1]!, b: second[0]!, net: run.net };
  return { traces: [...traces.slice(0, ri), ...kept, ...traces.slice(ri + 1)], span };
}


