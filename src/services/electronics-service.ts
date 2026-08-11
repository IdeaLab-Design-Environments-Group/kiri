/** Routed LED circuit for the shown pattern (viewer model, else loaded model). Pure. */
import { planRoutesFreeform } from "../model/electronics-field-routing.js";
import type { Circuit, RoutedCircuit } from "../model/electronics.js";
import type { LoadedModel } from "../model/fold-file.js";
import type { ShownModel } from "./sim-scene-service.js";

/** The flat pattern the electronics tool currently targets, or null if none is shown. */
export function resolveElectronicsTarget(
  model: LoadedModel | null,
  shown: ShownModel | null,
): ShownModel | null {
  return shown ?? (model?.kind === "fold" ? { object: model.object, name: model.name } : null);
}

/** Plan the routed circuit for the displayed pattern, or null if nothing is shown. */
export function resolveRoutedCircuit(
  model: LoadedModel | null,
  shown: ShownModel | null,
  circuit: Circuit,
): RoutedCircuit | null {
  const src = resolveElectronicsTarget(model, shown);
  if (!src) return null;
  return planRoutesFreeform(src.object, circuit);
}
