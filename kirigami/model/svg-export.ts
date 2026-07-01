import type { PatternNet, PatternSegment, PatternStrokeRole } from "./pattern.js";
import type { FkldDownload } from "./fkld-export.js";
import { createZip } from "./zip.js";

/**
 * Cricut SVG export: a black cut file (notched outline and apex hole as one even-odd fill) and a
 * blue score file (valley creases and polygon slants), zipped into one folder at mm size.
 */

const CUT_ROLES: readonly PatternStrokeRole[] = ["boundary", "cut"];
const SCORE_ROLES: readonly PatternStrokeRole[] = ["fold"];

/** Cut layer colour, assign "Cut" in Cricut Design Space */
export const CUT_COLOR = "#000000";
/** Score layer colour, assign "Score" in Cricut Design Space */
export const SCORE_COLOR = "#0000ff";
/** Stroke width (mm) for the exported cut/score lines. */
export const LINE_STROKE_WIDTH = 0.25;
/** Inset (mm) at each end of a score line so Cricut doesn't weld it to a cut and split the piece */
export const SCORE_END_GAP = 1.5;

export interface CricutSvgFile {
  filename: string;
  svg: string;
}

/** Zip with the cut and score SVGs in one folder */
export interface ExportArchive {
  filename: string;
  bytes: Uint8Array;
}

/** Inline preview SVGs (fit-to-box, non-scaling strokes) for the export modal. */
export interface CricutPreviews {
  /** Cut layer only. */
  cut: string;
  /** Score layer only. */
  score: string;
  /** Cut + score overlaid, same origin. */
  both: string;
}

/** Everything the export modal needs: thumbnails to show and the downloads to offer. */
export interface ExportPayload {
  previews: CricutPreviews;
  /** Two separate SVGs (cut, score) packed in one zip folder. */
  archive: ExportArchive;
  /** One combined SVG where stroke colour denotes the operation, or null when empty. */
  combined: CricutSvgFile | null;
  /** FKLD download, null when the pattern is empty. Filled in by the controller */
  fkld: FkldDownload | null;
}

/** One file per operation (cut, score). Layers with no paths are omitted. */
export function buildCricutSvgFiles(
  net: PatternNet,
  baseName = "akde-kirigami",
): CricutSvgFile[] {
  const cuts = cutSegments(net);
  const scores = scoreSegments(net);

  const files: CricutSvgFile[] = [];
  if (cuts.length > 0) {
    files.push({
      filename: `${baseName}-cut.svg`,
      svg: svgWrap(net, cutBodyMarkup(cuts, "  ")),
    });
  }
  if (scores.length > 0) {
    files.push({
      filename: `${baseName}-score.svg`,
      svg: svgWrap(net, linesMarkup(scores, "score", SCORE_COLOR, "  ")),
    });
  }
  return files;
}

/**
 * One SVG with both operations: cuts in CUT_COLOR (black), scores in SCORE_COLOR (blue).
 * For slicebug: --map 000000:fine_point_blade --map 0000ff:scoring_stylus. Null if empty.
 */
export function buildCombinedCricutSvg(
  net: PatternNet,
  baseName = "akde-kirigami",
): CricutSvgFile | null {
  const cuts = cutSegments(net);
  const scores = scoreSegments(net);
  if (cuts.length === 0 && scores.length === 0) return null;
  const body = [
    cuts.length > 0 ? cutBodyMarkup(cuts, "  ") : "",
    scores.length > 0 ? linesMarkup(scores, "score", SCORE_COLOR, "  ") : "",
  ]
    .filter((m) => m.length > 0)
    .join("\n");
  return {
    filename: `${baseName}-combined.svg`,
    svg: svgWrap(net, body),
  };
}

/** Zip the cut and score SVGs into one baseName/ folder, null if empty */
export function buildCricutZip(
  net: PatternNet,
  baseName = "akde-kirigami",
): ExportArchive | null {
  const files = buildCricutSvgFiles(net, baseName);
  if (files.length === 0) return null;
  const enc = new TextEncoder();
  const entries = files.map((f) => ({
    name: `${baseName}/${f.filename}`,
    data: enc.encode(f.svg),
  }));
  return { filename: `${baseName}.zip`, bytes: createZip(entries) };
}

/** Cut, score and overlaid previews on one viewBox, with non-scaling strokes */
export function buildCricutPreviews(net: PatternNet): CricutPreviews {
  const cuts = cutSegments(net);
  const scores = scoreSegments(net);
  return {
    cut: previewSvg(net, [{ segs: cuts, color: CUT_COLOR }]),
    score: previewSvg(net, [{ segs: scores, color: SCORE_COLOR }]),
    both: previewSvg(net, [
      { segs: cuts, color: CUT_COLOR },
      { segs: scores, color: SCORE_COLOR },
    ]),
  };
}

/** SVG export payload (previews, zip, combined), null if empty. The controller fills in fkld */
export function buildExportPayload(
  net: PatternNet,
  baseName = "akde-kirigami",
): ExportPayload | null {
  const archive = buildCricutZip(net, baseName);
  if (!archive) return null;
  return {
    previews: buildCricutPreviews(net),
    archive,
    combined: buildCombinedCricutSvg(net, baseName),
    fkld: null,
  };
}

