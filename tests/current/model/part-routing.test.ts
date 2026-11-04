/** Any library part on a rail: fit read off its footprint, one row in line, two rows across */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { flatFaces, gapGraph, ledOf, type Circuit, type Vec2 } from "../../../src/model/electronics.js";
import {
  RESISTOR_MM,
  SWITCH_GAP_MM,
  SWITCH_NECK_MM,
  SWITCH_PITCH_MM,
  SWITCH_ROW_MM,
  TAPE_MM,
  SWITCH_KEEPOUT_MM,
  acrossRun,
  breakRuns,
  partFit,
  planRoutes,
  tapeMmFor,
  tapeWidthFor,
  totalLength,
} from "../../../src/model/electronics-routing.js";
import { printScale } from "../../../src/model/print-scale.js";
import { stripsOverlap } from "../../../src/model/trace-geometry.js";
import { MM_PER_INCH, type Footprint } from "../../../src/model/footprint.js";
import { RESISTOR, SPDT } from "../../../src/model/parts.js";
import { DEFAULT_SHEET, type SheetSpec } from "../../../src/model/fold-strain.js";
import {
  C_1206,
  LED_1206,
  R_1206,
  R_2010,
  SW_PUSH,
  SW_SPDT,
} from "../../../src/model/footprints.generated.js";

const EXAMPLES = new URL("../../../public/examples/", import.meta.url).pathname;

/** house and the midpoint of its PWR run, as in resistor.test.ts */
function fixture(leds = 1) {
  const fold = JSON.parse(readFileSync(`${EXAMPLES}house.fkld`, "utf8"));
  const faces = flatFaces(fold);
  const gaps = gapGraph(fold, faces).gaps;
  const seen = new Set<string>();
  const chosen = [];
  for (const g of gaps) {
    const l = ledOf(g.faceA, g.faceB);
    const key = `${l.a}_${l.b}`;
    if (seen.has(key)) continue;
    seen.add(key);
    chosen.push(l);
    if (chosen.length >= leds) break;
  }
  const base: Circuit = { leds: chosen, battery: { face: 0 } };
  const plain = planRoutes(faces, gaps, base);
  const pwr = plain.traces.find((t) => t.net === "pwr")!;
  const mid = pwr.pts[Math.floor(pwr.pts.length / 2)]!;
  return { fold, faces, gaps, base, plain, mid, tapeW: tapeWidthFor(faces), k: printScale(fold) };
}

/** Midpoint of a net's longest run */
function longestMid(traces: { net: string; pts: Vec2[] }[], net: "pwr" | "gnd" = "pwr"): Vec2 {
  const runLength = (t: { pts: Vec2[] }): number => {
    let s = 0;
    for (let i = 1; i < t.pts.length; i++) {
      s += Math.hypot(t.pts[i]!.x - t.pts[i - 1]!.x, t.pts[i]!.y - t.pts[i - 1]!.y);
    }
    return s;
  };
  const run = traces.filter((t) => t.net === net).sort((a, b) => runLength(b) - runLength(a))[0]!;
  return { x: (run.pts[0]!.x + run.pts.at(-1)!.x) / 2, y: (run.pts[0]!.y + run.pts.at(-1)!.y) / 2 };
}

/** Rectangular `w` x `h` mm pad for made-up test footprints */
function rect(w: number, h: number, x: number, y: number, index: number, hole = false) {
  const [hw, hh] = [w / 2 / MM_PER_INCH, h / 2 / MM_PER_INCH];
  return {
    shape: `M ${-hw} ${hh} L ${hw} ${hh} L ${hw} ${-hh} L ${-hw} ${-hh} L ${-hw} ${hh}`,
    pos: [x / MM_PER_INCH, y / MM_PER_INCH] as [number, number],
    layers: hole ? ["outline", "Thru.Hole"] : ["F.Cu", "F.Paste", "F.Mask"],
    index,
    ...(hole ? { drill: { diameter: 0.03, start: "F.Cu", end: "B.Cu", plated: true } } : {}),
  };
}

