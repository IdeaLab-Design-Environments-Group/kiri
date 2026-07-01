import type { KirigamiDerived, KirigamiInputs, KirigamiState } from "./types.js";

const TAU = 2 * Math.PI;

/** Base circumradius R = L / (2 sin(π/N)) (mm). */
export function computeR(N: number, L: number): number {
  return L / (2 * Math.sin(Math.PI / N));
}

/** Slant edge s = √(R² + H²) (mm). */
export function computeS(R: number, H: number): number {
  return Math.sqrt(R * R + H * H);
}

/** Apex elevation ψ = atan(H/R) (rad). */
export function computePsi(H: number, R: number): number {
  return Math.atan2(H, R);
}

/** Rise ratio κ = H/R (dimensionless). */
export function computeKappa(H: number, R: number): number {
  return R !== 0 ? H / R : NaN;
}

/** Face angle at 3D pyramid apex η = 2 arcsin(R sin(π/N) / s) (rad). */
export function computeEta(R: number, s: number, N: number): number {
  if (!(s > 0 && R > 0)) return 0;
  const arg = Math.min(1, (R * Math.sin(Math.PI / N)) / s);
  return 2 * Math.asin(arg);
}

/** Discrete angle defect at apex δ_apex = 2π − Nη (rad). */
export function computeDeltaApex(N: number, eta: number): number {
  return TAU - N * eta;
}

/** Uniform molecule angle θ = δ_apex / N (rad). */
export function computeTheta(deltaApex: number, N: number): number {
  return deltaApex / N;
}

/** Closure step τ = 2π/N (rad). */
export function computeTau(N: number): number {
  return TAU / N;
}

/** Molecule width w = 2 s sin(θ/2) (mm), outer chord of the wedge at slant radius s */
export function computeW(s: number, theta: number): number {
  return 2 * s * Math.sin(theta / 2);
}

/** Major-cut radius r_apex = T / sin(θ/2) (mm), where the fold pinch equals T. Clamped to [0, 0.4·s] */
export function computeRApex(theta: number, T: number, s: number): number {
  if (!(T > 0) || !(theta > 0)) return 0;
  const physical = T / Math.sin(theta / 2);
  const maxVisual = 0.4 * s;
  return Math.min(physical, maxVisual);
}

/**
 * Molecule end leg D(i,j) = 2·s·tan(θ/2) = w / cos(θ/2) (mm), DETC Figure 2.
 * θ→0 gives 0, θ→π diverges, and D ≥ w.
 */
export function computeMoleculeEndLeg(s: number, theta: number): number {
  if (!(s > 0) || !(theta > 0) || theta >= Math.PI) return 0;
  return 2 * s * Math.tan(theta / 2);
}

/**
 * Fold clearance d = T·tan(γ/2) (mm), tuck relief at the rim end of the valley crease.
 * Shrinks with H (DETC Fig. 4) but stays short of the crease, see computeFoldReach.
 */
export function computeFoldClearance(gamma: number, T: number): number {
  const half = gamma / 2;
  if (!(T > 0) || half <= 1e-9 || half >= Math.PI / 2 - 1e-9) return 0;
  return T * Math.tan(half);
}

/** Minor cut ℓ = hypot(w/2, rApex): w/2 reaches the valley crease, rApex sets how far past it */
export function computeFoldReach(rApex: number, w: number): number {
  const d = Math.max(0, rApex);
  return w > 0 ? Math.hypot(w / 2, d) : d;
}

interface Vec3 {
  x: number;
  y: number;
  z: number;
}

function sub3(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

function cross3(a: Vec3, b: Vec3): Vec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}

function len3(v: Vec3): number {
  return Math.hypot(v.x, v.y, v.z);
}

/** Interior dihedral γ (rad) between adjacent lateral faces along the apex to base ridge */
export function computeDihedralGamma(R: number, H: number, N: number): number {
  if (!(R > 0 && H > 0 && N >= 3)) {
    return Math.PI;
  }
  const step = TAU / N;
  const phi = -Math.PI / 2;
  const baseVert = (angle: number): Vec3 => ({
    x: R * Math.cos(angle),
    y: R * Math.sin(angle),
    z: 0,
  });
  const bi = baseVert(phi);
  const bPrev = baseVert(phi - step);
  const bNext = baseVert(phi + step);
  const apex: Vec3 = { x: 0, y: 0, z: H };

  const n1 = cross3(sub3(bPrev, bi), sub3(apex, bi));
  const n2 = cross3(sub3(apex, bi), sub3(bNext, bi));
  const l1 = len3(n1);
  const l2 = len3(n2);
  if (l1 < 1e-12 || l2 < 1e-12) {
    return Math.PI;
  }
  const cosAngle =
    (n1.x * n2.x + n1.y * n2.y + n1.z * n2.z) / (l1 * l2);
  const betweenNormals = Math.acos(Math.max(-1, Math.min(1, cosAngle)));
  // Outward normals on a convex pyramid: interior dihedral γ = π − angle(n1, n2).
  return Math.PI - betweenNormals;
}

