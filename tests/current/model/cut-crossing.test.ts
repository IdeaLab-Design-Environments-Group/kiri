/** Copper must not span a cut, containment misses zero-width cuts, like kirigami-flap's three. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { flatFaces, gapGraph, ledOf, type FlatFace, type Led, type Vec2 } from "../../../src/model/electronics.js";
import type { FoldFile } from "../../../src/model/fold-file.js";
import {
  planRoutes,
  seamCrossing,
  segsCross,
  tapeOnBody,
  tapeWidthFor,
} from "../../../src/model/electronics-routing.js";

const EXAMPLES = new URL("../../../public/examples/", import.meta.url).pathname;

function load(name: string): FoldFile {
  return JSON.parse(readFileSync(`${EXAMPLES}${name}`, "utf8")) as FoldFile;
}

/** Edges lying exactly on another edge: cuts that have not opened. */
function zeroWidthCuts(fold: FoldFile): [Vec2, Vec2][] {
  const co = (fold.vertices_coords ?? []) as number[][];
  const ev = (fold.edges_vertices ?? []) as number[][];
  const key = (p: number[]): string => `${Math.round(p[0]! * 1e6)}_${Math.round(p[1]! * 1e6)}`;
  const byLine = new Map<string, number[]>();
  ev.forEach((e, i) => {
    const a = key(co[e[0]!]!), b = key(co[e[1]!]!);
    const line = a < b ? `${a}|${b}` : `${b}|${a}`;
    byLine.set(line, [...(byLine.get(line) ?? []), i]);
  });
  return [...byLine.values()]
    .filter((v) => v.length > 1)
    .map((v) => {
      const e = ev[v[0]!]!;
      return [
        { x: co[e[0]!]![0]!, y: co[e[0]!]![1]! },
        { x: co[e[1]!]![0]!, y: co[e[1]!]![1]! },
      ] as [Vec2, Vec2];
    });
}

function ledsOn(gaps: { faceA: number; faceB: number }[], max: number): Led[] {
  const leds: Led[] = [];
  const seen = new Set<string>();
  for (const g of gaps) {
    const l = ledOf(g.faceA, g.faceB);
    const k = `${l.a}_${l.b}`;
    if (seen.has(k)) continue;
    seen.add(k);
    leds.push(l);
    if (leds.length >= max) break;
  }
  return leds;
}

/** Two unit squares side by side, slit splits the shared edge into two coincident edges. */
function twoTiles(slit: boolean): FoldFile {
  return slit
    ? ({
        // vertices 1,4 and 6,7 coincide: an unopened cut
        vertices_coords: [[0, 0], [1, 0], [0, 1], [1, 1], [1, 0], [2, 0], [1, 1], [2, 1]],
        faces_vertices: [[0, 1, 3, 2], [4, 5, 7, 6]],
        edges_vertices: [[1, 3], [4, 6]],
        edges_assignment: ["C", "C"],
      } as unknown as FoldFile)
    : ({
        vertices_coords: [[0, 0], [1, 0], [0, 1], [1, 1], [2, 0], [2, 1]],
        faces_vertices: [[0, 1, 3, 2], [1, 4, 5, 3]],
        edges_vertices: [[1, 3]],
        edges_assignment: ["M"],
      } as unknown as FoldFile);
}

describe("model/cut-crossing", () => {
  it("does not lay copper across a cut whose lips have not opened", () => {
    // regression: kirigami-flap with battery on face 2 got two runs laid over its coincident cuts
    const fold = load("kirigami-flap.fkld");
    const cuts = zeroWidthCuts(fold);
    expect(cuts, "the fixture no longer has a zero-width cut to test").toHaveLength(3);

    const faces = flatFaces(fold);
    const { gaps } = gapGraph(fold, faces);
    const leds = ledsOn(gaps, 6);
    for (const face of [0, 1, 2]) {
      const r = planRoutes(faces, gaps, { leds, battery: { face } });
      let crossings = 0;
      for (const t of r.traces) {
        for (let i = 1; i < t.pts.length; i++) {
          for (const [p, q] of cuts) if (segsCross(t.pts[i - 1]!, t.pts[i]!, p, q)) crossings++;
        }
      }
      expect(crossings, `battery on face ${face} spanned a cut`).toBe(0);
    }
  });

  it("refuses a strip laid over an unopened cut, and allows one that stays on its own side", () => {
    const faces: FlatFace[] = flatFaces(twoTiles(true));
    const tapeW = tapeWidthFor(faces);
    expect(tapeOnBody(faces, tapeW, { x: 0.5, y: 0.5 }, { x: 1.5, y: 0.5 })).toBe(false);
    expect(tapeOnBody(faces, tapeW, { x: 0.2, y: 0.4 }, { x: 0.8, y: 0.6 })).toBe(true);
  });

  it("still lets copper cross a hinge, which looks identical in coordinates", () => {
    // a hinge is one edge shared by both faces, a cut is two coincident edges
    const faces: FlatFace[] = flatFaces(twoTiles(false));
    const tapeW = tapeWidthFor(faces);
    expect(tapeOnBody(faces, tapeW, { x: 0.5, y: 0.5 }, { x: 1.5, y: 0.5 })).toBe(true);
  });

  describe("reporting where the cut was spanned", () => {
    it("hands back the crossing point, which nothing downstream could recover", () => {
      // both sides of an unopened cut are material, so seamCrossing must find the real point for wire-rules
      const faces: FlatFace[] = flatFaces(twoTiles(true));
      const at = seamCrossing(faces, { x: 0.5, y: 0.5 }, { x: 1.5, y: 0.5 });
      expect(at, "a chord straight over the cut reported no crossing").toBeTruthy();
      expect(at!.x).toBeCloseTo(1, 9); // the cut runs up x = 1
      expect(at!.y).toBeCloseTo(0.5, 9);
    });

    it("reports nothing for a strip that stays on its own side", () => {
      const faces: FlatFace[] = flatFaces(twoTiles(true));
      expect(seamCrossing(faces, { x: 0.2, y: 0.4 }, { x: 0.8, y: 0.6 })).toBeNull();
    });

    it("reports nothing for a hinge, which is the same geometry and not a cut", () => {
      const faces: FlatFace[] = flatFaces(twoTiles(false));
      expect(seamCrossing(faces, { x: 0.5, y: 0.5 }, { x: 1.5, y: 0.5 })).toBeNull();
    });

    it("agrees with the refusal, so the two can never drift apart", () => {
      // refusal is defined as seamCrossing finding something, so they cannot disagree
      const faces: FlatFace[] = flatFaces(twoTiles(true));
      const tapeW = tapeWidthFor(faces);
      for (const [a, b] of [
        [{ x: 0.5, y: 0.5 }, { x: 1.5, y: 0.5 }],
        [{ x: 0.2, y: 0.4 }, { x: 0.8, y: 0.6 }],
        [{ x: 1.2, y: 0.2 }, { x: 1.8, y: 0.8 }],
      ] as [Vec2, Vec2][]) {
        expect(tapeOnBody(faces, tapeW, a, b)).toBe(seamCrossing(faces, a, b) === null);
      }
    });
  });

  it("leaves the patterns that have no unopened cut exactly as they were", () => {
    // the other seven patterns have no unopened cuts, checked through detection to skip re-routing
    for (const name of [
      "house.fkld", "church.fkld", "puffin.fkld", "akde-hex.fkld",
      "akde-decagon-pyramid.fkld", "akde-square-pyramid.fkld", "bistable-star-tiling.fkld",
    ]) {
      expect(zeroWidthCuts(load(name)), `${name} has an unopened cut`).toHaveLength(0);
    }
  });
});
