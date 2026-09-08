/** Picks the model the 3D Sim folds (viewer model, else loaded fold) and builds its scene. Pure. */
import { buildScene } from "../sim/index.js";
import type { BuiltScene, FoldScene, SimMaterial } from "../sim/index.js";
import type { FoldFile, LoadedModel } from "../model/fold-file.js";

/** Scene cache per FoldFile and material, scene builds are expensive and FoldFiles are replaced on load. */
const sceneCache = new WeakMap<FoldFile, Map<SimMaterial, BuiltScene | null>>();

function cachedScene(fold: FoldFile, material: SimMaterial): BuiltScene | null {
  let byMaterial = sceneCache.get(fold);
  if (!byMaterial) {
    byMaterial = new Map();
    sceneCache.set(fold, byMaterial);
  }
  if (!byMaterial.has(material)) byMaterial.set(material, buildScene(fold, material));
  const built = byMaterial.get(material) ?? null;
  if (!built) return null;

  // reuse the cached scene but reset its dynamic buffers first
  const { model, solver } = built.scene;
  model.position.set(model.rest);
  model.velocity.fill(0);
  model.force.fill(0);
  model.collide?.hash.clear();
  if (model.guideWeight !== undefined) model.guideWeight = 1;
  model.guideScratchFold = undefined;
  solver.foldPercent = 0;
  solver.theta.fill(0);
  return built;
}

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
  const built = cachedScene(src.object, material);
  return built
    ? { scene: built.scene, title: `${src.name} — ${built.material} · ${built.sim} sim (${built.mode})` }
    : null;
}
