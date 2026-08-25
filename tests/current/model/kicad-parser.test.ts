import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { COMPONENTS } from "../../../src/model/footprints.generated.js";
import {
  REST_COMPONENTS,
  Sensor_Optical_ST_VL53L5CXV0GC,
  TQFP_144_20x20mm_P0_5mm,
} from "../../../src/model/footprints.rest.generated.js";
import { padNamed, padPoints, padSize, type Pad, type Vec2 } from "../../../src/model/footprint.js";

/** kicad.ml output vs every source file, parsed independently: pad counts, sizes and tessellation. */

const FAB = new URL("../../../footprints/fab/", import.meta.url);
/** Both halves of the generated library, every part is checked whatever the bundling split. */
const GENERATED = [
  new URL("../../../src/model/footprints.generated.ts", import.meta.url),
  new URL("../../../src/model/footprints.rest.generated.ts", import.meta.url),
];
const EVERY_PART = [...COMPONENTS, ...REST_COMPONENTS];

/** Chord error budget kicad.ml tessellates to, and its minimum chords per turn. */
const CHORD_TOLERANCE_MM = 0.005;
const MIN_CHORDS_PER_TURN = 16;
/** Half a step of the 1e-6 inch coordinate grid, in mm. */
const GRID_MM = (25.4 * 1e-6) / 2;

