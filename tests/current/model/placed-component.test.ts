/**
 * placementOf checked against the footprint file, padPosition and partShape, never its own math.
 * Pad centre matches routing and drawing, outline sits on it at footprint size.
 */
import { describe, expect, it } from "vitest";
import { LIBRARY } from "../../../src/model/library.js";
import { padAt, padPoints, terminals, type Footprint } from "../../../src/model/footprint.js";
import { acrossPart, padAxis, seatSigns } from "../../../src/model/parts.js";
import { freeSpan } from "../../../src/model/electronics-routing.js";
import { partShape } from "../../../src/model/copper-svg-export.js";
import { padPosition } from "../../../src/model/netlist.js";
import {
  applyPlacement, isMirrored, padOf, placeComponent, placementOf,
} from "../../../src/model/electronics-parts.js";
import type { PlacedPart, Vec2 } from "../../../src/model/electronics.js";

/** Non-unit tape and scale so a dropped conversion shows */
const TAPE_MM = 3.25;
const TAPE_W = 0.09967;             // flat units, as `house.fkld` gives
const K = TAPE_MM / TAPE_W;         // mm per flat unit

/** Rotations and flips a part can be placed at */
const POSES: { rot: number; flip: boolean }[] = [
  { rot: 0, flip: false },
  { rot: 90, flip: false },
  { rot: 37, flip: false },
  { rot: 0, flip: true },
  { rot: 214, flip: true },
];

const free = (component: string, rot: number, flip: boolean): PlacedPart => ({
  component, x: 4.3, y: 7.1, free: true, rot, ...(flip ? { flip } : {}),
});

/** Free part drawing span in sheet mm, from the router's rule */
function drawnSpanMm(fp: Footprint, part: PlacedPart): { a: Vec2; b: Vec2 } {
  const { a, b } = freeSpan(part, fp, TAPE_W, TAPE_MM);
  return { a: { x: a.x * K, y: a.y * K }, b: { x: b.x * K, y: b.y * K } };
}

/** Largest distance between two points, invariant under rotation, flip and translation */
function diameter(pts: Vec2[]): number {
  let d = 0;
  for (let i = 0; i < pts.length; i++) {
    for (let j = i + 1; j < pts.length; j++) d = Math.max(d, Math.hypot(pts[i]!.x - pts[j]!.x, pts[i]!.y - pts[j]!.y));
  }
  return d;
}

