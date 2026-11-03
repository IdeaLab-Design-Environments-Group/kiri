/** Corridor tests on small hand-built folds. Bridges and zero-width seams are tested elsewhere. */
import { describe, expect, it } from "vitest";
import { flatFaces, gapGraph, type Vec2 } from "../../../src/model/electronics.js";
import type { FoldFile } from "../../../src/model/fold-file.js";
import { buildCorridor, searchCorridor, tapeOffBodyAt, tapeOnBody } from "../../../src/model/corridor.js";
import { batteryTerminals, patternDiag, tapeMmFor, tapeWidthFor } from "../../../src/model/electronics-routing.js";
import { segNearSeg, segPointDist } from "../../../src/model/trace-geometry.js";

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

/** Four unit tiles in a square: 0 bottom-left, 1 bottom-right, 2 top-left, 3 top-right. */
const GRID = fold([
  [[0, 0], [1, 0], [1, 1], [0, 1]],
  [[1, 0], [2, 0], [2, 1], [1, 1]],
  [[0, 1], [1, 1], [1, 2], [0, 2]],
  [[1, 1], [2, 1], [2, 2], [1, 2]],
]);

function corridorOf(f: FoldFile) {
  const faces = flatFaces(f);
  const gaps = gapGraph(f, faces).gaps;
  const c = buildCorridor(faces, gaps, 0, tapeWidthFor(faces), undefined, tapeMmFor(faces));
  return { faces, c };
}

describe("model/corridor › the strict search", () => {
  it("does not step onto the other net's tape, even where it only touches it", () => {
    // Other net runs along the 0/1 hinge. Touching it is copper on copper, so strict pass goes via tiles 2 and 3.
    const { c } = corridorOf(GRID);
    const onHinge = [...c.point.entries()]
      .filter(([k]) => { const f = c.faceOf.get(k)!; return f.includes(0) && f.includes(1); })
      .map(([, p]) => p);
    expect(onHinge).toHaveLength(2);
    const theirs: Vec2[][] = [onHinge];
    const origin = { x: 0.5, y: 0.5 };
    const path = searchCorridor(c, 0, 1, new Set(), new Map(), null, true, origin, null, null, theirs);
    expect(path.length).toBeGreaterThan(0);
    path.unshift(origin);
    for (let i = 1; i < path.length; i++) {
      expect(segNearSeg(path[i - 1]!, path[i]!, onHinge[0]!, onHinge[1]!)).toBeGreaterThan(1e-6);
    }
  });

  it("does not set off past the other net's terminal", () => {
    // Two squares joined by a neck. GND's first leg out of its terminal passed the PWR terminal unchecked.
    const NECK = fold([
      [[0, 0], [10, 0], [10, 4], [10, 6], [10, 10], [0, 10]],
      [[10, 4], [11, 4], [11, 6], [10, 6]],
      [[11, 0], [16, 0], [16, 10], [11, 10], [11, 6], [11, 4]],
      [[16, 0], [21, 0], [21, 10], [16, 10]],
    ]);
    const { faces, c } = corridorOf(NECK);
    const tapeW = tapeWidthFor(faces);
    const term = batteryTerminals(faces[0]!.centroid, patternDiag(faces), faces[0]!.poly, tapeW);
    const forbid = { at: term.pwr, r: term.half + tapeW / 2 };
    const onBody = (a: Vec2, b: Vec2): boolean => tapeOnBody(faces, tapeW, a, b);
    const path = searchCorridor(c, 0, 2, new Set(), new Map(), forbid, true, term.gnd, onBody, null, null);
    // a way round or no path (sending the caller to the tolled pass), never a leg across
    if (path.length) expect(segPointDist(term.gnd, path[0]!, term.pwr)).toBeGreaterThanOrEqual(forbid.r);
  });
});
