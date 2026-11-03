import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { flatFaces, gapGraph, ledOf, type Circuit, type Vec2 } from "../../../src/model/electronics.js";
import {
  RESISTOR_MM,
  SWITCH_PITCH_MM,
  SWITCH_ROW_MM,
  breakRuns,
  countOverLed,
  planRoutes,
  tapeWidthFor,
  totalLength,
} from "../../../src/model/electronics-routing.js";
import {
  buildCopperCarrierExport,
  buildCopperSvgExport,
  resistorShape,
  stripOutline,
  switchShape,
} from "../../../src/model/copper-svg-export.js";
import { printScale } from "../../../src/model/print-scale.js";
import { distToSeg } from "../../../src/model/trace-geometry.js";
import { holes, padAt } from "../../../src/model/footprint.js";
import { RESISTOR, SPDT } from "../../../src/model/parts.js";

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

/** puffin with four LEDs, a crowded GND rail */
function puffin() {
  const fold = JSON.parse(readFileSync(`${EXAMPLES}puffin.fkld`, "utf8"));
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
  const base: Circuit = { leds, battery: { face: 0 } };
  return { faces, gaps, base, plain: planRoutes(faces, gaps, base) };
}

/** Fill and stroke colours used in an SVG chunk, lowercased */
function paintIn(svg: string): Set<string> {
  return new Set(
    [...svg.matchAll(/(?:fill|stroke)="(#[0-9a-fA-F]{3,8})"/g)].map((m) => m[1]!.toLowerCase()),
  );
}

