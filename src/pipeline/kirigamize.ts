/**
 * Kirigamizer driver (M5): mesh to verified cut+fold FKLD, returning every stage result.
 * Up to 3 attempts: solve, re-solve at 3x iterations, then add worst vertex as relief terminal.
 */

import { condition, assertGenusZero } from "./conditioning.js";
import { cutHandles } from "./handle-cut.js";
import { angleDefects } from "./curvature.js";
import { emitFkld } from "./emit.js";
import { parseMesh, type MeshSource } from "./import.js";
import { buildTopology } from "./mesh.js";
import { planCuts } from "./plan-cuts.js";
import { placeSheet } from "./route-seams.js";
import { ReliefBudgetError, seamedUnfold } from "./unfold.js";
import { DEFAULT_VERIFY, verifyFold, type VentHole } from "./verify.js";
import type { FoldFile } from "../model/fold-file.js";
import {
  PipelineError,
  type ConditionReport,
  type CutPlan,
  type DefectReport,
  type Sheet,
  type TriMesh,
  type UnfoldResult,
  type VerifyReport,
} from "./types.js";

export interface KirigamizeOptions {
  /** Seam visibility weight λ: w(e) = len(e) + λ·vis(e), vis(e) = 1−|θ_e|/π. 0 = length only. */
  lambda: number;
  /** dart cuts all δ>0, tuck-all tucks them, hybrid picks per vertex by cost (closed mesh: dart). */
  strategy: "dart" | "tuck-all" | "hybrid";
  /** Scale for tuck cost in hybrid mode (default 1). */
  tuckCostScale: number;
  /** Promote degree-1 dart leaves with δ < leafPruneDeltaMax to tucks. Default false. */
  leafPruning: boolean;
  /** Max δ (rad) for leaf pruning. Default π/4 ≈ 45°. */
  leafPruneDeltaMax: number;
  /**
   * Drop relief cuts the patch flattens without. Off by default: little gain and each
   * trial is a full re-cut and re-unfold.
   */
  pruneRelief: boolean;
  /** ε as a fraction of Q's bbox diagonal. */
  epsilonRel: number;
  /** Run the simulator verification (M5). */
  verify: boolean;
  /** Solver iteration cap per attempt. */
  iterations: number;
}

export const DEFAULT_KIRIGAMIZE: KirigamizeOptions = {
  lambda: 0,
  strategy: "dart",
  tuckCostScale: 1.0,
  leafPruning: false,
  leafPruneDeltaMax: Math.PI / 4,
  pruneRelief: false,
  epsilonRel: DEFAULT_VERIFY.epsilonRel,
  verify: true,
  iterations: DEFAULT_VERIFY.iterations,
};

export interface KirigamizeResult {
  fkld: FoldFile;
  conditioning: ConditionReport[];
  defects: DefectReport;
  plan: CutPlan;
  unfold: UnfoldResult;
  sheet: Sheet;
  report: VerifyReport | null;
}

