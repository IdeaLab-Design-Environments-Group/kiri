/** Picks the mesh the STL export targets (viewer model, else loaded fold) and builds the payload. Pure. */
import { buildStlExport, type StlExport } from "../model/stl-export.js";
import type { LoadedModel } from "../model/fold-file.js";
import type { ShownModel } from "./sim-scene-service.js";

export function resolveStlExport(
  model: LoadedModel | null,
  shown: ShownModel | null,
  heightUnits?: number | null,
  maxSubdiv?: number | null,
  inset?: number | null,
  printSize?: number | null,
): StlExport | null {
  const src = shown ?? (model?.kind === "fold" ? { object: model.object, name: model.name } : null);
  if (!src) return null;
  return buildStlExport(src.object, baseName(src.name), heightUnits, maxSubdiv, inset, printSize);
}

function baseName(name: string): string {
  return name.replace(/\.(fkld|fold|json|stl|obj)$/i, "") || "kirigami";
}
