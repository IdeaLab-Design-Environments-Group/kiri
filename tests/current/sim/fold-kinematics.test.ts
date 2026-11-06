/**
 * Coordinated fold from sim/fold-kinematics.ts: the panel graph of these nets is a tree, so the pose
 * at fraction s rotates each subtree by s·θ. Checks rigid panels, creases at s of target, form at s = 1.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildScene } from "../../../src/sim/scene.js";
import { buildCreaseTree, kinematicPose, spreadAnchors } from "../../../src/sim/fold-kinematics.js";
import { measureTheta } from "../../../src/sim/solver.js";
import { FoldRunner } from "../../../src/sim/fold-run.js";
import type { BarHingeModel } from "../../../src/sim/model.js";
import type { FoldFile } from "../../../src/model/fold-file.js";
import { applyRigid, kabsch } from "../../../src/pipeline/verify.js";

const load = (name: string): FoldFile =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`../../../public/examples/${name}`, import.meta.url)), "utf8")) as FoldFile;

/** akde-hex before issue #67: its declared form stretches its own bars by 34% */
const unreachable = (): FoldFile =>
  JSON.parse(readFileSync(fileURLToPath(new URL("./fixtures/akde-hex-legacy.fkld", import.meta.url)), "utf8")) as FoldFile;

/** Nets with a tree panel graph, so a coordinated fold exists */
const COORDINATED = ["house.fkld", "church.fkld", "puffin.fkld"] as const;

function span(m: BarHingeModel): number {
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < 3 * m.numNodes; i++) {
    if (m.goal[i] < lo) lo = m.goal[i];
    if (m.goal[i] > hi) hi = m.goal[i];
  }
  return hi > lo ? hi - lo : 1;
}

/** Mean fraction of target angle held per crease, over those worth measuring */
function foldedFraction(m: BarHingeModel): number {
  const c = m.creases;
  let sum = 0, n = 0;
  for (let i = 0; i < c.count - (m.seamCreases ?? 0); i++) {
    if (Math.abs(c.targetTheta[i]) < 0.17) continue;
    sum += measureTheta(m, c.face1[i], c.face2[i], c.n3[i], c.n4[i]) / c.targetTheta[i];
    n++;
  }
  return n > 0 ? sum / n : 0;
}

describe("the panel tree", () => {
  it("finds one for the closed shapes, and reports the loop in the nets that have one", () => {
    for (const name of COORDINATED) {
      const { model } = buildScene(load(name))!.scene;
      expect(buildCreaseTree(model).loops).toEqual([]);
      expect(model.foldDrive).toBe("kinematic");
    }
    // its one loop closes on a zero-target facet crease, so the tree fold still reproduces the form
    const flap = buildScene(load("kirigami-flap.fkld"))!.scene.model;
    expect(buildCreaseTree(flap).loops.length).toBe(1);
    expect(flap.foldDrive).toBe("kinematic");
  });

  it("refuses the old akde-hex, whose declared form no fold reaches", () => {
    const { model } = buildScene(unreachable())!.scene;
    expect(buildCreaseTree(model).loops.length).toBe(1);
    expect(model.foldDrive).toBe("chord"); // and so nothing is pinned, and the guide is as before
    expect(Array.from(model.fixed).some((f) => f === 1)).toBe(false);
  });

  it("takes akde-decagon, whose cone loop closes once its goal is isometric", () => {
    // the ring of wedges round the cone is one loop, with bars kept and no valley flat it closes (#14)
    const { model } = buildScene(load("akde-decagon-pyramid.fkld"))!.scene;
    expect(buildCreaseTree(model).loops.length).toBe(1);
    expect(model.foldDrive).toBe("kinematic");
    expect(model.foldClosure).toBeLessThan(1e-4);
  });

  it("takes akde-hex, regenerated with an isometric goal", () => {
    // its pre-#67 goal stretched bars 34% and missed by 88.7% (fixture above)
    const { model } = buildScene(load("akde-hex.fkld"))!.scene;
    expect(buildCreaseTree(model).loops.length).toBe(1);
    expect(model.foldDrive).toBe("kinematic");
    expect(model.foldClosure).toBeLessThan(1e-4);
  });
});

