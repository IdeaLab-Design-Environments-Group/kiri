/**
 * Copper strain from folding: ε = (h/2 + t)·θ/w over a hinge of width w.
 * Tension (mountain) is charged against fatigueStrain, compression (valley) only via closureFraction.
 */

/** Sheet and copper properties, in mm and GPa */
export interface SheetSpec {
  /** Substrate thickness at the bending hinge */
  substrateMm: number;
  /** Copper foil thickness. Tape is typically 0.03 to 0.07mm of foil plus adhesive. */
  foilMm: number;
  /** Young's modulus of the substrate. */
  substrateGPa: number;
  /** Young's modulus of the copper foil. */
  foilGPa: number;
  /** Tensile strain where copper cracks under repeated folding. 1% is an order-of-magnitude figure. */
  fatigueStrain: number;
  /**
   * Tensile strain above which a crease can't carry copper at all, null to only price it.
   * Off by default since it refuses most mountains, see strain-limit.test.ts.
   */
  strainLimit: number | null;
  /**
   * How tape width is chosen. "roll" is always TAPE_MM. "area" picks the widest stocked roll
   * the tile size allows, see tapeMmForTile. Default "roll".
   */
  tapeChoice: "roll" | "area";
}

/** Printed kirigami sheet, substrateMm is the hinge bridge. Handbook moduli */
export const DEFAULT_SHEET: SheetSpec = {
  substrateMm: 0.4,
  foilMm: 0.035,
  substrateGPa: 3.5,
  foilGPa: 117,
  fatigueStrain: 0.01,
  // off by default, it would make LEDs unreachable across most patterns
  strainLimit: null,
  tapeChoice: "roll",
};

/** Below this a fold counts as flat, keeps bendRadiusMm finite */
const FLAT_DEG = 0.01;

/** Valley closing range in degrees, where facing copper banks can short */
/** Band ratio for strainBand: a detour must halve strain */
export const STRAIN_BAND_RATIO = 2;
/** Bands above this merge, the copper fails either way. See strainBand. */
export const STRAIN_BAND_CAP = 2;

export const CLOSING_DEG = 150;
export const CLOSED_DEG = 180;

/** Whether copper may cross this hinge. Only tension counts, closed folds are priced */
export function overStrainLimit(
  hingeMm: number,
  foldDeg: number,
  spec: SheetSpec = DEFAULT_SHEET,
): boolean {
  if (spec.strainLimit == null) return false;
  return foldStrain(hingeMm, foldDeg, spec) > spec.strainLimit;
}

/** The bend radius a hinge of width `hingeMm` takes when folded through `foldDeg`, in mm. */
export function bendRadiusMm(hingeMm: number, foldDeg: number): number {
  const theta = (Math.max(Math.abs(foldDeg), FLAT_DEG) * Math.PI) / 180;
  return Math.max(hingeMm, 0) / theta;
}

/**
 * Outer-fibre copper strain over a hinge, positive is tension. foldDeg signed like GapEdge.dihedral.
 * Most V edges in the corpus have a target of 0, so they strain nothing.
 */
export function foldStrain(hingeMm: number, foldDeg: number, spec: SheetSpec = DEFAULT_SHEET): number {
  if (!(hingeMm > 0)) return 0; // no bending member: not a bend, and not this function's business
  // exactly zero on flat facets so F edges don't pick up a small toll
  if (Math.abs(foldDeg) < FLAT_DEG) return 0;
  const fibre = spec.substrateMm / 2 + spec.foilMm;
  const eps = fibre / bendRadiusMm(hingeMm, foldDeg);
  return foldDeg < 0 ? -eps : eps;
}

/** Share of the fatigue budget one crossing spends, 0 to 1 at fatigueStrain. Tension only. */
export function fatigueFraction(
  hingeMm: number,
  foldDeg: number,
  spec: SheetSpec = DEFAULT_SHEET,
): number {
  const eps = foldStrain(hingeMm, foldDeg, spec);
  if (eps <= 0 || !(spec.fatigueStrain > 0)) return 0;
  return Math.min(1, eps / spec.fatigueStrain);
}

/** How far a fold is toward closed: 0 up to CLOSING_DEG, 1 at CLOSED_DEG. Unsigned. */
export function closureFraction(foldDeg: number): number {
  const span = CLOSED_DEG - CLOSING_DEG;
  if (!(span > 0)) return Math.abs(foldDeg) >= CLOSED_DEG ? 1 : 0;
  return Math.min(1, Math.max(0, (Math.abs(foldDeg) - CLOSING_DEG) / span));
}

