/** Which tape roll the router plans for, tapeW / tapeMm scale must not depend on the roll picked */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { flatFaces, gapGraph, ledOf, type Circuit, type Led } from "../../../src/model/electronics.js";
import type { FoldFile } from "../../../src/model/fold-file.js";
import { TAPE_MM, planRoutes, tapeMmFor, tapeWidthFor } from "../../../src/model/electronics-routing.js";
import { CALIBRATED_DEMAND, traceDemand } from "../../../src/model/tape-demand.js";
import {
  DEFAULT_SHEET,
  STOCK_TAPE_MM,
  TAPE_TILE_SHARE,
  tapeMmForTile,
  type SheetSpec,
} from "../../../src/model/fold-strain.js";

const EXAMPLES = new URL("../../../public/examples/", import.meta.url).pathname;
const load = (n: string): FoldFile => JSON.parse(readFileSync(`${EXAMPLES}${n}`, "utf8")) as FoldFile;
const BY_AREA: SheetSpec = { ...DEFAULT_SHEET, tapeChoice: "area" };
const PATTERNS = [
  "house.fkld", "church.fkld", "puffin.fkld", "akde-hex.fkld",
  "akde-decagon-pyramid.fkld", "akde-square-pyramid.fkld", "bistable-star-tiling.fkld",
  "kirigami-flap.fkld",
];

