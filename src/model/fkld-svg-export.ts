/**
 * FKLD to vinyl cutter SVG: cut layer (B, C) in black, score layer (M, V) in blue, F dropped.
 * Shared mm viewBox for Cricut registration. Scores inset 1.5mm per end.
 */
import { createZip } from "@kirigami/model/zip.js";
import type { FoldFile } from "./fold-file.js";
import { type Trace2D, tapeRibbon, tapeWidthForDiag } from "./electronics.js";

const CUT_COLOR = "#000000";
const SCORE_COLOR = "#0000ff";
const COPPER_PWR = "#ff0000"; // PWR rail
const COPPER_GND = "#222222"; // GND rail (dark, conventional ground)
const STROKE_W = 0.25; // mm
const SCORE_END_GAP = 1.5; // mm trimmed from each end of a score line
const MARGIN = 8; // mm border around the pattern

export interface SvgFile {
  filename: string;
  svg: string;
}
export interface SvgArchive {
  filename: string;
  bytes: Uint8Array;
}
export interface SvgExportPayload {
  /** Inline thumbnails (fit-to-box, non-scaling strokes) for the modal. */
  previews: { cut: string; score: string; both: string };
  /** The two registered layer files (`…-cut.svg`, `…-score.svg`). */
  files: SvgFile[];
  /** One colour-coded file (black cut + blue score) for single-import workflows. */
  combined: SvgFile;
  /** `…-cut.svg` + `…-score.svg` zipped under a `<baseName>/` folder. */
  archive: SvgArchive;
}

type P = { x: number; y: number };

const fmt = (n: number): string => (Number.isFinite(n) ? String(Math.round(n * 1000) / 1000) : "0");

/**
 * Build the SVG export from a flat pattern, or null if there's nothing to cut.
 * Optional copper adds a red trace layer in the same mm frame.
 */
export function buildFkldSvgExport(
  fold: FoldFile,
  baseName = "kirigami",
  copper: Trace2D[] = [],
): SvgExportPayload | null {
  const coords = fold.vertices_coords;
  const edges = fold.edges_vertices;
  if (!Array.isArray(coords) || coords.length === 0 || !Array.isArray(edges) || edges.length === 0) {
    return null;
  }
  const assign = (fold.edges_assignment as string[] | undefined) ?? [];

  // bounds over flat x,y, then shift to a positive origin with margin and flip Y (FOLD y-up, SVG y-down)
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const pts: P[] = coords.map((c) => ({ x: Number(c[0]) || 0, y: Number(c[1]) || 0 }));
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  const w = maxX - minX + 2 * MARGIN;
  const h = maxY - minY + 2 * MARGIN;
  const T = (i: number): P => ({ x: pts[i]!.x - minX + MARGIN, y: maxY - pts[i]!.y + MARGIN });
  // same map for arbitrary flat points such as copper routes
  const TP = (p: P): P => ({ x: p.x - minX + MARGIN, y: maxY - p.y + MARGIN });

  // Cut layer: B silhouette and C cuts, kept separate so cuts stroke on top of the silhouette fill.
  // Score layer: M, V. F dropped.
  const boundaryEdges: [number, number][] = [];
  const cutEdges: [number, number][] = [];
  const scoreSegs: string[] = [];
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i];
    if (!e) continue;
    const a = e[0], b = e[1];
    if (a == null || b == null || a >= pts.length || b >= pts.length) continue;
    const role = assign[i] ?? "B";
    if (role === "B") {
      boundaryEdges.push([a, b]);
    } else if (role === "C") {
      cutEdges.push([a, b]);
    } else if (role === "M" || role === "V") {
      const seg = shortenedSeg(T(a), T(b), SCORE_END_GAP);
      if (seg) scoreSegs.push(seg);
    }
  }
  if (boundaryEdges.length === 0 && cutEdges.length === 0 && scoreSegs.length === 0) return null;

  const cutBody = cutMarkup(boundaryEdges, cutEdges, T);
  const scoreBody = scoreSegs.length
    ? `<path d="${scoreSegs.join(" ")}" fill="none" stroke="${SCORE_COLOR}" stroke-width="${STROKE_W}" />`
    : "";
  // same tape width as the modal preview, from the bbox diagonal
  const copperBody = copperMarkup(copper, TP, tapeWidthForDiag(Math.hypot(maxX - minX, maxY - minY)));

  const files: SvgFile[] = [];
  if (cutBody) files.push({ filename: `${baseName}-cut.svg`, svg: svgWrap(w, h, cutBody) });
  if (scoreBody) files.push({ filename: `${baseName}-score.svg`, svg: svgWrap(w, h, scoreBody) });
  if (copperBody) files.push({ filename: `${baseName}-copper.svg`, svg: svgWrap(w, h, copperBody) });

  const combined: SvgFile = {
    filename: `${baseName}-combined.svg`,
    svg: svgWrap(w, h, cutBody + scoreBody + copperBody),
  };

  const previews = {
    cut: previewWrap(w, h, cutBody),
    score: previewWrap(w, h, scoreBody),
    // "both" preview also shows copper
    both: previewWrap(w, h, cutBody + scoreBody + copperBody),
  };

  const enc = new TextEncoder();
  const archive: SvgArchive = {
    filename: `${baseName}.zip`,
    bytes: createZip(files.map((f) => ({ name: `${baseName}/${f.filename}`, data: enc.encode(f.svg) }))),
  };

  return { previews, files, combined, archive };
}