/**
 * Formula used by computeMinorCutLength. The papers give no closed form, so these are AKDE candidates.
 * Results differ by orders of magnitude and in cut count, so switching needs visual and test re-checks.
 */
export type MinorCutFormula =
  | "tuck-flap"
  | "lie-flat"
  | "fold-bound"
  | "strip-removal"
  | "end-leg"
  | "fold-clearance"
  | "fold-reach";
// fold-reach reaches the crease at every N/H and its penetration shrinks with H (Fig. 4)
export const MINOR_CUT_FORMULA: MinorCutFormula = "fold-reach";

/** Minor cut length (mm) per outer molecule corner, see MINOR_CUT_FORMULA. A depth for strip-removal */
export function computeMinorCutLength(
  gamma: number,
  w: number,
  T: number = 0,
  theta?: number,
  rApex?: number,
): number {
  if (MINOR_CUT_FORMULA === "fold-reach") {
    // reaches the crease, penetration is the major-cut radius
    const depth = rApex ?? (theta && theta > 0 ? T / Math.sin(theta / 2) : 0);
    return computeFoldReach(depth, w);
  }
  if (MINOR_CUT_FORMULA === "fold-clearance") {
    // ℓ = T·tan(γ/2): bare depth, shrinks with H but does not reach the crease.
    return computeFoldClearance(gamma, T);
  }
  if (MINOR_CUT_FORMULA === "end-leg") {
    // D(i,j) = w / cos(θ/2), falls back to w when θ is missing
    if (!(w > 0)) return 0;
    const half = (theta ?? 0) / 2;
    if (half <= 1e-9) return w;
    if (half >= Math.PI / 2 - 1e-9) return 0;
    return w / Math.cos(half);
  }
  if (
    MINOR_CUT_FORMULA === "lie-flat" ||
    MINOR_CUT_FORMULA === "strip-removal"
  ) {
    const half = gamma / 2;
    if (!(T > 0) || half <= 1e-9 || half >= Math.PI - 1e-9) {
      return 0;
    }
    return T / Math.sin(half);
  }
  if (MINOR_CUT_FORMULA === "fold-bound") {
    const half = gamma / 2;
    if (!(T > 0) || !(w > 0) || half <= 1e-9 || half >= Math.PI - 1e-9) {
      return 0;
    }
    const lieFlatDepth = T / Math.sin(half);
    return Math.hypot(w / 2, lieFlatDepth);
  }
  // tuck-flap: AKDE plan §6 formula
  const halfSupplement = (Math.PI - gamma) / 2;
  if (halfSupplement <= 1e-9 || w <= 0) {
    return 0;
  }
  return w * Math.tan(halfSupplement);
}

/** Dihedral γ from full model state (uses R, H, N). */
export function computeDihedralGammaFromState(state: KirigamiState): number {
  return computeDihedralGamma(state.R, state.H, state.inputs.edgeCount);
}

/** All derived scalars from N, L, vertical altitude H (mm), and material thickness T (mm). */
export function computeDerived(
  N: number,
  L: number,
  H: number,
  T: number,
): KirigamiDerived {
  const R = computeR(N, L);
  const s = computeS(R, H);
  const psi = computePsi(H, R);
  const kappa = computeKappa(H, R);
  const eta = computeEta(R, s, N);
  const deltaApex = computeDeltaApex(N, eta);
  const theta = computeTheta(deltaApex, N);
  const tau = computeTau(N);
  const w = computeW(s, theta);

  const gamma = computeDihedralGamma(R, H, N);
  const rApex = computeRApex(theta, T, s);
  const moleculeEndLeg = computeMoleculeEndLeg(s, theta);
  const minorCutLength = computeFoldReach(rApex, w);

  return {
    theta,
    w,
    R,
    H,
    s,
    psi,
    kappa,
    eta,
    deltaApex,
    tau,
    gamma,
    rApex,
    moleculeEndLeg,
    minorCutLength,
  };
}

/** Recompute pyramid geometry from user inputs. H = totalCurvature (vertical, mm). */
export function computeState(inputs: KirigamiInputs): KirigamiState {
  const {
    edgeCount: N,
    edgeLength: L,
    totalCurvature: H,
    materialThickness: T,
  } = inputs;
  if (!(H > 0)) {
    throw new Error("Apex height H (K_tot) must be greater than 0 mm");
  }
  return { inputs, ...computeDerived(N, L, H, T) };
}

/** Default inputs: N=6, L=100 mm, H = R = 100 mm (ψ = 45°, κ = 1), T = 1 mm (paper sheet). */
export function defaultInputs(): KirigamiInputs {
  const N = 6;
  const L = 100;
  const R = L / (2 * Math.sin(Math.PI / N));
  return {
    edgeCount: N,
    edgeLength: L,
    outerEdgeLength: L, // outer perimeter edge = base edge by default
    totalCurvature: R, // H = R → ψ = 45°, κ = 1
    materialThickness: 1,
  };
}
