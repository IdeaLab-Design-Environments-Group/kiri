/** Copper tape cut file: runs as filled outlines grouped per net, framed like buildFkldSvgExport. */
import type { FoldFile } from "./fold-file.js";
import type { Vec2 } from "./electronics.js";
// DEFAULT_LED comes from the router so there's one definition
import {
  DEFAULT_LED,
  TAPE_MM,
  type Trace2D,
  acrossRun,
  landingWidth,
  narrowedTo,
  weedGapFor,
} from "./electronics-routing.js";
import { printScale } from "./print-scale.js";
import { NET_PALETTE } from "./net-palette.js";
import { type Box, type Footprint, type Pad, holes, MM_PER_INCH, padAt, padSize, terminals } from "./footprint.js";
import { type AcrossPart, acrossPart, inlineNamedTerminals, padAxis, padRunBox, seatSigns } from "./parts.js";
import { R_1206, SW_SPDT } from "./footprints.generated.js";
import { footprintById } from "./library.js";
import { designators, partSvg } from "./part-render.js";

const MARGIN = 8; // mm, must match the FKLD SVG export

/** Tab anchor clearance from pads and terminals, in tape widths. Larger leaves short runs nothing to grip. */
const PAD_CLEAR = 1.0;

/** Run perimeter in mm per extra tab. Generous, so mostly long runs get a second one. */
const TAB_EVERY_MM = 60;

/** Max tabs per run, each is a spot joined to the waste. */
const MAX_TABS_PER_RUN = 2;

/** Extra cost in tape widths for reaching a wall that already has a tab. */
const CROWD_TOLL = 6;

/** Carrier frame border width outside the pattern window. */
const FRAME_BUFFER = 5;




/** Axes to flip the cut on. Tape laid face down reverses the pattern, which axis depends on the mat. */
export interface Mirror {
  /** Flip left-right across the sheet's vertical centreline. */
  x: boolean;
  /** Flip top-bottom, on top of the base FOLD-to-SVG Y flip. */
  y: boolean;
}

/** Cut as designed. */
export const NO_MIRROR: Mirror = { x: false, y: false };

/** Reflect a sheet-space point about the sheet centre, so all layers stay registered. */
export function mirrorPoint(p: Vec2, w: number, h: number, m: Mirror): Vec2 {
  return { x: m.x ? w - p.x : p.x, y: m.y ? h - p.y : p.y };
}

/** Narrowest cuttable strip in mm, only reported */
const MIN_CUTTABLE_MM = 1;

/** Cut colours, one per net so the cutter treats each as a layer. */
/** Carrier fill is copper colour, nets are drawn over it. */
const CARRIER_FILL = "#b87333";
const PWR_FILL = "#ff0000";
const GND_FILL = "#222222";

/** Part copper from manufacturer KiCad footprints via ocaml/kicad.ml. Moved common: see parts.ts. */
/** Footprints by component id, the id the circuit stores. */


/** LED for the cut files: cut ends of both nets' tape in flat coords, plus its part */
export interface LedPads {
  pwr: Vec2;
  gnd: Vec2;
  /** A Component.id. Missing means DEFAULT_LED, for LEDs saved before part choice. */
  component?: string;
}

/** Zeroed pads mean the router never reached this LED. */
const unplaced = (p: Vec2): boolean => p.x === 0 && p.y === 0;


export interface CopperSvgExport {
  filename: string;
  svg: string;
  /** Strips per net to peel and lay. */
  counts: { pwr: number; gnd: number };
  /** Same for every other net (declared or free wire), each on its own layer. */
  nets: { net: string; count: number }[];
  /** Nominal strip width in mm. See narrowestMm. */
  widthMm: number;
  /** Narrowest copper in the file in mm, often well under widthMm. tooNarrow doesn't see it. */
  narrowestMm: number;
  /**
   * Nominal strip width is below what a blade tracks. Reads widthMm only, so local narrowing
   * isn't checked. Every circuit narrows under 3mm somewhere, see narrowestMm for the real figure.
   */
  tooNarrow: boolean;
}

/** Cut file for `traces` on `fold`'s flat pattern. `tapeW` is in pattern units, same as the preview. */
/** Export sheet size, pattern window, and flat-to-sheet transform. */
export interface SheetFrame {
  w: number;
  h: number;
  /** Pattern bounding box on the sheet, used as the carrier window. */
  window: { x0: number; y0: number; x1: number; y1: number };
  T: (p: Vec2) => Vec2;
  /** Sheet mm per pattern unit (see printScale). Convert flat-unit widths and clearances with it. */
  scale: number;
}

/** Sheet frame computed like buildFkldSvgExport. `mirror` is applied here so every layer flips together. */
export function sheetFrame(
  fold: FoldFile,
  mirror: Mirror = NO_MIRROR,
  /** Sheet size for a scale-less pattern. Must match the router's or the tape won't come out 3.25mm. */
  sheetMm?: number,
): SheetFrame {
  const coords = (fold.vertices_coords ?? []) as unknown[][];
  const pts: Vec2[] = coords.map((c) => ({ x: Number(c[0]) || 0, y: Number(c[1]) || 0 }));
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  if (!Number.isFinite(minX)) {
    minX = minY = 0;
    maxX = maxY = 1;
  }
  // scale to mm first, then add the margin in real mm
  const k = printScale(fold, sheetMm);
  const w = (maxX - minX) * k + 2 * MARGIN;
  const h = (maxY - minY) * k + 2 * MARGIN;
  // positive origin plus margin, Y flipped, then mirrored. The window maps onto itself.
  return {
    w,
    h,
    window: { x0: MARGIN, y0: MARGIN, x1: w - MARGIN, y1: h - MARGIN },
    scale: k,
    T: (p: Vec2): Vec2 =>
      mirrorPoint({ x: (p.x - minX) * k + MARGIN, y: (maxY - p.y) * k + MARGIN }, w, h, mirror),
  };
}

export function buildCopperSvgExport(
  fold: FoldFile,
  traces: Trace2D[],
  tapeW: number,
  baseName = "kiri",
  /** LEDs: runs narrow between their legs and the chip is drawn there. */
  pads: LedPads[] = [],
  mirror: Mirror = NO_MIRROR,
  sheetMm?: number,
  /** Resistor positions over PWR run breaks. Parts layer only. */
  resistors: { a: Vec2; b: Vec2 }[] = [],
  /** Switch positions over breaks, drawn only */
  switches: { a: Vec2; b: Vec2; flip?: boolean }[] = [],
  /** Library parts over breaks by component id, drawn only */
  parts: PlacedPartMark[] = [],
): CopperSvgExport {
  const { w, h, T, scale } = sheetFrame(fold, mirror, sheetMm);
  // cut width in mm, T already scales the outlines
  const tapeMm = tapeW * scale;

  // SPDT idle-throw windows, on the same path as their strip so evenodd makes them holes
  const windows = [
    ...switches.map((w) => switchShape(T(w.a), T(w.b), w.flip)?.notch),
    ...parts.map((w) => partShapeOf(w, T)?.notch),
  ].filter((n): n is Vec2[] => !!n && n.length >= 3);

  const layer = (net: string): { body: string; count: number } => {
    const runs = traces.filter((t) => t.net === net && t.pts.length >= 2);
    const paths: string[] = [];
    for (const t of runs) {
      const ring = stripOutline(t, tapeW, pads, tapeMm).map(T);
      if (ring.length < 3) continue;
      const mine = windows.filter((n) => pointInRing(centreOf(n), ring));
      paths.push(`<path d="${[ringPath(ring), ...mine.map(ringPath)].join(" ")}" />`);
    }
    return { body: paths.join("\n    "), count: paths.length };
  };

  const nets = new Set(["pwr", "gnd", ...traces.filter((t) => t.pts.length >= 2).map((t) => t.net)]);
  const [pwr, gnd, ...others] = [...nets].map((net) => ({ net, ...layer(net) }));
  // carrier builds the same list, so designators match across files
  const marks = partsLayer(drawnParts(resistors, switches, parts, pads), T);
  const group = (id: string, fill: string, body: string): string =>
    `  <g id="${id}" fill="${fill}" stroke="none" fill-rule="evenodd">\n    ${body}\n  </g>`;
  const body =
    [group("pwr", PWR_FILL, pwr!.body), group("gnd", GND_FILL, gnd!.body), ...others.map((l, i) =>
      group(`net-${l.net.replace(/[^\w-]/g, "_")}`, NET_PALETTE[i % NET_PALETTE.length]!, l.body))].join("\n") +
    // parts layer, never cut
    (marks.length ? `\n  <g id="parts">\n    ${marks.join("\n    ")}\n  </g>` : "");

  return {
    widthMm: tapeMm,
    narrowestMm: narrowestMmOf(traces, tapeW, pads, scale, tapeMm),
    tooNarrow: tapeMm < MIN_CUTTABLE_MM,
    filename: `${baseName}-copper${mirrorSuffix(mirror)}.svg`,
    svg:
      `<svg xmlns="http://www.w3.org/2000/svg" width="${fmt(w)}mm" height="${fmt(h)}mm" ` +
      `viewBox="0 0 ${fmt(w)} ${fmt(h)}">\n${body}\n</svg>\n`,
    counts: { pwr: pwr!.count, gnd: gnd!.count },
    nets: others.map(({ net, count }) => ({ net, count })),
  };
}

