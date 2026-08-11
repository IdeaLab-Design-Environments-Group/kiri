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
    targets.push({ slot, hinge: gap.point, ends: gap.ends, legs: [gap.legA, gap.legB] });
  });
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

  // Each net runs pad to pad in tour order on its own bank.
  // Offsetting the tour with pad stubs cuts crossings but lays tape over chips, so it is not used.
  const build = (f: boolean[]): Trace2D[] => {
    const pwrPts: Vec2[] = [term.pwr];
    const gndPts: Vec2[] = [term.gnd];
    for (let i = 0; i < order.length; i++) {
      const [l0, l1] = targets[order[i]!]!.legs;
      pwrPts.push(f[i] ? l1! : l0!);
      gndPts.push(f[i] ? l0! : l1!);
    }
    return [
      { pts: dedupe(pwrPts), net: "pwr" },
      { pts: dedupe(gndPts), net: "gnd" },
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

  // over-LED dominates crossings in the score, never traded
  const score = (tr: Trace2D[], f: boolean[]): number =>
    countOverLed(tr, padsFor(f)) * 1000 + countNetCrossings(tr);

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

  for (let i = 0; i < order.length; i++) {
    const t = targets[order[i]!]!;
    const [l0, l1] = t.legs;
    pads[t.slot] = flip[i] ? { pwr: l1, gnd: l0 } : { pwr: l0, gnd: l1 };
  }

  return { traces: best, pads, unreachable };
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

/** Total copper length */
export function totalLength(traces: Trace2D[]): number {
  let s = 0;
  for (const t of traces) {
    for (let i = 1; i < t.pts.length; i++) s += len(sub(t.pts[i]!, t.pts[i - 1]!));
  }
  return s;
}
