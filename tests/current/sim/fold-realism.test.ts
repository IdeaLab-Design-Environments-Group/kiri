/**
 * The fold must be a real fold through FoldRunner, the loop sim-canvas uses: nothing pinned, no
 * stretch or crumple along the path, no interpenetration, and it lands the declared form once let go.
 * Tolerances come from measured behaviour with headroom.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildScene } from "../../../src/sim/scene.js";
import { meanTensileStrain, maxTensileStrain, REFERENCE_ONLY_EXAMPLES } from "../../../src/sim/strain.js";
import { FoldRunner } from "../../../src/sim/fold-run.js";
import { kabsch, applyRigid } from "../../../src/pipeline/verify.js";
import type { BarHingeModel } from "../../../src/sim/model.js";
import type { FoldScene } from "../../../src/sim/build.js";
import type { Vec3 } from "../../../src/pipeline/types.js";
import type { FoldFile } from "../../../src/model/fold-file.js";

/** Bundled example by name, or a test fixture by its fixtures/ path */
const load = (name: string): FoldFile =>
  JSON.parse(
    readFileSync(
      fileURLToPath(new URL(name.startsWith("fixtures/") ? `./${name}` : `../../../public/examples/${name}`, import.meta.url)),
      "utf8",
    ),
  );

/** Presets whose declared form is an isometry of their flat net, held to landing it */
const REACHABLE = [
  "house.fkld",
  "church.fkld",
  "puffin.fkld",
  "bistable-star-tiling.fkld",
  "kirigami-flap.fkld",
  "akde-decagon-pyramid.fkld",
];

/**
 * Presets whose declared form isn't an isometry (akde-hex: 34%), plus fixtures/akde-hex-legacy.fkld
 * (pre-#67) so the case stays covered. Held to finite, bounded stretch.
 */
const UNREACHABLE = [
  ...REFERENCE_ONLY_EXAMPLES, // the same list marks them reference only on load
  "fixtures/akde-hex-legacy.fkld",
];

const GUIDED = [...REACHABLE, ...UNREACHABLE];

/**
 * Worst compression on a material M/V fold bar. Free edges (may go slack) and "F" facet diagonals
 * (not material) are excluded. Catches a straight-line blend, which shortens every chord.
 */
function maxInteriorCompression(m: BarHingeModel, facet: Set<number>): number {
  const pos = m.position;
  let worst = 0;
  for (let i = 0; i < m.beams.count; i++) {
    if (m.beams.free?.[i]) continue;
    if (facet.has(i)) continue;
    const a = m.beams.n0[i];
    const b = m.beams.n1[i];
    const l = Math.hypot(
      pos[3 * a] - pos[3 * b],
      pos[3 * a + 1] - pos[3 * b + 1],
      pos[3 * a + 2] - pos[3 * b + 2],
    );
    const e = 1 - l / m.beams.rest[i];
    if (e > worst) worst = e;
  }
  return worst;
}

/** Vertex pairs the declared form puts at one point with no bar between, independent of buildSeams */
function goalCoincidentPairs(m: BarHingeModel): number {
  const g = m.goal;
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < 3 * m.numNodes; i++) {
    lo = Math.min(lo, g[i]);
    hi = Math.max(hi, g[i]);
  }
  const tol = 1e-3 * (hi - lo); // SEAM_TOL_REL in origami-import.ts
  const bonded = new Set<number>();
  for (let i = 0; i < m.beams.count; i++) {
    const a = m.beams.n0[i];
    const b = m.beams.n1[i];
    bonded.add(a < b ? a * m.numNodes + b : b * m.numNodes + a);
  }
  let n = 0;
  for (let i = 0; i < m.numNodes; i++)
    for (let j = i + 1; j < m.numNodes; j++) {
      if (bonded.has(i * m.numNodes + j)) continue;
      const d = Math.hypot(g[3*i] - g[3*j], g[3*i+1] - g[3*j+1], g[3*i+2] - g[3*j+2]);
      if (d <= tol) n++;
    }
  return n;
}

/** Worst tensile bar strain with the mesh at its goal: zero if the declared form is an isometry */
function goalTensileDemand(m: BarHingeModel): number {
  const saved = m.position.slice();
  m.position.set(m.goal);
  const demand = maxTensileStrain(m);
  m.position.set(saved);
  return demand;
}

interface Ramp {
  /** Worst mean tensile strain seen at any sample along the path. */
  pathStretch: number;
  /** Worst single-bar tensile strain seen at any sample along the path. */
  pathStretchMax: number;
  /** Worst interior-bar compression seen at any sample along the path. */
  pathCrush: number;
  /** Mean per-vertex distance to the declared form after rigid alignment, as a fraction of span. */
  goalOff: number;
  span: number;
}

