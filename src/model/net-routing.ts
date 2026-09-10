/**
 * Netlist router: each net is a tree over the corridor graph, routed one at a time, hardest first.
 * Used nodes only get a toll, so the clearOf gate alone prevents shorts. Unroutable nets are reported.
 */
import type { Circuit, FlatFace, GapEdge, Vec2 } from "./electronics.js";
// import from the owning modules, the router imports this file
import { FOLD_PENALTY_FRAC, TAPE_MM } from "./tape-width.js";
import { STRAIN_BAND_CAP } from "./fold-strain.js";
import { buildCorridor, searchCorridor } from "./corridor.js";
import { patternDiag, ptKey } from "./trace-geometry.js";
import type { Corridor, Jump, PadField, Trace2D } from "./trace-types.js";
import type { FoldAdjacency } from "./fold-adjacency.js";
// author jumps and their lands. manual-jump.ts doesn't import this file, so no cycle.
import { jumpLandTraces, manualJumps } from "./manual-jump.js";
import { DEFAULT_SHEET, type SheetSpec } from "./fold-strain.js";
import { resolveNetlist, type NetPoint, type NetlistFault, type PadObstacle, type ResolvedNet } from "./netlist.js";
// clearance gate and leg layer, both leaves that don't import back
import { type Laid, padClearanceFor, weedFloorFor } from "./net-clearance.js";
import { type LegRules, faceOfPoint, layPath } from "./net-legs.js";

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
  /** Tap onto the same-id bus rail. Kept out of stranded since a failed tap strands no pad. */
  railTap: "none" | "laid" | "failed";
  /**
   * Ratsnest lines for connections that were not made, absent when the net routed whole.
   * Computed here since stranded indexes ResolvedNet.points, which the view lacks.
   */
  ratsnest?: [Vec2, Vec2][];
  /** Seam jumps this net's routes take. Absent when none. */
  jumps?: Jump[];
}

export interface NetRouting {
  nets: RoutedNet[];
  /** All nets' copper, flattened for cut files and canvas */
  traces: Trace2D[];
  /** Seam jumps across all nets, soldered after folding. Empty without adjacency. Lands are in traces. */
  jumps: Jump[];
  /** Number of orderings tried. Diagnostic for the rip-up search. */
  orders: number;
}

/** Rotations of the hardest-first order to try */
const MAX_ORDERS = 4;

/** Extra orders the rip-up search may request. Cheap when routing succeeds, and blame names the blocker. */
const RIPUP_TRIES = 6;

/** Minimum spanning tree over straight-line distance, approximating corridor cost */
function spanningEdges(points: NetPoint[], joined: [number, number][] = []): [number, number][] {
  // author-joined pair enters the tree with its mate at no cost and emits no edge
  const mates = new Map<number, number[]>();
  for (const [i, j] of joined) {
    mates.set(i, [...(mates.get(i) ?? []), j]);
    mates.set(j, [...(mates.get(j) ?? []), i]);
  }
  const inTree: number[] = [];
  const rest = new Set(points.map((_, i) => i));
  const admit = (i: number): void => {
    if (!rest.has(i)) return;
    rest.delete(i);
    inTree.push(i);
    for (const m of mates.get(i) ?? []) admit(m);
  };
  const out: [number, number][] = [];
  admit(0);
  while (rest.size) {
    let best = Infinity, bi = 0, bj = 0;
    for (const i of inTree) {
      for (const j of rest) {
        const d = Math.hypot(points[i]!.at.x - points[j]!.at.x, points[i]!.at.y - points[j]!.at.y);
        if (d < best) { best = d; bi = i; bj = j; }
      }
    }
    out.push([bi, bj]);
    admit(bj);
  }
  return out;
}

/** Two points of one net the author already joined by a drawn jump. The tree treats them as connected. */
export interface PreJoin {
  net: string;
  a: Vec2;
  b: Vec2;
}

/**
 * Candidate tap points onto the net's rail, cheapest first: every pad projected onto every rail segment.
 * The nearest is often pinched against the other rail, so the caller takes the first that routes clear.
 */
