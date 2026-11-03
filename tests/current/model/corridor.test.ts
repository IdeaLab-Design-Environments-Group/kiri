/** Corridor tests on small hand-built folds. Bridges and zero-width seams are tested elsewhere. */
import { describe, expect, it } from "vitest";
import { flatFaces } from "../../../src/model/electronics.js";
import type { FoldFile } from "../../../src/model/fold-file.js";
import { tapeOffBodyAt, tapeOnBody } from "../../../src/model/corridor.js";

/** FOLD from face outlines, sharing vertices where outlines meet at a corner. */
function fold(polys: [number, number][][]): FoldFile {
  const verts: [number, number][] = [];
  const idx = (p: [number, number]): number => {
    const k = verts.findIndex((v) => Math.abs(v[0] - p[0]) < 1e-9 && Math.abs(v[1] - p[1]) < 1e-9);
    if (k >= 0) return k;
    verts.push(p);
    return verts.length - 1;
  };
  return { vertices_coords: verts, faces_vertices: polys.map((poly) => poly.map(idx)) } as unknown as FoldFile;
}

describe("model/corridor › a strip of tape", () => {
  it("is off the body when its centreline runs along a slit narrower than the tape", () => {
    // tiles 0.5 apart, tape 1.5: laid along the slit, both strip edges on material, middle over nothing
    const faces = flatFaces(fold([
      [[0, 0], [10, 0], [10, 10], [0, 10]],
      [[10.5, 0], [20, 0], [20, 10], [10.5, 10]],
    ]));
    const a = { x: 10.25, y: 1 }, b = { x: 10.25, y: 9 };
    expect(tapeOnBody(faces, 1.5, a, b)).toBe(false);
    expect(tapeOffBodyAt(faces, 1.5, a, b)).not.toBeNull();
    // The controls: wholly on one tile is fine, across the slit is not.
    expect(tapeOnBody(faces, 1.5, { x: 2, y: 5 }, { x: 8, y: 5 })).toBe(true);
    expect(tapeOnBody(faces, 1.5, { x: 5, y: 5 }, { x: 15, y: 5 })).toBe(false);
  });
});
