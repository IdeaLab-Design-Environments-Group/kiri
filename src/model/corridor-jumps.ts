/**
 * Corridor hops across a cut whose lips rejoin when folded, soldered as jumps after folding.
 * Flat length is free and there's no strain band. Restates nudgeInto and addNode to avoid an import cycle.
 */
import { type FlatFace, type Vec2, pointInFace } from "./electronics.js";
import type { Corridor, CorridorBridge } from "./trace-types.js";
import type { FoldAdjacency } from "./fold-adjacency.js";
import { add, len, ptKey, scale, sub, unit } from "./trace-geometry.js";

/**
 * Cost of one jump in pattern diagonals. Above one bad crease, well below a bridge.
 * Sweeping 0.25 to 20 gave the same plans on every bundled pattern, so this is a choice in that range.
 */
export const JUMP_TOLL_DIAGS = 1.0;

/** Lip positions for jumps, the hinge quarter points. Same u on both lips so ends line up on the fold. */
const EDGE_CROSSINGS = [1 / 4, 3 / 4];

/** Nudge `p` toward the face centroid so it's inside. Copy of corridor.ts nudgeInto. */
function nudgeInto(p: Vec2, f: FlatFace): Vec2 {
  const toC = sub(f.centroid, p);
  const d = len(toC);
  if (d < 1e-12) return p;
  return add(p, scale(unit(toC), d * 1e-6));
}

/** Register `p` as a waypoint of face `fi`, like a bridge lip node. Existing points gain an owner. */
function addNode(c: Corridor, fi: number, p: Vec2): string {
  const key = ptKey(p);
  if (!c.point.has(key)) {
    c.point.set(key, p);
    c.mids.get(fi)?.push(p);
  }
  const owners = c.faceOf.get(key) ?? [];
  if (!owners.includes(fi)) owners.push(fi);
  c.faceOf.set(key, owners);
  return key;
}

/** One direction of a jump. Caller adds both, like bridges. */
function link(c: Corridor, from: string, to: string, price: number, pair: number): void {
  const list = c.bridges.get(from) ?? [];
  if (!list.some((l) => l.to === to)) list.push({ to, price, band: 0, kind: "jump", pair });
  c.bridges.set(from, list);
}

/**
 * Add jump hops for `adjacency`, two nodes per lip at EDGE_CROSSINGS, linked both ways.
 * Call after bridges, before chords. Skips pairs off the material. `bandCap` is unused.
 */
export function addJumpLinks(
  c: Corridor,
  faces: FlatFace[],
  adjacency: FoldAdjacency,
  diag: number,
  bandCap: number,
  tollDiags: number = adjacency.tollDiags ?? JUMP_TOLL_DIAGS,
): void {
  void bandCap;
  const price = tollDiags * diag;
  adjacency.pairs.forEach((pair, p) => {
    const fa = faces[pair.faceA], fb = faces[pair.faceB];
    if (!fa || !fb) return;
    for (const u of EDGE_CROSSINGS) {
      const pa = nudgeInto(add(pair.lipA[0], scale(sub(pair.lipA[1], pair.lipA[0]), u)), fa);
      const pb = nudgeInto(add(pair.lipB[0], scale(sub(pair.lipB[1], pair.lipB[0]), u)), fb);
      if (pointInFace(faces, pa) < 0 || pointInFace(faces, pb) < 0) continue;
      const ka = addNode(c, pair.faceA, pa);
      const kb = addNode(c, pair.faceB, pb);
      if (ka === kb) continue; // a degenerate pair whose two lips round to one node: no hop to make
      link(c, ka, kb, price, p);
      link(c, kb, ka, price, p);
    }
  });
}

/** Jump between two node keys, or null. Bridges aren't jumps and return null. */
export function jumpHopBetween(c: Corridor, from: string, to: string): CorridorBridge | null {
  for (const b of c.bridges.get(from) ?? []) {
    if (b.to === to && b.kind === "jump") return b;
  }
  return null;
}
