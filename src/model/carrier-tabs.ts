/** Carrier tab placement: anchor, path to a wall, opening the outline, breaking the window edge. */
import type { Vec2 } from "./electronics.js";

/** Tab anchor clearance from pads and terminals, in tape widths. Larger leaves short runs nothing to grip. */
const PAD_CLEAR = 1.0;

/** Extra cost in tape widths for reaching a wall that already has a tab. */
const CROWD_TOLL = 6;

/**
 * Tab density per detail level: one extra tab per `everyMm` of run perimeter, up to `max` per run.
 * More tabs hold long runs and corners down but cost cut length and snipping, so it's a user setting.
 */
export const TAB_DETAIL_LEVELS: readonly { everyMm: number; max: number }[] = [
  { everyMm: Infinity, max: 1 },
  { everyMm: 100, max: 2 },
  { everyMm: 60, max: 2 },
  { everyMm: 40, max: 3 },
  { everyMm: 25, max: 4 },
];

/** Default tab detail level, 1-based. */
export const DEFAULT_TAB_DETAIL = 3;

/** Tabs wanted for a run of this perimeter at a detail level (1-based, clamped). */
export function tabsWanted(perimeterMm: number, detail: number = DEFAULT_TAB_DETAIL): number {
  const level = Number.isFinite(detail) ? Math.round(detail) : DEFAULT_TAB_DETAIL;
  const i = Math.max(0, Math.min(TAB_DETAIL_LEVELS.length - 1, level - 1));
  const { everyMm, max } = TAB_DETAIL_LEVELS[i]!;
  return Math.max(1, Math.min(max, 1 + Math.floor(perimeterMm / everyMm)));
}

const sub = (a: Vec2, b: Vec2): Vec2 => ({ x: a.x - b.x, y: a.y - b.y });
const len = (a: Vec2): number => Math.hypot(a.x, a.y);

export type Side = "left" | "right" | "top" | "bottom";
export const SIDES: Side[] = ["left", "right", "top", "bottom"];
export type Win = { x0: number; y0: number; x1: number; y1: number };

