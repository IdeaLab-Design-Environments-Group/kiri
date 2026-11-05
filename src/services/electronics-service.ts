/** Which flat pattern the electronics tool targets: viewer model, else loaded model. Pure. */
import type { LoadedModel } from "../model/fold-file.js";
import type { ShownModel } from "./sim-scene-service.js";
import {
  EMPTY_CIRCUIT,
  flatFaces,
  gapGraph,
  type Circuit,
} from "../model/electronics.js";
import {
  anchorOverlay,
  type AnchoredMesh,
} from "../model/trace-anchor.js";
import {
  batteryTerminals,
  patternDiag,
  planRoutes,
  tapeWidthFor,
} from "../model/electronics-routing.js";
import { DEFAULT_SHEET, type SheetSpec } from "../model/fold-strain.js";
import { manualTraces } from "../model/manual-wire.js";

/** The flat pattern the electronics tool currently targets, or null if none is shown. */
export function resolveElectronicsTarget(
  model: LoadedModel | null,
  shown: ShownModel | null,
): ShownModel | null {
  return shown ?? (model?.kind === "fold" ? { object: model.object, name: model.name } : null);
}

export interface ElectronicsPlanningAdapter {
  foldedOverlay(input: FoldedOverlayInput): AnchoredMesh[];
}

export interface FoldedOverlayInput {
  fold: ShownModel["object"] | null;
  circuit: Circuit | null;
  tileGap: number;
  sheetMm: number;
  sheet?: SheetSpec;
  /** Called with a short message when the copper could not be planned (the overlay is then empty). */
  onWarning?: (message: string) => void;
  /** Plan even at DEFERRED_OVERLAY_LEDS or more LEDs. */
  force?: boolean;
  /** Called when a big board's plan is deferred until requested (overlay empty). */
  onDeferred?: (message: string) => void;
}

/** From this many LEDs the folded overlay plans only on request (#21). Matches BUSY_FEEDBACK_LEDS. */
export const DEFERRED_OVERLAY_LEDS = 8;

/** Memoized folded overlay planning, one per controller. */
export function createElectronicsPlanning(): ElectronicsPlanningAdapter {
  return { foldedOverlay: memoizeFoldedOverlay(resolveFoldedCopperOverlay) };
}

/**
 * Run plan only when an input changes identity. Failed plans are cached with their warning.
 * Boards of DEFERRED_OVERLAY_LEDS or more need force, deferral itself is not cached.
 */
export function memoizeFoldedOverlay(
  plan: (input: FoldedOverlayInput) => AnchoredMesh[],
): (input: FoldedOverlayInput) => AnchoredMesh[] {
  let last: { input: FoldedOverlayInput; traces: AnchoredMesh[]; warning: string | null } | null = null;
  return (input) => {
    const same = last
      && last.input.fold === input.fold
      && last.input.circuit === input.circuit
      && last.input.tileGap === input.tileGap
      && last.input.sheetMm === input.sheetMm
      && last.input.sheet === input.sheet;
    if (!same) {
      const leds = input.circuit?.leds.length ?? 0;
      if (!input.force && leds >= DEFERRED_OVERLAY_LEDS) {
        input.onDeferred?.(`${leds} LEDs: routing them takes a while, so the folded copper is planned on request. Press Folded form in Electronics to see it.`);
        return [];
      }
      let warning: string | null = null;
      const traces = plan({ ...input, onWarning: (message) => (warning = message) });
      last = { input, traces, warning };
    }
    if (last!.warning !== null) input.onWarning?.(last!.warning);
    return last!.traces;
  };
}

/** Planned and drawn copper pinned to the mesh for the folded preview. Pure. */
export function resolveFoldedCopperOverlay({
  fold,
  circuit: stored,
  tileGap,
  sheetMm,
  sheet = DEFAULT_SHEET,
  onWarning,
}: FoldedOverlayInput): AnchoredMesh[] {
  const circuit = stored ?? EMPTY_CIRCUIT;
  // parts alone still route copper
  if (!fold || (!circuit.leds.length && !circuit.battery && !circuit.wires?.length && !circuit.parts?.length)) return [];
  try {
    const faces = flatFaces(fold);
    const gaps = gapGraph(fold, faces, tileGap).gaps;
    const routed = planRoutes(faces, gaps, circuit, sheetMm, sheet);
    const tapeW = tapeWidthFor(faces, sheetMm, sheet, circuit);
    const face = circuit.battery ? faces[circuit.battery.face] : null;
    const term = face
      ? batteryTerminals(face.centroid, patternDiag(faces), face.poly, tapeW)
      : null;
    const drawn = manualTraces({ faces, gaps, circuit, tapeW });
    return anchorOverlay([...drawn, ...routed.traces], routed.pads, term, tapeW, faces);
  } catch (err) {
    console.error(err);
    onWarning?.(`Copper could not be placed on the folded model: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}
