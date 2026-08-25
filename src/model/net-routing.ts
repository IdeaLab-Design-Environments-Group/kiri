/**
 * Netlist router: each net is a tree over the corridor graph, routed one at a time, hardest first.
 * Used nodes only get a toll, so the clearOf gate alone prevents shorts. Unroutable nets are reported.
 */
import type { FlatFace, GapEdge, Vec2 } from "./electronics.js";
import { pointInFace } from "./electronics.js";
import {
  FOLD_PENALTY_FRAC,
  TAPE_MM,
  buildCorridor,
  patternDiag,
  ptKey,
  searchCorridor,
  type Corridor,
  type Trace2D,
} from "./electronics-routing.js";
import { DEFAULT_SHEET, minWebMm, type SheetSpec } from "./fold-strain.js";
import type { NetPoint, ResolvedNet } from "./netlist.js";

/** Result for one net */
export interface RoutedNet {
  id: string;
  name: string;
  /** Copper laid. Empty if unroutable. */
  traces: Trace2D[];
  /** Indices into points of unreached terminals. Partial routes are kept. */
  stranded: number[];
  /** User-facing reason when anything is stranded */
  why?: string;
}

export interface NetRouting {
  nets: RoutedNet[];
  /** All nets' copper, flattened for cut files and canvas */
  traces: Trace2D[];
  /** Number of orderings tried. Diagnostic for the rip-up search. */
  orders: number;
}

/** Rotations of the hardest-first order to try */
const MAX_ORDERS = 4;

/** Extra orders the rip-up search may request. Cheap when routing succeeds, and blame names the blocker. */
const RIPUP_TRIES = 6;

/** Face under a terminal, -1 if the pad is off every face */
function faceOfPoint(faces: FlatFace[], p: Vec2): number {
  return pointInFace(faces, p);
}

/** Minimum spanning tree over straight-line distance, approximating corridor cost */
function spanningEdges(points: NetPoint[]): [number, number][] {
  const inTree = [0];
  const out: [number, number][] = [];
  const rest = points.map((_, i) => i).slice(1);
  while (rest.length) {
    let best = Infinity, bi = 0, bj = 0;
    for (const i of inTree) {
      for (let k = 0; k < rest.length; k++) {
        const j = rest[k]!;
        const d = Math.hypot(points[i]!.at.x - points[j]!.at.x, points[i]!.at.y - points[j]!.at.y);
        if (d < best) { best = d; bi = i; bj = k; }
      }
    }
    const j = rest.splice(bj, 1)[0]!;
    out.push([bi, j]);
    inTree.push(j);
  }
  return out;
}

/** Segment to segment distance */
function segSegDist(p: Vec2, q: Vec2, r: Vec2, s: Vec2): number {
  const ptSeg = (a: Vec2, b: Vec2, c: Vec2): number => {
    const dx = b.x - a.x, dy = b.y - a.y, L = dx * dx + dy * dy;
    const t = L ? Math.max(0, Math.min(1, ((c.x - a.x) * dx + (c.y - a.y) * dy) / L)) : 0;
    return Math.hypot(c.x - (a.x + t * dx), c.y - (a.y + t * dy));
  };
  return Math.min(ptSeg(p, q, r), ptSeg(p, q, s), ptSeg(r, s, p), ptSeg(r, s, q));
}

/** True if leg a-b stays at least min from every line. Clearance, since non-crossing runs can still touch. */
function clearOf(a: Vec2, b: Vec2, lines: Laid[], min: number): boolean {
  return blamedFor(a, b, lines, min) === null;
}

/** Copper on the sheet and its net. null for the bus and hand wires, which can't be blamed. */
interface Laid {
  net: string | null;
  pts: Vec2[];
}

/** Net whose copper leg a-b comes too close to, or null if clear. Used to reorder. */
function blamedFor(a: Vec2, b: Vec2, lines: Laid[], min: number): string | null {
  for (const line of lines) {
    for (let i = 1; i < line.pts.length; i++) {
      if (segSegDist(a, b, line.pts[i - 1]!, line.pts[i]!) < min) return line.net;
    }
  }
  return null;
}

/**
 * Min spacing between nets in pattern units: a tape width, or the minWebMm weed floor if larger.
 * Floor only binds on thin film (about 0.15mm).
 */
function clearanceFor(tapeW: number, tapeMm: number, sheet: SheetSpec): number {
  if (!(tapeW > 0)) return tapeW;
  const webUnits = (minWebMm(sheet) * tapeW) / tapeMm;
  return Math.max(tapeW, webUnits);
}

