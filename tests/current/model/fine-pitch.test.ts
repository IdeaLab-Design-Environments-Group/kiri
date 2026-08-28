/** Copper to parts with pins closer than the tape width, e.g. 2.54mm header vs 3.25mm tape */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { flatFaces, gapGraph, type Circuit, type Vec2 } from "../../../src/model/electronics.js";
import {
  landingWidthFor, narrowedTo, partFit, planRoutes, tapeMmFor, tapeWidthFor, weedGapFor, type PadField,
} from "../../../src/model/electronics-routing.js";
import { padPin, padPosition, resolveNetlist } from "../../../src/model/netlist.js";
import { partShape, stripOutline } from "../../../src/model/copper-svg-export.js";
import { footprintById } from "../../../src/model/library.js";
import { nearestTerminalMm, terminals } from "../../../src/model/footprint.js";
import { DEFAULT_SHEET, minWebMm } from "../../../src/model/fold-strain.js";
import { planNets } from "../../../src/model/net-routing.js";

const EXAMPLES = new URL("../../../public/examples/", import.meta.url).pathname;
const XIAO = "SeeedStudio_XIAO_ESP32C3";

function load(name: string) {
  const fold = JSON.parse(readFileSync(`${EXAMPLES}${name}`, "utf8"));
  const faces = flatFaces(fold);
  return { faces, gaps: gapGraph(fold, faces).gaps, tapeW: tapeWidthFor(faces), tapeMm: tapeMmFor(faces) };
}

/** XIAO, two nets on adjacent pins crossing to opposite pads: legs one pitch apart, over no pad. */
function xiaoOnTwoNets(at: Vec2): Circuit {
  return {
    leds: [],
    battery: null,
    parts: [
      { component: XIAO, x: at.x, y: at.y, free: true, rot: 0 },
      { component: "C_1206", ...outboard(at, "1"), free: true, rot: 0 },
      { component: "C_1206", ...outboard(at, "2"), free: true, rot: 0 },
    ],
    nets: [
      { id: "n1", name: "N1", color: "#1f6feb" },
      { id: "n2", name: "N2", color: "#16a34a" },
    ],
    terminals: [
      { part: 0, pad: "1", net: "n1" },
      { part: 1, pad: "2", net: "n1" },
      { part: 0, pad: "2", net: "n2" },
      { part: 2, pad: "2", net: "n2" },
    ],
  };
}

/** Segment to closed polygon distance, written here so the test does not reuse the router's copy. */
function minDistToPoly(a: Vec2, b: Vec2, poly: Vec2[]): number {
  const on = (u: Vec2, v: Vec2, w: Vec2): number => {
    const dx = v.x - u.x, dy = v.y - u.y, l2 = dx * dx + dy * dy;
    const t = l2 < 1e-18 ? 0 : Math.max(0, Math.min(1, ((w.x - u.x) * dx + (w.y - u.y) * dy) / l2));
    return Math.hypot(w.x - (u.x + dx * t), w.y - (u.y + dy * t));
  };
  let d = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const p = poly[i]!, q = poly[(i + 1) % poly.length]!;
    d = Math.min(d, on(a, b, p), on(a, b, q), on(p, q, a), on(p, q, b));
  }
  return d;
}

/** Edge-to-edge distance between two sets of closed rings, in their units; 0 if any pair meets. */
function minRingDist(A: Vec2[][], B: Vec2[][]): number {
  const ptSeg = (p: Vec2, a: Vec2, b: Vec2): number => {
    const ax = b.x - a.x, ay = b.y - a.y, l2 = ax * ax + ay * ay;
    const t = l2 < 1e-18 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * ax + (p.y - a.y) * ay) / l2));
    return Math.hypot(p.x - (a.x + ax * t), p.y - (a.y + ay * t));
  };
  const crosses = (a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean => {
    const o = (p: Vec2, q: Vec2, r: Vec2): number =>
      (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
    return ((o(a, b, c) > 0) !== (o(a, b, d) > 0)) && ((o(c, d, a) > 0) !== (o(c, d, b) > 0));
  };
  const inRing = (p: Vec2, ring: Vec2[]): boolean => {
    let w = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const a = ring[i]!, b = ring[j]!;
      if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) w = !w;
    }
    return w;
  };
  let m = Infinity;
  for (const X of A) for (const Y of B) {
    if (X.some((p) => inRing(p, Y)) || Y.some((p) => inRing(p, X))) return 0;
    for (let i = 0; i < X.length; i++) {
      const a = X[i]!, b = X[(i + 1) % X.length]!;
      for (let j = 0; j < Y.length; j++) {
        const c = Y[j]!, d = Y[(j + 1) % Y.length]!;
        if (crosses(a, b, c, d)) return 0;
        m = Math.min(m, ptSeg(a, c, d), ptSeg(b, c, d), ptSeg(c, a, b), ptSeg(d, a, b));
      }
    }
  }
  return m;
}

