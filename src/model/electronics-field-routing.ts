/**
 * Experimental router after Ilic et al. (SIGGRAPH '26): fan or Euclidean MST per net, both planar.
 * Ignores tile, gap and hinge limits, so tape may cross folding material.
 */
import {
  type Circuit,
  type RoutedCircuit,
  type Trace2D,
  type Vec2,
  boundsDiagonal,
  dist2,
  flatFaces,
  flatPoints,
  gapForLed,
  gapGraph,
  tapeWidthForDiag,
} from "./electronics.js";
import type { FoldFile } from "./fold-file.js";

/** How a net's copper is drawn once its pads are known. */
export type RouteStyle =
  /** Every pad runs straight to the terminal, the planar case of the paper's field. */
  | "fan"
  /** Euclidean MST over terminal and pads. Planar and much less copper. */
  | "mst";

/** A place copper must not run. */
interface KeepOut {
  /** A segment copper may not cross, or */
  seg?: [Vec2, Vec2];
  /** a point copper must stay `clear` of. */
  at?: Vec2;
  clear?: number;
}

export interface FieldRouteOptions {
  style?: RouteStyle;
  /** Up to this many LEDs, try every PWR leg assignment, else greedy. */
  exhaustiveUpTo?: number;
}

/** Plan copper with no geometric limits. See the module note. */
export function planRoutesFreeform(
  fold: FoldFile,
  circuit: Circuit,
  opts: FieldRouteOptions = {},
): RoutedCircuit {
  const style = opts.style ?? "mst";
  const exhaustiveUpTo = opts.exhaustiveUpTo ?? 14;

  const faces = flatFaces(fold);
  const gaps = gapGraph(fold, faces).gaps;
  const ledPoints = circuit.leds.map((led) => gapForLed(gaps, led)?.point ?? { x: 0, y: 0 });

  const batteryFace = circuit.battery && circuit.battery.face >= 0 && circuit.battery.face < faces.length
    ? circuit.battery.face
    : null;
  const batteryPoint = batteryFace != null ? faces[batteryFace]?.centroid ?? { x: 0, y: 0 } : null;

  // legs per LED in authored order, LEDs with no gap stay unreachable
  const unreachable: number[] = [];
  const legs: { index: number; a: Vec2; b: Vec2 }[] = [];
  circuit.leds.forEach((led, index) => {
    const gap = gapForLed(gaps, led);
    if (!gap) { unreachable.push(index); return; }
    const aIsFaceA = gap.faceA === led.a;
    legs.push({ index, a: aIsFaceA ? gap.legA : gap.legB, b: aIsFaceA ? gap.legB : gap.legA });
  });

  const empty = (pads: { pwr: Vec2; gnd: Vec2 }[]): RoutedCircuit =>
    ({ ledPoints, ledPads: pads, batteryPoint, terminals: null, traces: [], unreachable });
  const padsFor = (rev: boolean[]): { pwr: Vec2; gnd: Vec2 }[] => {
    const out = circuit.leds.map(() => ({ pwr: { x: 0, y: 0 }, gnd: { x: 0, y: 0 } }));
    legs.forEach((l, s) => {
      out[l.index] = rev[s] ? { pwr: l.b, gnd: l.a } : { pwr: l.a, gnd: l.b };
    });
    return out;
  };
  if (batteryFace == null || legs.length === 0) return empty(padsFor(legs.map(() => false)));

  const diag = boundsDiagonal(faces.flatMap((f) => f.poly));
  const terminals = terminalsFor(batteryPoint!, legs, diag);
  const keepOuts = keepOutsFor(fold, legs);

  // pick each LED's PWR leg, cheap enough to enumerate at realistic counts
  const make = (rev: boolean[]) => build(rev, legs, terminals, style, keepOuts);
  const best = legs.length <= exhaustiveUpTo
    ? bestOf(enumerateAssignments(legs.length), make)
    : bestOf(greedyAssignments(legs.length, (rev) => score(make(rev))), make);

  return {
    ledPoints,
    ledPads: padsFor(best.rev),
    batteryPoint,
    terminals,
    traces: best.traces,
    unreachable,
  };
}

/** Terminals straddling the perpendicular of the pad direction, as in production. */
function terminalsFor(centre: Vec2, legs: { a: Vec2; b: Vec2 }[], diag: number): { pwr: Vec2; gnd: Vec2 } {
  let mx = 0, my = 0;
  for (const l of legs) { mx += (l.a.x + l.b.x) / 2; my += (l.a.y + l.b.y) / 2; }
  mx = mx / legs.length - centre.x;
  my = my / legs.length - centre.y;
  let ax = -my, ay = mx;
  const al = Math.hypot(ax, ay);
  if (al < 1e-6) { ax = 1; ay = 0; } else { ax /= al; ay /= al; }
  const half = Math.max(tapeWidthForDiag(diag) * 1.5, diag * 0.02);
  return {
    pwr: { x: centre.x + ax * half, y: centre.y + ay * half },
    gnd: { x: centre.x - ax * half, y: centre.y - ay * half },
  };
}

