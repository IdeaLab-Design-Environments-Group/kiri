/**
 * Snapped wire ends must equal the router's vertices bit for bit, since sharesEnd forgives only at 1e-9.
 * Holds by construction, but only exempts one segment pair and not series-part pads.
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
  TAPE_MM,
  planRoutes,
  selfOverlapLength,
  tapeWidthFor,
  type RoutedCircuit,
  type Trace2D,
} from "../../../src/model/electronics-routing.js";
import { padAt, padNamed } from "../../../src/model/footprint.js";
import { componentById } from "../../../src/model/library.js";
import { resolveVertex, type WireContext } from "../../../src/model/manual-wire.js";
import { WireTool, type WireHost } from "../../../src/view/wire-tool.js";

const EXAMPLES = new URL("../../../public/examples/", import.meta.url).pathname;
/** akde-hex before issue #67, cases naming it were measured on this geometry. */
const LEGACY_HEX = new URL("../sim/fixtures/akde-hex-legacy.fkld", import.meta.url).pathname;
/** Bundled example by name, or the legacy hex fixture for akde-hex-legacy.fkld. */
const examplePath = (name: string): string => (name === "akde-hex-legacy.fkld" ? LEGACY_HEX : `${EXAMPLES}${name}`);

/** Three patterns at very different scales, akde-hex is its pre-re-export geometry (issue #67) */
const PATTERNS = ["house.fkld", "church.fkld", "akde-hex-legacy.fkld"];

