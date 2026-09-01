import type { BarHingeModel } from "./model.js";

/**
 * Fold pose from crease angles: rotate each panel subtree by s·θ, exact and isometric for tree nets.
 * Nets with loops fall back to the chord guide. Seam hinges are not tree edges.
 */

/** The panel tree a fold is driven along, and whatever hinges did not fit in it. */
export interface CreaseTree {
  /** Face held still; everything else swings from it. */
  root: number;
  /** Faces in parent-before-child order, root first. */
  order: Int32Array;
  /** Per face: the crease joining it to its parent, or −1 for the root. */
  parentCrease: Int32Array;
  /** Per face: its parent, or −1 for the root. */
  parentFace: Int32Array;
  /** Per face: `true` when the face is the crease's `face1` (which way the hinge turns). */
  parentIsFace1: Uint8Array;
  /** Scored creases that closed a loop. Empty means the net is a tree. */
  loops: number[];
  /** Per node: a face that owns it. On a tree every owner agrees; on a loop net they do not. */
  faceOfNode: Int32Array;
}

/** Panel tree over scored, non-seam creases, rooted at the lowest folded panel (ties: largest). */
export function buildCreaseTree(m: BarHingeModel): CreaseTree {
  const c = m.creases;
  const scored = c.count - (m.seamCreases ?? 0);
  const nFaces = m.faces.count;

  // adjacency over scored creases only
  const head = new Int32Array(nFaces).fill(-1);
  const next: number[] = [];
  const toFace: number[] = [];
  const viaCrease: number[] = [];
  const link = (from: number, to: number, crease: number): void => {
    next.push(head[from]);
    toFace.push(to);
    viaCrease.push(crease);
    head[from] = next.length - 1;
  };
  const candidate: boolean[] = [];
  for (let i = 0; i < scored; i++) {
    const isSeam = (c.seamPeer3?.[i] ?? -1) >= 0;
    candidate.push(!isSeam);
    if (isSeam) continue;
    link(c.face1[i], c.face2[i], i);
    link(c.face2[i], c.face1[i], i);
  }

  const root = pickRoot(m);
  const order = new Int32Array(nFaces);
  const parentCrease = new Int32Array(nFaces).fill(-1);
  const parentFace = new Int32Array(nFaces).fill(-1);
  const parentIsFace1 = new Uint8Array(nFaces);
  const seen = new Uint8Array(nFaces);
  const usedCrease = new Uint8Array(scored);

  let write = 0;
  order[write++] = root;
  seen[root] = 1;
  for (let read = 0; read < write; read++) {
    const face = order[read];
    for (let e = head[face]; e >= 0; e = next[e]) {
      const other = toFace[e];
      if (seen[other]) continue;
      seen[other] = 1;
      usedCrease[viaCrease[e]] = 1;
      parentCrease[other] = viaCrease[e];
      parentFace[other] = face;
      parentIsFace1[other] = c.face1[viaCrease[e]] === other ? 1 : 0;
      order[write++] = other;
    }
  }

  // unused candidate creases close loops
  const loops: number[] = [];
  for (let i = 0; i < scored; i++) if (candidate[i] && !usedCrease[i]) loops.push(i);

  // unreached faces are islands and keep their rest pose
  for (let f = 0; f < nFaces; f++) if (!seen[f]) order[write++] = f;

  const faceOfNode = new Int32Array(m.numNodes).fill(-1);
  for (let f = 0; f < nFaces; f++) {
    for (const n of [m.faces.a[f], m.faces.b[f], m.faces.c[f]]) {
      if (faceOfNode[n] < 0) faceOfNode[n] = f;
    }
  }

  return { root, order, parentCrease, parentFace, parentIsFace1, loops, faceOfNode };
}

/** Lowest panel in the folded form, ties to the largest. */
function pickRoot(m: BarHingeModel): number {
  let best = 0;
  let bestZ = Infinity;
  let bestArea = -Infinity;
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < 3 * m.numNodes; i++) {
    if (m.goal[i] < lo) lo = m.goal[i];
    if (m.goal[i] > hi) hi = m.goal[i];
  }
  const tie = 1e-3 * Math.max(hi - lo, 1e-9);
  for (let f = 0; f < m.faces.count; f++) {
    const a = m.faces.a[f], b = m.faces.b[f], d = m.faces.c[f];
    const z = (m.goal[3 * a + 2] + m.goal[3 * b + 2] + m.goal[3 * d + 2]) / 3;
    const area = triArea(m.rest, a, b, d);
    if (z < bestZ - tie || (z < bestZ + tie && area > bestArea)) {
      if (z < bestZ) bestZ = z;
      bestArea = area;
      best = f;
    }
  }
  return best;
}

function triArea(p: Float32Array, a: number, b: number, c: number): number {
  const ux = p[3 * b] - p[3 * a], uy = p[3 * b + 1] - p[3 * a + 1], uz = p[3 * b + 2] - p[3 * a + 2];
  const vx = p[3 * c] - p[3 * a], vy = p[3 * c + 1] - p[3 * a + 1], vz = p[3 * c + 2] - p[3 * a + 2];
  return 0.5 * Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
}

