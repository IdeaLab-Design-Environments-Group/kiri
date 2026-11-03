/**
 * Hand-drawn wires are fixed: planRoutes routes around them and passes them through unchanged.
 * Same-net fixed copper must cost nothing, far-away wires must not perturb the plan.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  flatFaces,
  gapGraph,
  ledOf,
  type Circuit,
  type FlatFace,
  type GapEdge,
  type Led,
  type Vec2,
} from "../../../src/model/electronics.js";
import {
  PRINT_SHEET_MM,
  countNetCrossings,
  planRoutes,
  selfOverlapLength,
  tapeOnBody,
  tapeWidthFor,
  totalLength,
  type RoutedCircuit,
  type Trace2D,
} from "../../../src/model/electronics-routing.js";
import { buildCopperSvgExport } from "../../../src/model/copper-svg-export.js";
import { anchorOverlay } from "../../../src/model/trace-anchor.js";

const EXAMPLES = new URL("../../../public/examples/", import.meta.url).pathname;

/** planRoutes with the trailing `fixed` parameter, delete once it lands */
type PlanWithFixed = (
  faces: FlatFace[],
  gaps: GapEdge[],
  circuit: Circuit,
  sheetMm?: number,
  fixed?: Trace2D[],
) => RoutedCircuit;
const plan = planRoutes as unknown as PlanWithFixed;

function load(name: string) {
  const fold = JSON.parse(readFileSync(`${EXAMPLES}${name}`, "utf8"));
  const faces = flatFaces(fold);
  const gaps = gapGraph(fold, faces).gaps;
  return { fold, faces, gaps };
}

/** Up to `max` LEDs on distinct gaps */
function ledsOn(gaps: GapEdge[], max: number): Led[] {
  const leds: Led[] = [];
  const seen = new Set<string>();
  for (const g of gaps) {
    const l = ledOf(g.faceA, g.faceB);
    const k = `${l.a}_${l.b}`;
    if (seen.has(k)) continue;
    seen.add(k);
    leds.push(l);
    if (leds.length >= max) break;
  }
  return leds;
}

/** One drawn wire as passed to the router */
function wire(net: string, ...pts: [number, number][]): Trace2D {
  return { net, pts: pts.map(([x, y]) => ({ x, y })) };
}

const samePts = (a: Vec2[], b: Vec2[]): boolean =>
  a.length === b.length && a.every((p, i) => p.x === b[i]!.x && p.y === b[i]!.y);

/** True if this exact wire is in the plan, unmoved and unshortened */
const carries = (traces: Trace2D[], w: Trace2D): boolean =>
  traces.some((t) => t.net === w.net && samePts(t.pts, w.pts));

/** Plan without the fixed copper */
const routedOnly = (r: RoutedCircuit, fixed: Trace2D[]): Trace2D[] =>
  r.traces.filter((t) => !fixed.some((w) => t.net === w.net && samePts(t.pts, w.pts)));

// geometry helpers, as in net-clearance.test.ts
// distance catches touching or parallel runs that a crossing test misses
function ptSeg(a: Vec2, b: Vec2, c: Vec2): number {
  const dx = b.x - a.x, dy = b.y - a.y, L = dx * dx + dy * dy;
  const t = L ? Math.max(0, Math.min(1, ((c.x - a.x) * dx + (c.y - a.y) * dy) / L)) : 0;
  return Math.hypot(c.x - (a.x + t * dx), c.y - (a.y + t * dy));
}
const segSeg = (p: Vec2, q: Vec2, r: Vec2, s: Vec2): number =>
  Math.min(ptSeg(p, q, r), ptSeg(p, q, s), ptSeg(r, s, p), ptSeg(r, s, q));

/** Closest centreline distance from any of `traces` to `w` */
function nearest(traces: Trace2D[], w: Trace2D): number {
  let min = Infinity;
  for (const t of traces) {
    for (let i = 1; i < t.pts.length; i++) {
      for (let j = 1; j < w.pts.length; j++) {
        min = Math.min(min, segSeg(t.pts[i - 1]!, t.pts[i]!, w.pts[j - 1]!, w.pts[j]!));
      }
    }
  }
  return min;
}

// fixture: house.fkld, routers share the spine at y = 7.13, wires placed against a dumped plan

