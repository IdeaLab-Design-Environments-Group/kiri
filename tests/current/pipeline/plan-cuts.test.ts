import { describe, expect, it } from "vitest";
import { angleDefects } from "../../../src/pipeline/curvature.js";
import { buildTopology } from "../../../src/pipeline/mesh.js";
import { planCuts, shortestPaths } from "../../../src/pipeline/plan-cuts.js";
import { seamedUnfold } from "../../../src/pipeline/unfold.js";
import type { MeshTopology, TriMesh } from "../../../src/pipeline/types.js";
import { condition } from "../../../src/pipeline/conditioning.js";
import {
  makeCube,
  makeDoubleSaddleFan,
  makeEnneper,
  makeGrid,
  makeOctahedron,
  makePyramid,
  makeSaddleFan,
  makeSaddleRoof,
} from "./fixtures/targets.js";

function isForest(topo: MeshTopology, cutEdges: number[]): boolean {
  // union-find over cut edges, an edge closing a cycle means not a forest
  const parent = new Map<number, number>();
  const find = (x: number): number => {
    let r = x;
    while (parent.get(r) !== undefined && parent.get(r) !== r) r = parent.get(r)!;
    parent.set(x, r);
    return r;
  };
  for (const e of cutEdges) {
    const { a, b } = topo.edges[e];
    if (!parent.has(a)) parent.set(a, a);
    if (!parent.has(b)) parent.set(b, b);
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return false;
    parent.set(ra, rb);
  }
  return true;
}

function cutDegree(topo: MeshTopology, cutEdges: number[], v: number): number {
  const set = new Set(cutEdges);
  return topo.vertexEdges[v].filter((e) => set.has(e)).length;
}

describe("shortestPaths", () => {
  it("computes geodesic-along-edges distances on the grid", () => {
    const grid = makeGrid(2, 2, 10);
    const topo = buildTopology(grid);
    const res = shortestPaths(grid, topo, [0]); // corner
    expect(res.dist[0]).toBe(0);
    expect(res.dist[2]).toBeCloseTo(20, 9); // two cells along an axis
  });

  it("noTransit vertices are reachable as endpoints but never passed through", () => {
    const grid = makeGrid(2, 2, 10);
    const topo = buildTopology(grid);
    // forbid transit off the source row, so the path to vertex 2 must run straight along it
    const noTransit = new Set([...grid.vertices.keys()].filter((v) => v !== 0 && v !== 1 && v !== 2));
    const res = shortestPaths(grid, topo, [0], undefined, noTransit);
    expect(res.dist[1]).toBeCloseTo(10, 9); // endpoint: still reachable
    expect(res.dist[2]).toBeCloseTo(20, 9); // routed along the allowed row
    expect(res.prevVertex[2]).toBe(1); // ... not through a forbidden vertex
  });
});

