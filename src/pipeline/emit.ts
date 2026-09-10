/**
 * FKLD emission (M4) via the KEYS registry. Boundary vertices are driven to the foldedForm goal,
 * read by fold-adapter.ts applyGuidedFold. Tucks are annotated as metadata only.
 */

import { KEYS, validateEdgeCutTypes, validateMoleculeArrays } from "@dayangac/fkld";
import { computeTheta, computeW } from "@kirigami/model/geometry.js";
import type { FoldFile } from "../model/fold-file.js";
import { edgeKey, edgeLength } from "./mesh.js";
import {
  PipelineError,
  type CutPlan,
  type DefectReport,
  type MeshTopology,
  type Sheet,
  type TriMesh,
} from "./types.js";

/** Per-vertex driven flag key, read by src/sim/fold-adapter.ts */
export const DRIVEN_KEY = "fkld:vertices_driven";

/**
 * Lip peer per edge: [peerEdge, aligned] on the two C edges of a cut, else null.
 * aligned = 1 when matching indices meet on folding. Unregistered fkld: key, copied in fold-adjacency.ts.
 */
export const LIP_PEER_KEY = "fkld:edges_lipPeer";

/** Lip-peer array for LIP_PEER_KEY. A lip missing one edge leaves both entries null. */
export function lipPeerArray(sheet: Sheet): ([number, 0 | 1] | null)[] {
  const peer = new Array<[number, 0 | 1] | null>(sheet.edges.length).fill(null);
  const byKey = new Map<string, number>();
  sheet.edges.forEach((e, i) => byKey.set(edgeKey(e.a, e.b), i));
  for (const lip of sheet.lips) {
    const eA = byKey.get(edgeKey(lip.lipA[0], lip.lipA[1]));
    const eB = byKey.get(edgeKey(lip.lipB[0], lip.lipB[1]));
    if (eA === undefined || eB === undefined) continue;
    const firstA = sheet.edges[eA].a === lip.lipA[0];
    const firstB = sheet.edges[eB].a === lip.lipB[0];
    const aligned = firstA === firstB ? 1 : 0;
    peer[eA] = [eB, aligned];
    peer[eB] = [eA, aligned];
  }
  return peer;
}

export interface EmitOptions {
  creator?: string;
  /** Source (Q) vertex ids handled by molecule tucking instead of cuts. */
  tuckSet?: number[];
  defects: DefectReport;
  /** Conditioned target Q in mm, source of the foldedForm goal */
  target: TriMesh;
  /** Topology of Q, for vertex degree and mean edge length in tuck math */
  topo: MeshTopology;
  /** planCuts per-vertex actions, written to fkld:vertices_reliefStrategy */
  actions?: CutPlan["perVertexAction"];
  lambda?: number;
  strategy?: string;
}