/** Pick k nodes spread across a pose by farthest-point sampling, for distance-to-anchor comparisons. */
export function spreadAnchors(p: Float32Array, numNodes: number, k: number): number[] {
  const n = Math.min(k, numNodes);
  if (n <= 0) return [];
  const dist = (a: number, b: number): number =>
    Math.hypot(p[3 * a] - p[3 * b], p[3 * a + 1] - p[3 * b + 1], p[3 * a + 2] - p[3 * b + 2]);

  // seed with the node farthest from the centroid, independent of mesh numbering
  let cx = 0, cy = 0, cz = 0;
  for (let i = 0; i < numNodes; i++) { cx += p[3 * i]; cy += p[3 * i + 1]; cz += p[3 * i + 2]; }
  cx /= numNodes; cy /= numNodes; cz /= numNodes;
  let seed = 0, seedD = -1;
  for (let i = 0; i < numNodes; i++) {
    const d = Math.hypot(p[3 * i] - cx, p[3 * i + 1] - cy, p[3 * i + 2] - cz);
    if (d > seedD) { seedD = d; seed = i; }
  }

  const picked = [seed];
  const near = new Float64Array(numNodes);
  for (let i = 0; i < numNodes; i++) near[i] = dist(i, seed);
  while (picked.length < n) {
    let best = -1, bestD = -1;
    for (let i = 0; i < numNodes; i++) if (near[i] > bestD) { bestD = near[i]; best = i; }
    if (best < 0 || bestD <= 0) break; // every node already coincides with an anchor
    picked.push(best);
    for (let i = 0; i < numNodes; i++) { const d = dist(i, best); if (d < near[i]) near[i] = d; }
  }
  return picked;
}

/** Pose at fold fraction s: root stays flat, each child turns by s·θ about its hinge in rest coords. */
export function kinematicPose(
  m: BarHingeModel,
  tree: CreaseTree,
  s: number,
  out: Float32Array,
): Float32Array {
  const c = m.creases;
  const nFaces = m.faces.count;
  // Per face: rotation (row-major 3×3) then translation, mapping rest coordinates to the fold.
  const R = new Float64Array(9 * nFaces);
  const T = new Float64Array(3 * nFaces);
  for (let f = 0; f < nFaces; f++) {
    R[9 * f] = R[9 * f + 4] = R[9 * f + 8] = 1;
  }

  for (let i = 0; i < tree.order.length; i++) {
    const face = tree.order[i];
    const crease = tree.parentCrease[face];
    if (crease < 0) continue; // the root, or an unhinged island: identity, i.e. it stays flat
    const parent = tree.parentFace[face];

    const n3 = c.n3[crease], n4 = c.n4[crease];
    let ax = m.rest[3 * n4] - m.rest[3 * n3];
    let ay = m.rest[3 * n4 + 1] - m.rest[3 * n3 + 1];
    let az = m.rest[3 * n4 + 2] - m.rest[3 * n3 + 2];
    const al = Math.hypot(ax, ay, az) || 1;
    ax /= al; ay /= al; az /= al;

    // measureTheta reads faces in fixed order: turning face 2 by α reads −α, face 1 reads +α
    const angle = s * c.targetTheta[crease] * (tree.parentIsFace1[face] ? 1 : -1);
    const co = Math.cos(angle), si = Math.sin(angle), ic = 1 - co;

    // Rodrigues, row-major.
    const r = [
      co + ax * ax * ic, ax * ay * ic - az * si, ax * az * ic + ay * si,
      ay * ax * ic + az * si, co + ay * ay * ic, ay * az * ic - ax * si,
      az * ax * ic - ay * si, az * ay * ic + ax * si, co + az * az * ic,
    ];
    // rotate about the hinge point: t = p − R·p, p = rest position of n3
    const px = m.rest[3 * n3], py = m.rest[3 * n3 + 1], pz = m.rest[3 * n3 + 2];
    const t = [
      px - (r[0] * px + r[1] * py + r[2] * pz),
      py - (r[3] * px + r[4] * py + r[5] * pz),
      pz - (r[6] * px + r[7] * py + r[8] * pz),
    ];

    // Compose under the parent: R_child = R_parent·R, t_child = R_parent·t + t_parent.
    const p9 = 9 * parent, f9 = 9 * face;
    for (let row = 0; row < 3; row++) {
      for (let col = 0; col < 3; col++) {
        R[f9 + 3 * row + col] =
          R[p9 + 3 * row] * r[col] + R[p9 + 3 * row + 1] * r[3 + col] + R[p9 + 3 * row + 2] * r[6 + col];
      }
      T[3 * face + row] =
        R[p9 + 3 * row] * t[0] + R[p9 + 3 * row + 1] * t[1] + R[p9 + 3 * row + 2] * t[2] + T[3 * parent + row];
    }
  }

  for (let n = 0; n < m.numNodes; n++) {
    const f = tree.faceOfNode[n];
    if (f < 0) {
      out[3 * n] = m.rest[3 * n];
      out[3 * n + 1] = m.rest[3 * n + 1];
      out[3 * n + 2] = m.rest[3 * n + 2];
      continue;
    }
    const f9 = 9 * f;
    const x = m.rest[3 * n], y = m.rest[3 * n + 1], z = m.rest[3 * n + 2];
    out[3 * n] = R[f9] * x + R[f9 + 1] * y + R[f9 + 2] * z + T[3 * f];
    out[3 * n + 1] = R[f9 + 3] * x + R[f9 + 4] * y + R[f9 + 5] * z + T[3 * f + 1];
    out[3 * n + 2] = R[f9 + 6] * x + R[f9 + 7] * y + R[f9 + 8] * z + T[3 * f + 2];
  }
  return out;
}

/** Guide target pose for foldPercent, rebuilt only when it changes. */
export function guideTarget(m: BarHingeModel, foldPercent: number): Float32Array | null {
  const tree = m.creaseTree;
  if (!tree) return null;
  if (!m.guideScratch || m.guideScratch.length !== 3 * m.numNodes) {
    m.guideScratch = new Float32Array(3 * m.numNodes);
    m.guideScratchFold = NaN;
  }
  if (m.guideScratchFold !== foldPercent) {
    kinematicPose(m, tree, foldPercent, m.guideScratch);
    m.guideScratchFold = foldPercent;
  }
  return m.guideScratch;
}