describe("planCuts — dart strategy (default)", () => {
  it("cube: spanning tree of the 8 corners — exactly 7 cut edges, classic net", () => {
    const cube = makeCube();
    const topo = buildTopology(cube);
    const defects = angleDefects(cube, topo);
    const plan = planCuts(cube, topo, defects, { lambda: 0, strategy: "dart" });
    expect(plan.cutEdges.length).toBe(7);
    expect(isForest(topo, plan.cutEdges)).toBe(true);
    // necessity: every corner is touched by ≥1 cut edge
    for (let v = 0; v < 8; v++) {
      expect(plan.perVertexAction[v]).toBe("dart");
      expect(cutDegree(topo, plan.cutEdges, v)).toBeGreaterThanOrEqual(1);
    }
    expect(plan.cost.length).toBeCloseTo(7 * 100, 6); // corner-adjacent paths are single 100mm edges
  });

  it("saddle fan: a single slit reaches the δ<0 center — vents handle closure (no wedge rule)", () => {
    const saddle = makeSaddleFan();
    const topo = buildTopology(saddle);
    const defects = angleDefects(saddle, topo);
    const plan = planCuts(saddle, topo, defects, { lambda: 0, strategy: "dart" });
    expect(plan.perVertexAction[0]).toBe("slit");
    // a slit must reach the centre (cut-degree ≥ 1), K1 vents close the 2π
    expect(cutDegree(topo, plan.cutEdges, 0)).toBeGreaterThanOrEqual(1);
    expect(isForest(topo, plan.cutEdges)).toBe(true);
    // and nothing beyond the shortest center→boundary slit is cut
    expect(plan.cutEdges.length).toBe(1);
  });

  it("open pyramid: apex darted via a single slit to the boundary", () => {
    const pyr = makePyramid(4, 50, 30);
    const topo = buildTopology(pyr);
    const defects = angleDefects(pyr, topo);
    const plan = planCuts(pyr, topo, defects, { lambda: 0, strategy: "dart" });
    expect(plan.perVertexAction[0]).toBe("dart");
    expect(plan.cutEdges.length).toBe(1); // shortest path apex→boundary = 1 edge
    expect(cutDegree(topo, plan.cutEdges, 0)).toBe(1); // dart: single wedge 2π−δ < 2π suffices
  });

  it("flat grid: no terminals → empty plan", () => {
    const grid = makeGrid();
    const topo = buildTopology(grid);
    const defects = angleDefects(grid, topo);
    const plan = planCuts(grid, topo, defects, { lambda: 0, strategy: "dart" });
    expect(plan.cutEdges).toEqual([]);
    expect(plan.perVertexAction.every((a) => a === "none")).toBe(true);
  });

  it("cut paths are valid edge walks (forest invariant on the sphere too)", () => {
    const octa = makeOctahedron();
    const topo = buildTopology(octa);
    const defects = angleDefects(octa, topo);
    const plan = planCuts(octa, topo, defects, { lambda: 0, strategy: "dart" });
    expect(isForest(topo, plan.cutEdges)).toBe(true);
    expect(plan.cutEdges.length).toBe(5); // spanning tree of 6 vertices
    for (let v = 0; v < 6; v++) expect(cutDegree(topo, plan.cutEdges, v)).toBeGreaterThanOrEqual(1);
  });
});

/** Open cylinder: n bottom ring vertices (even ids), n top (odd ids) */
function makeOpenCylinder(n = 12, r = 30, h = 50): TriMesh {
  const vertices: TriMesh["vertices"] = [];
  const faces: TriMesh["faces"] = [];
  for (let i = 0; i < n; i++) {
    const u = (2 * Math.PI * i) / n;
    vertices.push({ x: r * Math.cos(u), y: r * Math.sin(u), z: 0 }, { x: r * Math.cos(u), y: r * Math.sin(u), z: h });
  }
  for (let i = 0; i < n; i++) {
    const [a, b, c, d] = [2 * i, 2 * i + 1, 2 * ((i + 1) % n), 2 * ((i + 1) % n) + 1];
    faces.push([a, c, d], [a, d, b]);
  }
  return { vertices, faces };
}

describe("planCuts — several boundary loops", () => {
  it("open cylinder: one seam joins the two rims, so the sheet unfolds as one piece", () => {
    const cyl = makeOpenCylinder();
    const topo = buildTopology(cyl);
    const defects = angleDefects(cyl, topo);
    const plan = planCuts(cyl, topo, defects, { lambda: 0, strategy: "dart" });
    expect(plan.cutEdges.length).toBeGreaterThanOrEqual(1);
    expect(isForest(topo, plan.cutEdges)).toBe(true);
    const ends = plan.cutEdges.flatMap((e) => [topo.edges[e].a, topo.edges[e].b]);
    expect(ends.some((v) => v % 2 === 0)).toBe(true); // touches the bottom rim
    expect(ends.some((v) => v % 2 === 1)).toBe(true); // and the top rim
    const unfold = seamedUnfold(cyl, topo, plan, defects);
    expect(unfold.patchCount).toBe(1);
    expect(unfold.faces.length).toBe(cyl.faces.length);
  });
});