/** Point 4mm outboard of a XIAO pin, in mm so it stays clear of the module on any tape roll. */
const OUTBOARD_MM = 4;

function outboard(at: Vec2, pad: string): { x: number; y: number } {
  const { tapeW, tapeMm } = load("house.fkld");
  const fp = footprintById(XIAO)!;
  const q = padPosition({ component: XIAO, x: at.x, y: at.y, free: true, rot: 0 }, fp, pad, tapeW, tapeMm)!;
  return { x: q.x - (OUTBOARD_MM * tapeW) / tapeMm, y: q.y };
}

describe("model/fine-pitch parts", () => {
  it("routes two nets to adjacent pins of a 2.54mm part, which a whole-tape-width clearance made impossible", () => {
    // smallest circuit for the reported bug: n2 got no copper, one stranded terminal blamed on n1
    const { faces, gaps } = load("house.fkld");
    const r = planRoutes(faces, gaps, xiaoOnTwoNets(faces[0]!.centroid));
    const nets = r.nets ?? [];
    expect(nets).toHaveLength(2);
    for (const n of nets) {
      expect(n.stranded, `net ${n.id}: ${n.why ?? ""}`).toHaveLength(0);
      expect(n.traces.length, `net ${n.id} laid no copper`).toBeGreaterThan(0);
    }
  });

  it("leaves a weedable web between them, because routing something that cannot be weeded is worse than refusing it", () => {
    // both nets routed without touching, measured on stripOutline outlines
    const { faces, gaps, tapeW, tapeMm } = load("house.fkld");
    const r = planRoutes(faces, gaps, xiaoOnTwoNets(faces[0]!.centroid));
    const rings = (id: string): Vec2[][] =>
      (r.nets ?? []).filter((n) => n.id === id).flatMap((n) =>
        n.traces.map((t) => stripOutline(t, tapeW, r.pads)).filter((g) => g.length >= 3));
    const webMm = minRingDist(rings("n1"), rings("n2")) * (tapeMm / tapeW);
    // legs land at exactly landingWidthFor's width, so the web sits at the floor, float slack
    expect(webMm).toBeGreaterThanOrEqual(minWebMm(DEFAULT_SHEET) - 1e-9);
  });

  it("holds two full-width runs exactly as far apart as it always did, so this is a generalisation and not a re-plan", () => {
    // gapNeeded = max((wA + wB) / 2, weed) equals the tape width for full-width runs, as before
    const { faces, gaps, tapeW } = load("house.fkld");
    const nets = [0, 1, 2].map((n) => ({
      id: `n${n}`,
      name: `N${n}`,
      // No `padWidth` anywhere, so every leg is planned at full tape width.
      points: [0, 1, 2].map((m) => ({
        part: m, pad: "1", at: faces[(n + m * 3) % faces.length]!.centroid,
      })),
    }));
    const r = planNets(nets, faces, gaps, tapeW);
    expect(r.traces.every((t) => t.widths === undefined)).toBe(true);
    expect(9 - r.nets.reduce((a, x) => a + x.stranded.length, 0)).toBe(7);
  });

  it("narrows a pad's landing to the room beside it, not merely to the pad's own size", () => {
    // XIAO 1.6mm pads on 2.54mm pitch leave a 0.94mm web, under 1.1375mm. Landing gives 1.4025mm
    const { faces, tapeW, tapeMm } = load("house.fkld");
    const { nets } = resolveNetlist(xiaoOnTwoNets(faces[0]!.centroid), tapeW, tapeMm, new Set());
    // XIAO pins only, the 1206 chips have a different pitch
    const widthsMm = nets
      .flatMap((n) => n.points)
      .filter((p) => p.part === 0)
      .map((p) => (p.padWidth ?? tapeW) * (tapeMm / tapeW));
    expect(widthsMm.length, "the XIAO's own two pins are not both in the netlist").toBe(2);
    for (const w of widthsMm) {
      // weed gap passed explicitly as the router does: the floor does not scale with the roll (weedGapFor)
      expect(w).toBeCloseTo(landingWidthFor(2.54, tapeMm, weedGapFor(tapeMm, tapeMm)), 3);
      expect(w).toBeLessThan(1.6); // the pad's own size
      expect(2.54 - w).toBeGreaterThanOrEqual(minWebMm(DEFAULT_SHEET) - 1e-9);
    }
  });

  it("refuses a leg that would cross the part's own pins rather than laying it", () => {
    // Pads are obstacles (padHitBy): a leg must not cross another net's pin or an unwired one.
    // Pin 1 to 14 passes 0.021mm from an unwired pin, so no width fits and the net is refused.
    const { faces, gaps, tapeW, tapeMm } = load("house.fkld");
    const at = faces[0]!.centroid;
    const circuit: Circuit = {
      leds: [], battery: null,
      parts: [{ component: XIAO, x: at.x, y: at.y, free: true, rot: 0 }],
      nets: [{ id: "n1", name: "N1", color: "#1f6feb" }],
      terminals: [{ part: 0, pad: "1", net: "n1" }, { part: 0, pad: "14", net: "n1" }],
    };
    const routed = planRoutes(faces, gaps, circuit);
    expect((routed.nets ?? []).flatMap((n) => n.stranded), "the leg across the module was laid")
      .not.toHaveLength(0);
    expect(routed.traces, "copper went down for a connection that cannot be made").toHaveLength(0);
    const { pads } = resolveNetlist(circuit, tapeW, tapeMm, new Set());
    // most crossed pads are unwired, which no net clearance test would see
    expect(pads.filter((p) => p.net === null).length, "no unwired pad, so that case is untested")
      .toBeGreaterThan(20);
  });

  it("keeps every leg it does lay clear of every pad that is not its own", () => {
    // laid copper clears every foreign pad by its own half-width, measured on the plan's outlines
    const { faces, gaps, tapeW, tapeMm } = load("house.fkld");
    const k = tapeMm / tapeW;
    const circuit = xiaoOnTwoNets(faces[0]!.centroid);
    const routed = planRoutes(faces, gaps, circuit);
    const { pads } = resolveNetlist(circuit, tapeW, tapeMm, new Set());
    expect(routed.traces.length, "nothing was laid, so what follows is vacuous").toBeGreaterThan(0);

    let checked = 0;
    for (const t of routed.traces) {
      for (let i = 1; i < t.pts.length; i++) {
        for (const pad of pads) {
          if (pad.net === t.net) continue;   // its own pads are what its legs land on
          // a pad on one of this net's own is the same pin under another name (padPin)
          if (circuit.terminals!.some(
            (q) => q.net === t.net && q.part === pad.part && padPin(q.pad) === padPin(pad.pad))) continue;
          const d = minDistToPoly(t.pts[i - 1]!, t.pts[i]!, pad.outline) * k;
          const half = (Math.max(t.widths?.[i - 1] ?? tapeW, t.widths?.[i] ?? tapeW) / 2) * k;
          expect(d, `net ${t.net} runs over ${pad.part}\u00b7${pad.pad}`).toBeGreaterThanOrEqual(half - 1e-9);
          checked++;
        }
      }
    }
    expect(checked, "no segment was measured against any pad").toBeGreaterThan(50);
  });

  it("does not count a pad's own duplicate as its neighbour, since the two are one piece of metal", () => {
    // parser mints 1 and 1_1 for a TH pad and its SMD twin, they are not neighbours
    const fp = footprintById(XIAO)!;
    const names = terminals(fp).map(([n]) => n);
    expect(names).toContain("1");
    expect(names).toContain("1_1");
    // nearest distinct neighbour is a pitch away
    expect(nearestTerminalMm(fp, "1")).toBeGreaterThan(1);
    expect(nearestTerminalMm(fp, "1")).toBeCloseTo(nearestTerminalMm(fp, "1_1"), 9);
  });

  it("keeps a run narrow for as long as it stands over the part, not just at the pad it ends on", () => {
    // narrowing only the endpoint left full-width copper by the next corridor node, covering neighbouring pins
    const tapeW = 1;
    const fields: PadField[] = [{ at: { x: 0, y: 0 }, safe: 0.4, reach: 2 }];
    expect(narrowedTo(tapeW, { x: 0, y: 0 }, fields)).toBeCloseTo(0.4, 9);   // on the pad
    expect(narrowedTo(tapeW, { x: 1.5, y: 0 }, fields)).toBeCloseTo(0.4, 9); // still over the part
    expect(narrowedTo(tapeW, { x: 2.5, y: 0 }, fields)).toBeCloseTo(1, 9);   // clear of it, full width
  });

  it("finishes its taper within a part's own pitch, instead of smearing it across a corridor hop", () => {
    // widths taper linearly so sparse points wedge across pins, assert the profile by distance
    const { faces, gaps, tapeW, tapeMm } = load("house.fkld");
    const at = faces[0]!.centroid;
    const circuit: Circuit = {
      ...xiaoOnTwoNets(at),
      nets: [{ id: "s", name: "S", color: "#1f6feb" }],
      parts: [
        { component: XIAO, x: at.x, y: at.y, free: true, rot: 0 },
        // clear of the module, outboard of its pin, inside the outline it is a short
        { component: "R_1206", ...outboard(at, "7"), free: true, rot: 0 },
      ],
      terminals: [{ part: 1, pad: "1", net: "s" }, { part: 0, pad: "7", net: "s" }],
    };
    const r = planRoutes(faces, gaps, circuit);
    const k = tapeMm / tapeW;
    const laid = (r.nets ?? []).flatMap((n) => n.traces).filter((t) => t.widths);
    expect(laid.length, "the fixture is meant to lay tapered copper").toBeGreaterThan(0);

    for (const t of laid) {
      // width may vary along the leg but every change must happen over a short distance, not a corridor hop
      let worstRamp = 0;
      let worstAt = 0;
      for (let i = 1; i < t.pts.length; i++) {
        const seg = Math.hypot(t.pts[i]!.x - t.pts[i - 1]!.x, t.pts[i]!.y - t.pts[i - 1]!.y) * k;
        const dw = Math.abs((t.widths![i] ?? tapeW) - (t.widths![i - 1] ?? tapeW)) * k;
        if (dw > 0.05 && seg > worstRamp) { worstRamp = seg; worstAt = dw; }
      }
      // one tape width: densifyNearFields splits at half that
      expect(worstRamp, `a ${worstAt.toFixed(2)}mm width change ramped over ${worstRamp.toFixed(2)}mm`)
        .toBeLessThanOrEqual(tapeMm);
      // starts narrow: full tape at the pad blankets neighbouring pins
      expect((t.widths![0] ?? tapeW) * k, "the leg starts at full tape width").toBeLessThan(2);
    }
  });

  it("puts every pin where the canvas draws it, so a disagreement cannot hide behind a plausible drawing", () => {
    // padPosition (flat units) and rowLeads (sheet mm) must agree once converted to one frame
    const { faces, tapeW, tapeMm } = load("house.fkld");
    const at = faces[0]!.centroid;
    const fp = footprintById(XIAO)!;
    const k = tapeMm / tapeW;
    const mm = (p: Vec2): Vec2 => ({ x: p.x * k, y: p.y * k });
    const part = xiaoOnTwoNets(at).parts![0]!;
    // the part's drawn span, as electronics-modal.ts freeParts builds it: partFit.gap long, centred, along rot
    const half = ((partFit(fp).gap * tapeW) / tapeMm) / 2;
    const shape = partShape(fp, mm({ x: at.x - half, y: at.y }), mm({ x: at.x + half, y: at.y }), false);
    expect(shape).not.toBeNull();

    let compared = 0;
    for (const [name] of terminals(fp)) {
      const routed = padPosition(part, fp, name, tapeW, tapeMm);
      const lead = shape!.leads.find((l) => l.name === name);
      if (!routed || !lead) continue;
      const drawn = { x: (lead.a.x + lead.b.x) / 2, y: (lead.a.y + lead.b.y) / 2 };
      expect(Math.hypot(mm(routed).x - drawn.x, mm(routed).y - drawn.y), `pad ${name}`).toBeLessThan(1e-6);
      compared++;
    }
    // Or the loop above proves nothing by comparing nothing.
    expect(compared).toBe(terminals(fp).length);
  });

  it("runs the copper all the way to the pad the canvas draws, through the whole planner", () => {
    // planRoutes ends the net on the drawn pad of the XIAO socket, reach only, handedness is in placed-component
    const SOCKET = "Module_XIAO_Generic_SocketSMD";
    const { faces, gaps, tapeW, tapeMm } = load("house.fkld");
    const k = tapeMm / tapeW;
    const fp = footprintById(SOCKET)!;
    const parts = [
      { component: SOCKET, x: faces[0]!.centroid.x, y: faces[0]!.centroid.y, free: true, rot: 0 },
      { component: "C_1206", x: faces[1]!.centroid.x, y: faces[1]!.centroid.y, free: true, rot: 0 },
    ];
    const circuit: Circuit = {
      leds: [], battery: null, parts,
      nets: [{ id: "sig", name: "SIG", color: "#1f6feb" }],
      terminals: [{ part: 0, pad: "1", net: "sig" }, { part: 1, pad: "1", net: "sig" }],
    };
    const routed = planRoutes(faces, gaps, circuit);
    const sig = routed.traces.filter((t) => t.net === "sig");
    expect(sig.length, "the net laid no copper at all").toBeGreaterThan(0);

    // pad 1 as drawn on the canvas, from partShape
    const half = ((partFit(fp).gap * tapeW) / tapeMm) / 2;
    const mm = (p: Vec2): Vec2 => ({ x: p.x * k, y: p.y * k });
    const at = faces[0]!.centroid;
    const shape = partShape(fp, mm({ x: at.x - half, y: at.y }), mm({ x: at.x + half, y: at.y }), false)!;
    const lead = shape.leads.find((l) => l.name === "1")!;
    const drawn = { x: (lead.a.x + lead.b.x) / 2, y: (lead.a.y + lead.b.y) / 2 };

    const ends = sig.flatMap((t) => [t.pts[0]!, t.pts.at(-1)!]);
    const reach = Math.min(...ends.map((e) => Math.hypot(mm(e).x - drawn.x, mm(e).y - drawn.y)));
    expect(reach, "no copper ends on the pad the canvas labels 1").toBeLessThan(1e-6);
  });
});

