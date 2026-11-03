/** UI state store (loaded model, status line) with subscribers. No DOM or parsing. */
import type { FoldFile, LoadedModel } from "./fold-file.js";
import type { Circuit } from "./electronics.js";
import { DEFAULT_MAX_SUBDIV, TILE_INSET_FRAC } from "./tile-subdiv.js";

/** Copy of sim's SimMaterial so the model layer doesn't import sim (rule R8). Keep in sync. */
export type SimMaterial = "vinyl" | "printed";

/** Which face of the sheet a circuit is on. Mirrors the Electronics tool's Side. */
export type CircuitSide = "inside" | "outside";

export type StatusKind = "" | "ok" | "bad";

export interface Status {
  msg: string;
  kind: StatusKind;
}

export interface AppState {
  model: LoadedModel | null;
  status: Status;
  /** Model shown in the FKLD viewer iframe. The 3D Sim folds this, else `model`. */
  viewerShown: { object: FoldFile; name: string } | null;
  /** Material the 3D Sim folds: "vinyl" (default) or "printed". */
  simMaterial: SimMaterial;
  /** Tile detail cap for the printed sim and STL export. */
  simDetail: number;
  /** Tile gap as a shrink-toward-centroid fraction, for the printed sim and STL export. */
  simTileGap: number;
  /** Circuit per sheet face for the shown pattern. Not saved to FKLD, reset on pattern change. */
  circuits: Record<CircuitSide, Circuit | null>;
  /** Side open in the Electronics tool, which the 3D view draws. */
  circuitSide: CircuitSide;
}

export type StateListener = (state: Readonly<AppState>) => void;

export class AppStore {
  private state: AppState = {
    model: null,
    status: { msg: "No model loaded.", kind: "" },
    viewerShown: null,
    simMaterial: "vinyl",
    simDetail: DEFAULT_MAX_SUBDIV,
    simTileGap: TILE_INSET_FRAC,
    circuits: { inside: null, outside: null },
    circuitSide: "inside",
  };
  private readonly listeners = new Set<StateListener>();

  getState(): Readonly<AppState> {
    return this.state;
  }

  get model(): LoadedModel | null {
    return this.state.model;
  }

  /** Merge a partial state and notify all subscribers exactly once. */
  update(partial: Partial<AppState>): void {
    this.state = { ...this.state, ...partial };
    for (const listener of this.listeners) listener(this.state);
  }

  /** Change only the status line. */
  setStatus(msg: string, kind: StatusKind = ""): void {
    this.update({ status: { msg, kind } });
  }

  /** Subscribe and receive the current state immediately; returns an unsubscribe. */
  subscribe(listener: StateListener): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }
}
