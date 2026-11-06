import * as THREE from "three";
import { SimCameraFollow } from "./sim-camera-follow";
import { foldFrame } from "./sim-camera-fit.js";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import type { BarHingeModel, FoldDrive, FoldNet, FoldScene, FoldSolver, SimMaterial } from "../sim/index.js";
import { applyPrintedClosure, FoldRunner, FOLD_REACHED_EPS, meanTensileStrain, WARM_BUDGET_MS } from "../sim/index.js";
import { DEFAULT_MAX_SUBDIV, MAX_TILE_GAP, MIN_TILE_GAP, planSubTiles, TILE_INSET_FRAC, TILE_THICK_FRAC } from "../model/tile-subdiv.js";
import type { AnchoredMesh } from "../model/trace-anchor.js";
import { GND_COLOUR, PWR_COLOUR } from "../model/net-palette.js";
import { SVGPCB_COLOURS } from "../model/part-render.js";
import type { SimView } from "./sim-view.js";

/**
 * Three.js viewport for the forward fold: geometry, camera, materials, freezing.
 * Fold cadence lives in sim/fold-run.ts FoldRunner. Mean bar strain goes out via setStatusListener.
 */
const COLOR_FACE = 0xec008b;
const COLOR_MOUNTAIN = 0xff3b30;
const COLOR_VALLEY = 0x1f6feb;
const COLOR_BOUNDARY = 0x888888;
const COLOR_CUT = 0x000000;
// printed mode: tiles, fabric backing, hinge lines
const COLOR_TILE = 0xdfe3e8;
const COLOR_CLOTH = 0x5a5048;
const COLOR_HINGE = 0xb08d57;
// tile inset and thickness live in tile-subdiv.ts, shared with STL export and the closure limit

/** Freeze after this many consecutive frames whose max node motion is below the settle threshold. */
const SETTLE_FRAMES = 10;
/** Settle threshold as a fraction of camera reach */
const SETTLE_REL = 4e-4;
/** Hard cap: freeze this many frames after reaching the target (~4 s) */
const MAX_SETTLE_FRAMES = 240;
/** Time box per drawn frame in hurryToTarget, ms. About two display frames */
const HURRY_FRAME_MS = 30;

/** Colour for declared net ids missing from the table, which would otherwise draw white like mark */
const NET_COLOUR = 0x4a8fd8;

/** "#rrggbb" to 0xrrggbb for the palette tables. Six-digit hex only */
const hexColour = (css: string): number => Number.parseInt(css.slice(1), 16);

/**
 * 2D layout colours read from its palettes: rails from net-palette.ts, parts from SVGPCB_COLOURS.
 * All pads take mask (svgpcb style shows mask over copper). led-body uses copper, under the pads.
 */
const OVERLAY_COLOURS: Record<AnchoredMesh["kind"], number> = {
  pwr: hexColour(PWR_COLOUR),
  gnd: hexColour(GND_COLOUR),
  "led-pwr": hexColour(SVGPCB_COLOURS.mask),
  "led-gnd": hexColour(SVGPCB_COLOURS.mask),
  "led-body": hexColour(SVGPCB_COLOURS.copper),
  "batt-pwr": hexColour(SVGPCB_COLOURS.mask),
  "batt-gnd": hexColour(SVGPCB_COLOURS.mask),
  mark: 0xffffff,
};

export class SimCanvas implements SimView {
  private readonly scene = new THREE.Scene();
  private readonly camera: THREE.PerspectiveCamera;
  private readonly ambient = new THREE.AmbientLight(0xffffff, 0.65);
  private readonly keyLight = new THREE.DirectionalLight(0xffffff, 0.9);
  private readonly fillLight = new THREE.DirectionalLight(0xffffff, 0.35);
  private readonly renderer: THREE.WebGLRenderer;
  private readonly controls: OrbitControls;
  private readonly group = new THREE.Group();

