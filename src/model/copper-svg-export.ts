/** Copper tape cut file: runs as filled outlines grouped per net, framed like buildFkldSvgExport. */
import type { FoldFile } from "./fold-file.js";
import type { Vec2 } from "./electronics.js";
import type { Trace2D } from "./electronics-routing.js";

const MARGIN = 8; // mm, must match the FKLD SVG export

/** Carrier frame border width outside the pattern window. */
const FRAME_BUFFER = 5;

/** Tab width. Thin enough to snip, wide enough to survive handling. */
const TAB_W = 1;

/** Narrowest cuttable strip in mm, only reported so the preview stays registered */
const MIN_CUTTABLE_MM = 1.5;

/** Cut colours, one per net so the cutter treats each as a layer. */
const PWR_FILL = "#ff0000";
const GND_FILL = "#222222";

export interface CopperSvgExport {
  filename: string;
  svg: string;
  /** Strips per net to peel and lay. */
  counts: { pwr: number; gnd: number };
  /** Strip width in mm (the SVG's units). */
  widthMm: number;
  /** Strips are too narrow to cut. Flat patterns have no fixed scale, so this can happen. */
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
}

/** Sheet frame computed the same way as buildFkldSvgExport, so layers register. */
export function sheetFrame(fold: FoldFile): SheetFrame {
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
  const w = maxX - minX + 2 * MARGIN;
  const h = maxY - minY + 2 * MARGIN;
  // positive origin plus margin, Y flipped (no left/right mirror)
  return {
    w,
    h,
    window: { x0: MARGIN, y0: MARGIN, x1: w - MARGIN, y1: h - MARGIN },
    T: (p: Vec2): Vec2 => ({ x: p.x - minX + MARGIN, y: maxY - p.y + MARGIN }),
  };
}

export function buildCopperSvgExport(
  fold: FoldFile,
  traces: Trace2D[],
  tapeW: number,
  baseName = "kiri",
): CopperSvgExport {
  const { w, h, T } = sheetFrame(fold);

  const layer = (net: "pwr" | "gnd"): { body: string; count: number } => {
    const runs = traces.filter((t) => t.net === net && t.pts.length >= 2);
    const paths: string[] = [];
    for (const t of runs) {
      const ring = outlineStrip(t.pts, tapeW);
      if (ring.length < 3) continue;
      paths.push(`<path d="${ringPath(ring.map(T))}" />`);
    }
    return { body: paths.join("\n    "), count: paths.length };
  };

  const pwr = layer("pwr");
  const gnd = layer("gnd");
  const body =
    `  <g id="pwr" fill="${PWR_FILL}" stroke="none" fill-rule="nonzero">\n    ${pwr.body}\n  </g>\n` +
    `  <g id="gnd" fill="${GND_FILL}" stroke="none" fill-rule="nonzero">\n    ${gnd.body}\n  </g>`;

  return {
    widthMm: tapeW,
    tooNarrow: tapeW < MIN_CUTTABLE_MM,
    filename: `${baseName}-copper.svg`,
    svg:
      `<svg xmlns="http://www.w3.org/2000/svg" width="${fmt(w)}mm" height="${fmt(h)}mm" ` +
      `viewBox="0 0 ${fmt(w)} ${fmt(h)}">\n${body}\n</svg>\n`,
    counts: { pwr: pwr.count, gnd: gnd.count },
  };
}

/** Closed outline of a tape strip along `pts`, with capped mitre corners. */
export function outlineStrip(pts: Vec2[], width: number): Vec2[] {
  const clean = dedupe(pts);
  if (clean.length < 2 || width <= 0) return [];
  const half = width / 2;
  const left = offsetSide(clean, half);
  const right = offsetSide(clean, -half);
  return [...left, ...right.reverse()];
}

