/** Mesh conditioning (M1): pure passes with audit reports, composed by condition(). Genus 0 only. */

import { length, sub, cross } from "../core/vec3.js";
import { buildTopology, countBoundaryLoops, countComponents, eulerCharacteristic } from "./mesh.js";
import { PipelineError, type ConditionReport, type MeshTopology, type TriMesh } from "./types.js";

/** Weld quantization, 1e-4 mm */
const WELD_TOL_MM = 1e-4;

/** Merge vertices within tolMm, including across quantization cell boundaries. Drops unused vertices. */
export function weldVertices(mesh: TriMesh, tolMm = WELD_TOL_MM): { mesh: TriMesh; report: ConditionReport } {
  const cell = (v: { x: number; y: number; z: number }): [number, number, number] =>
    [Math.round(v.x / tolMm), Math.round(v.y / tolMm), Math.round(v.z / tolMm)];
  const lookup = new Map<string, number>();
  const remap: number[] = [];
  const vertices: TriMesh["vertices"] = [];
  const neighbour = (v: { x: number; y: number; z: number }, [cx, cy, cz]: [number, number, number]): number | undefined => {
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          const id = lookup.get(`${cx + dx},${cy + dy},${cz + dz}`);
          if (id === undefined) continue;
          const w = vertices[id];
          if (Math.abs(w.x - v.x) <= tolMm && Math.abs(w.y - v.y) <= tolMm && Math.abs(w.z - v.z) <= tolMm) return id;
        }
      }
    }
    return undefined;
  };
  for (const v of mesh.vertices) {
    const c = cell(v);
    const k = c.join(",");
    let id = lookup.get(k) ?? neighbour(v, c);
    if (id === undefined) {
      id = vertices.length;
      vertices.push({ ...v });
      lookup.set(k, id);
    }
    remap.push(id);
  }
  const faces = mesh.faces.map(([i, j, k]) => [remap[i], remap[j], remap[k]] as [number, number, number]);
  const changed = mesh.vertices.length - vertices.length;
  return { mesh: { vertices, faces }, report: { pass: "weld", changed } };
}

/** Make windings consistent by BFS over shared edges. Throws if non-orientable. */
export function orientFaces(mesh: TriMesh): { mesh: TriMesh; report: ConditionReport } {
  const faces = mesh.faces.map((f) => [...f] as [number, number, number]);
  // undirected edge to face ids
  const edgeFaces = new Map<string, number[]>();
  const ekey = (a: number, b: number): string => (a < b ? `${a}_${b}` : `${b}_${a}`);
  for (let f = 0; f < faces.length; f++) {
    const [i, j, k] = faces[f];
    for (const [a, b] of [[i, j], [j, k], [k, i]] as [number, number][]) {
      const list = edgeFaces.get(ekey(a, b)) ?? [];
      list.push(f);
      edgeFaces.set(ekey(a, b), list);
    }
  }
  // either defect would also fail the winding check, so name it here
  const seen = new Map<string, number>();
  for (let f = 0; f < faces.length; f++) {
    const key = [...faces[f]].sort((p, q) => p - q).join("_");
    const first = seen.get(key);
    if (first !== undefined) {
      throw new PipelineError("conditioning", `duplicate face: faces ${first} and ${f} use the same three vertices`, { faces: [first, f] });
    }
    seen.set(key, f);
  }
  for (const [key, list] of edgeFaces) {
    if (list.length > 2) {
      throw new PipelineError("conditioning", `non-manifold edge shared by ${list.length} faces (vertices ${key.replace("_", "–")})`, {
        faces: list,
      });
    }
  }
  const dirIn = (f: number, a: number, b: number): boolean => {
    // true if face f traverses a->b in its winding
    const [i, j, k] = faces[f];
    return (i === a && j === b) || (j === a && k === b) || (k === a && i === b);
  };
  const visited = new Array<boolean>(faces.length).fill(false);
  let flipped = 0;
  for (let seed = 0; seed < faces.length; seed++) {
    if (visited[seed]) continue;
    visited[seed] = true;
    const queue = [seed];
    while (queue.length > 0) {
      const f = queue.pop()!;
      const [i, j, k] = faces[f];
      for (const [a, b] of [[i, j], [j, k], [k, i]] as [number, number][]) {
        for (const g of edgeFaces.get(ekey(a, b)) ?? []) {
          if (g === f) continue;
          const consistent = dirIn(g, b, a); // neighbor must traverse opposite
          if (!visited[g]) {
            if (!consistent) {
              faces[g] = [faces[g][0], faces[g][2], faces[g][1]];
              flipped++;
            }
            visited[g] = true;
            queue.push(g);
          } else if (!consistent) {
            throw new PipelineError("conditioning", "surface is non-orientable", { faces: [f, g] });
          }
        }
      }
    }
  }
  return { mesh: { vertices: mesh.vertices, faces }, report: { pass: "orient", changed: flipped } };
}