describe("model/resistor", () => {
  it("breaks the copper it sits on, instead of narrowing it", () => {
    // both ends of a resistor are on +, so the copper must break
    const { faces, gaps, base, plain, k } = fixture();
    // drop on the middle of the longest straight segment so the cut-end chord equals the gap
    const seg = plain.traces
      .filter((t) => t.net === "pwr")
      .flatMap((t) => t.pts.slice(1).map((q, i) => [t.pts[i]!, q] as const))
      .sort((a, b) => Math.hypot(b[1].x - b[0].x, b[1].y - b[0].y) - Math.hypot(a[1].x - a[0].x, a[1].y - a[0].y))[0]!;
    const mid = { x: (seg[0].x + seg[1].x) / 2, y: (seg[0].y + seg[1].y) / 2 };
    const withRes = planRoutes(faces, gaps, { ...base, resistors: [mid] });

    const pwrBefore = plain.traces.filter((t) => t.net === "pwr").length;
    const pwrAfter = withRes.traces.filter((t) => t.net === "pwr").length;
    expect(pwrAfter).toBe(pwrBefore + 1); // one run became two

    // measure the gap between the cut ends nearest the drop point
    const ends = withRes.traces
      .filter((t) => t.net === "pwr")
      .map((t) => [t.pts[0]!, t.pts[t.pts.length - 1]!] as const);
    const toMid = (p: { x: number; y: number }): number => Math.hypot(p.x - mid.x, p.y - mid.y);
    let gap = Infinity;
    let best = Infinity;
    for (let i = 0; i < ends.length; i++)
      for (let j = i + 1; j < ends.length; j++)
        for (const p of ends[i]!) for (const q of ends[j]!) {
          const d = toMid(p) + toMid(q);
          if (d < best) { best = d; gap = Math.hypot(p.x - q.x, p.y - q.y) * k; }
        }
    expect(gap).toBeCloseTo(RESISTOR_MM, 6); // exactly the body's length of bare pattern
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

  it("is not shorted out by an LED leg laid beside its break", () => {
    // break must not fall on an LED pad, or the leg stub bridges the cut ends
    const { faces, gaps, base, plain, tapeW } = fixture(4);
    const pads = plain.pads.flatMap((p) => [p.pwr, p.gnd]);
    let placed = 0;
    for (const at of pads) {
      const r = planRoutes(faces, gaps, { ...base, resistors: [at] });
      if (!r.resistors.length) continue;
      placed++;
      const { a, b, net } = r.resistors[0]!;
      // copper reaching a cut end from any strip other than its two halves
      const covers = (t: { pts: Vec2[]; width?: number }, p: Vec2): boolean =>
        t.pts.some((q, i) => i > 0 && distToSeg(p, t.pts[i - 1]!, q) < ((t.width ?? tapeW) + tapeW) / 2);
      const isHalf = (t: { pts: Vec2[] }): boolean =>
        [t.pts[0]!, t.pts.at(-1)!].some((e) => [a, b].some((c) => Math.hypot(e.x - c.x, e.y - c.y) < 1e-9));
      const bridge = r.traces.filter((t) => t.net === net && !isHalf(t) && covers(t, a) && covers(t, b));
      expect(bridge, `resistor dropped at ${at.x},${at.y}`).toEqual([]);
    }
    expect(placed, "every drop refused").toBeGreaterThan(pads.length / 2);
  });

  it("refuses a break that the rail's own loop would bypass", () => {
    // a break on a GND loop is bypassed the long way round, so the resistor is refused
    const { faces, gaps, base, plain } = puffin();
    const r = planRoutes(faces, gaps, { ...base, resistors: [{ x: 86.0998, y: 151.2401 }] });
    expect(r.resistors).toEqual([]);
    expect(r.traces).toEqual(plain.traces);
  });

  it("refuses a break whose two halves pass closer than the weeding floor", () => {
    // run bends back within 0.45mm of the cut end, under the weeding floor, so refused
    // drop point chosen for puffin's current GND rail
    const { faces, gaps, base, plain } = puffin();
    const r = planRoutes(faces, gaps, { ...base, resistors: [{ x: 90.6328, y: 148.7805 }] });
    expect(r.resistors).toEqual([]);
    expect(r.traces).toEqual(plain.traces);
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
    // the join is drawn as a band across the copper
    const { faces, gaps, base, mid, k } = fixture();
    const r = planRoutes(faces, gaps, { ...base, resistors: [mid] });
    // to sheet mm, the unit of canvas, cut files and footprint
    const { a: fa, b: fb } = r.resistors[0]!;
    const a = { x: fa.x * k, y: fa.y * k }, b = { x: fb.x * k, y: fb.y * k };
    const sh = resistorShape(a, b)!;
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
      // contact is the part's own pad size
      expect(Math.hypot(across.x, across.y)).toBeCloseTo(RESISTOR.pad.h, 9);
      expect(l.width).toBeCloseTo(RESISTOR.pad.w, 9);
    }
  });

  it("is drawn on both cut files, and cut on neither", () => {
    // no colour used to paint the part may appear in the copper cut layer
    const { fold, faces, gaps, base, mid, tapeW } = fixture();
    const r = planRoutes(faces, gaps, { ...base, resistors: [mid] });

    const strips = buildCopperSvgExport(fold, r.traces, tapeW, "k", r.pads, undefined, undefined, r.resistors);
    expect(strips.svg).toContain('id="parts"');
    // The parts layer is emitted last, so it runs to the end of the file.
    const partPaint = paintIn(strips.svg.slice(strips.svg.indexOf('<g id="parts"')));
    expect(partPaint.size, "the part must actually be drawn").toBeGreaterThan(0);

    const carrier = buildCopperCarrierExport(
      fold, r.traces, tapeW, "k", [], undefined, undefined, r.pads, r.resistors,
    );
    // carrier group only, the parts annotation is drawn on top of it
    const from = carrier.svg.indexOf('<g id="carrier"');
    const cut = carrier.svg.slice(from, carrier.svg.indexOf("</g>", from));
    for (const colour of partPaint) {
      expect(cut, `${colour} is a part colour and must not appear in the cut`).not.toContain(colour);
    }
    // And drawn on the carrier too, not merely absent from its cuts.
    const drawnOnCarrier = paintIn(carrier.svg.slice(carrier.svg.indexOf("</g>", from)));
    for (const colour of partPaint) expect(drawnOnCarrier.has(colour)).toBe(true);
  });

  it("leaves the circuit alone when there are none", () => {
    const { faces, gaps, base, plain } = fixture();
    const same = planRoutes(faces, gaps, { ...base, resistors: [] });
    expect(same.traces).toEqual(plain.traces);
    expect(same.resistors).toEqual([]);
  });
});

describe("model/part placement", () => {
  it("puts a part where it was clicked, not at the end of a segment", () => {
    // dist2 returns plain distance, dividing by it pushed every break to the segment end
    const run = { net: "pwr" as const, pts: [{ x: 0, y: 0 }, { x: 10, y: 0 }] };
    for (const x of [3, 5, 7]) {
      const s = breakRuns([run], [{ x, y: 0 }], 1).placed[0]!;
      expect(s.a.x, `click at ${x}`).toBeCloseTo(x - 0.5, 9);
      expect(s.b.x, `click at ${x}`).toBeCloseTo(x + 0.5, 9);
    }
  });

  it("lands on the click along a real, bent run", () => {
    // break straddles the clicked point along the run, up to the chord across a bend
    const { faces, gaps, base, plain, k } = fixture(3);
    const run = plain.traces.find((t) => t.net === "pwr")!;
    const segs: number[] = [];
    let total = 0;
    for (let i = 1; i < run.pts.length; i++) {
      const l = Math.hypot(run.pts[i]!.x - run.pts[i - 1]!.x, run.pts[i]!.y - run.pts[i - 1]!.y);
      segs.push(l);
      total += l;
    }
    const along = (f: number): Vec2 => {
      let want = f * total, acc = 0;
      for (let i = 0; i < segs.length; i++) {
        if (want <= acc + segs[i]!) {
          const t = (want - acc) / segs[i]!;
          return {
            x: run.pts[i]!.x + (run.pts[i + 1]!.x - run.pts[i]!.x) * t,
            y: run.pts[i]!.y + (run.pts[i + 1]!.y - run.pts[i]!.y) * t,
          };
        }
        acc += segs[i]!;
      }
      return run.pts[run.pts.length - 1]!;
    };
    const toSeg = (p: Vec2, a: Vec2, b: Vec2): number => {
      const l2 = (b.x - a.x) ** 2 + (b.y - a.y) ** 2;
      if (l2 < 1e-18) return Math.hypot(p.x - a.x, p.y - a.y);
      const t = Math.max(0, Math.min(1, ((p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y)) / l2));
      return Math.hypot(p.x - (a.x + t * (b.x - a.x)), p.y - (a.y + t * (b.y - a.y)));
    };

    for (const f of [0.2, 0.4, 0.6, 0.8]) {
      const click = along(f);
      const r = planRoutes(faces, gaps, { ...base, resistors: [click] });
      expect(r.resistors, `resistor at ${f}`).toHaveLength(1);
      const { a, b } = r.resistors[0]!;
      expect(toSeg(click, a, b) * k, `resistor clicked at ${f * 100}% of the run`).toBeLessThan(0.5);
    }
  });
});

describe("model/switch", () => {
  /** house with one LED and a switch mid rail */
  function withSwitch(net: "pwr" | "gnd" = "pwr", at?: (pts: Vec2[]) => Vec2, leds = 3) {
    // three LEDs: the 5.08mm switch does not fit house's 5.7mm one-LED GND run
    const { fold, faces, gaps, base, plain, tapeW, k } = fixture(leds);
    const run = plain.traces.find((t) => t.net === net)!;
    const pick = at ?? ((p: Vec2[]) => ({
      x: (p[0]!.x + p[p.length - 1]!.x) / 2,
      y: (p[0]!.y + p[p.length - 1]!.y) / 2,
    }));
    const r = planRoutes(faces, gaps, { ...base, switches: [pick(run.pts)] });
    return { fold, faces, gaps, base, plain, tapeW, k, r };
  }

  /** Winding-number containment, in sheet mm */
  const inRing = (p: Vec2, ring: Vec2[]): boolean => {
    let w = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const a = ring[i]!, b = ring[j]!;
      if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) w = !w;
    }
    return w;
  };

  /** Copper under each terminal, and whether the two lands touch */
  function seat(r: ReturnType<typeof withSwitch>["r"], tapeW: number, k: number) {
    const w0 = r.switches[0]!;
    const sh = switchShape(
      { x: w0.a.x * k, y: w0.a.y * k },
      { x: w0.b.x * k, y: w0.b.y * k },
      w0.flip,
    )!;
    const rings = r.traces.map((t, i) => ({
      i,
      land: t.width !== undefined,
      ring: stripOutline(t, tapeW, r.pads).map((q) => ({ x: q.x * k, y: q.y * k })),
    }));
    const on = sh.leads.map((l) => {
      const c = { x: (l.a.x + l.b.x) / 2, y: (l.a.y + l.b.y) / 2 };
      return rings.filter((rg) => inRing(c, rg.ring)).map((rg) => rg.i);
    });
    const lands = rings.filter((x) => x.land);
    let clear = Infinity;
    if (lands.length === 2) {
      for (const a of lands[0]!.ring) {
        for (const b of lands[1]!.ring) clear = Math.min(clear, Math.hypot(a.x - b.x, a.y - b.y));
      }
    }
    return { sh, rings, lands, idle: on[0]!, common: on[1]!, live: on[2]!, clear };
  }

  it("steps the rail across the part: in at the common, out at one throw", () => {
    // SPDT: rail meets the common and leaves from one throw on its own land, other throw over bare pattern
    for (const net of ["pwr", "gnd"] as const) {
      const { r, tapeW, k } = withSwitch(net);
      expect(r.switches, net).toHaveLength(1);
      const { idle, common, live, lands, clear } = seat(r, tapeW, k);

      expect(idle, `${net}: the idle throw must reach no copper`).toEqual([]);
      expect(common.length, `${net}: the common must sit on copper`).toBeGreaterThan(0);
      expect(live.length, `${net}: the live throw must sit on copper`).toBeGreaterThan(0);
      expect(
        common.some((i) => live.includes(i)),
        `${net}: common and live must not share copper — that bypasses the switch`,
      ).toBe(false);

      // the two lands must not touch, or the switch is bypassed
      expect(lands).toHaveLength(2);
      expect(clear, `${net}: land clearance`).toBeGreaterThan(0.3);
    }
  });

  it("leaves the idle throw a real gap, not a whisker", () => {
    // idle throw needs a real keep-out, tape pulled back a neck past the row gives about 1mm
    const { r, tapeW, k } = withSwitch();
    const { sh, rings, idle } = seat(r, tapeW, k);
    expect(idle, "the idle throw must reach no copper").toEqual([]);

    const toSeg = (p: Vec2, a: Vec2, b: Vec2): number => {
      const l2 = (b.x - a.x) ** 2 + (b.y - a.y) ** 2;
      if (l2 < 1e-18) return Math.hypot(p.x - a.x, p.y - a.y);
      const t = Math.max(0, Math.min(1, ((p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y)) / l2));
      return Math.hypot(p.x - (a.x + t * (b.x - a.x)), p.y - (a.y + t * (b.y - a.y)));
    };
    const c = { x: (sh.leads[0]!.a.x + sh.leads[0]!.b.x) / 2, y: (sh.leads[0]!.a.y + sh.leads[0]!.b.y) / 2 };
    let nearest = Infinity;
    for (const rg of rings) {
      for (let q = 0; q < rg.ring.length; q++) {
        nearest = Math.min(nearest, toSeg(c, rg.ring[q]!, rg.ring[(q + 1) % rg.ring.length]!));
      }
    }
    // From the pad's own edge, not from its centre.
    const gap = nearest - SPDT.pad.h / 2;
    expect(gap, "gap from the idle pad's edge to the nearest copper").toBeGreaterThan(0.8);
  });

  it("attaches every leg to the housing", () => {
    // each terminal must overlap the body outline
    const { r, tapeW, k } = withSwitch();
    const { sh } = seat(r, tapeW, k);
    const b = sh.body;
    const rad = (b.angle * Math.PI) / 180, ca = Math.cos(rad), sa = Math.sin(rad);
    // Into the housing's own frame, where it is an axis-aligned box.
    const local = (q: Vec2): Vec2 => {
      const dx = q.x - b.cx, dy = q.y - b.cy;
      return { x: dx * ca + dy * sa, y: -dx * sa + dy * ca };
    };
    const inside = (q: Vec2): boolean => {
      const l = local(q);
      return Math.abs(l.x) <= b.w / 2 && Math.abs(l.y) <= b.h / 2;
    };

    const names = ["idle", "common", "live"];
    sh.leads.forEach((l, i) => {
      const dx = l.b.x - l.a.x, dy = l.b.y - l.a.y;
      const len = Math.hypot(dx, dy);
      const ux = dx / len, uy = dy / len, px = -uy, py = ux, hw = l.width / 2;
      let on = 0, total = 0;
      for (let u = 0; u <= 20; u++) {
        for (let v = -10; v <= 10; v++) {
          const q = {
            x: l.a.x + ux * len * (u / 20) + px * (v / 10) * hw,
            y: l.a.y + uy * len * (u / 20) + py * (v / 10) * hw,
          };
          total++;
          if (inside(q)) on++;
        }
      }
      expect((100 * on) / total, `${names[i]} leg overlapping the housing, %`).toBeGreaterThan(15);
    });
  });

  it("lands on pad-sized copper, not on full tape", () => {
    // land width is the across-run extent, pad.w for a turned SPDT, full-width stubs would short it
    const { r, tapeW, k } = withSwitch();
    const lands = r.traces.filter((t) => t.width !== undefined);
    expect(lands).toHaveLength(2);
    for (const l of lands) {
      expect(l.width! * k).toBeCloseTo(SPDT.pad.w, 4);
      expect(l.width!).toBeLessThan(tapeW);
    }
  });

  it("is the size the datasheet says", () => {
    // dimensions read off the footprint, never hand-copied
    const { r, tapeW, k } = withSwitch();
    const { sh } = seat(r, tapeW, k);

    expect(sh.leads).toHaveLength(3);
    for (const l of sh.leads) {
      expect(l.width).toBeCloseTo(SPDT.pad.w, 4);
      expect(Math.hypot(l.b.x - l.a.x, l.b.y - l.a.y)).toBeCloseTo(SPDT.pad.h, 4);
    }

    // throws two pitches apart on one edge, common centred on the other
    const c = sh.leads.map((l) => ({ x: (l.a.x + l.b.x) / 2, y: (l.a.y + l.b.y) / 2 }));
    const [idle, common, live] = c as [Vec2, Vec2, Vec2];
    expect(Math.hypot(live.x - idle.x, live.y - idle.y)).toBeCloseTo(2 * SWITCH_PITCH_MM, 6);
    // common equidistant from both throws
    const dIdle = Math.hypot(common.x - idle.x, common.y - idle.y);
    const dLive = Math.hypot(common.x - live.x, common.y - live.y);
    expect(dIdle).toBeCloseTo(dLive, 6);
    // distance uses row separation, the neck moves the tape and not the part
    expect(dIdle).toBeCloseTo(Math.hypot(SWITCH_PITCH_MM, SWITCH_ROW_MM), 6);

    expect(sh.holes).toHaveLength(2);
    const pegs = holes(SPDT.footprint);
    expect(pegs).toHaveLength(2);
    for (let i = 0; i < 2; i++) {
      expect(sh.holes![i]!.r).toBeCloseTo((pegs[i]!.drill!.diameter * 25.4) / 2, 9);
    }
    expect(Math.hypot(sh.holes![1]!.c.x - sh.holes![0]!.c.x, sh.holes![1]!.c.y - sh.holes![0]!.c.y))
      .toBeCloseTo(Math.abs(padAt(pegs[1]!).x - padAt(pegs[0]!).x), 9);

    // no window, the idle throw sits off the copper
    expect(sh.notch).toBeUndefined();
  });

  it("slides one dropped at the very end of a run inboard, or refuses it outright", () => {
    // a part near a run end slides inboard, or at the GND battery end is refused to avoid a throw on PWR
    for (const net of ["pwr", "gnd"] as const) {
      for (const which of [0, -1]) {
        const { r, tapeW, k } = withSwitch(net, (p) => (which === 0 ? p[0]! : p[p.length - 1]!));
        if (r.switches.length === 0) continue;      // refused
        const { idle, common, live } = seat(r, tapeW, k);
        expect(idle).toEqual([]);
        // common and live lands each reach copper, and not the same copper
        expect(common.length).toBeGreaterThan(0);
        expect(live.length).toBeGreaterThan(0);
        expect(common.some((i) => live.includes(i))).toBe(false);
      }
    }
    // veto is not blanket: count that some run ends still seat
    let seated = 0;
    for (const net of ["pwr", "gnd"] as const) {
      for (const which of [0, -1]) {
        const { r } = withSwitch(net, (p) => (which === 0 ? p[0]! : p[p.length - 1]!));
        seated += r.switches.length;
      }
    }
    expect(seated, "the veto has banned the switch from every run end").toBeGreaterThan(0);
    expect(seated, "two of the four run ends seat").toBe(2);
  });

  it("does not land a throw on an LED chip", () => {
    // seat veto must check LEDs and the other net's copper
    const fold = JSON.parse(readFileSync(`${EXAMPLES}teapot-spout.fkld`, "utf8"));
    const faces = flatFaces(fold);
    const gaps = gapGraph(fold, faces).gaps;
    const seen = new Set<string>();
    const leds = [];
    for (const g of gaps) {
      const l = ledOf(g.faceA, g.faceB);
      if (seen.has(`${l.a}_${l.b}`)) continue;
      seen.add(`${l.a}_${l.b}`);
      leds.push(l);
      if (leds.length >= 4) break;
    }
    const base: Circuit = { leds, battery: { face: 0 } };
    const plain = planRoutes(faces, gaps, base);
    expect(countOverLed(plain.traces, plain.pads)).toBe(0);
    const r = planRoutes(faces, gaps, { ...base, switches: [{ x: 41.7156, y: 41.7156 }] });
    expect(countOverLed(r.traces, r.pads)).toBe(0);
  });

  it("refuses a run too short to seat the part", () => {
    // short runs are not broken, tested on breakRuns since no bundled run is too short for the switch
    const run = { net: "pwr" as const, pts: [{ x: 0, y: 0 }, { x: 1, y: 0 }] };
    const tooBig = breakRuns([run], [{ x: 0.5, y: 0 }], 4, { before: 4, after: 4 });
    expect(tooBig.traces).toEqual([run]);
    expect(tooBig.placed).toEqual([]);
  });

  it("takes a switch and a resistor on the same circuit", () => {
    const { faces, gaps, base, plain, mid } = fixture(3);
    // switch goes on the longest PWR run other than the one the resistor breaks
    const runLen = (t: { pts: { x: number; y: number }[] }): number => {
      let s = 0;
      for (let i = 1; i < t.pts.length; i++) s += Math.hypot(t.pts[i]!.x - t.pts[i - 1]!.x, t.pts[i]!.y - t.pts[i - 1]!.y);
      return s;
    };
    const first = plain.traces.find((t) => t.net === "pwr")!;
    const other = plain.traces
      .filter((t) => t.net === "pwr" && t !== first)
      .sort((a, b) => runLen(b) - runLen(a))[0]!;
    const at = other.pts[Math.floor(other.pts.length / 2)]!;
    const r = planRoutes(faces, gaps, { ...base, resistors: [mid], switches: [at] });
    expect(r.resistors).toHaveLength(1);
    expect(r.switches).toHaveLength(1);
    // two switch lands plus one more run from the resistor break
    expect(r.traces.filter((t) => t.width !== undefined)).toHaveLength(2);
  });
});
