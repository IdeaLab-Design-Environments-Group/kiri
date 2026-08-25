/** Draws a placed part like a PCB layout tool: pads, mask and pad names, in sheet mm. Paints only. */
import { padNamed, padPoints, type Footprint, type Vec2 } from "./footprint.js";
import type { ResistorShape } from "./copper-svg-export.js";

/** PCB layer colours for parts. Net, cut and score colours live elsewhere. */
export const PCB_COLOURS = {
  /** The pad's copper. */
  copper: "#be7a27",
  /** Mask opening over the copper, the visible gold */
  mask: "#ffa50a",
  /** The terminal's own name, written on the pad. */
  padLabel: "#ffff99",
  /** The designator, beside the part. */
  componentLabel: "#00e5e5",
  /** A dot at the part's origin. */
  origin: "#8b1a1a",
} as const;

/** How much of a pad's short side is left showing as bare copper around the mask opening. */
const RIM = 0.16;

/** Mask outline width as a fraction of pad short side, so pads read on the copper carrier too */
const MASK_LINE = 0.1;

/** Designator size in sheet mm, same for every part */
const DESIGNATOR_MM = 1.5;

/** Smallest label worth emitting, in rendered mm. Smaller ones are dropped. */
const MIN_TEXT_MM = 0.62;

/** Roughly how wide one character is, as a fraction of the font size, in a sans face. */
const CHAR_W = 0.62;

/** Trim float noise from rotation, same rounding as the SVG exports */
function fmt(n: number): string {
  return Number(n.toFixed(4)).toString();
}

/** Escape text for SVG */
function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** Per-family designators in placement order. Family is the id before the first underscore. */
export function designators(parts: { component: string }[]): string[] {
  const seen = new Map<string, number>();
  return parts.map((p) => {
    const family = familyOf(p.component);
    const n = (seen.get(family) ?? 0) + 1;
    seen.set(family, n);
    return `${family}${n}`;
  });
}

function familyOf(component: string): string {
  const head = (component ?? "").split("_")[0]!.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  return head || "U";
}

interface Lead {
  a: Vec2;
  b: Vec2;
  width: number;
  name?: string;
  /** Footprint x runs across the rail and y along it, see padRing */
  swap?: boolean;
}

/** A lead's rectangle as a frame: centre and its two axes */
interface Frame {
  c: Vec2;
  /** Along a→b, and its length */
  d: Vec2;
  len: number;
  /** Across it, and how wide. */
  p: Vec2;
  wid: number;
}

function frameOf(l: Lead): Frame | null {
  const dx = l.b.x - l.a.x, dy = l.b.y - l.a.y;
  const len = Math.hypot(dx, dy);
  if (!(len > 1e-9) || !(l.width > 0)) return null;
  const d = { x: dx / len, y: dy / len };
  return { c: { x: (l.a.x + l.b.x) / 2, y: (l.a.y + l.b.y) / 2 }, d, len, p: { x: -d.y, y: d.x }, wid: l.width };
}

function at(f: Frame, along: number, across: number): Vec2 {
  return { x: f.c.x + f.d.x * along + f.p.x * across, y: f.c.y + f.d.y * along + f.p.y * across };
}

/** The lead's own rectangle as a ring, fallback when the pad outline is unavailable */
function rectRing(f: Frame, rim: number): Vec2[] {
  const hl = f.len / 2 - rim, hw = f.wid / 2 - rim;
  return [at(f, -hl, -hw), at(f, hl, -hw), at(f, hl, hw), at(f, -hl, hw)];
}

/** The pad's true outline scaled onto the lead's rectangle. May mirror, fine since every pad is symmetric. */
function padRing(fp: Footprint, l: Lead, f: Frame, rim: number): Vec2[] {
  if (!l.name) return rectRing(f, rim);
  let pts: Vec2[];
  try {
    pts = padPoints(padNamed(fp, l.name));
  } catch {
    return rectRing(f, rim);
  }
  if (pts.length < 3) return rectRing(f, rim);
  const xs = pts.map((q) => q.x), ys = pts.map((q) => q.y);
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  const bw = maxX - minX, bh = maxY - minY;
  if (!(bw > 1e-9) || !(bh > 1e-9)) return rectRing(f, rim);
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
  // swap marks pads a quarter turn round, which the lead rectangle can't tell
  const [along, across] = l.swap ? [bh, bw] : [bw, bh];
  const kl = (f.len - 2 * rim) / across, kw = (f.wid - 2 * rim) / along;
  // swap picks the coordinates as well as the scale, or pads get stretched
  return l.swap
    ? pts.map((q) => at(f, (q.x - cx) * kl, (q.y - cy) * kw))
    : pts.map((q) => at(f, (q.y - cy) * kl, (q.x - cx) * kw));
}

function ringPath(ring: Vec2[]): string {
  return "M " + ring.map((p, i) => (i === 0 ? "" : "L ") + `${fmt(p.x)} ${fmt(p.y)}`).join(" ") + " Z";
}

