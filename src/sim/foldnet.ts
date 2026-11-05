import type { KirigamiState } from "@kirigami/model/types.js";
import { computeMinorCutLength } from "@kirigami/model/geometry.js";
import { vec3, type Vec3 } from "./vec3.js";

/**
 * FoldNet: mesh built analytically from the pattern.ts fan for the bar-and-hinge solver.
 * Cuts are missing edges. C edges carry no bar so molecules can tuck, B edges do.
 */
export type EdgeAssignment = "M" | "V" | "F" | "B" | "C";

export interface FoldNetEdge {
  /** Vertex indices (a < b). */
  a: number;
  b: number;
  assignment: EdgeAssignment;
  /** Rest length in the flat net (mm). */
  rest: number;
  /** Face indices sharing this edge (1 = boundary, 2 = crease). */
  faces: number[];
}

export interface FoldNet {
  /** Flat-net vertex positions (z = 0), mm. */
  vertices: Vec3[];
  /** Triangle faces as vertex-index triples (CCW in the flat net). */
  faces: [number, number, number][];
  /** Unique edges with assignment + adjacency. */
  edges: FoldNetEdge[];
  /** Outer base-ring vertex indices (pyramid base perimeter), anchor candidates */
  base: number[];
  /** Each molecule's two outer corners, which merge into one base vertex at radius R when folded */
  basePairs: [number, number][];
  /** Molecule foldPt indices, aligned with basePairs, driven inside the cone so molecules tuck */
  valleyOuter: number[];
  /** Polygon apex-tip indices, one per wedge. They converge but never weld */
  tips: number[];
  meta: {
    N: number;
    /** Normalization factor applied to all coordinates: simUnits = mm · scale (≈ 1/outerRadius). */
    scale: number;
    R: number;
    s: number;
    H: number;
    gamma: number;
    theta: number;
    rApex: number;
  };
}

interface P2 {
  x: number;
  y: number;
}