/** On face 4, six tape widths from the nearest copper */
const FAR = wire("pwr", [5.45, 5.62], [5.55, 5.62]);
/** Along the PWR rail mid-segment, so no sharesEnd exemption applies */
const ON_RAIL = wire("pwr", [6.2, 7.125], [6.6, 7.125]);
/** Short GND wall across the PWR rail on face 8, obstacle for the bus half */
const WALL = wire("gnd", [6.4, 7.05], [6.4, 7.21]);
/** PWR wall across the declared net's path, obstacle for the netlist half */
const NET_WALL = wire("pwr", [6.9, 6.95], [6.9, 7.3]);

const house = (leds: number) => {
  const { fold, faces, gaps } = load("house.fkld");
  return { fold, faces, gaps, circuit: { leds: ledsOn(gaps, leds), battery: { face: 0 } } as Circuit };
};

/** Two parts on one declared net at either end of the spine, no bus */
const netlistCircuit = (): Circuit => ({
  leds: [],
  battery: null,
  parts: [
    { component: "R_1206", x: 5.67, y: 7.03 },
    { component: "R_1206", x: 7.99, y: 7.03 },
  ],
  nets: [{ id: "n1", name: "SIG" }],
  terminals: [
    { part: 0, pad: "1", net: "n1" },
    { part: 1, pad: "1", net: "n1" },
  ],
});

/** Runtime probe for `fixed` support, so gated tests switch on when it lands */
const SUPPORTS_FIXED = ((): boolean => {
  const { faces, gaps, circuit } = house(1);
  return carries(plan(faces, gaps, circuit, PRINT_SHEET_MM, [FAR]).traces, FAR);
})();

