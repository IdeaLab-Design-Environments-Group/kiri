/**
 * Seating a part by breaking a run. partFit holds the pitch, pad and keep-out arithmetic
 * so canvas, router and netlist agree.
 */
import type { PlacedPart, Vec2 } from "./electronics.js";
import type { PartFit, PartSpan, ResistorSpan, Trace2D } from "./trace-types.js";
import { RESISTOR, SPDT, acrossPart, inlineTerminals, padAxis } from "./parts.js";
import { type Box, type Footprint, type Pad, padSize, widestTerminal } from "./footprint.js";
import { footprintById } from "./library.js";
import { TAPE_MM } from "./tape-width.js";
import {
  add,
  cross,
  dedupe,
  distToSeg,
  len,
  scale,
  segNearSeg,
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
  // one-terminal part uses its pad length, a zero span has no direction to draw along
  const half = (((partFit(fp).gap || widestTerminal(fp)) * tapeW) / tapeMm) / 2;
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
  /** See breakRuns */
  keepOut?: { segs: { a: Vec2; b: Vec2 }[]; clear: number; weed?: number },
): { traces: Trace2D[]; placed: ResistorSpan[] } {
  // body length in pattern units, scaled by tapeW / tapeMm
  const body = (RESISTOR_MM * tapeW) / tapeMm;
  return breakRuns(traces, resistors, body, { before: body, after: body }, keepOut);
}

