/**
 * Pure SVG layers for the electronics canvas: sheet, carrier frame, ratsnest, battery, path helpers.
 * Printed draws tiles with hinge gaps, vinyl is one sheet with creases as score lines.
 */
import type { FlatFace, GapEdge, TilePoly, Vec2 } from "../model/electronics.js";
import type { Jump } from "../model/trace-types.js";
import type { SimMaterial } from "../sim/index.js";
import { sceneSvg, type SceneItem } from "./pcb-scene.js";

/** Three decimals, enough for a mm sheet */
export const fmt = (n: number): string => (Number.isFinite(n) ? String(Math.round(n * 1000) / 1000) : "0");
export const ptStr = (p: Vec2): string => `${fmt(p.x)} ${fmt(p.y)}`;
export const isZero = (p: Vec2): boolean => p.x === 0 && p.y === 0;

/** Closed path through pts, in their own space */
export function closedPath(pts: Vec2[]): string {
  return "M " + pts.map((p, k) => (k === 0 ? "" : "L ") + ptStr(p)).join(" ") + " Z";
}

/** Axis-aligned rectangle as a closed path */
export function rectPath(r: { x0: number; y0: number; x1: number; y1: number }): string {
  return closedPath([
    { x: r.x0, y: r.y0 }, { x: r.x1, y: r.y0 }, { x: r.x1, y: r.y1 }, { x: r.x0, y: r.y1 },
  ]);
}

/** Mean of a ring's corners, enough to find which strip a small window is in. */
export function centreOf(ring: Vec2[]): Vec2 {
  let x = 0, y = 0;
  for (const p of ring) { x += p.x; y += p.y; }
  return { x: x / ring.length, y: y / ring.length };
}

/** Winding containment, same as the export */
export function inRing(p: Vec2, ring: Vec2[]): boolean {
  let w = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i]!, b = ring[j]!;
    if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) w = !w;
  }
  return w;
}

/** Sheet under everything for the current build, tp maps flat to canvas */
export function substrateParts(
  material: SimMaterial,
  faces: FlatFace[],
  tiles: TilePoly[],
  gaps: GapEdge[],
  tp: (p: Vec2) => Vec2,
): string[] {
  const printed = material === "printed";
  const out: string[] = [];
  for (const f of faces) {
    if (f.poly.length < 3) continue;
    out.push(`<path d="${closedPath(f.poly.map(tp))}" class="${printed ? "el-cloth" : "el-sheet"}" />`);
  }
  if (printed) {
    for (const t of tiles) {
      if (t.ring.length < 3) continue;
      out.push(`<path d="${closedPath(t.ring.map(tp))}" class="el-tile" />`);
    }
    return out;
  }
  // mountain and valley drawn apart since copper cracks over a mountain
  for (const g of gaps) {
    const kind = g.assignment === "M" ? "el-crease-m" : g.assignment === "V" ? "el-crease-v" : "el-crease-f";
    const [e0, e1] = g.ends;
    out.push(`<path d="M ${ptStr(tp(e0))} L ${ptStr(tp(e1))}" class="el-crease ${kind}" />`);
  }
  return out;
}

/** Carrier frame and tabs, one copper piece holding every trace */
export function carrierFrameParts(
  frame: { outer: { x0: number; y0: number; x1: number; y1: number }; window: { x0: number; y0: number; x1: number; y1: number } },
  tabPaths: Vec2[][],
  tabWidth: number,
): string[] {
  // window as a hole so the frame reads as a border
  const out = [
    `<path d="${rectPath(frame.outer)} ${rectPath(frame.window)}" class="el-carrier" fill-rule="evenodd" />`,
  ];
  for (const path of tabPaths) {
    if (path.length < 2) continue;
    const d = "M " + path.map((p, i) => (i === 0 ? "" : "L ") + ptStr(p)).join(" ");
    out.push(`<path d="${d}" class="el-carrier-tab" fill="none" stroke-width="${fmt(tabWidth)}" />`);
  }
  return out;
}

/** Ratsnest: one dashed line per connection the router could not lay. Drawn as "wire", never as tape */
export function ratsnestParts(
  nets: { ratsnest?: [Vec2, Vec2][] }[] | undefined,
  tp: (p: Vec2) => Vec2,
): string[] {
  const rats: SceneItem[] = [];
  for (const n of nets ?? []) {
    for (const [a, b] of n.ratsnest ?? []) {
      rats.push({
        kind: "wire",
        d: `M ${ptStr(tp(a))} L ${ptStr(tp(b))}`,
        cls: "el-ratsnest",
        // 1px via vector-effect so it does not thin out when zoomed out
        width: 1,
      });
    }
  }
  return rats.length ? [sceneSvg(rats)] : [];
}

/** Jump marker sizes in sheet mm, fixed since none is copper, label matches the designator size */
const JUMP_LAND_R = 0.9;
const JUMP_LABEL_SIZE = 1.5;
/** Label offset from the land, up and right of the dashed link */
const JUMP_LABEL_OFF = 1.2;

// jumpLabels lives in model/ so the export can use it, re-exported for the canvas
export { jumpLabels } from "../model/manual-jump.js";

/**
 * Jump: dashed link, land rings and labels at both ends, drawn as "wire" like the ratsnest. The lands
 * are ordinary Trace2Ds drawn elsewhere. labels is index-aligned with jumps, from jumpLabels.
 */
export function jumpParts(jumps: Jump[], labels: string[], tp: (p: Vec2) => Vec2): SceneItem[] {
  const out: SceneItem[] = [];
  for (const [i, j] of jumps.entries()) {
    const a = tp(j.a), b = tp(j.b);
    out.push({
      kind: "wire",
      d: `M ${ptStr(a)} L ${ptStr(b)}`,
      cls: "el-jump",
      // one screen pixel via vector-effect, like the ratsnest
      width: 1,
    });
    const label = labels[i] ?? "";
    for (const c of [a, b]) out.push({ kind: "dot", x: c.x, y: c.y, r: JUMP_LAND_R, cls: "el-jump-land" });
    for (const c of [a, b]) {
      out.push({
        kind: "text",
        x: c.x + JUMP_LABEL_OFF,
        y: c.y - JUMP_LABEL_OFF,
        size: JUMP_LABEL_SIZE,
        cls: "el-jump-label",
        value: label,
      });
    }
  }
  return out;
}

/** Battery as red PWR and dark GND squares, half is the router's settled size so drawn and planned match */
export function batteryParts(
  term: { pwr: Vec2; gnd: Vec2 },
  half: number,
  tp: (p: Vec2) => Vec2,
): string[] {
  const out: string[] = [];
  const square = (p: Vec2, cls: string, sign: string): void => {
    const c = tp(p);
    out.push(
      `<rect x="${fmt(c.x - half)}" y="${fmt(c.y - half)}" width="${fmt(2 * half)}" height="${fmt(2 * half)}" rx="${fmt(half * 0.22)}" class="${cls}" />`,
      `<text x="${fmt(c.x)}" y="${fmt(c.y)}" class="el-batt-sign" font-size="${fmt(half * 1.5)}">${sign}</text>`,
    );
  };
  square(term.gnd, "el-batt el-batt-gnd", "−");
  square(term.pwr, "el-batt el-batt-pwr", "+");
  return out;
}
