/** tooNarrow reads nominal tape but strips narrow later at legs and lands, pins the gap, not a defect. */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  buildCopperSvgExport,
  narrowestWidth,
  stripOutline,
} from "../../../src/model/copper-svg-export.js";
import {
  planRoutes,
  tapeMmFor,
  tapeWidthFor,
  ledSeat,
  MIN_WEED_MM,
  TAPE_MM,
} from "../../../src/model/electronics-routing.js";
import { flatFaces, gapGraph, ledOf, type Circuit, type Led } from "../../../src/model/electronics.js";
import type { FoldFile } from "../../../src/model/fold-file.js";

const EXAMPLES = new URL("../../../public/examples/", import.meta.url).pathname;

/** Blade limit the export names. */
const CUT_LIMIT_MM = 3;

function fixture(extra: Partial<Circuit> = {}) {
  const fold = JSON.parse(readFileSync(`${EXAMPLES}akde-hex.fkld`, "utf8")) as FoldFile;
  const faces = flatFaces(fold);
  const gaps = gapGraph(fold, faces).gaps;
  const seen = new Set<string>();
  const leds: Led[] = [];
  for (const g of gaps) {
    const l = ledOf(g.faceA, g.faceB);
    const k = `${l.a}_${l.b}`;
    if (seen.has(k)) continue;
    seen.add(k);
    leds.push(l);
    if (leds.length >= 3) break;
  }
  const circuit: Circuit = { leds, battery: { face: 0 }, ...extra };
  const tapeW = tapeWidthFor(faces, undefined, undefined, circuit);
  const routed = planRoutes(faces, gaps, circuit);
  return { fold, faces, gaps, circuit, tapeW, routed };
}

describe("model/emitted-width", () => {
  it("reports the narrowest copper in the file, not just the nominal tape", { timeout: 30_000 }, () => {
    const { fold, routed, tapeW } = fixture();
    const x = buildCopperSvgExport(fold, routed.traces, tapeW, "t", routed.pads);
    expect(x.widthMm).toBeCloseTo(TAPE_MM, 6);
    // plain three-LED circuit still lands well under nominal tape between LED legs
    expect(x.narrowestMm).toBeLessThan(x.widthMm);
    // 1206's 2.00mm pad gap minus the weeding floor, MIN_LAND_FRAC no longer binds at 1.5mm tape
    const pinch = ledSeat("LED_1206")!.gap - MIN_WEED_MM;
    expect(pinch).toBeCloseTo(0.8625, 4); // the 1206's gap is 1.999996 off the inch grid, not a round 2
    expect(x.narrowestMm).toBeCloseTo(pinch, 3);
  });

  it("hands over copper under the blade limit while `tooNarrow` stays false", { timeout: 30_000 }, () => {
    // tooNarrow is computed from a width that is not what gets cut. Pinned: using emitted widths would flag
    // every circuit. Whether 3mm suits a local pinch is the cutter owner's call.
    const { fold, routed, tapeW } = fixture();
    const x = buildCopperSvgExport(fold, routed.traces, tapeW, "t", routed.pads);
    expect(x.narrowestMm).toBeLessThan(CUT_LIMIT_MM);
    expect(x.tooNarrow).toBe(false);
  });

  it("narrows further for a part with its own land, and says so", { timeout: 30_000 }, () => {
    // LED pinch (0.8625mm) binds before the switch land, equality asserted so a change gets noticed
    const base = fixture();
    const run = base.routed.traces.find((t) => t.net === "pwr" && t.pts.length > 2)!;
    const mid = run.pts[Math.floor(run.pts.length / 2)]!;
    const narrowest = (extra: Partial<Circuit>): number => {
      const f = fixture(extra);
      const x = buildCopperSvgExport(f.fold, f.routed.traces, f.tapeW, "t", f.routed.pads);
      return x.narrowestMm;
    };
    const plain = narrowest({});
    const withSwitch = narrowest({ switches: [{ x: mid.x, y: mid.y }] });
    expect(withSwitch).toBeLessThanOrEqual(plain);
    expect(withSwitch).toBeCloseTo(plain, 9); // the LED pinch binds, not the land
    expect(withSwitch).toBeLessThan(CUT_LIMIT_MM / 2);
  });

  it("reads the same widths the outline is built from", () => {
    // one width implementation, so the two cannot drift
    const { routed, tapeW } = fixture();
    for (const t of routed.traces) {
      if (t.pts.length < 2) continue;
      const w = narrowestWidth(t, tapeW, routed.pads);
      expect(w).toBeGreaterThan(0);
      expect(w).toBeLessThanOrEqual(t.width ?? tapeW);
      // And it describes copper that exists: a strip at that width has an outline.
      expect(stripOutline(t, tapeW, routed.pads).length).toBeGreaterThanOrEqual(3);
    }
  });

  it("falls back to the nominal width when there is no copper at all", { timeout: 30_000 }, () => {
    // an empty file is not infinitely narrow: Math.min of nothing is Infinity
    const { fold, tapeW } = fixture();
    const x = buildCopperSvgExport(fold, [], tapeW, "t", []);
    expect(Number.isFinite(x.narrowestMm)).toBe(true);
    expect(x.narrowestMm).toBeCloseTo(x.widthMm, 9);
  });
});
