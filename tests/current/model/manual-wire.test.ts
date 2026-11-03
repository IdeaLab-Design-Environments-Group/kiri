/**
 * Hand-drawn wire endpoints: attached to things, dropped when the thing is gone.
 * LED leg positions must not depend on the router's rail assignment.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  manualTraces,
  resolveVertex,
  resolveWire,
  toFlat,
  type ManualWire,
  type WireContext,
} from "../../../src/model/manual-wire.js";
import {
  flatFaces,
  gapGraph,
  ledOf,
  pointInFace,
  type Circuit,
  type GapEdge,
  type Vec2,
} from "../../../src/model/electronics.js";
import {
  TAPE_MM,
  batteryTerminals,
  patternDiag,
  tapeWidthFor,
} from "../../../src/model/electronics-routing.js";
import { padPosition } from "../../../src/model/netlist.js";
import { R_1206 } from "../../../src/model/footprints.generated.js";

const EXAMPLES = new URL("../../../public/examples/", import.meta.url).pathname;

/** Full 3.25mm tape, so pattern units are millimetres */
const TAPE_W = TAPE_MM;

/** house faces and gaps */
function house(): { faces: ReturnType<typeof flatFaces>; gaps: GapEdge[] } {
  const fold = JSON.parse(readFileSync(`${EXAMPLES}house.fkld`, "utf8"));
  const faces = flatFaces(fold);
  return { faces, gaps: gapGraph(fold, faces).gaps };
}

/** Context on house with one LED on the first gap and the battery on `batteryFace` */
function onHouse(batteryFace: number, over: Partial<Circuit> = {}): WireContext {
  const { faces, gaps } = house();
  const g = gaps[0]!;
  return {
    faces,
    gaps,
    tapeW: tapeWidthFor(faces),
    circuit: { leds: [ledOf(g.faceA, g.faceB)], battery: { face: batteryFace }, ...over },
  };
}

/** Context with no pattern, for vertex kinds that only read the circuit */
function bare(circuit: Partial<Circuit> = {}): WireContext {
  return { faces: [], gaps: [], tapeW: TAPE_W, circuit: { leds: [], battery: null, ...circuit } };
}

