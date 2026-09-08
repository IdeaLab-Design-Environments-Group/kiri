/** FOLD/FKLD to sim adapter, a thin facade over origami-import.ts. */
export {
  buildSceneFromFold,
  isFoldable,
  ORIGAMI_PARAMS,
  PRINTED_PARAMS,
  DEFAULT_PRINTED_TILES,
  printedThetaMax,
  applyPrintedClosure,
} from "./origami-import.js";
export type { FoldScene, SimMaterial, PrintedTiles } from "./origami-import.js";