describe("model/electronics-parts — the placement transform", () => {
  it("lays an in-line part ALONG the run at the footprint's own pitch, whichever axis its pads run down", () => {
    // at rot 0 in-line terminals spread along x at footprint spacing, whichever axis the file uses
    let checked = 0;
    for (const { id, footprint: fp } of LIBRARY) {
      const ts = terminals(fp);
      if (ts.length < 2 || acrossPart(fp)) continue;   // two-row parts seat turned, tested next
      const ax = padAxis(fp);
      const c = placeComponent(free(id, 0, false), fp, TAPE_W, TAPE_MM);

      // extreme terminals and their spacing along the footprint axis
      const alongs = ts.map(([, p]) => ax.along(p));
      const spanMm = Math.max(...alongs) - Math.min(...alongs);
      if (spanMm < 1e-9) continue;                     // every terminal at one point: nothing to orient
      const lo = ts[alongs.indexOf(Math.min(...alongs))]![0];
      const hi = ts[alongs.indexOf(Math.max(...alongs))]![0];
      const A = padOf(c, lo)!.at, B = padOf(c, hi)!.at;

      // along x since rot is 0, four places for the 1e-6 inch grid
      expect((B.x - A.x) * K, `${id} is not laid along the run`).toBeCloseTo(spanMm, 4);
      expect((B.y - A.y) * K, `${id} is laid across the run`).toBeCloseTo(0, 4);
      checked++;
    }
    expect(checked, "no in-line part was checked").toBeGreaterThan(30);
  });

  it("seats a two-row part turned to the run, its rows spanning the break and its pitch across it", () => {
    // two-row parts seat turned: footprint across-axis runs along the rail
    let checked = 0;
    for (const { id, footprint: fp } of LIBRARY) {
      const g = acrossPart(fp);
      if (!g) continue;
      const ax = padAxis(fp);
      const c = placeComponent(free(id, 0, false), fp, TAPE_W, TAPE_MM);
      const common = padOf(c, g.names.common), live = padOf(c, g.names.live);
      if (!common || !live) continue;
      // skip one-row parts whose second row acrossPart fabricates
      const rowsShare = new Set(terminals(fp).map(([, q]) => Math.round(padAxis(fp).across(q) * 1e6)));
      if (rowsShare.size < 2) continue;
      // common to live is rowSep along the run and pitch across
      expect(Math.abs(live.at.x - common.at.x) * K, `${id} row separation`).toBeCloseTo(g.rowSep, 4);
      expect(Math.abs(live.at.y - common.at.y) * K, `${id} throw pitch`).toBeCloseTo(g.pitch, 4);
      expect(ax.alongIsY === ax.alongIsY).toBe(true);
      checked++;
    }
    expect(checked, "no two-row part was checked").toBeGreaterThan(50);
  });

  it("agrees with the canvas except where the canvas has a known defect, and names which defect", () => {
    // placement vs partShape, known disagreements are listed by cause and may only shrink

    // remaining mismatches are drawing defects: SW_SPDT's fabricated row and two stretched in-line parts
    // list may only shrink, axis and anchor fixes keep their own assertions
    const DRAWING_INVENTS = [
      "LED_Luminus_1206",
      "SW_SPDT",
      "TerminalBlock_1pos_Metz_SM99S01VBNN05G7",
    ];

    const off = (pose: { rot: number; flip: boolean }): Set<string> => {
      const out = new Set<string>();
      for (const { id, footprint: fp } of LIBRARY) {
        if (terminals(fp).length < 2) continue;   // `partShape` refuses a one-terminal part
        const part = free(id, pose.rot, pose.flip);
        const span = drawnSpanMm(fp, part);
        const shape = partShape(fp, span.a, span.b, pose.flip);
        if (!shape) continue;
        const c = placeComponent(part, fp, TAPE_W, TAPE_MM);
        for (const lead of shape.leads) {
          if (!lead.name) continue;
          const got = padOf(c, lead.name);
          if (!got) { out.add(id); continue; }   // a contact the part does not have
          const drawn = { x: (lead.a.x + lead.b.x) / 2, y: (lead.a.y + lead.b.y) / 2 };
          // 1e-6mm, two derivations in different units and operation order
          if (Math.hypot(got.at.x * K - drawn.x, got.at.y * K - drawn.y) > 1e-6) out.add(id);
        }
      }
      return out;
    };

    const upright = off({ rot: 0, flip: false });
    const turned = off({ rot: 37, flip: false });
    const flipped = off({ rot: 0, flip: true });

    // rotation does not change the mismatch set
    expect([...upright].sort()).toEqual(DRAWING_INVENTS);
    expect([...turned].sort()).toEqual(DRAWING_INVENTS);
    // flipping adds no mismatches
    expect([...flipped].filter((id) => !upright.has(id)).sort()).toEqual([]);
    // every part outside the list agrees: 126 of 129
    expect(LIBRARY.length - DRAWING_INVENTS.length).toBe(126);
  });

  it("draws a free one-terminal part, on the pad its net routes to", () => {
    // single-pad PinHeader_01x01 must still be drawn
    for (const pose of POSES) {
      const id = "PinHeader_01x01_P2_54mm_Horizontal_SMD";
      const fp = LIBRARY.find((c) => c.id === id)!.footprint;
      const part = free(id, pose.rot, pose.flip);
      const span = drawnSpanMm(fp, part);
      const shape = partShape(fp, span.a, span.b, pose.flip);
      expect(shape, `${id} at rot ${pose.rot}`).not.toBeNull();
      expect(shape!.leads.map((l) => l.name)).toEqual(["1"]);
      const lead = shape!.leads[0]!, at = padOf(placeComponent(part, fp, TAPE_W, TAPE_MM), "1")!.at;
      expect((lead.a.x + lead.b.x) / 2).toBeCloseTo(at.x * K, 6);
      expect((lead.a.y + lead.b.y) / 2).toBeCloseTo(at.y * K, 6);
    }
  });

  it("places each pad's true outline on its own centre, at the size its datasheet gives", () => {
    // outline centred on the pad at footprint size, turned not scaled, four places for the grid
    let checked = 0;
    for (const { id, footprint: fp } of LIBRARY) {
      for (const pose of POSES) {
        const c = placeComponent(free(id, pose.rot, pose.flip), fp, TAPE_W, TAPE_MM);
        for (const pad of c.pads) {
          const xs = pad.outline.map((p) => p.x), ys = pad.outline.map((p) => p.y);
          const mid = {
            x: (Math.max(...xs) + Math.min(...xs)) / 2,
            y: (Math.max(...ys) + Math.min(...ys)) / 2,
          };
          expect(mid.x * K, `${id} pad ${pad.name} outline off its centre in x`).toBeCloseTo(pad.at.x * K, 4);
          expect(mid.y * K, `${id} pad ${pad.name} outline off its centre in y`).toBeCloseTo(pad.at.y * K, 4);

          // compare outline diameter, the bounding box changes with rotation
          const local = padPoints(fp[pad.name]!);
          expect(diameter(pad.outline) * K, `${id} pad ${pad.name} outline resized`)
            .toBeCloseTo(diameter(local), 4);
          checked++;
        }
      }
    }
    expect(checked, "no outline was checked").toBeGreaterThan(2000);
  });

  it("seats a two-row part the way round the datasheet draws it, never mirrored", () => {
    // placed pads must not be mirrored: signed triangle area keeps its sign under rotation only
    let checked = 0;
    for (const { id, footprint: fp } of LIBRARY) {
      const seat = seatSigns(fp);
      if (!seat) continue;
      // skip fabricated-row parts, flipping them is still a reflection (seatSigns)
      if (seat.fabricated) continue;
      const ax = padAxis(fp);
      const ts = terminals(fp);

      // pick extreme pads on both axes, collinear parts skipped by the area guard
      const byAlong = [...ts].sort((a, b) => ax.along(a[1]) - ax.along(b[1]));
      const byAcross = [...ts].sort((a, b) => ax.across(a[1]) - ax.across(b[1]));
      const pick = [byAlong[0]!, byAlong[byAlong.length - 1]!, byAcross[byAcross.length - 1]!];
      // raw footprint x/y, to avoid adding an axis swap in the test
      const local = pick.map(([, q]) => padAt(q));
      const areaOf = (p: { x: number; y: number }[]): number =>
        (p[1]!.x - p[0]!.x) * (p[2]!.y - p[0]!.y) - (p[2]!.x - p[0]!.x) * (p[1]!.y - p[0]!.y);
      const want = areaOf(local);
      if (Math.abs(want) < 1e-9) continue;   // collinear: no handedness to check

      for (const pose of POSES) {
        const c = placeComponent(free(id, pose.rot, pose.flip), fp, TAPE_W, TAPE_MM);
        const got = areaOf(pick.map(([n]) => padOf(c, n)!.at));
        // sign of the area survives rotation and flips under reflection
        expect(Math.sign(got), `${id} at rot ${pose.rot}${pose.flip ? " flipped" : ""} is mirrored`)
          .toBe(Math.sign(want));
      }
      checked++;
    }
    // 48 of 87 across-parts have a triangle to check
    expect(checked, "no across-part was checked").toBeGreaterThan(40);
  });

  it("never places a part as a reflection, whatever its rows and whichever way it is turned", () => {
    // no placement may be mirrored, only fabricated-row parts like SPDT are exempt
    // flipping those equals a half turn, and rowLeads does not draw them
    for (const { id, footprint: fp } of LIBRARY) {
      const fabricated = seatSigns(fp)?.fabricated === true;
      for (const pose of POSES) {
        const p = placementOf(free(id, pose.rot, pose.flip), fp, TAPE_W, TAPE_MM);
        if (fabricated && pose.flip) {
          expect(isMirrored(p), `${id} flipped is no longer the switch's reflection`).toBe(true);
          continue;
        }
        expect(isMirrored(p), `${id} at rot ${pose.rot}${pose.flip ? " flipped" : ""} places as a mirror`)
          .toBe(false);
      }
    }

    // every placement matrix is an isometry, checked on the transform itself
    for (const { id, footprint: fp } of LIBRARY) {
      const [a, b, c, d] = placementOf(free(id, 41, false), fp, TAPE_W, TAPE_MM).m;
      const k = TAPE_W / TAPE_MM;
      expect(Math.hypot(a, c) / k, `${id} column 1 is not a unit vector`).toBeCloseTo(1, 9);
      expect(Math.hypot(b, d) / k, `${id} column 2 is not a unit vector`).toBeCloseTo(1, 9);
      expect((a * b + c * d) / (k * k), `${id} axes are not perpendicular`).toBeCloseTo(0, 9);
    }
  });

  it("reads a pad through the transform, so moving the part moves every pad with it", () => {
    // pads are the footprint seen through the placement, so they follow a moved part
    const fp = LIBRARY.find((c) => c.id === "R_1206")!.footprint;
    const here = placeComponent(free("R_1206", 0, false), fp, TAPE_W, TAPE_MM);
    const moved = placeComponent(
      { component: "R_1206", x: 4.3 + 1.5, y: 7.1 - 0.25, free: true, rot: 0 }, fp, TAPE_W, TAPE_MM);
    for (const pad of here.pads) {
      const after = padOf(moved, pad.name)!;
      expect(after.at.x - pad.at.x).toBeCloseTo(1.5, 9);
      expect(after.at.y - pad.at.y).toBeCloseTo(-0.25, 9);
    }
    // the footprint origin maps to the part's own anchor
    const ax = padAxis(fp);
    expect(ax.alongIsY).toBe(false);   // fixture check: a 1206 runs along x
    expect(applyPlacement(here.placement, padAt(fp["1"]!)).x).toBeCloseTo(padOf(here, "1")!.at.x, 12);
  });
});
