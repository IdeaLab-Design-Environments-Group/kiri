/** Page side of folded copper planning in a Worker (#21). One job at a time, stale workers terminated. */
import {
  foldedOverlayJob,
  type FoldedOverlayJob,
  type FoldedOverlayPlanner,
  type FoldedOverlayReply,
} from "./electronics-service.js";
import type { AnchoredMesh } from "../model/trace-anchor.js";

/** Subset of Worker used here, fakeable in tests. */
export interface OverlayWorker {
  postMessage(job: FoldedOverlayJob): void;
  terminate(): void;
  onmessage: ((e: { data: FoldedOverlayReply }) => void) | null;
  onerror: ((e: { message: string }) => void) | null;
}

/** A planner that runs each job on a worker from `spawn`. */
export function createWorkerOverlayPlanner(spawn: () => OverlayWorker): FoldedOverlayPlanner {
  let worker: OverlayWorker | null = null;
  let abandon: (() => void) | null = null;
  return (input) => {
    if (abandon) {
      abandon();
      worker?.terminate();
      worker = null;
    }
    const w = (worker ??= spawn());
    return new Promise<AnchoredMesh[]>((resolve, reject) => {
      const done = () => {
        abandon = null;
        w.onmessage = null;
        w.onerror = null;
      };
      abandon = () => {
        done();
        reject(new Error("superseded by a newer plan"));
      };
      w.onmessage = ({ data }) => {
        done();
        if (data.warning !== null) input.onWarning?.(data.warning);
        resolve(data.traces);
      };
      w.onerror = (e) => {
        done();
        w.terminate();
        if (worker === w) worker = null;
        reject(new Error(e.message || "the route planner stopped"));
      };
      w.postMessage(foldedOverlayJob(input));
    });
  };
}

/** Background planner, or null without Worker (Node, vitest). */
export function backgroundOverlayPlanner(): FoldedOverlayPlanner | null {
  if (typeof Worker === "undefined") return null;
  return createWorkerOverlayPlanner(
    () => new Worker(new URL("./folded-overlay.worker.ts", import.meta.url), { type: "module" }) as unknown as OverlayWorker,
  );
}
