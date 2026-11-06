/** Multi-net routing: each net joins its terminals and no two nets touch */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { flatFaces, gapGraph, ledOf, pointInFace, type Circuit, type Vec2 } from "../../../src/model/electronics.js";
import { DEFAULT_SHEET, minWebMm } from "../../../src/model/fold-strain.js";
import { planNets } from "../../../src/model/net-routing.js";
import { TAPE_MM, planRoutes, tapeWidthFor, type Trace2D } from "../../../src/model/electronics-routing.js";
import type { ResolvedNet } from "../../../src/model/netlist.js";

const EXAMPLES = new URL("../../../public/examples/", import.meta.url).pathname;
/** akde-hex before issue #67, cases naming it were measured on this geometry. */
const LEGACY_HEX = new URL("../sim/fixtures/akde-hex-legacy.fkld", import.meta.url).pathname;
/** Bundled example by name, or the legacy hex fixture for akde-hex-legacy.fkld. */
const examplePath = (name: string): string => (name === "akde-hex-legacy.fkld" ? LEGACY_HEX : `${EXAMPLES}${name}`);

function load(name: string) {
  const fold = JSON.parse(readFileSync(examplePath(name), "utf8"));
  const faces = flatFaces(fold);
  return { fold, faces, gaps: gapGraph(fold, faces).gaps, tapeW: tapeWidthFor(faces) };
}

/** Net with terminals at the centroids of the given faces */
function netOn(id: string, name: string, faces: { centroid: Vec2 }[], on: number[]): ResolvedNet {
  return {
    id,
    name,
    points: on.map((f, k) => ({ part: k, pad: String(k + 1), at: faces[f]!.centroid })),
  };
}

