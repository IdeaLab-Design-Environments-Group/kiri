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
import { jumpLandTraces, manualJumps } from "../model/manual-jump.js";
import { foldAdjacency } from "../model/fold-adjacency.js";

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
}

export const defaultElectronicsPlanning: ElectronicsPlanningAdapter = {
  foldedOverlay: resolveFoldedCopperOverlay,
};

/** Planned and drawn copper pinned to the mesh for the folded preview. Pure. */
export function resolveFoldedCopperOverlay({
  fold,
  circuit: stored,
  tileGap,
  sheetMm,
  sheet = DEFAULT_SHEET,
}: FoldedOverlayInput): AnchoredMesh[] {
  const circuit = stored ?? EMPTY_CIRCUIT;
  // skip empty circuits so they don't route every frame, a lone jump still counts as content
  const bare =
    !circuit.leds.length && !circuit.battery && !circuit.wires?.length && !circuit.jumps?.length;
  if (!fold || bare) return [];
  try {
    const faces = flatFaces(fold);
    const gaps = gapGraph(fold, faces, tileGap).gaps;
    // fold adjacency is per pattern and the costly part of a jump, compute once
    const adjacency = foldAdjacency(fold, faces);
    const routed = planRoutes(faces, gaps, circuit, sheetMm, sheet, undefined, undefined, undefined, adjacency);
    const tapeW = tapeWidthFor(faces, sheetMm, sheet, circuit);
    const face = circuit.battery ? faces[circuit.battery.face] : null;
    const term = face
      ? batteryTerminals(face.centroid, patternDiag(faces), face.poly, tapeW)
      : null;
    const drawn = manualTraces({ faces, gaps, circuit, tapeW });
    const jumps = manualJumps({ faces, gaps, circuit, tapeW, adjacency });
    // jump lands are plain copper (D8), only the ribbon across the seam is a jump
    const lands = jumpLandTraces(jumps, tapeW, faces);
    // router jumps join the drawn ones, their lands are already in routed.traces
    return anchorOverlay(
      [...drawn, ...lands, ...routed.traces], routed.pads, term, tapeW, faces,
      [...jumps, ...(routed.jumps ?? [])],
    );
  } catch {
    return [];
  }
}