  private fold: FoldScene | null = null;
  private cpu: FoldSolver | null = null;
  /** Uniform-pyramid preset (7N mesh topology): eligible for shell display at full fold. */
  private shellCapable = false;
  /** Currently drawing only the N lateral shell faces (true only at full fold). */
  private shellDisplayed = false;
  private faceMat: THREE.MeshStandardMaterial | null = null;
  /** Molecule layer (pyramid presets only): depth-biased behind the lateral shell. */
  private molMesh: THREE.Mesh | null = null;
  private molGeo: THREE.BufferGeometry | null = null;
  private creaseLines: THREE.LineSegments[] = [];
  /** The electronics layer on the folded model, positioned from the live folded corners. */
  private overlayMeshes: THREE.Mesh[] = [];
  private overlaySpec: AnchoredMesh[] = [];
  private overlayVisible = true;
  private geo: THREE.BufferGeometry | null = null;
  private posAttr: THREE.BufferAttribute | null = null;
  // printed thick-tile layer, rebuilt each frame from folded positions
  private material: SimMaterial = "vinyl";
  private net: FoldNet | null = null; // kept so a detail change can rebuild the tiles without a full reload
  private thickGeo: THREE.BufferGeometry | null = null;
  private thickPos: Float32Array | null = null;
  private thickAttr: THREE.BufferAttribute | null = null;
  private thickMesh: THREE.Mesh | null = null;
  /** Per printed tile, its parent face's three vertex indices. A face may hold several tiles */
  private tileFaces: number[] | null = null;
  /** Per printed tile, its three corners in the parent face's barycentric coords (9 floats each). */
  private tileBary: Float32Array | null = null;
  private tileDetail = DEFAULT_MAX_SUBDIV; // Detail level: how far a hard-folding face is split up
  private tileInset = TILE_INSET_FRAC; // tile shrink toward centroid (Gap slider), shared with export
  private tileT = 0; // one-sided extrude thickness (model units)
  private tileSign: Float32Array | null = null; // per-face ±1: extrude side, made consistent across mixed winding
  // per net-tri edge: pinch the midpoint open at interior edges and C cuts, corners stay as pivots
  private tileEdgePinch: boolean[][] | null = null;
  // a new scene starts flat (0), the modal then sets the fold it opens on
  private targetFold = 0;
  /** Set while hurryToTarget runs: whether the frames on the way are drawn */
  private hurry: { draw: boolean } | null = null;
  private onProgress: ((applied: number) => void) | null = null;
  private lastProgress = -1;
  private running = false;
  /** Drives the solver over time, owns foldPercent and cadence. See sim/fold-run.ts */
  private runner: FoldRunner | null = null;
  private onStatus: ((s: { stretch: number; held: boolean; drive: FoldDrive; error?: string }) => void) | null = null;
  private lastReported = -1;
  /** Last held flag sent, so a change in it is reported on its own */
  private lastHeld: boolean | null = null;
  /** Stop stepping once folded and settled, so the pose holds still */
  private frozen = false;
  private readonly follow = new SimCameraFollow();
  /** Previous frame's node positions, for the position-delta settle test. */
  private prevPos: Float32Array | null = null;
  private settledFrames = 0;
  private framesAtTarget = 0;
  /** Max per-frame node motion (model units) below which the fold counts as still. */
  private settleEps = 1e-3;

  constructor(container: HTMLElement) {
    const w = container.clientWidth || 480;
    const h = container.clientHeight || 360;

    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setSize(w, h);
    this.renderer.setPixelRatio(window.devicePixelRatio);
    this.renderer.setClearColor(0xf4f4f6, 1);
    container.appendChild(this.renderer.domElement);

    this.scene.background = new THREE.Color(0xf4f4f6);
    this.camera = new THREE.PerspectiveCamera(50, w / h, 0.5, 20000);
    this.camera.position.set(260, -260, 220);
    this.camera.up.set(0, 0, 1); // z-up to match the model's vertical apex axis

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.zoomToCursor = true; // KiCad-style: wheel zooms toward the cursor
    this.controls.screenSpacePanning = true;
    this.controls.addEventListener("start", () => this.follow.stop()); // the user took the camera
    this.renderer.domElement.addEventListener("dblclick", this.onDoubleClick);

    this.scene.add(this.ambient);
    this.keyLight.position.set(1, -1, 2);
    this.scene.add(this.keyLight);
    this.fillLight.position.set(-1, 1, 0.5);
    this.scene.add(this.fillLight);
    this.scene.add(this.group);

    this.loop = this.loop.bind(this);
  }

