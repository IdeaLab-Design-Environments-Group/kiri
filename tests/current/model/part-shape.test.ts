import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  buildCopperCarrierExport,
  buildCopperSvgExport,
  partShape,
  resistorShape,
  switchShape,
} from "../../../src/model/copper-svg-export.js";
import { flatFaces, gapGraph, ledOf, type Circuit, type Vec2 } from "../../../src/model/electronics.js";
import { acrossRun, planRoutes, tapeWidthFor } from "../../../src/model/electronics-routing.js";
import {
  BAT_COIN_20,
  COMPONENTS,
  C_1206,
  R_1206,
  R_2010,
  SW_SPDT,
} from "../../../src/model/footprints.generated.js";
import { padNamed, padSize, terminals } from "../../../src/model/footprint.js";
import { LIBRARY } from "../../../src/model/library.js";
import { acrossPart, padAxis } from "../../../src/model/parts.js";
import type { ResistorShape } from "../../../src/model/copper-svg-export.js";

/** Two breaks, one slanted and one vertical, to catch rotation bugs */
const A: Vec2 = { x: 10, y: 20 };
const B: Vec2 = { x: 34, y: 27 };
const C: Vec2 = { x: 5, y: -3 };
const D: Vec2 = { x: 5, y: 9 };

/** Frozen partShape geometry for R_1206 and SPDT, re-recorded for FabLib parts (3mm centres) */
const BEFORE = {
  RES_AB: {"leads":[{"a":{"x":9.648000704000001,"y":19.064001872},"b":{"x":9.2000016,"y":20.5999988},"width":1.1999975999999999},{"a":{"x":34.7999984,"y":26.4000012},"b":{"x":34.351999295999995,"y":27.935998128},"width":1.1999975999999999}],"body":{"x":9.2000006,"y":22.82000136,"w":25.5999988,"h":1.35999728,"angle":16.26020470831196,"cx":22,"cy":23.5}},
  RES_CD: {"leads":[{"a":{"x":5.7999984,"y":-3.5999988},"b":{"x":4.2000016,"y":-3.5999988},"width":1.1999975999999999},{"a":{"x":5.7999984,"y":9.5999988},"b":{"x":4.2000016,"y":9.5999988},"width":1.1999975999999999}],"body":{"x":-1.2999994,"y":2.32000136,"w":12.5999988,"h":1.35999728,"angle":90,"cx":5,"cy":3}},
  SW_AB: {"leads":[{"a":{"x":15.115989768,"y":18.888002224},"b":{"x":16.267987464,"y":19.224001552},"width":0.999998},{"a":{"x":9.424001152,"y":19.832000336},"b":{"x":10.575998848,"y":20.167999664},"width":0.999998},{"a":{"x":13.715992567999999,"y":23.687992624},"b":{"x":14.867990263999998,"y":24.023991952},"width":0.999998}],"body":{"x":9.996000008,"y":18.128003744,"w":4.9999899999999995,"h":5.199989599999999,"angle":106.26020470831196,"cx":12.495995008,"cy":20.727998544000002},"holes":[{"c":{"x":11.055997888,"y":20.307999384000002},"r":0.4250055},{"c":{"x":13.935992127999999,"y":21.147997704},"r":0.4250055}]},
  SW_AB_FLIP: {"leads":[{"a":{"x":13.715992567999999,"y":23.687992624},"b":{"x":14.867990263999998,"y":24.023991952},"width":0.999998},{"a":{"x":9.424001152,"y":19.832000336},"b":{"x":10.575998848,"y":20.167999664},"width":0.999998},{"a":{"x":15.115989768,"y":18.888002224},"b":{"x":16.267987464,"y":19.224001552},"width":0.999998}],"body":{"x":9.996000008,"y":18.128003744,"w":4.9999899999999995,"h":5.199989599999999,"angle":-73.73979529168804,"cx":12.495995008,"cy":20.727998544000002},"holes":[{"c":{"x":11.055997888,"y":20.307999384000002},"r":0.4250055},{"c":{"x":13.935992127999999,"y":21.147997704},"r":0.4250055}]},
  SW_CD: {"leads":[{"a":{"x":7.499995,"y":1.5999907999999996},"b":{"x":7.499995,"y":2.7999883999999993},"width":0.999998},{"a":{"x":5,"y":-3.5999988},"b":{"x":5,"y":-2.4000012},"width":0.999998},{"a":{"x":2.5000050000000003,"y":1.5999907999999996},"b":{"x":2.5000050000000003,"y":2.7999883999999993},"width":0.999998}],"body":{"x":2.5000050000000003,"y":-3,"w":4.9999899999999995,"h":5.199989599999999,"angle":180,"cx":5,"cy":-0.4000052000000003},"holes":[{"c":{"x":5,"y":-1.9000022000000003},"r":0.4250055},{"c":{"x":5,"y":1.0999917999999997},"r":0.4250055}]},
};

