/**
 * Auto-router for the LED tool: flat pattern + Circuit in, PWR/GND copper traces out, in flat mm.
 * Traces are as few continuous strips as possible, running through junctions and ending on leg pads.
 */
import {
  type Circuit,
  type CornerRouteGraph,
  type GapEdge,
  type GapGraph,
  type Led,
  type RoutedCircuit,
  type TilePoly,
  type Trace2D,
  type Vec2,
  boundsDiagonal,
  cornerRouteGraph,
  dist2,
  flatFaces,
  gapForLed,
  gapGraph,
  segInsidePolygon,
  segsProperlyIntersect,
  tapeWidthForDiag,
  tilePolys,
} from "./electronics.js";
import type { FoldFile } from "./fold-file.js";

/** A placed LED with its gap and the two tiles and legs its copper must reach */
interface PlacedLed {
  index: number; // index into circuit.leds (for unreachable reporting)
  gap: GapEdge;
  /** Face and leg pad for the pwr leg (flat mm) */
  aFace: number;
  aLeg: Vec2;
  /** Face and leg pad for the gnd leg (flat mm) */
  bFace: number;
  bLeg: Vec2;
}

/** Resolve each LED to its gap. LEDs whose gap is gone are reported unreachable. */
function placeLeds(graph: GapGraph, leds: Led[], faceCount: number, unreachable: number[]): PlacedLed[] {
  const placed: PlacedLed[] = [];
  leds.forEach((led, index) => {
    const inRange = led.a >= 0 && led.a < faceCount && led.b >= 0 && led.b < faceCount;
    const gap = inRange ? gapForLed(graph.gaps, led) : null;
    if (!gap) {
      unreachable.push(index);
      return;
    }
    // leg a follows the LED's own a face so +/− stays stable
    const aIsFaceA = gap.faceA === led.a;
    placed.push({
      index,
      gap,
      aFace: led.a,
      aLeg: aIsFaceA ? gap.legA : gap.legB,
      bFace: led.b,
      bLeg: aIsFaceA ? gap.legB : gap.legA,
    });
  });
  return placed;
}

/**
 * Plan copper routes for circuit. LED polarity is free to choose, so after one routing each LED is
 * reversed in turn and kept if crossings drop. Greedy, N+1 routings, never strands an LED.
 */
export function planRoutes(fold: FoldFile, circuit: Circuit): RoutedCircuit {
  let bestLeds = circuit.leds;
  let best = planWith(fold, circuit.battery, bestLeds);
  if (circuit.battery == null || bestLeds.length === 0) return best;

  let bestCross = countNetCrossings(best.traces);
  let bestStranded = best.unreachable.length;
  for (let i = 0; i < bestLeds.length; i++) {
    const trial = bestLeds.map((l, k) => (k === i ? { a: l.b, b: l.a } : l));
    const cand = planWith(fold, circuit.battery, trial);
    const cross = countNetCrossings(cand.traces);
    if (cand.unreachable.length <= bestStranded && cross < bestCross) {
      best = cand;
      bestLeds = trial;
      bestCross = cross;
      bestStranded = cand.unreachable.length;
    }
  }
  return best;
}

/** Number of PWR/GND tape crossings */
function countNetCrossings(traces: Trace2D[]): number {
  const segs = (net: "pwr" | "gnd"): [Vec2, Vec2][] => {
    const out: [Vec2, Vec2][] = [];
    for (const t of traces) {
      if (t.net !== net) continue;
      for (let i = 1; i < t.points.length; i++) out.push([t.points[i - 1]!, t.points[i]!]);
    }
    return out;
  };
  const pwr = segs("pwr"), gnd = segs("gnd");
  let n = 0;
  for (const [a, b] of pwr) {
    for (const [c, d] of gnd) if (segsProperlyIntersect(a, b, c, d)) n++;
  }
  return n;
}

