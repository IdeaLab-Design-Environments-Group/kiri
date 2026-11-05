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
  /** Called with PLANNING_ROUTES while this plan runs elsewhere (overlay empty). */
  onBusy?: (message: string) => void;
  /** Called when a background plan lands and is still current. */
  onPlanned?: () => void;
}

/** Circuit to folded copper, inline or in a worker. Async plans report warnings via onWarning. */
export type FoldedOverlayPlanner = (input: FoldedOverlayInput) => AnchoredMesh[] | Promise<AnchoredMesh[]>;

/** Structured-cloneable data part of FoldedOverlayInput. */
export type FoldedOverlayJob = Pick<FoldedOverlayInput, "fold" | "circuit" | "tileGap" | "sheetMm" | "sheet">;

/** What a plan run elsewhere sends back. */
export interface FoldedOverlayReply {
  traces: AnchoredMesh[];
  warning: string | null;
}

/** The status line while the folded copper is being planned off the page. */
export const PLANNING_ROUTES = "Planning routes…";

/** From this many LEDs the folded overlay plans only on request (#21). Matches BUSY_FEEDBACK_LEDS. */
export const DEFERRED_OVERLAY_LEDS = 8;

/** Memoized folded overlay planning, one per controller. Pass a worker planner to plan off the page. */
export function createElectronicsPlanning(
  plan: FoldedOverlayPlanner = resolveFoldedCopperOverlay,
): ElectronicsPlanningAdapter {
  return { foldedOverlay: memoizeFoldedOverlay(plan) };
}

/** Same inputs by identity, see memoizeFoldedOverlay. */
function sameInputs(a: FoldedOverlayInput, b: FoldedOverlayInput): boolean {
  return a.fold === b.fold
    && a.circuit === b.circuit
    && a.tileGap === b.tileGap
    && a.sheetMm === b.sheetMm
    && a.sheet === b.sheet;
}

/** Whether circuit has any copper. Parts alone count. */
function hasCopper(circuit: Circuit | null): boolean {
  return !!circuit && (!!circuit.leds.length || !!circuit.battery || !!circuit.wires?.length || !!circuit.parts?.length);
}

/** The warning for copper that could not be planned. */
function copperWarning(err: unknown): string {
  return `Copper could not be placed on the folded model: ${err instanceof Error ? err.message : String(err)}`;
}

/**
 * Run plan only when an input changes identity. Failed plans are cached with their warning.
 * Big boards need force. Async plans report onBusy then onPlanned, stale results are dropped.
 */
export function memoizeFoldedOverlay(
  plan: FoldedOverlayPlanner,
): (input: FoldedOverlayInput) => AnchoredMesh[] {
  let last: { input: FoldedOverlayInput; traces: AnchoredMesh[]; warning: string | null } | null = null;
  let running: { input: FoldedOverlayInput } | null = null;
  return (input) => {
    if (running && !sameInputs(running.input, input)) running = null;
    if (!(last && sameInputs(last.input, input))) {
      if (running) {
        input.onBusy?.(PLANNING_ROUTES);
        return [];
      }
      const leds = input.circuit?.leds.length ?? 0;
      if (!input.force && leds >= DEFERRED_OVERLAY_LEDS) {
        input.onDeferred?.(`${leds} LEDs: routing them takes a while, so the folded copper is planned on request. Press Folded form in Electronics to see it.`);
        return [];
      }
      let warning: string | null = null;
      // nothing to route, answer here
      const result = input.fold && hasCopper(input.circuit)
        ? plan({ ...input, onWarning: (message) => (warning = message) })
        : [];
      if (!Array.isArray(result)) {
        const job = { input };
        running = job;
        const land = (traces: AnchoredMesh[], warned: string | null) => {
          if (running !== job) return; // overtaken while it ran
          running = null;
          last = { input, traces, warning: warned };
          input.onPlanned?.();
        };
        result.then((traces) => land(traces, warning), (err) => land([], copperWarning(err)));
        input.onBusy?.(PLANNING_ROUTES);
        return [];
      }
      last = { input, traces: result, warning };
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
  if (!fold || !hasCopper(circuit)) return [];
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
    onWarning?.(copperWarning(err));
    return [];
  }
}

/** Job data without callbacks, which can't be posted. */
export function foldedOverlayJob({ fold, circuit, tileGap, sheetMm, sheet }: FoldedOverlayInput): FoldedOverlayJob {
  return { fold, circuit, tileGap, sheetMm, sheet };
}

/** Plan a job on this thread and package the reply. Run by the worker. */
export function runFoldedOverlayJob(job: FoldedOverlayJob): FoldedOverlayReply {
  let warning: string | null = null;
  const traces = resolveFoldedCopperOverlay({ ...job, onWarning: (message) => (warning = message) });
  return { traces, warning };
}
