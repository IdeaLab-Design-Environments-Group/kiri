import type { BarHingeModel } from "./model.js";
import type { FoldSolver } from "./solver.js";
import { kineticDamp, removeRigidBodyMotion } from "./stabilize.js";

/**
 * Per-frame fold cadence, separate from the viewport so tests drive the same loop.
 * Ramping faster than the mesh relaxes sends creases into the wrong branch.
 */

/**
 * Guided cadence: fraction of the remaining fold applied per frame.
 * Per frame, so tied to solver.dt: raising a stiffness shrinks dt and speeds the ramp. Re-check folds.
 */
const FOLD_EASE = 0.05;
/** End a frame early once a node moves this fraction of the span, so the guide-release snap is drawn. */
const FAST_MOTION = 0.01;
/**
 * The same cap while the fold is still travelling to the target, for a model whose guide is kinematic.
 *
 * `FAST_MOTION` binds on almost every frame of a ramp, so it, not the ease, set how fast the fold followed the
 * slider: on house the fold trailed a steady drag by 60% of the whole fold. Raising it does not change a single
 * solver step, only how many run before a frame is drawn, and a kinematic guide carries the sheet along a path,
 * so how quickly the path is walked does not change which pose it arrives at. Measured on every bundled example
 * that has one: settled pose within 0.04% of a span of the old cadence, and the fold trails a steady drag by
 * about half as much (house 60% of the fold behind, now 22%; clock-case 72%, now 42%).
 *
 * Not higher, because the price is paid per frame: more of the 80 steps run before each draw. At 4% the lag
 * falls to its floor (21%, set by the ease) but a frame on puffin or teapot-body averages 10-13 ms against
 * 3-4 ms, which is most of a 60fps frame. At 2% the same frames average 6-7 ms.
 *
 * Not for a `chord` guide (akde-decagon-pyramid, akde-hex, bistable-star-tiling): the same change moved the
 * AKDE ones to a different settled pose, 4% to 44% of a span, which is the wrong-branch failure the header
 * describes. They keep {@link FAST_MOTION} throughout. Raising the EASE instead, which is what "close big gaps
 * faster" amounts to, moved even kinematic poses (bat-wing-left, 5%), so the ease is left alone too.
 */
const RAMP_MOTION = 0.02;
/** Steps between motion checks within a frame. */
const CHUNK = 1;
/** Guided cadence: solver steps per frame, all at that frame's foldPercent. */
const GUIDED_STEPS_PER_FRAME = 80;
/** Free cadence: solver steps per frame. */
const STEPS_PER_FRAME = 40;
/** Free cadence: fraction of the remaining fold applied per STEP. */
const FREE_PER_STEP_EASE = 0.014;
/** Guide release rate once the fold reaches its target (about 1 s at 60fps). */
const GUIDE_RELEASE_PER_FRAME = 1 / 60;
/** |targetFold − foldPercent| below this counts as "at the target fold". */
export const FOLD_REACHED_EPS = 1e-3;
/** Max time a warmToTarget burst may block the main thread, in ms. */
export const WARM_BUDGET_MS = 120;

/** Drives one fold scene's solver over time. Owns `foldPercent`; the view owns everything visual. */
export class FoldRunner {
  /** Fold applied right now, eased toward target. */
  foldPercent = 0;
  private target = 0;
  private prevKE = Infinity;
  /** Scratch copy of the pose at the start of a frame, for measuring how far it moved. */
  private before: Float32Array | null = null;
  /** Share of a full frame the last frame stepped, the guide fades by the same share. */
  private releaseShare = 1;
  /** Largest extent of the model, for reading node motion as a fraction of it. */
  private readonly span: number;
  /** Driven to a declared shape (pinned or guided): quasi-static ease and quench at target. */
  readonly toGoal: boolean;
  /** Nothing pinned or holding placement: remove rigid-body motion each step. */
  readonly unpinned: boolean;
  /** There is a soft guide, so there is something to let go of at the end. */
  readonly guideHeld: boolean;
  /** The per-frame node-motion cap while travelling to the target, as a fraction of the span. */
  readonly rampMotion: number;