/** Upright label, or null if too small to read. scale is rendered units per sheet mm. */
function label(text: string, c: Vec2, size: number, colour: string, scale: number): string | null {
  if (!text || !(size > 0) || !(size * scale >= MIN_TEXT_MM)) return null;
  return (
    `<text x="${fmt(c.x)}" y="${fmt(c.y)}" fill="${colour}" font-family="sans-serif" ` +
    `font-size="${fmt(size)}" text-anchor="middle" dominant-baseline="central">${esc(text)}</text>`
  );
}

/** Upright bounding box of a ring, the room for a label */
function extent(ring: Vec2[]): { c: Vec2; w: number; h: number } {
  const xs = ring.map((p) => p.x), ys = ring.map((p) => p.y);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  return { c: { x: (x0 + x1) / 2, y: (y0 + y1) / 2 }, w: x1 - x0, h: y1 - y0 };
}

/** One placed part as SVG in paint order. labels: false drops pad names, scale only culls text. */
export function partSvg(
  fp: Footprint,
  shape: ResistorShape,
  designator: string,
  opts?: { labels?: boolean; scale?: number },
): string[] {
  const scale = opts?.scale ?? 1;
  const labels = opts?.labels !== false;
  const out: string[] = [];
  const rings: { copper: Vec2[]; mask: Vec2[]; f: Frame; name?: string }[] = [];

  for (const l of shape.leads as Lead[]) {
    const f = frameOf(l);
    if (!f) continue;
    // mask is the same outline inset by an even rim, so the copper shows as an edge
    const rim = RIM * Math.min(f.len, f.wid);
    rings.push({
      copper: padRing(fp, l, f, 0), mask: padRing(fp, l, f, rim), f,
      ...(l.name ? { name: l.name } : {}),
    });
  }

  // 1. copper with the mask opening over it
  for (const { copper, f } of rings) {
    out.push(
      `<path d="${ringPath(copper)}" fill="${PCB_COLOURS.copper}" stroke="${PCB_COLOURS.mask}" ` +
        `stroke-width="${fmt(MASK_LINE * Math.min(f.len, f.wid))}" stroke-linejoin="round" />`,
    );
  }
  for (const { mask } of rings) {
    out.push(`<path d="${ringPath(mask)}" fill="${PCB_COLOURS.mask}" />`);
  }

  // 2. mounting holes as rings, drawn only, never cut
  for (const h of shape.holes ?? []) {
    const r = h.r * 1.25;
    const w = h.r * 0.55;
    out.push(
      `<circle cx="${fmt(h.c.x)}" cy="${fmt(h.c.y)}" r="${fmt(r)}" fill="none" ` +
        `stroke="${PCB_COLOURS.copper}" stroke-width="${fmt(w)}" />`,
      `<circle cx="${fmt(h.c.x)}" cy="${fmt(h.c.y)}" r="${fmt(r)}" fill="none" ` +
        `stroke="${PCB_COLOURS.mask}" stroke-width="${fmt(w * 0.55)}" />`,
    );
  }

  // 3. pad names, sized to fit each pad
  if (labels) {
    for (const { mask, name } of rings) {
      const box = extent(mask);
      if (!name) continue;
      const fit = (box.w * 0.86) / Math.max(1, name.length * CHAR_W);
      const t = label(name, box.c, Math.min(box.h * 0.7, fit), PCB_COLOURS.padLabel, scale);
      if (t) out.push(t);
    }
  }

  // 4. designator and origin dot. One designator size for every part in a drawing.
  const b = shape.body;
  const rad = (b.angle * Math.PI) / 180;
  const axes: Vec2[] = [
    { x: Math.cos(rad), y: Math.sin(rad) },
    { x: -Math.cos(rad), y: -Math.sin(rad) },
    { x: -Math.sin(rad), y: Math.cos(rad) },
    { x: Math.sin(rad), y: -Math.cos(rad) },
  ];
  // designator goes on the side the pads reach least, off the copper
  const reachOf = (u: Vec2) => {
    let r = 0;
    for (const { copper } of rings) {
      for (const q of copper) r = Math.max(r, (q.x - b.cx) * u.x + (q.y - b.cy) * u.y);
    }
    return r;
  };
  const beside = axes.map((u) => ({ u, r: Math.max(reachOf(u), Math.min(b.w, b.h) / 2) }))
    .reduce((best, a) => (a.r < best.r ? a : best));
  const off = beside.r + DESIGNATOR_MM * 0.9;
  const c = { x: b.cx + beside.u.x * off, y: b.cy + beside.u.y * off };
  const t = label(designator, c, DESIGNATOR_MM, PCB_COLOURS.componentLabel, scale);
  if (t) out.push(t);
  out.push(
    `<circle cx="${fmt(b.cx)}" cy="${fmt(b.cy)}" r="${fmt(Math.max(0.12, Math.min(b.w, b.h) * 0.08))}" ` +
      `fill="${PCB_COLOURS.origin}" />`,
  );
  return out;
}
