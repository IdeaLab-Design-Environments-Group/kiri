/** Netlist entries become router points or faults, never nothing */
import { describe, expect, it } from "vitest";
import { resolveNetlist, padPosition } from "../../../src/model/netlist.js";
import type { Circuit, PlacedPart, Vec2 } from "../../../src/model/electronics.js";
import { TAPE_MM, partFit } from "../../../src/model/electronics-routing.js";
import { BatteryContact_Keystone_555, LED_1206, R_1206, SW_SPDT } from "../../../src/model/footprints.generated.js";
import { Module_XIAO_Generic_SocketSMD } from "../../../src/model/footprints.rest.generated.js";
import { padAt, padNamed, padSize, terminals } from "../../../src/model/footprint.js";
import { partShape } from "../../../src/model/copper-svg-export.js";

/** Full 3.25mm tape, so pattern units are millimetres */
const TAPE_W = TAPE_MM;

function circuit(over: Partial<Circuit> = {}): Circuit {
  return {
    leds: [],
    battery: null,
    parts: [
      { component: "R_1206", x: 10, y: 0 },
      { component: "LED_1206", x: 20, y: 0 },
    ],
    nets: [{ id: "n1", name: "PWR" }],
    terminals: [
      { part: 0, pad: "1", net: "n1" },
      { part: 1, pad: "1", net: "n1" },
    ],
    ...over,
  };
}

