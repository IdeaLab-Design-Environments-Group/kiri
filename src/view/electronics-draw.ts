/**
 * Pure SVG layers for the electronics canvas: sheet, guides, carrier, ratsnest, battery, selection.
 * Printed draws tiles with hinge gaps, vinyl is one sheet with creases as score lines.
 */
import type { FlatFace, GapEdge, TilePoly, Vec2 } from "../model/electronics.js";
import type { Segment } from "../model/guide-lines.js";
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

/** Alignment lines: author guides and pattern centre lines. Never cut */
export function guideParts(guides: Segment[], centre: Segment[], tp: (p: Vec2) => Vec2): string[] {
  const line = ([a, b]: Segment, cls: string): string =>
    `<path d="M ${ptStr(tp(a))} L ${ptStr(tp(b))}" class="el-guide ${cls}" />`;
  return [...centre.map((s) => line(s, "el-guide-centre")), ...guides.map((s) => line(s, "el-guide-drawn"))];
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

/** Minimum selection ring radius in sheet mm, so tiny parts like LED_0603 get a visible ring */
const SELECT_RING_FLOOR_MM = 1.7;

/** Selection ring around a part's two ends, floored at SELECT_RING_FLOOR_MM */
export function selectionRing(a: Vec2, b: Vec2, cls: string): string {
  const c = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  const r = Math.max(Math.hypot(b.x - a.x, b.y - a.y) * 0.75, SELECT_RING_FLOOR_MM);
  return `<circle cx="${fmt(c.x)}" cy="${fmt(c.y)}" r="${fmt(r)}" class="${cls}" />`;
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