  /** Load a fold scene: build render meshes, pick the solver backend, reset fold. */
  setScene(scene: FoldScene): void {
    this.disposeGeo();
    this.fold = scene;
    const { net, model } = scene;
    this.net = net;
    this.thickMesh = null; // disposeGeo()/group.clear() dropped the old tile mesh
    this.material = scene.material ?? "vinyl";

    this.runner = new FoldRunner(model, scene.solver);
    this.endHurry();
    this.lastProgress = -1;
    this.lastReported = -1;
    this.lastHeld = null;
    this.frozen = false;
    this.settledFrames = 0;
    this.framesAtTarget = 0;
    this.prevPos = model.position.slice();

    this.posAttr = new THREE.BufferAttribute(model.position, 3);
    this.posAttr.setUsage(THREE.DynamicDrawUsage);

    // Printed mode renders thick tiles, never the thin pyramid shell swap.
    this.shellCapable = isUniformPyramidShell(net) && this.material !== "printed";
    this.shellDisplayed = false;
    // pyramid presets split into shell and molecule layers so molecules get a deeper depth bias
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", this.posAttr);
    geo.setIndex(this.shellCapable ? lateralFaceIndices(net) : net.faces.flat());
    geo.computeVertexNormals();
    this.geo = geo;

    // vinyl: the sheet. printed: the fabric backing under the thick tiles
    this.faceMat = new THREE.MeshStandardMaterial({
      color: this.material === "printed" ? COLOR_CLOTH : COLOR_FACE,
      side: THREE.DoubleSide,
      flatShading: true,
      metalness: 0.0,
      roughness: this.material === "printed" ? 0.95 : 0.75,
      polygonOffset: true,
      polygonOffsetFactor: this.material === "printed" ? 4 : 1,
      polygonOffsetUnits: this.material === "printed" ? 4 : 1,
    });
    this.group.add(new THREE.Mesh(geo, this.faceMat));

    this.molMesh = null;
    this.molGeo = null;
    if (this.shellCapable) {
      // deeper polygon offset keeps tucked molecules behind the lateral faces
      const molGeo = new THREE.BufferGeometry();
      molGeo.setAttribute("position", this.posAttr);
      molGeo.setIndex(moleculeFaceIndices(net));
      molGeo.computeVertexNormals();
      this.molGeo = molGeo;
      const molMat = new THREE.MeshStandardMaterial({
        color: COLOR_FACE,
        side: THREE.DoubleSide,
        flatShading: true,
        metalness: 0.0,
        roughness: 0.75,
        polygonOffset: true,
        polygonOffsetFactor: 3,
        polygonOffsetUnits: 3,
      });
      this.molMesh = new THREE.Mesh(molGeo, molMat);
      this.group.add(this.molMesh);
    }

    // crease and cut lines by assignment. Shell presets hide them at full fold to avoid z-fight
    const byKind = creaseIndices(net);
    // Printed: M/V/B fold lines are the fabric hinges (one cloth colour); cuts stay black.
    const colors: Record<string, number> =
      this.material === "printed"
        ? { M: COLOR_HINGE, V: COLOR_HINGE, B: COLOR_HINGE, C: COLOR_CUT }
        : { M: COLOR_MOUNTAIN, V: COLOR_VALLEY, B: COLOR_BOUNDARY, C: COLOR_CUT };
    const widths: Record<string, number> = { M: 1, V: 1, B: 1, C: 2 };
    this.creaseLines = [];
    for (const kind of ["B", "M", "V", "C"]) {
      const idx = byKind[kind];
      if (!idx || idx.length === 0) continue;
      const lg = new THREE.BufferGeometry();
      lg.setAttribute("position", this.posAttr);
      lg.setIndex(idx);
      const line = new THREE.LineSegments(
        lg,
        new THREE.LineBasicMaterial({ color: colors[kind], linewidth: widths[kind] }),
      );
      this.creaseLines.push(line);
      this.group.add(line);
    }

    // Printed: thick rigid tiles drawn on top of the fabric backing, rebuilt each frame.
    if (this.material === "printed") this.buildPrintedTiles(net);

    // CPU reference solver for all modes
    this.cpu = scene.solver;
    // self-collision for guided folds too, nothing is pinned
    // collision.ts welds each cut's taped lips so a shut seam isn't read as interpenetration
    this.cpu.enableCollision();

    // frame the guided fold's goal (or the sheet) by its box, so narrow models fill the view
    // near/far and settle threshold use the sheet-and-goal extent so the flat sheet isn't clipped
    const { centre, span, reachSpan } = foldFrame(scene.model);
    const { x: cx, y: cy, z: cz } = centre;
    // fit the largest box dimension, reach = 1.2 × span
    const reach = span * 1.2;
    const depthReach = reachSpan * 1.2;
    this.settleEps = depthReach * SETTLE_REL;
    this.camera.near = Math.max(0.02, depthReach * 0.04);
    this.camera.far = depthReach * 12;
    this.camera.position.set(cx + reach, cy - reach, cz + reach * 0.85);
    this.camera.updateProjectionMatrix();
    this.controls.target.set(cx, cy, cz);
    this.controls.update();
    this.follow.resume(); // a freshly loaded pattern is followed again
  }

  /** Subscribe to fold status: mean tensile strain and whether the guide still holds */
  setStatusListener(fn: (s: { stretch: number; held: boolean; drive: FoldDrive; error?: string }) => void): void {
    this.onStatus = fn;
    this.lastReported = -1;
  }

  /** Active solver backend, for status display. */
  backend(): "gpu" | "cpu" | "none" {
    return this.cpu ? "cpu" : "none";
  }

  /** Fast-forward a guided fold to the target in one time-boxed burst, for rebuilds mid-fold */
  warmToTarget(): void {
    if (!this.fold || !this.runner) return;
    this.runner.warmToTarget();
    this.syncShellDisplay();
    this.flushGeometry();
    this.prevPos = this.fold.model.position.slice();
  }