describe("model/netlist", () => {
  it("puts a pad where the part is, offset by the pad's own place on the footprint", () => {
    // footprint mm to pattern units, at 3.25mm tape they coincide
    const at = padPosition({ component: "R_1206", x: 10, y: 4 }, R_1206, "1", TAPE_W, TAPE_MM)!;
    const local = padAt(R_1206["1"]!);
    expect(at.x).toBeCloseTo(10 + local.x, 9);
    expect(at.y).toBeCloseTo(4 + local.y, 9);
    // pads are the footprint pitch apart
    const b = padPosition({ component: "R_1206", x: 10, y: 4 }, R_1206, "2", TAPE_W, TAPE_MM)!;
    expect(Math.hypot(b.x - at.x, b.y - at.y)).toBeCloseTo(Math.abs(padAt(R_1206["2"]!).x - local.x), 9);
  });

  it("turns a flipped part through half a turn, not through a mirror", () => {
    // flip is a half turn, a mirror would reverse pad order on polarised parts
    const up = padPosition({ component: "R_1206", x: 0, y: 0 }, R_1206, "1", TAPE_W, TAPE_MM)!;
    const over = padPosition({ component: "R_1206", x: 0, y: 0, flip: true }, R_1206, "1", TAPE_W, TAPE_MM)!;
    expect(over.x).toBeCloseTo(-up.x, 9);
    expect(over.y).toBeCloseTo(-up.y, 9);
  });

  it("resolves a well-formed netlist into one net with its two points, and no faults", () => {
    const { nets, faults } = resolveNetlist(circuit(), TAPE_W, TAPE_MM);
    expect(faults).toEqual([]);
    expect(nets).toHaveLength(1);
    expect(nets[0]!.name).toBe("PWR");
    expect(nets[0]!.points.map((p) => [p.part, p.pad])).toEqual([
      [0, "1"],
      [1, "1"],
    ]);
    // And each point is where that pad actually is, not where the part's origin is.
    const first = nets[0]!.points[0]!;
    expect(first.at.x).toBeCloseTo(10 + padAt(R_1206["1"]!).x, 9);
    // padWidth is the pad's smaller footprint dimension, scaled like its position
    const size = padSize(R_1206["1"]!);
    expect(first.padWidth).toBeCloseTo(Math.min(size.w, size.h), 9);
  });

  it("keeps the author's order, for nets and for the points within one", () => {
    // keep declared order, the router does its own ordering
    const c = circuit({
      nets: [
        { id: "b", name: "GND" },
        { id: "a", name: "PWR" },
      ],
      terminals: [
        { part: 1, pad: "2", net: "b" },
        { part: 0, pad: "2", net: "b" },
        { part: 0, pad: "1", net: "a" },
        { part: 1, pad: "1", net: "a" },
      ],
    });
    const { nets } = resolveNetlist(c, TAPE_W, TAPE_MM);
    expect(nets.map((n) => n.name)).toEqual(["GND", "PWR"]);
    expect(nets[0]!.points.map((p) => p.part)).toEqual([1, 0]);
  });

  describe("faults — every bad entry is reported, never dropped", () => {
    const fault = (over: Partial<Circuit>): ReturnType<typeof resolveNetlist>["faults"] =>
      resolveNetlist(circuit(over), TAPE_W, TAPE_MM).faults;

    it("names a terminal pointing at a net that does not exist", () => {
      const f = fault({ terminals: [{ part: 0, pad: "1", net: "ghost" }] });
      expect(f.some((x) => x.kind === "no-such-net" && x.net === "ghost")).toBe(true);
    });

    it("names a terminal pointing past the end of the part list", () => {
      const f = fault({ terminals: [{ part: 9, pad: "1", net: "n1" }] });
      expect(f.some((x) => x.kind === "no-such-part" && x.part === 9)).toBe(true);
    });

    it("names a pad the footprint does not have", () => {
      const f = fault({ terminals: [{ part: 0, pad: "47", net: "n1" }] });
      const hit = f.find((x) => x.kind === "no-such-pad");
      expect(hit?.pad).toBe("47");
      expect(hit?.why).toContain("R_1206");
    });

    it("names a part whose component is not in the library", () => {
      const f = fault({
        parts: [{ component: "NOT_A_REAL_PART", x: 0, y: 0 }],
        terminals: [{ part: 0, pad: "1", net: "n1" }],
      });
      expect(f.some((x) => x.kind === "unknown-component")).toBe(true);
    });

    it("refuses to put one pad on two nets, and says which pad", () => {
      // second assignment of a pad is rejected, the first still routes
      const f = fault({
        nets: [
          { id: "n1", name: "PWR" },
          { id: "n2", name: "GND" },
        ],
        terminals: [
          { part: 0, pad: "1", net: "n1" },
          { part: 1, pad: "1", net: "n1" },
          { part: 0, pad: "1", net: "n2" },
          { part: 1, pad: "2", net: "n2" },
        ],
      });
      const hit = f.find((x) => x.kind === "duplicate-terminal");
      expect(hit?.part).toBe(0);
      expect(hit?.pad).toBe("1");
    });

    it("leaves a doubly-assigned pad on the net that kept it", () => {
      // the pad obstacle belongs to the accepted net, or the rejected net's legs run over it
      const { pads } = resolveNetlist(circuit({
        nets: [
          { id: "n1", name: "PWR" },
          { id: "n2", name: "GND" },
        ],
        terminals: [
          { part: 0, pad: "1", net: "n1" },
          { part: 1, pad: "1", net: "n1" },
          { part: 0, pad: "1", net: "n2" },
          { part: 1, pad: "2", net: "n2" },
        ],
      }), TAPE_W, TAPE_MM);
      expect(pads.find((p) => p.part === 0 && p.pad === "1")?.net).toBe("n1");
    });

    it("refuses two nets on two pads of one pin", () => {
      // `1` and `1_1` are one piece of metal (padPin), different nets on them is a short
      const { faults, nets } = resolveNetlist(circuit({
        parts: [{ component: "SeeedStudio_XIAO_ESP32C3", x: 0, y: 0, free: true }],
        nets: [
          { id: "a", name: "A" },
          { id: "b", name: "B" },
        ],
        terminals: [
          { part: 0, pad: "1", net: "a" },
          { part: 0, pad: "2", net: "a" },
          { part: 0, pad: "1_1", net: "b" },
          { part: 0, pad: "3", net: "b" },
        ],
      }), TAPE_W, TAPE_MM);
      expect(faults.some((x) => x.kind === "duplicate-terminal" && x.pad === "1_1")).toBe(true);
      expect(nets.flatMap((n) => n.points).some((p) => p.pad === "1_1")).toBe(false);
    });

    it("joins two coincident pads of one pin once, rather than with a strip of no length", () => {
      // XIAO 1 and 1_1 both wired give one point
      const c = circuit({
        parts: [
          { component: "SeeedStudio_XIAO_ESP32C3", x: 0, y: 0, free: true },
          { component: "R_1206", x: 40, y: 0, free: true },
        ],
        terminals: [
          { part: 0, pad: "1", net: "n1" }, { part: 0, pad: "1_1", net: "n1" }, { part: 1, pad: "1", net: "n1" },
        ],
      });
      const { nets, faults } = resolveNetlist(c, TAPE_W, TAPE_MM);
      expect(faults).toEqual([]);
      expect(nets[0]!.points.map((p) => `${p.part}:${p.pad}`)).toEqual(["0:1", "1:1"]);
    });

    it("reports a net with one terminal, and leaves it out of the routing set", () => {
      // a net with one pad would route as a zero-length success
      const c = circuit({ terminals: [{ part: 0, pad: "1", net: "n1" }] });
      const { nets, faults } = resolveNetlist(c, TAPE_W, TAPE_MM);
      expect(nets).toEqual([]);
      expect(faults.some((x) => x.kind === "single-terminal-net" && x.why.includes("one terminal"))).toBe(true);
    });

    it("reports an empty net differently from a one-terminal net", () => {
      const c = circuit({ terminals: [] });
      const f = resolveNetlist(c, TAPE_W, TAPE_MM).faults;
      expect(f.some((x) => x.kind === "single-terminal-net" && x.why.includes("no terminals"))).toBe(true);
    });

    it("keeps a one-terminal net when the bus has already laid its rail", () => {
      // a single pad on a rail net is a tap request
      const c = circuit({ terminals: [{ part: 0, pad: "1", net: "n1" }] });
      const { nets, faults } = resolveNetlist(c, TAPE_W, TAPE_MM, new Set(["n1"]));
      expect(nets.map((n) => n.name)).toEqual(["PWR"]);
      expect(nets[0]!.points).toHaveLength(1);
      expect(faults).toEqual([]);
    });

    it("still reports an empty net when its rail exists, because there is nothing to tap", () => {
      // a rail net with no pads is still a fault
      const c = circuit({ terminals: [] });
      const f = resolveNetlist(c, TAPE_W, TAPE_MM, new Set(["n1"])).faults;
      expect(f.some((x) => x.kind === "single-terminal-net" && x.why.includes("no terminals"))).toBe(true);
    });

    it("names a part placed at a non-finite point or turn, and leaves its pads out", () => {
      // NaN coordinates must be reported as a fault
      const bad: Partial<PlacedPart>[] = [
        { x: NaN }, { y: Infinity }, { free: true, rot: NaN }, { free: true, rot: "90" as unknown as number },
      ];
      for (const over of bad) {
        const c = circuit({
          parts: [{ component: "R_1206", x: 10, y: 0, ...over }, { component: "LED_1206", x: 20, y: 0 }],
        });
        const { nets, faults, pads, fields } = resolveNetlist(c, TAPE_W, TAPE_MM);
        expect(faults.some((x) => x.kind === "bad-placement" && x.part === 0)).toBe(true);
        expect(nets.flatMap((n) => n.points).some((p) => p.part === 0)).toBe(false);
        expect(pads.some((p) => p.part === 0)).toBe(false);
        for (const v of [...pads.map((p) => p.at), ...fields.map((f) => f.at)]) {
          expect(Number.isFinite(v.x) && Number.isFinite(v.y)).toBe(true);
        }
      }
    });

    it("names a net id declared twice, and routes that net once", () => {
      const c = circuit({ nets: [{ id: "n1", name: "PWR" }, { id: "n1", name: "VCC" }] });
      const { nets, faults } = resolveNetlist(c, TAPE_W, TAPE_MM);
      expect(nets.map((n) => n.name)).toEqual(["PWR"]);
      expect(nets[0]!.points).toHaveLength(2);
      expect(faults.some((x) => x.kind === "duplicate-net" && x.net === "n1")).toBe(true);
    });

    it("names a battery pad that does not exist, even on a net the bus lays a rail for", () => {
      const c = circuit({ terminals: [{ part: -1, pad: "X", net: "n1" }] });
      const pads = { pwr: { x: 0, y: 0 }, gnd: { x: 5, y: 0 } };
      const f = resolveNetlist(c, TAPE_W, TAPE_MM, new Set(["n1"]), pads).faults;
      expect(f.some((x) => x.kind === "no-such-part" && x.part === -1 && x.pad === "X")).toBe(true);
    });

    it("keeps routing the good nets when another one is broken", () => {
      // A fault in one net must not cost the user the rest of the circuit.
      const c = circuit({
        nets: [
          { id: "n1", name: "PWR" },
          { id: "bad", name: "SDA" },
        ],
        terminals: [
          { part: 0, pad: "1", net: "n1" },
          { part: 1, pad: "1", net: "n1" },
          { part: 0, pad: "99", net: "bad" },
        ],
      });
      const { nets, faults } = resolveNetlist(c, TAPE_W, TAPE_MM);
      expect(nets.map((n) => n.name)).toEqual(["PWR"]);
      expect(faults).toHaveLength(2); // the bad pad, and SDA left with nothing on it
    });
  });

  it("treats a circuit with no nets as the two-rail bus, not as an empty netlist", () => {
    // files without nets resolve to nothing
    const { nets, faults } = resolveNetlist({ leds: [], battery: null }, TAPE_W, TAPE_MM);
    expect(nets).toEqual([]);
    expect(faults).toEqual([]);
  });

  it("will not take a net assignment on a mounting peg", () => {
    // pegs carry no signal, SW_SPDT has two, so this tells terminals() from all keys
    const pegs = Object.keys(SW_SPDT).filter((n) => !terminals(SW_SPDT).some(([t]) => t === n));
    expect(pegs).toContain("_1"); // the fixture is only meaningful while the peg is really there

    const c = circuit({
      parts: [{ component: "SW_SPDT", x: 0, y: 0 }, { component: "R_1206", x: 10, y: 0 }],
      terminals: [
        { part: 0, pad: "_1", net: "n1" },
        { part: 1, pad: "1", net: "n1" },
      ],
    });
    const { nets, faults } = resolveNetlist(c, TAPE_W, TAPE_MM);
    expect(faults.some((x) => x.kind === "no-such-pad" && x.pad === "_1")).toBe(true);
    // And the peg never becomes a point, so nothing downstream can route to it.
    expect(nets.flatMap((n) => n.points).some((p) => p.pad === "_1")).toBe(false);
  });

  it("refuses to place a mechanical pad even when asked for one directly", () => {
    // padPosition returns null for a peg too
    expect(padPosition({ component: "SW_SPDT", x: 0, y: 0 }, SW_SPDT, "_1", TAPE_W, TAPE_MM)).toBeNull();
    expect(padPosition({ component: "SW_SPDT", x: 0, y: 0 }, SW_SPDT, "2", TAPE_W, TAPE_MM)).not.toBeNull();
  });

  describe("a free part on a two-row footprint", () => {
    // padPosition must apply rot and the rowShape anchor pad like the canvas does
    const fp = Module_XIAO_Generic_SocketSMD;

    /** Pad centre as the canvas draws it, same construction as freeParts() */
    function drawnCentre(cx: number, cy: number, rot: number, flip: boolean | undefined, padName: string): Vec2 {
      const half = ((partFit(fp).gap * TAPE_W) / TAPE_MM) / 2;
      const th = (rot * Math.PI) / 180;
      const ux = Math.cos(th), uy = Math.sin(th);
      const a = { x: cx - ux * half, y: cy - uy * half };
      const b = { x: cx + ux * half, y: cy + uy * half };
      const shape = partShape(fp, a, b, flip)!;
      const lead = shape.leads.find((l) => l.name === padName)!;
      return { x: (lead.a.x + lead.b.x) / 2, y: (lead.a.y + lead.b.y) / 2 };
    }

    it.each([0, 90, 137, -40])("routes pad 1 to where it is drawn, turned %s°", (rot) => {
      const part = { component: "Module_XIAO_Generic_SocketSMD", x: 5, y: -2, free: true, rot };
      const routed = padPosition(part, fp, "1", TAPE_W, TAPE_MM)!;
      const drawn = drawnCentre(5, -2, rot, undefined, "1");
      expect(routed.x).toBeCloseTo(drawn.x, 6);
      expect(routed.y).toBeCloseTo(drawn.y, 6);
    });

    it("does not confuse pad 1 with pad 7 once rotated", () => {
      // the reported symptom: unrotated pad "1" landed near drawn pad "7"
      const part = { component: "Module_XIAO_Generic_SocketSMD", x: 0, y: 0, free: true, rot: 55 };
      const pad1 = padPosition(part, fp, "1", TAPE_W, TAPE_MM)!;
      const drawn7 = drawnCentre(0, 0, 55, undefined, "7");
      expect(Math.hypot(pad1.x - drawn7.x, pad1.y - drawn7.y)).toBeGreaterThan(1);
      const drawn1 = drawnCentre(0, 0, 55, undefined, "1");
      expect(pad1.x).toBeCloseTo(drawn1.x, 6);
      expect(pad1.y).toBeCloseTo(drawn1.y, 6);
    });

    it("turns a seated part by its stored angle, and leaves one saved without an angle exactly where it was", () => {
      // seated parts store the run angle (set by electronics-modal.ts on drop) and use rot like free parts
      const turned = padPosition({ component: "Module_XIAO_Generic_SocketSMD", x: 0, y: 0, rot: 90 }, fp, "1", TAPE_W, TAPE_MM)!;
      const upright = padPosition({ component: "Module_XIAO_Generic_SocketSMD", x: 0, y: 0, rot: 0 }, fp, "1", TAPE_W, TAPE_MM)!;
      expect(Math.hypot(turned.x - upright.x, turned.y - upright.y)).toBeGreaterThan(0);

      // circuits saved before seated parts had an angle keep their old placement
      const legacy = padPosition({ component: "Module_XIAO_Generic_SocketSMD", x: 0, y: 0 }, fp, "1", TAPE_W, TAPE_MM)!;
      const local = padAt(padNamed(fp, "1"));
      expect(legacy.x).toBeCloseTo((local.x * TAPE_W) / TAPE_MM, 9);
      expect(legacy.y).toBeCloseTo((local.y * TAPE_W) / TAPE_MM, 9);
    });
  });

});
