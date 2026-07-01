/** Cut handle loops (tree-cotree) so a genus-g mesh becomes genus 0 before unfolding. */
import { buildTopology, countBoundaryLoops, eulerCharacteristic } from "./mesh.js";
import { cutAlongEdges } from "./unfold.js";
import type { ConditionReport, TriMesh } from "./types.js";

/** Max handle-cutting rounds, each removes at least one handle. */
const MAX_ROUNDS = 8;

function genusOf(mesh: TriMesh): number {
  const topo = buildTopology(mesh);
  const chi = eulerCharacteristic(mesh, topo);
  const b = countBoundaryLoops(mesh, topo);
  return (2 - b - chi) / 2;
}

/** Tree-cotree generator loop edges as topo edge ids. Empty for genus 0. */
function handleLoopEdges(mesh: TriMesh): number[] {
  const topo = buildTopology(mesh);
  const nE = topo.edges.length;
  const nV = mesh.vertices.length;
  const nF = mesh.faces.length;

  // --- primal spanning tree T over vertices (BFS via edges) -----------------
  const inT = new Uint8Array(nE);
  const parentEdge = new Int32Array(nV).fill(-1);
  const parentVertex = new Int32Array(nV).fill(-1);
  const seenV = new Uint8Array(nV);
  for (let s = 0; s < nV; s++) {
    if (seenV[s]) continue;
    seenV[s] = 1;
    const q = [s];
    while (q.length) {
      const v = q.pop()!;
      for (const e of topo.vertexEdges[v]) {
        const w = topo.edges[e].a === v ? topo.edges[e].b : topo.edges[e].a;
        if (!seenV[w]) {
          seenV[w] = 1;
          inT[e] = 1;
          parentEdge[w] = e;
          parentVertex[w] = v;
          q.push(w);
        }
      }
    }
  }

  // dual spanning tree over faces, via interior edges not in T
  const faceEdges: number[][] = Array.from({ length: nF }, () => []);
  for (let e = 0; e < nE; e++) for (const f of topo.edges[e].faces) faceEdges[f].push(e);
  const inC = new Uint8Array(nE);
  const seenF = new Uint8Array(nF);
  for (let s = 0; s < nF; s++) {
    if (seenF[s]) continue;
    seenF[s] = 1;
    const q = [s];
    while (q.length) {
      const f = q.pop()!;
      for (const e of faceEdges[f]) {
        if (inT[e] || topo.edges[e].faces.length !== 2) continue;
        const g = topo.edges[e].faces[0] === f ? topo.edges[e].faces[1] : topo.edges[e].faces[0];
        if (!seenF[g]) {
          seenF[g] = 1;
          inC[e] = 1;
          q.push(g);
        }
      }
    }
  }

  // generators: interior edges in neither tree, cut each one's loop
  const rootPath = (v: number): Set<number> => {
    const s = new Set<number>();
    while (parentEdge[v] !== -1) {
      s.add(parentEdge[v]);
      v = parentVertex[v];
    }
    return s;
  };
  const cut = new Set<number>();
  for (let e = 0; e < nE; e++) {
    if (inT[e] || inC[e] || topo.edges[e].faces.length !== 2) continue;
    cut.add(e); // the generator edge
    // symmetric difference of the two root-paths = the T-path between its endpoints
    const pa = rootPath(topo.edges[e].a);
    const pb = rootPath(topo.edges[e].b);
    for (const x of pa) (pb.has(x) ? pb.delete(x) : cut.add(x));
    for (const x of pb) cut.add(x);
  }
  return [...cut];
}

/** Slit handle loops until genus 0. No re-weld, which would undo the cut. */
export function cutHandles(mesh: TriMesh): { mesh: TriMesh; report: ConditionReport } {
  let current = mesh;
  let handlesCut = 0;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    if (genusOf(current) <= 0) break;
    const topo = buildTopology(current);
    const loops = handleLoopEdges(current);
    if (loops.length === 0) break; // genus>0 but no generators, leave it to the gate
    const cut = cutAlongEdges(current, topo, loops, new Map());
    current = cut.mesh;
    handlesCut++;
  }
  return { mesh: current, report: { pass: "handle-cut", changed: handlesCut } };
}