  setProgressListener(fn: (applied: number) => void): void {
    this.onProgress = fn;
    this.lastProgress = -1;
  }

  /** See SimView.hurryToTarget. Runs the runner's own frames, only fewer are drawn (#38) */
  hurryToTarget({ draw }: { draw: boolean }): void {
    if (!this.runner?.toGoal || this.targetFold < FOLD_REACHED_EPS || this.runner.settled()) return;
    this.hurry = { draw };
    if (!draw) this.group.visible = false; // nothing of the way there, not even the flat sheet
  }

  private endHurry(): void {
    this.hurry = null;
    this.group.visible = true;
  }

  setFoldPercent(p: number): void {
    this.endHurry(); // the user has the slider: from here the fold goes at its own pace
    this.targetFold = Math.min(1, Math.max(0, p));
    this.runner?.setTarget(this.targetFold);
    this.frozen = false; // scrubbing wakes a frozen fold
    this.settledFrames = 0;
    this.framesAtTarget = 0;
    this.prevPos = this.fold?.model.position.slice() ?? null; // restart the settle test from here
  }

  getFoldPercent(): number {
    return this.targetFold;
  }

  /** Fold applied at this moment, lags the slider while easing */
  private get foldPercent(): number {
    return this.runner?.foldPercent ?? 0;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    requestAnimationFrame(this.loop);
  }

  stop(): void {
    this.running = false;
  }