/** Outline of one tape run, shared by the strips file, carrier and canvas so their gaps match. */
export function stripOutline(
  t: Trace2D,
  tapeW: number,
  pads: LedPads[] = [],
  tapeMm = TAPE_MM,
): Vec2[] {
  // part-pad legs carry per-point widths, lands one narrow width, plain tape uses tapeW
  return outlineStrip(t.pts, t.widths ?? widthsFor(t, t.width ?? tapeW, pads, tapeMm));
}

/** Narrowest cut width of this trace in pattern units. Reads widthsFor, same as the outline. */
export function narrowestWidth(t: Trace2D, tapeW: number, pads: LedPads[] = [], tapeMm = TAPE_MM): number {
  const ws = t.widths ?? widthsFor(t, t.width ?? tapeW, pads, tapeMm);
  return ws.length ? Math.min(...ws) : tapeW;
}

/** Narrowest copper across an export in mm. `scale` is flat units to mm. */
function narrowestMmOf(
  traces: Trace2D[],
  tapeW: number,
  pads: LedPads[],
  scale: number,
  nominalMm: number,
): number {
  let min = Infinity;
  for (const t of traces) {
    if (t.pts.length < 2) continue;
    min = Math.min(min, narrowestWidth(t, tapeW, pads, tapeW * scale));
  }
  // no copper falls back to the nominal width
  return Number.isFinite(min) ? min * scale : nominalMm;
}

/** Tape width per run point, narrowed at LED pads close enough to short. Rule is in narrowedTo. */
function widthsFor(t: Trace2D, tapeW: number, pads: LedPads[], tapeMm = TAPE_MM): number[] {
  const last = t.pts.length - 1;
  // tapeMm only converts the weeding gap, a fixed mm of substrate (see weedGapFor)
  const weed = weedGapFor(tapeW, tapeMm);
  // reach tapeW: past a tape width the pad has no effect
  const fields = pads.map((pad) => {
    const own = t.net === "pwr" ? pad.pwr : pad.gnd;
    const mate = t.net === "pwr" ? pad.gnd : pad.pwr;
    return { at: own, safe: landingWidth(own, mate, tapeW, weed), reach: tapeW, mate };
  });
  return t.pts.map((p, i) => {
    // run ends square to the leg axis aren't narrowed, exempt per (point, pad) before narrowedTo
    const here =
      i === 0 || i === last
        ? fields.filter((f) => !squareToAxis(t.pts, i, f.at, f.mate))
        : fields;
    return narrowedTo(tapeW, p, here);
  });
}

/** Whether the run end at `i` lies along the line between an LED's two legs. */
function squareToAxis(pts: Vec2[], i: number, own: Vec2, mate: Vec2): boolean {
  const prev = i === 0 ? pts[1] : pts[pts.length - 2];
  if (!prev) return false;
  const seg = Math.hypot(pts[i]!.x - prev.x, pts[i]!.y - prev.y);
  const axisLen = Math.hypot(own.x - mate.x, own.y - mate.y);
  if (seg < 1e-12 || axisLen < 1e-12) return false;
  const dot =
    ((pts[i]!.x - prev.x) / seg) * ((own.x - mate.x) / axisLen) +
    ((pts[i]!.y - prev.y) / seg) * ((own.y - mate.y) / axisLen);
  return Math.abs(dot) > 0.99;   // within about 8 degrees of the axis
}

/** Closed outline of a tape strip along `pts`, with capped mitre corners. */
export function outlineStrip(pts: Vec2[], width: number | number[]): Vec2[] {
  const clean = dedupe(pts);
  if (clean.length < 2) return [];
  // per-point width so a run can narrow between LED legs
  const widths = Array.isArray(width)
    ? matchLength(width, pts, clean)
    : clean.map(() => width);
  if (widths.every((w) => w <= 0)) return [];
  const left = offsetSide(clean, widths.map((w) => w / 2));
  const right = offsetSide(clean, widths.map((w) => -w / 2));
  return [...left, ...right.reverse()];
}

/** Carry per-point widths through dedupe, which may drop repeats. */
function matchLength(widths: number[], original: Vec2[], clean: Vec2[]): number[] {
  const out: number[] = [];
  let j = 0;
  for (const p of clean) {
    while (j < original.length && (original[j]!.x !== p.x || original[j]!.y !== p.y)) j++;
    out.push(widths[Math.min(j, widths.length - 1)] ?? widths[widths.length - 1] ?? 0);
    j++;
  }
  return out;
}

/** Offset a polyline by signed `off`, mitred at joins. */
function offsetSide(pts: Vec2[], offs: number[]): Vec2[] {
  const out: Vec2[] = [];
  const miterLimit = 2;
  for (let i = 0; i < pts.length; i++) {
    const off = offs[i] ?? offs[offs.length - 1] ?? 0;
    const prev = i > 0 ? pts[i - 1]! : null;
    const next = i < pts.length - 1 ? pts[i + 1]! : null;
    const dIn = prev ? unit(sub(pts[i]!, prev)) : unit(sub(next!, pts[i]!));
    const dOut = next ? unit(sub(next, pts[i]!)) : dIn;
    const nIn = left(dIn);
    const nOut = left(dOut);
    let n = { x: nIn.x + nOut.x, y: nIn.y + nOut.y };
    const l = len(n);
    if (l < 1e-9) {
      // run doubles back, keep the incoming side
      out.push(add(pts[i]!, scale(nIn, off)));
      continue;
    }
    n = scale(n, 1 / l);
    // mitre length is off / cos(half-angle), capped so sharp turns get a blunt corner
    const cos = Math.max(n.x * nIn.x + n.y * nIn.y, 1e-6);
    let mag = off / cos;
    const cap = Math.abs(off) * miterLimit;
    if (Math.abs(mag) > cap) mag = Math.sign(mag) * cap;
    out.push(add(pts[i]!, scale(n, mag)));
  }
  return out;
}

/** Open a closed ring by `width` centred on ring[index], measured along the ring. */
/**
 * Split a cut into the parts outside all copper. `self` rings are skipped by identity, since a
 * tolerance leaves gaps that stitchLoops can't close. Sub-spans are classified by midpoint.
 */
