/**
 * **Service** — the single facade over BOTH pattern-creation paths:
 *   1. the general mesh→pattern pipeline (M1–M5, `src/pipeline/`), and
 *   2. the pattern editor's painted lattice (see `fkldFromPatternGrid` below).
 *
 * (A third path, a one-click AKDE pyramid from `@kirigami/model`, was here until its header button was removed;
 * it is in git history if a richer generator ever wants it back.)
 *
 * Both return the same narrow `PatternOutcome`, so the controller (and any
 * future caller) never touches `KirigamizeResult`'s stage intermediates —
 * that shape stays a pipeline/test contract, narrowed here.
 */
import type { FoldFile } from "../model/fold-file.js";
// General mesh→pattern pipeline (M1–M5).
import { kirigamizeText } from "../pipeline/kirigamize.js";
import type { MeshSource } from "../pipeline/import.js";
// lattice drawn in the pattern editor to triangulated FOLD draft
import { GUIDE_KEY } from "../model/guide-lines.js";
import { gridToFold, type FoldDraft, type PatternGrid } from "../model/pattern-grid.js";
import { KEYS, serializeFkld } from "@dayangac/fkld";

export interface PatternOutcome {
  fkld: FoldFile;
  name: string;
  /** Human-readable result line for the status channel. */
  summary: string;
  /** False when part of the input was lost (extra shells dropped in conditioning). */
  ok: boolean;
}

/** Run the full mesh pipeline on mesh text or bytes and verify in the sim. Throws PipelineError. */
export function kirigamizeMesh(source: MeshSource, ext: "obj" | "stl", sourceName: string): PatternOutcome {
  const result = kirigamizeText(source, ext, { verify: true });
  const name = sourceName.replace(/\.(obj|stl)$/i, "") + ".fkld";
  const r = result.report;
  const cuts = result.plan.cutEdges.length + result.unfold.reliefEdges.length;
  const vents = result.unfold.vents.length;
  // a pattern that doesn't free-fold still shows at its goal pose, only a missing report is an error
  const verdict = r
    ? r.converged
      ? `folds from flat (d_H = ${r.foldFromFlat.dH.toFixed(2)} mm, ε = ${r.epsilon.toFixed(2)} mm)`
      : `shown at its folded form — guided (won't self-fold from flat; d_H = ${r.foldFromFlat.dH.toFixed(2)} mm)`
    : "unverified";
  // only one shell is conditioned, report any dropped ones
  const dropped = result.conditioning.find((c) => c.pass === "components" && c.changed > 0);
  return {
    fkld: result.fkld,
    name,
    summary:
      `Kirigamized "${sourceName}" → ${cuts} cuts${vents ? `, ${vents} vent(s)` : ""}, ` +
      `${result.sheet.faces.length} faces — ${verdict}.` +
      (dropped ? ` Warning: only the largest shell was kirigamized (${dropped.notes}).` : ""),
    ok: !dropped,
  };
}

// ---- secondary path: pattern editor (a painted lattice → FKLD) -------------

/** Editor lattice to FKLD FoldFile: gridToFold draft plus cut subtypes and a minimal architecture block. */
export function fkldFromPatternGrid(grid: PatternGrid): PatternOutcome {
  const draft = gridToFold(grid);
  const stem = `pattern-${grid.cols}x${grid.rows}`;
  const fkld = patternDraftToFkld(draft, grid, stem);
  const { M, V, B, C, F } = draft.counts;
  const guides = draft.guide.filter(Boolean).length;
  return {
    fkld,
    name: `${stem}.fkld`,
    ok: true,
    summary:
      `Pattern editor → ${grid.cols}×${grid.rows} grid: ${M} mountain, ${V} valley, ` +
      `${C} cut, ${B} boundary, ${F} facet edges over ${draft.faces_vertices.length} faces` +
      `${guides ? `, ${guides} of them guides` : ""}. ` +
      `Open 3D Sim to fold it.`,
  };
}

/** Serialize the editor's pattern to a downloadable `.fkld` payload (filename + JSON text). */
export function serializePatternGrid(grid: PatternGrid): { filename: string; text: string } {
  const draft = gridToFold(grid);
  const stem = `pattern-${grid.cols}x${grid.rows}`;
  return { filename: `${stem}.fkld`, text: serializeFkld(patternDraftToFkld(draft, grid, stem)) };
}

function patternDraftToFkld(
  draft: FoldDraft,
  grid: PatternGrid,
  title: string,
  foldAngleDeg?: (number | null)[],
): FoldFile {
  const out: FoldFile = {
    file_spec: 1.2,
    file_creator: "Kiri pattern editor",
    file_classes: ["singleModel"],
    frame_title: title,
    frame_classes: ["creasePattern"],
    frame_unit: "mm",
    vertices_coords: draft.vertices_coords,
    edges_vertices: draft.edges_vertices,
    edges_assignment: draft.edges_assignment,
    faces_vertices: draft.faces_vertices,
  };
  // explicit fold angles in degrees (e.g. ±90° walls) override the M/V ±180° default
  if (foldAngleDeg && foldAngleDeg.some((a) => a != null)) out.edges_foldAngle = foldAngleDeg;
  // Only emit the cut-subtype array when there are cuts to describe.
  if (draft.cutType.some((c) => c != null)) out[KEYS.edges.cutType] = draft.cutType;
  if (draft.guide.some(Boolean)) out[GUIDE_KEY] = draft.guide;
  out[KEYS.meta.architecture] = {
    scaleMeters: 0.001,
    materialThickness: 0.3,
    sourcePattern: { cols: grid.cols, rows: grid.rows, cellLength: grid.cellMm },
  };
  return out;
}