describe("model/tape-width", () => {
  describe("picking a roll", () => {
    it("offers only widths that exist on a roll", () => {
      // A router that plans for 4.1mm is planning for something nobody stocks.
      for (const tile of [10, 20, 40, 80, 200]) {
        expect(STOCK_TAPE_MM as readonly number[]).toContain(tapeMmForTile(tile));
      }
    });

    it("widens with the tile and never goes below the narrowest roll", () => {
      expect(tapeMmForTile(200)).toBeGreaterThan(tapeMmForTile(20));
      expect(tapeMmForTile(1)).toBe(STOCK_TAPE_MM[0]); // nothing narrower exists to offer
      expect(tapeMmForTile(0)).toBe(STOCK_TAPE_MM[0]);
    });

    it("keeps the tape under its share of the tile, which is what stops it crowding", () => {
      for (const tile of [15, 30, 60, 120]) {
        const w = tapeMmForTile(tile);
        if (w > STOCK_TAPE_MM[0]) expect(w).toBeLessThanOrEqual(tile * TAPE_TILE_SHARE);
      }
    });
  });

  describe("on the bundled patterns", () => {
    it("plans for the 3.25mm roll by default, everywhere", () => {
      // the default every recorded measurement in the suite uses
      expect(DEFAULT_SHEET.tapeChoice).toBe("roll");
      for (const name of PATTERNS) {
        const faces = flatFaces(load(name));
        expect(tapeMmFor(faces), name).toBeLessThanOrEqual(TAPE_MM);
      }
    });

    it("records what choosing by area would do to each pattern", () => {
      // large-tile patterns get a wider roll, crowded ones keep 3.25
      const rows = PATTERNS.map((name) => {
        const faces = flatFaces(load(name));
        return `${name.replace(".fkld", "")} ${tapeMmFor(faces)}->${tapeMmFor(faces, undefined, BY_AREA)}`;
      });
      // eslint-disable-next-line no-console
      console.log("tape by area:", rows.join("  "));
      for (const name of PATTERNS) {
        const faces = flatFaces(load(name));
        expect(tapeMmFor(faces, undefined, BY_AREA), name).toBeGreaterThanOrEqual(tapeMmFor(faces));
      }
    });
  });

  describe("how many runs have to fit", () => {
    // width takes the circuit itself, so callers can't pass a stale demand
    const fourLeds = (name: string): { faces: ReturnType<typeof flatFaces>; circuit: Circuit } => {
      const fold = load(name);
      const faces = flatFaces(fold);
      const { gaps } = gapGraph(fold, faces);
      const leds: Led[] = [];
      const seen = new Set<string>();
      for (const g of gaps) {
        const l = ledOf(g.faceA, g.faceB);
        const k = `${l.a}_${l.b}`;
        if (seen.has(k)) continue;
        seen.add(k);
        leds.push(l);
        if (leds.length >= 4) break;
      }
      return { faces, circuit: { leds, battery: { face: 0 } } };
    };

    it("leaves the default alone: under `roll` the demand cannot move the width", () => {
      // "roll" ships: six runs must still plan for 3.25mm or every recorded budget shifts
      for (const name of PATTERNS) {
        const { faces, circuit } = fourLeds(name);
        const crowded: Circuit = {
          ...circuit,
          wires: [1, 2, 3, 4].map((i) => ({ id: `w${i}`, pts: [] })),
        };
        expect(traceDemand(crowded)).toBeGreaterThan(CALIBRATED_DEMAND);
        expect(tapeMmFor(faces, undefined, undefined, crowded), name).toBe(TAPE_MM);
      }
    });

    it("reproduces the tile-only width exactly when no circuit is given", () => {
      // with no circuit, CALIBRATED_DEMAND gives the tile-only answer
      for (const name of PATTERNS) {
        const { faces, circuit } = fourLeds(name);
        expect(traceDemand(circuit), `${name} is not at the calibrated demand`).toBe(CALIBRATED_DEMAND);
        expect(tapeMmFor(faces, undefined, BY_AREA, circuit), name)
          .toBeCloseTo(tapeMmFor(faces, undefined, BY_AREA), 12);
      }
    });

    it("narrows as more runs are asked for — strictly, on every pattern", () => {
      // strict narrowing from two runs to four (house 5.17 to 3.25), then nothing widens
      for (const name of PATTERNS) {
        const { faces, circuit } = fourLeds(name);
        const at = (extra: number): number => tapeMmFor(faces, undefined, BY_AREA, {
          ...circuit,
          wires: Array.from({ length: extra }, (_, i) => ({ id: `w${i}`, pts: [] })),
        });
        expect(at(2), `${name} did not narrow when two more runs were added`).toBeLessThan(at(0));
        expect(at(1), `${name} widened between two runs and three`).toBeLessThanOrEqual(at(0));
        expect(at(4), `${name} widened between four runs and six`).toBeLessThanOrEqual(at(2));
      }
    });
  });

  describe("the scale, which must not depend on the roll", () => {
    it("gives the same pattern units per millimetre whichever roll is chosen", () => {
      // tapeW / tapeMm converts mm to pattern units and must not change with the roll
      for (const name of PATTERNS) {
        const faces = flatFaces(load(name));
        const roll = tapeWidthFor(faces) / tapeMmFor(faces);
        const area = tapeWidthFor(faces, undefined, BY_AREA) / tapeMmFor(faces, undefined, BY_AREA);
        expect(area, `${name} scale moved with the roll`).toBeCloseTo(roll, 12);
      }
    });

    it("still routes, and lays wider copper, when the roll is chosen by area", () => {
      // width must change the plan
      const fold = load("akde-hex.fkld");
      const faces = flatFaces(fold);
      const { gaps } = gapGraph(fold, faces);
      const leds: Led[] = [];
      const seen = new Set<string>();
      for (const g of gaps) {
        const l = ledOf(g.faceA, g.faceB);
        const k = `${l.a}_${l.b}`;
        if (seen.has(k)) continue;
        seen.add(k);
        leds.push(l);
        if (leds.length >= 4) break;
      }
      expect(tapeMmFor(faces, undefined, BY_AREA)).toBeGreaterThan(tapeMmFor(faces));
      const wide = planRoutes(faces, gaps, { leds, battery: { face: 0 } }, undefined, BY_AREA);
      expect(wide.traces.length).toBeGreaterThan(0);
      expect(wide.unreachable.length).toBeLessThan(leds.length);
    });
  });
});