function tapCandidates(points: NetPoint[], rails: Vec2[][]): { from: number; at: Vec2 }[] {
  const out: { from: number; at: Vec2; d: number }[] = [];
  points.forEach((p, i) => {
    for (const line of rails) {
      for (let k = 1; k < line.length; k++) {
        const a = line[k - 1]!, b = line[k]!;
        const dx = b.x - a.x, dy = b.y - a.y, L = dx * dx + dy * dy;
        const t = L ? Math.max(0, Math.min(1, ((p.at.x - a.x) * dx + (p.at.y - a.y) * dy) / L)) : 0;
        const at = { x: a.x + t * dx, y: a.y + t * dy };
        out.push({ from: i, at, d: Math.hypot(p.at.x - at.x, p.at.y - at.y) });
      }
    }
  });
  // sort by distance, ties by position, so rail order can't move the tap
  out.sort((x, y) => x.d - y.d || x.at.x - y.at.x || x.at.y - y.at.y || x.from - y.from);
  return out.slice(0, TAP_TRIES).map(({ from, at }) => ({ from, at }));
}

/** Rail anchors to try before the tap fails. Each is one corridor search. */
const TAP_TRIES = 12;

/** Add a polyline's corridor nodes to the claimed set */
function claim(pts: Vec2[], into: Set<string>): void {
  for (const p of pts) into.add(ptKey(p));
}

/**
 * Ratsnest lines for one net: each stranded terminal to the nearest point on the net's own copper,
 * else to the nearest reached terminal, else to any other terminal.
 */
