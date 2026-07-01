/**
 * FoldNet + KirigamiState to FKLD JSON: FOLD arrays plus cut type, molecule and dihedral fields.
 * Lives in the app since it depends on FoldNet and KirigamiState.
 */
import { KEYS } from "@dayangac/fkld";
import type { EdgeAssignment, FoldNet, FoldNetEdge } from "../sim/foldnet.js";
import type { KirigamiState } from "./types.js";

/** FKLD JSON object: FOLD 1.2 superset, fkld:* extensions are untyped */
export interface FkldFile {
  file_spec?: number;
  file_creator?: string;
  file_classes?: string[];
  vertices_coords: number[][];
  edges_vertices: [number, number][];
  edges_assignment: string[];
  faces_vertices: number[][];
  [fkldKey: string]: unknown;
}

/** Major cut if both ends lie inside the apex rim (1.4·rApex), same rule as the FoldNet builder */
function classifyCutEdge(net: FoldNet, edge: FoldNetEdge): "major" | "minor" {
  const rApex = net.meta.rApex;
  if (!(rApex > 0)) return "minor";
  const threshold = rApex * 1.4;
  const a = net.vertices[edge.a];
  const b = net.vertices[edge.b];
  if (!a || !b) return "minor";
  const distA = Math.hypot(a.x, a.y);
  const distB = Math.hypot(b.x, b.y);
  return distA <= threshold && distB <= threshold ? "major" : "minor";
}

/** Fold target per assignment: M is γ, V is 0, F/B/C have none */
function dihedralTargetFor(assignment: EdgeAssignment, gamma: number): number | null {
  switch (assignment) {
    case "M":
      return gamma;
    case "V":
      return 0;
    default:
      return null;
  }
}

export interface FoldNetToFkldOptions {
  /** Overrides the default file_creator "AKDE" */
  creator?: string;
}

/** Build the unserialized FKLD object for a FoldNet and state */
export function foldNetToFkld(
  net: FoldNet,
  state: KirigamiState,
  options: FoldNetToFkldOptions = {},
): FkldFile {
  if (!net) throw new TypeError("foldNetToFkld: net is required");
  if (!state) throw new TypeError("foldNetToFkld: state is required");

  const creator = options.creator ?? "AKDE";

  // FoldNet coords are normalized by the bounding radius, scale back to mm
  const scale = net.meta.scale;
  const invScale = scale > 0 ? 1 / scale : 1;

  // Flat pattern (z = 0) → emit 2D coords to keep the file compact.
  const vertices_coords = net.vertices.map((v) => [v.x * invScale, v.y * invScale]);
  const edges_vertices = net.edges.map((e) => [e.a, e.b] as [number, number]);
  const edges_assignment = net.edges.map((e) => e.assignment);
  const faces_vertices = net.faces.map((f) => [f[0], f[1], f[2]]);

  const cutType = net.edges.map((e) => (e.assignment === "C" ? classifyCutEdge(net, e) : null));

  // uniform pyramid: every molecule shares (θ, w), stored per V edge
  const theta = net.edges.map((e) => (e.assignment === "V" ? state.theta : null));
  const width = net.edges.map((e) => (e.assignment === "V" ? state.w : null));
  const dihedralTarget = net.edges.map((e) => dihedralTargetFor(e.assignment, state.gamma));

  const out: FkldFile = {
    file_spec: 1.2,
    file_creator: creator,
    file_classes: ["creasePattern"],
    vertices_coords,
    edges_vertices,
    edges_assignment,
    faces_vertices,
  };

  // FKLD extension keys, dynamically keyed off the spec registry.
  out[KEYS.edges.cutType] = cutType;
  out[KEYS.edges.moleculeTheta] = theta;
  out[KEYS.edges.moleculeWidth] = width;
  out[KEYS.edges.dihedralTarget] = dihedralTarget;

  // scale and thickness so other tools can read the mm coords
  out[KEYS.meta.architecture] = {
    scaleMeters: 0.001,
    materialThickness: state.inputs.materialThickness,
    sourcePyramid: {
      edgeCount: state.inputs.edgeCount,
      edgeLength: state.inputs.edgeLength,
      apexHeight: state.H,
      slantLength: state.s,
    },
  };

  return out;
}