/** One routing pass with fixed LED orientations */
function planWith(fold: FoldFile, battery: Circuit["battery"], leds: Led[]): RoutedCircuit {
  const circuit: Circuit = { leds, battery };
  const faces = flatFaces(fold);
  const gaps = gapGraph(fold, faces);
  const graph = cornerRouteGraph(fold, faces);
  // pinched gray tiles the straightener keeps chords inside
  const tiles = tilePolys(fold, faces);
  // diagonal from flat faces, to match the tape width used by the modal and SVG export
  const diag = boundsDiagonal(faces.flatMap((f) => f.poly));
  const centroid = (face: number): Vec2 => faces[face]?.centroid ?? { x: 0, y: 0 };

  const ledPoints = circuit.leds.map((led) => {
    const gap = gapForLed(gaps.gaps, led);
    return gap ? gap.point : { x: 0, y: 0 };
  });
  // pads for this orientation, so the view shows the +/− the copper lands on
  const ledPads = circuit.leds.map((led) => {
    const gap = gapForLed(gaps.gaps, led);
    if (!gap) return { pwr: { x: 0, y: 0 }, gnd: { x: 0, y: 0 } };
    const aIsFaceA = gap.faceA === led.a;
    return {
      pwr: aIsFaceA ? gap.legA : gap.legB,
      gnd: aIsFaceA ? gap.legB : gap.legA,
    };
  });
  const batteryFace = circuit.battery && circuit.battery.face >= 0 && circuit.battery.face < faces.length
    ? circuit.battery.face
    : null;
  const batteryPoint = batteryFace != null ? centroid(batteryFace) : null;

  const traces: Trace2D[] = [];
  const unreachable: number[] = [];
  const placed = placeLeds(gaps, circuit.leds, faces.length, unreachable);
  if (batteryFace == null || placed.length === 0) {
    return { ledPoints, ledPads, batteryPoint, terminals: null, traces, unreachable };
  }

  // Battery node links to every ring node on its own tile, corners and edge midpoints.
  // The pinched ring is star-shaped about its centroid so these runs stay on the gray.
  const batteryNode = graph.pos.length;
  graph.pos.push(batteryPoint!);
  graph.adj.push([]);
  for (const rn of graph.ringNodes[batteryFace] ?? []) {
    const w = dist2(batteryPoint!, graph.pos[rn]!);
    graph.adj[batteryNode]!.push({ to: rn, w });
    graph.adj[rn]!.push({ to: batteryNode, w });
  }

  const terminals = batteryTerminals(batteryPoint!, placed, graph, batteryFace, diag);
  planTwoNet(graph, batteryNode, terminals, placed, tiles, diag, traces, unreachable);
  return { ledPoints, ledPads, batteryPoint, terminals, traces, unreachable };
}

/** Battery +/− pads, offset either side of the centre across the direction the wiring heads */
function batteryTerminals(
  batteryCentre: Vec2,
  placed: PlacedLed[],
  graph: CornerRouteGraph,
  batteryFace: number,
  diag: number,
): { pwr: Vec2; gnd: Vec2 } {
  // mean LED leg position gives the out direction
  let mx = 0, my = 0;
  for (const p of placed) { mx += (p.aLeg.x + p.bLeg.x) / 2; my += (p.aLeg.y + p.bLeg.y) / 2; }
  mx = mx / placed.length - batteryCentre.x;
  my = my / placed.length - batteryCentre.y;
  let ax = -my, ay = mx; // perpendicular to the out-direction
  const al = Math.hypot(ax, ay);
  if (al < 1e-6) { ax = 1; ay = 0; } else { ax /= al; ay /= al; }
  // PWR terminal on the left normal side, where the PWR rail is offset, so leads leave without crossing.
  // Pad spacing is a layout distance, clamped to stay inside the battery tile.
  let half = Math.max(tapeWidthForDiag(diag) * 1.5, diag * 0.02);
  let rMin = Infinity;
  for (const cn of graph.cornerNodes[batteryFace] ?? []) {
    const d = dist2(batteryCentre, graph.pos[cn]!);
    if (d < rMin) rMin = d;
  }
  if (Number.isFinite(rMin)) half = Math.min(half, rMin * 0.35);
  return {
    pwr: { x: batteryCentre.x + ax * half, y: batteryCentre.y + ay * half },
    gnd: { x: batteryCentre.x - ax * half, y: batteryCentre.y - ay * half },
  };
}