export function kirigamize(input: TriMesh, options: Partial<KirigamizeOptions> = {}): KirigamizeResult {
  const opts = { ...DEFAULT_KIRIGAMIZE, ...options };

  // Stage 0: condition → cut handles (genus>0 → genus 0) → genus gate.
  const conditioned = condition(input);
  const handle = cutHandles(conditioned.mesh); // no-op for a genus-0 surface
  const mesh = handle.mesh;
  const reports = [...conditioned.reports, handle.report];
  const topo = buildTopology(mesh);
  assertGenusZero(mesh, topo); // now passes: any handles have been slit open

  // Stage 1: curvature.
  const defects = angleDefects(mesh, topo);

  // Stages 2–4 as a re-runnable unit (the optimize schedule re-plans once).
  const runPipeline = (extraTerminals: number[]) => {
    const plan = planCuts(mesh, topo, defects, {
      lambda: opts.lambda,
      strategy: opts.strategy,
      tuckCostScale: opts.tuckCostScale,
      leafPruning: opts.leafPruning,
      leafPruneDeltaMax: opts.leafPruneDeltaMax,
      extraTerminals,
    });
    const tuckSet = plan.perVertexAction
      .map((a, v) => ({ a, v }))
      .filter((x) => x.a === "tuck")
      .map((x) => x.v);
    let unfold: UnfoldResult;
    try {
      unfold = seamedUnfold(mesh, topo, plan, defects, { pruneRelief: opts.pruneRelief });
    } catch (err) {
      if (
        err instanceof PipelineError && err.stage === "unfold" &&
        !(err instanceof ReliefBudgetError) && tuckSet.length > 0
      ) {
        // tucked δ>0 vertices stay interior so the patch isn't developable, tuck creases not done yet
        throw new PipelineError(
          "unfold",
          `tuck-all left ${tuckSet.length} positive-curvature vertices uncut and Origamizer tuck crease generation is deferred — use strategy "dart" for non-developable targets`,
          { tuckSet },
        );
      }
      throw err;
    }
    const sheet = placeSheet(unfold, { mesh, topo, defects });
    const fkld = emitFkld(sheet, {
      defects,
      target: mesh,
      topo,
      tuckSet,
      actions: plan.perVertexAction,
      lambda: opts.lambda,
      strategy: opts.strategy,
    });
    return { plan, unfold, sheet, fkld };
  };

  // vent holes for vent-aware d_H: centered on the vent's source vertex, radius covers its ventEdges
  const ventHoles = (unfold: UnfoldResult): VentHole[] =>
    unfold.vents.map((vt) => {
      const center = mesh.vertices[vt.sourceVertex];
      let radiusMm = 0;
      for (const [a, b] of vt.ventEdges) {
        for (const v of [a, b]) {
          const g = unfold.goalPos[v];
          radiusMm = Math.max(radiusMm, Math.hypot(g.x - center.x, g.y - center.y, g.z - center.z));
        }
      }
      return { center, radiusMm };
    });

  let stages = runPipeline([]);
  if (!opts.verify) {
    return { ...stages, conditioning: reports, defects, report: null };
  }

  // Stage 5 (K4): fold, retry at 3x iterations, then re-plan with the worst vertex as a terminal
  let report = verifyFold(stages.fkld, mesh, {
    epsilonRel: opts.epsilonRel,
    iterations: opts.iterations,
    vents: ventHoles(stages.unfold),
  });
  let attempts = 1;

  if (!report.converged) {
    // Attempt 2: same pattern, triple the iteration budget.
    const longReport = verifyFold(stages.fkld, mesh, {
      epsilonRel: opts.epsilonRel,
      iterations: 3 * opts.iterations,
      vents: ventHoles(stages.unfold),
    });
    attempts = 2;
    if (longReport.foldFromFlat.dH <= report.foldFromFlat.dH) report = longReport;
  }

  if (!report.converged) {
    // Attempt 3: free the worst-fitting region with an extra relief terminal.
    const retried = runPipeline([report.worstSourceVertex]);
    const retriedReport = verifyFold(retried.fkld, mesh, {
      epsilonRel: opts.epsilonRel,
      iterations: opts.iterations,
      vents: ventHoles(retried.unfold),
    });
    attempts = 3;
    if (retriedReport.foldFromFlat.dH <= report.foldFromFlat.dH) {
      stages = retried;
      report = retriedReport;
    }
  }

  return {
    ...stages,
    conditioning: reports,
    defects,
    report: { ...report, attempts },
  };
}

/** Convenience wrapper for the controller: raw OBJ/STL text or bytes in, result out. */
export function kirigamizeText(
  source: MeshSource,
  ext: "obj" | "stl",
  options: Partial<KirigamizeOptions> = {},
): KirigamizeResult {
  return kirigamize(parseMesh(source, ext), options);
}
