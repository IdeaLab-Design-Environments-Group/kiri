/**
 * Port of Origami Simulator js/pattern.js (MIT): FOLD/FKLD to triangulated, cut-split mesh plus creaseParams.
 * splitCuts opens kirigami cuts, winding-consistent crease order makes dihedral signs reliable.
 */

/** Working copy of the FOLD arrays mutated during preprocessing. */
export interface WorkFold {
  vertices_coords: number[][];
  edges_vertices: number[][];
  edges_assignment: string[];
  /** Target dihedral per edge (radians); null for unassigned/cut/boundary. */
  edges_foldAngles: (number | null)[];
  faces_vertices: number[][];
  vertices_vertices?: number[][];
  vertices_edges?: number[][];
  vertices_faces?: number[][];
  /** originOf[v] = original pre-split vertex for v, to map declared goals onto the split mesh. */
  originOf?: number[];
}

/** Origami Simulator crease record: [face1, wing1, face2, wing2, edgeIndex, targetTheta]. */
export type CreaseParams = [number, number, number, number, number, number];

// ported FOLD.convert / FOLD.filter helpers

function edgesVerticesToVerticesVerticesUnsorted(fold: WorkFold): void {
  const vv: number[][] = fold.vertices_coords.map(() => []);
  for (const [a, b] of fold.edges_vertices) {
    vv[a].push(b);
    vv[b].push(a);
  }
  fold.vertices_vertices = vv;
}

function edgesVerticesToVerticesEdges(fold: WorkFold): void {
  const ve: number[][] = fold.vertices_coords.map(() => []);
  for (let i = 0; i < fold.edges_vertices.length; i++) {
    const edge = fold.edges_vertices[i];
    ve[edge[0]].push(i);
    ve[edge[1]].push(i);
  }
  fold.vertices_edges = ve;
}

function facesVerticesToVerticesFaces(fold: WorkFold): void {
  const vf: number[][] = fold.vertices_coords.map(() => []);
  for (let i = 0; i < fold.faces_vertices.length; i++) {
    for (const v of fold.faces_vertices[i]) vf[v].push(i);
  }
  fold.vertices_faces = vf;
}

/** Reorder `vertices_edges[i]` so entry j is the edge joining i to `vertices_vertices[i][j]`. */
function sortVerticesEdges(fold: WorkFold): void {
  const vv = fold.vertices_vertices!;
  const ve = fold.vertices_edges!;
  for (let i = 0; i < vv.length; i++) {
    const verticesVertices = vv[i];
    const verticesEdges = ve[i];
    const sorted: number[] = [];
    for (let j = 0; j < verticesVertices.length; j++) {
      let index = -1;
      for (let k = 0; k < verticesEdges.length; k++) {
        const edgeIndex = verticesEdges[k];
        if (fold.edges_vertices[edgeIndex].indexOf(verticesVertices[j]) >= 0) {
          index = edgeIndex;
          break;
        }
      }
      sorted.push(index);
    }
    ve[i] = sorted;
  }
}

/** Relabel "C" edges with fewer than two faces as "B", they are the sheet's own edge. */
function demoteBoundaryCuts(fold: WorkFold): void {
  const faceCount = new Map<string, number>();
  for (const face of fold.faces_vertices) {
    for (let i = 0; i < face.length; i++) {
      const a = face[i];
      const b = face[(i + 1) % face.length];
      const key = a < b ? `${a}_${b}` : `${b}_${a}`;
      faceCount.set(key, (faceCount.get(key) ?? 0) + 1);
    }
  }
  for (let e = 0; e < fold.edges_vertices.length; e++) {
    if (fold.edges_assignment[e] !== "C") continue;
    const [a, b] = fold.edges_vertices[e];
    const key = a < b ? `${a}_${b}` : `${b}_${a}`;
    if ((faceCount.get(key) ?? 0) < 2) fold.edges_assignment[e] = "B";
  }
}