/** Crossing cost as a fraction of the crease price: the worse of cracking and closure shorting */
/**
 * Number of ratio-fold steps above fatigue strain, capped. Band 0 survives.
 * Compared by the bottleneck search in corridor.ts searchCorridor, since a trace fails at its worst crossing.
 */
export function strainBand(
  hingeMm: number,
  foldDeg: number,
  spec: SheetSpec = DEFAULT_SHEET,
  ratio: number = STRAIN_BAND_RATIO,
  cap: number = STRAIN_BAND_CAP,
): number {
  const eps = foldStrain(hingeMm, foldDeg, spec);
  if (eps <= 0 || !(spec.fatigueStrain > 0)) return 0;
  if (eps <= spec.fatigueStrain) return 0;
  if (!(ratio > 1)) return Math.min(1, cap);
  const band = 1 + Math.floor(Math.log(eps / spec.fatigueStrain) / Math.log(ratio));
  return Math.max(0, Math.min(band, cap));
}

/**
 * Traceform crease price from ε = (h/2 + t)·θ/w, as a fraction in [0, 2].
 * Compression free, survivable ε/ε_f, fatiguing 1 + min(1, ε/εMax), max with closureFraction.
 */
export function traceformCreaseFraction(
  hingeMm: number,
  foldDeg: number,
  epsMax: number,
  spec: SheetSpec = DEFAULT_SHEET,
): number {
  const closure = closureFraction(foldDeg);
  const eps = foldStrain(hingeMm, foldDeg, spec);
  if (eps <= 0) return closure;
  if (!(spec.fatigueStrain > 0)) return closure;
  if (eps < spec.fatigueStrain) {
    // survivable: priced by how close it is to the fatigue limit
    return Math.max(eps / spec.fatigueStrain, closure);
  }
  // fatiguing: floored at full price, graded so the gentler forced crossing wins
  const grade = epsMax > 0 ? Math.min(1, eps / epsMax) : 1;
  return Math.max(1 + grade, closure);
}

export function creaseCostFraction(
  hingeMm: number,
  foldDeg: number,
  spec: SheetSpec = DEFAULT_SHEET,
): number {
  return Math.max(fatigueFraction(hingeMm, foldDeg, spec), closureFraction(foldDeg));
}

/** Max stiffness a trace may add to a hinge, as a share of the substrate's */
const STIFFENING_SHARE = 0.5;

/**
 * Widest trace across a hinge hingeLenMm long without splinting it, in mm.
 * w ≤ share·L·(E_s·h³)/(E_cu·t³). Doesn't bind on the default sheet.
 */
export function maxTraceWidthMm(hingeLenMm: number, spec: SheetSpec = DEFAULT_SHEET): number {
  const foil = spec.foilGPa * spec.foilMm ** 3;
  if (!(foil > 0)) return Infinity;
  const sheet = spec.substrateGPa * spec.substrateMm ** 3;
  return (STIFFENING_SHARE * Math.max(hingeLenMm, 0) * sheet) / foil;
}

/** Reference web width and thickness, so minWebMm matches the old floor at the default sheet */
const WEB_REF_MM = 1.1375; // = TAPE_MM * LED_GAP_FRAC, the fixed figure this replaces
const WEB_REF_THICKNESS_MM = DEFAULT_SHEET.substrateMm;

/** Narrowest weedable web in mm, inverse in thickness, calibrated to the old figure */
export function minWebMm(spec: SheetSpec = DEFAULT_SHEET): number {
  if (!(spec.substrateMm > 0)) return WEB_REF_MM;
  return (WEB_REF_MM * WEB_REF_THICKNESS_MM) / spec.substrateMm;
}

/** Stocked copper tape widths in mm, narrowest first */
export const STOCK_TAPE_MM = [3.25, 5, 6.5, 10] as const;

/** Max tape-to-tile ratio. Just above puffin's 0.246 at 3.25mm, the worst known-good case. */
export const TAPE_TILE_SHARE = 0.25;

/**
 * Widest stocked tape for a mean tile size tileMm = sqrt(totalArea / faceCount).
 * Never below the narrowest roll.
 */
export function tapeMmForTile(tileMm: number): number {
  const ceiling = Math.max(tileMm, 0) * TAPE_TILE_SHARE;
  let best: number = STOCK_TAPE_MM[0];
  for (const w of STOCK_TAPE_MM) if (w <= ceiling) best = w;
  return best;
}
