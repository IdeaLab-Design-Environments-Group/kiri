/** Anchors flat copper to mesh triangles so it follows the fold. Points off the material are dropped. */
import { type FlatFace, type Vec2, pointInFace } from "./electronics.js";
import type { PadPair, Trace2D } from "./electronics-routing.js";
import type { Jump } from "./trace-types.js";

/** A point of the flat pattern, expressed against the mesh: a triangle and the weights inside it. */
export interface AnchorPoint {
  tri: [number, number, number];
  bary: [number, number, number];
}

/** A flat electronics piece as anchored triangles at its cut width, for the folded view */
export interface AnchoredMesh {
  /** Kind for colouring. Fixed names are pieces drawn here, anything else is a net id. */
  kind:
    | "pwr" | "gnd" | "led-pwr" | "led-gnd" | "led-body" | "batt-pwr" | "batt-gnd" | "mark"
    /** Ribbon for a jump, the wire soldered across a cut once folded. Only drawn here, never in the flat. */
    | "jump"
    | (string & {});
  /** Corners in threes: one triangle per three entries. */
  tris: AnchorPoint[];
}

/** One trace, with every point expressed against the mesh instead of the flat plane. */
export interface AnchoredTrace {
  /** Net id, see Trace2D.net. "pwr"/"gnd" for the two-rail bus. */
  net: string;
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

/** Whole electronics layer as anchored triangles. Pieces with a corner off the material are dropped. */
export function anchorOverlay(
  traces: Trace2D[],
  pads: PadPair[],
  terminals: { pwr: Vec2; gnd: Vec2; half: number } | null,
  tapeW: number,
  faces: FlatFace[],
  /** Jumps drawn as ribbons across seams, see jumpRibbon. Their lands arrive in traces. */
  jumps: Jump[] = [],
): AnchoredMesh[] {
  const out: AnchoredMesh[] = [];

  for (const t of traces) {
    const tris = ribbon(t.pts, t.width ?? tapeW, faces);
    if (tris.length) out.push({ kind: t.net, tris });
  }

  for (const pad of pads) {
    if (isOrigin(pad.pwr) && isOrigin(pad.gnd)) continue;
    // chip body first so the pads draw on top
    const body = ribbon([pad.pwr, pad.gnd], tapeW * 0.5, faces);
    if (body.length) out.push({ kind: "led-body", tris: body });
    const p = square(pad.pwr, tapeW * 0.55, faces);
    if (p.length) out.push({ kind: "led-pwr", tris: p });
    const g = square(pad.gnd, tapeW * 0.55, faces);
    if (g.length) out.push({ kind: "led-gnd", tris: g });
    // mark polarity with shapes, colour alone is unreliable on a lit 3D model
    marks(out, pad.pwr, pad.gnd, tapeW * 0.55, faces);
  }

  if (terminals) {
    const p = square(terminals.pwr, terminals.half, faces);
    if (p.length) out.push({ kind: "batt-pwr", tris: p });
    const g = square(terminals.gnd, terminals.half, faces);
    if (g.length) out.push({ kind: "batt-gnd", tris: g });
    marks(out, terminals.pwr, terminals.gnd, terminals.half, faces);
  }

  for (const j of jumps) {
    const tris = jumpRibbon(j, tapeW, faces);
    if (tris.length) out.push({ kind: "jump", tris });
  }

  return out;
}

/**
 * Tape-wide quad across a jump, short edges along the lips so it folds flat onto the seam.
 * Wound a+, b+, b−, a− to avoid a bowtie. Skipped without lip directions or off the material.
 */
function jumpRibbon(j: Jump, tapeW: number, faces: FlatFace[]): AnchorPoint[] {
  if (!j.dirA || !j.dirB) return [];
  const half = tapeW / 2;
  const dA = scaled(j.dirA, half), dB = scaled(j.dirB, half);
  if (!dA || !dB) return [];
  // corners sit on the lip boundary, so nudge them inward or pushQuad drops the quad
  const fa = faceUnder(j.a, faces), fb = faceUnder(j.b, faces);
  if (!fa || !fb) return [];
  const tris: AnchorPoint[] = [];
  pushQuad(
    tris,
    [
      nudgeInto({ x: j.a.x + dA.x, y: j.a.y + dA.y }, fa),
      nudgeInto({ x: j.b.x + dB.x, y: j.b.y + dB.y }, fb),
      nudgeInto({ x: j.b.x - dB.x, y: j.b.y - dB.y }, fb),
      nudgeInto({ x: j.a.x - dA.x, y: j.a.y - dA.y }, fa),
    ],
    faces,
  );
  return tris;
}

/** d rescaled to length n, or null if zero */
function scaled(d: Vec2, n: number): Vec2 | null {
  const L = Math.hypot(d.x, d.y);
  if (L < 1e-12) return null;
  return { x: (d.x / L) * n, y: (d.y / L) * n };
}

/** Face under a jump end, owner of both its corners */
function faceUnder(p: Vec2, faces: FlatFace[]): FlatFace | null {
  const fi = pointInFace(faces, p);
  return fi >= 0 ? faces[fi] ?? null : null;
}

/** Nudge `p` toward the face centroid so it's inside, off the boundary. */
function nudgeInto(p: Vec2, f: FlatFace): Vec2 {
  const dx = f.centroid.x - p.x, dy = f.centroid.y - p.y;
  const d = Math.hypot(dx, dy);
  if (d < 1e-12) return p;
  return { x: p.x + dx * 1e-6, y: p.y + dy * 1e-6 };
}

const isOrigin = (p: Vec2): boolean => p.x === 0 && p.y === 0;

/** + and − bars on the pads, as geometry so they lie on the part and fold with it */
function marks(out: AnchoredMesh[], pwr: Vec2, gnd: Vec2, half: number, faces: FlatFace[]): void {
  const arm = half * 0.62;   // reaches most of the way across the pad
  const thick = half * 0.26;
  const bars: AnchorPoint[] = [];
  // minus is one bar, plus crosses it. Pattern axes, like the pads.
  pushQuad(bars, [
    { x: gnd.x - arm, y: gnd.y - thick }, { x: gnd.x + arm, y: gnd.y - thick },
    { x: gnd.x + arm, y: gnd.y + thick }, { x: gnd.x - arm, y: gnd.y + thick },
  ], faces);
  pushQuad(bars, [
    { x: pwr.x - arm, y: pwr.y - thick }, { x: pwr.x + arm, y: pwr.y - thick },
    { x: pwr.x + arm, y: pwr.y + thick }, { x: pwr.x - arm, y: pwr.y + thick },
  ], faces);
  pushQuad(bars, [
    { x: pwr.x - thick, y: pwr.y - arm }, { x: pwr.x + thick, y: pwr.y - arm },
    { x: pwr.x + thick, y: pwr.y + arm }, { x: pwr.x - thick, y: pwr.y + arm },
  ], faces);
  if (bars.length) out.push({ kind: "mark", tris: bars });
}

/** Strip of width along pts as triangles. Square corners, since mitres can overshoot a face. */
function ribbon(pts: Vec2[], width: number, faces: FlatFace[]): AnchorPoint[] {
  const half = width / 2;
  const tris: AnchorPoint[] = [];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!, b = pts[i]!;
    const dx = b.x - a.x, dy = b.y - a.y;
    const L = Math.hypot(dx, dy);
    if (L < 1e-12) continue;
    const nx = (-dy / L) * half, ny = (dx / L) * half;
    const quad: Vec2[] = [
      { x: a.x + nx, y: a.y + ny },
      { x: b.x + nx, y: b.y + ny },
      { x: b.x - nx, y: b.y - ny },
      { x: a.x - nx, y: a.y - ny },
    ];
    pushQuad(tris, quad, faces);
  }
  return tris;
}

/** An axis-aligned square of half-width `half` centred on `c`. */
function square(c: Vec2, half: number, faces: FlatFace[]): AnchorPoint[] {
  const tris: AnchorPoint[] = [];
  pushQuad(
    tris,
    [
      { x: c.x - half, y: c.y - half },
      { x: c.x + half, y: c.y - half },
      { x: c.x + half, y: c.y + half },
      { x: c.x - half, y: c.y + half },
    ],
    faces,
  );
  return tris;
}

/** Anchor a quad as two triangles, or drop it if any corner is off the material. */
function pushQuad(into: AnchorPoint[], quad: Vec2[], faces: FlatFace[]): void {
  const anchored = quad.map((p) => anchorPoint(p, faces));
  if (anchored.some((a) => !a)) return;
  const [p0, p1, p2, p3] = anchored as AnchorPoint[];
  into.push(p0, p1, p2, p0, p2, p3);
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