function connectedByFace(fold: WorkFold, verticesFaces: number[], vert1: number, vert2: number): boolean {
  if (vert1 === vert2) return false;
  for (const fi of verticesFaces) {
    const face = fold.faces_vertices[fi];
    if (face.indexOf(vert1) >= 0 && face.indexOf(vert2) >= 0) return true;
  }
  return false;
}

/**
 * Split each "C" edge in two and duplicate vertices around the cut. Port of pattern.js:621.
 * One-faced C edges (seam lips) must be demoted to B first, or the split tears corners and creases.
 */
export function splitCuts(fold: WorkFold): void {
  edgesVerticesToVerticesVerticesUnsorted(fold);
  edgesVerticesToVerticesEdges(fold);
  sortVerticesEdges(fold);
  facesVerticesToVerticesFaces(fold);

  for (let i = 0; i < fold.vertices_edges!.length; i++) {
    let groups: number[][] = [[]];
    let groupIndex = 0;
    const verticesEdges = fold.vertices_edges![i];
    const verticesFaces = fold.vertices_faces![i];

    for (let j = 0; j < verticesEdges.length; j++) {
      const edgeIndex = verticesEdges[j];
      const assignment = fold.edges_assignment[edgeIndex];
      groups[groupIndex].push(edgeIndex);
      if (assignment === "C") {
        // Split cut edge into two boundary edges.
        groups.push([fold.edges_vertices.length]);
        groupIndex++;
        const newEdgeIndex = fold.edges_vertices.length;
        const edge = fold.edges_vertices[edgeIndex];
        fold.edges_vertices.push([edge[0], edge[1]]);
        fold.edges_assignment[edgeIndex] = "B";
        fold.edges_foldAngles.push(null);
        fold.edges_assignment.push("B");
        // Add new boundary edge to the other vertex's edge list.
        let otherVertex = edge[0];
        if (otherVertex === i) otherVertex = edge[1];
        const otherVertexEdges = fold.vertices_edges![otherVertex];
        const otherVertexEdgeIndex = otherVertexEdges.indexOf(edgeIndex);
        otherVertexEdges.splice(otherVertexEdgeIndex, 0, newEdgeIndex);
      } else if (assignment === "B") {
        if (j === 0 && verticesEdges.length > 1) {
          // Check if the next edge is also boundary and not connected by a face.
          const nextEdgeIndex = verticesEdges[1];
          if (fold.edges_assignment[nextEdgeIndex] === "B") {
            const edge = fold.edges_vertices[edgeIndex];
            let otherVertex = edge[0];
            if (otherVertex === i) otherVertex = edge[1];
            const nextEdge = fold.edges_vertices[nextEdgeIndex];
            let nextVertex = nextEdge[0];
            if (nextVertex === i) nextVertex = nextEdge[1];
            if (connectedByFace(fold, verticesFaces, otherVertex, nextVertex)) {
              // same group
            } else {
              groups.push([]);
              groupIndex++;
            }
          }
        } else if (groups[groupIndex].length > 1) {
          groups.push([]);
          groupIndex++;
        }
      }
    }

    if (groups.length <= 1) continue;
    // Put the remainder of the last group at the front of the first group (wrap-around).
    for (let k = groups[groupIndex].length - 1; k >= 0; k--) {
      groups[0].unshift(groups[groupIndex][k]);
    }
    groups.pop();

    for (let j = 1; j < groups.length; j++) {
      const currentVertex = fold.vertices_coords[i];
      const vertIndex = fold.vertices_coords.length;
      fold.vertices_coords.push(currentVertex.slice());
      if (fold.originOf) fold.originOf.push(fold.originOf[i]); // duplicate inherits i's origin
      const connectingIndices: number[] = [];
      for (let k = 0; k < groups[j].length; k++) {
        const edgeIndex = groups[j][k];
        const edge = fold.edges_vertices[edgeIndex];
        let otherIndex = edge[0];
        if (edge[0] === i) {
          edge[0] = vertIndex;
          otherIndex = edge[1];
        } else {
          edge[1] = vertIndex;
        }
        connectingIndices.push(otherIndex);
      }
      if (connectingIndices.length < 2) continue;
      for (let k = 1; k < connectingIndices.length; k++) {
        const thisConnectingVertIndex = connectingIndices[k];
        const previousConnectingVertIndex = connectingIndices[k - 1];
        for (let a = 0; a < verticesFaces.length; a++) {
          const face = fold.faces_vertices[verticesFaces[a]];
          const index1 = face.indexOf(thisConnectingVertIndex);
          const index2 = face.indexOf(previousConnectingVertIndex);
          if (index1 >= 0 && index2 >= 0 && (index1 - index2 === 2 || index1 - index2 === -(face.length - 2))) {
            const b = face.indexOf(i);
            if (b >= 0) face[b] = vertIndex;
            break;
          }
        }
      }
    }
  }

  delete fold.vertices_faces;
  delete fold.vertices_edges;
  delete fold.vertices_vertices;
}

