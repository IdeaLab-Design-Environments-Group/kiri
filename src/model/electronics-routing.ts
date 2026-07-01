/**
 * Auto-router for the LED tool: flat pattern + Circuit in, PWR/GND copper traces out, in flat mm.
 * Grows a shortest-path tree per net over corner waypoints so hinge midpoints stay clear for LEDs.
 */
import {
  type Circuit,
  type CornerRouteGraph,
  type GapEdge,
  type GapGraph,
  type Led,
  type RoutedCircuit,
  type Trace2D,
  type Vec2,
  cornerRouteGraph,
  dist2,
  flatFaces,
  gapForLed,
  gapGraph,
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

/** Plan copper routes for circuit over the flat pattern */
export function planRoutes(fold: FoldFile, circuit: Circuit): RoutedCircuit {
  const faces = flatFaces(fold);
  const gaps = gapGraph(fold, faces);
  const graph = cornerRouteGraph(fold, faces);
  const centroid = (face: number): Vec2 => faces[face]?.centroid ?? { x: 0, y: 0 };

  const ledPoints = circuit.leds.map((led) => {
    const gap = gapForLed(gaps.gaps, led);
    return gap ? gap.point : { x: 0, y: 0 };
  });
  const batteryFace = circuit.battery && circuit.battery.face >= 0 && circuit.battery.face < faces.length
    ? circuit.battery.face
    : null;
  const batteryPoint = batteryFace != null ? centroid(batteryFace) : null;

  const traces: Trace2D[] = [];
  const unreachable: number[] = [];
  const placed = placeLeds(gaps, circuit.leds, faces.length, unreachable);
  if (batteryFace == null || placed.length === 0) {
    return { ledPoints, batteryPoint, terminals: null, traces, unreachable };
  }

  // virtual battery node linked to the battery tile's corners
  const batteryNode = graph.pos.length;
  graph.pos.push(batteryPoint!);
  graph.adj.push([]);
  for (const cn of graph.cornerNodes[batteryFace] ?? []) {
    const w = dist2(batteryPoint!, graph.pos[cn]!);
    graph.adj[batteryNode]!.push({ to: cn, w });
    graph.adj[cn]!.push({ to: batteryNode, w });
  }

  const terminals = batteryTerminals(batteryPoint!, placed, graph);
  planTwoNet(graph, batteryNode, terminals, placed, traces, unreachable);
  return { ledPoints, batteryPoint, terminals, traces, unreachable };
}

/** Battery +/− pads, offset either side of the centre across the direction the wiring heads */
function batteryTerminals(
  batteryCentre: Vec2,
  placed: PlacedLed[],
  graph: CornerRouteGraph,
): { pwr: Vec2; gnd: Vec2 } {
  // mean LED leg position gives the out direction
  let mx = 0, my = 0;
  for (const p of placed) { mx += (p.aLeg.x + p.bLeg.x) / 2; my += (p.aLeg.y + p.bLeg.y) / 2; }
  mx = mx / placed.length - batteryCentre.x;
  my = my / placed.length - batteryCentre.y;
  let ax = -my, ay = mx; // perpendicular to the out-direction
  const al = Math.hypot(ax, ay);
  if (al < 1e-6) { ax = 1; ay = 0; } else { ax /= al; ay /= al; }
  const half = railOffset(graph) * 4; // clearly separate squares (railOffset is the rail spacing)
  return {
    pwr: { x: batteryCentre.x + ax * half, y: batteryCentre.y + ay * half },
    gnd: { x: batteryCentre.x - ax * half, y: batteryCentre.y - ay * half },
  };
}

/** Shortest-path tree from the battery, emitted as offset PWR/GND strips plus leg stubs. */
function planTwoNet(
  graph: CornerRouteGraph,
  battery: number,
  terminals: { pwr: Vec2; gnd: Vec2 },
  placed: PlacedLed[],
  traces: Trace2D[],
  unreachable: number[],
): void {
  const dj = dijkstra(graph, battery);
  const off = railOffset(graph);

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
  emitTree(graph, dj, battery, terminals.pwr, pwrTargets, "pwr", +off, traces);
  emitTree(graph, dj, battery, terminals.gnd, gndTargets, "gnd", -off, traces);
}

/** PWR/GND strip separation in flat mm, scaled to pattern size */
function railOffset(graph: CornerRouteGraph): number {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of graph.pos) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  const diag = Math.hypot(maxX - minX, maxY - minY) || 1;
  return diag * 0.006;
}

/** Emit a net's tree edges and leg stubs, offset by off. Battery edges start at the net's terminal pad. */
function emitTree(
  graph: CornerRouteGraph,
  dj: Dijkstra,
  battery: number,
  anchor: Vec2,
  targets: { node: number; leg: Vec2 }[],
  net: "pwr" | "gnd",
  off: number,
  traces: Trace2D[],
): void {
  const posOf = (node: number): Vec2 => (node === battery ? anchor : graph.pos[node]!);
  const edges = new Map<string, [number, number]>();
  for (const t of targets) {
    let cur = t.node;
    while (cur !== battery) {
      const prev = dj.prev[cur]!;
      if (prev === -1) break;
      const key = cur < prev ? `${cur}_${prev}` : `${prev}_${cur}`;
      if (!edges.has(key)) edges.set(key, [Math.min(cur, prev), Math.max(cur, prev)]);
      cur = prev;
    }
  }
  for (const [, [u, v]] of edges) {
    traces.push({ net, points: offsetSeg(posOf(u), posOf(v), off) });
  }
  // short stub from the reached corner onto the leg pad
  for (const t of targets) {
    traces.push({ net, points: offsetSeg(posOf(t.node), t.leg, off) });
  }
}

/** Two-point segment offset sideways by off */
function offsetSeg(a: Vec2, b: Vec2, off: number): Vec2[] {
  const dx = b.x - a.x, dy = b.y - a.y;
  const l = Math.hypot(dx, dy) || 1;
  const nx = (-dy / l) * off, ny = (dx / l) * off;
  return [{ x: a.x + nx, y: a.y + ny }, { x: b.x + nx, y: b.y + ny }];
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