function clipOutside(
  cut: { pts: Vec2[]; closed: boolean; self?: Vec2[][] },
  solids: Vec2[][],
): { pts: Vec2[]; closed: boolean }[] {
  const pts = cut.closed ? [...cut.pts, cut.pts[0]!] : cut.pts;
  if (pts.length < 2) return [];

  const buried = (p: Vec2): boolean =>
    solids.some((ring) => !cut.self?.includes(ring) && pointInRing(p, ring));

  const out: { pts: Vec2[]; closed: boolean }[] = [];
  let run: Vec2[] = [];
  let clipped = false;
  const flush = (): void => {
    if (run.length >= 2) out.push({ pts: run, closed: false });
    run = [];
  };
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!, b = pts[i]!;
    // split at copper edge crossings so the cut stops at the edge
    const ts = [0, ...crossingsAlong(a, b, solids), 1].sort((x, y) => x - y);
    for (let k = 1; k < ts.length; k++) {
      const t0 = ts[k - 1]!, t1 = ts[k]!;
      if (t1 - t0 < 1e-9) continue;
      const at = (t: number): Vec2 => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
      const p0 = at(t0), p1 = at(t1);
      if (buried(at((t0 + t1) / 2))) {
        clipped = true;
        flush();
      }
      else {
        if (!run.length) run.push(p0);
        run.push(p1);
      }
    }
  }
  // an unclipped closed cut stays closed, so the frame's outer edge isn't reopened
  if (cut.closed && !clipped) return [{ pts: cut.pts, closed: true }];
  flush();
  return out;
}

/** Join carrier cut fragments into closed loops for filling, leftovers come back as open */
function stitchLoops(frags: Vec2[][], tol: number): { loops: Vec2[][]; open: Vec2[][] } {
  const items = frags.map(dedupe).filter((f) => f.length >= 2);
  const used = items.map(() => false);
  const loops: Vec2[][] = [];
  const open: Vec2[][] = [];
  const near = (a: Vec2, b: Vec2): boolean => Math.hypot(a.x - b.x, a.y - b.y) <= tol;

  for (let i = 0; i < items.length; i++) {
    if (used[i]) continue;
    used[i] = true;
    let chain = items[i]!.slice();
    for (let grew = true; grew; ) {
      grew = false;
      if (chain.length > 2 && near(chain[0]!, chain[chain.length - 1]!)) break;
      const head = chain[0]!, tail = chain[chain.length - 1]!;
      for (let j = 0; j < items.length; j++) {
        if (used[j]) continue;
        const f = items[j]!;
        const a = f[0]!, b = f[f.length - 1]!;
        // Four ways a fragment can extend the chain: onto either end, either way round.
        if (near(tail, a)) chain = chain.concat(f.slice(1));
        else if (near(tail, b)) chain = chain.concat(f.slice(0, -1).reverse());
        else if (near(head, b)) chain = f.slice(0, -1).concat(chain);
        else if (near(head, a)) chain = f.slice(1).reverse().concat(chain);
        else continue;
        used[j] = true;
        grew = true;
        break;
      }
    }
    if (chain.length > 3 && near(chain[0]!, chain[chain.length - 1]!)) loops.push(dedupe(chain.slice(0, -1)));
    else open.push(chain);
  }
  return { loops, open };
}

/** Fractions along ab where it crosses any solid's edge. */
function crossingsAlong(a: Vec2, b: Vec2, solids: Vec2[][]): number[] {
  const ts: number[] = [];
  for (const ring of solids) {
    for (let i = 0; i < ring.length; i++) {
      const c = ring[i]!, d = ring[(i + 1) % ring.length]!;
      const den = (b.x - a.x) * (d.y - c.y) - (b.y - a.y) * (d.x - c.x);
      if (Math.abs(den) < 1e-12) continue;
      const t = ((c.x - a.x) * (d.y - c.y) - (c.y - a.y) * (d.x - c.x)) / den;
      const u = ((c.x - a.x) * (b.y - a.y) - (c.y - a.y) * (b.x - a.x)) / den;
      if (t > 0 && t < 1 && u >= 0 && u <= 1) ts.push(t);
    }
  }
  return ts;
}

/** Winding-number containment, so self-crossing runs count their overlap lobes as copper. */
/** Mean of a ring's corners, enough to find which strip a small window is in. */
function centreOf(ring: Vec2[]): Vec2 {
  let x = 0, y = 0;
  for (const p of ring) { x += p.x; y += p.y; }
  return { x: x / ring.length, y: y / ring.length };
}

function pointInRing(p: Vec2, ring: Vec2[]): boolean {
  let wind = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[j]!, b = ring[i]!;
    const side = (b.x - a.x) * (p.y - a.y) - (p.x - a.x) * (b.y - a.y);
    if (a.y <= p.y) {
      if (b.y > p.y && side > 0) wind++;
    } else if (b.y <= p.y && side < 0) wind--;
  }
  return wind !== 0;
}

/** Open a ring by `width` at several points, one arc per gap. Overlapping openings merge. */
export function openAtMany(
  ring: Vec2[],
  indices: number[],
  width: number,
): { arcs: Vec2[][]; openings: { from: Vec2; to: Vec2 }[] } {
  const n = ring.length;
  if (n < 3 || !indices.length) return { arcs: [ring.slice()], openings: [] };
  const seg: number[] = [];
  let total = 0;
  for (let i = 0; i < n; i++) {
    const a = ring[i]!, b = ring[(i + 1) % n]!;
    const l = Math.hypot(b.x - a.x, b.y - a.y);
    seg.push(l);
    total += l;
  }
  if (!(total > 0)) return { arcs: [ring.slice()], openings: [] };
  const at = (i: number): number => {
    let acc = 0;
    for (let k = 0; k < i; k++) acc += seg[k]!;
    return acc;
  };
  const wrap = (v: number): number => ((v % total) + total) % total;
  const pointAt = (v: number): Vec2 => {
    let t = wrap(v);
    for (let i = 0; i < n; i++) {
      if (t <= seg[i]! || i === n - 1) {
        const a = ring[i]!, b = ring[(i + 1) % n]!;
        const f = seg[i]! > 0 ? Math.min(t / seg[i]!, 1) : 0;
        return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f };
      }
      t -= seg[i]!;
    }
    return ring[0]!;
  };
  // cap openings at half the ring, independent of tab count so dropping a tab moves nothing
  const half = Math.min(width / 2, total / 8);
  // in caller's order so each tab lands its sides on its own opening points
  const openings = indices.map((i) => ({
    from: pointAt(at(i) - half),
    to: pointAt(at(i) + half),
  }));
  const cuts = indices
    .map((i) => ({ from: wrap(at(i) - half), to: wrap(at(i) + half) }))
    .sort((a, b) => a.from - b.from);

  const arcs: Vec2[][] = [];
  for (let k = 0; k < cuts.length; k++) {
    const start = cuts[k]!.to;
    const end = cuts[(k + 1) % cuts.length]!.from;
    const span = wrap(end - start);
    if (span < 1e-9) continue; // the two openings meet: no copper edge between them to cut
    // walk along the arc from its start, ring-index order doubles back
    const between = [];
    for (let i = 0; i < n; i++) {
      const d = wrap(at(i) - start);
      if (d > 1e-9 && d < span) between.push({ d, p: ring[i]! });
    }
    between.sort((x, y) => x.d - y.d);
    const arc: Vec2[] = [pointAt(start), ...between.map((b) => b.p), pointAt(end)];
    if (arc.length >= 2) arcs.push(arc);
  }
  return { arcs, openings };
}