/** The window's two short walls, so a tab to them runs along the sheet's long axis. */
export function longAxisWalls(win: Win): Side[] {
  return win.x1 - win.x0 >= win.y1 - win.y0 ? ["left", "right"] : ["top", "bottom"];
}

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
  /** Part pads a tab should avoid gripping. Softer than `avoid`, a clear tab here beats crossing a net. */
  noGrip: Vec2[] = [],
  /** Other runs on this run's net, which anchors avoid where possible. */
  mates: Vec2[][] = [],
  /** Walls a tab may reach, and whether it may bend once. */
  route: { walls?: Side[]; bend?: boolean } = {},
): {
  index: number;
  side: Side;
  path: Vec2[];
  clear: boolean;
  onComponent: boolean;
  overComponent: boolean;
  /** Clear of copper and parts but on a placed tab: the two merge and get snipped as one. */
  onTab: boolean;
} | null {
  /** Whether a ring point is too close to a pad or terminal to tab onto. */
  const onComponent = (p: Vec2): boolean =>
    avoid.some((q) => Math.hypot(p.x - q.x, p.y - q.y) < tapeW * PAD_CLEAR);
  const onPart = (p: Vec2): boolean => noGrip.some((q) => Math.hypot(p.x - q.x, p.y - q.y) < tapeW * PAD_CLEAR);
  // nine offsets do as well as twenty-four
  const SIDE_STEPS = route.bend === false ? [0] : [0, 1.5, -1.5, 3, -3, 5, -5, 8, -8];
  const walls = route.walls ?? SIDES;
  const candidates: { index: number; side: Side; step: number; reach: number }[] = [];
  /** All anchor, wall and sideways-step combos, minus anchors `skip` rejects. */
  const gather = (skip: (p: Vec2) => boolean): void => ring.forEach((p, i) => {
    if (skip(p)) return;
    const dist: [Side, number][] = [
      ["left", p.x - win.x0], ["right", win.x1 - p.x],
      ["top", p.y - win.y0], ["bottom", win.y1 - p.y],
    ];
    for (const [side, d] of dist) {
      if (d < 0 || !walls.includes(side)) continue; // already outside that wall, or not one we may use
      for (const step of SIDE_STEPS) {
        candidates.push({ index: i, side, step, reach: d + Math.abs(step) * tapeW });
      }
    }
  });
  /** Where this run meets its own net. A tab here gets clipped by the other run and leaves the outline open. */
  const inJunction = (p: Vec2): boolean =>
    mates.some((m) => pointInRing(p, m) || m.some((q, k) => ptSegDist(p, q, m[(k + 1) % m.length]!) < tapeW));
  gather((p) => onComponent(p) || inJunction(p)); // a pad or a terminal: grip the trace elsewhere
  if (!candidates.length) gather(onComponent); // nowhere else to grip: a junction it is
  let forcedOntoComponent = false;
  if (!candidates.length) {
    // whole run sits on components, so retry without the exclusion and flag it
    forcedOntoComponent = true;
    gather(() => false);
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
  /** Clear, but gripping a part's pad. Still better than crossing the other net. */
  let gripping: { index: number; side: Side; path: Vec2[] } | null = null;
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
    // Nor back across its own run: a tab heading inward lies on its own copper and its sides cut through it.
    if (path.some((_, k) => k > 0 && crossesRing(path[k - 1]!, path[k]!, ring, c.index))) continue;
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
      if (onPart(a)) {
        if (!gripping) gripping = { index: c.index, side: c.side, path };
        continue;
      }
      return {
        index: c.index, side: c.side, path,
        clear: true, onComponent: forcedOntoComponent, overComponent: false, onTab: false,
      };
    }
  }
  if (crowded) {
    return {
      index: crowded.index, side: crowded.side, path: crowded.path,
      clear: true, onComponent: forcedOntoComponent, overComponent: false, onTab: true,
    };
  }
  if (gripping) {
    return { index: gripping.index, side: gripping.side, path: gripping.path, clear: true, onComponent: true, overComponent: false, onTab: false };
  }
  fallback ??= overFallback;
  return fallback
    ? {
        index: fallback.index, side: fallback.side, path: fallback.path,
        clear: false, onComponent: forcedOntoComponent, overComponent: fallback.over, onTab: false,
      }
    : null;
}

/** Union-find root per run, where `joined(i, j)` means the two are the same copper. */
export function piecesOf(n: number, joined: (i: number, j: number) => boolean): number[] {
  const up = Array.from({ length: n }, (_, i) => i);
  const root = (i: number): number => (up[i] === i ? i : (up[i] = root(up[i]!)));
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) if (joined(i, j)) up[root(i)] = root(j);
  return up.map((_, i) => root(i));
}

/** Tab score: 0 clean, then on a part or tab, over a part, across a trace, 4 for no tab. */
export function tabBadness(c: ReturnType<typeof pickTab>): number {
  if (!c) return 4;
  return !c.clear ? 3 : c.overComponent ? 2 : c.onComponent || c.onTab ? 1 : 0;
}

/** Whether two runs' strips overlap, i.e. a centreline comes within a tape width of the other. */
export function stripsMeet(a: Vec2[], b: Vec2[], tapeW: number): boolean {
  for (let i = 1; i < a.length; i++) {
    for (let j = 1; j < b.length; j++) if (segSegDist(a[i - 1]!, a[i]!, b[j - 1]!, b[j]!) < tapeW) return true;
  }
  return false;
}

/** Whether a-q crosses an edge of `ring`, skipping the two edges at its start vertex `from`. */
function crossesRing(a: Vec2, q: Vec2, ring: Vec2[], from: number): boolean {
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    if (i === from || (i + 1) % n === from) continue;
    if (segsIntersect(a, q, ring[i]!, ring[(i + 1) % n]!)) return true;
  }
  return false;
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

function pointInRing(p: Vec2, ring: Vec2[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i]!, b = ring[j]!;
    if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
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
