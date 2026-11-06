import { readFileSync, readdirSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** Keeps three.js and the solver out of the main bundle, so a failed 3D fetch only loses the sim */
const SRC = new URL("../../../src/", import.meta.url).pathname;

/** Files allowed to import three.js: 3D view, GPU solver, Export 3D tile preview. All loaded on demand */
const THREE_D = ["view/sim-canvas.ts", "view/stl-preview.ts", "sim/gpu/"];

function sources(dir = SRC, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = dir + name;
    if (statSync(full).isDirectory()) sources(full + "/", out);
    else if (name.endsWith(".ts")) out.push(full.slice(SRC.length));
  }
  return out;
}

/** Real imports only, mentions in prose do not count */
function importsOf(rel: string): string[] {
  const text = readFileSync(SRC + rel, "utf8");
  return [...text.matchAll(/^\s*import\s[^;]*?from\s*["']([^"']+)["']/gm)]
    .filter((m) => !/^\s*import\s+type\s/.test(m[0])) // type-only imports are erased at runtime
    .map((m) => m[1]!);
}

describe("view/sim boundary", () => {
  it("keeps three.js inside the 3D subsystem", () => {
    const leaks = sources()
      .filter((f) => !THREE_D.some((allowed) => f.startsWith(allowed)))
      .filter((f) => importsOf(f).some((i) => i === "three" || i.startsWith("three/")));
    expect(leaks, `these modules would pull three.js into the main bundle: ${leaks.join(", ")}`)
      .toEqual([]);
  });

  it("reaches the 3D view only through the interface, and only on demand", () => {
    // a static SimCanvas import anywhere would put the chunk in the main bundle
    const statics = sources()
      .filter((f) => f !== "view/sim-canvas.ts")
      .filter((f) => importsOf(f).some((i) => i.includes("sim-canvas")));
    expect(statics, `these modules import the 3D view eagerly: ${statics.join(", ")}`).toEqual([]);

    // And the modal holds the interface, not the class.
    const modal = readFileSync(SRC + "view/sim-modal.ts", "utf8");
    expect(modal).toContain("import type { SimView }");
    // loaded with a dynamic import, any form
    expect(modal).toMatch(/[^.\w]import\(\s*(\/\*[^*]*\*\/\s*)?[`"']\.\/sim-canvas/);
  });

  it("fetches the Export dialog's 3D tile preview only on demand", () => {
    const statics = sources()
      .filter((f) => f !== "view/stl-preview.ts")
      .filter((f) => importsOf(f).some((i) => i.includes("stl-preview")));
    expect(statics, `these modules import the tile preview eagerly: ${statics.join(", ")}`).toEqual([]);
    expect(readFileSync(SRC + "main.ts", "utf8")).toMatch(/[^.\w]import\(\s*[`"']\.\/view\/stl-preview/);
    // The dialog and its preview lifecycle hold only the interface.
    expect(importsOf("view/tile-preview.ts")).toEqual([]);
  });

  it("keeps the boundary itself free of 3D dependencies", () => {
    // sim-view.ts is imported by the app, so it may only import types
    const runtime = importsOf("view/sim-view.ts");
    expect(runtime).toEqual([]);
  });
});