export function openAround(ring: Vec2[], index: number, width: number): Vec2[] {
  const n = ring.length;
  if (n < 3) return ring.slice();
  // Arc length to each vertex, once round.
  const seg: number[] = [];
  let total = 0;
  for (let i = 0; i < n; i++) {
    const a = ring[i]!, b = ring[(i + 1) % n]!;
    const l = Math.hypot(b.x - a.x, b.y - a.y);
    seg.push(l);
    total += l;
  }
  if (!(total > 0)) return ring.slice();
  // half the tab each side, capped so a wide tab can't eat the ring
  const half = Math.min(width / 2, total / 4);
  const at = (i: number): number => {
    let s = 0;
    for (let k = 0; k < i; k++) s += seg[k]!;
    return s;
  };
  const wrap = (s: number): number => ((s % total) + total) % total;
  const pointAt = (s: number): Vec2 => {
    let t = wrap(s);
    for (let i = 0; i < n; i++) {
      if (t <= seg[i]! || i === n - 1) {
        const a = ring[i]!, b = ring[(i + 1) % n]!;
        const f = seg[i]! > 0 ? Math.min(t / seg[i]!, 1) : 0;
        return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f };
      }
      t -= seg[i]!;
    }
    return ring[0]!;
  };

  const s0 = wrap(at(index) + half);  // the far side of the tab: where the cut resumes
  const s1 = wrap(at(index) - half);  // the near side: where it stops
  const out: Vec2[] = [pointAt(s0)];
  // Every vertex strictly between s0 and s1, walking forward and wrapping once.
  for (let k = 1; k <= n; k++) {
    const i = (index + k) % n;
    const si = wrap(at(i) - s0);
    if (si > 0 && si < wrap(s1 - s0)) out.push(ring[i]!);
  }
  out.push(pointAt(s1));
  return out;
}

function ringPath(ring: Vec2[]): string {
  return "M " + ring.map((p, i) => (i === 0 ? "" : "L ") + `${fmt(p.x)} ${fmt(p.y)}`).join(" ") + " Z";
}

function dedupe(pts: Vec2[]): Vec2[] {
  const out: Vec2[] = [];
  for (const p of pts) {
    const last = out[out.length - 1];
    if (last && Math.hypot(last.x - p.x, last.y - p.y) < 1e-12) continue;
    out.push(p);
  }
  return out;
}

const sub = (a: Vec2, b: Vec2): Vec2 => ({ x: a.x - b.x, y: a.y - b.y });
const add = (a: Vec2, b: Vec2): Vec2 => ({ x: a.x + b.x, y: a.y + b.y });
const scale = (a: Vec2, k: number): Vec2 => ({ x: a.x * k, y: a.y * k });
const left = (d: Vec2): Vec2 => ({ x: -d.y, y: d.x });
const len = (a: Vec2): number => Math.hypot(a.x, a.y);

function unit(a: Vec2): Vec2 {
  const l = len(a);
  return l < 1e-12 ? { x: 1, y: 0 } : { x: a.x / l, y: a.y / l };
}

/** Carrier annotation over the solid carrier: runs filled per net at cut width only. Not cut. */
function annotationLayer(
  traces: Trace2D[],
  pads: LedPads[],
  resistors: { a: Vec2; b: Vec2 }[],
  switches: { a: Vec2; b: Vec2; flip?: boolean }[],
  tapeW: number,
  scale: number,
  T: (p: Vec2) => Vec2,
  parts: PlacedPartMark[] = [],
): string {
  const marks: string[] = [];

  // only parts here, the carrier shape is already the copper
  marks.push(...partsLayer(drawnParts(resistors, switches, parts, pads), T));

  if (!marks.length) return "";
  return `  <g id="annotation" stroke-linejoin="round">\n    ${marks.join("\n    ")}\n  </g>\n`;
}

/** Resistor drawing: grey leads over the full span onto the copper, black body over the gap. */
export interface ResistorShape {
  /** One contact per terminal: a segment with width. `name` is the footprint terminal name for lookup. */
  leads: {
    a: Vec2; b: Vec2; width: number; name?: string;
    /** Pad's footprint x runs across the run and y along it, for parts whose terminals run down y. */
    swap?: boolean;
  }[];
  /** Body, square across the run. */
  body: { x: number; y: number; w: number; h: number; angle: number; cx: number; cy: number };
  /** Mounting holes, if any. Drawn only, cutting holes is the user's call. */
  holes?: { c: Vec2; r: number }[];
  /** Copper window under an SPDT idle pin, as a closed ring in sheet coords. Doesn't sever the run. */
  notch?: Vec2[];
}

/**
 * Draw a library part on the break it bridges, `a` and `b` being the cut ends in sheet coords.
 * The form comes from acrossPart, which the router also uses. Sizes from the footprint.
 */
export function partShape(
  fp: Footprint, a: Vec2, b: Vec2, flip?: boolean,
  /**
   * Set when the frame of `a` and `b` reverses orientation (see frameMirrored). Sheet frames flip Y,
   * so a perpendicular flips too and the part would come out mirrored vs placementOf.
   */
  frameFlipped?: boolean,
): ResistorShape | null {
  const ts = inlineNamedTerminals(fp);
  if (ts.length < 2) return null;
  const dx = b.x - a.x, dy = b.y - a.y;
  const L = Math.hypot(dx, dy);
  if (L < 1e-9) return null;
  const ux = dx / L, uy = dy / L;
  const across = acrossPart(fp);
  return across
    ? rowShape(fp, across, a, ux, uy, flip, frameFlipped)
    : inlineShape(fp, ts, a, b, ux, uy, dx, dy, frameFlipped);
}

/** Whether a flat-to-sheet transform reverses orientation, found by sampling three points. */
export function frameMirrored(T: (p: Vec2) => Vec2): boolean {
  const o = T({ x: 0, y: 0 }), x = T({ x: 1, y: 0 }), y = T({ x: 0, y: 1 });
  return (x.x - o.x) * (y.y - o.y) - (y.x - o.x) * (x.y - o.y) < 0;
}

/** In-line form: all terminals at part pitch centred on the break, end leads a pad past each cut end. */
function inlineShape(
  fp: Footprint, ts: [string, Pad][],
  a: Vec2, b: Vec2, ux: number, uy: number, dx: number, dy: number,
  frameFlipped?: boolean,
): ResistorShape {
  const ax = padAxis(fp);
  const pad = padSize(ts[0]![1]);
  const L = Math.hypot(dx, dy);
  // across the run, corrected for a mirrored frame
  const fs = frameFlipped ? -1 : 1;
  const px = -uy * fs, py = ux * fs;     // across the run
  const over = ax.alongIsY ? pad.h : pad.w;  // contact length along the run, the pad's own
  const bodyW = (ax.alongIsY ? pad.w : pad.h) * 0.85;  // the body, a little inside its contacts
  // body spans the break and laps onto each contact
  const bodyL = L + over * 0.5;
  const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  // outer two contacts at the cut ends, across the full tape width
  const endA = { x: a.x - ux * (over / 2), y: a.y - uy * (over / 2) };
  const endB = { x: b.x + ux * (over / 2), y: b.y + uy * (over / 2) };
  // Inner terminals in proportion along the part, the datasheet pitch on a library-part break.
  // Fixed-width switch and resistor breaks don't get that guarantee.
  const first = ax.along(ts[0]![1]), last = ax.along(ts[ts.length - 1]![1]);
  const span = last - first;
  const leads = ts.map(([name, t], i) => {
    const size = padSize(t);
    // pad extents by the drawn axis, pin headers run down y
    const alongExt = ax.alongIsY ? size.h : size.w;
    const acrossExt = ax.alongIsY ? size.w : size.h;
    // degenerate part with all terminals at one point, fall back to two contacts
    const f = Math.abs(span) < 1e-9 ? (i === 0 ? 0 : 1) : (ax.along(t) - first) / span;
    const o = ax.across(t);
    const c = {
      x: endA.x + (endB.x - endA.x) * f + px * o,
      y: endA.y + (endB.y - endA.y) * f + py * o,
    };
    return {
      a: { x: c.x - px * acrossExt / 2, y: c.y - py * acrossExt / 2 },
      b: { x: c.x + px * acrossExt / 2, y: c.y + py * acrossExt / 2 },
      width: alongExt,
      name,
      ...(ax.alongIsY ? { swap: true } : {}),
    };
  });
  return {
    leads,
    body: {
      x: mid.x - bodyL / 2, y: mid.y - bodyW / 2, w: bodyL, h: bodyW,
      angle: (Math.atan2(dy, dx) * 180) / Math.PI, cx: mid.x, cy: mid.y,
    },
  };
}