/** Shortest-path tree from the battery as offset PWR/GND strips, each chain running onto its leg pad. */
function planTwoNet(
  graph: CornerRouteGraph,
  battery: number,
  terminals: { pwr: Vec2; gnd: Vec2 },
  placed: PlacedLed[],
  tiles: TilePoly[],
  diag: number,
  traces: Trace2D[],
  unreachable: number[],
): void {
  const dj = dijkstra(graph, battery);
  const off = railOffsetFor(diag);
  const faceOf = faceOfNode(graph);


  // reachable ring node of face nearest the leg pad, or null if not wired to the battery
  const reachNode = (face: number, leg: Vec2): number | null => {
    let best: number | null = null;
    let bestD = Infinity;
    for (const n of graph.ringNodes[face] ?? []) {
      if (dj.dist[n] === Infinity) continue;
      const d = dist2(graph.pos[n]!, leg);
      if (d < bestD) { bestD = d; best = n; }
    }
    return best;
  };

  const pwrTargets: { node: number; leg: Vec2 }[] = [];
  const gndTargets: { node: number; leg: Vec2 }[] = [];
  for (const p of placed) {
    const aNode = reachNode(p.aFace, p.aLeg);
    const bNode = reachNode(p.bFace, p.bLeg);
    if (aNode == null || bNode == null) {
      unreachable.push(p.index); // a leg tile is cut off from the battery within the body
      continue;
    }
    pwrTargets.push({ node: aNode, leg: p.aLeg });
    gndTargets.push({ node: bNode, leg: p.bLeg });
  }
  emitNet(graph, dj, battery, terminals.pwr, pwrTargets, "pwr", +off, faceOf, tiles, traces);
  emitNet(graph, dj, battery, terminals.gnd, gndTargets, "gnd", -off, faceOf, tiles, traces);
}

/** Rail offset as a fraction of tape width: centrelines 1.1 tape widths apart at any scale */
function railOffsetFor(diag: number): number {
  return tapeWidthForDiag(diag) * 0.55;
}

/** One contiguous run of points, flagged if it ends on a leg pad */
interface Chain {
  points: Vec2[];
  endsOnPad: boolean;
}

/**
 * Emit a net as mitered polylines. Straighten each battery-to-pad path first, then merge by prefix,
 * so both nets get identical centrelines on shared corridors and the rails stay parallel.
 */
function emitNet(
  graph: CornerRouteGraph,
  dj: Dijkstra,
  battery: number,
  anchor: Vec2,
  targets: { node: number; leg: Vec2 }[],
  net: "pwr" | "gnd",
  off: number,
  faceOf: number[],
  tiles: TilePoly[],
  traces: Trace2D[],
): void {
  if (targets.length === 0) return;
  const posOf = (node: number): Vec2 => (node === battery ? anchor : graph.pos[node]!);

  const paths: Vec2[][] = [];
  for (const t of targets) {
    const nodes = pathFromBattery(dj, battery, t.node);
    if (!nodes) continue;
    const straight = straightenTail(
      straightenChain(nodes, graph, faceOf, tiles),
      t.leg, graph, faceOf, tiles,
    );
    const pts = straight.map(posOf);
    pts.push(t.leg); // the leg stub is the path's last segment, not a separate trace
    paths.push(pts);
  }
  if (paths.length === 0) return;

  const chains = chainsFromPaths(paths);

  // points a strip runs through publish their incoming normal so branches start on the parent's edge
  const normalAt = new Map<string, Vec2>();
  for (const c of chains) {
    for (let i = 1; i < c.points.length; i++) {
      const n = leftNormal(c.points[i - 1]!, c.points[i]!);
      if (n) normalAt.set(ptKey(c.points[i]!), n);
    }
  }

  for (const c of chains) {
    const startsAtAnchor = Math.hypot(c.points[0]!.x - anchor.x, c.points[0]!.y - anchor.y) < 1e-9;
    const startNormal = startsAtAnchor ? null : normalAt.get(ptKey(c.points[0]!)) ?? null;
    const points = offsetPolyline(c.points, off, {
      startNormal,
      taperStart: startsAtAnchor,
      taperEnd: c.endsOnPad,
    });
    if (points.length >= 2) traces.push({ net, points });
  }
}

/** Node path from battery to target along the tree, or null if unreachable */
function pathFromBattery(dj: Dijkstra, battery: number, target: number): number[] | null {
  const back: number[] = [];
  let cur = target;
  while (cur !== battery) {
    back.push(cur);
    const prev = dj.prev[cur]!;
    if (prev === -1) return null; // reachNode already filters these, but stay defensive
    cur = prev;
  }
  back.push(battery);
  return back.reverse();
}

/** Point key. Shared prefixes give bit-identical coordinates. */
function ptKey(p: Vec2): string {
  return `${p.x},${p.y}`;
}

/** Merge paths into as few strips as possible: carry on through the straightest child at a junction. */
/** Cosine of the sharpest turn a strip is carried through */
const MERGE_MIN_COS = 0.6; // ~70 degrees