/** Keep-outs: crossing an LED body, a cut (C) or the silhouette (B). Folds (M/V) are allowed. */
function keepOutsFor(fold: FoldFile, legs: { a: Vec2; b: Vec2 }[]): KeepOut[] {
  const out: KeepOut[] = [];
  for (const l of legs) out.push({ seg: [l.a, l.b] });
  const pts = flatPoints(fold);
  const ev = fold.edges_vertices ?? [];
  const ea = (fold.edges_assignment as string[] | undefined) ?? [];
  for (let i = 0; i < ev.length; i++) {
    const role = ea[i] ?? "B";
    if (role !== "C" && role !== "B") continue;
    const a = pts[ev[i]?.[0] ?? -1], b = pts[ev[i]?.[1] ?? -1];
    if (a && b) out.push({ seg: [a, b] });
  }
  return out;
}

/** Whether straight a-b violates any keep-out. */
function blocked(a: Vec2, b: Vec2, keepOuts: KeepOut[]): boolean {
  for (const k of keepOuts) {
    if (k.seg && properCross(a, b, k.seg[0], k.seg[1])) return true;
    if (k.at && k.clear != null && distToSeg(k.at, a, b) < k.clear) return true;
  }
  return false;
}

function distToSeg(p: Vec2, a: Vec2, b: Vec2): number {
  const dx = b.x - a.x, dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  let t = l2 > 0 ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t));
}

/** Cost multiplier for a run that still violates a keep-out after detours. */
const BLOCKED_PENALTY = 1000;

/**
 * Run a to b around keep-outs. Pads are collinear with LEDs between them, so straight often fails.
 * Tries one perpendicular bend each side at growing offsets, else straight (priced BLOCKED_PENALTY).
 */
function runAround(a: Vec2, b: Vec2, keepOuts: KeepOut[]): Vec2[] | null {
  if (!blocked(a, b, keepOuts)) return [a, b];
  const dx = b.x - a.x, dy = b.y - a.y;
  const l = Math.hypot(dx, dy);
  if (l < 1e-12) return null;
  const nx = -dy / l, ny = dx / l;
  // How far out we might need to go: the largest clearance any keep-out asks for.
  const reach = keepOuts.reduce((m, k) => Math.max(m, k.clear ?? 0), 0) || l * 0.1;
  const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  for (const mult of [1.3, 2, 3, 4.5]) {
    for (const side of [1, -1]) {
      const w = { x: mid.x + nx * reach * mult * side, y: mid.y + ny * reach * mult * side };
      if (!blocked(a, w, keepOuts) && !blocked(w, b, keepOuts)) return [a, w, b];
    }
  }
  return null;
}

/** Length of a polyline. */
function polyLen(pts: Vec2[]): number {
  let l = 0;
  for (let i = 1; i < pts.length; i++) l += dist2(pts[i - 1]!, pts[i]!);
  return l;
}

interface Built { rev: boolean[]; traces: Trace2D[] }

function build(
  rev: boolean[],
  legs: { a: Vec2; b: Vec2 }[],
  terminals: { pwr: Vec2; gnd: Vec2 },
  style: RouteStyle,
  keepOuts: KeepOut[],
): Built {
  const pwrPads = legs.map((l, s) => (rev[s] ? l.b : l.a));
  const gndPads = legs.map((l, s) => (rev[s] ? l.a : l.b));
  const traces: Trace2D[] = [
    ...runsFor(terminals.pwr, pwrPads, style, keepOuts).map((points) => ({ net: "pwr" as const, points })),
    ...runsFor(terminals.gnd, gndPads, style, keepOuts).map((points) => ({ net: "gnd" as const, points })),
  ];
  return { rev, traces };
}