/**
 * Two-row form: rail arrives at one row and leaves at the other. Common at the near end, live throw
 * at the far end, idle a pitch the other way. Body offset clear of the pad rows.
 */
/**
 * Every terminal of a two-row part, mapped rigidly from the footprint anchored on the common pad.
 * Returns null for one-row parts, which stay on the switch path. Two USB micro/mini B parts still wrong.
 */
function rowLeads(
  fp: Footprint,
  names: { common: string; live: string; idle: string },
  a: Vec2, ux: number, uy: number, px: number, py: number,
  pad: (c: Vec2, size?: Box) => { a: Vec2; b: Vec2; width: number },
  flip?: boolean,
  frameFlipped?: boolean,
): { a: Vec2; b: Vec2; width: number; name: string }[] | null {
  const ax = padAxis(fp);
  const ts = terminals(fp);
  const common = ts.find(([n]) => n === names.common)?.[1];
  const live = ts.find(([n]) => n === names.live)?.[1];
  if (!common || !live) return null;

  const c0 = ax.across(common), a0 = ax.along(common);
  const dC = ax.across(live) - c0;
  if (Math.abs(dC) < 1e-9) return null; // one row: the separation is fabricated, not measured

  // Signs from parts.ts seatSigns. A local copy read sA off `live` and mirrored 60 of 87 parts.
  const seat = seatSigns(fp);
  if (!seat) return null;
  const { sC, sA } = seat;
  // a rotation, so flip is a half-turn negating both signs. px/py still place body, pegs and fallback
  const turn = flip ? -1 : 1;
  // reversed when alongIsY swaps the footprint axes, same as placementOf
  const fs = frameFlipped ? -1 : 1;
  const qx = (ax.alongIsY ? -uy : uy) * fs, qy = (ax.alongIsY ? ux : -ux) * fs;

  return ts.map(([name, t]) => {
    const along = (ax.across(t) - c0) * sC * turn;   // the part's row axis runs along the rail
    const across = (ax.along(t) - a0) * sA * turn;   // and its pad axis runs across it
    const c = { x: a.x + ux * along + qx * across, y: a.y + uy * along + qy * across };
    // pad sizes normalised to the run axes, see padRunBox
    return { ...pad(c, padRunBox(ax, t)), name };
  });
}

function rowShape(
  fp: Footprint, g: AcrossPart, a: Vec2, ux: number, uy: number, flip?: boolean,
  frameFlipped?: boolean,
): ResistorShape {
  // toward the live throw, router's side was chosen in flat units so correct for a mirrored frame
  const fs = frameFlipped ? -1 : 1;
  const across = acrossRun({ x: ux, y: uy }, flip);
  const px = across.x * fs, py = across.y * fs;
  // common on the near edge, throws a pitch either side on the far edge. Only one gets a land
  const names = g.names;
  const p0 = g.pad;
  const common = a;
  // throws sit rowSep from the common, the far cut end is a neck further back
  const row = { x: a.x + ux * g.rowSep, y: a.y + uy * g.rowSep };
  const live = { x: row.x + px * g.pitch, y: row.y + py * g.pitch };
  const idle = { x: row.x - px * g.pitch, y: row.y - py * g.pitch };
  // The housing spans both rows, centred between them.
  const cx = (a.x + row.x) / 2, cy = (a.y + row.y) / 2;
  // across the rail out to the throw centres, so each terminal half overlaps a housing corner
  const bodyL = 2 * g.pitch;
  // along the rail, edge to edge between the pad rows so each terminal half overhangs
  const bodyW = g.rowSep;
  // A pad at its own size: `w` across the part's long axis, `h` along the rail.
  const pad = (c: Vec2, size: Box = p0): { a: Vec2; b: Vec2; width: number } => {
    const half = size.h / 2;
    return {
      a: { x: c.x - ux * half, y: c.y - uy * half },
      b: { x: c.x + ux * half, y: c.y + uy * half },
      width: size.w,
    };
  };
  // The mounting holes, on the body's own centre line. Drawn, never cut.
  const pegs = holes(fp).map((h) => {
    const at = padAt(h);
    return {
      c: { x: cx + ux * at.x + px * at.y, y: cy + uy * at.x + py * at.y },
      r: (h.drill!.diameter * MM_PER_INCH) / 2,
    };
  });
  return {
    leads: rowLeads(fp, names, a, ux, uy, px, py, pad, flip, frameFlipped) ?? [
      { ...pad(idle), name: names.idle },
      { ...pad(common), name: names.common },
      { ...pad(live), name: names.live },
    ],
    body: {
      x: cx - bodyL / 2, y: cy - bodyW / 2, w: bodyL, h: bodyW,
      angle: (Math.atan2(py, px) * 180) / Math.PI, cx, cy,
    },
    ...(pegs.length ? { holes: pegs } : {}),
  };
}

/** 1206 chip resistor on its break. */
export function resistorShape(a: Vec2, b: Vec2, frameFlipped?: boolean): ResistorShape | null {
  return partShape(R_1206, a, b, undefined, frameFlipped);
}

/** SPDT slide switch on its break. */
export function switchShape(a: Vec2, b: Vec2, flip?: boolean, frameFlipped?: boolean): ResistorShape | null {
  return partShape(SW_SPDT, a, b, flip, frameFlipped);
}

/** One placed part drawn like a PCB tool, via partSvg. This file only owns placement. */
function partMarks(fp: Footprint, sh: ResistorShape, designator: string): string[] {
  return partSvg(fp, sh, designator);
}

/** A library part on a break: component id and the two cut ends. Id so it doesn't go stale on regen. */
export interface PlacedPartMark {
  component: string;
  a: Vec2;
  b: Vec2;
  flip?: boolean;
}

/** partShape for a placed part, or null if its component isn't in the library. */
function partShapeOf(r: PlacedPartMark, T: (p: Vec2) => Vec2): ResistorShape | null {
  const fp = footprintById(r.component);
  // T flips Y, so pass the orientation in
  return fp ? partShape(fp, T(r.a), T(r.b), r.flip, frameMirrored(T)) : null;
}

/** A part to draw: footprint, component id, and the break. */
interface DrawnPart {
  component: string;
  fp: Footprint;
  a: Vec2;
  b: Vec2;
  flip?: boolean;
}

/** All parts a cut file draws, in fixed order so designators match. Unknown parts dropped here. */
function drawnParts(
  resistors: { a: Vec2; b: Vec2 }[],
  switches: { a: Vec2; b: Vec2; flip?: boolean }[],
  parts: PlacedPartMark[],
  leds: LedPads[] = [],
): DrawnPart[] {
  return [
    ...resistors.map((r) => ({ component: "R_1206", fp: R_1206, a: r.a, b: r.b })),
    ...switches.map((s) => ({ component: "SW_SPDT", fp: SW_SPDT, a: s.a, b: s.b, flip: s.flip })),
    ...parts.flatMap((p) => {
      const fp = footprintById(p.component);
      return fp ? [{ component: p.component, fp, a: p.a, b: p.b, flip: p.flip }] : [];
    }),
    // LEDs last, same order as the canvas so designators match. Unseated LEDs dropped.
    ...leds.flatMap((l) => {
      const id = l.component ?? DEFAULT_LED;
      const fp = footprintById(id);
      if (!fp || unplaced(l.pwr) || unplaced(l.gnd)) return [];
      // anode (pad 1) at the PWR end
      return [{ component: id, fp, a: l.pwr, b: l.gnd }];
    }),
  ];
}