describe("the kinematic pose is the fold", () => {
  for (const name of COORDINATED) {
    it(`${name}: panels stay rigid, every crease sits at exactly its share, and s=1 is the form`, () => {
      const { model } = buildScene(load(name))!.scene;
      // use the scene's own tree, a rebuilt one could pick a different root and placement
      const tree = model.creaseTree!;
      const pose = new Float32Array(3 * model.numNodes);
      const saved = model.position.slice();
      const c = model.creases;
      const scored = c.count - (model.seamCreases ?? 0);

      for (const s of [0, 0.1, 0.3, 0.5, 0.7, 0.9, 1]) {
        kinematicPose(model, tree, s, pose);

        // Rigid panels: every bar at its rest length, to floating-point.
        let worstStrain = 0;
        for (let e = 0; e < model.beams.count; e++) {
          const a = model.beams.n0[e], b = model.beams.n1[e];
          const l = Math.hypot(pose[3 * a] - pose[3 * b], pose[3 * a + 1] - pose[3 * b + 1], pose[3 * a + 2] - pose[3 * b + 2]);
          worstStrain = Math.max(worstStrain, Math.abs(l / model.beams.rest[e] - 1));
        }
        expect(worstStrain).toBeLessThan(1e-4);

        // no crease ahead of another, a wrong rotation sign keeps panels rigid but misses by twice the angle
        model.position.set(pose);
        let worstTheta = 0;
        for (let i = 0; i < scored; i++) {
          worstTheta = Math.max(worstTheta, Math.abs(measureTheta(model, c.face1[i], c.face2[i], c.n3[i], c.n4[i]) - s * c.targetTheta[i]));
        }
        expect(worstTheta).toBeLessThan(1e-3);
      }

      // The ends are exact: flat sheet at 0, the declared form at 1.
      kinematicPose(model, tree, 0, pose);
      for (let i = 0; i < pose.length; i++) expect(pose[i]).toBeCloseTo(model.rest[i], 5);
      kinematicPose(model, tree, 1, pose);
      for (let i = 0; i < pose.length; i++) expect(pose[i]).toBeCloseTo(model.goal[i], 5);
      model.position.set(saved);
    });
  }
});

describe("the fold as the viewer drives it", () => {
  it("rises off the table rather than hanging below it, and nails nothing down", () => {
    const { model } = buildScene(load("house.fkld"))!.scene;
    const tree = model.creaseTree!;
    const rootNodes = [model.faces.a[tree.root], model.faces.b[tree.root], model.faces.c[tree.root]];
    // nothing pinned: the guide holds the root panel as a force, so the whole sheet is simulated
    expect(Array.from(model.fixed).some((f) => f === 1)).toBe(false);

    // crease signs fix which side the fold rises to, so the scene is flipped to put it up
    const plane = model.rest[3 * rootNodes[0] + 2];
    let above = 0, below = 0;
    for (let i = 0; i < model.numNodes; i++) {
      if (model.goal[3 * i + 2] > plane + 1e-6) above++;
      else if (model.goal[3 * i + 2] < plane - 1e-6) below++;
    }
    expect(above).toBeGreaterThan(below);
  });

  for (const name of COORDINATED) {
    it(`${name}: the slider means how folded it is, and the base does not move`, { timeout: 40000 }, () => {
      const { model, solver } = buildScene(load(name))!.scene;
      const tree = model.creaseTree!;
      const rootNodes = [model.faces.a[tree.root], model.faces.b[tree.root], model.faces.c[tree.root]];
      const rootStart = rootNodes.map((n) => [model.position[3 * n], model.position[3 * n + 1], model.position[3 * n + 2]]);

      const runner = new FoldRunner(model, solver);
      for (const s of [0.2, 0.4, 0.6, 0.8, 1]) {
        runner.setTarget(s);
        for (let i = 0; i < 3000 && !runner.settled(); i++) runner.frame();
        // slider fraction matches the folded fraction to within 5%
        expect(Math.abs(foldedFraction(model) - s)).toBeLessThan(0.05);
      }

      // Lands its form, without stretching to get there.
      let off = 0;
      for (let i = 0; i < model.numNodes; i++) {
        off = Math.max(off, Math.hypot(
          model.position[3 * i] - model.goal[3 * i],
          model.position[3 * i + 1] - model.goal[3 * i + 1],
          model.position[3 * i + 2] - model.goal[3 * i + 2],
        ));
      }
      expect(off / span(model)).toBeLessThan(0.06); // 1.4% / 3.1% / 1.5% measured

      // root panel stays put, held by the guide force so it is solved like every other node
      rootNodes.forEach((n, k) => {
        expect(Math.hypot(
          model.position[3 * n] - rootStart[k][0],
          model.position[3 * n + 1] - rootStart[k][1],
          model.position[3 * n + 2] - rootStart[k][2],
        ) / span(model)).toBeLessThan(0.03);
      });
    });
  }
});

