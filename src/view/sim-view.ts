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
  warmToTarget(): void;
  start(): void;
  stop(): void;
}