/** Parts layer. Designators go only to parts that get a shape, so numbering doesn't skip. */
function partsLayer(drawn: DrawnPart[], T: (p: Vec2) => Vec2): string[] {
  const placed: { d: DrawnPart; sh: ResistorShape }[] = [];
  for (const d of drawn) {
    const sh = partShape(d.fp, T(d.a), T(d.b), d.flip);
    if (sh) placed.push({ d, sh });
  }
  const names = designators(placed.map((p) => p.d));
  return placed.flatMap((p, i) => partMarks(p.d.fp, p.sh, names[i] ?? ""));
}

/** Filename suffix naming the mirror axis, since mirrored and straight files look alike on disk. */
function mirrorSuffix(m: Mirror): string {
  if (!m.x && !m.y) return "";
  return `-mirrored-${m.x ? "x" : ""}${m.y ? "y" : ""}`;
}

const fmt = (n: number): string => (Number.isFinite(n) ? String(Math.round(n * 1000) / 1000) : "0");

// ---- carrier frame ----------------------------------------------------------

export interface CopperCarrierExport {
  filename: string;
  svg: string;
  /** Traces held in the frame, and tabs to snip after sticking down. */
  counts: { traces: number; tabs: number };
  /** Tabs that had to cross another trace to reach a wall. They short the traces, so reported. */
  crossingTabs: number;
  /** Tabs forced onto a pad because the run had nowhere else to grip. Counted, they're snipped at the pad. */
  padTabs: number;
  /** Tabs whose path crosses a pad or terminal. Only the fallback makes these, so counted and shown. */
  componentTabs: number;
  /** Tab centrelines in sheet coords, for the preview. */
  tabPaths: Vec2[][];
  /** Fragments that didn't close into a loop. Should be zero, they cut but bound nothing. */
  unclosedCuts: number;
  /** Frame window and outer edge in sheet coords. */
  frame: { window: Win; outer: Win };
  widthMm: number;
  /** Narrowest copper in the file in mm. See CopperSvgExport.narrowestMm. */
  narrowestMm: number;
  /** Reads widthMm only. See CopperSvgExport.tooNarrow. */
  tooNarrow: boolean;
}

/**
 * Carrier cut file: one copper piece with a frame and every trace tabbed to it. Fragments are
 * stitched into an outer rectangle and one inner loop, filled evenodd, so no trace comes free alone.
 */
