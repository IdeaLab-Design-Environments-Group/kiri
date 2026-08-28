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

/** Whether a pad is on a copper layer, one of the terminal requirements */
export function carriesCopper(pad: Pad): boolean {
  return pad.layers.some((l) => l === "F.Cu" || l === "B.Cu");
}

/**
 * Whether a pad is a terminal: on copper and named. Plated mounting pegs are on copper but unnamed,
 * and _N names are parser repeats.
 */
export function isTerminal(name: string, pad: Pad): boolean {
  return carriesCopper(pad) && name !== "" && !/^_\d+$/.test(name);
}

/** Terminals in pad-number order as [name, pad] */
export function terminals(fp: Footprint): [string, Pad][] {
  return Object.entries(fp)
    .filter(([name, p]) => isTerminal(name, p))
    .sort((a, b) => a[1].index - b[1].index);
}

/** Mechanical holes, plated or not: anything not wired */
export function holes(fp: Footprint): Pad[] {
  return Object.entries(fp)
    .filter(([name, p]) => !isTerminal(name, p) && p.drill !== undefined)
    .map(([, p]) => p)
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

/**
 * Distance to a terminal's nearest neighbour in mm, the room to land copper. Infinity for one terminal.
 * Coincident pads (e.g. 1 and 1_1) are the same metal. Cached per footprint.
 */
const NEAREST_CACHE = new WeakMap<Footprint, Map<string, number>>();

export function nearestTerminalMm(fp: Footprint, name: string): number {
  let byName = NEAREST_CACHE.get(fp);
  if (!byName) {
    byName = new Map<string, number>();
    const ts = terminals(fp).map(([n, p]) => [n, padAt(p)] as const);
    for (const [n, at] of ts) {
      let best = Infinity;
      for (const [m, other] of ts) {
        if (m === n) continue;
        const sep = Math.hypot(at.x - other.x, at.y - other.y);
        if (sep < COINCIDENT_MM) continue; // same metal named twice
        best = Math.min(best, sep);
      }
      byName.set(n, best);
    }
    NEAREST_CACHE.set(fp, byName);
  }
  return byName.get(name) ?? Infinity;
}

/** Terminals closer than this are one piece of metal */
const COINCIDENT_MM = 1e-6;
