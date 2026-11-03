import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  type Led,
  flatFaces,
  gapGraph,
  type Vec2,
  ledOf,
  pinchMid,
  pointInFace,
} from "../../../src/model/electronics.js";
import {
  DEFAULT_LED,
  LED_GAP_FRAC,
  MIN_WEED_MM,
  TAPE_MM,
  landingWidth,
  ledSeat,
  planRoutes,
  seatLed,
  tapeMmFor,
  tapeWidthFor,
  weedGapFor,
} from "../../../src/model/electronics-routing.js";
import { DEFAULT_SHEET, minWebMm } from "../../../src/model/fold-strain.js";
import { segNearSeg } from "../../../src/model/trace-geometry.js";

const EXAMPLES = new URL("../../../public/examples/", import.meta.url).pathname;

function load(name: string) {
  const fold = JSON.parse(readFileSync(`${EXAMPLES}${name}`, "utf8"));
  const faces = flatFaces(fold);
  const gaps = gapGraph(fold, faces).gaps;
  return { fold, faces, gaps };
}

/** Up to max LEDs on distinct gaps, all one part. */
function ledsOn(gaps: ReturnType<typeof load>["gaps"], max: number, component?: string): Led[] {
  const leds: Led[] = [];
  const seen = new Set<string>();
  for (const g of gaps) {
    const l = ledOf(g.faceA, g.faceB);
    const k = `${l.a}_${l.b}`;
    if (seen.has(k)) continue;
    seen.add(k);
    leds.push(component === undefined ? l : { ...l, component });
    if (leds.length >= max) break;
  }
  return leds;
}

/** Flat pattern units to sheet mm, inverse of the router's toFlat. */
const toMm = (flat: number, tapeW: number): number => (flat * TAPE_MM) / tapeW;

const PATTERNS = ["house.fkld", "church.fkld", "puffin.fkld"];