/** Remove degree-2 collinear vertices (pattern.js:814), except face corners, so thin slivers survive. */
export function removeRedundantVertices(fold: WorkFold, epsilon: number): void {
  edgesVerticesToVerticesVerticesUnsorted(fold);
  const vv = fold.vertices_vertices!;
  const inFace = new Uint8Array(fold.vertices_coords.length);
  for (const face of fold.faces_vertices) for (const v of face) inFace[v] = 1;
  const old2new: (number | null)[] = [];
  let numRedundant = 0;
  let newIndex = 0;
  for (let i = 0; i < vv.length; i++) {
    const vertexVertices = vv[i];
    if (vertexVertices.length !== 2 || inFace[i]) {
      old2new.push(newIndex++);
      continue;
    }
    const vc = fold.vertices_coords[i];
    const n0 = fold.vertices_coords[vertexVertices[0]];
    const n1 = fold.vertices_coords[vertexVertices[1]];
    const threeD = vc.length === 3;
    const vec0 = [n0[0] - vc[0], n0[1] - vc[1], threeD ? n0[2] - vc[2] : 0];
    const vec1 = [n1[0] - vc[0], n1[1] - vc[1], threeD ? n1[2] - vc[2] : 0];
    const magSq0 = vec0[0] * vec0[0] + vec0[1] * vec0[1] + vec0[2] * vec0[2];
    const magSq1 = vec1[0] * vec1[0] + vec1[1] * vec1[1] + vec1[2] * vec1[2];
    let dot = vec0[0] * vec1[0] + vec0[1] * vec1[1] + vec0[2] * vec1[2];
    dot /= Math.sqrt(magSq0 * magSq1);
    if (Math.abs(dot + 1.0) < epsilon && mergeEdge(fold, vertexVertices[0], i, vertexVertices[1])) {
      numRedundant++;
      old2new.push(null);
    } else {
      old2new.push(newIndex++);
    }
  }
  if (numRedundant === 0) return;
  remapVertices(fold, old2new);
}

/** Merge the two edges meeting at center vertex v2 into a single (v1,v3) edge. Port. */
function mergeEdge(fold: WorkFold, v1: number, v2: number, v3: number): boolean {
  let angleAvg = 0;
  let avgSum = 0;
  let edgeAssignment: string | null = null;
  const edgeIndices: number[] = [];
  for (let i = fold.edges_vertices.length - 1; i >= 0; i--) {
    const edge = fold.edges_vertices[i];
    if (edge.indexOf(v2) >= 0 && (edge.indexOf(v1) >= 0 || edge.indexOf(v3) >= 0)) {
      if (edgeAssignment === null) edgeAssignment = fold.edges_assignment[i];
      else if (edgeAssignment !== fold.edges_assignment[i]) return false;
      const angle = fold.edges_foldAngles[i];
      if (angle) {
        angleAvg += angle;
        avgSum++;
      }
      edgeIndices.push(i);
    }
  }
  for (const index of edgeIndices) {
    fold.edges_vertices.splice(index, 1);
    fold.edges_assignment.splice(index, 1);
    fold.edges_foldAngles.splice(index, 1);
  }
  fold.edges_vertices.push([v1, v3]);
  fold.edges_assignment.push(edgeAssignment as string);
  fold.edges_foldAngles.push(avgSum > 0 ? angleAvg / avgSum : null);
  const vv = fold.vertices_vertices!;
  let idx = vv[v1].indexOf(v2);
  vv[v1].splice(idx, 1);
  vv[v1].push(v3);
  idx = vv[v3].indexOf(v2);
  vv[v3].splice(idx, 1);
  vv[v3].push(v1);
  return true;
}