/** Closure gate for the coordinated fold, must not under-report a net missing its declared form */
describe("the closure gate", () => {
  /** Bend one hinge past its target and see how much of the resulting error the metric can see. */
  function blindness(m: BarHingeModel): number {
    const tree = m.creaseTree ?? buildCreaseTree(m);
    const c = m.creases;
    const base = kinematicPose(m, tree, 1, new Float32Array(3 * m.numNodes));
    const probe = new Float32Array(3 * m.numNodes);
    const anchors = spreadAnchors(base, m.numNodes, 4);
    const sp = span(m);
    let worst = 0;
    for (let i = 0; i < c.count - (m.seamCreases ?? 0); i++) {
      if ((c.seamPeer3?.[i] ?? -1) >= 0 || Math.abs(c.targetTheta[i]) < 0.17) continue;
      const save = c.targetTheta[i];
      c.targetTheta[i] = save + 0.2;
      kinematicPose(m, tree, 1, probe);
      c.targetTheta[i] = save;

      // What the gate would say.
      let reported = 0;
      for (let n = 0; n < m.numNodes; n++) for (const a of anchors) {
        const dp = Math.hypot(probe[3*n]-probe[3*a], probe[3*n+1]-probe[3*a+1], probe[3*n+2]-probe[3*a+2]);
        const dg = Math.hypot(base[3*n]-base[3*a], base[3*n+1]-base[3*a+1], base[3*n+2]-base[3*a+2]);
        reported = Math.max(reported, Math.abs(dp - dg));
      }
      // truth: best-fit the two poses first, since the form is only defined up to rigid motion
      const from = [], to = [];
      for (let n = 0; n < m.numNodes; n++) {
        from.push({ x: probe[3*n], y: probe[3*n+1], z: probe[3*n+2] });
        to.push({ x: base[3*n], y: base[3*n+1], z: base[3*n+2] });
      }
      const { R, t } = kabsch(from, to);
      let real = 0;
      for (let n = 0; n < m.numNodes; n++) {
        const q = applyRigid(R, t, from[n]);
        real = Math.max(real, Math.hypot(q.x - to[n].x, q.y - to[n].y, q.z - to[n].z));
      }
      if (real / sp > 0.005) worst = Math.max(worst, real / Math.max(reported, 1e-12));
    }
    return worst;
  }

  it("sees an error at something like its real size, on a fine mesh as well as a coarse one", () => {
    for (const fold of [...[...COORDINATED, "kirigami-flap.fkld"].map(load), unreachable()]) {
      const { model } = buildScene(fold)!.scene;
      // metric must see the error within 2x, anchors huddled in one root triangle hide panel swings
      expect(blindness(model)).toBeLessThan(2);
    }
  });

  it("separates a form the net can fold from one it cannot, with room to spare", () => {
    for (const name of [...COORDINATED, "kirigami-flap.fkld"]) {
      const { model } = buildScene(load(name))!.scene;
      expect(model.foldDrive).toBe("kinematic");
      expect(model.foldClosure!).toBeLessThan(1e-4); // 0.000% measured on all four
    }
    // old akde-hex form needs 34% bar strain and misses by 88.7%, far outside the 0.2% tolerance
    const { model } = buildScene(unreachable())!.scene;
    expect(model.foldDrive).toBe("chord");
    expect(model.foldClosure!).toBeGreaterThan(0.5);
  });
});