function load(name: string): { faces: FlatFace[]; gaps: GapEdge[] } {
  const fold = JSON.parse(readFileSync(examplePath(name), "utf8"));
  const faces = flatFaces(fold);
  return { faces, gaps: gapGraph(fold, faces).gaps };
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

/** Exact equality on both coordinates, rounding would hide what sharesEnd sees */
const same = (a: Vec2, b: Vec2): boolean => a.x === b.x && a.y === b.y;

/** Whether `at` is a router vertex, and the distance to the nearest one */
function against(traces: Trace2D[], at: Vec2): { exact: boolean; min: number } {
  let min = Infinity;
  let exact = false;
  for (const t of traces) {
    for (const p of t.pts) {
      if (same(p, at)) exact = true;
      min = Math.min(min, Math.hypot(p.x - at.x, p.y - at.y));
    }
  }
  return { exact, min };
}

/** Bus circuit and its plan on one pattern */
function bus(file: string, leds = 3) {
  const { faces, gaps } = load(file);
  const tapeW = tapeWidthFor(faces, PRINT_SHEET_MM);
  const circuit: Circuit = { leds: ledsOn(gaps, leds), battery: { face: 0 } };
  const routed = planRoutes(faces, gaps, circuit, PRINT_SHEET_MM);
  const ctx: WireContext = { faces, gaps, circuit, tapeW };
  return { faces, gaps, tapeW, circuit, routed, ctx };
}

/** Two parts on one declared net with no bus, so every pad gets copper */
function netlist(file: string) {
  const { faces, gaps } = load(file);
  const tapeW = tapeWidthFor(faces, PRINT_SHEET_MM);
  const circuit: Circuit = {
    leds: [],
    battery: null,
    parts: [
      { component: "R_1206", x: 5.67, y: 7.03 },
      // flipped, identity tests cannot catch a padPosition flip bug, see the flipped-pad test
      { component: "R_1206", x: 7.99, y: 7.03, flip: true },
    ],
    nets: [{ id: "n1", name: "A" }],
    terminals: [
      { part: 0, pad: "2", net: "n1" },
      { part: 1, pad: "2", net: "n1" },
    ],
  };
  const routed = planRoutes(faces, gaps, circuit, PRINT_SHEET_MM);
  const ctx: WireContext = { faces, gaps, circuit, tapeW };
  return { faces, gaps, tapeW, circuit, routed, ctx };
}

/** Trace with `at` as a vertex and the segment leaving it */
function railAt(traces: Trace2D[], at: Vec2): { net: string; from: Vec2; to: Vec2 } | null {
  for (const t of traces) {
    for (let i = 0; i < t.pts.length; i++) {
      if (!same(t.pts[i]!, at)) continue;
      const away = t.pts[i === 0 ? 1 : i - 1];
      if (away) return { net: t.net, from: at, to: away };
    }
  }
  return null;
}

/** Longest single segment in a plan and its net */
function longestRun(traces: Trace2D[]): { net: string; a: Vec2; b: Vec2 } {
  let best = { net: "", a: { x: 0, y: 0 }, b: { x: 0, y: 0 }, d: 0 };
  for (const t of traces) {
    for (let i = 1; i < t.pts.length; i++) {
      const a = t.pts[i - 1]!, b = t.pts[i]!;
      const d = Math.hypot(b.x - a.x, b.y - a.y);
      if (d > best.d) best = { net: t.net, a, b, d };
    }
  }
  return best;
}

/** Stub from `from` toward `to`, `frac` of the way, shifted `dx` in x */
const stub = (net: string, from: Vec2, to: Vec2, frac: number, dx = 0): Trace2D => ({
  net,
  pts: [
    { x: from.x + dx, y: from.y },
    { x: from.x + (to.x - from.x) * frac + dx, y: from.y + (to.y - from.y) * frac },
  ],
});

/** Same-net overlap added by one drawn wire */
const overlapCost = (routed: RoutedCircuit, tapeW: number, w: Trace2D): number =>
  selfOverlapLength([...routed.traces, w], tapeW) - selfOverlapLength(routed.traces, tapeW);

/** Bus circuit with one library part in series at the midpoint of its longest run, read from the plan */
function seriesPart(file: string) {
  const { faces, gaps, tapeW, circuit: busC, routed: first } = bus(file);
  const run = longestRun(first.traces.filter((t) => t.net === "pwr"));
  const circuit: Circuit = {
    ...busC,
    parts: [{ component: "C_1206", x: (run.a.x + run.b.x) / 2, y: (run.a.y + run.b.y) / 2 }],
  };
  const routed = planRoutes(faces, gaps, circuit, PRINT_SHEET_MM);
  return { faces, gaps, tapeW, circuit, routed, ctx: { faces, gaps, circuit, tapeW } as WireContext };
}

/** Nearest plan vertex to `at` and its neighbour along the trace */
function nearestVertex(traces: Trace2D[], at: Vec2): { net: string; at: Vec2; away: Vec2; d: number } {
  let best: { net: string; at: Vec2; away: Vec2; d: number } | null = null;
  for (const t of traces) {
    for (let i = 0; i < t.pts.length; i++) {
      const away = t.pts[i === 0 ? 1 : i - 1];
      if (!away) continue;
      const p = t.pts[i]!;
      const d = Math.hypot(p.x - at.x, p.y - at.y);
      if (!best || d < best.d) best = { net: t.net, at: p, away, d };
    }
  }
  return best!;
}

describe("model/snap-identity", () => {
  /** Flipped pad checked against the footprint by hand, since identity tests cancel padPosition bugs */
  it("puts the flipped part's pad the same distance the other way from its own origin", { timeout: 20_000 }, () => {
    const local = padAt(padNamed(componentById("R_1206")!.footprint, "2"));
    for (const file of PATTERNS) {
      const { circuit, tapeW, ctx } = netlist(file);
      // footprint mm to pattern units, as toFlat does
      const dx = (local.x * tapeW) / TAPE_MM, dy = (local.y * tapeW) / TAPE_MM;
      // offset must be nonzero or any flip would agree
      expect(Math.hypot(dx, dy), file).toBeGreaterThan(tapeW / 100);
      const [p0, p1] = [circuit.parts![0]!, circuit.parts![1]!];
      const at0 = resolveVertex({ kind: "pad", part: 0, pad: "2" }, ctx)!;
      const at1 = resolveVertex({ kind: "pad", part: 1, pad: "2" }, ctx)!;
      expect(at0.x, `${file} unflipped x`).toBeCloseTo(p0.x + dx, 12);
      expect(at0.y, `${file} unflipped y`).toBeCloseTo(p0.y + dy, 12);
      // flip is a half turn, both coordinates change sign
      expect(at1.x, `${file} flipped x`).toBeCloseTo(p1.x - dx, 12);
      expect(at1.y, `${file} flipped y`).toBeCloseTo(p1.y - dy, 12);
    }
  });

  it("resolves a netlist pad to the exact point the router routes that terminal to", { timeout: 20_000 }, () => {
    // only checks that wire and router agree, see the test above
    for (const file of PATTERNS) {
      const { routed, ctx } = netlist(file);
      // precondition: no terminal stranded
      expect(routed.nets.flatMap((n) => n.stranded), file).toEqual([]);
      for (const part of [0, 1]) {
        const at = resolveVertex({ kind: "pad", part, pad: "2" }, ctx)!;
        expect(at, file).not.toBeNull();
        expect(against(routed.traces, at), `${file} part ${part}`).toEqual({ exact: true, min: 0 });
      }
    }
  });

  it("resolves every LED leg to a vertex the router emits, bit for bit", { timeout: 20_000 }, () => {
    for (const file of PATTERNS) {
      const { circuit, routed, ctx } = bus(file);
      expect(routed.unreachable, file).toEqual([]);
      circuit.leds.forEach((_, i) => {
        for (const leg of [0, 1] as const) {
          const at = resolveVertex({ kind: "led", led: i, leg }, ctx)!;
          expect(against(routed.traces, at), `${file} led ${i} leg ${leg}`).toEqual({ exact: true, min: 0 });
        }
      });
    }
  });

  it("resolves both battery terminals to vertices the router emits, bit for bit", { timeout: 20_000 }, () => {
    for (const file of PATTERNS) {
      const { routed, ctx } = bus(file);
      for (const side of ["pwr", "gnd"] as const) {
        const at = resolveVertex({ kind: "battery", side }, ctx)!;
        expect(against(routed.traces, at), `${file} ${side}`).toEqual({ exact: true, min: 0 });
      }
    }
  });

  it("keeps that identity through the whole tool path, from a tap to the resolved point", { timeout: 20_000 }, () => {
    const { faces, gaps, tapeW, circuit, routed, ctx } = netlist("house.fkld");
    const commits: Circuit[] = [];
    const live = { innerHTML: "" };
    const host: WireHost = {
      // pointer goes through a pixel scale, but the snap stores the pad
      clientToFlat: (e) => ({ x: e.clientX / 100, y: e.clientY / 100 }),
      tp: (p) => ({ x: p.x * 100, y: p.y * 100 }),
      snapRadiusFlat: () => tapeW,
      circuit: () => circuit,
      commit: (next) => { commits.push(next); },
      context: () => ctx,
      live: () => live,
      routed: () => routed,
    };
    const tool = new WireTool(host);
    tool.setActive(true);
    const pad = resolveVertex({ kind: "pad", part: 0, pad: "2" }, ctx)!;
    // tap a third of a tape width off the pad
    const tap = (at: Vec2) => {
      const e = { button: 0, clientX: at.x * 100, clientY: at.y * 100, pointerId: 1 } as unknown as PointerEvent;
      tool.onPointerDown(e);
      tool.onPointerUp(e);
    };
    tap({ x: pad.x + tapeW / 3, y: pad.y - tapeW / 3 });
    tap({ x: pad.x + 0.4, y: pad.y + 0.4 });
    expect(tool.onKey({ key: "Enter", type: "keydown" } as unknown as KeyboardEvent)).toBe(true);
    const wire = (commits.at(-1)!.wires ?? [])[0]!;
    // stored as a symbolic pad vertex, so it follows the part
    expect(wire.pts[0]).toEqual({ kind: "pad", part: 0, pad: "2" });
    const back = resolveVertex(wire.pts[0]!, { faces, gaps, circuit, tapeW })!;
    expect(against(routed.traces, back)).toEqual({ exact: true, min: 0 });
  });

  it("charges nothing for a stub drawn from a routed vertex along a long run of its own net", { timeout: 20_000 }, () => {
    // a stub snapped onto its own rail costs nothing, at any length up to the segment
    for (const file of PATTERNS) {
      const { tapeW, routed } = bus(file);
      const run = longestRun(routed.traces);
      for (const frac of [0.25, 0.5, 1]) {
        expect(overlapCost(routed, tapeW, stub(run.net, run.a, run.b, frac)), `${file} frac ${frac}`).toBe(0);
      }
    }
  });

  it("charges the same stub in full when it starts a millionth of a unit off the vertex", { timeout: 20_000 }, () => {
    // 1e-6 off the vertex is outside sharesEnd's 1e-9, so the stub pays in full
    for (const file of PATTERNS) {
      const { tapeW, routed } = bus(file);
      const run = longestRun(routed.traces);
      expect(overlapCost(routed, tapeW, stub(run.net, run.a, run.b, 1)), file).toBe(0);
      // charge is most of the run length on every scale
      const off = overlapCost(routed, tapeW, stub(run.net, run.a, run.b, 1, 1e-6));
      expect(off, file).toBeGreaterThan(Math.hypot(run.b.x - run.a.x, run.b.y - run.a.y));
    }
  });

  it("charges a stub again once it runs past the vertex it shares onto the next segment", { timeout: 20_000 }, () => {
    // limitation: past the shared segment the stub is charged again
    for (const file of PATTERNS) {
      const { tapeW, routed } = bus(file);
      const run = longestRun(routed.traces);
      expect(overlapCost(routed, tapeW, stub(run.net, run.a, run.b, 1)), file).toBe(0);
      expect(overlapCost(routed, tapeW, stub(run.net, run.a, run.b, 1.6)), file).toBeGreaterThan(0);
    }
  });

  it("charges an exactly snapped stub where another run of its own net passes within a tape width", { timeout: 20_000 }, () => {
    // A leg vertex sits in a crowded corner, so a snapped stub still has same-net segments within a tape
    // width that share no endpoint. Excluded: the charge is about crowding, its window scales with TAPE_MM.
    for (const file of ["house.fkld"]) {
      const { tapeW, routed, ctx } = bus(file);
      const leg = resolveVertex({ kind: "led", led: 0, leg: 0 }, ctx)!;
      const rail = railAt(routed.traces, leg)!;
      expect(rail, file).not.toBeNull();
      expect(overlapCost(routed, tapeW, stub(rail.net, rail.from, rail.to, 0.5)), file).toBeGreaterThan(0);
    }
  });

  it("does not buy freedom by copying the plan's vertex instead of recomputing the pad", { timeout: 20_000 }, () => {
    // For a series part, storing the plan's nearest vertex is cheaper (free on house at 1.5mm) but a baked
    // coordinate goes stale when the router re-plans. The test records the number to weigh.
    for (const file of ["house.fkld"]) {
      const { tapeW, routed, ctx } = seriesPart(file);
      const pad = resolveVertex({ kind: "pad", part: 0, pad: "1" }, ctx)!;
      const near = nearestVertex(routed.traces, pad);
      const dir = { x: near.away.x - near.at.x, y: near.away.y - near.at.y };
      const to = (o: Vec2): Vec2 => ({ x: o.x + dir.x, y: o.y + dir.y });
      const recomputed = overlapCost(routed, tapeW, { net: near.net, pts: [pad, to(pad)] });
      const copied = overlapCost(routed, tapeW, { net: near.net, pts: [near.at, to(near.at)] });
      // copying is strictly cheaper
      expect(copied, `${file} cheaper`).toBeLessThan(recomputed);
      expect(recomputed, `${file} recomputed`).toBeGreaterThan(0);
      // discount is total at this roll, fails if a residual charge comes back
      expect(copied, `${file} copied`).toBe(0);
      // the copied vertex resolves unchanged, so the cost is the router's scoring
      expect(resolveVertex({ kind: "free", x: near.at.x, y: near.at.y }, ctx)).toEqual(near.at);
    }
  });

  it("puts a pad of a part placed in series on a rail off the copper the router lays for it", { timeout: 20_000 }, () => {
    // series part pads do not coincide with routed copper, the router picks its own break span
    for (const file of ["house.fkld", "church.fkld"]) {
      const { tapeW, routed, ctx } = seriesPart(file);
      expect(routed.parts, file).toHaveLength(1); // guard: the part must have been placed or this test proves nothing
      const pad = resolveVertex({ kind: "pad", part: 0, pad: "1" }, ctx)!;
      const got = against(routed.traces, pad);
      expect(got.exact, file).toBe(false);
      expect(got.min, file).toBeGreaterThan(tapeW / 5);
      // nor is it the pad where the router seated the part
      expect(same(routed.parts[0]!.a, pad), file).toBe(false);
      expect(same(routed.parts[0]!.b, pad), file).toBe(false);
    }
  });
});
