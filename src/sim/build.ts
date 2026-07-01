import type { KirigamiState } from "@kirigami/model/types.js";
import { buildFoldNet, foldNetFromMesh, type FoldNet } from "./foldnet.js";
import { buildModel, DEFAULT_PARAMS, type BarHingeModel, type SolverParams } from "./model.js";
import { FoldSolver } from "./solver.js";
import { vec3 } from "./vec3.js";

/** Sim material: vinyl is a flexible sheet, printed is rigid tiles on fabric hinges with thickness. */
export type SimMaterial = "vinyl" | "printed";

/** A ready-to-run folding simulation: topology + bar-and-hinge model + solver. */
export interface FoldScene {
  net: FoldNet;
  model: BarHingeModel;
  solver: FoldSolver;
  /** Material the scene was built for, picks the thick-tile renderer. Default "vinyl". */
  material?: SimMaterial;
}

/**
 * Build the forward-folding sim: FoldNet, bar-and-hinge model, solver. The boundary is driven
 * to goal mesh M0 as foldPercent goes 0→1 while the molecules tuck (DETC forward process).
 */
export function buildFoldScene(state: KirigamiState, params: SolverParams = DEFAULT_PARAMS): FoldScene {
  const net = buildFoldNet(state);
  const model = buildModel(net, params);
  setupGuidedFold(model, net);
  const solver = new FoldSolver(model);
  return { net, model, solver };
}

/** Drive the boundary nodes and store their folded goal positions (normalized units) */
export function setupGuidedFold(model: BarHingeModel, net: FoldNet): void {
  const drive = (i: number, gx: number, gy: number, gz: number): void => {
    model.driven[i] = 1;
    model.fixed[i] = 1; // forces never move a driven node; its position is set kinematically
    model.goal[3 * i] = gx;
    model.goal[3 * i + 1] = gy;
    model.goal[3 * i + 2] = gz;
  };
  // shrink the major cut while folding: drive inner-rim vertices from rApex to a small ring
  // at the apex, keeping their angle. Faces stretch but stay flat between driven nodes
  const innerRimR = net.meta.rApex * 1.4;
  const { R, s, H } = net.meta;
  const smallR = Math.max(net.meta.rApex * Math.sin(net.meta.theta / 2), 0.025 * R);
  const apexZ = H * (1 - smallR / s);
  for (let i = 0; i < net.vertices.length; i++) {
    const rho = Math.hypot(net.vertices[i].x, net.vertices[i].y);
    if (rho <= innerRimR && rho > 1e-9) {
      drive(i, (net.vertices[i].x / rho) * smallR, (net.vertices[i].y / rho) * smallR, apexZ);
    }
  }
  // each molecule's outer-corner pair merges into one cone base vertex at radius R
  for (const [a, b] of net.basePairs) {
    const angA = Math.atan2(net.vertices[a].y, net.vertices[a].x);
    const angB = Math.atan2(net.vertices[b].y, net.vertices[b].x);
    const mid = angA + 0.5 * (((angB - angA) + 2 * Math.PI) % (2 * Math.PI));
    const gx = net.meta.R * Math.cos(mid);
    const gy = net.meta.R * Math.sin(mid);
    drive(a, gx, gy, 0);
    drive(b, gx, gy, 0);
  }
  // drive each molecule's foldPt to a goal inside the cone so it tucks inward (DETC: excess is hidden)
  const TUCK_RADIUS = 0.7; // fraction of base radius R (inside the surface)
  const TUCK_HEIGHT = 0.1; // fraction of apex height H (below the local surface ⇒ inside)
  for (const fp of net.valleyOuter) {
    const ang = Math.atan2(net.vertices[fp].y, net.vertices[fp].x);
    drive(
      fp,
      net.meta.R * TUCK_RADIUS * Math.cos(ang),
      net.meta.R * TUCK_RADIUS * Math.sin(ang),
      net.meta.H * TUCK_HEIGHT,
    );
  }
}

/** Two triangles sharing edge (0,1) with the crease driven to target, for testing crease forces */
export function singleHingeModel(target: number, kFold = 0.7): BarHingeModel {
  const vertices = [
    vec3(0, 0, 0), // 0: crease node
    vec3(1, 0, 0), // 1: crease node
    vec3(0.5, 1, 0), // 2: wing of face 0
    vec3(0.5, -1, 0), // 3: wing of face 1
  ];
  const faces: [number, number, number][] = [
    [0, 1, 2],
    [1, 0, 3],
  ];
  const net = foldNetFromMesh(vertices, faces, () => "V");
  const model = buildModel(net, { ...DEFAULT_PARAMS, kFold, kFace: 0 });
  // override the design target with the test's requested angle
  for (let i = 0; i < model.creases.count; i++) model.creases.targetTheta[i] = target;
  return model;
}