/** Break each run where a part sits, leaving gap of bare pattern. Shared by resistors and switches. */
export function breakRuns(
  traces: Trace2D[],
  parts: { x: number; y: number }[],
  gap: number,
  /** Copper the part needs either side of the break centre. A switch's terminals run past its gap. */
  reach: { before: number; after: number } = { before: gap, after: gap },
  /**
   * LED legs and bodies the break must stay clear of. Legs are laid later and could short the cut ends.
   * weed is the bare strip the two halves must keep anywhere, for runs that zigzag into the break.
   */
  keepOut: { segs: { a: Vec2; b: Vec2 }[]; clear: number; weed?: number } = { segs: [], clear: 0 },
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
    // slide the part inboard near a run end, and flip it if only the other way fits.
    // keep the break centre outside any widened keep-out
    const run = out[bestRun]!;
    const g = body / 2;
    const blocked = keepOutAlong(run, keepOut.segs, keepOut.clear)
      .map(([lo, hi]): [number, number] => [lo - g, hi + g]);
    // same-net runs meeting at a T must touch exactly one half
    if (keepOut.clear > 0) {
      const kin = out.flatMap((t, ti) =>
        ti === bestRun || t.net !== run.net ? [] : t.pts.slice(1).map((b, i) => ({ a: t.pts[i]!, b })));
      for (const [lo, hi] of keepOutAlong(run, kin, keepOut.clear)) {
        blocked.push([Math.min(lo + g, hi - g), Math.max(lo + g, hi - g)]);
      }
      // never cut a T out from under the run ending on it
      for (const at of endsOn(run, kin.flatMap((k) => [k.a, k.b]), keepOut.clear * 1e-6)) {
        blocked.push([at - g, at + g]);
      }
    }
    const forward = fitWithin(run, bestSeg, bestT, reach.before, reach.after, blocked);
    const moved = forward ?? fitWithin(run, bestSeg, bestT, reach.after, reach.before, blocked);
    let split = moved
      ? splitRun(out, bestRun, moved.seg, moved.t, body)
      : { traces: out, span: null };
    // refuse if the halves touch directly or join round a loop, the part would be bypassed
    if (split.span && halvesJoined(split.traces, bestRun, keepOut.clear, keepOut.weed ?? 0)) {
      split = { traces: out, span: null };
    }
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
 * breakRuns plus a seat veto. Refused parts are dropped and runs rebroken so no gap is left.
 * One breakRuns call when nothing is refused. source indexes parts.
 */
export function breakAndSeat(
  traces: Trace2D[],
  parts: { x: number; y: number }[],
  gap: number,
  reach: { before: number; after: number },
  keepOut: { segs: { a: Vec2; b: Vec2 }[]; clear: number; weed?: number },
  seat: (span: PartSpan, traces: Trace2D[]) => boolean,
): { traces: Trace2D[]; placed: PartSpan[] } {
  let keep = parts.map((_, i) => i);
  for (;;) {
    const broke = breakRuns(traces, keep.map((i) => parts[i]!), gap, reach, keepOut);
    const placed = broke.placed.map((s) => ({ ...s, source: keep[s.source]! }));
    const refused = new Set(placed.filter((s) => !seat(s, broke.traces)).map((s) => s.source));
    if (!refused.size) return { traces: broke.traces, placed };
    keep = keep.filter((i) => !refused.has(i));
  }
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
 * True if a three-terminal part is bypassed by its own lands, like a switch on in both positions.
 * Measured on laid copper with lands and the idle pad added.
 */
export function landsBypass(
  span: PartSpan, laid: Trace2D[], w: number,
  pitch: number, pad: { w: number; h: number }, rowSep: number,
): boolean {
  const lands = switchLand(span, pitch, pad.w, pad.h, rowSep);
  if (lands.length < 2) return false;
  const d = sub(span.b, span.a);
  const u = scale(d, 1 / len(d));
  const p = acrossRun(u, span.flip);
  const idle = add(add(span.a, scale(u, rowSep)), scale(p, -pitch));
  const idlePad: Trace2D = { net: span.net, pts: [add(idle, scale(u, -pad.h / 2)), add(idle, scale(u, pad.h / 2))], width: pad.w };
  const all = [...laid.filter((t) => t.net === span.net), ...lands, idlePad];
  const [common, live, idleAt] = [all.length - 3, all.length - 2, all.length - 1];
  return joined(all, common, live, w) || joined(all, idleAt, live, w);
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
  /** Stretches along the run, as distances from its start, the break centre must avoid */
  blocked: [number, number][] = [],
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
  let want = Math.min(Math.max(at, before), total - after);
  const inside = (s: number): boolean => blocked.some(([lo, hi]) => s > lo && s < hi);
  if (inside(want)) {
    // nearest clear edge of a blocked stretch that leaves room for the part
    const edges = blocked.flat().filter((s) => s >= before && s <= total - after && !inside(s));
    if (!edges.length) return null;
    want = edges.reduce((m, s) => (Math.abs(s - at) < Math.abs(m - at) ? s : m));
  }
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

/** Stretches of run within clear of a segment. Sampled at clear / 20 and widened a step each side. */
function keepOutAlong(run: Trace2D, segs: { a: Vec2; b: Vec2 }[], clear: number): [number, number][] {
  const out: [number, number][] = [];
  if (!segs.length || !(clear > 0)) return out;
  const step = clear / 20;
  let at = 0;
  for (let i = 1; i < run.pts.length; i++) {
    const a = run.pts[i - 1]!, b = run.pts[i]!;
    const l = len(sub(b, a));
    const n = Math.max(1, Math.ceil(l / step));
    for (let k = 0; k <= n; k++) {
      const p = add(a, scale(sub(b, a), k / n));
      if (!segs.some((s) => distToSeg(p, s.a, s.b) < clear)) continue;
      const s = at + (l * k) / n;
      const last = out[out.length - 1];
      if (last && s - step <= last[1]) last[1] = s + step;
      else out.push([s - step, s + step]);
    }
    at += l;
  }
  return out;
}

/** True if halves ri and ri + 1 touch through same-net runs, or their cut ends come within weed */
function halvesJoined(traces: Trace2D[], ri: number, w: number, weed: number): boolean {
  if (!(w > 0)) return false;
  if (joined(traces, ri, ri + 1, w)) return true;
  if (!(weed > 0)) return false;
  const atEnd = (half: number, end: Vec2): Trace2D[] => [traces[half]!, ...traces.filter((t, ti) =>
    ti !== ri && ti !== ri + 1 && t.net === traces[ri]!.net &&
    t.pts.slice(1).some((b, i) => distToSeg(end, t.pts[i]!, b) < w) && runsTouch(t, traces[half]!, w))];
  const first = atEnd(ri, traces[ri]!.pts.at(-1)!);
  const second = atEnd(ri + 1, traces[ri + 1]!.pts[0]!);
  return first.some((a) => second.some((b) => runsTouch(a, b, w, weed)));
}

/** True if runs from and to connect through same-net runs, see runsTouch */
function joined(traces: Trace2D[], from: number, to: number, w: number): boolean {
  return connected(traces, from, w).has(to);
}

/** Runs connected to run from, itself included */
function connected(traces: Trace2D[], from: number, w: number): Set<number> {
  const net = traces[from]!.net;
  const seen = new Set([from]);
  const queue = [from];
  while (queue.length) {
    const at = traces[queue.pop()!]!;
    for (const [ti, t] of traces.entries()) {
      if (seen.has(ti) || t.net !== net || !runsTouch(at, t, w)) continue;
      seen.add(ti);
      queue.push(ti);
    }
  }
  return seen;
}

/** True if two runs come within margin, each at its own width (w if unset), square ends */
function runsTouch(first: Trace2D, second: Trace2D, w: number, margin = 0): boolean {
  const [wa, wb] = [first.width ?? w, second.width ?? w];
  for (let i = 1; i < first.pts.length; i++) {
    for (let j = 1; j < second.pts.length; j++) {
      if (stripsOverlap(first.pts[i - 1]!, first.pts[i]!, second.pts[j - 1]!, second.pts[j]!, wa, wb, margin)) {
        return true;
      }
    }
  }
  return false;
}

/** Square-ended strips overlap test (separating axes), or closer than margin if given */
function stripsOverlap(a: Vec2, b: Vec2, c: Vec2, d: Vec2, wa: number, wb: number, margin = 0): boolean {
  if (len(sub(b, a)) < 1e-12 || len(sub(d, c)) < 1e-12) return false;
  const quad = (p: Vec2, q: Vec2, w: number): Vec2[] => {
    const u = unit(sub(q, p));
    const n = scale({ x: -u.y, y: u.x }, w / 2);
    return [add(p, n), add(q, n), sub(q, n), sub(p, n)];
  };
  const P = quad(a, b, wa), Q = quad(c, d, wb);
  for (const poly of [P, Q]) {
    for (let i = 0; i < 2; i++) {
      const e = sub(poly[i + 1]!, poly[i]!);
      const along = (pts: Vec2[]): number[] => pts.map((p) => p.y * e.x - p.x * e.y);
      const pp = along(P), qq = along(Q);
      if (Math.max(...pp) <= Math.min(...qq) + 1e-12 || Math.max(...qq) <= Math.min(...pp) + 1e-12) {
        return margin > 0 && P.some((p, i) =>
          Q.some((q, j) => segNearSeg(p, P[(i + 1) % 4]!, q, Q[(j + 1) % 4]!) < margin));
      }
    }
  }
  return true;
}

/** Distances along run where any of pts lies on it, within eps */
function endsOn(run: Trace2D, pts: Vec2[], eps: number): number[] {
  const out: number[] = [];
  let at = 0;
  for (let i = 1; i < run.pts.length; i++) {
    const a = run.pts[i - 1]!, b = run.pts[i]!;
    for (const p of pts) if (distToSeg(p, a, b) < eps) out.push(at + len(sub(p, a)));
    at += len(sub(b, a));
  }
  return out;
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
  // dedupe so a cut on a vertex leaves no zero-length segment
  const first = dedupe(trimEnd(head, body / 2));
  const second = dedupe(trimEnd([...tail].reverse(), body / 2).reverse());
  const kept: Trace2D[] = [];
  for (const pts of [first, second]) if (pts.length >= 2) kept.push({ net: run.net, pts });
  // run too short to break keeps its copper so the branch keeps its supply
  if (kept.length < 2) return { traces, span: null };
  const span = { a: first[first.length - 1]!, b: second[0]!, net: run.net };
  return { traces: [...traces.slice(0, ri), ...kept, ...traces.slice(ri + 1)], span };
}


