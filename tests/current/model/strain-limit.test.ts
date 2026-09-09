/** strainLimit forbids copper across a hinge, routingThresholdStrain only prices it. Off by default. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { flatFaces, gapGraph, ledOf, type Led } from "../../../src/model/electronics.js";
import type { FoldFile } from "../../../src/model/fold-file.js";
import {
  FOLD_PENALTY_FRAC,
  buildCorridor,
  patternDiag,
  planRoutes,
  tapeWidthFor,
} from "../../../src/model/electronics-routing.js";
import { DEFAULT_SHEET, type SheetSpec } from "../../../src/model/fold-strain.js";

const EXAMPLES = new URL("../../../public/examples/", import.meta.url).pathname;
const load = (n: string): FoldFile => JSON.parse(readFileSync(`${EXAMPLES}${n}`, "utf8")) as FoldFile;

function on(name: string): { faces: ReturnType<typeof flatFaces>; gaps: any[]; tapeW: number } {
  const fold = load(name);
  const faces = flatFaces(fold);
  return { faces, gaps: gapGraph(fold, faces).gaps, tapeW: tapeWidthFor(faces) };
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

const limited = (strainLimit: number | null): SheetSpec => ({ ...DEFAULT_SHEET, strainLimit });

describe("model/strain-limit", () => {
  it("refuses nothing when no limit is set, which is the default", () => {
    const { faces, gaps, tapeW } = on("house.fkld");
    const c = buildCorridor(faces, gaps, patternDiag(faces) * FOLD_PENALTY_FRAC, tapeW);
    expect(DEFAULT_SHEET.strainLimit).toBeNull();
    expect(c.refused.size).toBe(0);
  });

  it("refuses the creases that would crack the trace, once a limit is set", () => {
    const { faces, gaps, tapeW } = on("house.fkld");
    const c = buildCorridor(faces, gaps, patternDiag(faces) * FOLD_PENALTY_FRAC, tapeW, limited(0.01));
    expect(c.refused.size).toBeGreaterThan(0);
  });

  it("scales with the sheet: a thinner substrate passes creases a thicker one is refused", () => {
    // thin sheet refuses fewer creases; 5% limit since at 1% every house crease is refused on both
    const { faces, gaps, tapeW } = on("house.fkld");
    const refusedOn = (substrateMm: number): number =>
      buildCorridor(faces, gaps, patternDiag(faces) * FOLD_PENALTY_FRAC, tapeW, {
        ...limited(0.05),
        substrateMm,
      }).refused.size;
    expect(refusedOn(0.05)).toBeLessThan(refusedOn(0.8));
  });

  it("reports an LED behind a refused crease as unreachable, rather than wiring it anyway", () => {
    // reachability and the search must agree, or an LED shows as wired with no copper
    const { faces, gaps } = on("house.fkld");
    const leds = ledsOn(gaps, 6);
    const loose = planRoutes(faces, gaps, { leds, battery: { face: 0 } });
    const strict = planRoutes(faces, gaps, { leds, battery: { face: 0 } }, undefined, limited(0.001));
    expect(strict.unreachable.length).toBeGreaterThan(loose.unreachable.length);
    for (const i of strict.unreachable) expect(strict.pads[i]).toBeTruthy(); // still reported, not dropped
  });

  it("strands the LED even on a pattern with nothing else to hold it: three tiles, two flat mountains", () => {
    // battery on the first tile, LED on the far hinge, no opening for the router to bridge
    const row: FoldFile = {
      vertices_coords: [[0, 0], [40, 0], [80, 0], [120, 0], [120, 40], [80, 40], [40, 40], [0, 40]],
      faces_vertices: [[0, 1, 6, 7], [1, 2, 5, 6], [2, 3, 4, 5]],
      edges_vertices: [[0, 1], [1, 2], [2, 3], [3, 4], [4, 5], [5, 6], [6, 7], [7, 0], [1, 6], [2, 5]],
      edges_assignment: ["B", "B", "B", "B", "B", "B", "B", "B", "M", "M"],
      edges_foldAngle: [0, 0, 0, 0, 0, 0, 0, 0, 180, 180],
    } as FoldFile;
    const faces = flatFaces(row);
    const gaps = gapGraph(row, faces).gaps;
    expect(gaps).toHaveLength(2);
    const far = gaps.find((g) => Math.min(g.faceA, g.faceB) === 1)!;
    const leds = [ledOf(far.faceA, far.faceB)];
    const loose = planRoutes(faces, gaps, { leds, battery: { face: 0 } });
    const strict = planRoutes(faces, gaps, { leds, battery: { face: 0 } }, undefined, limited(0.001));
    expect(loose.unreachable).toEqual([]);
    expect(strict.unreachable).toEqual([0]);
    for (const i of strict.unreachable) expect(strict.pads[i]).toBeTruthy(); // still reported, not dropped
  });

  it("lays no copper over a crease it refused", () => {
    // a refused crease must never get routed over
    const { faces, gaps, tapeW } = on("house.fkld");
    const sheet = limited(0.001);
    const c = buildCorridor(faces, gaps, patternDiag(faces) * FOLD_PENALTY_FRAC, tapeW, sheet);
    const refusedPts = [...c.refused].map((k) => c.point.get(k)!).filter(Boolean);
    expect(refusedPts.length).toBeGreaterThan(0);

    const r = planRoutes(faces, gaps, { leds: ledsOn(gaps, 6), battery: { face: 0 } }, undefined, sheet);
    for (const t of r.traces) {
      for (const p of t.pts) {
        for (const q of refusedPts) {
          expect(Math.hypot(p.x - q.x, p.y - q.y), "a run used a refused crossing").toBeGreaterThan(1e-9);
        }
      }
    }
  });

  it("records what a limit at the fatigue strain costs across the corpus", () => {
    // why the default is null: strain saturates near 12° so a limit at fatigue strain kills most reach
    const rows: string[] = [];
    for (const name of ["house.fkld", "church.fkld", "akde-hex.fkld"]) {
      const { faces, gaps } = on(name);
      const leds = ledsOn(gaps, 6);
      const loose = planRoutes(faces, gaps, { leds, battery: { face: 0 } });
      const strict = planRoutes(faces, gaps, { leds, battery: { face: 0 } }, undefined, limited(0.01));
      rows.push(`${name}: unreachable ${loose.unreachable.length} -> ${strict.unreachable.length} of ${leds.length}`);
      expect(strict.unreachable.length).toBeGreaterThanOrEqual(loose.unreachable.length);
    }
    // eslint-disable-next-line no-console
    console.log("strain limit at fatigue strain:", rows.join(" | "));
  });

  it("tells an LED that cannot be reached apart from one that will not fit", () => {
    // akde-square-pyramid: 8 of 12 LEDs fail on seating (pads off their tiles), reported separately from routing
    const fold = load("akde-square-pyramid.fkld");
    const faces = flatFaces(fold);
    const { gaps } = gapGraph(fold, faces);
    const r = planRoutes(faces, gaps, { leds: ledsOn(gaps, 12), battery: { face: 0 } });
    expect(r.unreachable.length).toBeGreaterThan(0);
    expect(r.unseated.length, "no LED was reported as unseated").toBeGreaterThan(0);
    // unseated is a subset of unreachable
    for (const i of r.unseated) expect(r.unreachable).toContain(i);

    // And a pattern whose LEDs seat cleanly reports none of them.
    const houseFold = load("house.fkld");
    const hf = flatFaces(houseFold);
    const hg = gapGraph(houseFold, hf).gaps;
    const house = planRoutes(hf, hg, { leds: ledsOn(hg, 4), battery: { face: 0 } });
    expect(house.unseated).toEqual([]);
  });
});
