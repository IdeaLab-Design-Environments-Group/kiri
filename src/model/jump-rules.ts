/**
 * Jump checks: ends on material, both on the same place along one cut, lands clear of other nets.
 * Faults are WireFaults. Units are flat pattern units, mm only via weedFloorFor.
 */
import { pointInFace, type FlatFace, type Vec2 } from "./electronics.js";
import type { SheetSpec } from "./fold-strain.js";
import { pairContaining, type FoldAdjacency, type LipPairFlat } from "./fold-adjacency.js";
import { jumpLandTraces } from "./manual-jump.js";
import { gapNeeded, weedFloorFor } from "./net-clearance.js";
import { segNearSeg } from "./trace-geometry.js";
import type { Jump, Trace2D } from "./trace-types.js";
import type { WireFault } from "./wire-rules.js";

/**
 * Max offset along the seam between a jump's two ends, in tape widths.
 * Must agree with corridor-jumps.ts, which puts lip nodes at u = 1/4, 3/4 on both lips (zero skew).
 */
export const JUMP_SKEW_TAPES = 1;

/** Pattern info checkJump needs */
export interface JumpRuleContext {
  /** Which cuts the folding rejoins. A jump may only follow these. */
  adjacency: FoldAdjacency;
  /** Tape width in pattern units, as WireContext.tapeW. Lands are one tape long. */
  tapeW: number;
  /** Tape width in mm, to convert the weed floor to pattern units */
  tapeMm: number;
  /** Material, for the weed floor */
  sheet: SheetSpec;
  faces: FlatFace[];
}

/**
 * Faults for jump j against routed copper and other jumps.
 * routed must not include j's own lands. Not a delta like checkWire: every clash here is this jump's.
 */
export function checkJump(
  j: Jump,
  ctx: JumpRuleContext,
  routed: Trace2D[],
  others: Jump[],
): WireFault[] {
  const faults: WireFault[] = [];
  const ends: Vec2[] = [j.a, j.b];
  const faceOf = ends.map((p) => pointInFace(ctx.faces, p));

  unanchored(j, ends, faceOf, faults);
  // adjacency only makes sense when both ends are on a face, unanchored is reported already
  if (faceOf[0]! >= 0 && faceOf[1]! >= 0) notAdjacent(j, ctx, faults);
  landClash(j, ctx, ends, faceOf, routed, others, faults);

  return faults;
}

/**
 * Each end's land from jumpLandTraces (same geometry the canvas and export use), null if unanchored.
 * An unanchored end's land is off material, so measuring it would add a bogus clash.
 */
function landsOf(j: Jump, ctx: JumpRuleContext, faceOf: number[]): (Trace2D | null)[] {
  const lands = jumpLandTraces([j], ctx.tapeW, ctx.faces);
  return faceOf.map((fi, i) => (fi >= 0 ? lands[i] ?? null : null));
}

/** Ends on no face. Also why the adjacency test is skipped. */
function unanchored(j: Jump, ends: Vec2[], faceOf: number[], out: WireFault[]): void {
  ends.forEach((p, i) => {
    if (faceOf[i]! >= 0) return;
    out.push({
      kind: "jump-unanchored",
      at: p,
      why: "this end of the jump rests on no material — there is nothing here to solder a land to",
      ...(j.id ? { jump: j.id } : {}),
    });
  });
}

/**
 * Fault if the ends are not on the two lips of one cut at the same place along it.
 * pair === -1 comes from manual-jump.ts and is trusted as is.
 */
function notAdjacent(j: Jump, ctx: JumpRuleContext, out: WireFault[]): void {
  const say = (why: string): void => {
    out.push({ kind: "jump-not-adjacent", at: j.a, why, ...(j.id ? { jump: j.id } : {}) });
  };
  if (j.pair === -1) {
    say("the two ends of this jump are not the two lips of one cut — folding never brings them together");
    return;
  }
  const ra = pairContaining(ctx.adjacency, j.a, ctx.tapeW);
  const rb = pairContaining(ctx.adjacency, j.b, ctx.tapeW);
  if (!ra || !rb) {
    say("an end of this jump is not on a cut lip — a jump may only join the two lips of one cut");
    return;
  }
  if (ra.pair !== rb.pair) {
    say("the two ends of this jump are on lips of different cuts — folding never brings them together");
    return;
  }
  if (ra.side === rb.side) {
    say("both ends of this jump are on the same lip of one cut — a jump has to cross the cut, not follow it");
    return;
  }
  const pair = ctx.adjacency.pairs[ra.pair];
  if (!pair) return;
  const skew = Math.abs(ra.u - rb.u) * seamLength(pair);
  if (skew > JUMP_SKEW_TAPES * ctx.tapeW) {
    say("the two ends of this jump are far apart along the seam — folding puts them at opposite ends of the cut");
  }
}

/** Seam length as the mean of its two lips' flat lengths, which can differ by rounding */
function seamLength(pair: LipPairFlat): number {
  const la = Math.hypot(pair.lipA[1].x - pair.lipA[0].x, pair.lipA[1].y - pair.lipA[0].y);
  const lb = Math.hypot(pair.lipB[1].x - pair.lipB[0].x, pair.lipB[1].y - pair.lipB[0].y);
  return (la + lb) / 2;
}

/**
 * Lands too close to other nets' copper or other jumps' lands, using gapNeeded and weedFloorFor.
 * Same net is fine. At most one fault per end per offending net.
 */
function landClash(
  j: Jump,
  ctx: JumpRuleContext,
  ends: Vec2[],
  faceOf: number[],
  routed: Trace2D[],
  others: Jump[],
  out: WireFault[],
): void {
  const weed = weedFloorFor(ctx.tapeW, ctx.tapeMm, ctx.sheet);
  const lands = landsOf(j, ctx, faceOf);
  const foreign: Trace2D[] = [];
  for (const t of routed) {
    if (t.net === j.net || t.pts.length < 2) continue;
    foreign.push(t);
  }
  for (const o of others) {
    if (o.net === j.net || (j.id !== undefined && o.id === j.id)) continue;
    const oFace = [o.a, o.b].map((p) => pointInFace(ctx.faces, p));
    for (const land of landsOf(o, ctx, oFace)) {
      if (land) foreign.push(land);
    }
  }

  lands.forEach((land, i) => {
    if (!land) return;
    const seg = land.pts;
    const seen = new Set<string>();
    for (const t of foreign) {
      if (seen.has(t.net)) continue;
      const need = gapNeeded(ctx.tapeW, t.width ?? ctx.tapeW, weed);
      let hit = false;
      for (let k = 1; k < t.pts.length && !hit; k++) {
        hit = segNearSeg(seg[0]!, seg[1]!, t.pts[k - 1]!, t.pts[k]!) < need;
      }
      if (!hit) continue;
      seen.add(t.net);
      out.push({
        kind: "jump-land-clash",
        at: ends[i]!,
        why: `this jump's solder land lies on the ${t.net} copper — the wire would short the two nets together`,
        net: t.net,
        ...(j.id ? { jump: j.id } : {}),
      });
    }
  });
}