/** Closest centreline distance between different nets, catches touching runs a crossing test misses */
function nearestBetweenNets(traces: { net: string; pts: Vec2[] }[]): number {
  const ptSeg = (a: Vec2, b: Vec2, c: Vec2): number => {
    const dx = b.x - a.x, dy = b.y - a.y, L = dx * dx + dy * dy;
    const t = L ? Math.max(0, Math.min(1, ((c.x - a.x) * dx + (c.y - a.y) * dy) / L)) : 0;
    return Math.hypot(c.x - (a.x + t * dx), c.y - (a.y + t * dy));
  };
  // a crossing is distance zero, the four-projection minimum alone misses it (see net-routing.ts nearestOn)
  const crosses = (a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean => {
    const o = (p: Vec2, q: Vec2, r: Vec2): number =>
      (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
    return ((o(a, b, c) > 0) !== (o(a, b, d) > 0)) && ((o(c, d, a) > 0) !== (o(c, d, b) > 0));
  };
  const segSeg = (p: Vec2, q: Vec2, r: Vec2, s: Vec2): number =>
    crosses(p, q, r, s) ? 0 : Math.min(ptSeg(p, q, r), ptSeg(p, q, s), ptSeg(r, s, p), ptSeg(r, s, q));
  let min = Infinity;
  for (let i = 0; i < traces.length; i++) {
    for (let j = i + 1; j < traces.length; j++) {
      const a = traces[i]!, b = traces[j]!;
      if (a.net === b.net) continue;
      for (let p = 1; p < a.pts.length; p++) {
        for (let q = 1; q < b.pts.length; q++) {
          min = Math.min(min, segSeg(a.pts[p - 1]!, a.pts[p]!, b.pts[q - 1]!, b.pts[q]!));
        }
      }
    }
  }
  return min;
}

/** Closest distance from a run in `a` to a run in `b` */
function nearestAcross(a: { pts: Vec2[] }[], b: { pts: Vec2[] }[]): number {
  const ptSeg = (p: Vec2, q: Vec2, c: Vec2): number => {
    const dx = q.x - p.x, dy = q.y - p.y, L = dx * dx + dy * dy;
    const t = L ? Math.max(0, Math.min(1, ((c.x - p.x) * dx + (c.y - p.y) * dy) / L)) : 0;
    return Math.hypot(c.x - (p.x + t * dx), c.y - (p.y + t * dy));
  };
  let min = Infinity;
  for (const x of a) {
    for (const y of b) {
      for (let i = 1; i < x.pts.length; i++) {
        for (let j = 1; j < y.pts.length; j++) {
          const [p, q, r, t] = [x.pts[i - 1]!, x.pts[i]!, y.pts[j - 1]!, y.pts[j]!];
          min = Math.min(min, ptSeg(p, q, r), ptSeg(p, q, t), ptSeg(r, t, p), ptSeg(r, t, q));
        }
      }
    }
  }
  return min;
}

describe("model/net-routing", () => {
  it("routes nothing when there is nothing to route", () => {
    const { faces, gaps, tapeW } = load("house.fkld");
    expect(planNets([], faces, gaps, tapeW)).toEqual({ nets: [], traces: [], orders: 0 });
  });

  it("joins a net's terminals, and tags every run with that net's id", () => {
    const { faces, gaps, tapeW } = load("house.fkld");
    const r = planNets([netOn("n1", "PWR", faces, [0, 4, 8])], faces, gaps, tapeW);
    expect(r.nets).toHaveLength(1);
    expect(r.nets[0]!.stranded).toEqual([]);
    // three terminals give two runs, all on the net's id
    expect(r.traces).toHaveLength(2);
    expect(new Set(r.traces.map((t) => t.net))).toEqual(new Set(["n1"]));
    // every run has nonzero length
    for (const t of r.traces) {
      expect(t.pts.length).toBeGreaterThanOrEqual(2);
      let len = 0;
      for (let i = 1; i < t.pts.length; i++) {
        len += Math.hypot(t.pts[i]!.x - t.pts[i - 1]!.x, t.pts[i]!.y - t.pts[i - 1]!.y);
      }
      expect(len).toBeGreaterThan(0);
    }
  });

  it("narrows a leg onto a pad's own width, but not onto one that never said its size", () => {
    // a leg's ends narrow to the NetPoint padWidth, its middle and unsized ends stay tape width
    const { faces, gaps, tapeW } = load("house.fkld");
    const narrow = tapeW * 0.2;
    const withWidth: ResolvedNet = {
      id: "n1", name: "PWR",
      points: [
        { part: 0, pad: "1", at: faces[0]!.centroid, padWidth: narrow },
        { part: 1, pad: "1", at: faces[4]!.centroid }, // no padWidth: an ordinary pad
      ],
    };
    const r = planNets([withWidth], faces, gaps, tapeW);
    expect(r.nets[0]!.stranded).toEqual([]);
    expect(r.traces).toHaveLength(1);
    const t = r.traces[0]!;
    // the face 0 end narrows, the far end stays full tape
    const nearFace0 = (p: Vec2): boolean =>
      Math.hypot(p.x - faces[0]!.centroid.x, p.y - faces[0]!.centroid.y) < 1e-6;
    const widths = t.widths;
    expect(widths).toBeDefined();
    expect(widths![0]).toBeCloseTo(nearFace0(t.pts[0]!) ? narrow : tapeW, 9);
    expect(widths![widths!.length - 1]!).toBeCloseTo(
      nearFace0(t.pts[t.pts.length - 1]!) ? narrow : tapeW, 9,
    );
    // only the two ends narrow
    for (let i = 1; i < widths!.length - 1; i++) expect(widths![i]).toBeCloseTo(tapeW, 9);
  });

  it("leaves a leg between two ordinary pads with no widths array at all", () => {
    // no padWidth on either end means no widths field at all
    const { faces, gaps, tapeW } = load("house.fkld");
    const r = planNets([netOn("n1", "PWR", faces, [0, 4])], faces, gaps, tapeW);
    expect(r.traces).toHaveLength(1);
    expect(r.traces[0]!.widths).toBeUndefined();
  });

  describe("the no-overlap condition", () => {
    it("keeps three nets off each other on a real pattern", () => {
      // three nets with interleaved terminals
      const { faces, gaps, tapeW } = load("house.fkld");
      const nets = [
        netOn("a", "PWR", faces, [0, 3, 6]),
        netOn("b", "GND", faces, [1, 4, 7]),
        netOn("c", "SIG", faces, [2, 5, 8]),
      ];
      const r = planNets(nets, faces, gaps, tapeW);
      // one tape width apart means the strips just touch
      expect(nearestBetweenNets(r.traces)).toBeGreaterThanOrEqual(tapeW);
    });

    it("keeps them off each other on the crowded patterns too", () => {
      // house is small enough that a router could get lucky. These are not.
      for (const name of ["church.fkld", "puffin.fkld", "akde-hex.fkld"]) {
        const { faces, gaps, tapeW } = load(name);
        const pick = (o: number): number[] =>
          [0, 1, 2, 3].map((k) => (o + k * 4) % faces.length);
        const r = planNets(
          [
            netOn("a", "PWR", faces, pick(0)),
            netOn("b", "GND", faces, pick(1)),
            netOn("c", "SIG", faces, pick(2)),
          ],
          faces,
          gaps,
          tapeW,
        );
        expect(nearestBetweenNets(r.traces), `${name} net-to-net clearance`).toBeGreaterThanOrEqual(tapeW);
      }
    });

    it("strands a terminal rather than overlapping another net to reach it", () => {
      // crowded pattern so some pads cannot be reached, single-sided tape has no vias
      const { faces, gaps, tapeW } = load("house.fkld");
      const nets = [0, 1, 2].map((n) => ({
        id: `n${n}`,
        name: `N${n}`,
        points: [0, 1, 2].map((m) => ({
          part: m,
          pad: "1",
          at: faces[(n + m * 3) % faces.length]!.centroid,
        })),
      }));
      const r = planNets(nets, faces, gaps, tapeW);

      // whatever was laid is clear
      expect(nearestBetweenNets(r.traces)).toBeGreaterThanOrEqual(tapeW);
      // something got stranded and was reported
      const stranded = r.nets.reduce((n, x) => n + x.stranded.length, 0);
      expect(stranded).toBeGreaterThan(0);
      const told = r.nets.find((n) => n.stranded.length)!;
      expect(told.why).toMatch(/could not be reached/);
      expect(told.why).toMatch(/single-sided/);
      // the other connections still routed
      expect(r.traces.length).toBeGreaterThan(0);
    });

    it("measures the gap between collinear runs at their facing ends, whichever way each points", () => {
      // collinear legs facing each other: the parallel case must compare the facing ends
      const { faces, gaps, tapeW } = load("house.fkld");
      const f = faces.findIndex((_, i) =>
        [-2.6, 2.6].every((k) =>
          pointInFace(faces, { x: faces[i]!.centroid.x + k * tapeW, y: faces[i]!.centroid.y }) === i));
      expect(f).toBeGreaterThanOrEqual(0);
      const { x, y } = faces[f]!.centroid;
      const net = (id: string, pts: Vec2[]): ResolvedNet =>
        ({ id, name: id.toUpperCase(), points: pts.map((at, k) => ({ part: k, pad: "1", at })) });
      for (const g of [0.3, 0.6, 0.9]) {
        const aFar = { x: x - 2.5 * tapeW, y }, aNear = { x: x - (g * tapeW) / 2, y };
        const bNear = { x: x + (g * tapeW) / 2, y }, bFar = { x: x + 2.5 * tapeW, y };
        for (const [a, b] of [
          [[aFar, aNear], [bFar, bNear]],
          [[aNear, aFar], [bNear, bFar]],
          [[aFar, aNear], [bNear, bFar]],
          [[aNear, aFar], [bFar, bNear]],
        ] as [Vec2[], Vec2[]][]) {
          const r = planNets([net("a", a), net("b", b)], faces, gaps, tapeW);
          // too close for both, one must be reported
          expect(r.nets.reduce((n, x) => n + x.stranded.length, 0), `gap ${g}`).toBeGreaterThan(0);
          expect(nearestBetweenNets(r.traces), `gap ${g}`).toBeGreaterThanOrEqual(tapeW);
        }
        // same gate against immovable copper, in either point order
        const wall = [bFar, bNear];
        for (const w of [wall, [...wall].reverse()]) {
          const r = planNets([net("a", [aFar, aNear])], faces, gaps, tapeW, [w]);
          expect(r.nets[0]!.stranded, `gap ${g} against a wall`).toEqual([1]);
        }
      }
    });
  });

  it("reaches most of the netlist, not merely a clear part of it", () => {
    // pinned connections per example, check crossings before raising one
    for (const [name, want] of [
      ["house.fkld", 7],
      ["church.fkld", 5],
      ["akde-hex.fkld", 7],
    ] as [string, number][]) {
      const { faces, gaps, tapeW } = load(name);
      const nets = [0, 1, 2].map((n) => ({
        id: `n${n}`,
        name: `N${n}`,
        points: [0, 1, 2].map((m) => ({
          part: m,
          pad: "1",
          at: faces[(n + m * 3) % faces.length]!.centroid,
        })),
      }));
      const r = planNets(nets, faces, gaps, tapeW);
      const reached = 9 - r.nets.reduce((a, x) => a + x.stranded.length, 0);
      expect(reached, `${name} terminals reached`).toBeGreaterThanOrEqual(want);
      // nearestBetweenNets returns 0 for a crossing, so a short now fails this
      expect(nearestBetweenNets(r.traces), `${name} clearance`).toBeGreaterThanOrEqual(tapeW);
      expect(nearestBetweenNets(r.traces), `${name} has a net-to-net crossing`).toBeGreaterThan(0);
    }
  });

  it("lays the copper it can and reports only the terminals it could not reach", () => {
    // partial result: reached pads are kept
    const { faces, gaps, tapeW } = load("house.fkld");
    const off: ResolvedNet = {
      id: "n",
      name: "SIG",
      points: [
        { part: 0, pad: "1", at: faces[0]!.centroid },
        { part: 1, pad: "1", at: faces[1]!.centroid },
        { part: 2, pad: "1", at: { x: -1e6, y: -1e6 } }, // nowhere near the material
      ],
    };
    const r = planNets([off], faces, gaps, tapeW);
    expect(r.nets[0]!.stranded).toEqual([2]);
    expect(r.traces.length).toBeGreaterThan(0); // the reachable pair still got their copper
  });

  it("bends a leg out of a pad whose own neighbouring pin is in the way, whichever end the tree starts at", () => {
    // leaving pad 1 crosses pad 2, so every hop needs the bend
    const fold = JSON.parse(readFileSync(`${EXAMPLES}house.fkld`, "utf8"));
    const faces = flatFaces(fold);
    const gaps = gapGraph(fold, faces).gaps;
    for (const [pa, pb] of [["1", "1"], ["1", "2"], ["2", "1"], ["2", "2"]]) {
      for (const order of [[0, 1], [1, 0]]) {
        const ends = [{ part: 0, pad: pa! }, { part: 1, pad: pb! }];
        const r = planRoutes(faces, gaps, {
          leds: [], battery: null,
          parts: [
            { component: "C_1206", x: faces[6]!.centroid.x, y: faces[6]!.centroid.y, free: true, rot: 0 },
            { component: "C_1206", x: faces[14]!.centroid.x, y: faces[14]!.centroid.y, free: true, rot: 0 },
          ],
          nets: [{ id: "n1", name: "N1" }],
          terminals: order.map((k) => ({ ...ends[k]!, net: "n1" })),
        });
        expect(r.nets[0]!.stranded, `pads ${pa}->${pb}, order ${order}`).toEqual([]);
      }
    }
  });

  it("steps a leg sideways off its pad when the first hop is too long for a mid-way bend to clear the pin", () => {
    // pads in line with a far corridor node: a ten degree bend is not enough, legacy akde-hex geometry (#67)
    const { faces, gaps } = load("akde-hex-legacy.fkld");
    const at = (f: number) => ({ x: faces[f]!.centroid.x, y: faces[f]!.centroid.y });
    for (const rot of [0, 90, 180, 270]) {
      const r = planRoutes(faces, gaps, {
        leds: [], battery: null,
        parts: [
          { component: "C_1206", ...at(0), free: true, rot },
          { component: "C_1206", ...at(21), free: true, rot },
        ],
        nets: [{ id: "pwr", name: "PWR" }, { id: "gnd", name: "GND" }],
        terminals: [
          { part: 0, pad: "1", net: "pwr" }, { part: 1, pad: "1", net: "pwr" },
          { part: 0, pad: "2", net: "gnd" }, { part: 1, pad: "2", net: "gnd" },
        ],
      });
      expect(r.nets.map((n) => n.stranded), `rot ${rot}`).toEqual([[], []]);
      expect(nearestBetweenNets(r.traces), `rot ${rot}`).toBeGreaterThan(0);
    }
  });

  it("refuses to land on a pad that another part on another net has stacked on top of it", () => {
    // coincident pads on different nets are a short, the allowance is only for twin pads of one part
    const fold = JSON.parse(readFileSync(`${EXAMPLES}house.fkld`, "utf8"));
    const faces = flatFaces(fold);
    const gaps = gapGraph(fold, faces).gaps;
    const tapeW = tapeWidthFor(faces);
    const on = (f: number) => ({ component: "C_1206", x: faces[f]!.centroid.x, y: faces[f]!.centroid.y, free: true, rot: 0 });
    const r = planRoutes(faces, gaps, {
      leds: [], battery: null,
      parts: [on(6), on(6), on(7), on(4)],
      nets: [{ id: "n1", name: "N1" }, { id: "n2", name: "N2" }],
      terminals: [
        { part: 0, pad: "1", net: "n1" }, { part: 2, pad: "1", net: "n1" },
        { part: 1, pad: "1", net: "n2" }, { part: 3, pad: "1", net: "n2" },
      ],
    });
    for (const n of r.nets) expect(n.stranded, n.name).not.toEqual([]);
    expect(nearestBetweenNets(r.nets.flatMap((n) => n.traces))).toBeGreaterThanOrEqual(tapeW);
  });

  it("reports a terminal stranded when the only terminal it was joined through is stranded", () => {
    // p1 and p2 inside a copper ring: p2 joined only to p1 is still cut off and must be reported
    const { faces, gaps, tapeW } = load("house.fkld");
    const p0 = faces[6]!.centroid, p1 = faces[7]!.centroid;
    const L = Math.hypot(p1.x - p0.x, p1.y - p0.y);
    const p2 = { x: p1.x + ((p1.x - p0.x) / L) * tapeW * 1.5, y: p1.y + ((p1.y - p0.y) / L) * tapeW * 1.5 };
    expect(pointInFace(faces, p2)).toBe(7);
    const cx = (p1.x + p2.x) / 2, cy = (p1.y + p2.y) / 2;
    const ring = Array.from({ length: 25 }, (_, k) => ({
      x: cx + Math.cos((k / 24) * 2 * Math.PI) * tapeW * 4,
      y: cy + Math.sin((k / 24) * 2 * Math.PI) * tapeW * 4,
    }));
    const net: ResolvedNet = { id: "n", name: "N", points: [p0, p1, p2].map((at, k) => ({ part: k, pad: "1", at })) };
    const r = planNets([net], faces, gaps, tapeW, [ring]);
    expect([...r.nets[0]!.stranded].sort()).toEqual([1, 2]);
    expect(r.nets[0]!.ratsnest).toHaveLength(2);
    // blocked by immovable copper, so no net is named
    expect(r.nets[0]!.why).not.toMatch(/another net/);
    expect(r.nets[0]!.why).toMatch(/other copper or a pad/);
  });

  it("never moves a terminal onto the material to make it reachable", () => {
    // off-tile pad is reported
    const { faces, gaps, tapeW } = load("house.fkld");
    const at = { x: -1e6, y: -1e6 };
    const r = planNets(
      [{ id: "n", name: "SIG", points: [{ part: 0, pad: "1", at }, { part: 1, pad: "1", at: faces[0]!.centroid }] }],
      faces,
      gaps,
      tapeW,
    );
    for (const t of r.traces) for (const p of t.pts) expect(Math.hypot(p.x - at.x, p.y - at.y)).toBeGreaterThan(1);
  });

  describe("copper on the material, edges and all", () => {
    // a leg along an outer edge can hang half its width off the sheet
    const { faces, gaps, tapeW } = load("house.fkld");
    const onSheet = (p: Vec2): boolean => pointInFace(faces, p) >= 0;
    /** Two pads `apart` tape widths apart along an outer edge, 0.2 tape inside it */
    const alongEdge = (apart: number): Vec2[] => {
      for (const f of faces) {
        for (let k = 0; k < f.poly.length; k++) {
          const a = f.poly[k]!, b = f.poly[(k + 1) % f.poly.length]!;
          const L = Math.hypot(b.x - a.x, b.y - a.y);
          if (L < (apart + 2) * tapeW) continue;
          const ux = (b.x - a.x) / L, uy = (b.y - a.y) / L;
          // Inward is whichever side of the edge the centroid is on.
          const s = Math.sign((f.centroid.x - a.x) * -uy + (f.centroid.y - a.y) * ux);
          const at = (t: number, off: number): Vec2 =>
            ({ x: a.x + ux * t - uy * s * off, y: a.y + uy * t + ux * s * off });
          if (onSheet(at(L / 2, -0.4 * tapeW))) continue; // a hinge, with material beyond it
          return [at(L / 2 - (apart / 2) * tapeW, 0.2 * tapeW), at(L / 2 + (apart / 2) * tapeW, 0.2 * tapeW)];
        }
      }
      throw new Error("house has no outer edge long enough for this fixture");
    };
    const plan = (pts: Vec2[]) =>
      planNets([{ id: "n", name: "SIG", points: pts.map((at, k) => ({ part: k, pad: "1", at })) }], faces, gaps, tapeW);
    const allOnSheet = (traces: Trace2D[]): void => {
      for (const t of traces) {
        for (let k = 1; k < t.pts.length; k++) {
          const a = t.pts[k - 1]!, b = t.pts[k]!;
          const w = Math.max(t.widths?.[k - 1] ?? tapeW, t.widths?.[k] ?? tapeW) * 0.98;
          const L = Math.hypot(b.x - a.x, b.y - a.y) || 1;
          const nx = (-(b.y - a.y) / L) * (w / 2), ny = ((b.x - a.x) / L) * (w / 2);
          for (let i = 0; i <= 20; i++) {
            const m = { x: a.x + ((b.x - a.x) * i) / 20, y: a.y + ((b.y - a.y) * i) / 20 };
            for (const p of [m, { x: m.x + nx, y: m.y + ny }, { x: m.x - nx, y: m.y - ny }]) {
              expect(onSheet(p), `copper over air at ${JSON.stringify(p)}`).toBe(true);
            }
          }
        }
      }
    };

    it("bends a leg in off the edge when it can", () => {
      const r = plan(alongEdge(2));
      allOnSheet(r.traces);
      expect(r.nets[0]!.stranded).toEqual([]);
      expect(r.traces[0]!.pts.length, "the straight leg was laid, and it is the one over air").toBeGreaterThan(2);
    });

    it("strands a leg that can only run over air, and says the edge is why", () => {
      // sliver narrower than the tape, no leg can stay on it
      const W = 0.9 * tapeW;
      const poly = [{ x: 0, y: 0 }, { x: 20 * tapeW, y: 0 }, { x: 20 * tapeW, y: W }, { x: 0, y: W }];
      const sliver = [{ verts: [0, 1, 2, 3], poly, centroid: { x: 10 * tapeW, y: W / 2 } }];
      const r = planNets([{ id: "n", name: "SIG", points: [
        { part: 0, pad: "1", at: { x: 7 * tapeW, y: W / 2 } }, { part: 1, pad: "1", at: { x: 13 * tapeW, y: W / 2 } },
      ] }], sliver, [], tapeW);
      expect(r.traces).toEqual([]);
      expect(r.nets[0]!.stranded).toEqual([1]);
      expect(r.nets[0]!.why).toMatch(/edge of the material/);
    });
  });

  it("reports a part whose pads lie across a fold, and only that part", () => {
    // a SOT-23 stood on a hinge puts two pads on the fold line, which must be reported
    const { faces, gaps } = load("church.fkld");
    const len = (g: (typeof gaps)[number]) => Math.hypot(g.ends[1].x - g.ends[0].x, g.ends[1].y - g.ends[0].y);
    const g = [...gaps].sort((x, y) => len(y) - len(x))[0]!;
    const [p, q] = g.ends;
    const rot = ((Math.atan2(q.x - p.x, -(q.y - p.y)) * 180) / Math.PI + 360) % 360;
    const far = faces.findIndex((_, i) => i !== g.faceA && i !== g.faceB);
    const r = planRoutes(faces, gaps, {
      leds: [], battery: null,
      parts: [
        { component: "SOT_23_3", x: (p.x + q.x) / 2, y: (p.y + q.y) / 2, free: true, rot },
        { component: "SOT_23_3", x: faces[far]!.centroid.x, y: faces[far]!.centroid.y, free: true, rot: 0 },
      ],
      nets: [{ id: "a", name: "A" }, { id: "b", name: "B" }],
      terminals: [
        { part: 0, pad: "1", net: "a" }, { part: 1, pad: "1", net: "a" },
        { part: 0, pad: "2", net: "b" }, { part: 1, pad: "2", net: "b" },
      ],
    });
    const folds = r.netFaults.filter((f) => f.kind === "pad-on-fold");
    expect(folds.map((f) => f.part)).toEqual([0]);
    expect(folds[0]!.why).toMatch(/fold/);
  });

  it("says a terminal off the material is off it, not behind another net", () => {
    // lone net: the message must not mention another net
    const { faces, gaps, tapeW } = load("house.fkld");
    const r = planNets(
      [{ id: "n", name: "SIG", points: [{ part: 0, pad: "1", at: { x: -1e6, y: -1e6 } }, { part: 1, pad: "1", at: faces[0]!.centroid }] }],
      faces,
      gaps,
      tapeW,
    );
    expect(r.nets[0]!.stranded).toEqual([0]);
    expect(r.nets[0]!.why).toMatch(/off the material/);
    expect(r.nets[0]!.why).not.toMatch(/another net/);
  });

  it("routes the same circuit the same way however the nets were declared", () => {
    // canonical net order so the plan does not depend on insertion order, five sizes to defeat the order search
    const { faces, gaps, tapeW } = load("house.fkld");
    const sizes: [string, number][] = [["a", 4], ["b", 3], ["c", 3], ["d", 2], ["e", 2]];
    const nets = sizes.map(([id, n], k) => ({
      id,
      name: id.toUpperCase(),
      points: Array.from({ length: n }, (_, m) => ({
        part: m,
        pad: "1",
        at: faces[(k + m * 5) % faces.length]!.centroid,
      })),
    }));
    const plan = (order: typeof nets): string =>
      sizes
        .map(([id]) => JSON.stringify(planNets(order, faces, gaps, tapeW).nets.find((n) => n.id === id)!.traces))
        .join("|");
    expect(plan([...nets].reverse())).toBe(plan(nets));
    expect(plan([nets[2]!, nets[0]!, nets[4]!, nets[1]!, nets[3]!])).toBe(plan(nets));
  });

  describe("declaration order, where the hardest-first sort cannot tell two nets apart", () => {
    const { faces, gaps, tapeW } = load("house.fkld");
    const netsOn = (on: number[][]): ResolvedNet[] =>
      on.map((fs, k) => ({
        id: `n${k}`,
        name: `N${k}`,
        points: fs.map((f, m) => ({ part: k * 10 + m, pad: "1", at: faces[f]!.centroid })),
      }));
    const plan = (nets: ResolvedNet[]): string =>
      JSON.stringify(planNets(nets, faces, gaps, tapeW).nets.map((n) => [n.id, n.traces, n.stranded]).sort());

    it("orders two nets of the same size and span by id", () => {
      // equal spans must not fall back to declaration order
      const nets = netsOn([[1, 0], [0, 1], [8, 13], [12, 4, 2]]);
      expect(plan([...nets].reverse())).toBe(plan(nets));
    });

    it("picks the rip-up victim by the canonical order", () => {
      // equal losses must not be split by declaration index
      const nets = netsOn([[8, 1], [12, 3], [14, 13, 0]]);
      expect(plan([...nets].reverse())).toBe(plan(nets));
    });
  });

  it("routes a declared netlist through planRoutes, clear of the bus it shares the sheet with", () => {
    // bus is laid first and passed to the nets as an obstacle, since its parts are pinned
    const fold = JSON.parse(readFileSync(`${EXAMPLES}house.fkld`, "utf8"));
    const faces = flatFaces(fold);
    const gaps = gapGraph(fold, faces).gaps;
    const tapeW = tapeWidthFor(faces);
    const led = ledOf(gaps[0]!.faceA, gaps[0]!.faceB);

    const bus: Circuit = { leds: [led], battery: { face: 0 } };
    const withNets: Circuit = {
      ...bus,
      parts: [
        { component: "R_1206", x: faces[5]!.centroid.x, y: faces[5]!.centroid.y },
        { component: "C_1206", x: faces[9]!.centroid.x, y: faces[9]!.centroid.y },
      ],
      nets: [{ id: "s", name: "SIG" }],
      terminals: [
        { part: 0, pad: "1", net: "s" },
        { part: 1, pad: "1", net: "s" },
      ],
    };

    const plain = planRoutes(faces, gaps, bus);
    const r = planRoutes(faces, gaps, withNets);
    expect(plain.nets).toEqual([]); // a circuit with no nets pays nothing for the netlist path
    expect(plain.netFaults).toEqual([]);

    // The netlist was routed, and reported.
    expect(r.nets.map((n) => n.name)).toEqual(["SIG"]);
    expect(r.netFaults).toEqual([]);
    expect(r.traces.length).toBeGreaterThan(plain.traces.length);

    // net runs keep a tape width off bus runs and other nets, bus PWR/GND may pinch near LED legs
    // passes even without the bus as an obstacle here, manual-override.test.ts covers the mechanism
    const busKeys = new Set(plain.traces.map((t) => t.net));
    const netRuns = r.traces.filter((t) => !busKeys.has(t.net));
    const others = r.traces.filter((t) => busKeys.has(t.net));
    expect(netRuns.length).toBeGreaterThan(0);
    expect(others.length).toBeGreaterThan(0);
    expect(nearestBetweenNets(netRuns)).toBeGreaterThanOrEqual(tapeW);
    expect(nearestAcross(netRuns, others), "netlist against bus").toBeGreaterThanOrEqual(tapeW);
  });

  describe("tapping the bus rail", () => {
    /** house with battery, one hinge LED, and a part on face `on` with pad 1 on net `id` */
    function tapped(id: string, on = 9): { plain: ReturnType<typeof planRoutes>; r: ReturnType<typeof planRoutes>; bus: Trace2D[]; tapeW: number } {
      const fold = JSON.parse(readFileSync(`${EXAMPLES}house.fkld`, "utf8"));
      const faces = flatFaces(fold);
      const gaps = gapGraph(fold, faces).gaps;
      const led = ledOf(gaps[0]!.faceA, gaps[0]!.faceB);
      const bus: Circuit = { leds: [led], battery: { face: 0 } };
      const r = planRoutes(faces, gaps, {
        ...bus,
        parts: [{ component: "R_1206", x: faces[on]!.centroid.x, y: faces[on]!.centroid.y }],
        nets: [{ id: "pwr", name: "PWR" }, { id: "gnd", name: "GND" }],
        terminals: [{ part: 0, pad: "1", net: id }],
      });
      // bus as laid in this plan, since seating the part can break a run, net runs come from `nets`
      const netted = new Set(r.nets.flatMap((n) => n.traces));
      return { plain: planRoutes(faces, gaps, bus), r, bus: r.traces.filter((t) => !netted.has(t)), tapeW: tapeWidthFor(faces) };
    }

    it("wires a lone pad on PWR to the rail instead of calling it a fault", () => {
      // a single PWR pad was reported single-terminal-net while the sidebar showed PWR as wired
      const { r } = tapped("pwr");
      expect(r.netFaults.map((f) => f.net)).not.toContain("pwr");
      const pwr = r.nets.find((n) => n.id === "pwr")!;
      expect(pwr.railTap).toBe("laid");
      expect(pwr.stranded).toEqual([]);
      expect(pwr.traces.length).toBe(1); // one pad, so the tap leg is the whole of this net's copper
    });

    it("lands the tap ON the rail, not near it", () => {
      // the tap must reach the rail, so the net's own rail is excluded from the clearance gate
      const { r, bus, tapeW } = tapped("pwr");
      const rail = bus.filter((t) => t.net === "pwr");
      const tap = r.nets.find((n) => n.id === "pwr")!.traces;
      expect(nearestAcross(tap, rail)).toBeLessThan(tapeW * 1e-6);
    });

    it("keeps a tap clear of the other rail", () => {
      // PWR may touch PWR but not GND
      const { r, bus, tapeW } = tapped("pwr");
      const gnd = bus.filter((t) => t.net === "gnd");
      const tap = r.nets.find((n) => n.id === "pwr")!.traces;
      expect(tap.length).toBeGreaterThan(0);
      expect(nearestAcross(tap, gnd), "PWR tap against the GND rail").toBeGreaterThanOrEqual(tapeW);
    });

    it("reports a tap it cannot lay clear rather than laying it across the other rail", () => {
      // face 9 on GND has no room for a third strip, so it must strand; 8 of 24 face/rail pairs still fail at 1.5mm
      const { r, bus, tapeW } = tapped("gnd", 9);
      const gnd = r.nets.find((n) => n.id === "gnd")!;
      expect(gnd.railTap).toBe("failed");
      expect(gnd.traces).toEqual([]);
      expect(gnd.why, "and says what to do about it").toMatch(/rail/);
      expect(nearestAcross(gnd.traces, bus.filter((t) => t.net === "pwr")))
        .toBeGreaterThanOrEqual(tapeW); // vacuous, nothing was laid
    });

    it("leaves a net with no rail of its own exactly as it was", () => {
      // only the two bus ids get a tap, a single pad on a user net is still a fault
      const fold = JSON.parse(readFileSync(`${EXAMPLES}house.fkld`, "utf8"));
      const faces = flatFaces(fold);
      const gaps = gapGraph(fold, faces).gaps;
      const led = ledOf(gaps[0]!.faceA, gaps[0]!.faceB);
      const r = planRoutes(faces, gaps, {
        leds: [led],
        battery: { face: 0 },
        parts: [{ component: "R_1206", x: faces[5]!.centroid.x, y: faces[5]!.centroid.y }],
        nets: [{ id: "s", name: "SIG" }],
        terminals: [{ part: 0, pad: "1", net: "s" }],
      });
      expect(r.netFaults.map((f) => f.kind)).toContain("single-terminal-net");
      expect(r.nets.map((n) => n.id)).not.toContain("s");
    });

    it("does not tap a rail that is not there", () => {
      // planNets alone has no rail to tap
      const { faces, gaps, tapeW } = load("house.fkld");
      const r = planNets([netOn("pwr", "PWR", faces, [0, 4])], faces, gaps, tapeW);
      expect(r.nets[0]!.railTap).toBe("none");
    });
  });

  it("reports a malformed netlist through planRoutes rather than dropping it", () => {
    // net faults must reach the app
    const fold = JSON.parse(readFileSync(`${EXAMPLES}house.fkld`, "utf8"));
    const faces = flatFaces(fold);
    const gaps = gapGraph(fold, faces).gaps;
    // with an LED, so the normal routing path returns the faults too
    const led = ledOf(gaps[0]!.faceA, gaps[0]!.faceB);
    const bad = {
      parts: [{ component: "R_1206", x: faces[5]!.centroid.x, y: faces[5]!.centroid.y }],
      nets: [{ id: "s", name: "SIG" }],
      terminals: [{ part: 0, pad: "nope", net: "s" }],
    };
    const withLed = planRoutes(faces, gaps, { leds: [led], battery: { face: 0 }, ...bad });
    expect(withLed.netFaults.some((f) => f.kind === "no-such-pad"), "with an LED").toBe(true);
    const noLed = planRoutes(faces, gaps, { leds: [], battery: { face: 0 }, ...bad });
    expect(noLed.netFaults.some((f) => f.kind === "no-such-pad"), "with no LED").toBe(true);
  });

  it("plans the same routes twice for the same input", () => {
    // preview and cut file plan separately, so routing must be deterministic
    const { faces, gaps, tapeW } = load("church.fkld");
    const nets = [netOn("a", "PWR", faces, [0, 5, 9]), netOn("b", "GND", faces, [1, 6, 10])];
    const one = planNets(nets, faces, gaps, tapeW);
    const two = planNets(nets, faces, gaps, tapeW);
    expect(JSON.stringify(two.traces)).toBe(JSON.stringify(one.traces));
  });

  describe("how far apart the sheet makes them stay", () => {
    it("holds nets further apart on a sheet too thin to weed at a tape width, and pays for it", () => {
      // clearance is the larger of a tape width and the web the substrate needs (2.8 tapes on 0.05mm film)
      // legacy akde-hex (#67) since house never comes within 2.8 tapes
      const { faces, gaps, tapeW } = load("akde-hex-legacy.fkld");
      const nets = [0, 1, 2, 3].map((n) => ({
        id: `n${n}`,
        name: `N${n}`,
        points: [0, 1, 2].map((m) => ({
          part: m,
          pad: "1",
          at: faces[(n + m * 3) % faces.length]!.centroid,
        })),
      }));
      const thin = { ...DEFAULT_SHEET, substrateMm: 0.05 };
      const want = (minWebMm(thin) * tapeW) / TAPE_MM;
      expect(want, "the thin sheet did not ask for more than the tape").toBeGreaterThan(tapeW);

      const ordinary = planNets(nets, faces, gaps, tapeW);
      const filmy = planNets(nets, faces, gaps, tapeW, [], thin);
      const stranded = (r: { nets: { stranded: number[] }[] }): number =>
        r.nets.reduce((a, x) => a + x.stranded.length, 0);

      // Each is laid to its own rule...
      expect(nearestBetweenNets(ordinary.traces)).toBeGreaterThanOrEqual(tapeW);
      expect(nearestBetweenNets(filmy.traces)).toBeGreaterThanOrEqual(want);
      // the two rules must differ here for the assertion above to mean anything
      expect(
        nearestBetweenNets(ordinary.traces),
        "the ordinary sheet already cleared the film's floor, so this case tests nothing",
      ).toBeLessThan(want);
      // the extra room costs reach
      expect(stranded(filmy)).toBeGreaterThan(stranded(ordinary));
    });
  });

  describe("rip-up, and what it is worth", () => {
    it("names the net that is in the way, not merely that one was", () => {
      // the reorder blame names the blocking net in the message
      const { faces, gaps, tapeW } = load("house.fkld");
      const nets = [0, 1, 2, 3].map((n) => ({
        id: `n${n}`,
        name: `N${n}`,
        points: [0, 1, 2].map((m) => ({ part: m, pad: "1", at: faces[(n + m * 3) % faces.length]!.centroid })),
      }));
      const r = planNets(nets, faces, gaps, tapeW);
      const lost = r.nets.filter((n) => n.stranded.length);
      expect(lost.length, "this fixture no longer strands anything").toBeGreaterThan(0);
      const named = lost.filter((n) => /crossing N\d/.test(n.why ?? ""));
      expect(named.length, "no stranded net named what blocked it").toBeGreaterThan(0);
    });

    it("tries orders the failures asked for, beyond the blind rotations", () => {
      // the rip-up search changes no routes here, so its order count is what gets tested
      const { faces, gaps, tapeW } = load("house.fkld");
      const nets = [0, 1, 2].map((n) => ({
        id: `n${n}`,
        name: `N${n}`,
        points: [0, 1, 2].map((m) => ({ part: m, pad: "1", at: faces[(n + m * 3) % faces.length]!.centroid })),
      }));
      const r = planNets(nets, faces, gaps, tapeW);
      expect(r.nets.filter(Boolean)).toHaveLength(3);
      expect(r.nets.map((n) => n.id)).toEqual(["n0", "n1", "n2"]);
      // more than three orders means the blame asked for extra ones
      expect(r.orders, "the rip-up search tried nothing the rotations had not").toBeGreaterThan(3);
    });

    it("stops the moment nothing is stranded, so a circuit that routes pays nothing for it", () => {
      const { faces, gaps, tapeW } = load("house.fkld");
      const nets = [0, 1].map((n) => ({
        id: `n${n}`,
        name: `N${n}`,
        points: [0, 1].map((m) => ({ part: m, pad: "1", at: faces[(n + m * 6) % faces.length]!.centroid })),
      }));
      const r = planNets(nets, faces, gaps, tapeW);
      if (r.nets.every((n) => !n.stranded.length)) expect(r.orders).toBe(1);
    });

    it("rips up for a net whose only failure is its rail tap", () => {
      // a net whose only loss is a blocked tap must still be eligible as a rip-up victim
      const { faces, gaps, tapeW } = load("house.fkld");
      const bus = planRoutes(faces, gaps, { leds: [ledOf(gaps[0]!.faceA, gaps[0]!.faceB)], battery: { face: 0 } });
      const rails = bus.traces.map((t) => ({ net: t.net, pts: t.pts, ...(t.widths ? { widths: t.widths } : {}) }));
      const on = [[8, 7], [15, 0], [12, 12], [13, 2], [0, 11]];
      const nets: ResolvedNet[] = [
        { id: "pwr", name: "PWR", points: [{ part: 0, pad: "1", at: faces[14]!.centroid }] },
        ...on.map((fs, k) => ({
          id: `n${k}`,
          name: `N${k}`,
          points: fs.map((f, m) => ({ part: 10 + k * 2 + m, pad: "1", at: faces[f]!.centroid })),
        })),
      ];
      const r = planNets(nets, faces, gaps, tapeW, [], undefined, undefined, rails);
      expect(r.nets[0]!.railTap).toBe("laid");
      const lost = r.nets.reduce((a, n) => a + n.stranded.length + (n.railTap === "failed" ? 1 : 0), 0);
      expect(lost).toBeLessThanOrEqual(3);
    });

    it("plans the same circuit identically however many orders it tried", () => {
      // victim chosen by a total order, blockers tried in blame order, so runs stay deterministic
      const { faces, gaps, tapeW } = load("church.fkld");
      const nets = [0, 1, 2, 3].map((n) => ({
        id: `n${n}`,
        name: `N${n}`,
        points: [0, 1, 2].map((m) => ({ part: m, pad: "1", at: faces[(n + m * 3) % faces.length]!.centroid })),
      }));
      const a = planNets(nets, faces, gaps, tapeW);
      const b = planNets(nets, faces, gaps, tapeW);
      expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    });
  });
});