  dispose(): void {
    this.stop();
    this.disposeGeo();
    this.controls.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  resize(w: number, h: number): void {
    this.renderer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.followPose(true);
  }

  /** Double-click: re-centre on the current pose and resume following. */
  private readonly onDoubleClick = (): void => {
    this.follow.resume();
    this.followPose(true);
  };

  /** Move target and camera by the same delta towards the current pose centre (pan only). */
  private followPose(snap: boolean): void {
    if (!this.fold) return;
    const m = this.fold.model;
    if (this.follow.step(m.position, m.numNodes, this.controls.target, this.camera.position, snap)) this.controls.update();
  }

  private advance(): void {
    if (!this.fold || this.frozen || !this.runner) return; // frozen: hold the pose, orbit only
    let arrivedUnseen = false;
    try {
      if (this.hurry) {
        const { draw } = this.hurry;
        this.runner.warmToTarget(undefined, draw ? HURRY_FRAME_MS : WARM_BUDGET_MS);
        if (this.runner.settled()) {
          this.endHurry();
          arrivedUnseen = !draw;
        } else if (!draw) return; // still on the way, and none of it is drawn
      } else {
        this.runner.frame();
      }
    } catch (err) {
      // solver threw: hold the last pose and report it. Scrubbing the fold retries
      this.endHurry();
      this.frozen = true;
      this.onStatus?.({
        stretch: meanTensileStrain(this.fold.model),
        held: false,
        drive: this.fold.model.foldDrive ?? "chord",
        error: (err as Error).message ?? String(err),
      });
      return;
    }
    this.flushGeometry();
    this.reportStatus();
    this.reportProgress();
    this.maybeFreeze();
    // cheap follow while folding, full settle on freeze. An unseen arrival snaps too
    this.followPose(this.frozen || arrivedUnseen);
  }

  private reportProgress(): void {
    const applied = this.foldPercent;
    if (!this.onProgress || applied === this.lastProgress) return;
    this.lastProgress = applied;
    this.onProgress(applied);
  }

  private reportStatus(): void {
    if (!this.onStatus || !this.fold) return;
    const stretch = meanTensileStrain(this.fold.model);
    const held = !(this.runner?.guideReleased() ?? true);
    // report held changes too, the guide lets go after the stretch has stopped moving
    if (held === this.lastHeld && Math.abs(stretch - this.lastReported) < 1e-4 && this.lastReported >= 0) return;
    this.lastReported = stretch;
    this.lastHeld = held;
    this.onStatus({ stretch, held, drive: this.fold.model.foldDrive ?? "chord" });
  }

  /** Freeze once at the target and still for SETTLE_FRAMES frames, or at the hard cap */
  private maybeFreeze(): void {
    const pos = this.fold!.model.position;
    let moved = Infinity;
    if (this.prevPos && this.prevPos.length === pos.length) {
      moved = 0;
      for (let i = 0; i < pos.length; i++) {
        const d = Math.abs(pos[i] - this.prevPos[i]);
        if (d > moved) moved = d;
      }
      this.prevPos.set(pos);
    } else {
      this.prevPos = pos.slice();
    }

    const atTarget = this.runner?.settled() ?? false;
    if (!atTarget) {
      this.framesAtTarget = 0;
      this.settledFrames = 0;
      return;
    }
    this.framesAtTarget++;
    if (moved < this.settleEps) this.settledFrames++;
    else this.settledFrames = 0;

    if (this.settledFrames >= SETTLE_FRAMES || this.framesAtTarget >= MAX_SETTLE_FRAMES) {
      this.fold!.model.velocity.fill(0); // hold the pose dead still (CPU; GPU just stops stepping)
      this.frozen = true;
    }
  }

  /** Electronics layer on the folded model. Barycentric corners make it follow the fold */
  setOverlay(meshes: AnchoredMesh[]): void {
    this.disposeOverlay();
    this.overlaySpec = meshes;
    if (!meshes.length || !this.fold) return;
    for (const m of meshes) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(m.tris.length * 3), 3));
      const mesh = new THREE.Mesh(
        geo,
        new THREE.MeshBasicMaterial({
          color: OVERLAY_COLOURS[m.kind] ?? NET_COLOUR,
          // unlit, no depth test: a surface layer flickers if shaded or depth-fought
          depthTest: false,
          transparent: true,
          opacity: m.kind === "pwr" || m.kind === "gnd" ? 0.85 : 1,
          side: THREE.DoubleSide,
        }),
      );
      // copper behind the components, polarity marks on top of both
      mesh.renderOrder = m.kind === "pwr" || m.kind === "gnd" ? 3 : m.kind === "mark" ? 5 : 4;
      mesh.visible = this.overlayVisible;
      this.overlayMeshes.push(mesh);
      this.group.add(mesh);
    }
    this.updateOverlay();
  }

  /** Show or hide the electronics layer, kept so toggling back is instant */
  setOverlayVisible(visible: boolean): void {
    const wasHidden = !this.overlayVisible;
    this.overlayVisible = visible;
    for (const mesh of this.overlayMeshes) mesh.visible = visible;
    // not repositioned while hidden, so update it on the way back
    if (visible && wasHidden) this.updateOverlay();
  }

  /** Recompute where the layer is, from the live folded corners. */
  private updateOverlay(): void {
    if (!this.fold || !this.overlaySpec.length || !this.overlayVisible) return;
    const p = this.fold.model.position;
    this.overlaySpec.forEach((m, i) => {
      const mesh = this.overlayMeshes[i];
      if (!mesh) return;
      const attr = mesh.geometry.getAttribute("position") as THREE.BufferAttribute;
      m.tris.forEach((pt, k) => {
        const [a, b, c] = pt.tri;
        const [wa, wb, wc] = pt.bary;
        attr.setXYZ(
          k,
          p[a * 3]! * wa + p[b * 3]! * wb + p[c * 3]! * wc,
          p[a * 3 + 1]! * wa + p[b * 3 + 1]! * wb + p[c * 3 + 1]! * wc,
          p[a * 3 + 2]! * wa + p[b * 3 + 2]! * wb + p[c * 3 + 2]! * wc,
        );
      });
      attr.needsUpdate = true;
      mesh.geometry.computeBoundingSphere();
    });
  }

  private disposeOverlay(): void {
    for (const mesh of this.overlayMeshes) {
      this.group.remove(mesh);
      mesh.geometry.dispose();
      (mesh.material as THREE.Material).dispose();
    }
    this.overlayMeshes = [];
    this.overlaySpec = [];
  }

  private flushGeometry(): void {
    this.syncShellDisplay();
    if (this.posAttr) this.posAttr.needsUpdate = true;
    this.geo?.computeVertexNormals();
    if (this.molMesh?.visible) this.molGeo?.computeVertexNormals();
    if (this.material === "printed") this.updatePrintedTiles();
    this.updateOverlay();
  }

  /** Printed tile layer: one prism per face, inset at cut edges, rebuilt from folded positions */
  private buildPrintedTiles(net: FoldNet): void {
    if (!this.fold) return;
    // thickness from the flat pattern, as applyPrintedClosure uses, so a mid-fold rebuild keeps it
    const pos = this.fold.model.rest;
    let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < pos.length; i += 3) {
      minX = Math.min(minX, pos[i]); maxX = Math.max(maxX, pos[i]);
      minY = Math.min(minY, pos[i + 1]); maxY = Math.max(maxY, pos[i + 1]);
      minZ = Math.min(minZ, pos[i + 2]); maxZ = Math.max(maxZ, pos[i + 2]);
    }
    const diag = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) || 1;
    // tiles extrude to the +normal side, the cloth mesh stays on the hinge plane
    this.tileT = diag * TILE_THICK_FRAC;
    if (this.thickMesh) { // drop the old tile mesh before rebuilding this layer
      this.group.remove(this.thickMesh);
      this.thickGeo?.dispose();
      (this.thickMesh.material as THREE.Material).dispose();
      this.thickMesh = null;
    }

    const ff = net.faces.flat();
    const nFaces = ff.length / 3;
    const r = this.fold.model.rest;
    // extrude every tile to one side of the mean normal so mixed winding can't flip some
    const edgeFaces = new Map<string, number>();
    net.faces.forEach((f) => {
      for (let k = 0; k < f.length; k++) {
        const key = f[k] < f[(k + 1) % f.length] ? `${f[k]}_${f[(k + 1) % f.length]}` : `${f[(k + 1) % f.length]}_${f[k]}`;
        edgeFaces.set(key, (edgeFaces.get(key) ?? 0) + 1);
      }
    });
    const assign = new Map<string, string>();
    for (const e of net.edges) assign.set(e.a < e.b ? `${e.a}_${e.b}` : `${e.b}_${e.a}`, e.assignment);
    // pinch only at M/V hinges and C cuts. F edges are diagonals inside one polygon and stay merged
    const isPinch = (u: number, w: number): boolean => {
      const key = u < w ? `${u}_${w}` : `${w}_${u}`;
      const a = assign.get(key);
      if (a === "F") return false; // flat facet (triangulation interior) → keep tiles merged, no fold here
      // FKLD "C" also marks a closed shape's silhouette cut. Only an edge with two faces is a joint
      // pinching a lone rim would scallop the outline the SVG export cuts straight
      return (edgeFaces.get(key) ?? 0) >= 2; // interior fold (M/V) or a true slit → hinge between tiles
    };
    // one extrude side per face against the mean normal, sub-tiles inherit their parent's
    let mx = 0, my = 0, mz = 0;
    const nrm: number[][] = [];
    const facePinch: boolean[][] = [];
    for (let f = 0; f < ff.length; f += 3) {
      const ia = ff[f], ib = ff[f + 1], ic = ff[f + 2], a = ia * 3, b = ib * 3, c = ic * 3;
      const nx = (r[b + 1] - r[a + 1]) * (r[c + 2] - r[a + 2]) - (r[b + 2] - r[a + 2]) * (r[c + 1] - r[a + 1]);
      const ny = (r[b + 2] - r[a + 2]) * (r[c] - r[a]) - (r[b] - r[a]) * (r[c + 2] - r[a + 2]);
      const nz = (r[b] - r[a]) * (r[c + 1] - r[a + 1]) - (r[b + 1] - r[a + 1]) * (r[c] - r[a]);
      nrm.push([nx, ny, nz]); mx += nx; my += ny; mz += nz;
      facePinch.push([isPinch(ia, ib), isPinch(ib, ic), isPinch(ic, ia)]); // edges AB, BC, CA
    }
    const faceSign = new Float32Array(nFaces);
    for (let i = 0; i < nrm.length; i++) {
      faceSign[i] = nrm[i][0] * mx + nrm[i][1] * my + nrm[i][2] * mz >= 0 ? 1 : -1;
    }

    // Detail slider: at 0 each face is one tile, higher splits hard-folding faces via planSubTiles
    // the split is coplanar and adds no crease to the solver
    const { depths, tiles } = planSubTiles(faceFoldScores(this.fold.model, nFaces), facePinch, this.tileDetail);
    // closure limit depends on the split and Gap: finer tiles have narrower gaps and close sooner
    applyPrintedClosure(this.fold.model, { gapFrac: this.tileInset, thickFrac: TILE_THICK_FRAC, subdivDepths: depths });
    this.tileFaces = [];
    this.tileBary = new Float32Array(tiles.length * 9);
    this.tileEdgePinch = [];
    this.tileSign = new Float32Array(tiles.length);
    tiles.forEach((tile, i) => {
      const f = tile.face * 3;
      this.tileFaces!.push(ff[f], ff[f + 1], ff[f + 2]);
      for (let k = 0; k < 3; k++) this.tileBary!.set(tile.bary[k], i * 9 + k * 3);
      this.tileEdgePinch!.push(tile.pinch);
      this.tileSign![i] = faceSign[tile.face];
    });

    // Each tile is a 6-gon prism (3 corners + 3 edge midpoints): top fan (6 tris) + 6 side quads (12).
    this.thickPos = new Float32Array(tiles.length * 18 * 3 * 3);
    this.thickGeo = new THREE.BufferGeometry();
    this.thickAttr = new THREE.BufferAttribute(this.thickPos, 3);
    this.thickAttr.setUsage(THREE.DynamicDrawUsage);
    this.thickGeo.setAttribute("position", this.thickAttr);
    const mat = new THREE.MeshStandardMaterial({
      color: COLOR_TILE,
      side: THREE.DoubleSide,
      flatShading: true,
      metalness: 0.0,
      roughness: 0.6,
    });
    this.thickMesh = new THREE.Mesh(this.thickGeo, mat);
    this.group.add(this.thickMesh);
    this.updatePrintedTiles();
  }

  /** Set the fold-adaptive detail level (shared with the export) and rebuild the printed tiles. */
  setTileDetail(level: number): void {
    const v = Math.max(0, Math.floor(level));
    if (v === this.tileDetail) return;
    this.tileDetail = v;
    this.rebuildTiles();
  }

  /** Set the inter-tile gap (shrink-toward-centroid fraction, shared with the export) and rebuild. */
  setTileGap(frac: number): void {
    const v = Math.min(MAX_TILE_GAP, Math.max(MIN_TILE_GAP, frac));
    if (v === this.tileInset) return;
    this.tileInset = v;
    this.rebuildTiles();
  }

  /** Re-lay printed tiles after a Detail or Gap change and wake the fold to settle on the new limit */
  private rebuildTiles(): void {
    if (this.material !== "printed" || !this.net) return;
    this.buildPrintedTiles(this.net);
    this.frozen = false;
    this.settledFrames = 0;
    this.framesAtTarget = 0;
    this.prevPos = this.fold?.model.position.slice() ?? null;
  }

  /** Refill the printed tile buffer: each tri a 6-gon prism, midpoints pinched, corners full */
  private updatePrintedTiles(): void {
    const faces = this.tileFaces, bary = this.tileBary, pinchFlags = this.tileEdgePinch, out = this.thickPos;
    if (!faces || !bary || !pinchFlags || !out || !this.fold) return;
    const p = this.fold.model.position;
    const t = this.tileT, inset = this.tileInset, sign = this.tileSign;
    type V = [number, number, number];
    let o = 0;
    const push = (v: V): void => { out[o++] = v[0]; out[o++] = v[1]; out[o++] = v[2]; };
    for (let f = 0, fi = 0; f < faces.length; f += 3, fi++) {
      // corners are barycentric over the parent face's folded vertices, so sub-tiles stay in its plane
      const i0 = faces[f] * 3, i1 = faces[f + 1] * 3, i2 = faces[f + 2] * 3, w = fi * 9;
      const corner = (k: number): V => {
        const wa = bary[w + k * 3], wb = bary[w + k * 3 + 1], wc = bary[w + k * 3 + 2];
        return [
          p[i0] * wa + p[i1] * wb + p[i2] * wc,
          p[i0 + 1] * wa + p[i1 + 1] * wb + p[i2 + 1] * wc,
          p[i0 + 2] * wa + p[i1 + 2] * wb + p[i2 + 2] * wc,
        ];
      };
      const A = corner(0), B = corner(1), C = corner(2);
      const ux = B[0] - A[0], uy = B[1] - A[1], uz = B[2] - A[2];
      const vx = C[0] - A[0], vy = C[1] - A[1], vz = C[2] - A[2];
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const nl = Math.hypot(nx, ny, nz) || 1, s = sign ? sign[fi] : 1;
      nx = (nx / nl) * s; ny = (ny / nl) * s; nz = (nz / nl) * s;
      const Gx = (A[0] + B[0] + C[0]) / 3, Gy = (A[1] + B[1] + C[1]) / 3, Gz = (A[2] + B[2] + C[2]) / 3;
      const pinch = pinchFlags[fi]; // [AB, BC, CA]
      // pinch distance from the tile's inradius, scaled by Gap
      const peri = Math.hypot(ux, uy, uz) + Math.hypot(C[0] - B[0], C[1] - B[1], C[2] - B[2]) + Math.hypot(A[0] - C[0], A[1] - C[1], A[2] - C[2]) || 1;
      const d = inset * (nl / peri) * 2; // inradius = 2·area/peri = nl/peri
      // push the edge midpoint toward the centroid by d to open the gap
      const mid = (P: V, Q: V, doPinch: boolean): V => {
        const mx = (P[0] + Q[0]) / 2, my = (P[1] + Q[1]) / 2, mz = (P[2] + Q[2]) / 2;
        if (!doPinch) return [mx, my, mz];
        const ex = Q[0] - P[0], ey = Q[1] - P[1], ez = Q[2] - P[2];
        let px = ny * ez - nz * ey, py = nz * ex - nx * ez, pz = nx * ey - ny * ex; // in-plane ⟂ to the edge
        const pl = Math.hypot(px, py, pz) || 1; px /= pl; py /= pl; pz /= pl;
        if (px * (Gx - mx) + py * (Gy - my) + pz * (Gz - mz) < 0) { px = -px; py = -py; pz = -pz; } // inward
        return [mx + px * d, my + py * d, mz + pz * d];
      };
      // CCW ring of corners and midpoints, corners full, mids pinched
      const ring: V[] = [A, mid(A, B, pinch[0]), B, mid(B, C, pinch[1]), C, mid(C, A, pinch[2])];
      const top = (v: V): V => [v[0] + nx * t, v[1] + ny * t, v[2] + nz * t];
      const tops = ring.map(top);
      const gT: V = [Gx + nx * t, Gy + ny * t, Gz + nz * t];
      for (let e = 0; e < 6; e++) { const j = (e + 1) % 6; push(gT); push(tops[e]); push(tops[j]); } // top fan
      for (let e = 0; e < 6; e++) { // side walls, the open bottom is hidden by the cloth backing
        const j = (e + 1) % 6;
        push(ring[e]); push(ring[j]); push(tops[j]);
        push(ring[e]); push(tops[j]); push(tops[e]);
      }
    }
    this.thickAttr!.needsUpdate = true;
    this.thickGeo!.computeVertexNormals();
  }

  /** Pyramid presets: full mesh below full fold, lateral shell only at full fold */
  private syncShellDisplay(): void {
    if (!this.shellCapable || !this.fold) return;
    const wantShell = this.foldPercent >= 1 - FOLD_REACHED_EPS;
    if (wantShell !== this.shellDisplayed) {
      this.shellDisplayed = wantShell;
      if (this.molMesh) this.molMesh.visible = !wantShell;
      if (this.faceMat) {
        this.faceMat.side = wantShell ? THREE.FrontSide : THREE.DoubleSide;
        this.faceMat.needsUpdate = true;
      }
      for (const line of this.creaseLines) line.visible = !wantShell;
    }
    if (wantShell) snapTipsToMean(this.fold.model.position, this.fold.net.tips);
  }

  private loop(): void {
    if (!this.running) return;
    this.advance();
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
    requestAnimationFrame(this.loop);
  }

  private disposeGeo(): void {
    this.group.clear();
    this.geo?.dispose();
    this.geo = null;
    this.molGeo?.dispose();
    this.molGeo = null;
    this.molMesh = null;
    this.posAttr = null;
    this.thickGeo?.dispose();
    this.thickGeo = null;
    this.thickPos = null;
    this.tileBary = null;
    this.thickAttr = null;
    this.thickMesh = null;
    this.tileFaces = null;
    this.tileEdgePinch = null;
    this.cpu = null;
    this.faceMat = null;
    this.creaseLines = [];
    this.shellCapable = false;
    this.shellDisplayed = false;
  }
}

