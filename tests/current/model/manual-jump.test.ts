/** Hand-drawn jumps: pair set only when both ends sit on one cut's lips, else -1, lands always emitted. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  jumpLandTraces,
  manualJumps,
  resolveJump,
  type JumpContext,
  type ManualJump,
} from "../../../src/model/manual-jump.js";
import { cloneCircuit } from "../../../src/model/circuit-commands.js";
import { foldAdjacency, type LipPairFlat } from "../../../src/model/fold-adjacency.js";
import {
  flatFaces,
  gapGraph,
  pointInFace,
  type Circuit,
  type Vec2,
} from "../../../src/model/electronics.js";
import { tapeWidthFor } from "../../../src/model/electronics-routing.js";
import type { WireVertex } from "../../../src/model/manual-wire.js";

const EXAMPLES = new URL("../../../public/examples/", import.meta.url).pathname;

/** Rim pair whose lips lie furthest apart flat, the case jumps exist for */
const RIM_PAIR = 0;
/** Second pair, for an end on a lip of a different cut */
const OTHER_PAIR = 5;

/** Inset of a hand-placed end into its face, well within a 1.5-unit tape's reach */
const INSET = 1;

interface Shade extends JumpContext {
  pairs: LipPairFlat[];
}

function shade(over: Partial<Circuit> = {}): Shade {
  const fold = JSON.parse(readFileSync(`${EXAMPLES}desk-lamp-shade.fkld`, "utf8"));
  const faces = flatFaces(fold);
  const adjacency = foldAdjacency(fold, faces);
  return {
    faces,
    gaps: gapGraph(fold, faces).gaps,
    tapeW: tapeWidthFor(faces),
    adjacency,
    pairs: adjacency.pairs,
    circuit: { leds: [], battery: null, ...over },
  };
}

const lerp = (a: Vec2, b: Vec2, u: number): Vec2 => ({ x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u });

/** Point on a lip at `u`, pulled INSET toward the face centroid so it lands on material */
function onLip(ctx: Shade, pair: number, side: "A" | "B", u = 0.5): WireVertex {
  const p = ctx.pairs[pair]!;
  const lip = side === "A" ? p.lipA : p.lipB;
  const face = ctx.faces[side === "A" ? p.faceA : p.faceB]!;
  const at = lerp(lip[0], lip[1], u);
  const dx = face.centroid.x - at.x, dy = face.centroid.y - at.y;
  const L = Math.hypot(dx, dy);
  return { kind: "free", x: at.x + (dx / L) * INSET, y: at.y + (dy / L) * INSET };
}

const unit = (v: Vec2 | undefined): number => Math.hypot(v!.x, v!.y);