function previewSvg(
  net: PatternNet,
  groups: { segs: PatternSegment[]; color: string }[],
): string {
  const [x, y, w, h] = net.viewBox;
  const body = groups
    .filter((g) => g.segs.length > 0)
    .map(
      (g) =>
        `<g fill="none" stroke="${g.color}">` +
        g.segs
          .map(
            (s) =>
              `<path d="${s.d}" vector-effect="non-scaling-stroke" stroke-width="1.2" />`,
          )
          .join("") +
        `</g>`,
    )
    .join("");
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" ` +
    `viewBox="${fmt(x)} ${fmt(y)} ${fmt(w)} ${fmt(h)}" ` +
    `preserveAspectRatio="xMidYMid meet" width="100%" height="100%">${body}</svg>`
  );
}

/** Wrap markup in an mm-sized SVG with the net's viewBox so layers stay registered */
function svgWrap(net: PatternNet, body: string): string {
  const [x, y, w, h] = net.viewBox;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" ` +
    `width="${fmt(w)}mm" height="${fmt(h)}mm" ` +
    `viewBox="${fmt(x)} ${fmt(y)} ${fmt(w)} ${fmt(h)}">\n` +
    `${body}\n` +
    `</svg>\n`
  );
}

/**
 * All segments as one compound stroked path in a g. Cricut scatters separate paths
 * on the mat, so a compound path keeps the score lines registered with the cut.
 */
function linesMarkup(
  segs: PatternSegment[],
  id: string,
  color: string,
  indent = "",
): string {
  const d = segs.map((s) => s.d.trim()).join(" ");
  return (
    `${indent}<g id="${id}" fill="none" stroke="${color}" ` +
    `stroke-width="${LINE_STROKE_WIDTH}">\n` +
    `${indent}  <path d="${d}" fill="none" stroke="${color}" ` +
    `stroke-width="${LINE_STROKE_WIDTH}" />\n` +
    `${indent}</g>`
  );
}

/** Cut layer: one even-odd filled path (boundary plus apex hole), no stroke, so Cricut cuts once */
function cutBodyMarkup(cuts: PatternSegment[], indent = ""): string {
  const closed: string[] = [];
  const open: string[] = [];
  for (const seg of cuts) {
    const d = seg.d.trim();
    if (/[zZ]\s*$/.test(d)) closed.push(d);
    else open.push(d);
  }
  const parts: string[] = [];
  if (closed.length > 0) {
    parts.push(
      `${indent}  <path fill="${CUT_COLOR}" fill-rule="evenodd" stroke="none" ` +
        `d="${closed.join(" ")}" />`,
    );
  }
  if (open.length > 0) {
    parts.push(
      `${indent}  <path fill="none" stroke="${CUT_COLOR}" ` +
        `stroke-width="${LINE_STROKE_WIDTH}" d="${open.join(" ")}" />`,
    );
  }
  return `${indent}<g id="cut">\n${parts.join("\n")}\n${indent}</g>`;
}

function fmt(n: number): string {
  return Number.isFinite(n) ? String(Math.round(n * 1000) / 1000) : "0";
}

/** Score lines: valley creases and polygon slant edges, each inset by SCORE_END_GAP */
function scoreSegments(net: PatternNet): PatternSegment[] {
  const folds: PatternSegment[] = [];
  for (const s of net.segments) {
    if (!SCORE_ROLES.includes(s.role)) continue;
    const shortened = shortenLine(s.d, SCORE_END_GAP);
    if (shortened) folds.push({ ...s, d: shortened });
  }
  return [...folds, ...polygonSlantSegments(net)];
}

/** Polygon slant edges as end-inset score lines */
function polygonSlantSegments(net: PatternNet): PatternSegment[] {
  const out: PatternSegment[] = [];
  for (const seg of net.segments) {
    if (seg.role !== "polygon") continue;
    const verts = parsePathPoints(seg.d);
    if (verts.length < 3) continue;
    const [tip, outerL, outerR] = verts;
    for (const corner of [outerL, outerR]) {
      const shortened = shortenLine(
        `M ${tip!.x} ${tip!.y} L ${corner!.x} ${corner!.y}`,
        SCORE_END_GAP,
      );
      if (shortened) out.push({ role: "fold", d: shortened });
    }
  }
  return out;
}

/** Pull both ends of a two-point line in by gap, null if shorter than 2·gap */
function shortenLine(d: string, gap: number): string | null {
  const verts = parsePathPoints(d);
  if (verts.length < 2) return null;
  const a = verts[0]!;
  const b = verts[verts.length - 1]!;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len < 2 * gap + 1e-6) return null;
  const ux = dx / len;
  const uy = dy / len;
  return (
    `M ${fmt(a.x + ux * gap)} ${fmt(a.y + uy * gap)} ` +
    `L ${fmt(b.x - ux * gap)} ${fmt(b.y - uy * gap)}`
  );
}

function parsePathPoints(d: string): { x: number; y: number }[] {
  const nums = d.match(/-?\d*\.?\d+(?:e[-+]?\d+)?/g)?.map(Number) ?? [];
  const out: { x: number; y: number }[] = [];
  for (let i = 0; i + 1 < nums.length; i += 2) out.push({ x: nums[i]!, y: nums[i + 1]! });
  return out;
}

/** Cut segments: notched boundary and the apex-hole cut */
function cutSegments(net: PatternNet): PatternSegment[] {
  return net.segments.filter((s) => CUT_ROLES.includes(s.role));
}

