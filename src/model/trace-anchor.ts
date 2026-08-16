/** Anchors flat copper to mesh triangles so it follows the fold. Points off the material are dropped. */
import { type FlatFace, type Vec2, pointInFace } from "./electronics.js";
import type { Trace2D } from "./electronics-routing.js";

/** One trace, with every point expressed against the mesh instead of the flat plane. */
export interface AnchoredTrace {
  net: "pwr" | "gnd";
  points: { tri: [number, number, number]; bary: [number, number, number] }[];
}

/** Pin traces to faces, which must be the flat faces of the pattern being folded */
export function anchorTraces(traces: Trace2D[], faces: FlatFace[]): AnchoredTrace[] {
  const out: AnchoredTrace[] = [];
  for (const t of traces) {
    const points: AnchoredTrace["points"] = [];
    for (const p of t.pts) {
      const pinned = anchorPoint(p, faces);
      if (pinned) points.push(pinned);
    }
    // a single point can't be drawn as a run
    if (points.length >= 2) out.push({ net: t.net, points });
  }
  return out;
}

/** Pin one point: its face, a triangle of that face, and the weights in it */
function anchorPoint(
  p: Vec2,
  faces: FlatFace[],
): { tri: [number, number, number]; bary: [number, number, number] } | null {
  const fi = pointInFace(faces, p);
  const face = fi >= 0 ? faces[fi] : undefined;
  if (!face || face.verts.length < 3) return null;

  // fan the face from its first corner and find the triangle holding the point
  for (let k = 1; k + 1 < face.verts.length; k++) {
    const a = face.poly[0]!, b = face.poly[k]!, c = face.poly[k + 1]!;
    const w = barycentric(p, a, b, c);
    if (!w) continue;
    const inside = w[0] >= -1e-9 && w[1] >= -1e-9 && w[2] >= -1e-9;
    if (!inside) continue;
    return { tri: [face.verts[0]!, face.verts[k]!, face.verts[k + 1]!], bary: w };
  }

  // on a boundary every test can miss by a hair, so take the least negative fan triangle
  let best: { tri: [number, number, number]; bary: [number, number, number] } | null = null;
  let bestErr = Infinity;
  for (let k = 1; k + 1 < face.verts.length; k++) {
    const w = barycentric(p, face.poly[0]!, face.poly[k]!, face.poly[k + 1]!);
    if (!w) continue;
    const err = Math.min(0, w[0]) + Math.min(0, w[1]) + Math.min(0, w[2]);
    if (-err < bestErr) {
      bestErr = -err;
      best = { tri: [face.verts[0]!, face.verts[k]!, face.verts[k + 1]!], bary: w };
    }
  }
  return best;
}

/** Weights placing `p` in triangle abc, or null when the triangle is degenerate. */
function barycentric(
  p: Vec2,
  a: Vec2,
  b: Vec2,
  c: Vec2,
): [number, number, number] | null {
  const v0x = b.x - a.x, v0y = b.y - a.y;
  const v1x = c.x - a.x, v1y = c.y - a.y;
  const den = v0x * v1y - v1x * v0y;
  if (Math.abs(den) < 1e-12) return null;
  const px = p.x - a.x, py = p.y - a.y;
  const wb = (px * v1y - v1x * py) / den;
  const wc = (v0x * py - px * v0y) / den;
  return [1 - wb - wc, wb, wc];
}