/** AKDE uniform pyramid: N lateral tris + 6N molecule tris = 7N faces. */
/** Per-face score for the tile split: sharpest designTheta on its creases, seam hinges excluded */
function faceFoldScores(model: BarHingeModel, faceCount: number): number[] {
  const scores = new Array<number>(faceCount).fill(0);
  const c = model.creases;
  const theta = c.designTheta ?? c.targetTheta;
  const scored = c.count - (model.seamCreases ?? 0);
  for (let i = 0; i < scored; i++) {
    const t = Math.abs(theta[i]);
    const f1 = c.face1[i], f2 = c.face2[i];
    if (f1 >= 0 && f1 < faceCount) scores[f1] = Math.max(scores[f1], t);
    if (f2 >= 0 && f2 < faceCount) scores[f2] = Math.max(scores[f2], t);
  }
  return scores;
}

function isUniformPyramidShell(net: FoldNet): boolean {
  const N = net.meta.N;
  return N > 0 && net.faces.length === 7 * N;
}

/** The N lateral shell triangles (faces[7k] of each molecule group). */
function lateralFaceIndices(net: FoldNet): number[] {
  const out: number[] = [];
  for (let k = 0; k < net.meta.N; k++) out.push(...net.faces[7 * k]);
  return out;
}

/** The 6N molecule triangles (everything but the laterals). */
function moleculeFaceIndices(net: FoldNet): number[] {
  const out: number[] = [];
  for (let f = 0; f < net.faces.length; f++) {
    if (f % 7 !== 0) out.push(...net.faces[f]);
  }
  return out;
}

function creaseIndices(net: FoldNet): Record<string, number[]> {
  const byKind: Record<string, number[]> = { M: [], V: [], B: [], C: [] };
  for (const e of net.edges) {
    if (e.assignment === "F") continue;
    byKind[e.assignment]?.push(e.a, e.b);
  }
  return byKind;
}

function snapTipsToMean(pos: Float32Array, tips: number[]): void {
  if (tips.length === 0) return;
  let x = 0, y = 0, z = 0;
  for (const i of tips) {
    x += pos[3 * i];
    y += pos[3 * i + 1];
    z += pos[3 * i + 2];
  }
  const n = tips.length;
  x /= n;
  y /= n;
  z /= n;
  for (const i of tips) {
    pos[3 * i] = x;
    pos[3 * i + 1] = y;
    pos[3 * i + 2] = z;
  }
}
