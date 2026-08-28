/**
 * Declared-goal guided fold (applyDeclaredGoal) on AKDE presets: the form sets crease targets and
 * a soft guide, released at the end (see fold-realism.test.ts).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildScene } from "../../../src/sim/scene.js";
import type { FoldFile } from "../../../src/model/fold-file.js";

/** Mean tensile strain over bars that must keep length, free edges and compression excluded */
function freeBarStrain(model: {
  beams: { count: number; n0: Int32Array; n1: Int32Array; rest: Float32Array; free?: Uint8Array };
  position: Float32Array;
  driven: Uint8Array;
}): number {
  let s = 0;
  let n = 0;
  for (let i = 0; i < model.beams.count; i++) {
    const a = model.beams.n0[i];
    const b = model.beams.n1[i];
    if (model.beams.free?.[i]) continue;
    const l = Math.hypot(
      model.position[3 * a] - model.position[3 * b],
      model.position[3 * a + 1] - model.position[3 * b + 1],
      model.position[3 * a + 2] - model.position[3 * b + 2],
    );
    s += Math.max(0, l / model.beams.rest[i] - 1);
    n++;
  }
  return s / Math.max(1, n);
}

describe("bundled AKDE guided examples cone cleanly (declared folded-form)", () => {
  for (const name of ["akde-decagon-pyramid", "akde-hex"]) {
    it(`${name}: sheet left whole, guided, rises into a 3D cone`, { timeout: 60_000 }, () => {
      const fold = JSON.parse(readFileSync(`public/examples/${name}.fkld`, "utf8")) as FoldFile;
      const inV = fold.vertices_coords!.length;
      const built = buildScene(fold);
      expect(built).not.toBeNull();
      expect(built!.mode).toBe("guided");
      expect(built!.sim).toBe("kirigami");
      const { model, solver } = built!.scene;

      // sheet not torn: same vertex count as the pattern, since every "C" here is the silhouette
      expect(model.numNodes).toBe(inV);
      // every M/V score line is a crease, no more and no fewer
      const scored = (fold.edges_assignment as string[]).filter((a) => a === "M" || a === "V").length;
      let mv = 0;
      for (let i = 0; i < model.creases.count; i++) {
        const a = model.creases.assignment[i];
        if (a === "M" || a === "V") mv++;
      }
      expect(mv).toBe(scored);
      expect(Array.from(model.driven).some((d) => d === 1)).toBe(true);

      // every FKLD face survives splitCuts and removeRedundantVertices, dropped slivers leave holes
      expect(model.faces.count).toBe(fold.faces_vertices!.length);

      solver.solve(16000, 1);

      // rises to a cone: real z extent, near-isometric interior
      let zLo = Infinity, zHi = -Infinity, xLo = Infinity, xHi = -Infinity;
      for (let i = 0; i < model.numNodes; i++) {
        zLo = Math.min(zLo, model.position[3 * i + 2]);
        zHi = Math.max(zHi, model.position[3 * i + 2]);
        xLo = Math.min(xLo, model.position[3 * i]);
        xHi = Math.max(xHi, model.position[3 * i]);
      }
      expect(zHi - zLo).toBeGreaterThan(0.2 * (xHi - xLo));
      expect(freeBarStrain(model)).toBeLessThan(0.15);
      for (let i = 0; i < model.position.length; i++) expect(Number.isFinite(model.position[i])).toBe(true);
    });
  }
});
