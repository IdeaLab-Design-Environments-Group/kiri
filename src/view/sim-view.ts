/** Interface to the 3D subsystem, so three.js loads via one import() and the test double is typed */
import type { FoldScene, FoldDrive } from "../sim/index.js";
import type { AnchoredMesh } from "../model/trace-anchor.js";

/** What the modal needs of the 3D view, kept small */
export interface SimView {
  setScene(scene: FoldScene): void;
  setFoldPercent(p: number): void;
  setTileDetail(cap: number): void;
  setTileGap(frac: number): void;
  /** Copper pinned to the mesh, see trace-anchor */
  setOverlay(meshes: AnchoredMesh[]): void;
  setOverlayVisible(visible: boolean): void;
  /** Fold status: mean tensile strain (0.01 = 1%), held while guided, error once if the solver threw */
  setStatusListener(fn: (s: { stretch: number; held: boolean; drive: FoldDrive; error?: string }) => void): void;
  /** Applied fold (0..1) per drawn frame, lags the target while easing */
  setProgressListener(fn: (applied: number) => void): void;
  warmToTarget(): void;
  /**
   * Run a goal-driven fold to its target faster: same frames, fewer drawn. draw: false draws none.
   * A new target ends it. Free folds ignore it.
   */
  hurryToTarget(opts: { draw: boolean }): void;
  start(): void;
  stop(): void;
}