export function emitFkld(sheet: Sheet, opts: EmitOptions): FoldFile {
  const { defects, target, topo } = opts;
  const nV = sheet.vertices.length;
  const nE = sheet.edges.length;

  // --- standard FOLD arrays -------------------------------------------------
  const vertices_coords = sheet.vertices.map((p) => [p.x, p.y]);
  const edges_vertices = sheet.edges.map((e) => [e.a, e.b] as [number, number]);
  const edges_assignment = [...sheet.assignment];
  // edges_foldAngle is in degrees, M positive, V negative
  const edges_foldAngle = sheet.foldAngle.map((t) => (t === null ? null : (t * 180) / Math.PI));
  const faces_vertices = sheet.faces.map((f) => [...f]);

  // per-vertex FKLD arrays via origVertex. Vent vertices (−1) get defect 0, class "boundary".
  const angleDefect = sheet.origVertex.map((src) => (src >= 0 ? defects.defects[src] : 0));
  const curvatureClass = sheet.origVertex.map((src) => (src >= 0 ? defects.classes[src] : "boundary"));
  const reliefStrategy = sheet.origVertex.map((src) => {
    const action = src >= 0 ? (opts.actions?.[src] ?? "none") : "none";
    return action === "tuck" ? "molecule" : action === "none" ? "none" : "cut";
  });

  // --- molecule tuck annotation ---------------------------------------------
  const moleculeTheta = new Array<number | null>(nE).fill(null);
  const moleculeWidth = new Array<number | null>(nE).fill(null);
  for (const v of opts.tuckSet ?? []) {
    const degree = topo.vertexEdges[v].length;
    if (degree === 0) continue;
    const theta = computeTheta(defects.defects[v], degree);
    const sBar = topo.vertexEdges[v].reduce((acc, e) => acc + edgeLength(target, topo, e), 0) / degree;
    const width = computeW(sBar, theta);
    for (let e = 0; e < nE; e++) {
      if (sheet.assignment[e] === "B" || sheet.assignment[e] === "C") continue;
      const srcA = sheet.origVertex[sheet.edges[e].a];
      const srcB = sheet.origVertex[sheet.edges[e].b];
      if (srcA === v || srcB === v) {
        moleculeTheta[e] = theta;
        moleculeWidth[e] = width;
      }
    }
  }

  // --- guided-fold goal frame (goalPos carries synthesized vent vertices) ---
  const goal3D = sheet.goalPos.map((p) => [p.x, p.y, p.z]);
  // drive every sheet-boundary vertex, interior ones relax
  const driven = new Array<number>(nV).fill(0);
  for (let e = 0; e < nE; e++) {
    if (sheet.assignment[e] === "B" || sheet.assignment[e] === "C") {
      driven[sheet.edges[e].a] = 1;
      driven[sheet.edges[e].b] = 1;
    }
  }

  // --- fold adjacency: which two C edges are one cut's lips -----------------
  const lipPeer = lipPeerArray(sheet);

  const file: FoldFile = {
    file_spec: 1.2,
    file_creator: opts.creator ?? "Kiri",
    file_classes: ["creasePattern"],
    frame_title: "Kirigamize output",
    frame_classes: ["creasePattern"],
    frame_attributes: ["2D"],
    frame_unit: "mm",
    vertices_coords,
    edges_vertices,
    edges_assignment,
    edges_foldAngle,
    faces_vertices,
    [KEYS.edges.cutType]: [...sheet.cutType],
    [KEYS.edges.dihedralTarget]: [...sheet.foldAngle],
    [KEYS.edges.moleculeTheta]: moleculeTheta,
    [KEYS.edges.moleculeWidth]: moleculeWidth,
    [KEYS.vertices.angleDefect]: angleDefect,
    [KEYS.vertices.curvatureClass]: curvatureClass,
    [KEYS.vertices.reliefStrategy]: reliefStrategy,
    [KEYS.meta.architecture]: {
      scaleMeters: 0.001,
      source: "kirigamize",
      lambda: opts.lambda ?? 0,
      strategy: opts.strategy ?? "dart",
      // The rectangle of paper this kirigami is cut from (K3).
      sheet: { ...sheet.sheetRect },
    },
    [DRIVEN_KEY]: driven,
    [LIP_PEER_KEY]: lipPeer,
    file_frames: [
      {
        frame_classes: ["foldedForm"],
        frame_attributes: ["3D"],
        frame_unit: "mm",
        vertices_coords: goal3D,
      },
    ],
  };

  // --- self-validation before return -----------------------------------------
  const cutRes = validateEdgeCutTypes(edges_assignment, file[KEYS.edges.cutType]);
  if (!cutRes.ok) {
    throw new PipelineError("emit", `cut-subtype validation failed: ${cutRes.errors[0]?.message}`, cutRes.errors);
  }
  const molRes = validateMoleculeArrays(edges_vertices, {
    theta: moleculeTheta,
    width: moleculeWidth,
  });
  if (!molRes.ok) {
    throw new PipelineError("emit", `molecule validation failed: ${molRes.errors[0]?.message}`, molRes.errors);
  }

  for (let e = 0; e < nE; e++) {
    const entry = lipPeer[e];
    if (entry === null) continue;
    const [p, aligned] = entry;
    if (edges_assignment[e] !== "C" || edges_assignment[p] !== "C") {
      throw new PipelineError("emit", `lip peer on non-cut edge ${e}→${p} (${edges_assignment[e]}/${edges_assignment[p]})`);
    }
    const back = lipPeer[p];
    if (back === null || back[0] !== e || back[1] !== aligned) {
      throw new PipelineError("emit", `lip peer is not symmetric at edge ${e} (peer ${p})`);
    }
  }

  return file;
}
