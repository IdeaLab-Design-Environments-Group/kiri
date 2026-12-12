/** Minimal FOLD/FKLD typings. FKLD adds fkld: keys, the index signature keeps them reachable. */
export interface FoldFile {
  file_spec?: number;
  file_creator?: string;
  file_classes?: string[];
  frame_title?: string;
  frame_classes?: string[];
  frame_attributes?: string[];
  frame_unit?: string;
  vertices_coords?: number[][];
  edges_vertices?: [number, number][];
  edges_assignment?: string[];
  faces_vertices?: number[][];
  /** FKLD extensions, e.g. fkld:edges_cutType */
  [key: string]: unknown;
}

/** A model loaded into the convert panel. */
export type LoadedModel =
  | { kind: "fold"; name: string; object: FoldFile }
  | { kind: "mesh"; name: string; ext: "obj" | "stl"; source: string | Uint8Array };

/** True when the key frame is a folded 3D form, which exports refuse */
export function isFoldedForm(file: FoldFile): boolean {
  return (file.frame_classes ?? []).includes("foldedForm");
}

/** True when the file has any fkld: key */
export function isFkld(file: FoldFile): boolean {
  return Object.keys(file).some((k) => k.startsWith("fkld:"));
}
