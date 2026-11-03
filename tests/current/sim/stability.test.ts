/** solveUntilSettled with the free-mesh preset must settle every bundled crease pattern, also determinism */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildScene } from "../../../src/sim/scene.js";
import { computeDt } from "../../../src/sim/forces.js";
import { FoldRunner } from "../../../src/sim/fold-run.js";
import type { BarHingeModel } from "../../../src/sim/model.js";
import type { FoldFile } from "../../../src/model/fold-file.js";

function loadExample(name: string): FoldFile {
  const url = new URL(`../../../public/examples/${name}`, import.meta.url);
  return JSON.parse(readFileSync(fileURLToPath(url), "utf8")) as FoldFile;
}

function meanStrain(model: BarHingeModel): number {
  const p = model.position;
  let s = 0;
  for (let i = 0; i < model.beams.count; i++) {
    const a = model.beams.n0[i];
    const b = model.beams.n1[i];
    const l = Math.hypot(p[3 * a] - p[3 * b], p[3 * a + 1] - p[3 * b + 1], p[3 * a + 2] - p[3 * b + 2]);
    s += Math.abs(l / model.beams.rest[i] - 1);
  }
  return s / model.beams.count;
}

// frustrated meshes orbit their equilibrium under viscous damping, so use the Otter kinetic quench
// plus rigid-body motion removal
const FREE_PRESET = {
  target: 1,
  maxIters: 20000,
  easeRate: 0.01,
  keEps: 1e-2,
  minSettleIters: 300,
  quench: true,
  removeRigidBody: true,
  guard: true,
} as const;

const FREE_EXAMPLES = [
  "fold-upstream/simple.fold",
  "fold-upstream/squaretwist.fold",
  "fold-upstream/box.fold",
  "fold-upstream/diagonal-cp.fold",
];

describe("solveUntilSettled — free crease patterns settle to a stable pose", () => {
  for (const name of FREE_EXAMPLES) {
    it(`${name}: finite, converged, bounded strain`, () => {
      const built = buildScene(loadExample(name));
      expect(built, `${name} should be a foldable scene`).not.toBeNull();
      expect(built!.mode).toBe("free");

      const { model, solver } = built!.scene;
      const res = solver.solveUntilSettled(FREE_PRESET);

      for (let i = 0; i < model.position.length; i++) {
        expect(Number.isFinite(model.position[i])).toBe(true);
      }
      expect(res.converged, `KE ${res.ke} after ${res.iters} iters`).toBe(true);
      expect(res.ke).toBeLessThan(FREE_PRESET.keEps);
      expect(meanStrain(model)).toBeLessThan(0.25);
    });
  }
});

describe("solveUntilSettled — determinism", () => {
  it("the same input folds bit-identically twice", () => {
    const a = buildScene(loadExample("fold-upstream/squaretwist.fold"))!.scene;
    const b = buildScene(loadExample("fold-upstream/squaretwist.fold"))!.scene;
    a.solver.solveUntilSettled(FREE_PRESET);
    b.solver.solveUntilSettled(FREE_PRESET);
    let maxDiff = 0;
    for (let i = 0; i < a.model.position.length; i++) {
      maxDiff = Math.max(maxDiff, Math.abs(a.model.position[i] - b.model.position[i]));
    }
    expect(maxDiff).toBe(0);
  });
});

describe("AKDE dt invariant (fidelity guard)", () => {
  it("the guided pyramid solver dt equals computeDt(model) — AKDE dt cannot silently drift", () => {
    const built = buildScene(loadExample("akde-square-pyramid.fkld"))!;
    expect(built.mode).toBe("guided");
    expect(built.scene.solver.dt).toBe(computeDt(built.scene.model));
  });
});

// printed bars damp harder (zeta 1.0, scale 0.8), on a high-valence fan that outgrew the explicit step
describe("printed fold stays bounded on a high-valence fan", () => {
  it("drums-tom-low folds 60 frames with finite, bounded positions", () => {
    const built = buildScene(loadExample("drums-tom-low.fkld"), "printed")!;
    const { model, solver } = built.scene;
    const runner = new FoldRunner(model, solver);
    runner.setTarget(1);
    for (let f = 0; f < 60; f++) runner.frame();
    let maxR = 0;
    for (let i = 0; i < model.numNodes; i++) {
      const p = model.position;
      maxR = Math.max(maxR, Math.hypot(p[3 * i], p[3 * i + 1], p[3 * i + 2]));
    }
    expect(Number.isFinite(maxR)).toBe(true);
    // the model is normalized to a bounding-sphere radius of 1
    expect(maxR).toBeLessThan(3);
  });
});
