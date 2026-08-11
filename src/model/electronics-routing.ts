/**
 * Copper tape router: a 2-opted tour past every LED, PWR and GND on its two banks, two strips total.
 * Never over an LED body, crossings reduced but not eliminated where the tour meets a hinge end-on.
 */
import {
  type Battery,
  type Circuit,
  type FlatFace,
  type GapEdge,
  type Vec2,
  dist2,
  gapForLed,
  pointInFace,
} from "./electronics.js";

/** One strip of copper tape: centreline and net */
export interface Trace2D {
  pts: Vec2[];
  net: "pwr" | "gnd";
}

/** An LED's two pads per net, aligned with circuit.leds */
export interface PadPair {
  pwr: Vec2;
  gnd: Vec2;
}

export interface RoutedCircuit {
  traces: Trace2D[];
  /** Aligned with circuit.leds, unroutable ones get zeroed pads */
  pads: PadPair[];
  /** LEDs that could not be reached (no gap or no battery) */
  unreachable: number[];
}

export const EMPTY_ROUTE: RoutedCircuit = { traces: [], pads: [], unreachable: [] };

/** Extra cost to pass a hinge with an LED on it. Finite so dead-end tiles stay reachable. */
const OCCUPIED_TOLL = 500;

/** Position key for marking occupied hinges, rounded well below feature size */
const ptKey = (p: Vec2): string => `${Math.round(p.x * 1e6)}_${Math.round(p.y * 1e6)}`;

// ---- small vector helpers ---------------------------------------------------

const sub = (a: Vec2, b: Vec2): Vec2 => ({ x: a.x - b.x, y: a.y - b.y });
const add = (a: Vec2, b: Vec2): Vec2 => ({ x: a.x + b.x, y: a.y + b.y });
const scale = (a: Vec2, k: number): Vec2 => ({ x: a.x * k, y: a.y * k });
const cross = (a: Vec2, b: Vec2): number => a.x * b.y - a.y * b.x;
const len = (a: Vec2): number => Math.hypot(a.x, a.y);

function unit(a: Vec2): Vec2 {
  const l = len(a);
  return l < 1e-12 ? { x: 1, y: 0 } : { x: a.x / l, y: a.y / l };
}

/** Left normal (90° CCW) */
const leftOf = (d: Vec2): Vec2 => ({ x: -d.y, y: d.x });

/** Side of the ray origin + t·dir that p is on: +1 left, -1 right */
function sideOf(origin: Vec2, dir: Vec2, p: Vec2): number {
  const c = cross(dir, sub(p, origin));
  return c >= 0 ? 1 : -1;
}

/** Proper crossing of ab and cd. Shared endpoints and collinear touches do not count. */
export function segsCross(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const d1 = cross(sub(b, a), sub(c, a));
  const d2 = cross(sub(b, a), sub(d, a));
  const d3 = cross(sub(d, c), sub(a, c));
  const d4 = cross(sub(d, c), sub(b, c));
  if (d1 === 0 || d2 === 0 || d3 === 0 || d4 === 0) return false;
  return (d1 > 0) !== (d2 > 0) && (d3 > 0) !== (d4 > 0);
}

/** Does polyline pts properly cross segment cd */
function polyCrosses(pts: Vec2[], c: Vec2, d: Vec2): boolean {
  for (let i = 1; i < pts.length; i++) {
    if (segsCross(pts[i - 1]!, pts[i]!, c, d)) return true;
  }
  return false;
}

// ---- battery ----------------------------------------------------------------

/** Battery terminals either side of the face centroid. Shared by preview and router so they match. */
export function batteryTerminals(centre: Vec2, diag: number): PadPair {
  const h = diag * 0.012 * 1.5; // markerR * 1.5, matches the drawn terminal squares
  return { pwr: { x: centre.x + h, y: centre.y }, gnd: { x: centre.x - h, y: centre.y } };
}

