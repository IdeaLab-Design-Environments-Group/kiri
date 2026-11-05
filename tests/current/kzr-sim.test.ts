/** src/sim via buildScene: the guided pyramid must match AKDE, apex closed, base at R, height H */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildScene } from "../../src/sim/scene.js";
import { maxTensileStrain, meanTensileStrain, REFERENCE_ONLY_EXAMPLES } from "../../src/sim/strain.js";
import type { FoldFile } from "../../src/model/fold-file.js";

function loadExample(name: string): FoldFile {
  const url = new URL(`../../public/examples/${name}`, import.meta.url);
  return JSON.parse(readFileSync(fileURLToPath(url), "utf8")) as FoldFile;
}

describe("kirigamizer app sim path (src/sim via scene.buildScene)", () => {
  it("recognizes the bundled AKDE pyramid FKLD and folds it guided (AKDE-faithful)", { timeout: 15000 }, () => {
    const fold = loadExample("akde-square-pyramid.fkld");
    const built = buildScene(fold);
    expect(built).not.toBeNull();
    expect(built!.mode).toBe("guided");

    const { net, model, solver } = built!.scene;
    solver.solve(16000, 1);

    for (let i = 0; i < model.position.length; i++) {
      expect(Number.isFinite(model.position[i])).toBe(true);
    }

    const meanZ = (ids: number[]) => ids.reduce((a, i) => a + model.position[3 * i + 2], 0) / ids.length;
    const meanR = (ids: number[]) =>
      ids.reduce((a, i) => a + Math.hypot(model.position[3 * i], model.position[3 * i + 1]), 0) / ids.length;

    // apex tips meet on the axis as the major cut closes, base spreads to R
    expect(meanR(net.tips)).toBeLessThan(0.05 * net.meta.R);
    expect(meanR(net.base)).toBeCloseTo(net.meta.R, 1);

    // cone height tracks the designed apex altitude H
    const height = Math.abs(meanZ(net.base) - meanZ(net.tips));
    expect(height).toBeCloseTo(net.meta.H, 1);

    // near-isometric: molecules tuck via their cuts. Stretch only — compression at the cut mouths is
    // legitimate (see src/sim/strain.ts) and is what the app shows, so an absolute mean of ~0.18 here
    // measured the cut geometry, not a bad fold.
    expect(meanTensileStrain(model)).toBeLessThan(0.05);
    expect(maxTensileStrain(model)).toBeLessThan(0.12);
  });

  // akde-hex and decagon are reference-only (#14): their goals aren't isometric to the flat net
  // once a regenerated file passes mean < 0.05, max < 0.12, move it to REACHABLE in fold-realism.test.ts
  it("hex and decagon goal poses are not isometric (reference-only, known gap)", () => {
    for (const name of REFERENCE_ONLY_EXAMPLES) {
      const { model } = buildScene(loadExample(name))!.scene;
      model.position.set(model.goal);
      expect(maxTensileStrain(model)).toBeGreaterThan(0.12);
    }
  });

  it("folds a generic FKLD crease pattern (free path) without blowing up", () => {
    const fold = loadExample("fold-upstream/diagonal-cp.fold");
    const built = buildScene(fold);
    expect(built).not.toBeNull();
    expect(built!.mode).toBe("free");
    const { model, solver } = built!.scene;
    solver.solve(4000, 1);
    for (let i = 0; i < model.position.length; i++) {
      expect(Number.isFinite(model.position[i])).toBe(true);
    }
  });
});