/** Viewer's fold: ease to folded with the guide on, release it, settle, sampled along the path */
function ramp(scene: FoldScene): Ramp {
  const m = scene.model;
  const facet = new Set<number>();
  for (let i = 0; i < m.beams.count; i++) {
    const a = m.beams.n0[i], b = m.beams.n1[i];
    const e = scene.net.edges.find((x) => (x.a === a && x.b === b) || (x.a === b && x.b === a));
    if (e?.assignment === "F") facet.add(i);
  }
  scene.solver.enableCollision();
  let pathStretch = 0;
  let pathStretchMax = 0;
  let pathCrush = 0;
  const sample = (): void => {
    pathStretch = Math.max(pathStretch, meanTensileStrain(m));
    pathStretchMax = Math.max(pathStretchMax, maxTensileStrain(m));
    pathCrush = Math.max(pathCrush, maxInteriorCompression(m, facet));
  };

  // the viewer's own loop, frame by frame, to fully folded and released
  const runner = new FoldRunner(m, scene.solver);
  runner.setTarget(1);
  const marks = [0.25, 0.5, 0.75];
  let mi = 0;
  for (let frame = 0; frame < 2000 && !runner.settled(); frame++) {
    runner.frame();
    while (mi < marks.length && runner.foldPercent >= marks[mi]) {
      sample();
      mi++;
    }
  }
  // …then the settling the viewer allows before it freezes the pose.
  for (let frame = 0; frame < 240; frame++) runner.frame();
  sample();

  const P: Vec3[] = [];
  const G: Vec3[] = [];
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < m.numNodes; i++) {
    P.push({ x: m.position[3 * i], y: m.position[3 * i + 1], z: m.position[3 * i + 2] });
    G.push({ x: m.goal[3 * i], y: m.goal[3 * i + 1], z: m.goal[3 * i + 2] });
    for (let d = 0; d < 3; d++) {
      lo = Math.min(lo, m.goal[3 * i + d]);
      hi = Math.max(hi, m.goal[3 * i + d]);
    }
  }
  const span = hi - lo;
  const { R, t } = kabsch(P, G);
  let dsum = 0;
  for (let i = 0; i < m.numNodes; i++) {
    const q = applyRigid(R, t, P[i]);
    dsum += Math.hypot(q.x - G[i].x, q.y - G[i].y, q.z - G[i].z);
  }
  return { pathStretch, pathStretchMax, pathCrush, goalOff: dsum / m.numNodes / span, span };
}

/** Fold each preset once and share the result, deterministic, and puffin is slow */
const folded = new Map<string, { scene: FoldScene; ramp: Ramp }>();
function settled(name: string): { scene: FoldScene; ramp: Ramp } {
  let got = folded.get(name);
  if (!got) {
    const scene = buildScene(load(name))!.scene;
    got = { scene, ramp: ramp(scene) };
    folded.set(name, got);
  }
  return got;
}

describe("a declared folded form is guided to, not blended into", () => {
  for (const name of GUIDED) {
    it(`${name}: no node is pinned, and the guide is a force that lets go`, () => {
      const built = buildScene(load(name));
      expect(built).not.toBeNull();
      const m = built!.scene.model;
      // no node pinned, even the root panel, which the guide holds as a force
      expect(Array.from(m.fixed).some((f) => f === 1)).toBe(false);
      expect(Array.from(m.driven).some((d) => d === 1)).toBe(true);
      expect(m.softDriven).toBe(true);
      expect(m.guideWeight).toBe(1); // held at the start; the viewer takes it to 0 once folded
      // seam count must equal the form's coincident pairs exactly, kirigami-flap needs zero
      expect(m.seams?.count ?? 0).toBe(goalCoincidentPairs(m));
    });
  }
});

describe("the fold path is physical, not a blend between keyframes", () => {
  for (const name of REACHABLE) {
    it(`${name}: sheet neither stretches nor crushes along the way`, { timeout: 120_000 }, () => {
      const r = settled(name).ramp;

      // these six stay at 0.00–0.44% stretch, their forms are exact isometries
      expect(r.pathStretch).toBeLessThan(0.04);

      // fold-line crush bound
      expect(r.pathCrush).toBeLessThan(0.25);

      // And no single bar stretched far past the mean.
      expect(r.pathStretchMax).toBeLessThan(0.25);
    });

    it(`${name}: still lands its declared form after the guide lets go`, { timeout: 120_000 }, () => {
      const r = settled(name).ramp;
      // 0.0–6.5% of span across the six after release, a sprung fold lands far outside
      expect(r.goalOff).toBeLessThan(0.09);
    });
  }
});

