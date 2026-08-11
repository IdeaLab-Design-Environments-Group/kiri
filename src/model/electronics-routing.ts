/**
 * Auto-router for the LED tool: flat pattern + Circuit in, PWR/GND copper traces out, in flat mm.
 * Both nets ride one shared tree, per-LED polarity and approach are searched to cut crossings.
 */
import {
  type Circuit,
  type CornerRouteGraph,
  type FlatFace,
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
 * Plan copper routes. Searches per LED which leg carries PWR and which waypoint each net arrives through.
 * Only the approach can change which side of the rail pair a pad lands on (house.fkld: 3 to 2 crossings).
 */
export function planRoutes(fold: FoldFile, circuit: Circuit): RoutedCircuit {
  const faces = flatFaces(fold);
  const gaps = gapGraph(fold, faces);

  const ledPoints = circuit.leds.map((led) => {
    const gap = gapForLed(gaps.gaps, led);
    return gap ? gap.point : { x: 0, y: 0 };
  });
  const batteryFace = circuit.battery && circuit.battery.face >= 0 && circuit.battery.face < faces.length
    ? circuit.battery.face
    : null;
  const batteryPoint = batteryFace != null ? faces[batteryFace]?.centroid ?? { x: 0, y: 0 } : null;

  const unreachable: number[] = [];
  const placed = placeLeds(gaps, circuit.leds, faces.length, unreachable);
  if (batteryFace == null || placed.length === 0) {
    const seed = placed.map(() => SEED_DECISION);
    return {
      ledPoints,
      ledPads: padsForLeds(circuit.leds.length, placed, seed),
      batteryPoint,
      terminals: null,
      traces: [],
      unreachable,
    };
  }

  const ctx = buildCtx(fold, faces, gaps, batteryFace, batteryPoint!, placed, unreachable);
  const dec = searchDecisions(ctx);
  return {
    ledPoints,
    ledPads: padsForLeds(circuit.leds.length, placed, dec),
    batteryPoint,
    terminals: ctx.terminals,
    traces: emitAll(ctx, dec),
    unreachable,
  };
}

/** Search-invariant state: geometry, the shared tree, and the terminals */
interface RouteCtx {
  graph: CornerRouteGraph;
  tiles: TilePoly[];
  /** Virtual battery node, spliced into graph */
  battery: number;
  terminals: { pwr: Vec2; gnd: Vec2 };
  dj: Dijkstra;
  faceOf: number[];
  off: number;
  /** One slot per LED with a gap, aligned with placed */
  slots: Slot[];
  paths: PathCache;
}

/** One LED's options: pads and the ring nodes each net may arrive through */
interface Slot {
  led: PlacedLed;
  /** False when a leg's tile is cut off from the battery */
  routable: boolean;
  a: Approach;
  b: Approach;
}

/** Ways copper can reach one leg pad, plus the pad */
interface Approach {
  /** Ring nodes on the pad's own tile: `[dent, cornerStart, cornerEnd]`, deduped. */
  nodes: number[];
  pad: Vec2;
}

type PathCache = Map<string, number[] | null>;

/**
 * Build everything the search holds fixed: geometry, graph with battery, the tree, and the terminals.
 * Terminals are symmetric in the two legs, so the search cannot change the PWR/GND sides.
 */
function buildCtx(
  fold: FoldFile,
  faces: FlatFace[],
  gaps: GapGraph,
  batteryFace: number,
  batteryPoint: Vec2,
  placed: PlacedLed[],
  unreachable: number[],
): RouteCtx {
  const graph = cornerRouteGraph(fold, faces);
  // pinched gray tiles the straightener keeps chords inside
  const tiles = tilePolys(fold, faces);
  // diagonal from flat faces, to match the tape width used by the modal and SVG export
  const diag = boundsDiagonal(faces.flatMap((f) => f.poly));

  // Battery node links to every ring node on its own tile, corners and edge midpoints.
  // The pinched ring is star-shaped about its centroid so these runs stay on the gray.
  const battery = graph.pos.length;
  graph.pos.push(batteryPoint);
  graph.adj.push([]);
  for (const rn of graph.ringNodes[batteryFace] ?? []) {
    const w = dist2(batteryPoint, graph.pos[rn]!);
    graph.adj[battery]!.push({ to: rn, w });
    graph.adj[rn]!.push({ to: battery, w });
  }

  const dj = dijkstra(graph, battery);
  const slots: Slot[] = placed.map((led) => {
    const a = approachFor(graph, faces, tiles, led.gap, led.aFace, led.aLeg, dj);
    const b = approachFor(graph, faces, tiles, led.gap, led.bFace, led.bLeg, dj);
    const routable = a.nodes.length > 0 && b.nodes.length > 0;
    if (!routable) unreachable.push(led.index); // a leg tile is cut off from the battery within the body
    return { led, routable, a, b };
  });

  return {
    graph,
    tiles,
    battery,
    terminals: batteryTerminals(batteryPoint, placed, graph, batteryFace, diag),
    dj,
    faceOf: faceOfNode(graph),
    off: railOffsetFor(diag),
    slots,
    paths: new Map(),
  };
}

/**
 * Ring nodes copper may arrive through: the hinge's dent node or either end corner.
 * A corner enters the tile with the opposite rotational sense, which polarity alone cannot change.
 */
function approachFor(
  graph: CornerRouteGraph,
  faces: FlatFace[],
  tiles: TilePoly[],
  gap: GapEdge,
  face: number,
  pad: Vec2,
  dj: Dijkstra,
): Approach {
  const ring = graph.ringNodes[face] ?? [];
  const verts = faces[face]?.verts ?? [];
  const reachable = (n: number): boolean => dj.dist[n] !== Infinity;
  const nodes: number[] = [];
  const push = (n: number | undefined): void => {
    if (n != null && reachable(n) && !nodes.includes(n)) nodes.push(n);
  };
  // Only offer a corner if its stub stays on the gray (same 90% test as straightenTail).
  const stubStaysOnTile = (n: number | undefined): boolean => {
    if (n == null) return false;
    const ringPoly = tileRing(tiles, face);
    if (ringPoly.length < 3) return true; // no tile to test against, leave it to the router
    const a = graph.pos[n]!;
    const near = { x: a.x + (pad.x - a.x) * 0.9, y: a.y + (pad.y - a.y) * 0.9 };
    return segInsidePolygon(a, near, ringPoly);
  };

  const n = verts.length;
  for (let k = 0; k < n; k++) {
    const va = verts[k]!, vb = verts[(k + 1) % n]!;
    const hit = (va === gap.verts[0] && vb === gap.verts[1]) || (va === gap.verts[1] && vb === gap.verts[0]);
    if (!hit) continue;
    push(ring[2 * k + 1]); // dent is always offered so the seed is unchanged
    for (const corner of [ring[2 * k], ring[(2 * k + 2) % ring.length]]) {
      if (stubStaysOnTile(corner)) push(corner);
    }
    break;
  }
  if (nodes.length === 0) {
    // degenerate face or hinge not found: fall back to nearest reachable node
    let best: number | null = null, bestD = Infinity;
    for (const r of ring) {
      if (!reachable(r)) continue;
      const d = dist2(graph.pos[r]!, pad);
      if (d < bestD) { bestD = d; best = r; }
    }
    if (best != null) nodes.push(best);
  }
  return { nodes, pad };
}

/** Per-LED choice: which leg carries PWR, and each net's approach */
interface Decision {
  /** Mount the LED reversed so the b leg carries PWR */
  rev: boolean;
  /** Index into the a-leg approach nodes */
  iA: number;
  /** Index into the b-leg approach nodes */
  iB: number;
}

/** Default: authored polarity, arriving through the dent node */
const SEED_DECISION: Decision = { rev: false, iA: 0, iB: 0 };

/** Each LED's pads as routed, aligned with circuit.leds (zeroes if the gap is gone). */
function padsForLeds(
  ledCount: number,
  placed: PlacedLed[],
  dec: Decision[],
): { pwr: Vec2; gnd: Vec2 }[] {
  const pads = Array.from({ length: ledCount }, () => ({ pwr: { x: 0, y: 0 }, gnd: { x: 0, y: 0 } }));
  placed.forEach((p, s) => {
    pads[p.index] = (dec[s] ?? SEED_DECISION).rev
      ? { pwr: p.bLeg, gnd: p.aLeg }
      : { pwr: p.aLeg, gnd: p.bLeg };
  });
  return pads;
}

/** Emit both nets for one set of decisions */
function emitAll(ctx: RouteCtx, dec: Decision[]): Trace2D[] {
  const traces: Trace2D[] = [];
  const pwrPaths: number[][] = [], pwrPads: Vec2[] = [];
  const gndPaths: number[][] = [], gndPads: Vec2[] = [];
  ctx.slots.forEach((slot, s) => {
    if (!slot.routable) return;
    const d = dec[s] ?? SEED_DECISION;
    // rev swaps which net serves which leg, approach indices stay with their leg
    const forPwr = d.rev ? slot.b : slot.a;
    const forGnd = d.rev ? slot.a : slot.b;
    const iPwr = d.rev ? d.iB : d.iA;
    const iGnd = d.rev ? d.iA : d.iB;
    const pPath = straightPath(ctx, forPwr.nodes[iPwr % forPwr.nodes.length]!, forPwr.pad);
    const gPath = straightPath(ctx, forGnd.nodes[iGnd % forGnd.nodes.length]!, forGnd.pad);
    if (pPath) { pwrPaths.push(pPath); pwrPads.push(forPwr.pad); }
    if (gPath) { gndPaths.push(gPath); gndPads.push(forGnd.pad); }
  });
  emitFromPaths(ctx, pwrPaths, pwrPads, ctx.terminals.pwr, "pwr", +ctx.off, traces);
  emitFromPaths(ctx, gndPaths, gndPads, ctx.terminals.gnd, "gnd", -ctx.off, traces);
  return traces;
}

/** PWR/GND crossing count. Aborts past cap, with a bounding-box reject before the exact test. */
function countNetCrossings(traces: Trace2D[], cap = Infinity): number {
  const segs = (net: "pwr" | "gnd"): { a: Vec2; b: Vec2; lo: Vec2; hi: Vec2 }[] => {
    const out: { a: Vec2; b: Vec2; lo: Vec2; hi: Vec2 }[] = [];
    for (const t of traces) {
      if (t.net !== net) continue;
      for (let i = 1; i < t.points.length; i++) {
        const a = t.points[i - 1]!, b = t.points[i]!;
        out.push({
          a, b,
          lo: { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y) },
          hi: { x: Math.max(a.x, b.x), y: Math.max(a.y, b.y) },
        });
      }
    }
    return out;
  };
  const pwr = segs("pwr"), gnd = segs("gnd");
  let n = 0;
  for (const p of pwr) {
    for (const g of gnd) {
      if (p.hi.x < g.lo.x || g.hi.x < p.lo.x || p.hi.y < g.lo.y || g.hi.y < p.lo.y) continue;
      if (segsProperlyIntersect(p.a, p.b, g.a, g.b)) {
        n++;
        if (n >= cap) return n;
      }
    }
  }
  return n;
}

