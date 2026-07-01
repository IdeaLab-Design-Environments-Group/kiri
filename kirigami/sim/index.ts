/**
 * Kirigami folding sim: Gershenfeld bar-and-hinge over the DETC2019-97557 geometry, in SoA form.
 * The Three.js view and GPU solver are not re-exported so this stays importable in Node.
 */
export { buildFoldNet, foldNetFromMesh } from "./foldnet.js";
export type { FoldNet, FoldNetEdge, EdgeAssignment } from "./foldnet.js";

export { buildModel, setFixed, DEFAULT_PARAMS } from "./model.js";
export type { BarHingeModel, SolverParams } from "./model.js";

export {
  computeFaceNormals,
  computeThetas,
  accumulateForces,
  integrate,
  computeDt,
} from "./forces.js";

export { FoldSolver, measureTheta } from "./solver.js";

export { buildFoldScene, setupGuidedFold, singleHingeModel } from "./build.js";
export type { FoldScene } from "./build.js";

export * as vec3 from "./vec3.js";
export type { Vec3 } from "./vec3.js";