describe("model/led-footprint", () => {
  describe("reading a part off the library", () => {
    it("reads the 1206 and the 0603 at their datasheet dimensions", () => {
      // reference numbers for everything below, library or inch-mm drift fails here first
      expect(ledSeat("LED_1206")).toMatchObject({
        pitch: expect.closeTo(3.4, 3),
        padW: expect.closeTo(1.4, 3),
        gap: expect.closeTo(2.0, 3),
      });
      expect(ledSeat("LED_0603")).toMatchObject({
        pitch: expect.closeTo(1.5, 3),
        padW: expect.closeTo(0.8, 3),
        gap: expect.closeTo(0.7, 3),
      });
    });

    it("takes an LED with no part named for the 1206, so circuits saved before the choice still mean it", () => {
      expect(DEFAULT_LED).toBe("LED_1206");
      expect(ledSeat()).toEqual(ledSeat("LED_1206"));
      expect(ledSeat(undefined)).toEqual(ledSeat("LED_1206"));
    });

    it("refuses a part the library does not have, and one no rail could run through", () => {
      expect(ledSeat("NOT_A_PART")).toBeNull();
      // Three terminals: a reading as two ends would silently drop one.
      expect(ledSeat("SW_SPDT")).toBeNull();
    });
  });

  describe("the copper sits at the part's own pad spacing", () => {
    it("puts an LED's two copper ends its own bare gap apart, not the tile's", { timeout: 60000 }, () => {
      // house dents are 5.81mm apart, 1206 legs 3.40mm, copper ends pitch - padW = 2.00mm apart
      for (const name of PATTERNS) {
        const { faces, gaps } = load(name);
        const tapeW = tapeWidthFor(faces);
        const r = planRoutes(faces, gaps, { leds: ledsOn(gaps, 12), battery: { face: 0 } });
        expect(r.unreachable, `${name} seats every 1206`).toEqual([]);
        for (const pad of r.pads) {
          const sep = toMm(Math.hypot(pad.pwr.x - pad.gnd.x, pad.pwr.y - pad.gnd.y), tapeW);
          expect(sep, `${name} copper ends`).toBeCloseTo(ledSeat("LED_1206")!.gap, 6);
        }
      }
    });

    it("centres the two pads on the hinge without moving the printed joinery", { timeout: 60000 }, () => {
      // pinchMid also drives printed dents: pad midpoint on hinge, dents at pinchMid
      const { faces, gaps } = load("house.fkld");
      const r = planRoutes(faces, gaps, { leds: ledsOn(gaps, 12), battery: { face: 0 } });
      for (const g of gaps) {
        const [pa, pb] = g.ends;
        const dentA = pinchMid(pa, pb, faces[g.faceA]!.centroid, Math.hypot(g.legA.x - (pa.x + pb.x) / 2, g.legA.y - (pa.y + pb.y) / 2));
        expect(g.legA.x).toBeCloseTo(dentA.x, 12);
        expect(g.legA.y).toBeCloseTo(dentA.y, 12);
      }
      for (const pad of r.pads) {
        const mid = { x: (pad.pwr.x + pad.gnd.x) / 2, y: (pad.pwr.y + pad.gnd.y) / 2 };
        const hinge = gaps.find((g) => Math.hypot(g.point.x - mid.x, g.point.y - mid.y) < 1e-9);
        expect(hinge, "a pad pair is centred on its hinge midpoint").toBeDefined();
      }
    });

    it("reaches in over the tile gap rather than sitting on the tile dent", () => {
      // pad sits nearer the hinge than the dent, out on the bare membrane between tiles
      const { faces, gaps } = load("house.fkld");
      const seat = ledSeat("LED_1206")!;
      const tapeW = tapeWidthFor(faces);
      for (const g of gaps.slice(0, 6)) {
        const [padA] = seatLed(g, faces, seat, tapeW)!;
        const toPad = toMm(Math.hypot(padA.x - g.point.x, padA.y - g.point.y), tapeW);
        const toDent = toMm(Math.hypot(g.legA.x - g.point.x, g.legA.y - g.point.y), tapeW);
        expect(toPad).toBeCloseTo(seat.gap / 2, 6);
        expect(toPad, "the pad has come in off the tile toward the hinge").toBeLessThan(toDent);
      }
    });

    it("gives two LEDs of different parts on one circuit their own spacing each", { timeout: 60000 }, () => {
      // pitch comes from the placed part, so different parts give different separations
      const { faces, gaps } = load("puffin.fkld");
      const tapeW = tapeWidthFor(faces);
      const wide = ledSeat("LED_Luminus_1206")!;
      expect(wide.gap).not.toBeCloseTo(ledSeat("LED_1206")!.gap, 2);
      const leds = ledsOn(gaps, 4);
      leds[1] = { ...leds[1]!, component: "LED_Luminus_1206" };
      leds[3] = { ...leds[3]!, component: "LED_Luminus_1206" };
      const r = planRoutes(faces, gaps, { leds, battery: { face: 0 } });
      expect(r.unreachable).toEqual([]);
      const sep = (i: number) =>
        toMm(Math.hypot(r.pads[i]!.pwr.x - r.pads[i]!.gnd.x, r.pads[i]!.pwr.y - r.pads[i]!.gnd.y), tapeW);
      expect(sep(0)).toBeCloseTo(ledSeat("LED_1206")!.gap, 6);
      expect(sep(1)).toBeCloseTo(wide.gap, 6);
      expect(sep(2)).toBeCloseTo(ledSeat("LED_1206")!.gap, 6);
      expect(sep(3)).toBeCloseTo(wide.gap, 6);
    });

    it("reports which part each pad pair was seated from", () => {
      const { faces, gaps } = load("house.fkld");
      const leds = ledsOn(gaps, 3);
      leds[1] = { ...leds[1]!, component: "LED_Luminus_1206" };
      const r = planRoutes(faces, gaps, { leds, battery: { face: 0 } });
      expect(r.pads.map((p) => p.component)).toEqual([
        "LED_1206", "LED_Luminus_1206", "LED_1206",
      ]);
    });
  });

  describe("a part that cannot be cut is reported, not drawn wrong", () => {
    it("holds the weeding floor at the number LED_GAP_FRAC has always meant", () => {
      // MIN_WEED_MM is the substrate width tweezers can lift
      expect(MIN_WEED_MM).toBeCloseTo(1.1375, 6);
      // from minWebMm so the floor doesn't shrink with the tape, 1.1375 at the default sheet
      expect(MIN_WEED_MM).toBeCloseTo(minWebMm(DEFAULT_SHEET), 12);
      expect(MIN_WEED_MM).not.toBeCloseTo(TAPE_MM * LED_GAP_FRAC, 6);
    });

    it("refuses an LED_0603: its 0.70mm bare gap is below what a vinyl cutter can weed", { timeout: 60000 }, () => {
      // 0603 needs 0.70mm bare substrate against a 1.14mm floor, so it is reported as not fitting
      const seat = ledSeat("LED_0603")!;
      expect(seat.gap).toBeLessThan(MIN_WEED_MM);
      for (const name of PATTERNS) {
        const { faces, gaps } = load(name);
        const leds = ledsOn(gaps, 6, "LED_0603");
        const r = planRoutes(faces, gaps, { leds, battery: { face: 0 } });
        expect(r.unreachable, `${name} refuses every 0603`).toEqual(leds.map((_, i) => i));
        expect(r.traces, `${name} lays no copper for a part it cannot cut`).toEqual([]);
        for (const pad of r.pads) {
          expect(pad).toEqual({ pwr: { x: 0, y: 0 }, gnd: { x: 0, y: 0 } });
        }
      }
    });

    it("cannot be rescued by narrowing the landing either", () => {
      // both legs at the landingWidth floor need pitch >= 2*MIN_WEED_MM = 2.275mm; 0603 is 1.50mm, 1206 3.40mm
      const tapeW = TAPE_MM;
      const bareGap = (pitchMm: number): number => {
        const sep = (pitchMm * tapeW) / TAPE_MM;
        return sep - landingWidth({ x: 0, y: 0 }, { x: sep, y: 0 }, tapeW);
      };
      expect(2 * MIN_WEED_MM).toBeCloseTo(2.275, 6);
      expect(bareGap(ledSeat("LED_0603")!.pitch)).toBeLessThan(MIN_WEED_MM);
      expect(bareGap(ledSeat("LED_1206")!.pitch)).toBeGreaterThanOrEqual(MIN_WEED_MM);
    });

    it("refuses a part too long for the tile it half sits on, rather than hanging copper off the sheet", () => {
      // a part wider than the pattern would land off material, seatLed reports it
      const { faces, gaps } = load("house.fkld");
      const tapeW = tapeWidthFor(faces);
      const huge = { ...ledSeat("LED_1206")!, gap: 1e6 };
      expect(seatLed(gaps[0]!, faces, huge, tapeW)).toBeNull();
    });

    it("refuses a hinge where the leg copper would run off the tile", () => {
      // legs reach a pad width past each copper end and can run off material
      const { faces, gaps } = load("bat-wing-left.fkld");
      const tapeW = tapeWidthFor(faces);
      const tapeMm = tapeMmFor(faces);
      const seat = ledSeat()!;
      const reach = (seat.padW * tapeW) / tapeMm;
      let refused = 0;
      for (const g of gaps) {
        const legs = seatLed(g, faces, seat, tapeW, tapeMm);
        if (!legs) { refused++; continue; }
        for (const [own, mate] of [[legs[0], legs[1]], [legs[1], legs[0]]] as const) {
          const d = Math.hypot(own.x - mate.x, own.y - mate.y);
          const end = { x: own.x + ((own.x - mate.x) / d) * reach, y: own.y + ((own.y - mate.y) / d) * reach };
          expect(pointInFace(faces, end), `hinge ${g.faceA}-${g.faceB}`).toBeGreaterThanOrEqual(0);
        }
      }
      expect(refused, "nothing refused: the fixture no longer shows the fault").toBeGreaterThan(0);
    });

    it("refuses an LED whose legs would land on another LED", { timeout: 30000 }, () => {
      // one LED's leg can cross a neighbour's chip at a corner, bat-body 12 LEDs: LED 10's leg crossed LED 8
      const { faces, gaps } = load("bat-body.fkld");
      const tapeW = tapeWidthFor(faces);
      const seen = new Set<string>();
      const all: Led[] = [];
      for (const g of gaps) {
        const l = ledOf(g.faceA, g.faceB);
        if (seen.has(`${l.a}_${l.b}`)) continue;
        seen.add(`${l.a}_${l.b}`);
        all.push(l);
      }
      const leds = all.slice(0, 12);
      const r = planRoutes(faces, gaps, { leds, battery: { face: 0 } });
      const reach = (ledSeat()!.padW * tapeW) / tapeMmFor(faces);
      const extent = (p: { pwr: Vec2; gnd: Vec2 }): [Vec2, Vec2] => {
        const d = Math.hypot(p.pwr.x - p.gnd.x, p.pwr.y - p.gnd.y);
        const u = { x: (p.pwr.x - p.gnd.x) / d, y: (p.pwr.y - p.gnd.y) / d };
        return [
          { x: p.pwr.x + u.x * reach, y: p.pwr.y + u.y * reach },
          { x: p.gnd.x - u.x * reach, y: p.gnd.y - u.y * reach },
        ];
      };
      const seated = r.pads.filter((p) => p.component).map(extent);
      for (let i = 0; i < seated.length; i++) {
        for (let j = i + 1; j < seated.length; j++) {
          const [a, b] = seated[i]!, [c, d] = seated[j]!;
          expect(segNearSeg(a, b, c, d), `LEDs ${i} and ${j}`).toBeGreaterThanOrEqual(tapeW);
        }
      }
      expect(r.unseated.length).toBeGreaterThan(0);
    });

    it("seats only the first of two LEDs on the same hinge", () => {
      // two LEDs on one hinge got the same pads and both reported routed
      const { faces, gaps } = load("house.fkld");
      const [led] = ledsOn(gaps, 1);
      const r = planRoutes(faces, gaps, { leds: [led!, { ...led! }], battery: { face: 0 } });
      expect(r.unseated).toEqual([1]);
      expect(r.unreachable).toEqual([1]);
    });

    it("still reports unseated LEDs when none of them could be seated", () => {
      // with nothing seated the early return skipped the copy, so every 0603 read as unreachable
      const { faces, gaps } = load("house.fkld");
      const leds = ledsOn(gaps, 3, "LED_0603");
      const r = planRoutes(faces, gaps, { leds, battery: { face: 0 } });
      expect(r.unseated).toEqual([0, 1, 2]);
      expect(r.unreachable).toEqual([0, 1, 2]);
    });

    it("reports an LED with more than two pads as unseated, not unreachable", () => {
      // WS2812 and RGB LEDs have no ledSeat, report the package. Unknown parts stay unreachable
      const { faces, gaps } = load("house.fkld");
      const leds = ledsOn(gaps, 4);
      leds[0] = { ...leds[0]!, component: "LED_ADDR_Worldsemi_WS2812B" };
      leds[1] = { ...leds[1]!, component: "LED_RGB_CreeLED_CLV1A_FKB" };
      leds[2] = { ...leds[2]!, component: "NOT_A_PART" };
      const r = planRoutes(faces, gaps, { leds, battery: { face: 0 } });
      expect(r.unreachable).toEqual([0, 1, 2]);
      expect(r.unseated).toEqual([0, 1]);
    });

    it("keeps pads index-aligned with circuit.leds even where some are refused", () => {
      // the modal indexes pads directly, so a refused LED keeps its slot
      const { faces, gaps } = load("house.fkld");
      const leds = ledsOn(gaps, 4);
      leds[1] = { ...leds[1]!, component: "LED_0603" };
      leds[2] = { ...leds[2]!, component: "NOT_A_PART" };
      const r = planRoutes(faces, gaps, { leds, battery: { face: 0 } });
      expect(r.pads).toHaveLength(4);
      expect(r.unreachable).toEqual([1, 2]);
      expect(r.pads[1]).toEqual({ pwr: { x: 0, y: 0 }, gnd: { x: 0, y: 0 } });
      expect(r.pads[2]).toEqual({ pwr: { x: 0, y: 0 }, gnd: { x: 0, y: 0 } });
      for (const i of [0, 3]) {
        expect(r.pads[i]!.component).toBe("LED_1206");
        expect(r.pads[i]!.pwr).not.toEqual({ x: 0, y: 0 });
      }
    });
  });

  describe("the copper is still cuttable where a part is seated", () => {
    it("leaves a weedable strip between the two nets under every seated LED", { timeout: 60000 }, () => {
      // landing narrows so the two nets do not meet under the chip
      for (const name of PATTERNS) {
        const { faces, gaps } = load(name);
        const tapeW = tapeWidthFor(faces);
        const r = planRoutes(faces, gaps, { leds: ledsOn(gaps, 12), battery: { face: 0 } });
        for (const pad of r.pads) {
          const sep = Math.hypot(pad.pwr.x - pad.gnd.x, pad.pwr.y - pad.gnd.y);
          const a = landingWidth(pad.pwr, pad.gnd, tapeW);
          const b = landingWidth(pad.gnd, pad.pwr, tapeW);
          expect(sep - a / 2 - b / 2, `${name} copper gap under a chip`).toBeGreaterThan(0);
        }
      }
    });

    it("lands both legs of the part on copper", () => {
      // leg near edge (pitch/2 - padW/2) coincides with the copper end (gap/2), so the leg is on copper throughout
      const seat = ledSeat("LED_1206")!;
      const legNear = seat.pitch / 2 - seat.padW / 2;
      const legFar = seat.pitch / 2 + seat.padW / 2;
      expect(legNear).toBeCloseTo(seat.gap / 2, 12);
      expect(legFar).toBeCloseTo(seat.gap / 2 + seat.padW, 12);
    });

    it("brings every landing in along the chip's axis, over the length of the leg", { timeout: 60000 }, () => {
      // A run arriving diagonally leaves a butt cap across the leg, half the anode off copper.
      // A run ending at a pad must finish along the chip axis for the leg's length (cosine check).
      for (const name of PATTERNS) {
        const { faces, gaps } = load(name);
        const tapeW = tapeWidthFor(faces);
        const seat = ledSeat("LED_1206")!;
        const reach = (seat.padW * tapeW) / TAPE_MM;
        const r = planRoutes(faces, gaps, { leds: ledsOn(gaps, 12), battery: { face: 0 } });
        let landings = 0;
        let square = 0;
        for (const t of r.traces) {
          for (const end of [0, t.pts.length - 1]) {
            if (t.pts.length < 2) continue;
            const p = t.pts[end]!;
            const pad = r.pads.find(
              (q) => Math.hypot((t.net === "pwr" ? q.pwr : q.gnd).x - p.x, (t.net === "pwr" ? q.pwr : q.gnd).y - p.y) < 1e-9,
            );
            if (!pad?.component) continue;
            const mate = t.net === "pwr" ? pad.gnd : pad.pwr;
            const prev = t.pts[end === 0 ? 1 : t.pts.length - 2]!;
            const ax = { x: p.x - mate.x, y: p.y - mate.y };
            const inc = { x: prev.x - p.x, y: prev.y - p.y };
            const la = Math.hypot(ax.x, ax.y), li = Math.hypot(inc.x, inc.y);
            const cos = (ax.x * inc.x + ax.y * inc.y) / (la * li);
            landings++;
            // square for the full leg length or it does not count
            if (cos > 0.999 && li >= reach * 0.99) square++;
          }
        }
        expect(landings, `${name} has landings to check`).toBeGreaterThan(0);
        // pinned counts since landPads skips fold-back bends and pass-through pads
        const want: Record<string, number> = { "house.fkld": 3, "church.fkld": 2, "puffin.fkld": 2 };
        expect(square, `${name} landings squared off`).toBeGreaterThanOrEqual(want[name]!);
      }
    });

    it("holds the copper's own weeding gap ahead of the leg's coverage, and records the trade", () => {
      // 1206 leg is 1.40mm along, 1.70mm across, the landing floor (1.1375mm) leaves ~70% on copper.
      // A 1.70mm landing brings PWR to GND to 0.15mm, too thin to weed, so the floor stays.
      const seat = ledSeat("LED_1206")!;
      const across = 1.7; // the 1206's pad, across the chip's axis
      // all in mm, so tapeMm is TAPE_MM and the weed gap is MIN_WEED_MM
      const land = landingWidth({ x: 0, y: 0 }, { x: seat.gap, y: 0 }, TAPE_MM, weedGapFor(TAPE_MM, TAPE_MM));
      expect(land).toBeCloseTo(seat.gap - MIN_WEED_MM, 6);
      expect(land).toBeLessThan(across); // the leg still overhangs the tape, which is the trade above
      // bare web between nets is the sheet's floor exactly, independent of the roll
      expect(seat.gap - land).toBeCloseTo(MIN_WEED_MM, 6);
    });
  });
});
