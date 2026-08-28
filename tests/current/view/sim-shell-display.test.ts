import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildScene } from "../../../src/sim/scene.js";
import type { FoldFile } from "../../../src/model/fold-file.js";

function load(name: string): FoldFile {
  const url = new URL(`../../../public/examples/${name}`, import.meta.url);
  return JSON.parse(readFileSync(fileURLToPath(url), "utf8")) as FoldFile;
}

describe("sim mesh display contract", () => {
  // a declared footprint (akde-hex) takes the faithful path: full triangulated mesh, meta.N = 0
  it("akde-hex (declared footprint): faithful full mesh, sheet whole, not a recomputed shell", () => {
    const fold = load("akde-hex.fkld");
    const inV = fold.vertices_coords!.length;
    const { net, model } = buildScene(fold)!.scene;
    expect(net.meta.N).toBe(0); // not a recomputed pyramid net → sim-canvas draws the full mesh
    expect(net.tips.length).toBe(0);
    // every "C" is the sheet silhouette cut open to flatten, nothing is split so vertices match (see fold-ops.ts)
    expect(model.numNodes).toBe(inV);
    // still drawn as cut lines, the cutter cuts them
    expect(net.edges.some((e) => e.assignment === "C")).toBe(true);
  });

  // no declared footprint (akde-square-pyramid): recomputed 7N shell net with N distinct apex tips
  it("akde-square-pyramid (no footprint): recomputed 7N shell net, N distinct tips", () => {
    const built = buildScene(load("akde-square-pyramid.fkld"))!;
    expect(built.mode).toBe("guided");
    const { net } = built.scene;
    expect(net.meta.N).toBe(4);
    expect(net.faces.length).toBe(7 * net.meta.N);
    expect(net.tips.length).toBe(4);
    expect(new Set(net.tips).size).toBe(4);
  });
});