/** Build the folding mesh from a computed kirigami state. */
export function buildFoldNet(state: KirigamiState): FoldNet {
  const N = Math.max(3, Math.round(state.inputs.edgeCount));
  const { s, eta, tau, rApex } = state;

  // fan geometry, mirrors buildPatternNet
  const phaseOffset = -Math.PI / 2 - eta / 2;
  const ring = (radius: number, angle: number): P2 => ({
    x: radius * Math.cos(angle),
    y: radius * Math.sin(angle),
  });
  const angleLeft = (k: number): number => k * tau + phaseOffset;
  const angleRight = (k: number): number => k * tau + eta + phaseOffset;
  const polyOuterBisector = (k: number): number => k * tau + eta / 2 + phaseOffset;

  const outerEdgeLength =
    state.inputs.outerEdgeLength && state.inputs.outerEdgeLength > 0
      ? state.inputs.outerEdgeLength
      : state.inputs.edgeLength;
  const maxOuterHalf = tau / 2 - 1e-3;
  const outerHalf = Math.min(
    Math.max(Math.asin(Math.min(1, outerEdgeLength / (2 * s))), 1e-4),
    maxOuterHalf,
  );

  const polyInnerL: P2[] = [];
  const polyInnerR: P2[] = [];
  const polyOuterL: P2[] = [];
  const polyOuterR: P2[] = [];
  const tip: P2[] = [];
  for (let k = 0; k < N; k++) {
    const iL = ring(rApex, angleLeft(k));
    const iR = ring(rApex, angleRight(k));
    polyInnerL.push(iL);
    polyInnerR.push(iR);
    polyOuterL.push(ring(s, polyOuterBisector(k) - outerHalf));
    polyOuterR.push(ring(s, polyOuterBisector(k) + outerHalf));
    // one inner node per polygon, so no inner bar fights the tips converging at the apex
    tip.push({ x: (iL.x + iR.x) / 2, y: (iL.y + iR.y) / 2 });
  }
  const mid = (a: P2, b: P2): P2 => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  const pdist = (a: P2, b: P2): number => Math.hypot(a.x - b.x, a.y - b.y);

  // vertex weld registry, shared corners merge by position
  const vertices: Vec3[] = [];
  const lookup = new Map<string, number>();
  const key = (p: P2): string => `${Math.round(p.x * 1e4)},${Math.round(p.y * 1e4)}`;
  const vid = (p: P2): number => {
    const k = key(p);
    const existing = lookup.get(k);
    if (existing !== undefined) return existing;
    const id = vertices.length;
    vertices.push(vec3(p.x, p.y, 0));
    lookup.set(k, id);
    return id;
  };

  // faces and crease tags
  const faces: [number, number, number][] = [];
  const valleyKeys = new Set<string>();
  const mountainKeys = new Set<string>();
  const cutKeys = new Set<string>(); // molecule dart-mouth (minor cut), free with no bar
  const basePairs: [number, number][] = []; // outer corners that merge into a cone base vertex
  const valleyOuter: number[] = []; // foldPt (valley convergence) per molecule
  const ekey = (a: number, b: number): string => (a < b ? `${a}_${b}` : `${b}_${a}`);
  // keep every face CCW, opposite winding reads ±π on a flat crease
  const addTri = (a: P2, b: P2, c: P2): void => {
    const ccw = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x) > 0;
    faces.push(ccw ? [vid(a), vid(b), vid(c)] : [vid(a), vid(c), vid(b)]);
  };

  for (let k = 0; k < N; k++) {
    const kp = (k + 1) % N;

    // lateral face: one triangle [tip, outerL, outerR], both slants mountain creases.
    // a single inner node keeps the integrator stable as the tips converge
    addTri(tip[k], polyOuterL[k], polyOuterR[k]);
    mountainKeys.add(ekey(vid(tip[k]), vid(polyOuterL[k])));
    mountainKeys.add(ekey(vid(tip[k]), vid(polyOuterR[k])));

    // Edge molecule k between polygon k (right slant) and polygon k+1 (left slant).
    const innerL = polyInnerR[k];
    const innerR = polyInnerL[kp];
    const outerR1 = polyOuterR[k]; // shared corner with polygon k
    const outerL2 = polyOuterL[kp]; // shared corner with polygon k+1
    const innerMid = mid(innerL, innerR);
    const outerMid = mid(outerR1, outerL2);

    // these outer corners merge into one base vertex when folded
    basePairs.push([vid(outerR1), vid(outerL2)]);

    // minor cut (DETC §3.1): slits from the outer corners meet on the valley at foldPt,
    // √(minorLen² − (chord/2)²) inward of the outer chord midpoint
    const chordHalf = pdist(outerR1, outerMid);
    const minorLen = computeMinorCutLength(
      state.gamma,
      pdist(outerR1, outerL2),
      state.inputs.materialThickness,
      state.theta,
      rApex,
    );
    const valLen = pdist(innerMid, outerMid) || 1;
    const depth = Math.min(
      Math.sqrt(Math.max(0, minorLen * minorLen - chordHalf * chordHalf)),
      valLen * 0.9,
    );
    const vdir = { x: (innerMid.x - outerMid.x) / valLen, y: (innerMid.y - outerMid.y) / valLen };
    const foldPt: P2 = { x: outerMid.x + vdir.x * depth, y: outerMid.y + vdir.y * depth };
    valleyOuter.push(vid(foldPt));

    // valley crease: inner chord midpoint to foldPt
    valleyKeys.add(ekey(vid(innerMid), vid(foldPt)));
    // minor cuts are free boundaries with no crease, so the corners separate as it tucks
    cutKeys.add(ekey(vid(outerR1), vid(foldPt)));
    cutKeys.add(ekey(vid(outerL2), vid(foldPt)));

    // left half (5-gon) fanned from innerL, its reflex corner. outerR1→tip[k] is the right slant mountain
    addTri(innerL, tip[k], outerR1);
    addTri(innerL, outerR1, foldPt);
    addTri(innerL, foldPt, innerMid);
    // Right half (5-gon tip[k+1], outerL2, foldPt, innerMid, innerR), fanned from innerR.
    addTri(innerR, innerMid, foldPt);
    addTri(innerR, foldPt, outerL2);
    addTri(innerR, outerL2, tip[kp]);
  }

  // unique edges, classified by face adjacency
  const edgeMap = new Map<string, FoldNetEdge>();
  const dist = (i: number, j: number): number => {
    const a = vertices[i];
    const b = vertices[j];
    return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
  };
  for (let f = 0; f < faces.length; f++) {
    const [i, j, k] = faces[f];
    for (const [a, b] of [
      [i, j],
      [j, k],
      [k, i],
    ] as const) {
      const k2 = ekey(a, b);
      let e = edgeMap.get(k2);
      if (!e) {
        e = { a: Math.min(a, b), b: Math.max(a, b), assignment: "B", rest: dist(a, b), faces: [] };
        edgeMap.set(k2, e);
      }
      e.faces.push(f);
    }
  }
  // major cut: boundary edges with both ends on the inner ring are cuts too
  const innerRimR = rApex * 1.4;
  const radius = (i: number): number => Math.hypot(vertices[i].x, vertices[i].y);
  const edges: FoldNetEdge[] = [];
  for (const [k2, e] of edgeMap) {
    if (e.faces.length >= 2) {
      e.assignment = valleyKeys.has(k2) ? "V" : mountainKeys.has(k2) ? "M" : "F";
    } else if (cutKeys.has(k2) || (radius(e.a) <= innerRimR && radius(e.b) <= innerRimR)) {
      e.assignment = "C"; // designed kirigami cut (dart mouth or apex-hole rim)
    } else {
      e.assignment = "B";
    }
    edges.push(e);
  }

  // anchor and validation handles
  const base: number[] = [];
  const seen = new Set<number>();
  for (let k = 0; k < N; k++) {
    for (const p of [polyOuterL[k], polyOuterR[k]]) {
      const id = vid(p);
      if (!seen.has(id)) {
        seen.add(id);
        base.push(id);
      }
    }
  }
  // one tip per polygon at the inner chord midpoint, distinct nodes that meet at the apex
  const tips = tip.map((p) => vid(p));

  // normalize to ~unit scale (Gershenfeld). At mm scale k_crease exceeds k_axial and the
  // explicit integrator blows up. rest is recomputed from the scaled vertices
  let maxR = 1e-9;
  for (const v of vertices) maxR = Math.max(maxR, Math.hypot(v.x, v.y, v.z));
  const scale = 1 / maxR;
  for (const v of vertices) {
    v.x *= scale;
    v.y *= scale;
    v.z *= scale;
  }
  for (const e of edges) e.rest *= scale;

  return {
    vertices,
    faces,
    edges,
    base,
    basePairs,
    valleyOuter,
    tips,
    meta: {
      N,
      scale,
      R: state.R * scale,
      s: s * scale,
      H: state.H * scale,
      gamma: state.gamma,
      theta: state.theta,
      rApex: rApex * scale,
    },
  };
}

