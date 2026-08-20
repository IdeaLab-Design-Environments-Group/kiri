import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { flatFaces, gapGraph, ledOf, type Circuit } from "../../../src/model/electronics.js";
import {
  RESISTOR_MM,
  SWITCH_PITCH_MM,
  planRoutes,
  tapeWidthFor,
  totalLength,
} from "../../../src/model/electronics-routing.js";
import {
  buildCopperCarrierExport,
  buildCopperSvgExport,
  resistorShape,
  switchShape,
} from "../../../src/model/copper-svg-export.js";
import { printScale } from "../../../src/model/print-scale.js";

const EXAMPLES = new URL("../../../public/examples/", import.meta.url).pathname;

/** house and its PWR run midpoint, three LEDs when GND needs a run longer than the 6.5mm body */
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

describe("model/resistor", () => {
  it("breaks the copper it sits on, instead of narrowing it", () => {
    // both ends of a resistor are on +, so the copper must break
    const { faces, gaps, base, plain, mid, k } = fixture();
    const withRes = planRoutes(faces, gaps, { ...base, resistors: [mid] });

    const pwrBefore = plain.traces.filter((t) => t.net === "pwr").length;
    const pwrAfter = withRes.traces.filter((t) => t.net === "pwr").length;
    expect(pwrAfter).toBe(pwrBefore + 1); // one run became two

    const removed = (totalLength(plain.traces) - totalLength(withRes.traces)) * k;
    expect(removed).toBeCloseTo(RESISTOR_MM, 1); // exactly the body's length of copper
  });

  it("reports where the leads land, so the part can be drawn on the break", () => {
    const { faces, gaps, base, mid, tapeW, k } = fixture();
    const r = planRoutes(faces, gaps, { ...base, resistors: [mid] });
    expect(r.resistors).toHaveLength(1);
    const { a, b } = r.resistors[0]!;
    // cut ends at most a body length apart
    const span = Math.hypot(a.x - b.x, a.y - b.y) * k;
    expect(span).toBeGreaterThan(0);
    expect(span).toBeLessThanOrEqual(RESISTOR_MM + 1e-6);
    // And they are on the copper's centreline, not somewhere off the run.
    const near = r.traces
      .filter((t) => t.net === "pwr")
      .some((t) => t.pts.some((p) => Math.hypot(p.x - a.x, p.y - a.y) < tapeW * 0.01));
    expect(near).toBe(true);
  });

  it("breaks whichever rail it is put on", () => {
    // a series resistor works on either rail, three LEDs so house's GND run is long enough
    const { faces, gaps, base, plain, k } = fixture(3);
    const runLength = (t: { pts: { x: number; y: number }[] }): number => {
      let s = 0;
      for (let i = 1; i < t.pts.length; i++) s += Math.hypot(t.pts[i]!.x - t.pts[i - 1]!.x, t.pts[i]!.y - t.pts[i - 1]!.y);
      return s;
    };
    for (const net of ["pwr", "gnd"] as const) {
      // longest run of this net
      const run = plain.traces
        .filter((t) => t.net === net)
        .sort((x, y) => runLength(y) - runLength(x))[0]!;
      const at = run.pts[Math.floor(run.pts.length / 2)]!;
      const r = planRoutes(faces, gaps, { ...base, resistors: [at] });
      const before = plain.traces.filter((t) => t.net === net).length;
      expect(r.traces.filter((t) => t.net === net), `${net} run split`).toHaveLength(before + 1);
      expect(r.resistors).toHaveLength(1);
      expect((totalLength(plain.traces) - totalLength(r.traces)) * k).toBeCloseTo(RESISTOR_MM, 1);
    }
  });

  it("leaves a run too short to hold one alone", () => {
    // a run shorter than the body is not broken, or whatever it feeds loses supply
    const { faces, gaps, base, plain, k } = fixture();
    const short = plain.traces
      .map((t) => {
        let len = 0;
        for (let i = 1; i < t.pts.length; i++) len += Math.hypot(t.pts[i]!.x - t.pts[i - 1]!.x, t.pts[i]!.y - t.pts[i - 1]!.y);
        return { t, len: len * k };
      })
      .find((r) => r.len < RESISTOR_MM);
    expect(short, "the fixture needs a run shorter than the body").toBeTruthy();

    const at = short!.t.pts[Math.floor(short!.t.pts.length / 2)]!;
    const r = planRoutes(faces, gaps, { ...base, resistors: [at] });
    const before = plain.traces.filter((t) => t.net === short!.t.net).length;
    expect(r.traces.filter((t) => t.net === short!.t.net)).toHaveLength(before);
    expect(r.resistors).toHaveLength(0); // nothing drawn, because nothing was broken
  });

  it("lays its contacts across the tape, not along it", () => {
    // the join is drawn as a band across the full tape width
    const { faces, gaps, base, mid, tapeW, k } = fixture();
    const r = planRoutes(faces, gaps, { ...base, resistors: [mid] });
    const { a, b } = r.resistors[0]!;
    const sh = resistorShape(a, b, tapeW)!;
    expect(sh.leads).toHaveLength(2);
    // body spans the whole break, or the part draws as three separate pieces
    const span = Math.hypot(b.x - a.x, b.y - a.y);
    expect(sh.body.w).toBeGreaterThanOrEqual(span);
    const run = { x: b.x - a.x, y: b.y - a.y };
    const runLen = Math.hypot(run.x, run.y);
    for (const l of sh.leads) {
      const across = { x: l.b.x - l.a.x, y: l.b.y - l.a.y };
      // Square to the run: the dot product of the two directions is nil.
      const dot = (across.x * run.x + across.y * run.y) / (Math.hypot(across.x, across.y) * runLen);
      expect(Math.abs(dot)).toBeLessThan(1e-9);
      // And a tape's width across, so it covers the copper it sits on.
      expect(Math.hypot(across.x, across.y) * k).toBeCloseTo(tapeW * k, 6);
    }
  });

  it("is drawn on both cut files, and cut on neither", () => {
    // The part is not copper. A cut along it would slice the tape it is bridging.
    const { fold, faces, gaps, base, mid, tapeW } = fixture();
    const r = planRoutes(faces, gaps, { ...base, resistors: [mid] });

    const strips = buildCopperSvgExport(fold, r.traces, tapeW, "k", r.pads, undefined, undefined, r.resistors);
    expect(strips.svg).toContain('id="parts"');
    expect(strips.svg).toContain("#8b93a1"); // the leads, onto the copper
    expect(strips.svg).toContain("#111111"); // the body, over the gap

    const carrier = buildCopperCarrierExport(
      fold, r.traces, tapeW, "k", [], undefined, undefined, r.pads, r.resistors,
    );
    // carrier group only, the parts annotation is drawn on top of it
    const from = carrier.svg.indexOf('<g id="carrier"');
    const cut = carrier.svg.slice(from, carrier.svg.indexOf("</g>", from));
    expect(cut).not.toContain("#8b93a1");
    expect(cut).not.toContain("#111111");
  });

  it("leaves the circuit alone when there are none", () => {
    const { faces, gaps, base, plain } = fixture();
    const same = planRoutes(faces, gaps, { ...base, resistors: [] });
    expect(same.traces).toEqual(plain.traces);
    expect(same.resistors).toEqual([]);
  });
});

