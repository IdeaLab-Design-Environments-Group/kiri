/** Picks the pattern the SVG export targets (viewer model, else loaded fold) and builds the payload. Pure. */
import { buildFkldSvgExport, type SvgExportPayload } from "../model/fkld-svg-export.js";
import type { Circuit } from "../model/electronics.js";
import type { LoadedModel } from "../model/fold-file.js";
import type { ShownModel } from "./sim-scene-service.js";

export function resolveSvgExport(
  model: LoadedModel | null,
  shown: ShownModel | null,
  /** STL print size, so the cut pattern matches the printed size. */
  sheetMm?: number,
): SvgExportPayload | null {
  const src = shown ?? (model?.kind === "fold" ? { object: model.object, name: model.name } : null);
  if (!src) return null;
  return buildFkldSvgExport(src.object, baseName(src.name), sheetMm);
}

function baseName(name: string): string {
  return name.replace(/\.(fkld|fold|json)$/i, "") || "kirigami";
}