/** Pattern diagonal, the scale for all relative lengths here */
export function patternDiag(faces: FlatFace[]): number {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const f of faces) {
    for (const p of f.poly) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
  }
  if (!Number.isFinite(minX)) return 1;
  return Math.hypot(maxX - minX, maxY - minY) || 1;
}

// ---- the router -------------------------------------------------------------

/** An LED that will be wired */
interface Target {
  /** Index into circuit.leds */
  slot: number;
  /** Hinge midpoint, where the bus passes */
  hinge: Vec2;
  /** Hinge end corners. Running along this puts the LED's pads on opposite banks. */
  ends: [Vec2, Vec2];
  /** The two landing pads (pinched tile legs) */
  legs: [Vec2, Vec2];
  /** Face of each leg, to join a pad to the corridor graph */
  legFaces: [number, number];
}

/** Plan copper for circuit. Deterministic, since preview and SVG export route separately and must agree. */
export function planRoutes(
  faces: FlatFace[],
  gaps: GapEdge[],
  circuit: Circuit,
): RoutedCircuit {
  const pads: PadPair[] = circuit.leds.map(() => ({ pwr: { x: 0, y: 0 }, gnd: { x: 0, y: 0 } }));
  const unreachable: number[] = [];
  const battery: Battery | null = circuit.battery;
  if (!battery || !faces[battery.face]) {
    circuit.leds.forEach((_, i) => unreachable.push(i));
    return { traces: [], pads, unreachable };
  }

  const diag = patternDiag(faces);
  const centre = faces[battery.face]!.centroid;
  const term = batteryTerminals(centre, diag);

  // wirable LEDs. One whose gap is gone has no pads
  const targets: Target[] = [];
  circuit.leds.forEach((led, slot) => {
    const gap = gapForLed(gaps, led);
    if (!gap) {
      unreachable.push(slot);
      return;
    }
    targets.push({
      slot,
      hinge: gap.point,
      ends: gap.ends,
      legs: [gap.legA, gap.legB],
      legFaces: [gap.faceA, gap.faceB],
    });
  });
  if (!targets.length) return { traces: [], pads, unreachable };

  // Drop LEDs on islands the battery cannot reach over material, and report them.
  const corridor = buildCorridor(faces, gaps);
  const reach = reachableFaces(corridor, battery.face);
  for (let i = targets.length - 1; i >= 0; i--) {
    const t = targets[i]!;
    if (reach.has(t.legFaces[0]) || reach.has(t.legFaces[1])) continue;
    unreachable.push(t.slot);
    targets.splice(i, 1);
  }
  unreachable.sort((a, b) => a - b);
  if (!targets.length) return { traces: [], pads, unreachable };

  // Tour: nearest neighbour from the battery, then 2-opt.
  // A 2-opt optimum has no self-crossings, and the rails only cross where the tour does.
  const order = twoOpt(nearestTour(centre, targets), centre, targets);

  // each net takes the pad on its own bank of the travel direction
  const dirs: Vec2[] = [];
  for (let i = 0; i < order.length; i++) {
    const prev = i === 0 ? centre : targets[order[i - 1]!]!.hinge;
    const next = i === order.length - 1 ? null : targets[order[i + 1]!]!.hinge;
    const here = targets[order[i]!]!.hinge;
    dirs.push(unit(next ? sub(next, prev) : sub(here, prev)));
  }

  // PWR bank is the side the + terminal is on as the bus leaves the battery
  const bank = sideOf(centre, dirs[0]!, term.pwr) || 1;

  // flip[i] swaps LED i's pads between banks, a local change on a chain
  const seeds: boolean[][] = [
    // geometric seed: each pad on the bank it already faces
    order.map((oi, i) => sideOf(targets[oi]!.hinge, dirs[i]!, targets[oi]!.legs[0]!) !== bank),
    order.map(() => false),
    order.map(() => true),
  ];

  // Each net runs pad to pad in tour order on its own bank, through the corridor graph to stay on the body.
  // Occupied hinges are expensive to pass, so tiles behind them stay reachable.
  const occupied = new Set(targets.map((t) => ptKey(t.hinge)));
  let dirPwr = false, dirGnd = false;
  const build = (f: boolean[]): Trace2D[] => {
    const railPts = (net: "pwr" | "gnd", rev: boolean): Vec2[] => {
      // each net may walk the tour from either end to get off the other net's spine
      const seq = rev ? order.map((_, k) => order.length - 1 - k) : order.map((_, k) => k);
      const pick = (i: number): { pad: Vec2; face: number } => {
        const t = targets[order[i]!]!;
        const swap = net === "pwr" ? f[i]! : !f[i]!;
        return swap
          ? { pad: t.legs[1], face: t.legFaces[1] }
          : { pad: t.legs[0], face: t.legFaces[0] };
      };
      const out: Vec2[] = [net === "pwr" ? term.pwr : term.gnd];
      let fromFace = battery.face;
      for (const i of seq) {
        const { pad, face } = pick(i);
        // the LED being landed on is allowed
        const t = targets[order[i]!]!;
        const blocked = new Set(occupied);
        blocked.delete(ptKey(t.hinge));
        for (const p of corridorPath(corridor, fromFace, face, blocked)) out.push(p);
        out.push(pad);
        fromFace = face;
      }
      return out;
    };
    // slide waypoints on a hinge to its end corner so the hop clears the chip
    return [
      { pts: dedupe(dodgeChips(railPts("pwr", dirPwr), targets)), net: "pwr" },
      { pts: dedupe(dodgeChips(railPts("gnd", dirGnd), targets)), net: "gnd" },
    ];
  };

  const padsFor = (f: boolean[]): PadPair[] => {
    const out = pads.map((p) => p);
    for (let i = 0; i < order.length; i++) {
      const t = targets[order[i]!]!;
      const [l0, l1] = t.legs;
      out[t.slot] = f[i] ? { pwr: l1, gnd: l0 } : { pwr: l0, gnd: l1 };
    }
    return out;
  };

  // Rank: over-LED, then crossings, then overlap. Overlap is never traded for the other two.
  const overlapTol = diag * 0.008; // about a tape width: closer than this and the strips are on each other
  const score = (tr: Trace2D[], f: boolean[]): number =>
    countOverLed(tr, padsFor(f)) * 1e9 +
    countNetCrossings(tr) * 1e6 +
    overlapLength(tr, overlapTol);

  // First-improvement flips from each seed, keep the best. No one seed wins everywhere.
  let flip = seeds[0]!;
  let best = build(flip);
  let bestS = score(best, flip);
  for (const seed of seeds) {
    const f = seed.slice();
    let tr = build(f);
    let sc = score(tr, f);
    for (let sweep = 0; sweep < order.length && sc > 0; sweep++) {
      let moved = false;
      for (let i = 0; i < order.length && sc > 0; i++) {
        f[i] = !f[i];
        const cand = build(f);
        const cs = score(cand, f);
        if (cs < sc) {
          tr = cand;
          sc = cs;
          moved = true;
        } else {
          f[i] = !f[i];
        }
      }
      if (!moved) break;
    }
    if (sc < bestS) {
      bestS = sc;
      best = tr;
      flip = f.slice();
    }
  }

  // with polarity fixed, try each net in both directions (four builds)
  for (const [dp, dg] of [[false, false], [true, false], [false, true], [true, true]] as [boolean, boolean][]) {
    const keepP: boolean = dirPwr;
    const keepG: boolean = dirGnd;
    dirPwr = dp;
    dirGnd = dg;
    const cand = build(flip);
    const sc = score(cand, flip);
    if (sc < bestS) {
      bestS = sc;
      best = cand;
    } else {
      dirPwr = keepP;
      dirGnd = keepG;
    }
  }

  for (let i = 0; i < order.length; i++) {
    const t = targets[order[i]!]!;
    const [l0, l1] = t.legs;
    pads[t.slot] = flip[i] ? { pwr: l1, gnd: l0 } : { pwr: l0, gnd: l1 };
  }

  return { traces: best, pads, unreachable };
}