/** Would extending points to next cross the strip's own tape? */
function crossesOwn(points: Vec2[], next: Vec2): boolean {
  const from = points[points.length - 1]!;
  // skip the previous segment, it only touches at the endpoint
  for (let i = 1; i < points.length - 1; i++) {
    if (segsProperlyIntersect(from, next, points[i - 1]!, points[i]!)) return true;
  }
  return false;
}

function chainsFromPaths(paths: Vec2[][]): Chain[] {
  interface Branch { pt: Vec2; kids: Map<string, Branch>; isLeaf: boolean }
  const root: Branch = { pt: paths[0]![0]!, kids: new Map(), isLeaf: false };
  for (const path of paths) {
    let node = root;
    for (let i = 1; i < path.length; i++) {
      const p = path[i]!;
      const k = ptKey(p);
      let kid = node.kids.get(k);
      if (!kid) {
        kid = { pt: p, kids: new Map(), isLeaf: false };
        node.kids.set(k, kid);
      }
      node = kid;
    }
    node.isLeaf = true; // the LED leg pad
  }

  const chains: Chain[] = [];
  const stack: Branch[] = [root];
  while (stack.length > 0) {
    let node = stack.pop()!;
    const points = [node.pt];
    for (;;) {
      const kids = [...node.kids.values()];
      if (kids.length === 0) break;
      // Carry on through the straightest child that does not cross the strip's own tape.
      // Other children start their own strips.
      let go = 0;
      if (kids.length > 1) {
        const inDir = points.length >= 2 ? leftNormal(points[points.length - 2]!, node.pt) : null;
        // comparing left normals compares headings
        const ranked = kids
          .map((k, i) => {
            const d = leftNormal(node.pt, k.pt);
            const dot = inDir && d ? d.x * inDir.x + d.y * inDir.y : 0;
            return { i, dot };
          })
          .sort((a, b) => b.dot - a.dot);
        const pick = ranked.find((r) => !crossesOwn(points, kids[r.i]!.pt));
        if (!pick) {
          for (const k of kids) {
            stack.push({ pt: node.pt, kids: new Map([[ptKey(k.pt), k]]), isLeaf: false });
          }
          break;
        }
        go = pick.i;
      }
      kids.forEach((k, i) => {
        if (i !== go) stack.push({ pt: node.pt, kids: new Map([[ptKey(k.pt), k]]), isLeaf: false });
      });
      node = kids[go]!;
      points.push(node.pt);
    }
    if (points.length >= 2) chains.push({ points, endsOnPad: node.isLeaf });
  }
  return chains;
}

/** Face of each route node, -1 for the battery node */
function faceOfNode(graph: CornerRouteGraph): number[] {
  const faceOf = new Array<number>(graph.pos.length).fill(-1);
  for (let f = 0; f < graph.ringNodes.length; f++) {
    for (const n of graph.ringNodes[f] ?? []) faceOf[n] = f;
  }
  return faceOf;
}

/**
 * Tile ring a chord must stay on: the pinched ring, dented at each gap edge.
 * The inset ring bulges inward on straight edges and would reject valid corner-to-corner chords.
 */
function tileRing(tiles: TilePoly[], face: number): Vec2[] {
  return tiles[face]?.ring ?? [];
}

/** Unit left normal of a→b, or null if they coincide */
function leftNormal(a: Vec2, b: Vec2): Vec2 | null {
  const dx = b.x - a.x, dy = b.y - a.y;
  const l = Math.hypot(dx, dy);
  if (l < 1e-9) return null;
  return { x: -dy / l, y: dx / l };
}

/** String-pull a chain within each tile. Corner hops between tiles are kept and vertices only removed. */
function straightenChain(
  nodes: number[],
  graph: CornerRouteGraph,
  faceOf: number[],
  tiles: TilePoly[],
): number[] {
  if (nodes.length < 3) return nodes.slice();
  const out: number[] = [];
  let i = 0;
  while (i < nodes.length) {
    const f = faceOf[nodes[i]!] ?? -1;
    let j = i;
    while (j + 1 < nodes.length && (faceOf[nodes[j + 1]!] ?? -1) === f) j++;
    if (out.length === 0 || out[out.length - 1] !== nodes[i]) out.push(nodes[i]!);
    if (f < 0 || j === i) {
      for (let k = i + 1; k <= j; k++) out.push(nodes[k]!); // battery node / single-node run
    } else {
      const ring = tileRing(tiles, f);
      let k = i;
      while (k < j) {
        let t = j;
        // t === k + 1 is a graph edge, always legal, so this terminates
        while (t > k + 1 && !chordOk(graph.pos[nodes[k]!]!, graph.pos[nodes[t]!]!, ring)) t--;
        out.push(nodes[t]!);
        k = t;
      }
    }
    i = j + 1;
  }
  return out;
}

