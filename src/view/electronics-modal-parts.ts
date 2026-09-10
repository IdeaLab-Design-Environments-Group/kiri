/** Pure drawings for placed parts on the electronics canvas, editor state comes in as PartDrawContext */
import {
  type GapEdge,
  type Led,
  type Vec2,
  gapForLed,
} from "../model/electronics.js";
import {
  type ResistorShape,
  partShape,
  resistorShape,
  switchShape,
} from "../model/copper-svg-export.js";
import { freeSpan, type RoutedCircuit, type Trace2D } from "../model/electronics-routing.js";
import type { PlacedPart } from "../model/electronics.js";
import { footprintById } from "../model/library.js";
import type { Footprint } from "../model/footprint.js";
import { R_1206, SW_SPDT } from "../model/library.js";
import { PART_BY_ID, ledPart, ledPitch } from "./electronics-palette.js";
import { fmt, isZero } from "./electronics-draw.js";

/** Minimum selection ring radius in sheet mm, so tiny parts like LED_0603 get a visible ring */
const SELECT_RING_FLOOR_MM = 1.7;

/** View fraction a pad must reach before its pin name shows, later than designators */
const PAD_LABEL_VIEW_FRACTION = 0.035;

/** Assumed canvas width in px when the element cannot report one (headless DOM) */
const CANVAS_PX = 900;

/** Screen px per rendered mm for partSvg's text floor; 18 is where glyphs become legible */
const PX_PER_RENDERED_MM = 18;

/** Part in series on a rail, before its footprint lookup */
export interface PlacedSpan {
  component: string;
  a: Vec2;
  b: Vec2;
  flip?: boolean;
  source?: number;
}

/** Editor state these drawings read, gathered once per repaint */
export interface PartDrawContext {
  /** Pattern hinges, for an LED with no planned pads */
  gaps: GapEdge[];
  /** Plan on the canvas: LED pads and the two legacy part lists */
  routed: RoutedCircuit;
  /** Library parts seated on a rail or free on a tile */
  parts: PlacedSpan[];
  /** The circuit's LEDs, in the order they were placed. */
  leds: Led[];
  /** Flat-pattern to canvas point (modal tp) */
  tp: (p: Vec2) => Vec2;
  /** Canvas units per flat-pattern unit (modal scale()) */
  scale: number;
  /** Export frame mirrored an odd number of times (modal frameFlipped()) */
  frameFlipped: boolean;
}

/** Selection ring around a part's two ends, floored at SELECT_RING_FLOOR_MM */
export function selectionRing(a: Vec2, b: Vec2, cls: string): string {
  const c = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  const r = Math.max(Math.hypot(b.x - a.x, b.y - a.y) * 0.75, SELECT_RING_FLOOR_MM);
  return `<circle cx="${fmt(c.x)}" cy="${fmt(c.y)}" r="${fmt(r)}" class="${cls}" />`;
}

/**
 * LED pad positions in flat units, or null if its hinge is gone. Router pads when routed (pwr is anode).
 * Unrouted LEDs are drawn at their own pitch centred on the hinge.
 */
export function ledPads(ctx: PartDrawContext, led: Led, i: number): { pwr: Vec2; gnd: Vec2 } | null {
  const gap = gapForLed(ctx.gaps, led);
  if (!gap) return null;
  const planned = ctx.routed.pads[i];
  if (planned && !isZero(planned.pwr) && !isZero(planned.gnd)) {
    return { pwr: planned.pwr, gnd: planned.gnd };
  }
  // lie along the hinge legs, or across the shared edge when the legs coincide
  let ax = gap.legA.x - gap.legB.x, ay = gap.legA.y - gap.legB.y;
  if (Math.hypot(ax, ay) < 1e-6) {
    const [e0, e1] = gap.ends;
    ax = -(e1.y - e0.y); ay = e1.x - e0.x;
  }
  const al = Math.hypot(ax, ay) || 1;
  ax /= al; ay /= al;
  // flat units, so convert the mm half-pitch out of the print scale
  const sep = ledPitch(ledPart(led).footprint) / 2 / (ctx.scale || 1);
  const mid = gap.point;
  return {
    pwr: { x: mid.x + ax * sep, y: mid.y + ay * sep },
    gnd: { x: mid.x - ax * sep, y: mid.y - ay * sep },
  };
}

/** Drawn shape of a placed library part, in sheet mm */
export function partShapeOf(ctx: PartDrawContext, p: PlacedSpan): ResistorShape | null {
  const fp = PART_BY_ID.get(p.component)?.footprint;
  return fp ? partShape(fp, ctx.tp(p.a), ctx.tp(p.b), p.flip, ctx.frameFlipped) : null;
}