/** One net's copper: radial fan or Euclidean MST, both planar. */
function runsFor(terminal: Vec2, pads: Vec2[], style: RouteStyle, keepOuts: KeepOut[]): Vec2[][] {
  if (pads.length === 0) return [];
  if (style === "fan") return pads.map((p) => runAround(terminal, p, keepOuts) ?? [terminal, p]);

  // Prim over terminal and pads, a planar MST never self-crosses
  const nodes = [terminal, ...pads];
  const inTree = new Array<boolean>(nodes.length).fill(false);
  const bestTo = new Array<number>(nodes.length).fill(Infinity);
  const parent = new Array<number>(nodes.length).fill(-1);
  bestTo[0] = 0;
  const runOf = new Map<string, Vec2[]>();
  const runFor = (i: number, j: number): Vec2[] => {
    const key = `${i}_${j}`;
    const hit = runOf.get(key);
    if (hit) return hit;
    const r = runAround(nodes[i]!, nodes[j]!, keepOuts) ?? [nodes[i]!, nodes[j]!];
    runOf.set(key, r);
    return r;
  };
  for (let k = 0; k < nodes.length; k++) {
    let u = -1, du = Infinity;
    for (let i = 0; i < nodes.length; i++) if (!inTree[i] && bestTo[i]! < du) { du = bestTo[i]!; u = i; }
    if (u < 0) break;
    inTree[u] = true;
    for (let v = 0; v < nodes.length; v++) {
      if (inTree[v]) continue;
      // cost is the cleared run's length, only uncleared runs are priced out
      const run = runFor(u, v);
      const w = blocked(run[0]!, run[run.length - 1]!, keepOuts) && run.length === 2
        ? polyLen(run) * BLOCKED_PENALTY
        : polyLen(run);
      if (w < bestTo[v]!) { bestTo[v] = w; parent[v] = u; }
    }
  }

  // stitch the tree into few continuous strips so joints at pads get filled
  const kids = new Map<number, number[]>();
  for (let v = 1; v < nodes.length; v++) {
    const p = parent[v]!;
    if (p < 0) continue;
    (kids.get(p) ?? kids.set(p, []).get(p)!).push(v);
  }
  const strips: Vec2[][] = [];
  const stack: { from: number; via: number }[] = [];
  for (const k of kids.get(0) ?? []) stack.push({ from: 0, via: k });
  while (stack.length > 0) {
    const seed = stack.pop()!;
    let prev = seed.from, cur = seed.via;
    const pts: Vec2[] = [...runFor(prev, cur)];
    for (;;) {
      const next = kids.get(cur) ?? [];
      if (next.length === 0) break;
      // continue into the child that keeps the heading, others start new strips
      let go = 0;
      if (next.length > 1) {
        const inDx = nodes[cur]!.x - nodes[prev]!.x, inDy = nodes[cur]!.y - nodes[prev]!.y;
        const il = Math.hypot(inDx, inDy) || 1;
        let bestDot = -Infinity;
        next.forEach((c, i) => {
          const dx = nodes[c]!.x - nodes[cur]!.x, dy = nodes[c]!.y - nodes[cur]!.y;
          const l = Math.hypot(dx, dy) || 1;
          const dot = (inDx / il) * (dx / l) + (inDy / il) * (dy / l);
          if (dot > bestDot) { bestDot = dot; go = i; }
        });
      }
      next.forEach((c, i) => { if (i !== go) stack.push({ from: cur, via: c }); });
      const seg = runFor(cur, next[go]!);
      pts.push(...seg.slice(1)); // the joint is already this strip's last point
      prev = cur;
      cur = next[go]!;
    }
    if (pts.length >= 2) strips.push(pts);
  }
  return strips;
}

/** Objective: PWR×GND crossings first, then total copper. */
function score(b: Built): { cross: number; len: number } {
  const seg = (net: string) => {
    const out: [Vec2, Vec2][] = [];
    for (const t of b.traces) {
      if (t.net !== net) continue;
      for (let i = 1; i < t.points.length; i++) out.push([t.points[i - 1]!, t.points[i]!]);
    }
    return out;
  };
  const P = seg("pwr"), G = seg("gnd");
  let cross = 0;
  for (const [a, bb] of P) for (const [c, d] of G) if (properCross(a, bb, c, d)) cross++;
  let len = 0;
  for (const t of b.traces) {
    for (let i = 1; i < t.points.length; i++) len += dist2(t.points[i - 1]!, t.points[i]!);
  }
  return { cross, len };
}

function properCross(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const mag = Math.abs(a.x) + Math.abs(a.y) + Math.abs(b.x) + Math.abs(b.y) +
    Math.abs(c.x) + Math.abs(c.y) + Math.abs(d.x) + Math.abs(d.y);
  const eps = 1e-9 * Math.max(1, mag);
  const cr = (o: Vec2, p: Vec2, q: Vec2) => (p.x - o.x) * (q.y - o.y) - (p.y - o.y) * (q.x - o.x);
  const s = (u: number, v: number) => (u > eps && v < -eps) || (u < -eps && v > eps);
  return s(cr(a, b, c), cr(a, b, d)) && s(cr(c, d, a), cr(c, d, b));
}

function bestOf(candidates: Iterable<boolean[]>, make: (rev: boolean[]) => Built): Built {
  let best: Built | null = null;
  let bestScore = { cross: Infinity, len: Infinity };
  for (const rev of candidates) {
    const b = make(rev);
    const s = score(b);
    if (s.cross < bestScore.cross || (s.cross === bestScore.cross && s.len < bestScore.len)) {
      best = b; bestScore = s;
    }
  }
  return best!;
}

function* enumerateAssignments(n: number): Generator<boolean[]> {
  const total = 1 << n;
  for (let m = 0; m < total; m++) {
    const rev = new Array<boolean>(n);
    for (let i = 0; i < n; i++) rev[i] = ((m >> i) & 1) === 1;
    yield rev;
  }
}

/** Greedy fallback for large LED counts: flip while it strictly helps. */
function* greedyAssignments(n: number, scoreOf: (rev: boolean[]) => { cross: number; len: number }) {
  const rev = new Array<boolean>(n).fill(false);
  yield rev.slice();
  let cur = scoreOf(rev);
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < n; i++) {
      rev[i] = !rev[i];
      const s = scoreOf(rev);
      if (s.cross < cur.cross || (s.cross === cur.cross && s.len < cur.len)) { cur = s; yield rev.slice(); }
      else rev[i] = !rev[i];
    }
  }
}
