import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { flatFaces, gapGraph, ledOf, type Circuit } from "../../../src/model/electronics.js";
import {
  RESISTOR_MM,
  SWITCH_PITCH_MM,
  breakRuns,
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
    // short runs are not broken, tested on breakRuns since no bundled run is short enough for a 1206
    const run = { net: "pwr" as const, pts: [{ x: 0, y: 0 }, { x: 1, y: 0 }] };
    const wide = breakRuns([run], [{ x: 0.5, y: 0 }], 4); // a part four times the run's length
    expect(wide.traces).toEqual([run]);
    expect(wide.placed).toEqual([]);

    // One that does fit still breaks it.
    const fits = breakRuns([run], [{ x: 0.5, y: 0 }], 0.4);
    expect(fits.traces).toHaveLength(2);
    expect(fits.placed).toHaveLength(1);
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
    // Two terminals behind the break, one past it.
    expect(sides.filter((d) => d <= 1e-9)).toHaveLength(2);
    expect(sides.filter((d) => d > 1e-9)).toHaveLength(1);
    void span;

    // contacts at the part's own pitch even where the run bends in the break
    const ordered = [...sides].sort((x, y) => x - y);
    expect(ordered[1]! - ordered[0]!).toBeCloseTo(SWITCH_PITCH_MM, 6);
    expect(ordered[2]! - ordered[1]!).toBeCloseTo(SWITCH_PITCH_MM, 6);

    // All three on the copper's centreline, not off its edge.
    for (const l of sh.leads) {
      const c = { x: (l.a.x + l.b.x) / 2, y: (l.a.y + l.b.y) / 2 };
      const off = (c.x - a.x) * -uy + (c.y - a.y) * ux;
      expect(Math.abs(off)).toBeLessThan(1e-9);
    }

    // And it is drawn on the file, not cut into it.
    const out = buildCopperSvgExport(
      fold, r.traces, tapeW, "k", r.pads, undefined, undefined, r.resistors, undefined, r.switches,
    );
    expect(out.svg).toContain('id="parts"');
  });

  it("is the size the datasheet says", () => {
    // pcb.py slide_switch (C&K AYZ0102AGRLC): .039 x .047in pads on .098in centres, .034in holes at +-.059in
    const { faces, gaps, base, mid, tapeW, k } = fixture();
    const r = planRoutes(faces, gaps, { ...base, switches: [mid] });
    const { a, b } = r.switches[0]!;

    // chord can only be shorter than the pitch removed, since the run bends in the break
    const chord = Math.hypot(a.x - b.x, a.y - b.y) * k;
    expect(chord).toBeGreaterThan(0);
    expect(chord).toBeLessThanOrEqual(SWITCH_PITCH_MM + 1e-9);

    // Sheet coordinates are millimetres, so the part is measured directly.
    const sh = switchShape({ x: 0, y: 0 }, { x: SWITCH_PITCH_MM, y: 0 }, tapeW * k)!;
    // Pads .039 x .047in, from pcb.py's slide_switch.
    for (const l of sh.leads) {
      expect(l.width).toBeCloseTo(0.039 * 25.4, 4);
      expect(Math.hypot(l.b.x - l.a.x, l.b.y - l.a.y)).toBeCloseTo(0.047 * 25.4, 4);
    }
    // two .034in mounting holes
    expect(sh.holes).toHaveLength(2);
    for (const h of sh.holes!) expect(h.r).toBeCloseTo((0.034 * 25.4) / 2, 4);
    expect(Math.hypot(sh.holes![1]!.c.x - sh.holes![0]!.c.x, sh.holes![1]!.c.y - sh.holes![0]!.c.y))
      .toBeCloseTo(0.118 * 25.4, 4);
    // housing offset .1in from the pad row
    expect(Math.hypot(sh.body.cy - 0, sh.body.cx - SWITCH_PITCH_MM / 2)).toBeGreaterThan(0.09 * 25.4);

    // Three terminals at one pitch, so 5,0 across all of them.
    const along = sh.leads.map((l) => (l.a.x + l.b.x) / 2).sort((x, y) => x - y);
    expect(along[1]! - along[0]!).toBeCloseTo(SWITCH_PITCH_MM, 6);
    expect(along[2]! - along[1]!).toBeCloseTo(SWITCH_PITCH_MM, 6);
    expect(along[2]! - along[0]!).toBeCloseTo(2 * SWITCH_PITCH_MM, 6);


  });

  it("places one dropped at the very end of a run", () => {
    // a part dropped near a run end slides inboard
    const { faces, gaps, base, plain, k } = fixture();
    for (const net of ["pwr", "gnd"] as const) {
      const run = plain.traces.find((t) => t.net === net)!;
      for (const at of [run.pts[0]!, run.pts[run.pts.length - 1]!]) {
        const r = planRoutes(faces, gaps, { ...base, switches: [at] });
        expect(r.switches, `${net} at an end`).toHaveLength(1);
        expect(r.traces.filter((t) => t.net === net)).toHaveLength(
          plain.traces.filter((t) => t.net === net).length + 1,
        );
        expect((totalLength(plain.traces) - totalLength(r.traces)) * k).toBeCloseTo(SWITCH_PITCH_MM, 2);
      }
    }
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