/** Add a polyline's corridor nodes to the claimed set */
function claim(pts: Vec2[], into: Set<string>): void {
  for (const p of pts) into.add(ptKey(p));
}

/** Route one net through the corridor, clear of copper laid so far */
function routeOne(
  net: ResolvedNet,
  faces: FlatFace[],
  c: Corridor,
  blocked: Set<string>,
  theirs: Laid[],
  clearance: number,
  /** Owner net of each claimed corridor node, for blame */
  owner: Map<string, string>,
): {
  traces: Trace2D[];
  stranded: number[];
  used: Set<string>;
  lines: Vec2[][];
  /** Nets blocking this net's unreached terminals, in blame order */
  blame: string[];
} {
  const traces: Trace2D[] = [];
  const stranded: number[] = [];
  const used = new Set<string>();
  const lines: Vec2[][] = [];
  const blame: string[] = [];
  const accuse = (who: string | null): void => {
    if (who && who !== net.id && !blame.includes(who)) blame.push(who);
  };
  const faceOf = net.points.map((p) => faceOfPoint(faces, p.at));

  // pads off the material are stranded once
  faceOf.forEach((f, i) => { if (f < 0) stranded.push(i); });

  for (const [i, j] of spanningEdges(net.points)) {
    if (faceOf[i]! < 0 || faceOf[j]! < 0) { if (!stranded.includes(j)) stranded.push(j); continue; }
    const a = net.points[i]!.at, b = net.points[j]!.at;
    // plain searchCorridor: crossing exclusion and per-leg tests gave no extra reach or clearance.
    // The whole-path check below holds the guarantee. blocked is only a toll.
    const mid =
      faceOf[i] === faceOf[j]
        ? []
        : searchCorridor(c, faceOf[i]!, faceOf[j]!, blocked, new Map(), null, false, a, null, used, null);
    if (faceOf[i] !== faceOf[j] && !mid.length) {
      if (!stranded.includes(j)) stranded.push(j);
      // empty route means the faces are disconnected, so blame will usually find nobody
      const free = searchCorridor(c, faceOf[i]!, faceOf[j]!, new Set(), new Map(), null, false, a, null, used, null);
      for (const p of free) accuse(owner.get(ptKey(p)) ?? null);
      continue;
    }
    // last hop onto pad b is appended after the search, so check it here
    const pts = [a, ...mid, b];
    let cuts: string | null = null;
    let hit = false;
    for (let k = 1; k < pts.length && !hit; k++) {
      cuts = blamedFor(pts[k - 1]!, pts[k]!, theirs, clearance);
      hit = cuts !== null || !clearOf(pts[k - 1]!, pts[k]!, theirs, clearance);
    }
    if (hit) {
      if (!stranded.includes(j)) stranded.push(j);
      accuse(cuts);
      continue;
    }
    claim(pts, used);
    lines.push(pts);
    traces.push({ net: net.id, pts });
  }
  return { traces, stranded, used, lines, blame };
}

/**
 * Route all nets, hardest first (most terminals, then span), trying rotations and keeping the best.
 * Scored by stranded terminals, then copper. The sort keeps routing independent of declaration order.
 */