/** Faces reachable from start over the material */
function reachableFaces(c: Corridor, start: number): Set<number> {
  const seen = new Set<number>([start]);
  const queue = [start];
  while (queue.length) {
    const at = queue.shift()!;
    for (const e of c.via.get(at) ?? []) {
      if (seen.has(e.to)) continue;
      seen.add(e.to);
      queue.push(e.to);
    }
  }
  return seen;
}

/** Move waypoints on occupied hinges to the nearer end corner when that clears the chip. */
function dodgeChips(pts: Vec2[], targets: Target[]): Vec2[] {
  const byHinge = new Map<string, Target>();
  for (const t of targets) byHinge.set(ptKey(t.hinge), t);
  const out = pts.slice();
  for (let i = 1; i < out.length - 1; i++) {
    const t = byHinge.get(ptKey(out[i]!));
    if (!t) continue;
    const a = out[i - 1]!, b = out[i + 1]!;
    const body: [Vec2, Vec2] = [t.legs[0], t.legs[1]];
    if (!segsCross(a, out[i]!, ...body) && !segsCross(out[i]!, b, ...body)) continue;
    // take the first end corner that clears the chip on both sides
    for (const end of [t.ends[0], t.ends[1]].sort((x, y) => dist2(x, a) - dist2(y, a))) {
      if (!segsCross(a, end, ...body) && !segsCross(end, b, ...body)) {
        out[i] = end;
        break;
      }
    }
  }
  return out;
}

