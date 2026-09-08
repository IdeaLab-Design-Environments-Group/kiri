/**
 * Kirigami folding sim: Gershenfeld bar-and-hinge over the DETC2019-97557 geometry, in SoA form.
 * The Three.js view and GPU solver are not re-exported so this stays importable in Node.
 */
export { buildFoldNet, foldNetFromMesh } from "./foldnet.js";
export type { FoldNet, FoldNetEdge, EdgeAssignment } from "./foldnet.js";

export { buildModel, setFixed, DEFAULT_PARAMS } from "./model.js";
export type { BarHingeModel, FoldDrive, SolverParams } from "./model.js";

export {
  computeFaceNormals,
  computeThetas,
  accumulateForces,
  integrate,
  computeDt,
} from "./forces.js";

export { FoldSolver, measureTheta } from "./solver.js";

// fold cadence the viewer runs, shared with tests
export { FoldRunner, FOLD_REACHED_EPS } from "./fold-run.js";

// bar strain, Origami Simulator's globalError
export { meanTensileStrain, maxTensileStrain } from "./strain.js";

export { buildFoldScene, setupGuidedFold, singleHingeModel } from "./build.js";
export type { FoldScene, SimMaterial } from "./build.js";

// Origami Simulator SVG importer, port of pattern.js loadSVG
export { importOrigamiSimulatorSvg, DEFAULT_VERT_TOL } from "./svg-import.js";
export type { SvgImportOptions, SvgImportStats } from "./svg-import.js";

// FOLD/FKLD adapters and scene resolution, Node-safe
export {
  buildSceneFromFold,
  isFoldable,
  ORIGAMI_PARAMS,
  PRINTED_PARAMS,
  DEFAULT_PRINTED_TILES,
  printedThetaMax,
  applyPrintedClosure,
} from "./fold-adapter.js";
export type { PrintedTiles } from "./fold-adapter.js";
export { buildScene, canSimulate, pyramidInputsFromFold } from "./scene.js";
export type { BuiltScene, SimKind, FoldMode } from "./scene.js";

// Velocity stabilization helpers (used by the sim view and tests).
export {
  totalKineticEnergy,
  kineticDamp,
  dampVelocity,
  removeRigidBodyMotion,
  guardFinite,
} from "./stabilize.js";

export * as vec3 from "./vec3.js";
export type { Vec3 } from "./vec3.js";
