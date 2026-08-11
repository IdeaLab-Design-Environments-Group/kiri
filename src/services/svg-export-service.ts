/** Picks the pattern the SVG export targets (viewer model, else loaded fold) and builds the payload. Pure. */
import { buildFkldSvgExport, type SvgExportPayload } from "../model/fkld-svg-export.js";
import { planRoutesFreeform } from "../model/electronics-field-routing.js";
import type { Circuit } from "../model/electronics.js";
import type { LoadedModel } from "../model/fold-file.js";
import type { ShownModel } from "./sim-scene-service.js";

export function resolveSvgExport(
  model: LoadedModel | null,
  shown: ShownModel | null,
  circuit?: Circuit | null,
): SvgExportPayload | null {
  const src = shown ?? (model?.kind === "fold" ? { object: model.object, name: model.name } : null);
  if (!src) return null;
  // with LEDs placed, add a routed copper layer aligned to cut/score
  const copper = circuit && circuit.leds.length > 0 ? planRoutesFreeform(src.object, circuit).traces : [];
  return buildFkldSvgExport(src.object, baseName(src.name), copper);
}

function baseName(name: string): string {
  return name.replace(/\.(fkld|fold|json)$/i, "") || "kirigami";
}