/** Travel network: face centres joined to their hinge midpoints, so paths stay inside the silhouette. */
interface Corridor {
  /** Per face: hinge midpoints and the face across each */
  via: Map<number, { point: Vec2; to: number }[]>;
  centre: Map<number, Vec2>;
}

function buildCorridor(faces: FlatFace[], gaps: GapEdge[]): Corridor {
  const via = new Map<number, { point: Vec2; to: number }[]>();
  const centre = new Map<number, Vec2>();
  faces.forEach((f, i) => centre.set(i, f.centroid));

  const push = (from: number, point: Vec2, to: number): void => {
    const list = via.get(from) ?? [];
    list.push({ point, to });
    via.set(from, list);
  };

  // every shared edge counts, including F edges between triangles of one panel
  const byEdge = new Map<string, { face: number; mid: Vec2 }[]>();
  faces.forEach((f, fi) => {
    const n = f.verts.length;
    for (let k = 0; k < n; k++) {
      const a = f.verts[k]!, b = f.verts[(k + 1) % n]!;
      const key = a < b ? `${a}_${b}` : `${b}_${a}`;
      const pa = f.poly[k]!, pb = f.poly[(k + 1) % n]!;
      const list = byEdge.get(key) ?? [];
      list.push({ face: fi, mid: { x: (pa.x + pb.x) / 2, y: (pa.y + pb.y) / 2 } });
      byEdge.set(key, list);
    }
  });
  for (const list of byEdge.values()) {
    if (list.length !== 2) continue; // boundary edge, or a non-manifold one we should not route through
    const [p, q] = list as [{ face: number; mid: Vec2 }, { face: number; mid: Vec2 }];
    if (p.face === q.face) continue;
    push(p.face, p.mid, q.face);
    push(q.face, q.mid, p.face);
  }
  // Gap midpoints are the authoritative crossing points where a hinge exists.
  for (const g of gaps) {
    push(g.faceA, g.point, g.faceB);
    push(g.faceB, g.point, g.faceA);
  }
  return { via, centre };
}