  constructor(
    private readonly model: BarHingeModel,
    private readonly solver: FoldSolver,
  ) {
    let pinned = false;
    for (let i = 0; i < model.fixed.length; i++) {
      if (model.fixed[i]) {
        pinned = true;
        break;
      }
    }
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = 0; i < 3 * model.numNodes; i++) {
      if (model.rest[i] < lo) lo = model.rest[i];
      if (model.rest[i] > hi) hi = model.rest[i];
    }
    this.span = hi > lo ? hi - lo : 1;
    this.guideHeld = model.softDriven === true && model.guideWeight !== undefined;
    this.toGoal = pinned || this.guideHeld;
    // a kinematic guide holds a specific pose, so re-centring would drag the model
    this.unpinned = !pinned && model.foldDrive !== "kinematic";
    if (this.guideHeld) model.guideWeight = 1;
    this.rampMotion = model.foldDrive === "kinematic" ? RAMP_MOTION : FAST_MOTION;
  }

  /** Set the fold fraction from the slider. Restarts the guide. */
  setTarget(p: number): void {
    this.target = Math.min(1, Math.max(0, p));
    this.prevKE = Infinity;
    if (this.guideHeld) this.model.guideWeight = 1;
  }

  getTarget(): number {
    return this.target;
  }

  /** True once `foldPercent` has arrived at the target (the guide may still be letting go). */
  atTarget(): boolean {
    return Math.abs(this.target - this.foldPercent) < FOLD_REACHED_EPS;
  }

  /** True once the guide has fully let go, or if there was none. */
  guideReleased(): boolean {
    return !this.guideHeld || (this.model.guideWeight ?? 0) <= 0;
  }

  /** Done when at target and the guide is released. */
  settled(): boolean {
    return this.atTarget() && this.guideReleased();
  }

  /** Advance one frame: ease, step, stabilize, release the guide. Quench only at target. */
  frame(): void {
    const m = this.model;
    if (this.toGoal) {
      // cut frames short on fast motion, ease and release scale by the share run, so speed is unchanged
      const before = (this.before ??= new Float32Array(m.position.length));
      before.set(m.position);
      const rampBudget = this.rampMotion * this.span;
      const holdBudget = FAST_MOTION * this.span;
      let ran = 0;
      while (ran < GUIDED_STEPS_PER_FRAME) {
        const chunk = Math.min(CHUNK, GUIDED_STEPS_PER_FRAME - ran);
        const share = chunk / GUIDED_STEPS_PER_FRAME;
        this.foldPercent += (this.target - this.foldPercent) * FOLD_EASE * share;
        if (this.atTarget()) this.foldPercent = this.target;
        const at = this.foldPercent === this.target;
        this.solver.foldPercent = this.foldPercent;
        for (let i = 0; i < chunk; i++) {
          this.solver.step();
          if (this.unpinned) removeRigidBodyMotion(m);
          if (at) this.prevKE = kineticDamp(m, this.prevKE);
        }
        ran += chunk;
        // The tight cap once the fold has arrived: that is what spreads a release snap-through over many frames.
        if (this.maxNodeMove(before) > (this.atTarget() ? holdBudget : rampBudget)) break; // enough has happened to be worth drawing
      }
      this.releaseShare = ran / GUIDED_STEPS_PER_FRAME;
    } else {
      // free fold: no kinetic quench, it would trap an underconstrained sheet flat before it buckles up
      for (let i = 0; i < STEPS_PER_FRAME; i++) {
        this.foldPercent += (this.target - this.foldPercent) * FREE_PER_STEP_EASE;
        this.solver.foldPercent = this.foldPercent;
        this.solver.step();
        removeRigidBodyMotion(m);
      }
      if (this.atTarget()) this.foldPercent = this.target;
    }
    this.releaseGuide();
  }

  /** Fade the guide to zero over about a second once at target, so the pattern holds itself up. */
  private releaseGuide(): void {
    if (!this.guideHeld) return;
    if (!this.atTarget()) {
      this.model.guideWeight = 1; // still folding, or slider moved back
      return;
    }
    this.model.guideWeight = Math.max(0, (this.model.guideWeight ?? 1) - GUIDE_RELEASE_PER_FRAME * this.releaseShare);
  }

  /** How far the furthest node moved since `before`. */
  private maxNodeMove(before: Float32Array): number {
    const p = this.model.position;
    let worst = 0;
    for (let i = 0; i < this.model.numNodes; i++) {
      const d = Math.hypot(p[3 * i] - before[3 * i], p[3 * i + 1] - before[3 * i + 1], p[3 * i + 2] - before[3 * i + 2]);
      if (d > worst) worst = d;
    }
    return worst;
  }

  /** Run frames to the target without drawing, time-boxed, the animation loop does the rest. */
  warmToTarget(maxFrames = 2000, budgetMs = WARM_BUDGET_MS): void {
    if (!this.toGoal || this.target < FOLD_REACHED_EPS) return; // a free fold has to be watched
    const until = Date.now() + Math.max(0, budgetMs);
    for (let i = 0; i < maxFrames && !this.settled(); i++) {
      this.frame();
      if (Date.now() >= until) break;
    }
  }
}