export function buildCopperCarrierExport(
  fold: FoldFile,
  traces: Trace2D[],
  tapeW: number,
  baseName = "kiri",
  /** Pads and battery terminals in flat coords, kept clear of tabs. */
  keepOff: Vec2[] = [],
  mirror: Mirror = NO_MIRROR,
  sheetMm?: number,
  /** LEDs. Runs narrow between their legs as in the strips file, or the carrier shorts the nets. */
  pads: LedPads[] = [],
  /** Resistor positions over PWR run breaks, drawn only */
  resistors: { a: Vec2; b: Vec2 }[] = [],
  /** Switch positions over breaks, drawn only */
  switches: { a: Vec2; b: Vec2; flip?: boolean }[] = [],
  /** Library parts over breaks by component id, drawn only */
  parts: PlacedPartMark[] = [],
): CopperCarrierExport {
  const { w, h, window: win, T, scale } = sheetFrame(fold, mirror, sheetMm);
  // work in sheet mm, so convert the tape width first
  const tape = tapeW * scale;
  const runs = traces.filter((t) => t.pts.length >= 2);

  // geometry first, cuts are clipped against the copper before writing
  const cuts: { pts: Vec2[]; closed: boolean; self?: Vec2[][] }[] = [];
  // The frame's outer edge: a plain closed rectangle, cut all the way round.
  const ox0 = win.x0 - FRAME_BUFFER, oy0 = win.y0 - FRAME_BUFFER;
  const ox1 = win.x1 + FRAME_BUFFER, oy1 = win.y1 + FRAME_BUFFER;
  cuts.push({
    pts: [
      { x: ox0, y: oy0 }, { x: ox1, y: oy0 }, { x: ox1, y: oy1 }, { x: ox0, y: oy1 },
    ],
    closed: true,
  });

  // Per trace: outline opened at the tab plus its sides. Densified, then anchors and walls tried nearest first.
  const rings = runs.map((t) => ({
    net: t.net,
    // pass `tape` (mm) so the carrier narrows by the same weeding rule as the strips file
    ring: densify(stripOutline(t, tapeW, pads, tape).map(T), tape),
  }));
  // anchor tabs on the run body, off pads and battery terminals
  const avoid = keepOff.map(T);
  const gaps: { side: Side; from: number; to: number }[] = [];
  let tabs = 0;
  let crossingTabs = 0;
  let padTabs = 0;
  let componentTabs = 0;
  const tabPaths: Vec2[][] = [];
  /** All tabs placed so far, to avoid them and their walls. */
  const chosen: { side: Side; path: Vec2[] }[] = [];
  const quads: Vec2[][] = [];
  /** Built tabs, held until all quads exist since redundancy depends on the rest. */
  /** Held per ring: two tabs make two arcs of the same ring, emitted once. */
  const held: {
    ring: Vec2[];
    tabs: { index: number; quad: Vec2[]; s1: Vec2[]; s2: Vec2[]; side: Side; q1: Vec2; q2: Vec2 }[];
  }[] = [];
  rings.forEach(({ net, ring }, ri) => {
    if (ring.length < 3) return;
    // only the other net's runs block a tab, same-net runs overlap by design
    const others = rings.filter((r, i) => i !== ri && r.net !== net).map((r) => r.ring);
    // tabs this run earns by perimeter, kept modest since each is snipped by hand
    let perimeter = 0;
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i]!, b = ring[(i + 1) % ring.length]!;
      perimeter += Math.hypot(b.x - a.x, b.y - a.y);
    }
    const want = Math.max(1, Math.min(MAX_TABS_PER_RUN, 1 + Math.floor(perimeter / TAB_EVERY_MM)));

    // add placed tabs to the avoid list so the next lands elsewhere
    const picks: { index: number; side: Side; path: Vec2[] }[] = [];
    const taken = [...avoid];
    for (let t = 0; t < want; t++) {
      const choice = pickTab(ring, others, win, tape, taken, chosen);
      if (!choice) break;
      // first tab is taken as is, extras only if clean
      if (t > 0 && (!choice.clear || choice.onComponent || choice.overComponent)) break;
      if (!choice.clear) crossingTabs++;
      if (choice.onComponent) padTabs++;
      if (choice.overComponent) componentTabs++;
      tabPaths.push(choice.path);
      taken.push(ring[choice.index]!);
      picks.push({ index: choice.index, side: choice.side, path: choice.path });
      // every tab on the sheet, they all share the four walls
      chosen.push({ side: choice.side, path: choice.path });
    }
    if (!picks.length) return;

    // cut all openings at once and land each tab on its own points
    const { openings } = openAtMany(ring, picks.map((p) => p.index), tape);
    const mine: { index: number; quad: Vec2[]; s1: Vec2[]; s2: Vec2[]; side: Side; q1: Vec2; q2: Vec2 }[] = [];
    picks.forEach((p, k) => buildTab(p, openings[k] ?? null, mine));
    held.push({ ring, tabs: mine });
    tabs += mine.length;
  });

  /** One tab's sides, from its opening out to the wall. */
  function buildTab(
    choice: { index: number; side: Side; path: Vec2[] },
    opening: { from: Vec2; to: Vec2 } | null,
    into: { index: number; quad: Vec2[]; s1: Vec2[]; s2: Vec2[]; side: Side; q1: Vec2; q2: Vec2 }[],
  ): void {
    const { index, side } = choice;
    // tab sides are the centreline offset both ways, so bent tabs keep their width
    const s1 = offsetSide(choice.path, choice.path.map(() => tape / 2));
    const s2 = offsetSide(choice.path, choice.path.map(() => -tape / 2));
    // land tab sides exactly on the outline's ends so the cut stays continuous
    if (opening) {
      const a = opening.to, b = opening.from;
      const gap = (p: Vec2, q: Vec2): number => Math.hypot(p.x - q.x, p.y - q.y);
      const straight = gap(s1[0]!, a) + gap(s2[0]!, b) <= gap(s1[0]!, b) + gap(s2[0]!, a);
      s1[0] = straight ? a : b;
      s2[0] = straight ? b : a;
    }
    const q1 = onWindow(s1[s1.length - 1]!, side, win);
    const q2 = onWindow(s2[s2.length - 1]!, side, win);
    s1[s1.length - 1] = q1;
    s2[s2.length - 1] = q2;
    const quad = [...s1, ...s2.slice().reverse()];
    quads.push(quad);
    into.push({ index, quad, s1, s2, side, q1, q2 });
  }
    // clip against other runs and tab quads

  // Every piece of copper inside the window: the runs and the tabs holding them.
  const solid = [...rings.map((r) => r.ring), ...quads];

  // a tab buried in same-net copper clips away, so leave its ring unopened or the run comes free
  for (const h of held) {
    // keep tabs that survive clipping, a buried one must not open the ring
    const live = h.tabs.filter((t) => {
      const sides = [t.s1, t.s2].map((pts) =>
        clipOutside({ pts, closed: false, self: [h.ring, t.quad] }, solid),
      );
      return !sides.every((f) => f.length === 0);
    });
    if (!live.length) {
      cuts.push({ pts: h.ring, closed: true, self: [h.ring, ...h.tabs.map((t) => t.quad)] });
      continue;
    }
    for (const t of live) {
      // skip the ring and quad this side bounds, they'd delete it
      cuts.push(
        { pts: t.s1, closed: false, self: [h.ring, t.quad] },
        { pts: t.s2, closed: false, self: [h.ring, t.quad] },
      );
      // break the window edge across the tab or it gets cut off the frame
      const [from, to] = alongSide(t.side, t.q1, t.q2);
      gaps.push({ side: t.side, from, to });
    }
    // open the ring once for all its live tabs
    const selves = [h.ring, ...live.map((t) => t.quad)];
    for (const arc of openAtMany(h.ring, live.map((t) => t.index), tape).arcs) {
      if (arc.length >= 2) cuts.push({ pts: arc, closed: false, self: selves });
    }
  }

  // The window edge, cut in the spans between tabs.
  for (const side of SIDES) {
    for (const seg of sideSpans(side, win, gaps.filter((g) => g.side === side))) {
      cuts.push({ pts: seg, closed: false });
    }
  }

  // drop cut buried in copper, so overlapping same-net runs get one outer boundary
  const drawn = cuts.flatMap((c) => clipOutside(c, solid));

  // stitch fragments into outer rectangle and inner loop, filled evenodd as solid copper
  const preClosed = drawn.filter((d) => d.closed).map((d) => d.pts);
  // tight pass, then 0.1 tape width for near-tangent grazes. Wider gaps stay open and counted
  const tight = stitchLoops(drawn.filter((d) => !d.closed).map((d) => d.pts), 1e-6);
  const closing = stitchLoops(tight.open, tape * 0.1);
  const stitched = { loops: [...tight.loops, ...closing.loops], open: closing.open };
  // idle-throw windows added as closed loops, clipping would delete them. evenodd makes them holes
  const windows = [
    ...switches.map((w) => switchShape(T(w.a), T(w.b), w.flip)?.notch),
    ...parts.map((w) => partShapeOf(w, T)?.notch),
  ].filter((n): n is Vec2[] => !!n && n.length >= 3);
  const loops = [...preClosed, ...stitched.loops, ...windows];
  const cutLayer =
    `  <g id="carrier" fill="${CARRIER_FILL}" stroke="none" fill-rule="evenodd">\n    ` +
    `<path d="${loops.map(ringPath).join(" ")}" />` +
    `\n  </g>` +
    // unclosed cuts still drawn as lines and counted
    (stitched.open.length
      ? `\n  <g id="carrier-unclosed" fill="none" stroke="#000000" stroke-width="0.25">\n    ` +
        stitched.open.map((o) => `<path d="${openPath(o)}" />`).join("\n    ") +
        `\n  </g>`
      : "");
  // annotation over the filled carrier so it isn't buried
  const body =
    cutLayer + "\n" + annotationLayer(traces, pads, resistors, switches, tapeW, scale, T, parts);

  return {
    filename: `${baseName}-copper-carrier${mirrorSuffix(mirror)}.svg`,
    svg:
      `<svg xmlns="http://www.w3.org/2000/svg" width="${fmt(w)}mm" height="${fmt(h)}mm" ` +
      `viewBox="0 0 ${fmt(w)} ${fmt(h)}">\n${body}\n</svg>\n`,
    counts: { traces: runs.length, tabs },
    crossingTabs,
    padTabs,
    componentTabs,
    tabPaths,
    unclosedCuts: stitched.open.length,
    frame: { window: win, outer: { x0: ox0, y0: oy0, x1: ox1, y1: oy1 } },
    widthMm: tape,
    narrowestMm: narrowestMmOf(traces, tapeW, pads, scale, tape),
    tooNarrow: tape < MIN_CUTTABLE_MM,
  };
}

type Side = "left" | "right" | "top" | "bottom";
const SIDES: Side[] = ["left", "right", "top", "bottom"];
export type Win = { x0: number; y0: number; x1: number; y1: number };

/** Add points along each edge about `step` apart so tabs can anchor between corners. */
function densify(ring: Vec2[], step: number): Vec2[] {
  if (ring.length < 2 || step <= 0) return ring;
  const out: Vec2[] = [];
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!, b = ring[(i + 1) % ring.length]!;
    out.push(a);
    const n = Math.floor(len(sub(b, a)) / step);
    for (let k = 1; k < n; k++) {
      const u = k / n;
      out.push({ x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u });
    }
  }
  return out;
}