/** Waypoints from one tile to another, pads excluded. Empty if same tile or no route. */
function corridorPath(c: Corridor, from: number, to: number, blocked: Set<string>): Vec2[] {
  if (from === to) return [];
  // Dijkstra over faces, with edge weight the distance centre -> hinge -> centre.
  const dist = new Map<number, number>([[from, 0]]);
  const prev = new Map<number, { face: number; point: Vec2 }>();
  const seen = new Set<number>();
  while (true) {
    let at = -1, best = Infinity;
    for (const [f, d] of dist) {
      if (!seen.has(f) && d < best) { best = d; at = f; }
    }
    if (at < 0) break;
    if (at === to) break;
    seen.add(at);
    const here = c.centre.get(at);
    if (!here) continue;
    for (const e of c.via.get(at) ?? []) {
      const there = c.centre.get(e.to);
      if (!there) continue;
      const toll = blocked.has(ptKey(e.point)) ? OCCUPIED_TOLL : 1;
      const w = best + (Math.sqrt(dist2(here, e.point)) + Math.sqrt(dist2(e.point, there))) * toll;
      if (w < (dist.get(e.to) ?? Infinity)) {
        dist.set(e.to, w);
        prev.set(e.to, { face: at, point: e.point });
      }
    }
  }
  if (!prev.has(to) && to !== from) return [];
  // Walk back, collecting hinge midpoints and the intermediate face centres.
  const out: Vec2[] = [];
  let cur = to;
  while (cur !== from) {
    const step = prev.get(cur);
    if (!step) return [];
    if (cur !== to) {
      const cc = c.centre.get(cur);
      if (cc) out.push(cc);
    }
    out.push(step.point);
    cur = step.face;
  }
  out.reverse();
  return out;
}

/** Greedy nearest-neighbour order from the battery */
function nearestTour(centre: Vec2, targets: Target[]): number[] {
  const left = targets.map((_, i) => i);
  const order: number[] = [];
  let at = centre;
  while (left.length) {
    let best = 0;
    for (let k = 1; k < left.length; k++) {
      if (dist2(targets[left[k]!]!.hinge, at) < dist2(targets[left[best]!]!.hinge, at)) best = k;
    }
    const pick = left.splice(best, 1)[0]!;
    order.push(pick);
    at = targets[pick]!.hinge;
  }
  return order;
}

/** 2-opt on the open path from the battery, run to a local optimum to remove self-crossings */
function twoOpt(order: number[], centre: Vec2, targets: Target[]): number[] {
  const pos = (i: number): Vec2 => (i < 0 ? centre : targets[order[i]!]!.hinge);
  const tourLen = (): number => {
    let s = 0;
    for (let i = 0; i < order.length; i++) s += len(sub(pos(i), pos(i - 1)));
    return s;
  };
  let improved = true;
  let guard = 0;
  while (improved && guard++ < 64) {
    improved = false;
    for (let i = 0; i < order.length - 1 && !improved; i++) {
      for (let j = i + 1; j < order.length && !improved; j++) {
        const before = tourLen();
        const span = order.slice(i, j + 1).reverse();
        const trial = [...order.slice(0, i), ...span, ...order.slice(j + 1)];
        const kept = order;
        order = trial;
        if (tourLen() < before - 1e-12) improved = true;
        else order = kept;
      }
    }
  }
  return order;
}

/** Drop consecutive duplicate points to avoid zero-length segments */
function dedupe(pts: Vec2[]): Vec2[] {
  const out: Vec2[] = [];
  for (const p of pts) {
    const last = out[out.length - 1];
    if (last && dist2(last, p) < 1e-18) continue;
    out.push(p);
  }
  return out;
}

/** Count proper PWR/GND crossings */
export function countNetCrossings(traces: Trace2D[]): number {
  let n = 0;
  for (let i = 0; i < traces.length; i++) {
    for (let j = i + 1; j < traces.length; j++) {
      const A = traces[i]!, B = traces[j]!;
      if (A.net === B.net) continue; // same net may overlap freely: single-sided tape, one potential
      for (let a = 1; a < A.pts.length; a++) {
        for (let b = 1; b < B.pts.length; b++) {
          if (segsCross(A.pts[a - 1]!, A.pts[a]!, B.pts[b - 1]!, B.pts[b]!)) n++;
        }
      }
    }
  }
  return n;
}