/** Apply an old→new vertex index remap (null = drop), updating coords/origin/edges/faces. */
function remapVertices(fold: WorkFold, old2new: (number | null)[]): void {
  const newCoords: number[][] = [];
  const newOrigin: number[] = [];
  for (let i = 0; i < fold.vertices_coords.length; i++) {
    if (old2new[i] !== null) {
      newCoords[old2new[i] as number] = fold.vertices_coords[i];
      if (fold.originOf) newOrigin[old2new[i] as number] = fold.originOf[i];
    }
  }
  fold.vertices_coords = newCoords;
  if (fold.originOf) fold.originOf = newOrigin;
  for (const edge of fold.edges_vertices) {
    edge[0] = old2new[edge[0]] as number;
    edge[1] = old2new[edge[1]] as number;
  }
  for (let i = 0; i < fold.faces_vertices.length; i++) {
    const face = fold.faces_vertices[i];
    for (let j = 0; j < face.length; j++) face[j] = old2new[face[j]] as number;
    for (let j = face.length - 1; j >= 0; j--) {
      if (face[j] === null || face[j] === undefined) face.splice(j, 1);
    }
  }
}

/** Triangulate with "F" diagonals: quads on the shorter one, n-gons fanned. Port of pattern.js:933. */
export function triangulatePolys(fold: WorkFold): void {
  const vertices = fold.vertices_coords;
  const faces = fold.faces_vertices;
  const edges = fold.edges_vertices;
  const foldAngles = fold.edges_foldAngles;
  const assignments = fold.edges_assignment;
  const triangulatedFaces: number[][] = [];

  for (const face of faces) {
    if (face.length === 3) {
      triangulatedFaces.push(face);
      continue;
    }
    if (face.length === 4) {
      const d1sq = distSq(vertices[face[0]], vertices[face[2]]);
      const d2sq = distSq(vertices[face[1]], vertices[face[3]]);
      if (d2sq < d1sq) {
        edges.push([face[1], face[3]]);
        foldAngles.push(0);
        assignments.push("F");
        triangulatedFaces.push([face[0], face[1], face[3]]);
        triangulatedFaces.push([face[1], face[2], face[3]]);
      } else {
        edges.push([face[0], face[2]]);
        foldAngles.push(0);
        assignments.push("F");
        triangulatedFaces.push([face[0], face[1], face[2]]);
        triangulatedFaces.push([face[0], face[2], face[3]]);
      }
      continue;
    }

    // n-gon fan, adding missing edges as facet creases like pattern.js
    const faceEdges: number[] = [];
    for (let j = 0; j < edges.length; j++) {
      const e = edges[j];
      if (face.indexOf(e[0]) >= 0 && face.indexOf(e[1]) >= 0) faceEdges.push(j);
    }
    for (let k = 1; k + 1 < face.length; k++) {
      const tri = [face[0], face[k], face[k + 1]];
      const found = [false, false, false]; // ab, bc, ca
      for (const fe of faceEdges) {
        const e = edges[fe];
        const aI = e.indexOf(tri[0]);
        const bI = e.indexOf(tri[1]);
        const cI = e.indexOf(tri[2]);
        if (aI >= 0 && bI >= 0) found[0] = true;
        else if (aI >= 0 && cI >= 0) found[2] = true;
        else if (bI >= 0 && cI >= 0) found[1] = true;
      }
      const pairs: [number, number][] = [
        [tri[0], tri[1]],
        [tri[1], tri[2]],
        [tri[2], tri[0]],
      ];
      for (let e = 0; e < 3; e++) {
        if (found[e]) continue;
        faceEdges.push(edges.length);
        edges.push([pairs[e][0], pairs[e][1]]);
        foldAngles.push(0);
        assignments.push("F");
      }
      triangulatedFaces.push(tri);
    }
  }
  fold.faces_vertices = triangulatedFaces;
}