/** No cut tree reaches the boundary twice: forest test with the boundary merged into one node */
function boundaryContractedForest(topo: MeshTopology, cutEdges: number[]): boolean {
  const node = (v: number): number => (topo.boundaryVertices.has(v) ? -1 : v);
  const parent = new Map<number, number>();
  const find = (x: number): number => {
    while (parent.has(x) && parent.get(x) !== x) x = parent.get(x)!;
    return x;
  };
  for (const e of cutEdges) {
    const [a, b] = [node(topo.edges[e].a), node(topo.edges[e].b)];
    for (const x of [a, b]) if (!parent.has(x)) parent.set(x, x);
    const [ra, rb] = [find(a), find(b)];
    if (ra === rb) return false;
    parent.set(ra, rb);
  }
  return true;
}

describe("planCuts — δ<0 slits on open surfaces", () => {
  const planned = (fixture: TriMesh) => {
    const { mesh } = condition(fixture);
    const topo = buildTopology(mesh);
    const defects = angleDefects(mesh, topo);
    return { topo, defects, plan: planCuts(mesh, topo, defects, { lambda: 0, strategy: "dart" }) };
  };

  it("saddle roof: every saddle next to the boundary gets its own one-edge slit to it", () => {
    // the tree plan joins them instead (6-7-8 along a row, reaching the boundary once)
    const { topo, plan } = planned(makeSaddleRoof());
    const nearBoundary = plan.perVertexAction
      .map((a, v) => ({ a, v }))
      .filter(({ a, v }) => a === "slit" && topo.vertexEdges[v].some((e) => topo.boundaryVertices.has(topo.edges[e].a) || topo.boundaryVertices.has(topo.edges[e].b)));
    expect(nearBoundary.length).toBe(8);
    for (const { v } of nearBoundary) {
      const toBoundary = topo.vertexEdges[v].filter(
        (e) => plan.cutEdges.includes(e) && topo.boundaryVertices.has(topo.edges[e].a === v ? topo.edges[e].b : topo.edges[e].a),
      );
      expect(toBoundary.length).toBe(1);
    }
    // centre saddle can't reach the boundary in one edge, so its slit runs through exactly one of them
    expect(nearBoundary.filter(({ v }) => cutDegree(topo, plan.cutEdges, v) === 2).length).toBe(1);
  });

  it("every slit vertex is cut, and no cut tree reaches the boundary twice", () => {
    for (const fixture of [makeSaddleRoof(3), makeSaddleRoof(), makeSaddleRoof(6), makeEnneper(), makeEnneper(5), makeDoubleSaddleFan(), makeSaddleFan()]) {
      const { topo, plan } = planned(fixture);
      expect(boundaryContractedForest(topo, plan.cutEdges)).toBe(true);
      plan.perVertexAction.forEach((a, v) => {
        if (a === "slit") expect(cutDegree(topo, plan.cutEdges, v)).toBeGreaterThanOrEqual(1);
      });
    }
  });
});

describe("planCuts — tuck-all strategy (Origamizer reduction)", () => {
  it("convex polytope: C = ∅, every vertex tucked", () => {
    const octa = makeOctahedron();
    const topo = buildTopology(octa);
    const defects = angleDefects(octa, topo);
    const plan = planCuts(octa, topo, defects, { lambda: 0, strategy: "tuck-all" });
    expect(plan.cutEdges).toEqual([]);
    for (let v = 0; v < 6; v++) expect(plan.perVertexAction[v]).toBe("tuck");
  });

  it("saddle still forces a cut under tuck-all (tucks cannot add angle)", () => {
    const saddle = makeSaddleFan();
    const topo = buildTopology(saddle);
    const defects = angleDefects(saddle, topo);
    const plan = planCuts(saddle, topo, defects, { lambda: 0, strategy: "tuck-all" });
    expect(plan.perVertexAction[0]).toBe("slit");
    expect(plan.cutEdges.length).toBeGreaterThanOrEqual(1); // a slit reaching the center
    expect(cutDegree(topo, plan.cutEdges, 0)).toBeGreaterThanOrEqual(1);
  });
});

