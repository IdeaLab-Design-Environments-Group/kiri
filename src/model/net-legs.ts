/**
 * Lays one leg: densify near parts, assign widths, test clearance, try a bend if refused.
 * layPath splits a path at seam jumps and lays each piece with layLeg.
 */
import { type FlatFace, type Vec2, pointInFace } from "./electronics.js";
import type { Corridor, CorridorBridge, Jump, PadField, Trace2D } from "./trace-types.js";
import type { FoldAdjacency } from "./fold-adjacency.js";
import type { PadObstacle } from "./netlist.js";
import { jumpHopBetween } from "./corridor-jumps.js";
import { ptKey, sub, unit } from "./trace-geometry.js";
import { narrowedTo } from "./pad-landing.js";
import {
  type Laid,
  blamedFor,
  clearOf,
  padCapAt,
  padHitBy,
  ptSegDist,
} from "./net-clearance.js";

/** Face under a terminal, -1 if the pad is off every face */
export function faceOfPoint(faces: FlatFace[], p: Vec2): number {
  return pointInFace(faces, p);
}

/**
 * Leg widths per point, narrowed at an end on a real pad. outlineStrip tapers between points.
 * undefined when neither end narrows.
 */
/**
 * Add points where a leg passes near a part, so the width follows the part's pitch.
 * Widths are per point, so a single hop from pad to face centre would smear into a wedge.
 */
export function densifyNearFields(pts: Vec2[], tapeW: number, fields: PadField[]): Vec2[] {
  if (!fields.length || pts.length < 2) return pts;
  const step = tapeW / 2;
  const out: Vec2[] = [pts[0]!];
  for (let i = 1; i < pts.length; i++) {
    const a = out[out.length - 1]!, b = pts[i]!;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    // only split segments within reach of some field
    const near = fields.some((f) => ptSegDist(f.at, a, b) <= f.reach + tapeW);
    if (near && len > step) {
      // cap points per segment
      const n = Math.min(Math.ceil(len / step), 64);
      for (let k = 1; k < n; k++) {
        out.push({ x: a.x + ((b.x - a.x) * k) / n, y: a.y + ((b.y - a.y) * k) / n });
      }
    }
    out.push(b);
  }
  return out;
}

export function legWidths(
  pts: Vec2[], tapeW: number, startPad?: number, endPad?: number,
  /** Metal near this leg, see PadField in electronics-routing.ts */
  fields: PadField[] = [],
  /** Max width at each point from foreign pads, see padCapAt */
  cap?: (p: Vec2) => number,
): number[] | undefined {
  const start = startPad !== undefined && startPad < tapeW ? startPad : null;
  const end = endPad !== undefined && endPad < tapeW ? endPad : null;
  // narrow every point by field distance, so the leg stays narrow over the part.
  // fields give the target part's pitch, cap gives room past pads this leg isn't landing on.
  const ws = pts.map((p) => Math.min(narrowedTo(tapeW, p, fields), cap ? cap(p) : tapeW));
  if (start !== null) ws[0] = Math.min(ws[0] ?? tapeW, start);
  if (end !== null) ws[ws.length - 1] = Math.min(ws[ws.length - 1] ?? tapeW, end);
  // no narrowing: return no widths so plain legs render as before
  return ws.some((w) => w < tapeW) ? ws : undefined;
}

/** Everything a leg is checked against, bundled for layLeg */
export interface LegRules {
  others: Laid[];
  clearance: number;
  tapeW: number;
  fields: PadField[];
  pads: PadObstacle[];
  padGap: number;
  netId: string;
  /** This net's pad centres, see padIsMine */
  own: Vec2[];
  faces: FlatFace[];
}

/**
 * Sideways detour steps for a refused leg. Inside a tile a leg is a straight chord,
 * so one bend lets it come in clear of the pins either side of its target.
 */
const DETOUR_STEPS = 6;
const DETOUR_STEP_TAPES = 0.6;

/** True if a path clears other nets and every foreign pad */
export function pathOk(
  pts: Vec2[], widths: number[] | undefined, r: LegRules,
): { ok: true } | { ok: false; cuts: string | null } {
  const wAt = (k: number): number => widths?.[k] ?? r.tapeW;
  for (let k = 1; k < pts.length; k++) {
    const a = pts[k - 1]!, b = pts[k]!;
    const cuts = blamedFor(a, b, r.others, r.clearance, wAt(k - 1), wAt(k), r.tapeW);
    if (cuts !== null || !clearOf(a, b, r.others, r.clearance, wAt(k - 1), wAt(k), r.tapeW)) {
      return { ok: false, cuts };
    }
    // pads too, the check above only sees other nets' runs
    const over = padHitBy(a, b, r.pads, r.netId, r.padGap, wAt(k - 1), wAt(k), r.own);
    // blame the pad's net if any. Unwired pins belong to nobody.
    if (over) return { ok: false, cuts: over.net };
  }
  return { ok: true };
}