/** Incident triangles and wing vertices per M/V/F edge, winding-consistent. Port of pattern.js:769. */
export function getFacesAndVerticesForEdges(fold: WorkFold): CreaseParams[] {
  const all: CreaseParams[] = [];
  const faces = fold.faces_vertices;
  for (let i = 0; i < fold.edges_vertices.length; i++) {
    const assignment = fold.edges_assignment[i];
    if (assignment !== "M" && assignment !== "V" && assignment !== "F") continue;
    const v1 = fold.edges_vertices[i][0];
    const v2 = fold.edges_vertices[i][1];
    let params: number[] = [];
    let firstV1Index = 0;
    let firstV2Index = 0;
    let count = 0;
    for (let j = 0; j < faces.length; j++) {
      const faceVerts = [faces[j][0], faces[j][1], faces[j][2]];
      const v1Index = faceVerts.indexOf(v1);
      if (v1Index < 0) continue;
      const v2Index = faceVerts.indexOf(v2);
      if (v2Index < 0) continue;
      params.push(j);
      if (v2Index > v1Index) {
        faceVerts.splice(v2Index, 1);
        faceVerts.splice(v1Index, 1);
      } else {
        faceVerts.splice(v1Index, 1);
        faceVerts.splice(v2Index, 1);
      }
      params.push(faceVerts[0]);
      count++;
      if (count === 2) {
        // Use the SECOND face's edge winding to orient face1/face2 consistently.
        if (v2Index - v1Index === 1 || v2Index - v1Index === -2) {
          params = [params[2], params[3], params[0], params[1]];
        }
        const angle = fold.edges_foldAngles[i] ?? 0;
        all.push([params[0], params[1], params[2], params[3], i, angle]);
        break;
      }
    }
  }
  return all;
}

function distSq(a: number[], b: number[]): number {
  const dx = a[0] - b[0];
  const dy = a[1] - b[1];
  const dz = (a[2] ?? 0) - (b[2] ?? 0);
  return dx * dx + dy * dy + dz * dz;
}

/** Lift 2D to 3D in the x-y plane so folds rise along +z, matching the z-up viewer and goals. */
function make3D(fold: WorkFold): void {
  for (let i = 0; i < fold.vertices_coords.length; i++) {
    const v = fold.vertices_coords[i];
    if (v.length === 2) fold.vertices_coords[i] = [v[0], v[1], 0];
  }
}

/** Full FOLD preprocessing: 3D, split cuts, triangulate, crease params. Mutates and returns fold. */
export function processFold(
  fold: WorkFold,
  opts: { splitCuts?: boolean } = {},
): { fold: WorkFold; creaseParams: CreaseParams[] } {
  const split = opts.splitCuts ?? true;
  make3D(fold);
  fold.originOf = fold.vertices_coords.map((_v, i) => i); // identity until splitCuts duplicates
  // demote outline "C" edges first, a sheet with no real cuts must skip splitCuts
  if (split) demoteBoundaryCuts(fold);
  const hasCuts = split && fold.edges_assignment.some((a) => a === "C");
  if (hasCuts) {
    splitCuts(fold);
    removeRedundantVertices(fold, 0.01);
  }
  delete fold.vertices_vertices;
  delete fold.vertices_edges;
  delete fold.vertices_faces;
  triangulatePolys(fold);
  make3D(fold);
  const creaseParams = getFacesAndVerticesForEdges(fold);
  return { fold, creaseParams };
}