/**
 * Can a straight run join a and b on this tile? Tests the centreline only.
 * Offset rails poke out slightly at corners anyway, the dents are what chords must not cross.
 */
function chordOk(a: Vec2, b: Vec2, ring: Vec2[]): boolean {
  return segInsidePolygon(a, b, ring);
}

/** Pull a chain's end toward its leg pad. Only the first 90% is tested since the pad sits on the ring. */
function straightenTail(
  nodes: number[],
  pad: Vec2,
  graph: CornerRouteGraph,
  faceOf: number[],
  tiles: TilePoly[],
): number[] {
  if (nodes.length < 2) return nodes;
  const last = nodes[nodes.length - 1]!;
  const f = faceOf[last] ?? -1;
  if (f < 0) return nodes;
  const ring = tileRing(tiles, f);
  // Earliest node still on the pad's tile that can see the pad directly.
  let s = nodes.length - 1;
  while (s > 0 && (faceOf[nodes[s - 1]!] ?? -1) === f) s--;
  for (let t = s; t < nodes.length - 1; t++) {
    const a = graph.pos[nodes[t]!]!;
    const near = { x: a.x + (pad.x - a.x) * 0.9, y: a.y + (pad.y - a.y) * 0.9 };
    if (segInsidePolygon(a, near, ring)) return nodes.slice(0, t + 1);
  }
  return nodes;
}

interface OffsetOpts {
  /** Normal forced at the first point, from the parent junction */
  startNormal?: Vec2 | null;
  /** Zero offset at the first point (battery pad) */
  taperStart?: boolean;
  /** Zero offset at the last point (leg pad) */
  taperEnd?: boolean;
  /** Miter cap in units of |off|, bevel past it */
  miterLimit?: number;
}

/** Offset a polyline by signed off with mitered joins, so segments share endpoints. +off is PWR. */
function offsetPolyline(ptsIn: Vec2[], off: number, opts: OffsetOpts = {}): Vec2[] {
  const miterLimit = opts.miterLimit ?? 1.25;
  // drop repeated points, a zero-length segment has no normal
  const pts: Vec2[] = [];
  for (const p of ptsIn) {
    const q = pts[pts.length - 1];
    if (!q || Math.hypot(p.x - q.x, p.y - q.y) > 1e-7) pts.push(p);
  }
  if (pts.length < 2) return pts;

  const m = pts.length - 1; // segment count
  const u: Vec2[] = [];
  const n: Vec2[] = [];
  for (let i = 0; i < m; i++) {
    const a = pts[i]!, b = pts[i + 1]!;
    const l = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    u.push({ x: (b.x - a.x) / l, y: (b.y - a.y) / l });
    n.push({ x: -(b.y - a.y) / l, y: (b.x - a.x) / l });
  }
  const at = (p: Vec2, nrm: Vec2, s: number): Vec2 => ({ x: p.x + nrm.x * s, y: p.y + nrm.y * s });
  const ramp = 2 * Math.abs(off);
  const firstLen = Math.hypot(pts[1]!.x - pts[0]!.x, pts[1]!.y - pts[0]!.y);
  const lastLen = Math.hypot(pts[m]!.x - pts[m - 1]!.x, pts[m]!.y - pts[m - 1]!.y);
  // With both ends tapered on a single segment there must be room for two ramps.
  const bothOnOneSeg = m === 1 && opts.taperStart === true && opts.taperEnd === true;
  const room = (len: number): boolean => len > (bothOnOneSeg ? 2 * ramp : ramp);

  const out: Vec2[] = [];
  const startNrm = opts.startNormal ?? n[0]!;
  if (opts.taperStart) {
    out.push(pts[0]!); // exactly on the pad
    if (room(firstLen)) out.push(at({ x: pts[0]!.x + u[0]!.x * ramp, y: pts[0]!.y + u[0]!.y * ramp }, startNrm, off));
  } else {
    out.push(at(pts[0]!, startNrm, off));
  }

  for (let i = 1; i < m; i++) {
    const nPrev = n[i - 1]!, nCur = n[i]!;
    const sx = nPrev.x + nCur.x, sy = nPrev.y + nCur.y;
    const sl = Math.hypot(sx, sy);
    if (sl < 1e-6) { // 180° hairpin, no meaningful miter
      out.push(at(pts[i]!, nCur, off));
      continue;
    }
    const mx = sx / sl, my = sy / sl;
    const c = mx * nCur.x + my * nCur.y; // cos(θ/2)
    const L = c > 1e-9 ? off / c : Infinity;
    // +off on the left normal lands inside a left turn and outside a right turn
    const turn = u[i - 1]!.x * u[i]!.y - u[i - 1]!.y * u[i]!.x;
    const inner = turn !== 0 && (turn > 0) === (off > 0);
    // Always miter inside a turn: a bevel there doubles back and hooks the tape.
    // The miter limit only guards against spikes on the outside.
    if (inner || Math.abs(L) <= miterLimit * Math.abs(off)) {
      // tight inner corner: cap the miter at the neighbouring vertices
      const segPrev = Math.hypot(pts[i]!.x - pts[i - 1]!.x, pts[i]!.y - pts[i - 1]!.y);
      const segCur = Math.hypot(pts[i + 1]!.x - pts[i]!.x, pts[i + 1]!.y - pts[i]!.y);
      const cap = Math.max(Math.abs(off), Math.min(segPrev, segCur));
      const Lc = Math.sign(L) * Math.min(Math.abs(L), cap);
      out.push({ x: pts[i]!.x + mx * Lc, y: pts[i]!.y + my * Lc });
    } else {
      out.push(at(pts[i]!, nPrev, off)); // bevel: still contiguous, just chamfered
      out.push(at(pts[i]!, nCur, off));
    }
  }

  const nLast = n[m - 1]!;
  if (opts.taperEnd) {
    if (room(lastLen)) {
      out.push(at({ x: pts[m]!.x - u[m - 1]!.x * ramp, y: pts[m]!.y - u[m - 1]!.y * ramp }, nLast, off));
    }
    out.push(pts[m]!); // exactly on the pad
  } else {
    out.push(at(pts[m]!, nLast, off));
  }
  return out;
}