/** Source file of each generated const, from the generator's doc comment. */
function sourceFiles(): Map<string, string> {
  const map = new Map<string, string>();
  for (const url of GENERATED) {
    const text = readFileSync(url, "utf8");
    const re = /from `([^`]+\.kicad_mod)`\.\s*\*\/\s*export const (\w+): Footprint/g;
    for (let m = re.exec(text); m; m = re.exec(text)) map.set(m[2]!, m[1]!);
  }
  return map;
}

interface SourcePad {
  kind: string;
  shape: string;
  x: number;
  y: number;
  w: number;
  h: number;
  slot: boolean;
}

/** The pad blocks of a .kicad_mod, found by balanced parentheses. */
function sourcePads(text: string): SourcePad[] {
  const out: SourcePad[] = [];
  for (let i = text.indexOf("(pad "); i >= 0; i = text.indexOf("(pad ", i + 1)) {
    let depth = 0;
    let j = i;
    for (; j < text.length; j++) {
      if (text[j] === "(") depth++;
      else if (text[j] === ")" && --depth === 0) break;
    }
    const block = text.slice(i, j + 1);
    const head = /^\(pad\s+(?:"[^"]*"|\S+)\s+(\S+)\s+(\S+)/.exec(block);
    const at = /\(at\s+(-?[\d.]+)\s+(-?[\d.]+)(?:\s+(-?[\d.]+))?\s*\)/.exec(block);
    const size = /\(size\s+(-?[\d.]+)\s+(-?[\d.]+)\s*\)/.exec(block);
    if (!head || !at || !size) continue;
    // all rotations here are multiples of 90 deg, so a bounding box only swaps
    const turn = Math.round(Number(at[3] ?? 0) / 90) % 2 !== 0;
    const w = Number(size[1]);
    const h = Number(size[2]);
    out.push({
      kind: head[1]!,
      shape: head[2]!,
      x: Number(at[1]),
      y: -Number(at[2]),
      w: turn ? h : w,
      h: turn ? w : h,
      slot: /\(drill\s+oval\b/.test(block),
    });
  }
  return out;
}

/** Pad position and size in mm. */
function measured(pad: Pad): [number, number, number, number] {
  const { w, h } = padSize(pad);
  return [pad.pos[0] * 25.4, pad.pos[1] * 25.4, w, h];
}

function byPosition(a: number[], b: number[]): number {
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i]! - b[i]!) > 1e-6) return a[i]! - b[i]!;
  return 0;
}

/** Outline as a cycle of distinct vertices, rotated to a fixed start corner, keeps polygon and winding. */
function corners(pad: Pad): Vec2[] {
  const pts = padPoints(pad).slice(0, -1);
  const distinct = pts.filter((p, i) => {
    const q = pts[(i + pts.length - 1) % pts.length]!;
    return Math.hypot(p.x - q.x, p.y - q.y) > 2 * GRID_MM;
  });
  let first = 0;
  for (let i = 1; i < distinct.length; i++) {
    const a = distinct[i]!;
    const b = distinct[first]!;
    if (a.x < b.x - 1e-9 || (Math.abs(a.x - b.x) <= 1e-9 && a.y < b.y - 1e-9)) first = i;
  }
  return [...distinct.slice(first), ...distinct.slice(0, first)];
}

/** Radius if every vertex is equidistant from the pad origin, needs enough vertices to exclude squares. */
function asCircle(pad: Pad): number | undefined {
  const pts = padPoints(pad).slice(0, -1);
  if (pts.length < 8) return undefined;
  const radii = pts.map((p) => Math.hypot(p.x, p.y));
  const r = radii.reduce((a, b) => a + b, 0) / radii.length;
  // within the coordinate grid, since vertices are snapped
  return radii.every((d) => Math.abs(d - r) < 2 * GRID_MM) ? r : undefined;
}

describe("model/kicad-parser", () => {
  it("reads every vendored footprint back to the pad count and pad sizes of its source", () => {
    const files = sourceFiles();
    // non-vacuous: floor well under any plausible cull
    expect(EVERY_PART.length, "the library went missing").toBeGreaterThan(120);
    expect(files.size, "a part records no source file").toBe(EVERY_PART.length);

    for (const c of EVERY_PART) {
      const file = files.get(c.id);
      expect(file, `${c.id} records no source file`).toBeDefined();
      const src = sourcePads(readFileSync(new URL(file!, FAB), "utf8"));
      // only pads are kept, connect and the like are not terminals
      const kept = src.filter((p) => ["smd", "thru_hole", "np_thru_hole"].includes(p.kind));

      // a slot is cut as its own outline beside its pad: one extra entry, no dimensions to compare
      const pads = Object.entries(c.footprint);
      const slots = pads.filter(([name]) => name.endsWith("_plated_cut"));
      expect(slots.length, `${c.id}: slot outlines`).toBe(kept.filter((p) => p.slot).length);
      const real = pads.filter(([name]) => !name.endsWith("_plated_cut"));
      expect(real.length, `${c.id}: pad count`).toBe(kept.length);

      // names and order are the parser's (it renumbers), position and size are the file's
      const want = kept.map((p) => [p.x, p.y, p.w, p.h]).sort(byPosition);
      const got = real.map(([, p]) => measured(p)).sort(byPosition);
      for (let i = 0; i < want.length; i++) {
        for (let k = 0; k < 4; k++) {
          // a tessellated circle's box may fall a chord error short at each end, nothing else may differ more
          expect(
            Math.abs(got[i]![k]! - want[i]![k]!),
            `${c.id}: pad ${JSON.stringify(want[i])} came back as ${JSON.stringify(got[i])}`,
          ).toBeLessThanOrEqual(2 * CHORD_TOLERANCE_MM);
        }
      }
    }
  });

  it("never leaves a pad without an outline, whatever shape the file asked for", () => {
    // an unhandled shape would emit an empty path, leaving a pad that is never drawn or cut
    let pads = 0;
    for (const c of EVERY_PART) {
      for (const [name, pad] of Object.entries(c.footprint)) {
        const pts = padPoints(pad);
        expect(pts.length, `${c.id}.${name} has no outline`).toBeGreaterThanOrEqual(4);
        // Closed: the path returns to where it started.
        expect(Math.hypot(pts[0]!.x - pts.at(-1)!.x, pts[0]!.y - pts.at(-1)!.y)).toBeLessThan(1e-9);
        // copper pads only: some files declare nanometre paste slivers, e.g. ICM-20948 (size 0.050001 0.000001)
        const { w, h } = padSize(pad);
        if (pad.layers.some((l) => l.endsWith(".Cu")))
          expect(Math.min(w, h), `${c.id}.${name} is flat`).toBeGreaterThan(0);
        pads++;
      }
    }
    expect(pads, "the library went missing").toBeGreaterThan(1000);
  });

  it("gives the trapezoid pads of the ST sensor the outline its file describes", () => {
    // the library's two trapezoid pads, no rect_delta, so exact 0.5mm and 0.2mm squares
    for (const [name, side] of [
      ["A1", 0.5],
      ["A1_1", 0.2],
    ] as const) {
      const pad = padNamed(Sensor_Optical_ST_VL53L5CXV0GC, name);
      expect(padPoints(pad).length, `${name} is not four corners and a close`).toBe(5);
      expect(Math.abs(padSize(pad).w - side)).toBeLessThanOrEqual(2 * GRID_MM);
      expect(Math.abs(padSize(pad).h - side)).toBeLessThanOrEqual(2 * GRID_MM);
    }

    // zero-delta trapezoid must match a rect of that size corner for corner and winding (A1 turned 90, A2 not)
    const trapezoid = corners(padNamed(Sensor_Optical_ST_VL53L5CXV0GC, "A1"));
    const rect = corners(padNamed(Sensor_Optical_ST_VL53L5CXV0GC, "A2"));
    expect(trapezoid.length).toBe(rect.length);
    for (let i = 0; i < rect.length; i++) {
      expect(Math.hypot(trapezoid[i]!.x - rect[i]!.x, trapezoid[i]!.y - rect[i]!.y)).toBeLessThanOrEqual(
        2 * GRID_MM,
      );
    }
  });

  it("tessellates a circle to its own size, neither coarser nor finer than the chord budget", () => {
    // no chord more than CHORD_TOLERANCE_MM inside the arc, too coarse won't seat a leg, too fine bloats the file
    let circles = 0;
    for (const c of EVERY_PART) {
      for (const [name, pad] of Object.entries(c.footprint)) {
        const r = asCircle(pad);
        if (r === undefined) continue;
        const pts = corners(pad);

        // measured from the widest vertex gap, oval quadrants share a repeated point that skews counts
        let widest = 0;
        for (let i = 0; i < pts.length; i++) {
          const a = pts[i]!;
          const b = pts[(i + 1) % pts.length]!;
          widest = Math.max(widest, Math.abs(Math.atan2(a.x * b.y - a.y * b.x, a.x * b.x + a.y * b.y)));
        }
        expect(r * (1 - Math.cos(widest / 2)), `${c.id}.${name} is coarser than the budget`)
          .toBeLessThanOrEqual(CHORD_TOLERANCE_MM + GRID_MM);

        // a vertex on each axis keeps the box at true size, slack of four grid steps for snapped vertices
        const box = padSize(pad);
        expect(Math.abs(box.w - 2 * r), `${c.id}.${name}: box ${box.w} across a ${2 * r} circle`)
          .toBeLessThanOrEqual(4 * GRID_MM);
        expect(Math.abs(box.h - 2 * r), `${c.id}.${name}: box ${box.h} tall for a ${2 * r} circle`)
          .toBeLessThanOrEqual(4 * GRID_MM);

        // no finer than the budget: circles are one sweep, ovals four quarters rounded up separately
        const step = 2 * Math.acos(1 - CHORD_TOLERANCE_MM / r);
        const cap = 4 * Math.max(MIN_CHORDS_PER_TURN / 4, Math.ceil(Math.PI / 2 / step));
        expect(pts.length, `${c.id}.${name}: ${pts.length} chords for r=${r}mm, at most ${cap}`)
          .toBeLessThanOrEqual(cap);
        circles++;
      }
    }
    expect(circles, "no circular pads found — the check proved nothing").toBeGreaterThan(100);
  });

  it("spends its points on the corner radius a roundrect actually has", () => {
    // only roundrect: 1.475 x 0.3mm, rratio 0.25, four chords per corner
    expect(padPoints(padNamed(TQFP_144_20x20mm_P0_5mm, "1")).length).toBe(
      4 * (MIN_CHORDS_PER_TURN / 4 + 1) + 1,
    );
  });
});
