/**
 * Hand-drawn jumps and their solder lands. Ends are WireVertex like manual-wire.ts.
 * A jump with a dangling end is dropped. Non-adjacent ends still resolve, with pair === -1.
 */
import { pointInFace, type FlatFace, type Vec2 } from "./electronics.js";
import { tapeOnBody } from "./corridor.js";
import type { Trace2D } from "./electronics-routing.js";
import type { Jump } from "./trace-types.js";
import type { FoldAdjacency, LipPairFlat } from "./fold-adjacency.js";
import { pairContaining } from "./fold-adjacency.js";
import { resolveVertex, type WireContext, type WireVertex } from "./manual-wire.js";

/** A jump the author drew. No pts or width: the only copper is a tape-wide land at each end. */
export interface ManualJump {
  /** Stable id. Canvas selects by it, and it is the net when none is set. */
  id: string;
  a: WireVertex;
  b: WireVertex;
  /** Net this jump carries. Falls back to the jump id, but the jump tool should set it. */
  net?: string;
}

/** WireContext plus fold adjacency */
export interface JumpContext extends WireContext {
  /** Lips the folded artifact brings together, foldAdjacency(fold, faces) */
  adjacency: FoldAdjacency;
}

/** Land length and minimum land length, in tape widths */
const LAND_TAPES = 1;
const LAND_MIN_TAPES = 0.5;

const EPS = 1e-9;

/** Unit vector along a lip, lip[0] to lip[1]. Zero for a degenerate lip. */
function lipDir(lip: [Vec2, Vec2]): Vec2 {
  const dx = lip[1].x - lip[0].x, dy = lip[1].y - lip[0].y;
  const L = Math.hypot(dx, dy);
  return L < EPS ? { x: 0, y: 0 } : { x: dx / L, y: dy / L };
}

/** Lip of pair on the given side */
function lipOf(pair: LipPairFlat, side: "A" | "B"): [Vec2, Vec2] {
  return side === "A" ? pair.lipA : pair.lipB;
}

/**
 * Resolve a jump, or null if an end no longer attaches. pair is -1 if the ends are not on one pair's lips.
 * Reach is one tape width. dirA/dirB are the lip directions, unset when pair is -1.
 */
export function resolveJump(j: ManualJump, ctx: JumpContext): Jump | null {
  const a = resolveVertex(j.a, ctx);
  const b = resolveVertex(j.b, ctx);
  if (!a || !b) return null;

  const out: Jump = { a, b, net: j.net ?? j.id, pair: -1, source: "drawn", id: j.id };
  const onA = pairContaining(ctx.adjacency, a, ctx.tapeW);
  const onB = pairContaining(ctx.adjacency, b, ctx.tapeW);
  if (!onA || !onB || onA.pair !== onB.pair || onA.side === onB.side) return out;

  const pair = ctx.adjacency.pairs[onA.pair];
  if (!pair) return out;
  out.pair = onA.pair;
  out.dirA = lipDir(lipOf(pair, onA.side));
  out.dirB = lipDir(lipOf(pair, onB.side));
  return out;
}

/** All hand-drawn jumps. Deterministic, like manualTraces. */
export function manualJumps(ctx: JumpContext): Jump[] {
  const out: Jump[] = [];
  for (const j of ctx.circuit.jumps ?? []) {
    const resolved = resolveJump(j, ctx);
    if (resolved) out.push(resolved);
  }
  return out;
}

/**
 * Jump labels, index-aligned with jumps. J<n> numbers distinct seams by pair order,
 * so jumps across the same cut share a label.
 */
export function jumpLabels(jumps: Jump[]): string[] {
  const pairs = [...new Set(jumps.map((j) => j.pair))].sort((a, b) => a - b);
  const nth = new Map(pairs.map((p, i) => [p, i + 1]));
  return jumps.map((j) => `J${nth.get(j.pair)}`);
}

/**
 * Solder lands, one two-point Trace2D per end, a then b. Each runs inward toward its face centroid,
 * one tape long, halved until tapeOnBody accepts it, down to half a tape. Off-sheet ends run along +x.
 */
export function jumpLandTraces(jumps: Jump[], tapeW: number, faces: FlatFace[]): Trace2D[] {
  const out: Trace2D[] = [];
  for (const j of jumps) {
    out.push(land(j.a, j.net, tapeW, faces));
    out.push(land(j.b, j.net, tapeW, faces));
  }
  return out;
}

/** One land from p toward its face centroid, as long as the material allows */
function land(p: Vec2, net: string, tapeW: number, faces: FlatFace[]): Trace2D {
  const dir = inward(p, faces);
  const min = tapeW * LAND_MIN_TAPES;
  const at = (len: number): Vec2 => ({ x: p.x + dir.x * len, y: p.y + dir.y * len });
  let len = tapeW * LAND_TAPES;
  while (!tapeOnBody(faces, tapeW, p, at(len))) {
    if (len <= min + EPS) { len = min; break; }
    len = Math.max(len / 2, min);
  }
  return { pts: [{ x: p.x, y: p.y }, at(len)], net, width: tapeW };
}

/** Unit vector from p toward its face centroid, +x if on no face */
function inward(p: Vec2, faces: FlatFace[]): Vec2 {
  const fi = pointInFace(faces, p);
  const face = fi >= 0 ? faces[fi] : undefined;
  if (!face) return { x: 1, y: 0 };
  const dx = face.centroid.x - p.x, dy = face.centroid.y - p.y;
  const L = Math.hypot(dx, dy);
  return L < EPS ? { x: 1, y: 0 } : { x: dx / L, y: dy / L };
}