/** Tab anchor and path to a wall with one bend at most. Shortest fallback counts in crossingTabs */
function pickTab(
  ring: Vec2[],
  others: Vec2[][],
  win: Win,
  tapeW: number,
  avoid: Vec2[],
  /** Tabs already placed. Crowded walls cost more and tabs on top of placed ones are skipped if possible. */
  placed: { side: Side; path: Vec2[] }[] = [],
): {
  index: number;
  side: Side;
  path: Vec2[];
  clear: boolean;
  onComponent: boolean;
  overComponent: boolean;
} | null {
  /** Whether a ring point is too close to a pad or terminal to tab onto. */
  const onComponent = (p: Vec2): boolean =>
    avoid.some((q) => Math.hypot(p.x - q.x, p.y - q.y) < tapeW * PAD_CLEAR);
  // nine offsets do as well as twenty-four
  const SIDE_STEPS = [0, 1.5, -1.5, 3, -3, 5, -5, 8, -8];
  const candidates: { index: number; side: Side; step: number; reach: number }[] = [];
  ring.forEach((p, i) => {
    if (onComponent(p)) return; // a pad or a terminal: grip the trace elsewhere
    const dist: [Side, number][] = [
      ["left", p.x - win.x0], ["right", win.x1 - p.x],
      ["top", p.y - win.y0], ["bottom", win.y1 - p.y],
    ];
    for (const [side, d] of dist) {
      if (d < 0) continue; // already outside that wall
      for (const step of SIDE_STEPS) {
        candidates.push({ index: i, side, step, reach: d + Math.abs(step) * tapeW });
      }
    }
  });
  let forcedOntoComponent = false;
  if (!candidates.length) {
    // whole run sits on components, so retry without the exclusion and flag it
    forcedOntoComponent = true;
    ring.forEach((p, i) => {
      const dist: [Side, number][] = [
        ["left", p.x - win.x0], ["right", win.x1 - p.x],
        ["top", p.y - win.y0], ["bottom", win.y1 - p.y],
      ];
      for (const [side, d] of dist) {
        if (d < 0) continue;
        for (const step of SIDE_STEPS) {
          candidates.push({ index: i, side, step, reach: d + Math.abs(step) * tapeW });
        }
      }
    });
  }
  // charge for crowded walls in tape widths, enough to shift a tab to another wall
  const crowd = (side: Side): number => placed.filter((q) => q.side === side).length;
  candidates.sort(
    (a, b) =>
      a.reach + crowd(a.side) * tapeW * CROWD_TOLL - (b.reach + crowd(b.side) * tapeW * CROWD_TOLL) ||
      a.index - b.index,
  );

  let fallback: { index: number; side: Side; path: Vec2[]; over: boolean } | null = null;
  /** Shortest candidate over a part, used only if every candidate is. */
  let overFallback: { index: number; side: Side; path: Vec2[]; over: boolean } | null = null;
  /** Clear of copper and parts but on a placed tab. Better than going over a part. */
  let crowded: { index: number; side: Side; path: Vec2[] } | null = null;
  for (const c of candidates) {
    const a = ring[c.index]!;
    const across = perpTo(c.side);
    const bend = c.step === 0
      ? null
      : { x: a.x + across.x * c.step * tapeW, y: a.y + across.y * c.step * tapeW };
    const end = onWindow(bend ?? a, c.side, win);
    const path = bend ? [a, bend, end] : [a, end];
    // the whole tab path must stay off pads and terminals
    const overComponent = avoid.some((q) => {
      for (let k = 1; k < path.length; k++) {
        if (ptSegDist(q, path[k - 1]!, path[k]!) < tapeW * PAD_CLEAR) return true;
      }
      return false;
    });
    if (overComponent) {
      // keep the shortest as a fallback, a tab over a part beats a loose trace
      if (!overFallback) overFallback = { index: c.index, side: c.side, path, over: true };
      continue;
    }
    if (!fallback) fallback = { index: c.index, side: c.side, path, over: false };
    const blocked = others.some((o) => {
      for (let k = 1; k < path.length; k++) {
        if (segNearRing(path[k - 1]!, path[k]!, o, tapeW)) return true;
      }
      return false;
    });
    if (!blocked) {
      // skip tabs on or exactly a tape from a placed tab, they'd share cuts
      const onAnother = placed.some((q) => {
        for (let k = 1; k < path.length; k++) {
          for (let j = 1; j < q.path.length; j++) {
            if (segSegDist(path[k - 1]!, path[k]!, q.path[j - 1]!, q.path[j]!) < tapeW * (1 + 1e-6)) return true;
          }
        }
        return false;
      });
      if (onAnother) {
        if (!crowded) crowded = { index: c.index, side: c.side, path };
        continue;
      }
      return {
        index: c.index, side: c.side, path,
        clear: true, onComponent: forcedOntoComponent, overComponent: false,
      };
    }
  }
  if (crowded) {
    return {
      index: crowded.index, side: crowded.side, path: crowded.path,
      clear: true, onComponent: forcedOntoComponent, overComponent: false,
    };
  }
  fallback ??= overFallback;
  return fallback
    ? {
        index: fallback.index, side: fallback.side, path: fallback.path,
        clear: false, onComponent: forcedOntoComponent, overComponent: fallback.over,
      }
    : null;
}

/** Whether tab segment a-q comes within a tape width of any edge of `ring`. */
function segNearRing(a: Vec2, q: Vec2, ring: Vec2[], tapeW: number): boolean {
  for (let i = 0; i < ring.length; i++) {
    const c = ring[i]!, d = ring[(i + 1) % ring.length]!;
    if (segsIntersect(a, q, c, d)) return true;
    if (segSegDist(a, q, c, d) < tapeW) return true;
  }
  return false;
}

function segsIntersect(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const cr = (p: Vec2, q: Vec2, r: Vec2): number => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  const d1 = cr(a, b, c), d2 = cr(a, b, d), d3 = cr(c, d, a), d4 = cr(c, d, b);
  return ((d1 > 0) !== (d2 > 0)) && ((d3 > 0) !== (d4 > 0));
}

function segSegDist(a: Vec2, b: Vec2, c: Vec2, d: Vec2): number {
  return Math.min(ptSegDist(a, c, d), ptSegDist(b, c, d), ptSegDist(c, a, b), ptSegDist(d, a, b));
}

function ptSegDist(p: Vec2, a: Vec2, b: Vec2): number {
  const ab = sub(b, a);
  const L2 = ab.x * ab.x + ab.y * ab.y;
  const t = L2 < 1e-18 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * ab.x + (p.y - a.y) * ab.y) / L2));
  return len(sub(p, { x: a.x + ab.x * t, y: a.y + ab.y * t }));
}

/** Unit vector across a tab heading to `side`. */
function perpTo(side: Side): Vec2 {
  return side === "left" || side === "right" ? { x: 0, y: 1 } : { x: 1, y: 0 };
}

/** `p` projected onto the given window edge. */
function onWindow(p: Vec2, side: Side, win: Win): Vec2 {
  switch (side) {
    case "left": return { x: win.x0, y: p.y };
    case "right": return { x: win.x1, y: p.y };
    case "top": return { x: p.x, y: win.y0 };
    default: return { x: p.x, y: win.y1 };
  }
}

/** Tab feet as positions along the edge, low first. */
function alongSide(side: Side, a: Vec2, b: Vec2): [number, number] {
  const va = side === "left" || side === "right" ? a.y : a.x;
  const vb = side === "left" || side === "right" ? b.y : b.x;
  return va <= vb ? [va, vb] : [vb, va];
}

/** Window edge split into cut spans, skipping tab footprints. */
function sideSpans(side: Side, win: Win, gaps: { from: number; to: number }[]): Vec2[][] {
  const vertical = side === "left" || side === "right";
  const lo = vertical ? win.y0 : win.x0;
  const hi = vertical ? win.y1 : win.x1;
  const fixed = side === "left" ? win.x0 : side === "right" ? win.x1 : side === "top" ? win.y0 : win.y1;
  const at = (v: number): Vec2 => (vertical ? { x: fixed, y: v } : { x: v, y: fixed });

  const sorted = [...gaps].sort((a, b) => a.from - b.from);
  const out: Vec2[][] = [];
  let cursor = lo;
  for (const g of sorted) {
    const from = Math.max(lo, Math.min(hi, g.from));
    const to = Math.max(lo, Math.min(hi, g.to));
    if (from > cursor + 1e-9) out.push([at(cursor), at(from)]);
    cursor = Math.max(cursor, to);
  }
  if (hi > cursor + 1e-9) out.push([at(cursor), at(hi)]);
  return out;
}

function rectPath(x0: number, y0: number, x1: number, y1: number): string {
  return `M ${fmt(x0)} ${fmt(y0)} L ${fmt(x1)} ${fmt(y0)} L ${fmt(x1)} ${fmt(y1)} L ${fmt(x0)} ${fmt(y1)} Z`;
}

function openPath(pts: Vec2[]): string {
  return "M " + pts.map((p, i) => (i === 0 ? "" : "L ") + `${fmt(p.x)} ${fmt(p.y)}`).join(" ");
}