/** Keep the largest connected shell, since multi-shell meshes read as negative genus. Drop is reported. */
export function keepLargestComponent(mesh: TriMesh): { mesh: TriMesh; report: ConditionReport } {
  const nf = mesh.faces.length;
  if (nf === 0) return { mesh, report: { pass: "components", changed: 0 } };
  const parent = Array.from({ length: nf }, (_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const ekey = (a: number, b: number): string => (a < b ? `${a}_${b}` : `${b}_${a}`);
  const firstFaceOnEdge = new Map<string, number>();
  for (let f = 0; f < nf; f++) {
    const [i, j, k] = mesh.faces[f];
    for (const [a, b] of [[i, j], [j, k], [k, i]] as [number, number][]) {
      const key = ekey(a, b);
      const prev = firstFaceOnEdge.get(key);
      if (prev === undefined) firstFaceOnEdge.set(key, f);
      else {
        const ra = find(prev), rb = find(f);
        if (ra !== rb) parent[ra] = rb;
      }
    }
  }
  const groups = new Map<number, number[]>();
  for (let f = 0; f < nf; f++) {
    const r = find(f);
    (groups.get(r) ?? groups.set(r, []).get(r)!).push(f);
  }
  if (groups.size <= 1) return { mesh, report: { pass: "components", changed: 0 } };

  let largest: number[] = [];
  for (const g of groups.values()) if (g.length > largest.length) largest = g;
  const keep = new Set(largest);
  const keptFaces = mesh.faces.filter((_f, i) => keep.has(i));
  const used = new Set<number>();
  for (const f of keptFaces) for (const v of f) used.add(v);
  const remap = new Map<number, number>();
  const vertices: TriMesh["vertices"] = [];
  for (let v = 0; v < mesh.vertices.length; v++) {
    if (used.has(v)) {
      remap.set(v, vertices.length);
      vertices.push(mesh.vertices[v]);
    }
  }
  const faces = keptFaces.map(([i, j, k]) => [remap.get(i)!, remap.get(j)!, remap.get(k)!] as [number, number, number]);
  const droppedFaces = nf - keptFaces.length;
  return {
    mesh: { vertices, faces },
    report: {
      pass: "components",
      changed: droppedFaces,
      notes: `kept largest of ${groups.size} components (${largest.length} faces); dropped ${groups.size - 1} (${droppedFaces} faces)`,
    },
  };
}

/** Drop zero-area faces and (then-)unreferenced vertices. */
export function dropDegenerates(mesh: TriMesh, areaEpsMm2 = 1e-8): { mesh: TriMesh; report: ConditionReport } {
  const p = mesh.vertices;
  const area2 = ([i, j, k]: [number, number, number]): number =>
    length(cross(sub(p[j], p[i]), sub(p[k], p[i])));
  const kept = mesh.faces.filter((f) => f[0] !== f[1] && f[1] !== f[2] && f[2] !== f[0] && area2(f) > 2 * areaEpsMm2);
  const used = new Set<number>();
  for (const f of kept) for (const v of f) used.add(v);
  const remap = new Map<number, number>();
  const vertices: TriMesh["vertices"] = [];
  for (let v = 0; v < p.length; v++) {
    if (used.has(v)) {
      remap.set(v, vertices.length);
      vertices.push(p[v]);
    }
  }
  const faces = kept.map(([i, j, k]) => [remap.get(i)!, remap.get(j)!, remap.get(k)!] as [number, number, number]);
  const changed = mesh.faces.length - kept.length + (p.length - vertices.length);
  return { mesh: { vertices, faces }, report: { pass: "degenerate", changed } };
}

/** Weld, drop degenerates, keep largest shell, orient, with audit trail */
export function condition(mesh: TriMesh): { mesh: TriMesh; reports: ConditionReport[] } {
  const reports: ConditionReport[] = [];
  const w = weldVertices(mesh);
  reports.push(w.report);
  const d = dropDegenerates(w.mesh);
  reports.push(d.report);
  const c = keepLargestComponent(d.mesh);
  reports.push(c.report);
  const o = orientFaces(c.mesh);
  reports.push(o.report);
  return { mesh: o.mesh, reports };
}

/** Accept a single genus-0 shell. g = (2C − b − χ)/2. Separate errors for C > 1 and g > 0. */
export function assertGenusZero(mesh: TriMesh, topo: MeshTopology): void {
  const chi = eulerCharacteristic(mesh, topo);
  const b = countBoundaryLoops(mesh, topo);
  const components = countComponents(mesh, topo);
  const genus = (2 * components - b - chi) / 2;
  if (components > 1) {
    throw new PipelineError(
      "conditioning",
      `mesh has ${components} disconnected components (χ=${chi}, boundary loops=${b}) — v1 conditions a single watertight shell; keep the largest component`,
      { chi, boundaryLoops: b, components },
    );
  }
  if (genus > 0) {
    throw new PipelineError(
      "conditioning",
      `genus ${genus} > 0 unsupported in v1 (χ=${chi}, boundary loops=${b}) — handle-loop cutting is deferred`,
      { chi, boundaryLoops: b },
    );
  }
}