describe("model/manual-wire", () => {
  it("converts millimetres to pattern units so that a tape width round-trips to itself", () => {
    expect(toFlat(TAPE_MM, TAPE_MM)).toBe(TAPE_MM);
    expect(toFlat(TAPE_MM, 1.5)).toBeCloseTo(1.5, 12);
    // Linear through the origin: the conversion is a scale, never an offset.
    expect(toFlat(0, 1.5)).toBe(0);
    expect(toFlat(2 * TAPE_MM, 1.5)).toBeCloseTo(2 * toFlat(TAPE_MM, 1.5), 12);
  });

  it("leaves a free vertex exactly where the author put it", () => {
    const at = resolveVertex({ kind: "free", x: 12.5, y: -3.25 }, bare())!;
    expect(at).toEqual({ x: 12.5, y: -3.25 });
  });

  it("puts a pad vertex where the netlist puts that pad", () => {
    const part = { component: "R_1206", x: 10, y: 4 };
    const ctx = bare({ parts: [part] });
    const at = resolveVertex({ kind: "pad", part: 0, pad: "1" }, ctx)!;
    const want = padPosition(part, R_1206, "1", TAPE_W, TAPE_MM)!;
    expect(at.x).toBeCloseTo(want.x, 12);
    expect(at.y).toBeCloseTo(want.y, 12);
  });

  it("drags a pad vertex with its part, by exactly the distance the part moved", () => {
    const before = resolveVertex(
      { kind: "pad", part: 0, pad: "1" },
      bare({ parts: [{ component: "R_1206", x: 10, y: 4 }] }),
    )!;
    const after = resolveVertex(
      { kind: "pad", part: 0, pad: "1" },
      bare({ parts: [{ component: "R_1206", x: 10 + 7, y: 4 - 2.5 }] }),
    )!;
    expect(after.x - before.x).toBeCloseTo(7, 12);
    expect(after.y - before.y).toBeCloseTo(-2.5, 12);
  });

  it("refuses a pad vertex naming a part that is no longer in the circuit", () => {
    const ctx = bare({ parts: [{ component: "R_1206", x: 0, y: 0 }] });
    expect(resolveVertex({ kind: "pad", part: 3, pad: "1" }, ctx)).toBeNull();
    expect(resolveVertex({ kind: "pad", part: 0, pad: "no-such-pad" }, ctx)).toBeNull();
    expect(resolveVertex({ kind: "pad", part: 0, pad: "" }, bare({ parts: [{ component: "not-a-part", x: 0, y: 0 }] }))).toBeNull();
  });

  it("drops a dangling vertex from a wire instead of throwing, and keeps the rest of it", () => {
    const ctx = bare({ parts: [{ component: "R_1206", x: 10, y: 0 }] });
    const wire: ManualWire = {
      id: "w1",
      pts: [
        { kind: "free", x: 0, y: 0 },
        { kind: "pad", part: 9, pad: "1" }, // gone
        { kind: "pad", part: 0, pad: "1" },
      ],
    };
    const trace = resolveWire(wire, ctx)!;
    expect(trace.pts).toHaveLength(2);
    expect(trace.pts[0]).toEqual({ x: 0, y: 0 });
    // resolution only reports, the stored wire is unchanged
    expect(wire.pts).toHaveLength(3);
  });

  it("gives no run at all for a wire with fewer than two vertices left", () => {
    const ctx = bare({ parts: [] });
    expect(resolveWire({ id: "w", pts: [{ kind: "free", x: 0, y: 0 }] }, ctx)).toBeNull();
    expect(
      resolveWire(
        { id: "w", pts: [{ kind: "free", x: 0, y: 0 }, { kind: "pad", part: 0, pad: "1" }] },
        ctx,
      ),
    ).toBeNull();
    expect(resolveWire({ id: "w", pts: [] }, ctx)).toBeNull();
  });

  it("carries the wire's own net and width onto the run, and falls back to its id for a net", () => {
    const ctx = bare();
    const pts: ManualWire["pts"] = [
      { kind: "free", x: 0, y: 0 },
      { kind: "free", x: 5, y: 5 },
    ];
    expect(resolveWire({ id: "w1", pts }, ctx)!.net).toBe("w1");
    expect(resolveWire({ id: "w1", pts }, ctx)!.width).toBeUndefined();
    const named = resolveWire({ id: "w1", pts, net: "gnd", width: 0.8 }, ctx)!;
    expect(named.net).toBe("gnd");
    expect(named.width).toBe(0.8);
  });

  it("drops a non-finite vertex and a width that is not a usable number", () => {
    // NaN position must not produce NaN copper
    const ctx = bare({ parts: [{ component: "R_1206", x: NaN, y: 0 }] });
    const pts: ManualWire["pts"] = [
      { kind: "free", x: 0, y: 0 },
      { kind: "free", x: NaN, y: 1 },
      { kind: "free", x: 2, y: Infinity },
      { kind: "pad", part: 0, pad: "1" },
      { kind: "free", x: 5, y: 5 },
    ];
    for (const width of [NaN, Infinity, -1, 0]) {
      const trace = resolveWire({ id: "w1", pts, width }, ctx)!;
      expect(trace.pts).toEqual([{ x: 0, y: 0 }, { x: 5, y: 5 }]);
      expect(trace.width).toBeUndefined();
    }
  });

  it("resolves an LED's leg identically however the battery is placed", { timeout: 20_000 }, () => {
    // leg position must not move with the battery, since the router picks which leg is PWR
    const a = onHouse(0);
    const b = onHouse(3);
    expect(a.circuit.battery).not.toEqual(b.circuit.battery);
    for (const leg of [0, 1] as const) {
      const pa = resolveVertex({ kind: "led", led: 0, leg }, a);
      const pb = resolveVertex({ kind: "led", led: 0, leg }, b);
      expect(pa).not.toBeNull();
      expect(pa).toEqual(pb);
    }
    // flip only swaps which pad is +
    const flipped = onHouse(0);
    flipped.circuit.leds[0]!.flip = true;
    expect(resolveVertex({ kind: "led", led: 0, leg: 0 }, flipped)).toEqual(
      resolveVertex({ kind: "led", led: 0, leg: 0 }, a),
    );
  });

  it("lands an LED's two legs on its two different faces, one each", { timeout: 20_000 }, () => {
    const ctx = onHouse(0);
    const led = ctx.circuit.leds[0]!;
    const p0 = resolveVertex({ kind: "led", led: 0, leg: 0 }, ctx)!;
    const p1 = resolveVertex({ kind: "led", led: 0, leg: 1 }, ctx)!;
    expect(p0).not.toEqual(p1);
    // leg 0 is on the LED's face `a`, leg 1 on face `b`, independent of gap A/B order
    expect(pointInFace(ctx.faces, p0)).toBe(led.a);
    expect(pointInFace(ctx.faces, p1)).toBe(led.b);
  });

  it("refuses an LED vertex whose hinge the pattern no longer has", { timeout: 20_000 }, () => {
    const ctx = onHouse(0);
    ctx.circuit.leds = [ledOf(0, 9999)]; // no such pair of adjacent faces
    expect(resolveVertex({ kind: "led", led: 0, leg: 0 }, ctx)).toBeNull();
    expect(resolveVertex({ kind: "led", led: 4, leg: 0 }, ctx)).toBeNull();
    // An LED naming a part the library does not have cannot be seated either.
    const unknown = onHouse(0);
    unknown.circuit.leds[0]!.component = "NOT_A_LED";
    expect(resolveVertex({ kind: "led", led: 0, leg: 0 }, unknown)).toBeNull();
  });

  it("puts a battery vertex on the battery's own face, and moves it when the battery moves", { timeout: 20_000 }, () => {
    const ctx = onHouse(0);
    const pwr = resolveVertex({ kind: "battery", side: "pwr" }, ctx)!;
    const gnd = resolveVertex({ kind: "battery", side: "gnd" }, ctx)!;
    expect(pwr).not.toEqual(gnd);
    const moved = onHouse(3);
    expect(resolveVertex({ kind: "battery", side: "pwr" }, moved)).not.toEqual(pwr);
  });

  it("puts a battery vertex on the pole the router places for that side", { timeout: 20_000 }, () => {
    // each battery side must match the pole the router lays there, nothing downstream rechecks it
    const ctx = onHouse(0);
    const face = ctx.faces[ctx.circuit.battery!.face]!;
    const term = batteryTerminals(face.centroid, patternDiag(ctx.faces), face.poly, ctx.tapeW);
    expect(resolveVertex({ kind: "battery", side: "pwr" }, ctx)).toEqual(term.pwr);
    expect(resolveVertex({ kind: "battery", side: "gnd" }, ctx)).toEqual(term.gnd);
    expect(term.pwr).not.toEqual(term.gnd);
  });

  it("refuses a battery vertex when there is no battery, or its face has gone", () => {
    expect(resolveVertex({ kind: "battery", side: "pwr" }, bare())).toBeNull();
    const ctx = onHouse(0);
    ctx.circuit.battery = { face: 9999 };
    expect(resolveVertex({ kind: "battery", side: "gnd" }, ctx)).toBeNull();
  });

  it("resolves the whole circuit's wires the same way twice, to the last decimal", { timeout: 20_000 }, () => {
    // canvas and export resolve separately and must agree exactly
    const ctx = onHouse(0, { parts: [{ component: "R_1206", x: 12, y: 8 }] });
    ctx.circuit.wires = [
      {
        id: "w1",
        pts: [
          { kind: "battery", side: "pwr" },
          { kind: "free", x: 20, y: 20 },
          { kind: "led", led: 0, leg: 0 },
        ],
      },
      { id: "w2", net: "gnd", width: 1.25, pts: [{ kind: "pad", part: 0, pad: "1" }, { kind: "pad", part: 0, pad: "2" }] },
      { id: "dangling", pts: [{ kind: "pad", part: 7, pad: "1" }, { kind: "free", x: 1, y: 1 }] },
    ];
    const first = manualTraces(ctx);
    const second = manualTraces(ctx);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    // wire that dropped below two points is omitted, the other two pass
    expect(first.map((t) => t.net)).toEqual(["w1", "gnd"]);
    expect(first[0]!.pts).toHaveLength(3);
  });

  it("gives two unnamed wires two different nets, so neither is folded into the other", () => {
    // `net ?? id` keeps unnamed wires distinct, or countNetCrossings would skip their crossings
    const ctx = bare();
    ctx.circuit.wires = [
      { id: "w1", pts: [{ kind: "free", x: 0, y: 0 }, { kind: "free", x: 10, y: 0 }] },
      { id: "w2", pts: [{ kind: "free", x: 5, y: -5 }, { kind: "free", x: 5, y: 5 }] },
    ];
    const [a, b] = manualTraces(ctx);
    expect(a!.net).not.toBe(b!.net);
    // a named wire keeps its name next to an unnamed one
    ctx.circuit.wires[1]!.net = "gnd";
    const named = manualTraces(ctx);
    expect(named.map((t) => t.net)).toEqual(["w1", "gnd"]);
  });

  it("keeps an unnamed wire off a net that happens to share its id", () => {
    // a wire's fallback id can collide with a declared net id like `w1`
    const ctx = bare();
    ctx.circuit.nets = [{ id: "w1", name: "SDA" }, { id: "pwr", name: "PWR" }];
    ctx.circuit.wires = [
      { id: "w1", pts: [{ kind: "free", x: 0, y: 0 }, { kind: "free", x: 10, y: 0 }] },
      { id: "pwr", pts: [{ kind: "free", x: 0, y: 5 }, { kind: "free", x: 10, y: 5 }] },
      { id: "w3", pts: [{ kind: "free", x: 0, y: 9 }, { kind: "free", x: 10, y: 9 }] },
    ];
    const nets = manualTraces(ctx).map((t) => t.net);
    expect(nets).not.toContain("w1");
    expect(nets).not.toContain("pwr");
    expect(new Set(nets).size).toBe(3);
    expect(nets[2]).toBe("w3"); // no clash, no change
  });

  it("gives no runs for a circuit that has no wires", () => {
    expect(manualTraces(bare())).toEqual([]);
    const ctx = bare();
    ctx.circuit.wires = [];
    expect(manualTraces(ctx)).toEqual([]);
  });
});