/** All canvas parts with footprints, in cut-file order so designators match the files */
export function drawnParts(
  ctx: PartDrawContext,
): { component: string; footprint: Footprint; shape: ResistorShape }[] {
  const out: { component: string; footprint: Footprint; shape: ResistorShape }[] = [];
  const add = (component: string, footprint: Footprint, shape: ResistorShape | null): void => {
    if (shape) out.push({ component, footprint, shape });
  };
  for (const r of ctx.routed.resistors) {
    // The same shape the cut files draw, so the canvas cannot drift from them.
    add("R_1206", R_1206, resistorShape(ctx.tp(r.a), ctx.tp(r.b), ctx.frameFlipped));
  }
  for (const w of ctx.routed.switches) {
    add("SW_SPDT", SW_SPDT, switchShape(ctx.tp(w.a), ctx.tp(w.b), w.flip, ctx.frameFlipped));
  }
  // other library parts, drawn from their footprints by the generic shape
  for (const p of ctx.parts) {
    const fp = PART_BY_ID.get(p.component)?.footprint;
    if (fp) add(p.component, fp, partShapeOf(ctx, p));
  }
  // LEDs last, matching cut file order so designators agree. Drawn inline, pad 1 on PWR.
  // No flip passed, the turn already chose which hinge leg is PWR.
  ctx.leds.forEach((led, i) => {
    const pads = ledPads(ctx, led, i);
    if (!pads) return;
    const c = ledPart(led);
    add(c.id, c.footprint,
      partShape(c.footprint, ctx.tp(pads.pwr), ctx.tp(pads.gnd), undefined, ctx.frameFlipped));
  });
  return out;
}

/** True when the part's pads are large enough on screen to hold pin names */
export function padLabelsFit(sh: ResistorShape, viewW: number): boolean {
  return padMinOf(sh) >= viewW * PAD_LABEL_VIEW_FRACTION;
}

/** Rendered units per sheet mm, so partSvg can drop text too small to read */
export function renderScale(svg: { clientWidth?: number }, viewW: number): number {
  const px = svg.clientWidth || CANVAS_PX;
  return px / Math.max(viewW, 1e-9) / PX_PER_RENDERED_MM;
}

/** Smallest pad dimension of a part in sheet mm, which decides if a name fits */
function padMinOf(sh: ResistorShape): number {
  let m = Infinity;
  for (const l of sh.leads) {
    m = Math.min(m, l.width, Math.hypot(l.b.x - l.a.x, l.b.y - l.a.y));
  }
  return Number.isFinite(m) ? m : 0;
}

/**
 * Free parts with a/b endpoints made from drop point and rotation, partFit.gap long.
 * The router skips free parts, so without this they would not be drawn.
 */
export function freeParts(
parts: PlacedPart[],
tapeW: number,
tapeMm: number,
): { component: string; a: Vec2; b: Vec2; flip?: boolean; source?: number }[] {
  const out: { component: string; a: Vec2; b: Vec2; flip?: boolean; source?: number }[] = [];
  parts.forEach((p, source) => {
    if (!p.free) return;
    const fp = footprintById(p.component);
    if (!fp) return; // part missing from the library, skip it
    // span from the router's freeSpan, which carries the inline flip rule
    const { a, b } = freeSpan(p, fp, tapeW, tapeMm);
    out.push({
      component: p.component,
      a, b,
      ...(p.flip === undefined ? {} : { flip: p.flip }),
      source,
    });
  });
  return out;
}

/** Nearest point on any run, where a resistor would break the copper, either rail works in series */
export function nearestOnRail(
traces: Trace2D[],
p: Vec2,
): { point: Vec2; dist: number; rot: number } | null {
  let best: { point: Vec2; dist: number; rot: number } | null = null;
  for (const t of traces) {
    for (let i = 1; i < t.pts.length; i++) {
      const a = t.pts[i - 1]!, b = t.pts[i]!;
      const l2 = (b.x - a.x) ** 2 + (b.y - a.y) ** 2;
      if (l2 < 1e-18) continue;
      const u = Math.max(0, Math.min(1, ((p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y)) / l2));
      const q = { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
      const d = Math.hypot(p.x - q.x, p.y - q.y);
      // run direction here, so the part is stored at its seated angle
      if (!best || d < best.dist) {
        best = { point: q, dist: d, rot: (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI };
      }
    }
  }
  return best;
}