/** Total trace length, the last tie-break */
function totalLength(traces: Trace2D[]): number {
  let l = 0;
  for (const t of traces) {
    for (let i = 1; i < t.points.length; i++) {
      l += Math.hypot(t.points[i]!.x - t.points[i - 1]!.x, t.points[i]!.y - t.points[i - 1]!.y);
    }
  }
  return l;
}

/** Search budget per plan. Runs on every edit and again for SVG export. */
const MAX_SWEEPS = 6;
const MAX_EVALS = 128;

/**
 * Pick LED polarity and net approaches to minimise crossings. Only strict improvements are accepted,
 * so a crossing-free circuit is left untouched. After sweep one, only LEDs in a crossing are retried.
 */
function searchDecisions(ctx: RouteCtx): Decision[] {
  const dec: Decision[] = ctx.slots.map(() => ({ ...SEED_DECISION }));
  const routable = ctx.slots.flatMap((s, i) => (s.routable ? [i] : []));
  if (routable.length === 0) return dec;

  let bestCross = countNetCrossings(emitAll(ctx, dec));
  let evals = 1;

  // First improvement in LED order. Best improvement spends the budget scanning before committing.
  for (let sweep = 0; sweep < MAX_SWEEPS && bestCross > 0 && evals < MAX_EVALS; sweep++) {
    let improved = false;
    for (const slot of routable) {
      if (evals >= MAX_EVALS) break;
      for (const move of movesFor(ctx.slots[slot]!, dec[slot]!)) {
        if (evals >= MAX_EVALS) break;
        const saved = dec[slot]!;
        dec[slot] = move;
        const traces = emitAll(ctx, dec);
        evals++;
        const cross = countNetCrossings(traces, bestCross);
        if (cross < bestCross) { // strict descent, no sideways moves
          bestCross = cross;
          improved = true;
          break; // keep it: `dec[slot]` already holds `move`
        }
        dec[slot] = saved;
      }
    }
    if (!improved) break; // local optimum
  }
  return dec;
}

