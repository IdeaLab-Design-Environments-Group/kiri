/** Picks the model the 3D Sim folds (viewer model, else loaded fold) and builds its scene. Pure. */
import { buildScene } from "../sim/index.js";
import type { FoldScene, SimMaterial } from "../sim/index.js";
import type { FoldFile, LoadedModel } from "../model/fold-file.js";

export interface ShownModel {
  object: FoldFile;
  name: string;
}

export function resolveSimScene(
  model: LoadedModel | null,
  shown: ShownModel | null,
  material: SimMaterial = "vinyl",
): { scene: FoldScene; title: string } | null {
  const src = shown ?? (model?.kind === "fold" ? { object: model.object, name: model.name } : null);
  if (!src) return null;
  const built = buildScene(src.object, material);
  return built
    ? { scene: built.scene, title: `${src.name} — ${built.material} · ${built.sim} sim (${built.mode})` }
    : null;
}