interface Dijkstra {
  dist: number[];
  prev: number[];
}

/** Single-source shortest paths, binary-heap Dijkstra */
function dijkstra(graph: CornerRouteGraph, source: number): Dijkstra {
  const n = graph.pos.length;
  const dist = new Array<number>(n).fill(Infinity);
  const prev = new Array<number>(n).fill(-1);
  dist[source] = 0;
  const heap = new MinHeap();
  heap.push(source, 0);
  while (heap.size > 0) {
    const u = heap.pop();
    const du = dist[u]!;
    for (const { to, w } of graph.adj[u]!) {
      const nd = du + w;
      if (nd < dist[to]!) {
        dist[to] = nd;
        prev[to] = u;
        heap.push(to, nd);
      }
    }
  }
  return { dist, prev };
}

/** Small binary min-heap. Stale entries are skipped by the caller. */
class MinHeap {
  private nodes: number[] = [];
  private prio: number[] = [];

  get size(): number {
    return this.nodes.length;
  }

  push(node: number, priority: number): void {
    this.nodes.push(node);
    this.prio.push(priority);
    this.bubbleUp(this.nodes.length - 1);
  }

  pop(): number {
    const top = this.nodes[0]!;
    const lastN = this.nodes.pop()!;
    const lastP = this.prio.pop()!;
    if (this.nodes.length > 0) {
      this.nodes[0] = lastN;
      this.prio[0] = lastP;
      this.bubbleDown(0);
    }
    return top;
  }

  private bubbleUp(i: number): void {
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.prio[parent]! <= this.prio[i]!) break;
      this.swap(i, parent);
      i = parent;
    }
  }

  private bubbleDown(i: number): void {
    const n = this.nodes.length;
    for (;;) {
      const l = 2 * i + 1, r = 2 * i + 2;
      let small = i;
      if (l < n && this.prio[l]! < this.prio[small]!) small = l;
      if (r < n && this.prio[r]! < this.prio[small]!) small = r;
      if (small === i) break;
      this.swap(i, small);
      i = small;
    }
  }

  private swap(a: number, b: number): void {
    [this.nodes[a], this.nodes[b]] = [this.nodes[b]!, this.nodes[a]!];
    [this.prio[a], this.prio[b]] = [this.prio[b]!, this.prio[a]!];
  }
}