describe("model/manual-override", () => {
  it("leaves the plan untouched when the drawn wire is nowhere near the copper", { timeout: 20_000 }, () => {
    // baseline: a far fixed wire must not change the plan, routing has to stay deterministic
    const { faces, gaps, circuit } = house(6);
    const tapeW = tapeWidthFor(faces);
    expect(tapeOnBody(faces, tapeW, FAR.pts[0]!, FAR.pts[1]!), "the drawn wire is on the sheet").toBe(true);

    const before = planRoutes(faces, gaps, circuit);
    expect(nearest(before.traces, FAR), "the fixture wire is far from all copper").toBeGreaterThan(tapeW * 3);

    const after = plan(faces, gaps, circuit, PRINT_SHEET_MM, [FAR]);
    expect(routedOnly(after, [FAR])).toEqual(before.traces);
    expect(after.pads).toEqual(before.pads);
    expect(after.unreachable).toEqual(before.unreachable);
  });

  /**
   * sharesEnd already exempts a same-net wire ending exactly on a rail vertex (1e-9 tolerance).
   * A wire slightly off the vertex or mid-segment pays in full, so snapped ends must reuse the router's Vec2.
   */
  describe("what selfOverlapLength already forgives", () => {
    /** PWR spine at full precision, rounded coordinates would miss the 1e-9 check */
    const spine = () => {
      const { faces, gaps, circuit } = house(6);
      const tapeW = tapeWidthFor(faces);
      const traces = planRoutes(faces, gaps, circuit).traces;
      const rail = traces.find((t) => t.net === "pwr")!;
      // The first segment of the rail that is a stretch of rail rather than the LED's own leg: more than ten
      // tape widths long, taken from the vertex it starts at. This used to be `pts[2]`/`pts[3]`, which was
      // such a segment only while an LED's leg was laid as a separate stub; since e7bdc6a the leg is the
      // short first piece of the run that passes the pad (0.043 units here, a tape width), and that index
      // lands on it. What that short piece costs is pinned separately, below.
      const k = rail.pts.findIndex(
        (p, i) => i > 0 && Math.hypot(p.x - rail.pts[i - 1]!.x, p.y - rail.pts[i - 1]!.y) > tapeW * 10,
      );
      const [v, w2] = [rail.pts[k - 1]!, rail.pts[k]!];
      const along = (u: number): Vec2 => ({ x: v.x + (w2.x - v.x) * u, y: v.y + (w2.y - v.y) * u });
      const tol = tapeW * 0.75;
      const cost = (pts: Vec2[]): number =>
        selfOverlapLength([...traces, { net: "pwr", pts }], tol) - selfOverlapLength(traces, tol);
      return { v, w2, along, cost };
    };

    it("charges nothing for a wire snapped to the exact vertex it joins", { timeout: 20_000 }, () => {
      const { v, w2, along, cost } = spine();
      expect(cost([{ ...v }, along(0.6)]), "along the rail from its vertex").toBe(0);
      // Away from the rail: square to the segment, 0.25 units out. This was straight up (`v.y + 0.25`),
      // which met the old vertex at 45 degrees to the way the rail came in; the vertex is now the one after
      // the LED's leg, where straight up runs back down the leg and past the pad, so the direction is taken
      // from the segment instead of from the page. The side is the one with no other run of the net inside a
      // tolerance: square to the segment the other way it lies across the neighbouring strip and is charged
      // 0.4705 -- crowding, as in the pinned limitation in snap-identity, not a failure of the shared end.
      const L = Math.hypot(w2.x - v.x, w2.y - v.y);
      const out = { x: v.x + ((w2.y - v.y) / L) * 0.25, y: v.y - ((w2.x - v.x) / L) * 0.25 };
      expect(cost([{ ...v }, out]), "away from the rail from its vertex").toBe(0);
    });

    it("charges a wire drawn along an LED's own leg, which is shorter than the tape is wide", { timeout: 20_000 }, () => {
      // The case the fixture used to be and no longer is. The rail's third vertex is the LED's pad and the
      // segment after it is the leg itself, 0.043 units on house -- under one tape width (0.046) -- followed
      // by a turn onto the rest of the run. A wire snapped to the pad and drawn 60% of the way along the leg
      // shares its end with the leg and the segment before it, but the segment after the leg starts less
      // than a tolerance from where it stops, and shares nothing with it. Measured 0.047310 (units of copper
      // lying on its own net) against the 0 this stretch cost when the leg was a separate stub; the wire
      // that leaves the leg at a right angle, away from the rail, is still free. Not a defect of the tape:
      // there is one strip here, laid once, and the charge is `selfOverlapLength` reading two segments of
      // one strip that happen to be a tape width apart.
      const { faces, gaps, circuit } = house(6);
      const tapeW = tapeWidthFor(faces);
      const traces = planRoutes(faces, gaps, circuit).traces;
      const rail = traces.find((t) => t.net === "pwr")!;
      const [v, w2] = [rail.pts[2]!, rail.pts[3]!];
      const tol = tapeW * 0.75;
      const cost = (pts: Vec2[]): number =>
        selfOverlapLength([...traces, { net: "pwr", pts }], tol) - selfOverlapLength(traces, tol);
      const along = { x: v.x + (w2.x - v.x) * 0.6, y: v.y + (w2.y - v.y) * 0.6 };
      expect(Math.hypot(w2.x - v.x, w2.y - v.y), "the leg is shorter than a tape width").toBeLessThan(tapeW);
      expect(cost([{ ...v }, along])).toBeCloseTo(0.04731, 4);
      expect(cost([{ ...v }, { x: v.x, y: v.y + 0.25 }])).toBe(0);
    });

    it("charges in full for a wire that misses the vertex, however narrowly", { timeout: 20_000 }, () => {
      // why a fixed-copper exemption cannot rely on sharesEnd
      const { v, w2, along, cost } = spine();
      // "More than 1" was a figure for a 0.83-unit segment: the charge is the wire's own length lying on the
      // rail plus the rail's lying on the wire, so it is 1.2 times the segment, about the segment's own
      // length again. The segment is now 0.79 (it starts at the leg's far end, not at the pad), so the bar
      // is stated as that 1.2 times the segment, which is what the number always meant: the wire along
      // the rail measured 0.9916 against a bar of 0.95.
      const bar = 1.2 * Math.hypot(w2.x - v.x, w2.y - v.y);
      expect(cost([{ x: v.x + 1e-6, y: v.y }, along(0.6)]), "a millionth off the vertex").toBeGreaterThan(bar);
      expect(cost([along(0.2), along(0.8)]), "drawn along the rail, touching no vertex").toBeGreaterThan(bar);
    });
  });

  // Everything below needs the router to accept fixed copper. See SUPPORTS_FIXED.
  describe.skipIf(!SUPPORTS_FIXED)("with fixed copper", () => {
    it("returns every drawn wire in the plan, exactly as it was drawn", { timeout: 20_000 }, () => {
      // fixed copper must come back unaltered by trimAtOwnJoins, landPads, breakRuns and seatLedLegs
      const { faces, gaps, circuit } = house(6);
      const r = plan(faces, gaps, circuit, PRINT_SHEET_MM, [FAR, ON_RAIL]);
      expect(carries(r.traces, FAR), "the far wire survived").toBe(true);
      expect(carries(r.traces, ON_RAIL), "the wire on the rail survived").toBe(true);
    });

    it("lays no copper through a drawn wire of another net", { timeout: 20_000 }, () => {
      // bus half promises no proper crossing with drawn copper
      // precondition: the untouched plan crosses this wire once, so the router had to move
      const { faces, gaps, circuit } = house(6);
      const before = planRoutes(faces, gaps, circuit);
      expect(countNetCrossings([...before.traces, WALL]), "the wall is in the router's way").toBeGreaterThan(0);

      const after = plan(faces, gaps, circuit, PRINT_SHEET_MM, [WALL]);
      expect(countNetCrossings(after.traces)).toBe(0);
    });

    it("cannot yet hold a full tape width off drawn copper on the bus half", { timeout: 20_000 }, () => {
      // known gap: the bus half has no clearance check and passes 0.31 tape widths from the wall
      const { faces, gaps, circuit } = house(6);
      const tapeW = tapeWidthFor(faces);
      const r = plan(faces, gaps, circuit, PRINT_SHEET_MM, [WALL]);
      const others = routedOnly(r, [WALL]).filter((t) => t.net !== WALL.net);
      const gap = nearest(others, WALL) / tapeW;
      expect(gap, "regressed below the measured floor").toBeGreaterThan(0.25);
      expect(gap, "the bus half now clears a tape width -- delete this test and assert it").toBeLessThan(1);
    });

    it("does not contort the rail away from a drawn wire on its own net", { timeout: 20_000 }, () => {
      // same-net wire on the rail must leave the plan identical, or the router detours around its own rail
      const { faces, gaps, circuit } = house(6);
      const tapeW = tapeWidthFor(faces);

      const before = planRoutes(faces, gaps, circuit);
      expect(nearest(before.traces, ON_RAIL), "the wire really does lie on the rail").toBeLessThan(tapeW * 0.5);

      const after = plan(faces, gaps, circuit, PRINT_SHEET_MM, [ON_RAIL]);
      const routed = routedOnly(after, [ON_RAIL]);
      expect(totalLength(routed), "took a longer way round").toBeCloseTo(totalLength(before.traces), 9);
      expect(routed).toEqual(before.traces);
    });

    it("routes a declared net clear of a drawn wire, or reports it stranded", { timeout: 20_000 }, () => {
      // netlist half: clearOf holds a tape width against the wall, so it either detours or strands
      const { faces, gaps } = load("house.fkld");
      const tapeW = tapeWidthFor(faces);
      const circuit = netlistCircuit();

      const before = planRoutes(faces, gaps, circuit);
      expect(before.nets[0]!.stranded, "the net routes freely without the wall").toEqual([]);
      expect(nearest(before.nets[0]!.traces, NET_WALL), "the wall is across its path").toBeLessThan(tapeW);

      const r = plan(faces, gaps, circuit, PRINT_SHEET_MM, [NET_WALL]);
      const net = r.nets[0]!;
      const laid = net.traces.filter((t) => t.net !== NET_WALL.net);
      expect(nearest(laid, NET_WALL) >= tapeW || net.stranded.length > 0).toBe(true);
    });

    it("hands the same drawn copper to the canvas, the cut file and the folded model", { timeout: 20_000 }, () => {
      // fixed wires must be in RoutedCircuit.traces so canvas, cut file and sim all see them
      const { fold, faces, gaps, circuit } = house(6);
      const tapeW = tapeWidthFor(faces);
      const before = planRoutes(faces, gaps, circuit);
      const after = plan(faces, gaps, circuit, PRINT_SHEET_MM, [FAR]);

      // The canvas: the plan the modal draws from.
      expect(carries(after.traces, FAR)).toBe(true);

      // cut file gets one more PWR strip
      const cutBefore = buildCopperSvgExport(fold, before.traces, tapeW, "kiri", before.pads);
      const cutAfter = buildCopperSvgExport(fold, after.traces, tapeW, "kiri", after.pads);
      expect(cutAfter.counts.pwr).toBe(cutBefore.counts.pwr + 1);
      expect(cutAfter.counts.gnd).toBe(cutBefore.counts.gnd);

      // folded model gets one more anchored ribbon, as tracesForSim builds it
      const simBefore = anchorOverlay(before.traces, before.pads, null, tapeW, faces);
      const simAfter = anchorOverlay(after.traces, after.pads, null, tapeW, faces);
      expect(simAfter.length).toBe(simBefore.length + 1);
    });
  });
});