function ratsnestFor(net: ResolvedNet, stranded: number[], laid: Trace2D[]): [Vec2, Vec2][] {
  if (!stranded.length) return [];
  const ptSeg = (p: Vec2, a: Vec2, b: Vec2): Vec2 => {
    const ax = b.x - a.x, ay = b.y - a.y, l2 = ax * ax + ay * ay;
    const t = l2 < 1e-18 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * ax + (p.y - a.y) * ay) / l2));
    return { x: a.x + ax * t, y: a.y + ay * t };
  };
  const out: [Vec2, Vec2][] = [];
  const isStranded = new Set(stranded);
  for (const i of stranded) {
    const from = net.points[i]?.at;
    if (!from) continue;
    let best: Vec2 | null = null;
    let bestD = Infinity;
    const offer = (q: Vec2): void => {
      const d = Math.hypot(q.x - from.x, q.y - from.y);
      if (d > 1e-12 && d < bestD) { bestD = d; best = q; }
    };
    for (const t of laid) for (let k = 1; k < t.pts.length; k++) offer(ptSeg(from, t.pts[k - 1]!, t.pts[k]!));
    if (!best) {
      // net laid nothing: fall back to a terminal, preferring a reached one
      net.points.forEach((p, j) => { if (j !== i && !isStranded.has(j)) offer(p.at); });
      if (!best) net.points.forEach((p, j) => { if (j !== i) offer(p.at); });
    }
    if (best) out.push([from, best]);
  }
  return out;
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
  /** Tape width in pattern units, used wherever the leg isn't tapering */
  tapeW: number,
  /** Metal near these legs, so a run stays narrow while over a part */
  fields: PadField[],
  /** All pads, so a leg doesn't cross one or run wider than the room beside it */
  pads: PadObstacle[],
  /** Min gap from a run's edge to a foreign pad, see PAD_CLEARANCE_MM */
  padGap: number,
  /** Cuts the folded artifact rejoins, so a leg may cross one. null keeps legs on the sheet. */
  adjacency: FoldAdjacency | null,
  /** Pairs of this net's point indices already joined by the author, see PreJoin */
  joined: [number, number][],
): {
  traces: Trace2D[];
  stranded: number[];
  used: Set<string>;
  /** Laid copper with widths, same objects as traces */
  lines: Trace2D[];
  /** Nets blocking this net's unreached terminals, in blame order */
  blame: string[];
  /** Whether there was a rail to tap and whether the tap leg reached it */
  tapped: "none" | "laid" | "failed";
  /** Seam jumps the legs took. Empty without adjacency. */
  jumps: Jump[];
} {
  const traces: Trace2D[] = [];
  const stranded: number[] = [];
  const jumps: Jump[] = [];
  const used = new Set<string>();
  const lines: Trace2D[] = [];
  const blame: string[] = [];
  const accuse = (who: string | null): void => {
    if (who && who !== net.id && !blame.includes(who)) blame.push(who);
  };
  const faceOf = net.points.map((p) => faceOfPoint(faces, p.at));
  const own = net.points.map((p) => p.at);

  // own rail is not an obstacle since the tap ends on it. Other rails still are.
  const mine = theirs.filter((l) => l.rail === net.id).map((l) => l.pts);
  const others = theirs.filter((l) => l.rail !== net.id);
  const rules: LegRules = { others, clearance, tapeW, fields, pads, padGap, netId: net.id, own, faces };

  // pads off the material are stranded once
  faceOf.forEach((f, i) => { if (f < 0) stranded.push(i); });

  for (const [i, j] of spanningEdges(net.points, joined)) {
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
    // last hop onto pad b is appended after the search, so check it here.
    // layPath splits at seam crossings and returns the hop as a jump. No adjacency means one leg.
    const leg = layPath(c, a, b, mid, net.points[i]!.padWidth, net.points[j]!.padWidth, rules, adjacency);
    if (!leg.ok) {
      if (!stranded.includes(j)) stranded.push(j);
      accuse(leg.cuts);
      continue;
    }
    for (const trace of leg.traces) {
      claim(trace.pts, used);
      lines.push(trace);
      traces.push(trace);
    }
    jumps.push(...leg.jumps);
  }

  // tap: one more leg from a pad onto the net's own rail, same corridor and clearance. See tapCandidates.
  const candidates = tapCandidates(net.points, mine);
  let tapped: "none" | "laid" | "failed" = candidates.length ? "failed" : "none";
  for (const tap of candidates) {
    const from = faceOf[tap.from]!;
    const onto = faceOfPoint(faces, tap.at);
    if (from < 0 || onto < 0) continue;
    const a = net.points[tap.from]!.at;
    const mid =
      from === onto
        ? []
        : searchCorridor(c, from, onto, blocked, new Map(), null, false, a, null, used, null);
    if (from !== onto && !mid.length) continue;
    // only the pad end tapers, tap.at is on the rail
    const tapLeg = layPath(c, a, tap.at, mid, net.points[tap.from]!.padWidth, undefined, rules, adjacency);
    if (!tapLeg.ok) {
      accuse(tapLeg.cuts);
      continue;
    }
    for (const trace of tapLeg.traces) {
      claim(trace.pts, used);
      lines.push(trace);
      traces.push(trace);
    }
    jumps.push(...tapLeg.jumps);
    tapped = "laid";
    break;
  }
  return { traces, stranded, used, lines, blame, tapped, jumps };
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
  /** Bus runs tagged by rail net. A matching net may tap its rail. Still passed in obstacles for other nets. */
  rails: { net: string; pts: Vec2[]; widths?: number[] }[] = [],
  /**
   * Pad metal for every part, see PadField. Keeps legs narrow over parts so nets reach adjacent pins.
   * Empty plans at full tape width. Append new params, never insert.
   */
  fields: PadField[] = [],
  /**
   * All pads as copper no other net may cross, see PadObstacle in netlist.ts.
   * Refuses legs over a pad and narrows legs passing one. Empty disables. Append params, never insert.
   */
  pads: PadObstacle[] = [],
  /** Cap on crease strain bands minimised first, see strainBand. 0 is plain cost and the default. */
  bandCap: number = STRAIN_BAND_CAP,
  graded: boolean = true,
  /** Cuts the folded artifact rejoins (fold-adjacency.ts). null disables jumps. Append params, never insert. */
  adjacency: FoldAdjacency | null = null,
  /** Points the author already joined across a seam, per net. See PreJoin. */
  prejoined: PreJoin[] = [],
): NetRouting {
  if (!nets.length) return { nets: [], traces: [], orders: 0, jumps: [] };
  const c = buildCorridor(
    faces, gaps, patternDiag(faces) * FOLD_PENALTY_FRAC, tapeW, sheet, tapeMm, bandCap, graded, adjacency);
  // drawn jump ends are already net points, so nearest lookup finds them exactly
  const joinedIn = (n: ResolvedNet): [number, number][] => {
    const near = (p: Vec2): number => {
      let bi = -1, bd = Infinity;
      n.points.forEach((q, i) => {
        const d = Math.hypot(q.at.x - p.x, q.at.y - p.y);
        if (d < bd) { bd = d; bi = i; }
      });
      return bi;
    };
    const out: [number, number][] = [];
    for (const j of prejoined) {
      if (j.net !== n.id) continue;
      const a = near(j.a), b = near(j.b);
      if (a >= 0 && b >= 0 && a !== b) out.push([a, b]);
    }
    return out;
  };
  const clearance = weedFloorFor(tapeW, tapeMm, sheet);
  const padGap = padClearanceFor(tapeW, tapeMm);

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
    /** Seam jumps the plan needs, second sort key in better */
    jumps: number;
    copper: number;
    /** Per net index, nets blocking its unreached terminals */
    blame: Map<number, string[]>;
  } => {
    const blocked = new Set<string>();
    // node owner, so a failure can name the blocking net
    const owner = new Map<string, string>();
    // seed with immovable copper, net null since bus and hand wires can't be blamed
    const laid: Laid[] = [
      ...obstacles.map((pts) => ({ net: null, pts })),
      // rails keep their widths so nets can pass close where a rail pinches
      ...rails.map((r) => ({
        net: null,
        pts: r.pts,
        rail: r.net,
        ...(r.widths ? { widths: r.widths } : {}),
      })),
    ];
    const out: RoutedNet[] = new Array(nets.length);
    const blame = new Map<number, string[]>();
    let stranded = 0, copper = 0, jumped = 0;
    for (const idx of order) {
      const n = nets[idx]!;
      const r = routeOne(
        n, faces, c, blocked, laid, clearance, owner, tapeW, fields, pads, padGap, adjacency, joinedIn(n));
      jumped += r.jumps.length;
      for (const k of r.used) {
        blocked.add(k);
        if (!owner.has(k)) owner.set(k, n.id);
      }
      // push traces with widths
      laid.push(...r.lines.map((t) => ({ net: n.id, pts: t.pts, ...(t.widths ? { widths: t.widths } : {}) })));
      // failed tap scores as a stranded terminal but isn't added to stranded, see RoutedNet.railTap
      stranded += r.stranded.length + (r.tapped === "failed" ? 1 : 0);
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
      // only suggest a jump if the pattern has a rejoined cut
      const jumpHint = adjacency?.pairs.length ? ", or let a jump rejoin it across a seam" : "";
      const tapWhy =
        r.tapped === "failed"
          ? `"${n.name}" could not be joined to the ${n.name} rail without crossing other copper. ` +
            `The pads on it are wired to each other but not to the battery: move the part, or bridge it ` +
            `to the rail by hand.`
          : "";
      const rats = ratsnestFor(n, r.stranded, r.lines);
      out[idx] = {
        id: n.id,
        name: n.name,
        traces: r.traces,
        stranded: r.stranded,
        railTap: r.tapped,
        ...(r.jumps.length ? { jumps: r.jumps } : {}),
        ...(rats.length ? { ratsnest: rats } : {}),
        ...(tapWhy && !r.stranded.length ? { why: tapWhy } : {}),
        ...(r.stranded.length
          ? {
              why:
                `${r.stranded.length} of ${n.points.length} terminals on "${n.name}" could not be reached ` +
                (inTheWay.length
                  ? `without crossing ${inTheWay.length === 1 ? inTheWay[0] : inTheWay.join(" or ")}. `
                  : `without crossing another net. `) +
                `Copper tape is single-sided, so there is no layer to cross on: move a part, or bridge ` +
                `this net by hand${jumpHint}.` + (tapWhy ? ` ${tapWhy}` : ""),
            }
          : {}),
      };
    }
    return { nets: out, stranded, jumps: jumped, copper, blame };
  };

  /** Plan ordering: fewest stranded, then fewest jumps, then least copper. A jump costs hand soldering. */
  const better = (
    a: { stranded: number; jumps: number; copper: number },
    b: { stranded: number; jumps: number; copper: number } | null,
  ): boolean =>
    !b ||
    a.stranded < b.stranded ||
    (a.stranded === b.stranded &&
      (a.jumps < b.jumps || (a.jumps === b.jumps && a.copper < b.copper)));

  /** Move victim in front of blocker. Same as rip-up, since a route depends only on nets routed before it. */
  const promote = (order: number[], victim: number, blocker: number): number[] => {
    const rest = order.filter((i) => i !== victim);
    const at = rest.indexOf(blocker);
    return [...rest.slice(0, at), victim, ...rest.slice(at)];
  };

  const byId = new Map(nets.map((n, i) => [n.id, i]));
  const seen = new Set<string>();
  let best: { nets: RoutedNet[]; stranded: number; jumps: number; copper: number } | null = null;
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
  return {
    nets: chosen,
    traces: chosen.flatMap((n) => n.traces),
    orders: seen.size,
    jumps: chosen.flatMap((n) => n.jumps ?? []),
  };
}

