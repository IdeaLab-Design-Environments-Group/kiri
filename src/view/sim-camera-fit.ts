/** Fold sim camera framing on load: guided folds frame the goal, free folds the sheet */
import type { Vec3 } from "./sim-camera-follow.js";

/** The parts of a `BarHingeModel` the framing reads. */
export interface FramedModel {
  numNodes: number;
  position: Float32Array;
  goal: Float32Array;
  driven: Uint8Array;
}

/** Axis-aligned box of the finite nodes: centre and largest extent (never 0), in model units. */
interface Box {
  centre: Vec3;
  span: number;
}

/** Framed box plus reachSpan, the sheet and goal extent that scales the freeze threshold */
export function foldFrame(m: FramedModel): Box & { reachSpan: number } {
  let guided = false;
  for (let i = 0; i < m.driven.length && !guided; i++) guided = m.driven[i] === 1;
  const sheet = box(m.numNodes, m.position) ?? { centre: { x: 0, y: 0, z: 0 }, span: 1e-3 };
  const goal = guided ? box(m.numNodes, m.goal) : null;
  if (!goal) return { ...sheet, reachSpan: sheet.span };
  return { ...goal, reachSpan: box(m.numNodes, m.position, m.goal)!.span };
}

/** Box of the finite nodes of one or more poses, or null when there is none. */
function box(numNodes: number, ...poses: Float32Array[]): Box | null {
  let loX = Infinity, loY = Infinity, loZ = Infinity, hiX = -Infinity, hiY = -Infinity, hiZ = -Infinity;
  for (const a of poses) {
    for (let i = 0; i < numNodes; i++) {
      const x = a[3 * i], y = a[3 * i + 1], z = a[3 * i + 2];
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
      if (x < loX) loX = x; if (x > hiX) hiX = x;
      if (y < loY) loY = y; if (y > hiY) hiY = y;
      if (z < loZ) loZ = z; if (z > hiZ) hiZ = z;
    }
  }
  if (loX > hiX) return null;
  return {
    centre: { x: (loX + hiX) / 2, y: (loY + hiY) / 2, z: (loZ + hiZ) / 2 },
    span: Math.max(hiX - loX, hiY - loY, hiZ - loZ, 1e-3),
  };
}