describe("model/net-routing ratsnest", () => {
  it("says nothing at all about a net that routed whole", () => {
    // ratsnest lines come from laid copper, so they disappear once routed (svg-pcb's do not)
    const { faces, gaps } = load("house.fkld");
    const r = planRoutes(faces, gaps, xiaoOnTwoNets(faces[0]!.centroid));
    for (const n of r.nets ?? []) {
      expect(n.stranded).toHaveLength(0);
      expect(n.ratsnest, `net ${n.id} routed whole but still has a ratsnest`).toBeUndefined();
    }
  });

  it("draws one line per terminal it could not reach, so a lost pad is visible and not merely absent", () => {
    // a net that loses a pad must show it on the canvas
    const { faces, gaps, tapeW } = load("church.fkld");
    const nets = [0, 1, 2].map((n) => ({
      id: `n${n}`,
      name: `N${n}`,
      points: [0, 1, 2].map((m) => ({
        part: m, pad: "1", at: faces[(n + m * 3) % faces.length]!.centroid,
      })),
    }));
    const r = planNets(nets, faces, gaps, tapeW);
    const short = r.nets.filter((n) => n.stranded.length);
    expect(short.length, "this fixture is meant to strand something").toBeGreaterThan(0);
    for (const n of short) {
      expect(n.ratsnest ?? []).toHaveLength(n.stranded.length);
      // Each line starts on the terminal it is about, and goes somewhere else.
      for (const [a, b] of n.ratsnest ?? []) {
        expect(n.stranded.some((i) => nets.find((x) => x.id === n.id)!.points[i]!.at === a)).toBe(true);
        expect(Math.hypot(b.x - a.x, b.y - a.y)).toBeGreaterThan(0);
      }
    }
  });
});
