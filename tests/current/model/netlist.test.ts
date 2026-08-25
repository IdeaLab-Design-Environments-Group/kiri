/** Netlist entries become router points or faults, never nothing */
import { describe, expect, it } from "vitest";
import { defaultTerminals, resolveNetlist, padPosition } from "../../../src/model/netlist.js";
import type { Circuit } from "../../../src/model/electronics.js";
import { TAPE_MM } from "../../../src/model/electronics-routing.js";
import { BatteryContact_Keystone_555, LED_1206, R_1206, SW_SPDT } from "../../../src/model/footprints.generated.js";
import { padAt, terminals } from "../../../src/model/footprint.js";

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


  describe("defaults for a newly placed part", () => {
    const RAILS = [{ id: "pwr" }, { id: "gnd" }];

    it("puts a two-pad part across the supply, one pad on each rail", () => {
      // LED dropped on a tile gets PWR and GND terminals by default
      const t = defaultTerminals(3, LED_1206, RAILS);
      const names = terminals(LED_1206).map(([n]) => n);
      expect(t).toEqual([
        { part: 3, pad: names[0], net: "pwr" },
        { part: 3, pad: names[1], net: "gnd" },
      ]);
    });

    it("guesses nothing for a part with more than two pads", () => {
      // no default terminals for three-pad parts, PWR/GND on two of them could be a short
      expect(defaultTerminals(0, SW_SPDT, RAILS)).toEqual([]);
      expect(terminals(SW_SPDT).length).toBeGreaterThan(2);
    });

    it("guesses nothing when the rails are gone, rather than naming a net that does not exist", () => {
      // no defaults if the seeded rails are missing
      expect(defaultTerminals(0, R_1206, [{ id: "sda" }, { id: "scl" }])).toEqual([]);
      expect(defaultTerminals(0, R_1206, [{ id: "pwr" }])).toEqual([]);
      expect(defaultTerminals(0, R_1206, [])).toEqual([]);
    });

    it("names pads the footprint really has, so the assignment resolves", () => {
      // default pair read from the footprint, e.g. "1" and "1_1" on this contact
      const odd = defaultTerminals(0, BatteryContact_Keystone_555, RAILS);
      expect(odd.map((x) => x.pad)).toEqual(["1", "1_1"]);

      const t = defaultTerminals(0, LED_1206, RAILS);
      const real = new Set(terminals(LED_1206).map(([n]) => n));
      for (const x of t) expect(real.has(x.pad)).toBe(true);
      const circuit: Circuit = {
        leds: [], battery: null,
        nets: [{ id: "pwr", name: "PWR" }, { id: "gnd", name: "GND" }],
        parts: [{ component: "LED_1206", x: 0, y: 0, free: true }],
        terminals: defaultTerminals(0, LED_1206, RAILS),
      };
      // default resolves cleanly, one LED alone leaves only single-terminal-net faults
      const faults = resolveNetlist(circuit, 1, TAPE_MM).faults;
      expect(faults.map((f) => f.kind)).toEqual(["single-terminal-net", "single-terminal-net"]);
    });
  });
});
