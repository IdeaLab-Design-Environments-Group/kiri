/** Pure presenter: loaded model to the Derived list rows. Mirrors fkld-metadata.ts. */
import { type LoadedModel, isFkld } from "./fold-file.js";

export function deriveFacts(model: LoadedModel): [string, string][] {
  if (model.kind === "fold") {
    const obj = model.object;
    const kind = isFkld(obj) ? "FKLD" : "FOLD";
    return [
      ["File", model.name],
      ["Format", kind],
      ["Vertices", String(obj.vertices_coords?.length ?? 0)],
      ["Faces", String(obj.faces_vertices?.length ?? 0)],
      ["Edges", String(obj.edges_vertices?.length ?? 0)],
      ["Unit", obj.frame_unit ?? "—"],
    ];
  }
  return [
    ["File", model.name],
    ["Type", `${model.ext.toUpperCase()} mesh`],
    typeof model.source === "string"
      ? ["Lines", String(model.source.split("\n").length)]
      : ["Bytes", String(model.source.length)],
  ];
}
