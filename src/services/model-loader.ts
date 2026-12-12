/**
 * Load models: parse file contents, read Files, fetch samples. Throws AppError ("parse" or "io").
 * readModelFile stays callback style, controller tests rely on same-tick callbacks.
 */
import { AppError } from "../core/errors.js";
import type { FoldFile, LoadedModel } from "../model/fold-file.js";
import { isFkld } from "../model/fold-file.js";
import { canSimulate } from "../sim/index.js";
import type { Status } from "../model/app-store.js";
import { binaryStlTriangleCount, detectStlEncoding } from "../pipeline/import.js";

/** Largest file we will read into memory. */
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
/** Largest mesh we will hand to the (synchronous) pipeline. */
export const MAX_MESH_VERTICES = 500_000;
export const MAX_MESH_TRIANGLES = 1_000_000;

/** Cheap upper-bound estimate of the vertex / triangle count of an STL or OBJ text, or a binary STL. */
function meshCounts(source: string | Uint8Array, ext: "obj" | "stl"): { vertices: number; triangles: number } {
  if (typeof source !== "string") {
    const triangles = source.length >= 84 ? binaryStlTriangleCount(source) : 0;
    return { vertices: 3 * triangles, triangles };
  }
  let vertices = 0;
  let triangles = 0;
  if (ext === "stl") {
    // ASCII STL: three "vertex" lines per facet.
    for (let i = source.indexOf("vertex"); i >= 0; i = source.indexOf("vertex", i + 6)) vertices++;
    return { vertices, triangles: Math.floor(vertices / 3) };
  }
  for (const line of source.split("\n")) {
    if (line.startsWith("v ")) vertices++;
    else if (line.startsWith("f ")) triangles += Math.max(1, line.trim().split(/\s+/).length - 3);
  }
  return { vertices, triangles };
}

/** Parse file text or bytes into a LoadedModel based on its extension. Throws AppError. */
export function parseLoaded(content: string | ArrayBuffer, name: string): LoadedModel {
  const ext = (name.split(".").pop() ?? "").toLowerCase();
  const bytes = typeof content === "string" ? null : new Uint8Array(content);
  // only binary STL stays as bytes, everything else is text
  if (ext === "stl" && bytes !== null && detectStlEncoding(bytes) === "binary") return meshModel(bytes, name, ext);
  const text = typeof content === "string" ? content : new TextDecoder().decode(content);
  if (ext === "fold" || ext === "fkld" || ext === "json") {
    let object: unknown;
    try {
      object = JSON.parse(text);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new AppError("parse", `Parse error in ${name}: ${message}`, err);
    }
    if (object === null || typeof object !== "object" || Array.isArray(object)) {
      throw new AppError("parse", `Parse error in ${name}: expected a FOLD/FKLD object, got ${object === null ? "null" : Array.isArray(object) ? "an array" : typeof object}.`);
    }
    return { kind: "fold", name, object: object as FoldFile };
  }
  if (ext === "obj" || ext === "stl") return meshModel(text, name, ext);
  throw new AppError("io", `Unsupported file type: .${ext}`);
}

function meshModel(source: string | Uint8Array, name: string, ext: "obj" | "stl"): LoadedModel {
  const { vertices, triangles } = meshCounts(source, ext);
  if (vertices > MAX_MESH_VERTICES || triangles > MAX_MESH_TRIANGLES) {
    throw new AppError(
      "parse",
      `${name} is too large to process in the browser (${vertices.toLocaleString("en-US")} vertices, ` +
        `${triangles.toLocaleString("en-US")} triangles; limit ${MAX_MESH_VERTICES.toLocaleString("en-US")} / ` +
        `${MAX_MESH_TRIANGLES.toLocaleString("en-US")}). Simplify the mesh and try again.`,
    );
  }
  return { kind: "mesh", name, ext, source };
}

/** Read and parse a File. Callback style, see module note. */
export function readModelFile(
  file: File,
  onLoaded: (model: LoadedModel) => void,
  onError: (err: AppError) => void,
): void {
  const name = file.name;
  if (file.size > MAX_FILE_BYTES) {
    onError(new AppError("io", `${name} is too large (${(file.size / 1048576).toFixed(1)} MB; limit ${MAX_FILE_BYTES / 1048576} MB).`));
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    try {
      onLoaded(parseLoaded(reader.result ?? "", name));
    } catch (err) {
      onError(err instanceof AppError ? err : new AppError("io", String(err), err));
    }
  };
  reader.onerror = () => onError(new AppError("io", `Could not read ${name}.`));
  reader.readAsArrayBuffer(file);
}

/** Fetch the bundled sample as a fold model. Throws AppError("io") on failure. */
export async function fetchSample(url: string, name: string): Promise<LoadedModel> {
  const resp = await fetch(url);
  if (!resp.ok) throw new AppError("io", `HTTP ${resp.status}`);
  return { kind: "fold", name, object: JSON.parse(await resp.text()) as FoldFile };
}

/** Status line shown when a model loads. */
export function loadedStatus(model: LoadedModel): Status {
  if (model.kind === "fold") {
    const kind = isFkld(model.object) ? "FKLD" : "FOLD";
    // A FOLD or FKLD file is already a pattern: there is nothing to cut and fold, so this must not say so (the
    // Cut & fold button is off for it, and its hint says why). What it can do next is fold in Simulate.
    const next = canSimulate(model.object) ? ": open Simulate to see it fold" : "";
    return { msg: `Loaded ${kind} model "${model.name}". It is already a pattern${next}.`, kind: "ok" };
  }
  return {
    msg: `Loaded ${model.ext.toUpperCase()} mesh "${model.name}". Press Cut & fold to convert.`,
    kind: "",
  };
}