/** Lay a leg a to b through mid, narrowed past pads and bent aside if needed. Straight path tried first. */
export function layLeg(
  a: Vec2, b: Vec2, mid: Vec2[],
  padWidthA: number | undefined, padWidthB: number | undefined,
  r: LegRules,
): { ok: true; pts: Vec2[]; widths?: number[] } | { ok: false; cuts: string | null } {
  const cap = (p: Vec2): number => padCapAt(p, r.pads, r.netId, r.padGap, r.tapeW, r.own);
  const build = (way: Vec2[]): { pts: Vec2[]; widths?: number[] } => {
    // densify so widths follow the part's pitch and the gate sees the cut copper
    const pts = densifyNearFields([a, ...way, b], r.tapeW, r.fields);
    const widths = legWidths(pts, r.tapeW, padWidthA, padWidthB, r.fields, cap);
    return { pts, ...(widths ? { widths } : {}) };
  };

  const straight = build(mid);
  const first = pathOk(straight.pts, straight.widths, r);
  if (first.ok) return { ok: true, ...straight };

  // bend the last hop, the one landing on the pad, so the leg comes in from the side
  const from = mid.length ? mid[mid.length - 1]! : a;
  const dx = b.x - from.x, dy = b.y - from.y;
  const L = Math.hypot(dx, dy);
  if (L > 1e-9) {
    const px = -dy / L, py = dx / L;
    for (let step = 1; step <= DETOUR_STEPS; step++) {
      const off = step * DETOUR_STEP_TAPES * r.tapeW;
      for (const sign of [1, -1]) {
        const w = { x: from.x + dx / 2 + px * sign * off, y: from.y + dy / 2 + py * sign * off };
        // skip waypoints off the material
        if (faceOfPoint(r.faces, w) < 0) continue;
        const bent = build([...mid, w]);
        if (pathOk(bent.pts, bent.widths, r).ok) return { ok: true, ...bent };
      }
    }
  }
  return { ok: false, cuts: first.cuts };
}

/**
 * Split a corridor path at jumps into on-sheet pieces and the hops between them.
 * Bridges stay inside a piece. pieces.length is hops.length + 1.
 */
export function splitAtJumps(
  c: Corridor,
  path: string[],
): { pieces: string[][]; hops: { from: string; to: string; hop: CorridorBridge }[] } {
  const pieces: string[][] = [];
  const hops: { from: string; to: string; hop: CorridorBridge }[] = [];
  let piece: string[] = [];
  for (let k = 0; k < path.length; k++) {
    const key = path[k]!;
    if (k > 0) {
      const hop = jumpHopBetween(c, path[k - 1]!, key);
      if (hop) {
        hops.push({ from: path[k - 1]!, to: key, hop });
        pieces.push(piece);
        piece = [];
      }
    }
    piece.push(key);
  }
  pieces.push(piece);
  return { pieces, hops };
}

/**
 * Lip directions for a routed jump's folded ribbon, dirA for pa and dirB for pb.
 * The lip is the nearer of the pair, since jump nodes sit a hair inside their face.
 */
function lipDirsFor(adj: FoldAdjacency, pair: number, pa: Vec2, pb: Vec2): { dirA?: Vec2; dirB?: Vec2 } {
  const lp = adj.pairs[pair];
  if (!lp) return {};
  const dA = unit(sub(lp.lipA[1], lp.lipA[0]));
  const dB = unit(sub(lp.lipB[1], lp.lipB[0]));
  const onA = ptSegDist(pa, lp.lipA[0], lp.lipA[1]) <= ptSegDist(pa, lp.lipB[0], lp.lipB[1]);
  void pb;
  return onA ? { dirA: dA, dirB: dB } : { dirA: dB, dirB: dA };
}

/**
 * Lay a corridor path, splitting at each seam jump. With no jumps this is the same as layLeg.
 * One refused piece fails the leg. Pieces end at lip nodes. Lands are added by the caller.
 */
export function layPath(
  c: Corridor,
  a: Vec2, b: Vec2, mid: Vec2[],
  padWidthA: number | undefined, padWidthB: number | undefined,
  r: LegRules,
  /** Cuts the folded artifact rejoins, or null to disable jumps */
  adjacency: FoldAdjacency | null = null,
): { ok: true; traces: Trace2D[]; jumps: Jump[] } | { ok: false; cuts: string | null } {
  const laid = (leg: { pts: Vec2[]; widths?: number[] }): Trace2D =>
    ({ net: r.netId, pts: leg.pts, ...(leg.widths ? { widths: leg.widths } : {}) });

  const split = adjacency?.pairs.length ? splitAtJumps(c, mid.map(ptKey)) : null;
  if (!adjacency || !split || !split.hops.length) {
    const leg = layLeg(a, b, mid, padWidthA, padWidthB, r);
    return leg.ok ? { ok: true, traces: [laid(leg)], jumps: [] } : leg;
  }

  // pieces are consecutive stretches of mid, so walk it
  let at = 0;
  const runs: Vec2[][] = split.pieces.map((p) => {
    const seg = mid.slice(at, at + p.length);
    at += p.length;
    return seg;
  });

  const traces: Trace2D[] = [];
  for (let i = 0; i < runs.length; i++) {
    const nodes = runs[i]!;
    const first = i === 0, last = i === runs.length - 1;
    const from = first ? a : nodes[0]!;
    const to = last ? b : nodes[nodes.length - 1]!;
    const inner = nodes.slice(first ? 0 : 1, last ? nodes.length : nodes.length - 1);
    // two jumps meeting at one land: single-node piece, nothing to lay
    if (!inner.length && Math.hypot(to.x - from.x, to.y - from.y) < 1e-12) continue;
    const leg = layLeg(from, to, inner, first ? padWidthA : undefined, last ? padWidthB : undefined, r);
    if (!leg.ok) return leg;
    traces.push(laid(leg));
  }

  const jumps: Jump[] = split.hops.map((h, k) => {
    const pa = runs[k]![runs[k]!.length - 1]!, pb = runs[k + 1]![0]!;
    const pair = h.hop.pair ?? -1;
    return { a: pa, b: pb, net: r.netId, pair, source: "routed", ...lipDirsFor(adjacency, pair, pa, pb) };
  });
  return { ok: true, traces, jumps };
}