describe("model/manual-jump", () => {
  it("reads the pair off the two lips the author's ends sit on", () => {
    const ctx = shade();
    const j: ManualJump = { id: "j1", a: onLip(ctx, RIM_PAIR, "A"), b: onLip(ctx, RIM_PAIR, "B"), net: "gnd" };

    const resolved = resolveJump(j, ctx)!;

    expect(resolved.pair).toBe(RIM_PAIR);
    expect(resolved.source).toBe("drawn");
    expect(resolved.id).toBe("j1");
    expect(resolved.net).toBe("gnd");
    // lip directions are unit vectors so callers can scale by half width
    expect(unit(resolved.dirA)).toBeCloseTo(1, 12);
    expect(unit(resolved.dirB)).toBeCloseTo(1, 12);
  });

  it("carries its own id as its net when the author has not named one", () => {
    // same id floor as ManualWire.net: two unnamed jumps must stay separate nets
    const ctx = shade();
    const j: ManualJump = { id: "j7", a: onLip(ctx, RIM_PAIR, "A"), b: onLip(ctx, RIM_PAIR, "B") };

    expect(resolveJump(j, ctx)!.net).toBe("j7");
  });

  it("resolves ends on two different cuts, and says so with pair -1", () => {
    // still resolved, the rule layer explains why it fails
    const ctx = shade();
    const j: ManualJump = { id: "j1", a: onLip(ctx, RIM_PAIR, "A"), b: onLip(ctx, OTHER_PAIR, "A"), net: "gnd" };

    const resolved = resolveJump(j, ctx)!;

    expect(resolved.pair).toBe(-1);
    expect(resolved.dirA).toBeUndefined();
    expect(resolved.dirB).toBeUndefined();
    expect(resolved.net).toBe("gnd");
  });

  it("refuses a pair when both ends sit on the same lip of one cut", () => {
    // a jump from a lip to itself crosses nothing, so it is not adjacent either
    const ctx = shade();
    const j: ManualJump = {
      id: "j1",
      a: onLip(ctx, RIM_PAIR, "A", 0.25),
      b: onLip(ctx, RIM_PAIR, "A", 0.75),
    };

    expect(resolveJump(j, ctx)!.pair).toBe(-1);
  });

  it("drops a jump whose end names a part that is not in the circuit", () => {
    // a jump with one end missing is dropped whole, unlike a wire
    const ctx = shade();
    const j: ManualJump = { id: "j1", a: { kind: "pad", part: 3, pad: "1" }, b: onLip(ctx, RIM_PAIR, "B") };

    expect(resolveJump(j, ctx)).toBeNull();
  });

  it("lays two solder lands, on material, one per end", () => {
    const ctx = shade();
    const j: ManualJump = { id: "j1", a: onLip(ctx, RIM_PAIR, "A"), b: onLip(ctx, RIM_PAIR, "B"), net: "gnd" };
    const resolved = resolveJump(j, ctx)!;

    const lands = jumpLandTraces([resolved], ctx.tapeW, ctx.faces);

    expect(lands).toHaveLength(2);
    for (const land of lands) {
      expect(land.pts).toHaveLength(2);
      expect(land.width).toBe(ctx.tapeW);
      expect(land.net).toBe("gnd");
      for (const p of land.pts) expect(pointInFace(ctx.faces, p)).toBeGreaterThanOrEqual(0);
    }
    // each land starts at its end and reaches at least half a tape onto the sheet
    expect(lands[0]!.pts[0]).toEqual(resolved.a);
    expect(lands[1]!.pts[0]).toEqual(resolved.b);
    for (const land of lands) {
      const [p, q] = land.pts as [Vec2, Vec2];
      expect(Math.hypot(q.x - p.x, q.y - p.y)).toBeGreaterThanOrEqual(ctx.tapeW * 0.5 - 1e-9);
    }
  });

  it("still lays a land for an end that is off the material, rather than losing the copper", () => {
    // off the sheet: the half-tape stub lets jump-rules.ts report it as unanchored
    const ctx = shade();
    const off: Vec2 = { x: -10_000, y: -10_000 };
    const lands = jumpLandTraces(
      [{ a: off, b: off, net: "gnd", pair: -1, source: "drawn" }],
      ctx.tapeW,
      ctx.faces,
    );

    expect(lands).toHaveLength(2);
    for (const land of lands) {
      const [p, q] = land.pts as [Vec2, Vec2];
      expect(Math.hypot(q.x - p.x, q.y - p.y)).toBeCloseTo(ctx.tapeW * 0.5, 12);
      expect(pointInFace(ctx.faces, q)).toBe(-1);
    }
  });

  it("finds no jumps on a circuit that has never had one", () => {
    expect(manualJumps(shade())).toEqual([]);
  });

  it("resolves every jump on the circuit, in order", () => {
    const base = shade();
    const ctx = shade({
      jumps: [
        { id: "j1", a: onLip(base, RIM_PAIR, "A"), b: onLip(base, RIM_PAIR, "B"), net: "gnd" },
        { id: "j2", a: { kind: "pad", part: 3, pad: "1" }, b: onLip(base, RIM_PAIR, "B") },
        { id: "j3", a: onLip(base, OTHER_PAIR, "A"), b: onLip(base, OTHER_PAIR, "B") },
      ],
    });

    const jumps = manualJumps(ctx);

    // dangling jump dropped, the rest keep drawing order
    expect(jumps.map((j) => j.id)).toEqual(["j1", "j3"]);
    expect(jumps.map((j) => j.pair)).toEqual([RIM_PAIR, OTHER_PAIR]);
  });

  it("keeps jumps through a clone, as copies", () => {
    // cloneCircuit drops any field it does not name, so jumps must be copied explicitly
    const circuit: Circuit = {
      leds: [],
      battery: null,
      jumps: [{ id: "j1", a: { kind: "free", x: 1, y: 2 }, b: { kind: "pad", part: 0, pad: "1" }, net: "gnd" }],
    };

    const cloned = cloneCircuit(circuit);

    expect(cloned.jumps).toEqual(circuit.jumps);
    expect(cloned.jumps![0]).not.toBe(circuit.jumps![0]);
    expect(cloned.jumps![0]!.a).not.toBe(circuit.jumps![0]!.a);
    (cloned.jumps![0]!.a as { x: number }).x = 99;
    cloned.jumps![0]!.net = "pwr";
    expect(circuit.jumps![0]!.a).toEqual({ kind: "free", x: 1, y: 2 });
    expect(circuit.jumps![0]!.net).toBe("gnd");
  });
});