describe("planCuts — single isolated terminal on a closed mesh", () => {
  it("adds a dangling slit so the lone defect vertex reaches a boundary", () => {
    // cube with all defects tucked except one corner, to get a lone cut terminal via extraTerminals
    const cube = makeCube();
    const topo = buildTopology(cube);
    const defects = angleDefects(cube, topo);
    const plan = planCuts(cube, topo, defects, {
      lambda: 0,
      strategy: "tuck-all",
      extraTerminals: [3],
    });
    expect(plan.cutEdges.length).toBe(1);
    expect(cutDegree(topo, plan.cutEdges, 3)).toBe(1);
  });
});

describe("planCuts — vis(e) seam-visibility routing (λ > 0)", () => {
  it("cost.visibility is 0 at lambda=0 regardless of shape", () => {
    const pyr = makePyramid(4, 50, 30);
    const topo = buildTopology(pyr);
    const defects = angleDefects(pyr, topo);
    const plan = planCuts(pyr, topo, defects, { lambda: 0, strategy: "dart" });
    expect(plan.cost.visibility).toBe(0);
  });

  it("cost.visibility is positive at lambda>0 on a non-flat mesh", () => {
    const pyr = makePyramid(4, 50, 30);
    const topo = buildTopology(pyr);
    const defects = angleDefects(pyr, topo);
    const plan = planCuts(pyr, topo, defects, { lambda: 1, strategy: "dart" });
    expect(plan.cost.visibility).toBeGreaterThan(0);
  });

  it("cost.length is the same as lambda=0 when all edges have equal dihedral", () => {
    // flat grid: vis(e) = 1 everywhere and no defect vertices, so the plan is empty for any λ
    const grid = makeGrid();
    const topo = buildTopology(grid);
    const defects = angleDefects(grid, topo);
    const p0 = planCuts(grid, topo, defects, { lambda: 0, strategy: "dart" });
    const p1 = planCuts(grid, topo, defects, { lambda: 5, strategy: "dart" });
    expect(p0.cutEdges).toEqual([]);
    expect(p1.cutEdges).toEqual([]);
  });

  it("cost.lambda records the weight used", () => {
    const pyr = makePyramid(4, 50, 30);
    const topo = buildTopology(pyr);
    const defects = angleDefects(pyr, topo);
    const plan = planCuts(pyr, topo, defects, { lambda: 2.5, strategy: "dart" });
    expect(plan.cost.lambda).toBe(2.5);
  });
});

describe("planCuts — hybrid dart-vs-tuck strategy", () => {
  it("nearly-flat apex: high tuckCostScale → dart (cheap path beats high tuck cost)", () => {
    // shallow pyramid (apex δ ≈ 0.009): large tuckCostScale makes tuck dearer than the one-edge dart
    const pyr = makePyramid(4, 50, 1);
    const topo = buildTopology(pyr);
    const defects = angleDefects(pyr, topo);
    const plan = planCuts(pyr, topo, defects, {
      lambda: 0,
      strategy: "hybrid",
      tuckCostScale: 1000,
    });
    expect(plan.perVertexAction[0]).toBe("dart");
    expect(plan.cutEdges.length).toBeGreaterThan(0);
  });

  it("nearly-flat apex: tiny tuckCostScale → tuck (molecule is cheaper than the cut path)", () => {
    // same pyramid, tuckCostScale ≈ 0: tuck is free, so hybrid tucks
    const pyr = makePyramid(4, 50, 1);
    const topo = buildTopology(pyr);
    const defects = angleDefects(pyr, topo);
    const plan = planCuts(pyr, topo, defects, {
      lambda: 0,
      strategy: "hybrid",
      tuckCostScale: 0.0001,
    });
    expect(plan.perVertexAction[0]).toBe("tuck");
    expect(plan.cutEdges).toEqual([]); // apex is the only terminal; tucked → no cut
  });

  it("saddle vertex is always slit regardless of hybrid tuck cost", () => {
    const saddle = makeSaddleFan();
    const topo = buildTopology(saddle);
    const defects = angleDefects(saddle, topo);
    // tuckCostScale=0 would try to tuck everything, but δ<0 must be slit.
    const plan = planCuts(saddle, topo, defects, {
      lambda: 0,
      strategy: "hybrid",
      tuckCostScale: 0,
    });
    expect(plan.perVertexAction[0]).toBe("slit");
    expect(plan.cutEdges.length).toBeGreaterThanOrEqual(1);
  });

  it("hybrid with tuckCostScale=∞ behaves like dart (always dart)", () => {
    const octa = makeOctahedron();
    const topo = buildTopology(octa);
    const defects = angleDefects(octa, topo);
    const planDart = planCuts(octa, topo, defects, { lambda: 0, strategy: "dart" });
    const planHybrid = planCuts(octa, topo, defects, {
      lambda: 0,
      strategy: "hybrid",
      tuckCostScale: Infinity,
    });
    // On a closed mesh dart cost = Infinity → hybrid falls back to dart for all.
    expect(planHybrid.perVertexAction).toEqual(planDart.perVertexAction);
  });
});

