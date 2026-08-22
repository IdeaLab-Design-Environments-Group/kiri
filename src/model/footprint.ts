/** Component library reader: inches to mm, and pad outline paths to boxes */
import type { Footprint, Pad } from "./footprints.generated.js";

export type { Component, Footprint, Pad } from "./footprints.generated.js";

/** Library unit conversion */
export const MM_PER_INCH = 25.4;

export interface Vec2 {
  x: number;
  y: number;
}

export interface Box {
  w: number;
  h: number;
}

/** Pads on a copper layer are terminals, the rest are holes */
export function isTerminal(pad: Pad): boolean {
  return pad.layers.some((l) => l === "F.Cu" || l === "B.Cu");
}

/** Terminals in pad-number order as [name, pad] */
export function terminals(fp: Footprint): [string, Pad][] {
  return Object.entries(fp)
    .filter(([, p]) => isTerminal(p))
    .sort((a, b) => a[1].index - b[1].index);
}

/** Mechanical holes, cut but never wired */
export function holes(fp: Footprint): Pad[] {
  return Object.values(fp)
    .filter((p) => !isTerminal(p) && p.drill !== undefined)
    .sort((a, b) => a.index - b.index);
}

/** Pad by datasheet name, throws if missing */
export function padNamed(fp: Footprint, name: string): Pad {
  const pad = fp[name];
  if (!pad) throw new Error(`no pad ${JSON.stringify(name)} — have ${Object.keys(fp).join(", ")}`);
  return pad;
}

/** Pad position in the part, in mm */
export function padAt(pad: Pad): Vec2 {
  return { x: pad.pos[0] * MM_PER_INCH, y: pad.pos[1] * MM_PER_INCH };
}

/** Pad outline points in mm about its origin. Paths are M/L only (ocaml/kicad.ml). */
export function padPoints(pad: Pad): Vec2[] {
  const out: Vec2[] = [];
  const tokens = pad.shape.trim().split(/[\s,]+/).filter((t) => t.length > 0);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t !== "M" && t !== "L") continue;
    const x = Number(tokens[i + 1]);
    const y = Number(tokens[i + 2]);
    if (Number.isFinite(x) && Number.isFinite(y)) out.push({ x: x * MM_PER_INCH, y: y * MM_PER_INCH });
    i += 2;
  }
  return out;
}

/** Pad bounding box in mm */
export function padSize(pad: Pad): Box {
  const pts = padPoints(pad);
  if (pts.length === 0) return { w: 0, h: 0 };
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  return { w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
}

/** Largest terminal dimension, what a rail must seat */
export function widestTerminal(fp: Footprint): number {
  return Math.max(0, ...terminals(fp).map(([, p]) => Math.max(padSize(p).w, padSize(p).h)));
}

/** Bounding box of the whole part in mm, terminals and holes */
export function footprintSize(fp: Footprint): Box {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const pad of Object.values(fp)) {
    const at = padAt(pad);
    for (const p of padPoints(pad)) {
      minX = Math.min(minX, at.x + p.x);
      maxX = Math.max(maxX, at.x + p.x);
      minY = Math.min(minY, at.y + p.y);
      maxY = Math.max(maxY, at.y + p.y);
    }
  }
  if (!Number.isFinite(minX)) return { w: 0, h: 0 };
  return { w: maxX - minX, h: maxY - minY };
}
