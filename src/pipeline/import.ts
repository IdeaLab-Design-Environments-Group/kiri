/**
 * OBJ, ASCII STL and binary STL to TriMesh. Pure, no file I/O.
 * STL is triangle soup and needs welding. Binary STL needs the raw bytes.
 */

import { PipelineError, type TriMesh, type Vec3 } from "./types.js";

/** Mesh file contents: text, or the raw bytes as read from disk. */
export type MeshSource = string | Uint8Array;

const STL_HEADER_BYTES = 84;
const STL_TRIANGLE_BYTES = 50;

export function parseMesh(source: MeshSource, ext: "obj" | "stl"): TriMesh {
  if (typeof source === "string") return ext === "obj" ? parseObj(source) : parseAsciiStl(source);
  if (ext === "obj") return parseObj(new TextDecoder().decode(source));
  return detectStlEncoding(source) === "ascii"
    ? parseAsciiStl(new TextDecoder().decode(source))
    : parseBinaryStl(source);
}

/** Binary when the header's triangle count matches the file size, even if it starts with "solid". */
export function detectStlEncoding(bytes: Uint8Array): "ascii" | "binary" {
  if (bytes.length >= STL_HEADER_BYTES && bytes.length === binaryStlSize(binaryStlTriangleCount(bytes))) {
    return "binary";
  }
  const head = bytes.subarray(0, 512);
  if (head.includes(0)) return "binary";
  return /^\s*(solid|facet)/i.test(new TextDecoder().decode(head)) ? "ascii" : "binary";
}

/** Triangle count from a binary STL header. Needs at least 84 bytes. */
export function binaryStlTriangleCount(bytes: Uint8Array): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(80, true);
}

const binaryStlSize = (triangles: number): number => STL_HEADER_BYTES + STL_TRIANGLE_BYTES * triangles;

function parseBinaryStl(bytes: Uint8Array): TriMesh {
  if (bytes.length === 0) throw new PipelineError("import", "STL file is empty");
  if (bytes.length < STL_HEADER_BYTES) {
    throw new PipelineError("import", `binary STL too short: ${bytes.length} bytes, the header alone is ${STL_HEADER_BYTES}`);
  }
  const count = binaryStlTriangleCount(bytes);
  if (bytes.length !== binaryStlSize(count)) {
    throw new PipelineError(
      "import",
      `binary STL is truncated or corrupt: header declares ${count} triangles (${binaryStlSize(count)} bytes) ` +
        `but the file has ${bytes.length} bytes`,
    );
  }
  if (count === 0) throw new PipelineError("import", "binary STL has no triangles");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const vertices: Vec3[] = [];
  const faces: [number, number, number][] = [];
  for (let t = 0; t < count; t++) {
    // each record: normal (ignored), three vertices, uint16 attribute
    const record = STL_HEADER_BYTES + STL_TRIANGLE_BYTES * t;
    const base = vertices.length;
    for (let c = 0; c < 3; c++) {
      const at = record + 12 + 12 * c;
      const x = view.getFloat32(at, true);
      const y = view.getFloat32(at + 4, true);
      const z = view.getFloat32(at + 8, true);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
        throw new PipelineError("import", `binary STL triangle ${t + 1}: non-finite vertex`);
      }
      vertices.push({ x, y, z });
    }
    faces.push([base, base + 1, base + 2]);
  }
  return { vertices, faces }; // triangle soup, welded in conditioning
}

function parseObj(text: string): TriMesh {
  const vertices: Vec3[] = [];
  const faces: [number, number, number][] = [];
  const lines = text.split(/\r?\n/);
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n].trim();
    if (line.startsWith("v ")) {
      const parts = line.split(/\s+/);
      const x = Number(parts[1]);
      const y = Number(parts[2]);
      const z = Number(parts[3]);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
        throw new PipelineError("import", `OBJ line ${n + 1}: malformed vertex "${line}"`);
      }
      vertices.push({ x, y, z });
    } else if (line.startsWith("f ")) {
      const refs = line
        .split(/\s+/)
        .slice(1)
        .map((tok) => {
          const idx = Number(tok.split("/")[0]);
          if (!Number.isFinite(idx) || idx === 0) {
            throw new PipelineError("import", `OBJ line ${n + 1}: malformed face index "${tok}"`);
          }
          // 1-based; negative = relative to current vertex count.
          const v = idx > 0 ? idx - 1 : vertices.length + idx;
          if (v < 0 || v >= vertices.length) {
            throw new PipelineError("import", `OBJ line ${n + 1}: face index ${idx} out of range`);
          }
          return v;
        });
      if (refs.length < 3) {
        throw new PipelineError("import", `OBJ line ${n + 1}: face with <3 vertices`);
      }
      for (let t = 1; t + 1 < refs.length; t++) {
        faces.push([refs[0], refs[t], refs[t + 1]]); // fan-triangulate
      }
    }
  }
  if (vertices.length === 0 || faces.length === 0) {
    throw new PipelineError("import", "OBJ contained no vertices/faces");
  }
  return { vertices, faces };
}

function parseAsciiStl(text: string): TriMesh {
  // Binary STL read as text shows up as replacement chars / NULs / no "facet".
  const head = text.slice(0, 512);
  if (/[\x00�]/.test(head) || (!/^\s*solid/i.test(head) && !/facet/i.test(text))) {
    throw new PipelineError(
      "import",
      "binary STL detected in text input — load the file as bytes, or re-export as ASCII STL or OBJ",
    );
  }
  const vertices: Vec3[] = [];
  const faces: [number, number, number][] = [];
  const re = /vertex\s+([-\d.eE+]+)\s+([-\d.eE+]+)\s+([-\d.eE+]+)/g;
  const coords: Vec3[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    coords.push({ x: Number(m[1]), y: Number(m[2]), z: Number(m[3]) });
  }
  if (coords.length === 0 || coords.length % 3 !== 0) {
    throw new PipelineError("import", `ASCII STL parse found ${coords.length} vertices (not a multiple of 3)`);
  }
  for (let i = 0; i < coords.length; i += 3) {
    const base = vertices.length;
    vertices.push(coords[i], coords[i + 1], coords[i + 2]);
    faces.push([base, base + 1, base + 2]);
  }
  return { vertices, faces }; // triangle soup, welded in conditioning
}