/** Count traces running over an LED body */
export function countOverLed(traces: Trace2D[], pads: PadPair[]): number {
  let n = 0;
  for (const t of traces) {
    for (const p of pads) {
      if (p.pwr.x === 0 && p.pwr.y === 0 && p.gnd.x === 0 && p.gnd.y === 0) continue;
      // landing on its own pad is fine
      if (polyCrosses(t.pts, p.pwr, p.gnd)) n++;
    }
  }
  return n;
}

/**
 * Chips with tape under them: centreline within clear of the body, own pad landing allowed.
 * countOverLed misses these since it ignores tape width. Still violated on bundled models.
 */
export function countUnderLed(
  traces: Trace2D[],
  pads: PadPair[],
  clear: number,
  padR: number,
): number {
  let n = 0;
  for (const pad of pads) {
    if (isOrigin(pad.pwr) && isOrigin(pad.gnd)) continue;
    let bad = false;
    for (const t of traces) {
      const own = t.net === "pwr" ? pad.pwr : pad.gnd;
      for (let i = 1; i < t.pts.length && !bad; i++) {
        const a = t.pts[i - 1]!, b = t.pts[i]!;
        const L = len(sub(b, a));
        const steps = Math.max(2, Math.ceil(L / (clear * 0.5)));
        for (let k = 0; k <= steps; k++) {
          const u = k / steps;
          const m = { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
          if (len(sub(m, own)) <= padR) continue; // landing on its own pad is expected
          if (segPointDist(pad.pwr, pad.gnd, m) < clear) { bad = true; break; }
        }
      }
      if (bad) break;
    }
    if (bad) n++;
  }
  return n;
}

const isOrigin = (p: Vec2): boolean => p.x === 0 && p.y === 0;

/** Distance from p to segment ab */
function segPointDist(a: Vec2, b: Vec2, p: Vec2): number {
  const ab = sub(b, a);
  const L2 = ab.x * ab.x + ab.y * ab.y;
  const t = L2 < 1e-18 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * ab.x + (p.y - a.y) * ab.y) / L2));
  return len(sub(p, { x: a.x + ab.x * t, y: a.y + ab.y * t }));
}

/**
 * Length where PWR and GND lie on each other, sampled. Same-net overlap is fine.
 * Unsolved: both nets share one spine through the pattern.
 */
export function overlapLength(traces: Trace2D[], tol: number): number {
  const pwr = traces.filter((t) => t.net === "pwr");
  const gnd = traces.filter((t) => t.net === "gnd");
  let shared = 0;
  for (const a of pwr) {
    for (let i = 1; i < a.pts.length; i++) {
      const p = a.pts[i - 1]!, q = a.pts[i]!;
      const L = len(sub(q, p));
      if (L < 1e-12) continue;
      const steps = Math.max(2, Math.ceil(L / tol));
      let hits = 0;
      for (let k = 0; k < steps; k++) {
        const u = (k + 0.5) / steps;
        const m = { x: p.x + (q.x - p.x) * u, y: p.y + (q.y - p.y) * u };
        if (gnd.some((b) => nearPolyline(b.pts, m) <= tol)) hits++;
      }
      shared += (L * hits) / steps;
    }
  }
  return shared;
}

/** Distance from p to polyline pts */
function nearPolyline(pts: Vec2[], p: Vec2): number {
  let best = Infinity;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!, b = pts[i]!;
    const ab = sub(b, a);
    const L2 = ab.x * ab.x + ab.y * ab.y;
    const t = L2 < 1e-18 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * ab.x + (p.y - a.y) * ab.y) / L2));
    const d = len(sub(p, { x: a.x + ab.x * t, y: a.y + ab.y * t }));
    if (d < best) best = d;
  }
  return best;
}

/** Total copper length */
export function totalLength(traces: Trace2D[]): number {
  let s = 0;
  for (const t of traces) {
    for (let i = 1; i < t.pts.length; i++) s += len(sub(t.pts[i]!, t.pts[i - 1]!));
  }
  return s;
}
