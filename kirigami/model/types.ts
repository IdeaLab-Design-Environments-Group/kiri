/** User-facing inputs (all lengths in mm). */
export interface KirigamiInputs {
  /** Edge count N (dimensionless). */
  edgeCount: number;
  /** Base edge length L (mm). */
  edgeLength: number;
  /** Outer polygon edge length L_o (mm), defaults to edgeLength. Molecule chords take the remainder */
  outerEdgeLength?: number;
  /** Total curvature K_tot = vertical apex altitude H (mm), not slant s. */
  totalCurvature: number;
  /** Material thickness T (mm), sets the fold pinch radius (major cut size) */
  materialThickness: number;
}

/** Computed geometry and molecule parameters (angles in rad internally). */
export interface KirigamiDerived {
  /** Uniform edge-molecule angle θ (rad). */
  theta: number;
  /** Uniform edge-molecule width w (mm). */
  w: number;
  /** Base circumradius R (mm). */
  R: number;
  /** Vertical apex altitude H = K_tot (mm). */
  H: number;
  /** Slant edge apex → base vertex s = √(R² + H²) (mm). */
  s: number;
  /** Apex elevation angle ψ = atan(H/R) (rad). */
  psi: number;
  /** Rise ratio κ = H/R (dimensionless). */
  kappa: number;
  /** Face angle at 3D pyramid apex η (rad). */
  eta: number;
  /** Discrete angle defect at apex δ_apex = 2π − Nη (rad). */
  deltaApex: number;
  /** Closure step τ = 2π/N (rad). */
  tau: number;
  /** Dihedral γ between adjacent lateral faces at a base corner (rad). */
  gamma: number;
  /** Major-cut radius r_apex = T / sin(θ/2) (mm), clamped to ≤ 0.4·s for v1 visualization. */
  rApex: number;
  /** Molecule end leg D(i,j) = 2·s·tan(θ/2) = w / cos(θ/2) (mm), always ≥ w. See computeMoleculeEndLeg */
  moleculeEndLeg: number;
  /** fold-reach minor cut ℓ = hypot(w/2, rApex) (mm). Penetration past the crease shrinks with H */
  minorCutLength: number;
}

/** Full model state: inputs plus derived scalars (flat for view binding). */
export interface KirigamiState extends KirigamiDerived {
  inputs: KirigamiInputs;
}

export type ConstraintId = "C1" | "C2" | "C3" | "C4" | "C5" | "C6";

export interface ConstraintState {
  id: ConstraintId;
  label: string;
  satisfied: boolean;
  residual: number;
  message?: string;
}