/** FoldNet from any triangle mesh, interior edges get interiorAssignment (default "F"). For tests */
export function foldNetFromMesh(
  vertices: Vec3[],
  faces: [number, number, number][],
  interiorAssignment: (a: number, b: number) => EdgeAssignment = () => "F",
  meta: Partial<FoldNet["meta"]> = {},
): FoldNet {
  const ekey = (a: number, b: number): string => (a < b ? `${a}_${b}` : `${b}_${a}`);
  const dist = (i: number, j: number): number =>
    Math.hypot(
      vertices[i].x - vertices[j].x,
      vertices[i].y - vertices[j].y,
      vertices[i].z - vertices[j].z,
    );
  const edgeMap = new Map<string, FoldNetEdge>();
  for (let f = 0; f < faces.length; f++) {
    const [i, j, k] = faces[f];
    for (const [a, b] of [
      [i, j],
      [j, k],
      [k, i],
    ] as const) {
      const key = ekey(a, b);
      let e = edgeMap.get(key);
      if (!e) {
        e = { a: Math.min(a, b), b: Math.max(a, b), assignment: "B", rest: dist(a, b), faces: [] };
        edgeMap.set(key, e);
      }
      e.faces.push(f);
    }
  }
  const edges: FoldNetEdge[] = [];
  for (const e of edgeMap.values()) {
    e.assignment = e.faces.length >= 2 ? interiorAssignment(e.a, e.b) : "B";
    edges.push(e);
  }
  return {
    vertices,
    faces,
    edges,
    base: [],
    basePairs: [],
    valleyOuter: [],
    tips: [],
    meta: {
      N: meta.N ?? 0,
      scale: meta.scale ?? 1,
      R: meta.R ?? 0,
      s: meta.s ?? 0,
      H: meta.H ?? 0,
      gamma: meta.gamma ?? Math.PI,
      theta: meta.theta ?? 0,
      rApex: meta.rApex ?? 0,
    },
  };
}