const EXAMPLES = new URL("../../../public/examples/", import.meta.url).pathname;

/** house with one LED and its PWR run midpoint, as in resistor.test.ts */
function fixture() {
  const fold = JSON.parse(readFileSync(`${EXAMPLES}house.fkld`, "utf8"));
  const faces = flatFaces(fold);
  const gaps = gapGraph(fold, faces).gaps;
  const g = gaps[0]!;
  const base: Circuit = { leds: [ledOf(g.faceA, g.faceB)], battery: { face: 0 } };
  const r = planRoutes(faces, gaps, base);
  const pwr = r.traces.find((t) => t.net === "pwr")!;
  const mid = pwr.pts[Math.floor(pwr.pts.length / 2)]!;
  return { fold, traces: r.traces, tapeW: tapeWidthFor(faces), mid };
}

/** Shape without pad names, to compare against recorded geometry */
function geometry(sh: ResistorShape | null): unknown {
  if (!sh) return null;
  return { ...sh, leads: sh.leads.map(({ name: _name, ...rest }) => rest) };
}

describe("model/part-shape", () => {
  it("draws a 1206 resistor exactly as the hand-written resistorShape did", () => {
    expect(geometry(partShape(R_1206, A, B))).toEqual(BEFORE.RES_AB);
    expect(geometry(partShape(R_1206, C, D))).toEqual(BEFORE.RES_CD);
  });

  it("draws an SPDT exactly as the hand-written switchShape did, either way round", () => {
    expect(geometry(partShape(SW_SPDT, A, B))).toEqual(BEFORE.SW_AB);
    expect(geometry(partShape(SW_SPDT, A, B, true))).toEqual(BEFORE.SW_AB_FLIP);
    expect(geometry(partShape(SW_SPDT, C, D, false))).toEqual(BEFORE.SW_CD);
  });

  it("is the only implementation — resistorShape and switchShape now go through it", () => {
    expect(resistorShape(A, B)).toEqual(partShape(R_1206, A, B));
    expect(switchShape(A, B, true)).toEqual(partShape(SW_SPDT, A, B, true));
    expect(switchShape(C, D)).toEqual(partShape(SW_SPDT, C, D));
  });

  it("returns null for a break with no length, rather than a part of NaNs", () => {
    expect(partShape(R_1206, A, A)).toBeNull();
    expect(partShape(SW_SPDT, A, A, true)).toBeNull();
  });

  it("takes its dimensions from the part's own pads, not from the resistor's", () => {
    // R_2010 must draw larger across and shorter along than R_1206
    const big = partShape(R_2010, C, D)!;
    const small = partShape(R_1206, C, D)!;
    const pad2010 = padSize(padNamed(R_2010, "1"));
    expect(big.leads[0]!.width).toBeCloseTo(pad2010.w, 9);
    expect(big.body.h).toBeCloseTo(pad2010.h * 0.85, 9);
    expect(big.leads[0]!.width).not.toBeCloseTo(small.leads[0]!.width, 3);
    expect(big.body.h).not.toBeCloseTo(small.body.h, 3);
    // C_1206 shares the 1206 footprint and drawing
    expect(partShape(C_1206, C, D)).toEqual(small);
  });

  it("draws one contact per terminal, for every part in the library", () => {
    // every terminal must be drawn, rowShape draws only three contacts whatever the footprint has
    const wrong: string[] = [];
    for (const c of LIBRARY) {
      const want = terminals(c.footprint).length;
      const sh = partShape(c.footprint, A, B, false);
      if (!sh) continue; // a part with fewer than two terminals is not drawn on a break at all
      if (sh.leads.length !== want) wrong.push(`${c.id}: ${want} terminals, ${sh.leads.length} drawn`);
    }
    // two known exceptions, five-pin one-row parts whose second row acrossPart fabricates (parts.ts:184)
    expect(wrong).toEqual([
      "Conn_USB_microB_Socket_WurthElektronik_629105136821: 5 terminals, 3 drawn",
      "Conn_USB_miniB_Socket_CUIDevices_UJ2_MBH_1_SMT_TR: 5 terminals, 3 drawn",
    ]);
  });

  it("puts each contact where the footprint has that pad, and at that pad's own size", () => {
    // pin the contact mapping on TO_252, whose pads differ greatly in size
    const c = LIBRARY.find((x) => x.id === "TO_252")!;
    const g = acrossPart(c.footprint)!;
    const sh = partShape(c.footprint, C, D, false)!;
    const mid = (l: { a: Vec2; b: Vec2 }): Vec2 => ({ x: (l.a.x + l.b.x) / 2, y: (l.a.y + l.b.y) / 2 });
    const at = (name: string) => mid(sh.leads.find((l) => l.name === name)!);

    // C to D runs up the page, the common pad lands exactly on the break
    expect(at(g.names.common).x).toBeCloseTo(C.x, 9);
    expect(at(g.names.common).y).toBeCloseTo(C.y, 9);
    // live throw is rowSep along and pitch across, checked signed so a reflection fails
    const u = { x: (D.x - C.x) / 12, y: (D.y - C.y) / 12 };  // C->D is 12 long, straight up the page
    const p = acrossRun(u, false);
    const live = at(g.names.live);
    const d = { x: live.x - C.x, y: live.y - C.y };
    expect(d.x * u.x + d.y * u.y).toBeCloseTo(g.rowSep, 9);
    expect(d.x * p.x + d.y * p.y).toBeCloseTo(g.pitch, 9);

    // each contact at its own pad size in run axes, TO_252 is alongIsY (see padRunBox)
    const alongIsY = padAxis(c.footprint).alongIsY;
    const byName = new Map(terminals(c.footprint).map(([n, p]) => [n, padSize(p)]));
    for (const l of sh.leads) {
      const want = l.name === undefined ? undefined : byName.get(l.name);
      expect(want, `lead ${l.name} names no terminal of this footprint`).toBeDefined();
      expect(l.width, `lead ${l.name} across-run width`)
        .toBeCloseTo(alongIsY ? want!.h : want!.w, 9);
    }
    expect(new Set(sh.leads.map((l) => l.width)).size).toBeGreaterThan(1);
  });

  it("names every contact it draws after the pad it is, so the cut file can label them", () => {
    // USB-C and two-pin socket are on the switch path, the socket gets an invented third contact
    for (const id of ["Conn_USB_C_Socket_Molex_2171790001", "PinSocket_01x02_P2_54mm_Vertical_SMD"]) {
      const c = LIBRARY.find((x) => x.id === id)!;
      const sh = partShape(c.footprint, A, B, false)!;
      const names = sh.leads.map((l) => l.name).sort();
      expect(names).toEqual(terminals(c.footprint).map(([n]) => n).sort());
    }
  });

  it("takes its one-row/two-row dispatch from acrossPart, the rule the router cuts by", () => {
    // the drawing form must match the routing form from parts.ts for every library part
    for (const c of COMPONENTS) {
      const sh = partShape(c.footprint, C, D);
      if (!sh) continue;
      const across = acrossPart(c.footprint);
      // both forms draw every terminal, except one-row parts whose second row is fabricated (SW_SPDT)
      const ax = padAxis(c.footprint);
      const oneRow = new Set(terminals(c.footprint).map(([, p]) => ax.across(p).toFixed(6))).size === 1;
      const drawn = across && oneRow ? 3 : terminals(c.footprint).length;
      expect([c.id, sh.leads.length]).toEqual([c.id, drawn]);
      if (across) {
        // housing beside the pads, half a row separation off the near row
        expect(sh.body.h).toBeCloseTo(across.rowSep, 9);
        expect(sh.body.w).toBeCloseTo(2 * across.pitch, 9);
        expect(sh.body.cy).toBeCloseTo(C.y + across.rowSep / 2, 9);
      } else {
        // in-line form centred on the break, no pegs
        expect(sh.holes).toBeUndefined();
        expect(sh.body.cx).toBeCloseTo(5, 9);
        expect(sh.body.cy).toBeCloseTo(3, 9);
      }
    }
    // The two parts the rule is named for, spelled out.
    expect(acrossPart(SW_SPDT)).not.toBeNull();
    expect(partShape(SW_SPDT, C, D)!.holes).toHaveLength(2);
    expect(acrossPart(R_1206)).toBeNull();
    // coin cell has no pegs to reflect through, so it is in line
    expect(acrossPart(BAT_COIN_20)).toBeNull();
    // all three coin cell terminals drawn in line, lead count says nothing about the form
    expect(partShape(BAT_COIN_20, C, D)!.leads).toHaveLength(3);
  });

  it("draws every pin of a three-pin header, not just the two the rail reaches", () => {
    // unassigned pads still get a lead, or a 01x03 header loses its middle pin
    const fp = COMPONENTS.find((c) => c.id === "PinHeader_01x03_P2_54mm_Horizontal_SMD")!.footprint;
    const sh = partShape(fp, C, D)!;
    expect(sh.leads.map((l) => l.name).sort()).toEqual(["1", "2", "3"]);
    // outermost first, middle pin lands midway
    expect(sh.leads[1]!.name).toBe("2");
    const centre = (l: { a: Vec2; b: Vec2 }): Vec2 => ({
      x: (l.a.x + l.b.x) / 2, y: (l.a.y + l.b.y) / 2,
    });
    const [p1, p2, p3] = sh.leads.map(centre) as [Vec2, Vec2, Vec2];
    expect(p2.x).toBeCloseTo((p1.x + p3.x) / 2, 9);
    expect(p2.y).toBeCloseTo((p1.y + p3.y) / 2, 9);
  });

  it("keeps a pad the way round its own footprint has it", () => {
    // this header runs down y, so pad y extent lies along the rail
    const fp = COMPONENTS.find((c) => c.id === "PinHeader_01x03_P2_54mm_Horizontal_SMD")!.footprint;
    for (const l of partShape(fp, C, D)!.leads) {
      expect(l.swap).toBe(true);
      // width is the along-rail extent, the pad's height here
      expect(l.width).toBeCloseTo(padSize(padNamed(fp, l.name!)).h, 9);
    }
    // A 1206 runs along x, so it is the other way round and says nothing.
    for (const l of partShape(R_1206, C, D)!.leads) {
      expect(l.swap).toBeUndefined();
      expect(l.width).toBeCloseTo(padSize(padNamed(R_1206, l.name!)).w, 9);
    }
  });

  it("adds no pad smaller than the two the drawing already had", () => {
    // tripwire for padMinOf in electronics-modal.ts: middle leads must not be the smallest
    const smallest = (ls: { a: Vec2; b: Vec2; width: number }[]): number =>
      Math.min(...ls.map((l) => Math.min(l.width, Math.hypot(l.b.x - l.a.x, l.b.y - l.a.y))));
    for (const c of COMPONENTS) {
      if (acrossPart(c.footprint)) continue;
      const sh = partShape(c.footprint, C, D);
      if (!sh || sh.leads.length <= 2) continue;
      const outer = smallest([sh.leads[0]!, sh.leads[sh.leads.length - 1]!]);
      expect(smallest(sh.leads), `${c.id} has a middle pad smaller than its outermost two`)
        .toBeCloseTo(outer, 9);
    }
  });

  it("draws placed parts on both cut files without cutting them", () => {
    const { fold, traces, tapeW, mid } = fixture();
    const parts = [{ component: "R_2010", a: mid, b: { x: mid.x + 6, y: mid.y } }];

    const plainSvg = buildCopperSvgExport(fold, traces, tapeW);
    const withSvg = buildCopperSvgExport(fold, traces, tapeW, "kiri", [], undefined, undefined, [], [], parts);
    // export gains a parts layer
    expect(plainSvg.svg).not.toContain('<g id="parts">');
    expect(withSvg.svg).toContain('<g id="parts">');
    expect(withSvg.counts).toEqual(plainSvg.counts);
    // copper layers unchanged by the parts layer
    const copperOf = (svg: string): string => svg.split(/\n?  <g id="parts">|\n<\/svg>/)[0]!;
    expect(copperOf(withSvg.svg)).toBe(copperOf(plainSvg.svg));

    const plainCar = buildCopperCarrierExport(fold, traces, tapeW);
    const withCar = buildCopperCarrierExport(
      fold, traces, tapeW, "kiri", [], undefined, undefined, [], [], [], parts,
    );
    expect(plainCar.svg).not.toContain('<g id="annotation"');
    expect(withCar.svg).toContain('<g id="annotation"');
    expect(withCar.svg).toContain(plainCar.svg.replace(/\n<\/svg>\n$/, ""));
  });

  it("ignores a placed part whose component is not in the library", () => {
    const { fold, traces, tapeW, mid } = fixture();
    const parts = [{ component: "NOT_A_PART", a: mid, b: { x: mid.x + 6, y: mid.y } }];
    const out = buildCopperSvgExport(fold, traces, tapeW, "kiri", [], undefined, undefined, [], [], parts);
    expect(out.svg).toBe(buildCopperSvgExport(fold, traces, tapeW).svg);
  });
});