/** Offset a polyline by signed `off`, mitred at joins. */
function offsetSide(pts: Vec2[], off: number): Vec2[] {
  const out: Vec2[] = [];
  const miterLimit = 2;
  for (let i = 0; i < pts.length; i++) {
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

const fmt = (n: number): string => (Number.isFinite(n) ? String(Math.round(n * 1000) / 1000) : "0");

// ---- carrier frame ----------------------------------------------------------

export interface CopperCarrierExport {
  filename: string;
  svg: string;
  /** Traces held in the frame, and tabs to snip after sticking down. */
  counts: { traces: number; tabs: number };
  widthMm: number;
  tooNarrow: boolean;
}

/** Carrier cut file: one copper frame with every trace tabbed to it, outlines open at tabs. */
export function buildCopperCarrierExport(
  fold: FoldFile,
  traces: Trace2D[],
  tapeW: number,
  baseName = "kiri",
): CopperCarrierExport {
  const { w, h, window: win, T } = sheetFrame(fold);
  const runs = traces.filter((t) => t.pts.length >= 2);

  const cuts: string[] = [];
  // The frame's outer edge: a plain closed rectangle, cut all the way round.
  const ox0 = win.x0 - FRAME_BUFFER, oy0 = win.y0 - FRAME_BUFFER;
  const ox1 = win.x1 + FRAME_BUFFER, oy1 = win.y1 + FRAME_BUFFER;
  cuts.push(rectPath(ox0, oy0, ox1, oy1));

  // per trace: outline opened at the tab, plus the tab's two sides
  const gaps: { side: Side; from: number; to: number }[] = [];
  let tabs = 0;
  for (const t of runs) {
    const ring = outlineStrip(t.pts, tapeW).map(T);
    if (ring.length < 3) continue;
    const anchor = nearestOnWindow(ring, win);
    if (!anchor) continue;
    const { index, side } = anchor;
    // open the ring at the tab vertex and record where the tab meets the window
    const open = ring.slice(index + 1).concat(ring.slice(0, index));
    if (open.length >= 2) cuts.push(openPath(open));
    const a = ring[index]!;
    const across = perpTo(side);
    const p1 = { x: a.x + across.x * (TAB_W / 2), y: a.y + across.y * (TAB_W / 2) };
    const p2 = { x: a.x - across.x * (TAB_W / 2), y: a.y - across.y * (TAB_W / 2) };
    const q1 = onWindow(p1, side, win);
    const q2 = onWindow(p2, side, win);
    cuts.push(openPath([p1, q1]), openPath([p2, q2]));
    // break the window edge across the tab or it gets cut off the frame
    const [from, to] = alongSide(side, q1, q2);
    gaps.push({ side, from, to });
    tabs++;
  }

  // The window edge, cut in the spans between tabs.
  for (const side of SIDES) {
    for (const seg of sideSpans(side, win, gaps.filter((g) => g.side === side))) {
      cuts.push(openPath(seg));
    }
  }

  const body =
    `  <g id="carrier" fill="none" stroke="#000000" stroke-width="0.25">\n    ` +
    cuts.map((d) => `<path d="${d}" />`).join("\n    ") +
    `\n  </g>`;

  return {
    filename: `${baseName}-copper-carrier.svg`,
    svg:
      `<svg xmlns="http://www.w3.org/2000/svg" width="${fmt(w)}mm" height="${fmt(h)}mm" ` +
      `viewBox="0 0 ${fmt(w)} ${fmt(h)}">\n${body}\n</svg>\n`,
    counts: { traces: runs.length, tabs },
    widthMm: tapeW,
    tooNarrow: tapeW < MIN_CUTTABLE_MM,
  };
}

type Side = "left" | "right" | "top" | "bottom";
const SIDES: Side[] = ["left", "right", "top", "bottom"];
type Win = { x0: number; y0: number; x1: number; y1: number };

/** Ring vertex nearest the window and which edge it's on, for the tab. */
function nearestOnWindow(ring: Vec2[], win: Win): { index: number; side: Side } | null {
  let best = Infinity, index = -1, side: Side = "left";
  ring.forEach((p, i) => {
    const d: [Side, number][] = [
      ["left", p.x - win.x0],
      ["right", win.x1 - p.x],
      ["top", p.y - win.y0],
      ["bottom", win.y1 - p.y],
    ];
    for (const [sd, dist] of d) {
      if (dist < best) { best = dist; index = i; side = sd; }
    }
  });
  return index < 0 ? null : { index, side };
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