/**
 * Route declared nets clear of the bus and each other via planNets. Same-id nets tap the tagged bus rails.
 * With adjacency, drawn jumps enter as PreJoins with lands as net points. Router jump lands go in traces.
 */
export function routeDeclaredNets(
  circuit: Circuit,
  faces: FlatFace[],
  gaps: GapEdge[],
  tapeW: number,
  bus: Trace2D[],
  sheet: SheetSpec = DEFAULT_SHEET,
  tapeMm: number = TAPE_MM,
  /** Battery terminal squares for the netlist to route to, see netlist.ts BATTERY_PART */
  batteryPads?: { pwr: Vec2; gnd: Vec2 },
  /** Cuts the folded artifact rejoins. null disables jumps. */
  adjacency: FoldAdjacency | null = null,
): { traces: Trace2D[]; nets: RoutedNet[]; faults: NetlistFault[]; jumps: Jump[] } {
  if (!circuit.nets?.length) return { traces: [], nets: [], faults: [], jumps: [] };
  // keep rail widths so nets clear the narrowed rail
  const rails = bus.map((t) => ({
    net: t.net,
    pts: t.pts,
    ...(t.widths ? { widths: t.widths } : t.width !== undefined ? { widths: t.pts.map(() => t.width!) } : {}),
  }));
  const { nets, faults, fields, pads } =
    resolveNetlist(circuit, tapeW, tapeMm, new Set(rails.map((r) => r.net)), batteryPads);
  if (!nets.length) return { traces: [], nets: [], faults, jumps: [] };
  // drawn jumps on a rejoined cut only. Others are faults for jump-rules.ts.
  const drawn = adjacency
    ? manualJumps({ faces, gaps, circuit, tapeW, adjacency }).filter((j) => j.pair >= 0)
    : [];
  const prejoined: PreJoin[] = drawn.map((j) => ({ net: j.net, a: j.a, b: j.b }));
  // each drawn jump end becomes a net terminal, part -1 since no part owns it
  const withLands = nets.map((n) => {
    const ends = drawn.filter((j) => j.net === n.id).flatMap((j) => [j.a, j.b]);
    return ends.length
      ? { ...n, points: [...n.points, ...ends.map((at) => ({ part: -1, pad: "jump", at }))] }
      : n;
  });
  // Bus goes in as rails only. Passed also as obstacles, the untagged copy blocks every tap.
  const routed = planNets(
    withLands, faces, gaps, tapeW, [], sheet, tapeMm, rails, fields, pads,
    STRAIN_BAND_CAP, true, adjacency, prejoined);
  return {
    traces: [...routed.traces, ...jumpLandTraces(routed.jumps, tapeW, faces)],
    nets: routed.nets,
    faults,
    jumps: routed.jumps,
  };
}
