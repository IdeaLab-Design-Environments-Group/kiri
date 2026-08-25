/** Multi-net routing: each net joins its terminals and no two nets touch */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { flatFaces, gapGraph, ledOf, type Circuit, type Vec2 } from "../../../src/model/electronics.js";
import { DEFAULT_SHEET, minWebMm } from "../../../src/model/fold-strain.js";
import { planNets } from "../../../src/model/net-routing.js";
import { TAPE_MM, planRoutes, tapeWidthFor } from "../../../src/model/electronics-routing.js";
import type { ResolvedNet } from "../../../src/model/netlist.js";

const EXAMPLES = new URL("../../../public/examples/", import.meta.url).pathname;

function load(name: string) {
  const fold = JSON.parse(readFileSync(`${EXAMPLES}${name}`, "utf8"));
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
  const segSeg = (p: Vec2, q: Vec2, r: Vec2, s: Vec2): number =>
    Math.min(ptSeg(p, q, r), ptSeg(p, q, s), ptSeg(r, s, p), ptSeg(r, s, q));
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
  });

  it("reaches most of the netlist, not merely a clear part of it", () => {
    // pinned connection counts per example, so stranding more is caught as a regression
    for (const [name, want] of [
      ["house.fkld", 7],
      ["church.fkld", 7],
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
      expect(nearestBetweenNets(r.traces), `${name} clearance`).toBeGreaterThanOrEqual(tapeW);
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
      // four nets on house, where the ordinary rule comes closer than the film allows
      const { faces, gaps, tapeW } = load("house.fkld");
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