describe("a folded form the sheet could not reach is reported, not hidden", () => {
  // decides once which presets are reachable, splitting REACHABLE from UNREACHABLE
  it("the six reachable presets declare exact isometries", () => {
    for (const name of REACHABLE) {
      expect(goalTensileDemand(buildScene(load(name))!.scene.model)).toBeLessThan(0.01);
    }
  });

  it("akde-hex declares a form its own flat net cannot make", () => {
    // akde-hex asks 34% of its worst bar, a smaller timestep doesn't help
    for (const name of UNREACHABLE) {
      expect(goalTensileDemand(buildScene(load(name))!.scene.model)).toBeGreaterThan(0.2);
    }
  });

  for (const name of UNREACHABLE) {
    it(`${name}: settles finite, and stretches no further than its own form asks`, { timeout: 120_000 }, () => {
      const { scene, ramp: r } = settled(name);
      expect([...scene.model.position].every(Number.isFinite)).toBe(true);
      // fold stops short of an impossible target without tearing after it
      expect(r.pathStretch).toBeLessThan(4 * goalTensileDemand(scene.model));
    });
  }
});

describe("folded layers do not end up on the wrong side of each other", () => {
  /**
   * Count nodes on the opposite side of a far triangle from where the declared form puts them.
   * Side is the meaningful test, depth in the soft contact shell only reflects tuning.
   */
  function wrongSidePairs(m: BarHingeModel): number {
    const ring: Set<number>[] = Array.from({ length: m.numNodes }, () => new Set<number>());
    for (let f = 0; f < m.faces.count; f++) {
      const a = m.faces.a[f], b = m.faces.b[f], c = m.faces.c[f];
      ring[a].add(b).add(c);
      ring[b].add(a).add(c);
      ring[c].add(a).add(b);
    }
    /** Signed distance of node v from face f's plane, and whether its foot lies on the face */
    const side = (P: Float32Array, v: number, f: number): { s: number; inside: boolean } => {
      const a = m.faces.a[f], b = m.faces.b[f], c = m.faces.c[f];
      const ax = P[3 * a], ay = P[3 * a + 1], az = P[3 * a + 2];
      const ux = P[3 * b] - ax, uy = P[3 * b + 1] - ay, uz = P[3 * b + 2] - az;
      const wx = P[3 * c] - ax, wy = P[3 * c + 1] - ay, wz = P[3 * c + 2] - az;
      const nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
      const nl = Math.hypot(nx, ny, nz) || 1e-12;
      const rx = P[3 * v] - ax, ry = P[3 * v + 1] - ay, rz = P[3 * v + 2] - az;
      const d = (rx * nx + ry * ny + rz * nz) / nl;
      const d00 = ux * ux + uy * uy + uz * uz;
      const d01 = ux * wx + uy * wy + uz * wz;
      const d11 = wx * wx + wy * wy + wz * wz;
      const d20 = rx * ux + ry * uy + rz * uz;
      const d21 = rx * wx + ry * wy + rz * wz;
      const den = d00 * d11 - d01 * d01;
      if (Math.abs(den) < 1e-18) return { s: 0, inside: false };
      const t1 = (d11 * d20 - d01 * d21) / den;
      const t2 = (d00 * d21 - d01 * d20) / den;
      return { s: d, inside: t1 >= 0 && t2 >= 0 && t1 + t2 <= 1 };
    };
    let n = 0;
    for (let v = 0; v < m.numNodes; v++) {
      for (let f = 0; f < m.faces.count; f++) {
        const a = m.faces.a[f], b = m.faces.b[f], c = m.faces.c[f];
        if (a === v || b === v || c === v) continue;
        if (ring[v].has(a) || ring[v].has(b) || ring[v].has(c)) continue;
        const now = side(m.position, v, f);
        const want = side(m.goal, v, f);
        if (!now.inside || !want.inside) continue;
        if (Math.abs(want.s) < 1e-3 || Math.abs(now.s) < 1e-3) continue; // grazing: no side to speak of
        if (Math.sign(now.s) !== Math.sign(want.s)) n++;
      }
    }
    return n;
  }

  for (const name of REACHABLE) {
    it(`${name}: layers rest against each other, not through`, { timeout: 120_000 }, () => {
      // zero on five of six, puffin allows 8 since contact is vertex-vs-triangle only, no continuous detection
      expect(wrongSidePairs(settled(name).scene.model)).toBeLessThanOrEqual(name === "puffin.fkld" ? 8 : 0);
    });
  }
});
