import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { flatFaces, gapGraph, ledOf } from "../../../src/model/electronics.js";
import type { FoldFile } from "../../../src/model/fold-file.js";
import { buildCorridor, planRoutes, tapeWidthFor,
  TAPE_MM,
} from "../../../src/model/electronics-routing.js";
import {
  CLOSED_DEG,
  CLOSING_DEG,
  DEFAULT_SHEET,
  bendRadiusMm,
  closureFraction,
  creaseCostFraction,
  thresholdFraction,
  foldStrain,
  maxTraceWidthMm,
  minWebMm,
  outerFibreMm,
  type SheetSpec,
} from "../../../src/model/fold-strain.js";

/** Typical hinge width for these patterns, mm. */
const HINGE = 5;

describe("model/fold-strain", () => {
  describe("the bend", () => {
    it("is the arc the hinge makes: R = w / theta", () => {
      // checked against the closed form
      for (const deg of [10, 45, 90, 160]) {
        expect(bendRadiusMm(HINGE, deg)).toBeCloseTo(HINGE / ((deg * Math.PI) / 180), 9);
      }
    });

    it("opens out as the fold shallows, and stays finite when it is flat", () => {
      expect(bendRadiusMm(HINGE, 10)).toBeGreaterThan(bendRadiusMm(HINGE, 90));
      expect(Number.isFinite(bendRadiusMm(HINGE, 0))).toBe(true);
    });
  });

  describe("the strain", () => {
    it("is the outer fibre over the bend radius", () => {
      const eps = foldStrain(HINGE, 90);
      // spelled out: half the 0.4 mm member, 0.035 mm adhesive, 0.050 mm copper
      const fibre = 0.4 / 2 + 0.035 + 0.05;
      expect(fibre).toBeCloseTo(outerFibreMm(DEFAULT_SHEET), 12);
      expect(eps).toBeCloseTo(fibre / bendRadiusMm(HINGE, 90), 12);
    });

    it("vanishes with the fold, which is the limit that has to hold", () => {
      expect(foldStrain(HINGE, 0)).toBeCloseTo(0, 3);
      expect(foldStrain(HINGE, 0.001)).toBeLessThan(foldStrain(HINGE, 1));
    });

    it("grows with the sheet and shrinks with the hinge", () => {
      // thicker sheet strains copper more, wider hinge takes the same fold more gently
      const thick: SheetSpec = { ...DEFAULT_SHEET, substrateMm: DEFAULT_SHEET.substrateMm * 2 };
      expect(foldStrain(HINGE, 90, thick)).toBeGreaterThan(foldStrain(HINGE, 90));
      expect(foldStrain(HINGE * 2, 90)).toBeLessThan(foldStrain(HINGE, 90));
    });

    it("scales linearly in the fold angle, so the same fold twice over strains twice as hard", () => {
      expect(foldStrain(HINGE, 80)).toBeCloseTo(2 * foldStrain(HINGE, 40), 12);
    });

    it("is dimensionless, and of the size a folded sheet actually sees", () => {
      // sanity band: 0.4mm folded 90 deg over a 5mm hinge is a few per cent strain
      const eps = foldStrain(HINGE, 90);
      expect(eps).toBeGreaterThan(0.005);
      expect(eps).toBeLessThan(0.2);
    });

    it("has no bend to speak of where there is no hinge", () => {
      expect(foldStrain(0, 90)).toBe(0);
    });
  });

  describe("which way the copper is loaded", () => {
    it("puts a mountain in tension and a valley in compression, at equal magnitude", () => {
      // sign separates mountain (fractures, per Nakaya et al.) from valley (survives)
      const m = foldStrain(HINGE, 120);
      const v = foldStrain(HINGE, -120);
      expect(m).toBeGreaterThan(0);
      expect(v).toBeLessThan(0);
      expect(Math.abs(v)).toBeCloseTo(m, 12);
    });

    it("charges the mountain for fatigue and the valley nothing", () => {
      expect(thresholdFraction(HINGE, 120)).toBeGreaterThan(0);
      expect(thresholdFraction(HINGE, -120)).toBe(0);
    });

    it("saturates once the copper is past its fatigue strain rather than running away", () => {
      expect(thresholdFraction(HINGE, 120)).toBe(1);
      expect(thresholdFraction(HINGE, 179)).toBe(1);
    });

    it("charges a gentle fold in proportion, which is what the old M/V letter could not do", () => {
      // a shallow mountain on a wide hinge is priced below a full crossing
      const gentle = thresholdFraction(40, 20);
      expect(gentle).toBeGreaterThan(0);
      expect(gentle).toBeLessThan(1);
      expect(thresholdFraction(40, 30)).toBeGreaterThan(gentle);
    });

    it("lets a thinner sheet cross a fold the thicker one could not", () => {
      // below the knee, the only place a sheet property still matters
      const thin: SheetSpec = { ...DEFAULT_SHEET, substrateMm: 0.05 };
      // 10 deg: with the tape's datasheet thickness both sheets saturate by 30 deg
      expect(thresholdFraction(HINGE, 10, thin)).toBeLessThan(thresholdFraction(HINGE, 10));
      expect(thresholdFraction(HINGE, 10, thin)).toBeGreaterThan(0);
    });

    it("saturates past a knee that the sheet thickness sets, and the knee is low", () => {
      // Strain is c*theta/w with c = h/2 + a + t. Threshold reached at 31 deg on 0.4mm, 79 deg on 0.05mm.
      // With eps_f at 3% the knee sits inside the corpus fold angles (median 18.9), so the price discriminates.
      const knee = (spec: SheetSpec): number => {
        for (let deg = 1; deg < 180; deg++) if (thresholdFraction(HINGE, deg, spec) >= 1) return deg;
        return 180;
      };
      expect(knee(DEFAULT_SHEET)).toBe(31);
      expect(knee({ ...DEFAULT_SHEET, substrateMm: 0.05 })).toBe(79);
    });
  });

  describe("a fold closing on itself", () => {
    it("costs nothing until it starts to close, then ramps to full", () => {
      expect(closureFraction(CLOSING_DEG - 1)).toBe(0);
      expect(closureFraction(CLOSED_DEG)).toBe(1);
      expect(closureFraction((CLOSING_DEG + CLOSED_DEG) / 2)).toBeCloseTo(0.5, 9);
    });

    it("is a ramp and not a step, so no single degree decides it", () => {
      // replaces a > 170 deg cliff, which never fired since its data was in radians
      const a = closureFraction(169);
      const b = closureFraction(171);
      expect(a).toBeGreaterThan(0);
      expect(b - a).toBeLessThan(0.2);
    });

    it("does not care which way a closed fold went", () => {
      expect(closureFraction(-175)).toBe(closureFraction(175));
    });

    it("catches the valley that fatigue lets through", () => {
      // a valley is never in tension, so a valley shut flat would otherwise carry copper face to face for free
      expect(thresholdFraction(HINGE, -175)).toBe(0);
      expect(creaseCostFraction(HINGE, -175)).toBeCloseTo(closureFraction(175), 12);
      expect(creaseCostFraction(HINGE, -175)).toBeGreaterThan(0.8);
    });
  });

  describe("the crease price", () => {
    it("is the worse of the two failures, never their sum", () => {
      // a mountain shut flat counts as one crease
      expect(creaseCostFraction(HINGE, 180)).toBe(1);
      expect(creaseCostFraction(HINGE, 175)).toBe(1); // fatigue alone already saturates a mountain
    });

    it("is zero for a flat facet, whatever the sheet is made of", () => {
      expect(creaseCostFraction(HINGE, 0)).toBe(0);
      expect(creaseCostFraction(HINGE, 0, { ...DEFAULT_SHEET, substrateMm: 3 })).toBe(0);
    });
  });

  describe("what the sheet lets the copper be", () => {
    it("bounds trace width by the hinge it splints, and the bound is a length", () => {
      const w = maxTraceWidthMm(10);
      expect(Number.isFinite(w)).toBe(true);
      expect(w).toBeGreaterThan(0);
      expect(maxTraceWidthMm(20)).toBeCloseTo(2 * w, 9);
    });

    it("widens with the cube of the substrate and narrows with the cube of the foil", () => {
      const thick: SheetSpec = { ...DEFAULT_SHEET, substrateMm: DEFAULT_SHEET.substrateMm * 2 };
      expect(maxTraceWidthMm(10, thick)).toBeCloseTo(8 * maxTraceWidthMm(10), 6);
      const thickFoil: SheetSpec = { ...DEFAULT_SHEET, foilMm: DEFAULT_SHEET.foilMm * 2 };
      expect(maxTraceWidthMm(10, thickFoil)).toBeCloseTo(maxTraceWidthMm(10) / 8, 6);
    });

    it("does not bind on the sheets this system prints, which is worth stating out loud", () => {
      // on a 0.4mm member the bound is 76.6mm vs 3.25mm tape, so the roll governs, goes as the foil thickness cubed
      expect(maxTraceWidthMm(10)).toBeCloseTo(76.58, 1);
      expect(maxTraceWidthMm(10)).toBeGreaterThan(10 * TAPE_MM);
      const foil: SheetSpec = { ...DEFAULT_SHEET, substrateMm: 0.05 };
      expect(maxTraceWidthMm(10, foil)).toBeLessThan(TAPE_MM);
    });

    it("widens the weeding web as the sheet thins, and matches the old fixed figure at the default", () => {
      expect(minWebMm()).toBeCloseTo(1.1375, 9);
      expect(minWebMm({ ...DEFAULT_SHEET, substrateMm: 0.2 })).toBeCloseTo(2.275, 9);
      expect(minWebMm({ ...DEFAULT_SHEET, substrateMm: 0.8 })).toBeCloseTo(0.56875, 9);
    });
  });

  describe("what the router charges for a crease", () => {
    /** Two tiles sharing one hinge folded by deg. */
    function twoTiles(assignment: string, deg: number | null): FoldFile {
      return {
        vertices_coords: [[0, 0], [40, 0], [80, 0], [0, 40], [40, 40], [80, 40]],
        faces_vertices: [[0, 1, 4, 3], [1, 2, 5, 4]],
        edges_vertices: [[1, 4]],
        edges_assignment: [assignment],
        ...(deg == null ? {} : { edges_foldAngle: [deg] }),
      } as unknown as FoldFile;
    }

    /** Extra corridor price for crossing that hinge. */
    function creasePrice(fold: FoldFile, full = 1000): number {
      const faces = flatFaces(fold);
      const { gaps } = gapGraph(fold, faces);
      expect(gaps, "the fixture has no hinge to price").toHaveLength(1);
      const c = buildCorridor(faces, gaps, full, 3.25);
      // every node on the hinge has the same price
      const on = [...c.cost.entries()];
      return on.length ? on[0]![1] : 0;
    }

    it("charges a fatiguing mountain at least the full price, and the worst one double", () => {
      // fatiguing mountains pay at least the flat price, up to twice it at the pattern's worst crossing
      expect(creasePrice(twoTiles("M", 180))).toBe(2000);
      // 45 deg: 30 deg on this hinge is 2.5% strain, under the 3% threshold, so priced as survivable
      expect(creasePrice(twoTiles("M", 45))).toBeGreaterThanOrEqual(1000);
      expect(creasePrice(twoTiles("M", 30))).toBeLessThan(1000);
    });

    it("charges a gentle mountain less, which the rule it replaces could not", () => {
      // a hinge folded a few degrees pays a fraction of a flat fold (class rule charged 1000 for both)
      const gentle = creasePrice(twoTiles("M", 2));
      expect(gentle).toBeGreaterThan(0);
      expect(gentle).toBeLessThan(1000);
    });

    it("leaves an ordinary valley free and charges one folded back on itself", () => {
      // Nakaya et al.'s asymmetry from loading direction, a closed valley is charged for shorting across
      expect(creasePrice(twoTiles("V", 90))).toBe(0);
      expect(creasePrice(twoTiles("V", 170))).toBeGreaterThan(0);
    });

    it("falls back to the class rule where the pattern records no angle at all", () => {
      // two bundled patterns record no fold angle, so the letter decides
      expect(creasePrice(twoTiles("M", null))).toBe(1000);
      expect(creasePrice(twoTiles("V", null))).toBe(0);
    });

    it("charges more on a thicker sheet, at the same fold", () => {
      // substrate now reaches the crease price
      const faces = flatFaces(twoTiles("M", 3));
      const { gaps } = gapGraph(twoTiles("M", 3), faces);
      const priceOn = (substrateMm: number): number => {
        const c = buildCorridor(faces, gaps, 1000, 3.25, { ...DEFAULT_SHEET, substrateMm });
        return [...c.cost.values()][0] ?? 0;
      };
      expect(priceOn(0.8)).toBeGreaterThan(priceOn(0.2));
    });

    it("narrows the tape itself when the sheet is too thin to carry it", () => {
      // copper splints the hinge: the roll governs on 0.4mm, the sheet on film. Bound goes as thickness cubed
      const fold = twoTiles("M", 90);
      const faces = flatFaces(fold);
      const roll = tapeWidthFor(faces);
      const film = tapeWidthFor(faces, undefined, { ...DEFAULT_SHEET, substrateMm: 0.02 });
      expect(film).toBeLessThan(roll);
      // on a printable sheet the roll governs
      expect(tapeWidthFor(faces, undefined, { ...DEFAULT_SHEET, substrateMm: 0.05 })).toBeLessThan(roll);
      expect(tapeWidthFor(faces, undefined, { ...DEFAULT_SHEET, substrateMm: 0.1 })).toBe(roll);
      expect(tapeWidthFor(faces, undefined, DEFAULT_SHEET)).toBe(roll);
    });

    it("gives the same routes over an order of magnitude of fatigue strain", () => {
      // fatigue strain is assumed, plans match from 0.003 to 0.01. Pinned on the two cheapest patterns
      const fold = JSON.parse(
        readFileSync(new URL("../../../public/examples/house.fkld", import.meta.url).pathname, "utf8"),
      );
      const faces = flatFaces(fold);
      const { gaps } = gapGraph(fold, faces);
      const leds = [ledOf(gaps[0]!.faceA, gaps[0]!.faceB), ledOf(gaps[1]!.faceA, gaps[1]!.faceB)];
      const copper = (routingThresholdStrain: number): number => {
        const r = planRoutes(faces, gaps, { leds, battery: { face: 0 } }, undefined, {
          ...DEFAULT_SHEET,
          routingThresholdStrain,
        });
        let len = 0;
        for (const t of r.traces) {
          for (let i = 1; i < t.pts.length; i++) {
            len += Math.hypot(t.pts[i]!.x - t.pts[i - 1]!.x, t.pts[i]!.y - t.pts[i - 1]!.y);
          }
        }
        return +len.toFixed(6);
      };
      const base = copper(0.01);
      expect(copper(0.003)).toBe(base);
      expect(copper(0.03)).toBe(base);
    });

    it("prices every node of the hinge alike, so no crossing point is a bargain", () => {
      const fold = twoTiles("M", 2);
      const faces = flatFaces(fold);
      const { gaps } = gapGraph(fold, faces);
      const c = buildCorridor(faces, gaps, 1000, 3.25);
      // two crossing points on the one hinge at one price, boundary edges are free
      const prices = new Set([...c.cost.values()]);
      expect(prices.size).toBe(1);
      expect(c.cost.size).toBe(2);
      for (const key of c.cost.keys()) expect(c.point.has(key)).toBe(true);
    });
  });
});