/** All alternative decisions for one LED, reversal first so a tight budget tries the cheap move first */
function movesFor(slot: Slot, cur: Decision): Decision[] {
  const out: Decision[] = [];
  const add = (rev: boolean, iA: number, iB: number): void => {
    if (rev === cur.rev && iA === cur.iA && iB === cur.iB) return;
    out.push({ rev, iA, iB });
  };
  add(!cur.rev, cur.iA, cur.iB); // the old lever, on its own
  for (const rev of [cur.rev, !cur.rev]) {
    for (let iA = 0; iA < slot.a.nodes.length; iA++) {
      for (let iB = 0; iB < slot.b.nodes.length; iB++) add(rev, iA, iB);
    }
  }
  return out;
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

/** Rail offset as a fraction of tape width: centrelines 1.1 tape widths apart at any scale */
function railOffsetFor(diag: number): number {
  return tapeWidthForDiag(diag) * 0.55;
}

/** One contiguous run of points, flagged if it ends on a leg pad */
interface Chain {
  points: Vec2[];
  endsOnPad: boolean;
}

/** Straightened node path from battery to node, pulled toward pad. Cached per (node, pad) for both nets. */
function straightPath(ctx: RouteCtx, node: number, pad: Vec2): number[] | null {
  const key = `${node}|${ptKey(pad)}`;
  const hit = ctx.paths.get(key);
  if (hit !== undefined) return hit;
  const nodes = pathFromBattery(ctx.dj, ctx.battery, node);
  const out = nodes
    ? straightenTail(
        straightenChain(nodes, ctx.graph, ctx.faceOf, ctx.tiles),
        pad, ctx.graph, ctx.faceOf, ctx.tiles,
      )
    : null;
  ctx.paths.set(key, out);
  return out;
}

/**
 * Emit a net as mitered polylines. Straighten each battery-to-pad path first, then merge by prefix,
 * so both nets get identical centrelines on shared corridors and the rails stay parallel.
 */
function emitFromPaths(
  ctx: RouteCtx,
  nodePaths: number[][],
  pads: Vec2[],
  anchor: Vec2,
  net: "pwr" | "gnd",
  off: number,
  traces: Trace2D[],
): void {
  if (nodePaths.length === 0) return;
  // battery node resolves to this net's own terminal pad
  const posOf = (node: number): Vec2 => (node === ctx.battery ? anchor : ctx.graph.pos[node]!);

  const paths: Vec2[][] = nodePaths.map((nodes, i) => {
    const pts = nodes.map(posOf);
    pts.push(pads[i]!); // the leg stub is the path's last segment, not a separate trace
    return pts;
  });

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