describe("model/switch", () => {
  it("breaks the rail by one pin pitch, and puts two pins one side and one the other", () => {
    // 1x03 header: break between pins 2 and 3, so 1 and 2 sit behind it and 3 in front
    const { fold, faces, gaps, base, plain, mid, tapeW, k } = fixture();
    const r = planRoutes(faces, gaps, { ...base, switches: [mid] });

    expect(r.switches).toHaveLength(1);
    const removed = (totalLength(plain.traces) - totalLength(r.traces)) * k;
    expect(removed).toBeCloseTo(SWITCH_PITCH_MM, 1);

    const { a, b } = r.switches[0]!;
    const sh = switchShape(a, b, tapeW)!;
    expect(sh.leads).toHaveLength(3);

    // two contacts behind the break, one in front, along the run
    const ux = (b.x - a.x) / Math.hypot(b.x - a.x, b.y - a.y);
    const uy = (b.y - a.y) / Math.hypot(b.x - a.x, b.y - a.y);
    const along = (p: { x: number; y: number }): number => (p.x - a.x) * ux + (p.y - a.y) * uy;
    const span = Math.hypot(b.x - a.x, b.y - a.y);
    const sides = sh.leads.map((l) => along({ x: (l.a.x + l.b.x) / 2, y: (l.a.y + l.b.y) / 2 }));
    // break is one pitch, so terminals 2 and 3 sit on the cut edges
    expect(sides.filter((d) => d <= 1e-9)).toHaveLength(2);
    expect(sides.filter((d) => d >= span - 1e-9)).toHaveLength(1);

    // And it is drawn on the file, not cut into it.
    const out = buildCopperSvgExport(
      fold, r.traces, tapeW, "k", r.pads, undefined, undefined, r.resistors, undefined, r.switches,
    );
    expect(out.svg).toContain('id="parts"');
  });

  it("is the size the datasheet says", () => {
    // C&K JS102011SCQN SPDT: body 8.5 x 3.5mm, terminals at 2.5mm
    const { faces, gaps, base, mid, tapeW, k } = fixture();
    const r = planRoutes(faces, gaps, { ...base, switches: [mid] });
    const { a, b } = r.switches[0]!;

    // chord can only be shorter than the pitch removed, since the run bends in the break
    const chord = Math.hypot(a.x - b.x, a.y - b.y) * k;
    expect(chord).toBeGreaterThan(0);
    expect(chord).toBeLessThanOrEqual(SWITCH_PITCH_MM + 1e-9);

    // Sheet coordinates are millimetres, so the body is measured directly.
    const sh = switchShape({ x: 0, y: 0 }, { x: SWITCH_PITCH_MM, y: 0 }, tapeW * k)!;
    expect(sh.body.w).toBeCloseTo(8.5, 6);
    expect(sh.body.h).toBeCloseTo(3.5, 6);

    // Three terminals at one pitch, so 5,0 across all of them.
    const along = sh.leads.map((l) => (l.a.x + l.b.x) / 2).sort((x, y) => x - y);
    expect(along[1]! - along[0]!).toBeCloseTo(SWITCH_PITCH_MM, 6);
    expect(along[2]! - along[1]!).toBeCloseTo(SWITCH_PITCH_MM, 6);
    expect(along[2]! - along[0]!).toBeCloseTo(5.0, 6);

    // And each terminal is its own 0,5 wide, not the tape's width.
    for (const l of sh.leads) expect(l.width).toBeCloseTo(0.5, 6);
  });

  it("takes a switch and a resistor on the same circuit", () => {
    const { faces, gaps, base, plain, mid, k } = fixture(3);
    const pwr = plain.traces.filter((t) => t.net === "pwr");
    const other = pwr[pwr.length - 1]!;
    const at = other.pts[Math.floor(other.pts.length / 2)]!;
    const r = planRoutes(faces, gaps, { ...base, resistors: [mid], switches: [at] });
    expect(r.resistors).toHaveLength(1);
    expect(r.switches).toHaveLength(1);
    const removed = (totalLength(plain.traces) - totalLength(r.traces)) * k;
    expect(removed).toBeCloseTo(RESISTOR_MM + SWITCH_PITCH_MM, 1);
  });
});