/**
 * Cut layer: B edges as one filled even-odd silhouette path, stroked instead if they don't form loops.
 * C edges always stroked on top. Closed meshes have no B, their outline is C lips.
 */
function cutMarkup(
  boundaryEdges: [number, number][],
  cutEdges: [number, number][],
  T: (i: number) => P,
): string {
  const parts: string[] = [];
  if (boundaryEdges.length > 0) {
    const loops = assembleLoops(boundaryEdges);
    if (loops) {
      const d = loops
        .map((loop) => "M " + loop.map((i, k) => (k === 0 ? "" : "L ") + ptStr(T(i))).join(" ") + " Z")
        .join(" ");
      parts.push(`<path d="${d}" fill="${CUT_COLOR}" fill-rule="evenodd" stroke="none" />`);
    } else {
      const d = boundaryEdges.map(([a, b]) => `M ${ptStr(T(a))} L ${ptStr(T(b))}`).join(" ");
      parts.push(`<path d="${d}" fill="none" stroke="${CUT_COLOR}" stroke-width="${STROKE_W}" />`);
    }
  }
  if (cutEdges.length > 0) {
    const d = cutEdges.map(([a, b]) => `M ${ptStr(T(a))} L ${ptStr(T(b))}`).join(" ");
    parts.push(`<path d="${d}" fill="none" stroke="${CUT_COLOR}" stroke-width="${STROKE_W}" />`);
  }
  return parts.join("");
}

/** Walk boundary edges into closed loops, null if any vertex isn't 2-regular */
function assembleLoops(bEdges: [number, number][]): number[][] | null {
  const adj = new Map<number, number[]>();
  for (const [a, b] of bEdges) {
    (adj.get(a) ?? adj.set(a, []).get(a)!).push(b);
    (adj.get(b) ?? adj.set(b, []).get(b)!).push(a);
  }
  for (const nbrs of adj.values()) if (nbrs.length !== 2) return null; // open / non-manifold → fallback
  const key = (a: number, b: number) => (a < b ? `${a}_${b}` : `${b}_${a}`);
  const used = new Set<string>();
  const loops: number[][] = [];
  for (const [a0, b0] of bEdges) {
    if (used.has(key(a0, b0))) continue;
    used.add(key(a0, b0));
    const loop = [a0];
    let prev = a0, cur = b0;
    while (cur !== a0) {
      loop.push(cur);
      const nbrs = adj.get(cur)!;
      const next = nbrs[0] === prev ? nbrs[1]! : nbrs[0]!;
      if (used.has(key(cur, next))) break;
      used.add(key(cur, next));
      prev = cur;
      cur = next;
    }
    loops.push(loop);
  }
  return loops;
}

/** Copper layer: tapeRibbon per route, one filled path per net (PWR red, GND dark), slightly translucent. */
function copperMarkup(copper: Trace2D[], TP: (p: P) => P, tapeW: number): string {
  if (!copper || copper.length === 0) return "";
  const byColor = new Map<string, string[]>();
  for (const seg of copper) {
    const pts = seg.points;
    if (!Array.isArray(pts) || pts.length < 2) continue;
    const color = seg.net === "gnd" ? COPPER_GND : COPPER_PWR;
    const ds = byColor.get(color) ?? byColor.set(color, []).get(color)!;
    for (const quad of tapeRibbon(pts, tapeW)) {
      ds.push("M " + quad.map((p, k) => (k === 0 ? "" : "L ") + ptStr(TP(p))).join(" ") + " Z");
    }
  }
  let out = "";
  for (const [color, ds] of byColor) {
    if (ds.length === 0) continue;
    out += `<path d="${ds.join(" ")}" fill="${color}" fill-opacity="0.85" stroke="none" />`;
  }
  return out;
}

/** Two-point path pulled in by gap at both ends, null if it would collapse */
function shortenedSeg(a: P, b: P, gap: number): string | null {
  const dx = b.x - a.x, dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len < 2 * gap + 1e-6) return `M ${ptStr(a)} L ${ptStr(b)}`; // too short to inset, keep full length
  const ux = dx / len, uy = dy / len;
  return `M ${fmt(a.x + ux * gap)} ${fmt(a.y + uy * gap)} L ${fmt(b.x - ux * gap)} ${fmt(b.y - uy * gap)}`;
}

const ptStr = (p: P): string => `${fmt(p.x)} ${fmt(p.y)}`;

/** mm-sized SVG on the shared viewBox so cut and score files register */
function svgWrap(w: number, h: number, body: string): string {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${fmt(w)}mm" height="${fmt(h)}mm" ` +
    `viewBox="0 0 ${fmt(w)} ${fmt(h)}">\n${body}\n</svg>\n`
  );
}

/** Fit-to-box preview with non-scaling strokes for the modal thumbnail */
function previewWrap(w: number, h: number, body: string): string {
  const withVE = body.replace(/<path /g, `<path vector-effect="non-scaling-stroke" `);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${fmt(w)} ${fmt(h)}" ` +
    `preserveAspectRatio="xMidYMid meet" width="100%" height="100%">${withVE}</svg>`
  );
}