export function planNets(
  nets: ResolvedNet[],
  faces: FlatFace[],
  gaps: GapEdge[],
  tapeW: number,
  /** Immovable copper no net may touch: bus runs and hand wires. A blocked net strands, it does not detour. */
  obstacles: Vec2[][] = [],
  sheet: SheetSpec = DEFAULT_SHEET,
  /** Tape width in mm, from the same call as tapeW. See seatLed. */
  tapeMm: number = TAPE_MM,
): NetRouting {
  if (!nets.length) return { nets: [], traces: [], orders: 0 };
  const c = buildCorridor(faces, gaps, patternDiag(faces) * FOLD_PENALTY_FRAC, tapeW, sheet, tapeMm);
  const clearance = clearanceFor(tapeW, tapeMm, sheet);

  const span = (n: ResolvedNet): number => {
    const xs = n.points.map((p) => p.at.x), ys = n.points.map((p) => p.at.y);
    return Math.hypot(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
  };
  const hardest = nets
    .map((n, i) => i)
    .sort((a, b) => nets[b]!.points.length - nets[a]!.points.length || span(nets[b]!) - span(nets[a]!));

  /** Route all nets in this order */
  const attempt = (order: number[]): {
    nets: RoutedNet[];
    stranded: number;
    copper: number;
    /** Per net index, nets blocking its unreached terminals */
    blame: Map<number, string[]>;
  } => {
    const blocked = new Set<string>();
    // node owner, so a failure can name the blocking net
    const owner = new Map<string, string>();
    // seed with immovable copper, net null since bus and hand wires can't be blamed
    const laid: Laid[] = obstacles.map((pts) => ({ net: null, pts }));
    const out: RoutedNet[] = new Array(nets.length);
    const blame = new Map<number, string[]>();
    let stranded = 0, copper = 0;
    for (const idx of order) {
      const n = nets[idx]!;
      const r = routeOne(n, faces, c, blocked, laid, clearance, owner);
      for (const k of r.used) {
        blocked.add(k);
        if (!owner.has(k)) owner.set(k, n.id);
      }
      laid.push(...r.lines.map((pts) => ({ net: n.id, pts })));
      stranded += r.stranded.length;
      if (r.blame.length) blame.set(idx, r.blame);
      for (const t of r.traces) {
        for (let k = 1; k < t.pts.length; k++) {
          copper += Math.hypot(t.pts[k]!.x - t.pts[k - 1]!.x, t.pts[k]!.y - t.pts[k - 1]!.y);
        }
      }
      // name the blocking net so the author knows what to move
      const inTheWay = r.blame
        .map((id) => nets.find((x) => x.id === id)?.name)
        .filter((x): x is string => !!x);
      out[idx] = {
        id: n.id,
        name: n.name,
        traces: r.traces,
        stranded: r.stranded,
        ...(r.stranded.length
          ? {
              why:
                `${r.stranded.length} of ${n.points.length} terminals on "${n.name}" could not be reached ` +
                (inTheWay.length
                  ? `without crossing ${inTheWay.length === 1 ? inTheWay[0] : inTheWay.join(" or ")}. `
                  : `without crossing another net. `) +
                `Copper tape is single-sided, so there is no layer to cross on: move a part, or bridge ` +
                `this net by hand.`,
            }
          : {}),
      };
    }
    return { nets: out, stranded, copper, blame };
  };

  const better = (
    a: { stranded: number; copper: number },
    b: { stranded: number; copper: number } | null,
  ): boolean => !b || a.stranded < b.stranded || (a.stranded === b.stranded && a.copper < b.copper);

  /** Move victim in front of blocker. Same as rip-up, since a route depends only on nets routed before it. */
  const promote = (order: number[], victim: number, blocker: number): number[] => {
    const rest = order.filter((i) => i !== victim);
    const at = rest.indexOf(blocker);
    return [...rest.slice(0, at), victim, ...rest.slice(at)];
  };

  const byId = new Map(nets.map((n, i) => [n.id, i]));
  const seen = new Set<string>();
  let best: { nets: RoutedNet[]; stranded: number; copper: number } | null = null;
  let queue: number[][] = [];
  for (let rot = 0; rot < Math.min(MAX_ORDERS, hardest.length); rot++) {
    queue.push([...hardest.slice(rot), ...hardest.slice(0, rot)]);
  }

  // rotations first, then blame-driven orders, capped by RIPUP_TRIES
  for (let tries = 0; queue.length && tries < MAX_ORDERS + RIPUP_TRIES; tries++) {
    const order = queue.shift()!;
    const key = order.join(",");
    if (seen.has(key)) continue; // a tried order gives the same answer, routing is deterministic
    seen.add(key);               // whole of the cycle prevention, and it is enough because the routing
                                 // is deterministic in the order alone.
    const got = attempt(order);
    if (better(got, best)) best = got;
    if (got.stranded === 0) break; // nothing left for another order to improve

    // rip-up: put the worst loser before each of its blockers. Lowest index wins ties, so it's deterministic.
    let worst = -1, lost = 0;
    for (const [idx, list] of got.blame) {
      const n = got.nets[idx]?.stranded.length ?? 0;
      if (list.length && (n > lost || (n === lost && worst >= 0 && idx < worst))) { worst = idx; lost = n; }
    }
    if (worst < 0) continue;
    for (const who of got.blame.get(worst)!) {
      const blocker = byId.get(who);
      if (blocker === undefined || blocker === worst) continue;
      const next = promote(order, worst, blocker);
      if (!seen.has(next.join(","))) queue.push(next);
    }
  }
  const chosen = best!.nets;
  return { nets: chosen, traces: chosen.flatMap((n) => n.traces), orders: seen.size };
}
