/** FKLD export: builds the FKLD object and its .fkld download from KirigamiState */

import type { KirigamiState } from "./types.js";
import { buildFoldNet } from "../sim/foldnet.js";
import { foldNetToFkld, type FkldFile } from "./fkld-bridge.js";
import { serializeFkld } from "@dayangac/fkld";

/** FKLD download: filename and JSON text */
export interface FkldDownload {
  filename: string;
  text: string;
}

export type { FkldFile };

/** FKLD object for a computed state, null if there is no state */
export function buildFkldFile(state: KirigamiState | null): FkldFile | null {
  if (!state) return null;
  const net = buildFoldNet(state);
  return foldNetToFkld(net, state);
}

/** Serialize FKLD to a download from a cached FkldFile or from state. Appends .fkld to baseName */
export function buildFkldDownload(
  source: KirigamiState | FkldFile | null,
  baseName = "akde-kirigami",
): FkldDownload | null {
  const file: FkldFile | null = isFkldFile(source)
    ? source
    : buildFkldFile(source);
  if (!file) return null;
  return {
    filename: `${baseName}.fkld`,
    text: serializeFkld(file),
  };
}

function isFkldFile(value: unknown): value is FkldFile {
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray((value as { vertices_coords?: unknown }).vertices_coords)
  );
}
