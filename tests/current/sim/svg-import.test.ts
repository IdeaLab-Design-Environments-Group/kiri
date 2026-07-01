/**
 * Port of Origami Simulator's loadSVG on its miyamotoTower.svg: colour to assignment, opacity to angle
 * (0.5 is ±90°), face finding, oriented manifold. Then free-folds it isometrically with cuts opening.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { importOrigamiSimulatorSvg } from "../../../src/sim/svg-import.js";
import { buildScene } from "../../../src/sim/scene.js";
import type { FoldFile } from "../../../src/model/fold-file.js";

const svg = readFileSync("public/examples/miyamotoTower.svg", "utf8");

describe("Origami Simulator SVG import (loadSVG 1:1 port) — Miyamoto RES tower", () => {
  const imported = importOrigamiSimulatorSvg(svg, { recenter: true });
  const { stats } = imported;

  it("extracts the OS crease set from colour + opacity", () => {
    // ~20 mountains, ~56 valleys, 86 facets, ~100 cuts, 4 border edges from the black rect
    expect(stats.mountains).toBeGreaterThanOrEqual(18);
    expect(stats.mountains).toBeLessThanOrEqual(22);
    expect(stats.valleys).toBeGreaterThanOrEqual(52);
    expect(stats.valleys).toBeLessThanOrEqual(60);
    expect(stats.facets).toBeGreaterThanOrEqual(80);
    expect(stats.cuts).toBeGreaterThanOrEqual(95);
    expect(stats.borders).toBe(4);
    // fold angles are the opacity-0.5 ⇒ ±90° encoding, in degrees
    const deg = (imported.edges_foldAngle as (number | null)[]).filter((a): a is number => a != null);
    const uniq = Array.from(new Set(deg.map((d) => Math.round(d)))).sort((a, b) => a - b);
    expect(uniq).toEqual([-90, 0, 90]);
  });

  it("finds faces forming a clean, consistently-oriented 2-manifold", () => {
    const faces = imported.faces_vertices as number[][];
    expect(faces.length).toBeGreaterThanOrEqual(135);
    // No degenerate faces.
    expect(faces.every((f) => f.length >= 3)).toBe(true);
    // Orientation consistency: no directed edge is used by more than one face.
    const dir = new Map<string, number>();
    const undir = new Map<string, number>();
    for (const f of faces) {
      for (let j = 0; j < f.length; j++) {
        const a = f[j], b = f[(j + 1) % f.length];
        dir.set(`${a},${b}`, (dir.get(`${a},${b}`) ?? 0) + 1);
        const k = a < b ? `${a},${b}` : `${b},${a}`;
        undir.set(k, (undir.get(k) ?? 0) + 1);
      }
    }
    expect(Array.from(dir.values()).every((c) => c === 1)).toBe(true); // consistent winding
    // interior edges used by 2 faces, the 4 border edges by 1
    const boundary = Array.from(undir.values()).filter((c) => c === 1).length;
    expect(boundary).toBe(4);
    expect(Array.from(undir.values()).every((c) => c <= 2)).toBe(true);
  });

  it("builds a free kirigami scene whose cuts split open", () => {
    const built = buildScene(imported as FoldFile);
    expect(built).not.toBeNull();
    expect(built!.mode).toBe("free");
    expect(built!.sim).toBe("kirigami");
    const { model } = built!.scene;
    // cuts split into separate lips, so more nodes than the flat sheet
    expect(model.numNodes).toBeGreaterThan(stats.vertices);
    expect(Array.from(model.driven).every((d) => d === 0)).toBe(true); // truly free
  });

  it("free-folds isometrically and stays finite", { timeout: 60_000 }, () => {
    const built = buildScene(imported as FoldFile)!;
    const { model, solver } = built.scene;
    // RES crease set folds flat near-isometrically (no collision needed), the tall tower needs guided actuation
    for (let k = 1; k <= 6; k++) solver.solve(2500, k / 6);
    solver.solve(4000, 1.0);
    let strain = 0;
    for (let i = 0; i < model.beams.count; i++) {
      const a = model.beams.n0[i], b = model.beams.n1[i];
      const l = Math.hypot(
        model.position[3 * a] - model.position[3 * b],
        model.position[3 * a + 1] - model.position[3 * b + 1],
        model.position[3 * a + 2] - model.position[3 * b + 2],
      );
      strain += Math.abs(l / model.beams.rest[i] - 1);
    }
    expect(strain / Math.max(1, model.beams.count)).toBeLessThan(0.05);
    for (let i = 0; i < model.position.length; i++) expect(Number.isFinite(model.position[i])).toBe(true);
  });
});