/** Decimal places of a mm a library dimension is good to (1e-6 inch grid, 2.54e-5mm) */
const GRID_DP = 4;

describe("model/part-routing", () => {
  it("reads the 1206 resistor's own fit off its footprint — the same numbers `RESISTOR` has", () => {
    // generic path must give the identical float as the old special case
    const fit = partFit(R_1206);
    expect(fit.rows).toBe(1);
    expect(fit.gap).toBe(RESISTOR.gap);
    expect(fit.gap).toBe(RESISTOR_MM);
    // in-line part straddles its gap evenly, the breakRuns default
    expect(fit.before).toBe(fit.gap);
    expect(fit.after).toBe(fit.gap);
  });

  it("reads the SPDT switch as two rows, with the switch's own gap", () => {
    // SPDT common is reflected to the far edge (parts.ts), so the fit has two rows
    const fit = partFit(SW_SPDT);
    expect(fit.rows).toBe(2);
    expect(fit.gap).toBe(SWITCH_GAP_MM);
    expect(fit.gap).toBe(SWITCH_ROW_MM + SWITCH_NECK_MM);
    // switch reserves a pad beyond the half-gap, measured along the rail, so pad.h
    expect(fit.before).toBe(SWITCH_GAP_MM / 2 + SPDT.pad.h);
    expect(fit.after).toBe(fit.before);
  });

  it("reads every other library part without being told anything about it", () => {
    // each part's fit comes from its own pads, FabLib reflow 1206 parts are on 3mm centres
    for (const [fp, gap] of [
      [LED_1206, 2], //   3.4mm centres, 1.4mm pads
      [C_1206, 1.8], //   3.0mm centres, 1.2mm pads
      [R_2010, 3.4], //   5.0mm centres, 1.6mm pads
      [SW_PUSH, 5.5], //  8.0mm centres, 2.5mm pads
    ] as [Footprint, number][]) {
      const fit = partFit(fp);
      expect(fit.rows).toBe(1);
      expect(fit.gap).toBeCloseTo(gap, GRID_DP);
    }
    // distinct parts get distinct fits
    expect(partFit(R_2010).gap).toBeGreaterThan(partFit(R_1206).gap);
  });

  it("reads a part whose terminals really are in two rows", () => {
    // no library part is two-row directly, so test a made-up footprint
    const twoRow: Footprint = {
      "1": rect(1, 2, 0, -3, 1),
      "2": rect(1, 2, -2, 3, 2),
      "3": rect(1, 2, 2, 3, 3),
    };
    const fit = partFit(twoRow);
    expect(fit.rows).toBe(2);
    // Six millimetres between the rows, plus the neck the pitch and pad ask for.
    expect(fit.gap).toBeGreaterThan(6);
    // reserve uses the pad's along-rail extent, 2mm here since the part seats turned
    expect(fit.before).toBeCloseTo(fit.gap / 2 + 2, 12);
    expect(fit.after).toBe(fit.before);
    // One row of the same pads is the in-line case instead: no rows to step across.
    expect(partFit({ "1": rect(1, 2, -2, 0, 1), "2": rect(1, 2, 2, 0, 2) }).rows).toBe(1);
  });

  it("measures a part's gap along the part's own axis, not along x", () => {
    // pads running down y must still give a positive gap: two 1mm pads 5mm apart leave 4mm
    const downY: Footprint = { "1": rect(2, 1, 0, -2.5, 1), "2": rect(2, 1, 0, 2.5, 2) };
    const fit = partFit(downY);
    expect(fit.rows).toBe(1);
    expect(fit.gap).toBeCloseTo(4, GRID_DP);
    // same part turned a quarter gives the same gap
    const acrossX: Footprint = { "1": rect(1, 2, -2.5, 0, 1), "2": rect(1, 2, 2.5, 0, 2) };
    expect(partFit(acrossX).gap).toBeCloseTo(fit.gap, 12);
  });

  it("places a 1206 resistor from the library exactly as the resistor tool does", () => {
    // library R_1206 and built-in resistor route to the same copper
    const { faces, gaps, base, mid } = fixture();
    const viaTool = planRoutes(faces, gaps, { ...base, resistors: [mid] });
    const viaLibrary = planRoutes(faces, gaps, {
      ...base,
      parts: [{ component: "R_1206", x: mid.x, y: mid.y }],
    });
    expect(viaLibrary.traces).toEqual(viaTool.traces);
    expect(viaLibrary.parts).toHaveLength(1);
    expect(viaLibrary.parts[0]!.component).toBe("R_1206");
    expect(viaLibrary.parts[0]!.a).toEqual(viaTool.resistors[0]!.a);
    expect(viaLibrary.parts[0]!.b).toEqual(viaTool.resistors[0]!.b);
    expect(viaLibrary.parts[0]!.net).toBe(viaTool.resistors[0]!.net);
  });

  it("cuts no copper for a free part, and leaves the plan as if it were not there", () => {
    // free parts do not break the rail
    const { faces, gaps, base, mid } = fixture();
    const seated = planRoutes(faces, gaps, { ...base, parts: [{ component: "R_1206", x: mid.x, y: mid.y }] });
    const free = planRoutes(faces, gaps, {
      ...base,
      parts: [{ component: "R_1206", x: mid.x, y: mid.y, free: true }],
    });
    // only the free flag differs: rail whole vs broken
    expect(free.traces).toEqual(planRoutes(faces, gaps, base).traces);
    expect(free.traces).not.toEqual(seated.traces);
    expect(free.parts).toHaveLength(0);
  });

  it("counts a free part in the author's list when it numbers the parts it did seat", () => {
    // PartPlacement.source indexes circuit.parts, so free parts must not shift the numbering
    const { faces, gaps, base, mid } = fixture();
    const r = planRoutes(faces, gaps, {
      ...base,
      parts: [
        { component: "C_1206", x: mid.x, y: mid.y, free: true }, // index 0, seated for nothing
        { component: "R_1206", x: mid.x, y: mid.y },             // index 1, the one that gets a break
      ],
    });
    expect(r.parts).toHaveLength(1);
    expect(r.parts[0]!.source).toBe(1);
    expect(r.parts[0]!.component).toBe("R_1206");
  });

  it("places an SPDT from the library exactly as the switch tool does, lands and all", () => {
    // two rows: lands under the common and the live throw, same idle side choice
    const { faces, gaps, base, plain } = fixture(3);
    const at = longestMid(plain.traces);
    const viaTool = planRoutes(faces, gaps, { ...base, switches: [at] });
    const viaLibrary = planRoutes(faces, gaps, {
      ...base,
      parts: [{ component: "SW_SPDT", x: at.x, y: at.y }],
    });
    expect(viaTool.switches).toHaveLength(1);
    expect(viaLibrary.parts).toHaveLength(1);
    expect(viaLibrary.traces).toEqual(viaTool.traces);
    // Including the two land stubs, which are the runs carrying an explicit width.
    expect(viaLibrary.traces.filter((t) => t.width !== undefined)).toHaveLength(2);
    expect(viaLibrary.parts[0]!.flip).toBe(viaTool.switches[0]!.flip);
    expect(viaLibrary.parts[0]!.a).toEqual(viaTool.switches[0]!.a);
    expect(viaLibrary.parts[0]!.b).toEqual(viaTool.switches[0]!.b);
  });

  it("takes out each part's own length of copper, whatever the part", () => {
    // gap is in mm, router in pattern units, checked per part via printScale
    const { faces, gaps, base, plain, k } = fixture(3);
    const at = longestMid(plain.traces);
    for (const id of ["R_1206", "C_1206", "R_2010", "SW_PUSH"]) {
      const r = planRoutes(faces, gaps, { ...base, parts: [{ component: id, x: at.x, y: at.y }] });
      expect(r.parts, id).toHaveLength(1);
      const removed = (totalLength(plain.traces) - totalLength(r.traces)) * k;
      const fp = { R_1206, C_1206, R_2010, SW_PUSH }[id as "R_1206"]!;
      // Within 0.05mm, not exact: a break is cut before the LED legs are seated, and a leg that rides the
      // run adds a vertex a few degrees off its line, so the run is a hair shorter than gap-for-gap
      // (0.02-0.03mm on a 1.8-5.5mm gap). Without the leg change this was exact to 6 places.
      expect(removed, id).toBeCloseTo(partFit(fp).gap, 1);
      // And the run it sat on really is in two pieces now.
      expect(r.traces.length, id).toBe(plain.traces.length + 1);
    }
  });

  it("places two different components on one circuit, each to its own fit", () => {
    const { faces, gaps, base, plain, k } = fixture(3);
    const pwr = longestMid(plain.traces, "pwr");
    const gnd = longestMid(plain.traces, "gnd");
    const r = planRoutes(faces, gaps, {
      ...base,
      parts: [
        { component: "R_1206", x: pwr.x, y: pwr.y },
        { component: "R_2010", x: gnd.x, y: gnd.y },
      ],
    });
    expect(r.parts.map((p) => p.component).sort()).toEqual(["R_1206", "R_2010"]);
    const removed = (totalLength(plain.traces) - totalLength(r.traces)) * k;
    // Within 0.1mm: each of the two breaks is off by up to 0.05mm, see "takes out each part's own length".
    expect(Math.abs(removed - (partFit(R_1206).gap + partFit(R_2010).gap))).toBeLessThan(0.1);
  });

  it("leaves out a part that will not fit, and one the library no longer has", () => {
    // unseated parts and unknown ids are left out of `parts`
    const { faces, gaps, base, mid } = fixture();
    // house's one-LED runs are under 1mm, too short for a 20mm coin cell
    const big = planRoutes(faces, gaps, {
      ...base,
      parts: [{ component: "BAT_COIN_20", x: mid.x, y: mid.y }],
    });
    expect(big.parts).toEqual([]);
    const unknown = planRoutes(faces, gaps, {
      ...base,
      parts: [{ component: "NOT_IN_THE_LIBRARY", x: mid.x, y: mid.y }],
    });
    expect(unknown.parts).toEqual([]);
    // Neither disturbed the copper.
    const plain = planRoutes(faces, gaps, base);
    expect(big.traces).toEqual(plain.traces);
    expect(unknown.traces).toEqual(plain.traces);
    // part four times the run length cannot seat
    const run = { net: "pwr" as const, pts: [{ x: 0, y: 0 }, { x: 1, y: 0 }] };
    expect(breakRuns([run], [{ x: 0.5, y: 0 }], 4).placed).toEqual([]);
  });

  it("leaves out a part whose break is too narrow to weed", () => {
    // a 0603 bridges 0.70mm, under the weeding floor, so it is refused like LED_0603 in seatLed
    const { faces, gaps, base, plain } = fixture(3);
    const at = longestMid(plain.traces);
    for (const id of ["C_0603", "R_0603"]) {
      const r = planRoutes(faces, gaps, { ...base, parts: [{ component: id, x: at.x, y: at.y }] });
      expect(r.parts, id).toEqual([]);
      expect(r.traces, id).toEqual(plain.traces);
    }
  });

  it("routes a circuit with no parts exactly as it did before parts existed", () => {
    // recorded run counts and copper with no parts, re-recorded for real LED footprints and for 1.5mm tape
    // no pattern gained or lost an LED, hinge length is what limits akde-square-pyramid and bistable-star
    const before: [string, number, number, number][] = [
      ["akde-decagon-pyramid", 1, 2, 75.47206013267432],
      // Re-recorded on 2026-11-03, when the router began refusing PWR touching GND. akde-decagon at three
      // went 6 runs / 403 units -> 5 / 913: the old plan had 4 PWR/GND contacts, and avoiding them costs
      // the copper. akde-hex and church at three grew 6% and 51%; puffin at three lost a run.
      // Re-recorded on 2026-11-04, for LED legs laid through the run that passes the pad instead of as a
      // separate stub: akde-hex at three 6 -> 5 runs and 371.86 -> 369.04, house 6 -> 5 and 4.39 -> 4.36,
      // akde-decagon 913.04 -> 912.33 (5 runs still). Nothing moved at one LED, nor on church or puffin.
      ["akde-decagon-pyramid", 3, 5, 912.332282491698],
      ["akde-hex", 1, 2, 105.15717799886949],
      ["akde-hex", 3, 5, 369.04272592190995],
      ["akde-square-pyramid", 1, 0, 0],
      ["akde-square-pyramid", 3, 2, 49.15677510965487],
      ["bistable-star-tiling", 1, 0, 0],
      ["bistable-star-tiling", 3, 0, 0],
      ["church", 1, 2, 0.5390219396942254],
      ["church", 3, 6, 10.291695030652605],
      ["house", 1, 2, 0.8038265682751792],
      ["house", 3, 5, 4.355771002912102],
      ["kirigami-flap", 1, 2, 68.50569501309963],
      ["kirigami-flap", 3, 2, 68.50569501309963],
      ["puffin", 1, 2, 12.996160368450141],
      ["puffin", 3, 5, 86.23574359038487],
    ];
    for (const [name, leds, runs, copper] of before) {
      const fold = JSON.parse(readFileSync(`${EXAMPLES}${name}.fkld`, "utf8"));
      const faces = flatFaces(fold);
      const gaps = gapGraph(fold, faces).gaps;
      const seen = new Set<string>();
      const chosen = [];
      for (const g of gaps) {
        const l = ledOf(g.faceA, g.faceB);
        const key = `${l.a}_${l.b}`;
        if (seen.has(key)) continue;
        seen.add(key);
        chosen.push(l);
        if (chosen.length >= leds) break;
      }
      const r = planRoutes(faces, gaps, { leds: chosen, battery: { face: 0 } });
      expect(r.traces.length, `${name}/${leds} runs`).toBe(runs);
      expect(totalLength(r.traces), `${name}/${leds} copper`).toBeCloseTo(copper, 12);
      // And the field is an array whether or not the circuit has any.
      expect(r.parts).toEqual([]);
    }
  });

  it("gives `parts` as an array however the circuit was saved", () => {
    // `parts` is optional on input but always present on output
    const { faces, gaps, base } = fixture();
    expect(planRoutes(faces, gaps, base).parts).toEqual([]);
    expect(planRoutes(faces, gaps, { ...base, parts: [] }).parts).toEqual([]);
    // No battery: nothing is routed at all, and the field still comes back.
    expect(planRoutes(faces, gaps, { leds: [], battery: null }).parts).toEqual([]);
  });
  it("refuses a seat that would short the two nets through the part", { timeout: 20_000 }, () => {
    // a switch throw landing on the other rail shorts PWR to GND, so the placement is refused
    const fold = JSON.parse(readFileSync(`${EXAMPLES}church.fkld`, "utf8"));
    const faces = flatFaces(fold);
    const gaps = gapGraph(fold, faces).gaps;
    const seen = new Set<string>();
    const leds = [];
    for (const g of gaps) {
      const l = ledOf(g.faceA, g.faceB);
      const key = `${l.a}_${l.b}`;
      if (seen.has(key)) continue;
      seen.add(key);
      leds.push(l);
      if (leds.length >= 3) break;
    }
    const base: Circuit = { leds, battery: { face: 0 } };
    const tapeW = tapeWidthFor(faces);
    const pwr = planRoutes(faces, gaps, base).traces
      .filter((t) => t.net === "pwr")
      .sort((a, b) => b.pts.length - a.pts.length)[0]!;

    let placed = 0;
    for (let i = 0; i <= 8; i++) {
      const at = pwr.pts[Math.round((i / 8) * (pwr.pts.length - 1))]!;
      const r = planRoutes(faces, gaps, { ...base, parts: [{ component: "SW_SPDT", x: at.x, y: at.y }] });
      if (r.parts.length === 0) continue;      // refused, which is the allowed outcome
      placed++;
      const span = r.parts[0]!;
      const d = { x: span.b.x - span.a.x, y: span.b.y - span.a.y };
      const L = Math.hypot(d.x, d.y);
      const u = { x: d.x / L, y: d.y / L };
      const p = span.flip ? { x: u.y, y: -u.x } : { x: -u.y, y: u.x };
      const pitch = (SWITCH_PITCH_MM * tapeW) / TAPE_MM;
      const rowSep = (SWITCH_ROW_MM * tapeW) / TAPE_MM;
      const row = { x: span.a.x + u.x * rowSep, y: span.a.y + u.y * rowSep };
      const terminalsAt = [
        span.a,
        { x: row.x + p.x * pitch, y: row.y + p.y * pitch },
        { x: row.x - p.x * pitch, y: row.y - p.y * pitch },
      ];
      for (const c of terminalsAt) {
        for (const t of r.traces.filter((x) => x.net !== span.net)) {
          for (let k = 1; k < t.pts.length; k++) {
            const a = t.pts[k - 1]!, b = t.pts[k]!;
            const l2 = (b.x - a.x) ** 2 + (b.y - a.y) ** 2;
            const s = l2 < 1e-18 ? 0
              : Math.max(0, Math.min(1, ((c.x - a.x) * (b.x - a.x) + (c.y - a.y) * (b.y - a.y)) / l2));
            const dist = Math.hypot(c.x - (a.x + s * (b.x - a.x)), c.y - (a.y + s * (b.y - a.y)));
            expect(dist, `a terminal sits on the ${t.net} rail`).toBeGreaterThanOrEqual((t.width ?? tapeW) / 2);
          }
        }
      }
    }
    // the veto must still allow most seats
    expect(placed, "the veto refused every placement").toBeGreaterThan(3);
  });

  it("refuses a switch whose live throw lands on the copper it was meant to cut", () => {
    // a live land must not touch the incoming run or a tee off it, each strip measured at its own width
    const fourLeds = (name: string) => {
      const fold = JSON.parse(readFileSync(`${EXAMPLES}${name}`, "utf8"));
      const faces = flatFaces(fold);
      const gaps = gapGraph(fold, faces).gaps;
      const seen = new Set<string>();
      const leds = [];
      for (const g of gaps) {
        const l = ledOf(g.faceA, g.faceB);
        const key = `${l.a}_${l.b}`;
        if (seen.has(key)) continue;
        seen.add(key);
        leds.push(l);
        if (leds.length >= 4) break;
      }
      return { faces, gaps, base: { leds, battery: { face: 0 } } as Circuit };
    };
    const church = fourLeds("church.fkld");
    const at = { x: 5.2763, y: 6.0075 };
    for (const c of [{ ...church.base, switches: [at] }, { ...church.base, parts: [{ component: "SW_SPDT", ...at }] }]) {
      const r = planRoutes(church.faces, church.gaps, c);
      expect(r.switches.length + r.parts.length).toBe(0);
    }
    const spout = fourLeds("teapot-spout.fkld");
    const r = planRoutes(spout.faces, spout.gaps,
      { ...spout.base, parts: [{ component: "SOT_23_3", x: 32.1198, y: 38.9169 }] });
    expect(r.parts).toEqual([]);
  });

  it("pulls the tape back from a switch's idle throw by the plan's own tape width", () => {
    // neck must use the actual tape width, with 5.17mm "area" tape the edge passes the idle pad centre
    const fold = JSON.parse(readFileSync(`${EXAMPLES}house.fkld`, "utf8"));
    const faces = flatFaces(fold);
    const gaps = gapGraph(fold, faces).gaps;
    const seen = new Set<string>();
    const leds = [];
    for (const g of gaps) {
      const l = ledOf(g.faceA, g.faceB);
      const key = `${l.a}_${l.b}`;
      if (seen.has(key)) continue;
      seen.add(key);
      leds.push(l);
      if (leds.length >= 2) break;
    }
    const sheet: SheetSpec = { ...DEFAULT_SHEET, tapeChoice: "area" };
    const base: Circuit = { leds, battery: { face: 0 } };
    const tapeW = tapeWidthFor(faces, undefined, sheet, base);
    const k = tapeW / tapeMmFor(faces, undefined, sheet, base);
    expect(tapeW / k).toBeGreaterThan(3);
    const r = planRoutes(faces, gaps, { ...base, switches: [{ x: 5.7849, y: 7.525 }] }, undefined, sheet);
    const s = r.switches[0]!;
    expect(s).toBeDefined();
    const L = Math.hypot(s.b.x - s.a.x, s.b.y - s.a.y);
    const u = { x: (s.b.x - s.a.x) / L, y: (s.b.y - s.a.y) / L };
    const p = acrossRun(u, s.flip);
    const idle = {
      x: s.a.x + u.x * SWITCH_ROW_MM * k - p.x * SWITCH_PITCH_MM * k,
      y: s.a.y + u.y * SWITCH_ROW_MM * k - p.y * SWITCH_PITCH_MM * k,
    };
    const h = (SPDT.pad.h * k) / 2;
    const [i0, i1] = [{ x: idle.x - u.x * h, y: idle.y - u.y * h }, { x: idle.x + u.x * h, y: idle.y + u.y * h }];
    const out = r.traces.find((t) => t.width === undefined && t.pts[0]!.x === s.b.x && t.pts[0]!.y === s.b.y)!;
    for (let i = 1; i < out.pts.length; i++) {
      expect(stripsOverlap(i0, i1, out.pts[i - 1]!, out.pts[i]!, SPDT.pad.w * k, tapeW, SWITCH_KEEPOUT_MM * k * 0.9))
        .toBe(false);
    }
  });

  it("leaves no zero-length segment where a break ends on a corner", () => {
    // a break 1e-15 off a vertex must not leave a near-zero segment (dedupe tolerance)
    const fold = JSON.parse(readFileSync(`${EXAMPLES}akde-hex.fkld`, "utf8"));
    const faces = flatFaces(fold);
    const gaps = gapGraph(fold, faces).gaps;
    const seen = new Set<string>();
    const leds = [];
    for (const g of gaps) {
      const l = ledOf(g.faceA, g.faceB);
      const key = `${l.a}_${l.b}`;
      if (seen.has(key)) continue;
      seen.add(key);
      leds.push(l);
      if (leds.length >= 4) break;
    }
    const r = planRoutes(faces, gaps,
      { leds, battery: { face: 0 }, parts: [{ component: "R_2010", x: 18.3166, y: -33.3017 }] });
    expect(r.parts).toHaveLength(1);
    for (const t of r.traces) {
      for (let i = 1; i < t.pts.length; i++) {
        expect(Math.hypot(t.pts[i]!.x - t.pts[i - 1]!.x, t.pts[i]!.y - t.pts[i - 1]!.y)).toBeGreaterThan(1e-9);
      }
    }
  });

  it("leaves the rail whole under a switch it refuses", () => {
    // the veto must run before the rail is cut, or a refused switch leaves a break
    const { faces, gaps, base, plain } = fixture(4);
    const at = { x: 5.625, y: 7.3847 };
    for (const c of [{ ...base, switches: [at] }, { ...base, parts: [{ component: "SW_SPDT", ...at }] }]) {
      const r = planRoutes(faces, gaps, c);
      expect(r.switches.length + r.parts.length, "the switch was seated after all").toBe(0);
      expect(r.traces).toEqual(plain.traces);
    }
  });

});
