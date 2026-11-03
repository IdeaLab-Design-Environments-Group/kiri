/** Carrier tab placement: anchor, path to a wall, and breaking the window edge at tabs. */
import type { Vec2 } from "./electronics.js";

/** Tab anchor clearance from pads and terminals, in tape widths. Larger leaves short runs nothing to grip. */
const PAD_CLEAR = 1.0;

/** Extra cost in tape widths for reaching a wall that already has a tab. */
const CROWD_TOLL = 6;

const sub = (a: Vec2, b: Vec2): Vec2 => ({ x: a.x - b.x, y: a.y - b.y });
const len = (a: Vec2): number => Math.hypot(a.x, a.y);

export type Side = "left" | "right" | "top" | "bottom";
export const SIDES: Side[] = ["left", "right", "top", "bottom"];
export type Win = { x0: number; y0: number; x1: number; y1: number };

/** Add points along each edge about `step` apart so tabs can anchor between corners. */
export function densify(ring: Vec2[], step: number): Vec2[] {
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
export function pickTab(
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
  // crossing segments are at distance 0
  if (segsIntersect(a, b, c, d)) return 0;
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
export function onWindow(p: Vec2, side: Side, win: Win): Vec2 {
  switch (side) {
    case "left": return { x: win.x0, y: p.y };
    case "right": return { x: win.x1, y: p.y };
    case "top": return { x: p.x, y: win.y0 };
    default: return { x: p.x, y: win.y1 };
  }
}

/** Tab feet as positions along the edge, low first. */
export function alongSide(side: Side, a: Vec2, b: Vec2): [number, number] {
  const va = side === "left" || side === "right" ? a.y : a.x;
  const vb = side === "left" || side === "right" ? b.y : b.x;
  return va <= vb ? [va, vb] : [vb, va];
}

/** Window edge split into cut spans, skipping tab footprints. */
export function sideSpans(side: Side, win: Win, gaps: { from: number; to: number }[]): Vec2[][] {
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
