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

/** Drives one fold scene's solver over time. Owns `foldPercent`; the view owns everything visual. */
export class FoldRunner {
  /** Fold applied right now, eased toward target. */
  foldPercent = 0;
  private target = 0;
  private prevKE = Infinity;
  /** Driven to a declared shape (pinned or guided): quasi-static ease and quench at target. */
  readonly toGoal: boolean;
  /** Nothing pinned: remove rigid-body motion each step. */
  readonly unpinned: boolean;
  /** There is a soft guide, so there is something to let go of at the end. */
  readonly guideHeld: boolean;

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
    this.guideHeld = model.softDriven === true && model.guideWeight !== undefined;
    this.toGoal = pinned || this.guideHeld;
    this.unpinned = !pinned;
    if (this.guideHeld) model.guideWeight = 1;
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
      this.foldPercent += (this.target - this.foldPercent) * FOLD_EASE;
      if (this.atTarget()) this.foldPercent = this.target;
      const at = this.foldPercent === this.target;
      this.solver.foldPercent = this.foldPercent;
      for (let i = 0; i < GUIDED_STEPS_PER_FRAME; i++) {
        this.solver.step();
        if (this.unpinned) removeRigidBodyMotion(m);
        if (at) this.prevKE = kineticDamp(m, this.prevKE);
      }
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
    this.model.guideWeight = Math.max(0, (this.model.guideWeight ?? 1) - GUIDE_RELEASE_PER_FRAME);
  }

  /** Run frames to the target without drawing, via frame(), for a modal opened mid-fold. */
  warmToTarget(maxFrames = 2000): void {
    if (!this.toGoal || this.target < FOLD_REACHED_EPS) return; // a free fold has to be watched
    for (let i = 0; i < maxFrames && !this.settled(); i++) this.frame();
  }
}