describe("planCuts — leaf pruning", () => {
  it("leafPruning=false (default) keeps all dart leaves intact", () => {
    const pyr = makePyramid(4, 50, 1); // nearly-flat apex, δ ≈ 0.009 rad
    const topo = buildTopology(pyr);
    const defects = angleDefects(pyr, topo);
    const plan = planCuts(pyr, topo, defects, {
      lambda: 0,
      strategy: "dart",
      leafPruning: false,
    });
    expect(plan.perVertexAction[0]).toBe("dart");
    expect(plan.cutEdges.length).toBe(1);
  });

  it("leafPruning=true demotes a small-δ degree-1 dart to tuck and removes its branch", () => {
    // shallow apex (δ ≈ 0.009 < π/4) is a degree-1 leaf after MST, so it is pruned to a tuck
    const pyr = makePyramid(4, 50, 1);
    const topo = buildTopology(pyr);
    const defects = angleDefects(pyr, topo);
    const plan = planCuts(pyr, topo, defects, {
      lambda: 0,
      strategy: "dart",
      leafPruning: true,
    });
    expect(plan.perVertexAction[0]).toBe("tuck"); // demoted
    expect(plan.cutEdges).toEqual([]); // leaf branch removed
  });

  it("leafPruning=true does not prune a large-δ leaf (δ > leafPruneDeltaMax)", () => {
    // cube corners have δ = π/2 > π/4, so not pruned
    const cube = makeCube();
    const topo = buildTopology(cube);
    const defects = angleDefects(cube, topo);
    const plan = planCuts(cube, topo, defects, {
      lambda: 0,
      strategy: "dart",
      leafPruning: true,
      leafPruneDeltaMax: Math.PI / 4, // 45°: cube corners are 90° so nothing is pruned
    });
    // All 8 corners should remain dart; leaf pruning leaves cube unchanged.
    for (let v = 0; v < 8; v++) expect(plan.perVertexAction[v]).toBe("dart");
    expect(plan.cutEdges.length).toBe(7);
  });

  it("leafPruning=true never prunes slit (δ<0) vertices", () => {
    const saddle = makeSaddleFan();
    const topo = buildTopology(saddle);
    const defects = angleDefects(saddle, topo);
    const plan = planCuts(saddle, topo, defects, {
      lambda: 0,
      strategy: "dart",
      leafPruning: true,
      leafPruneDeltaMax: Math.PI * 2, // threshold would prune anything, but slits are exempt
    });
    expect(plan.perVertexAction[0]).toBe("slit"); // must NOT be demoted to tuck
    expect(plan.cutEdges.length).toBeGreaterThanOrEqual(1);
  });
});
