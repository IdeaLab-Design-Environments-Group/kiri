import type { BarHingeModel } from "./model.js";

/**
 * Bar strain against rest length, the sim's check that a pose is a fold and not a shape blend.
 * Tension only, since compression is legit (chord shortening, slack free edges).
 */

/** Mean tensile bar strain: mean of max(0, l/l₀ − 1) */
export function meanTensileStrain(m: BarHingeModel): number {
  const pos = m.position;
  let sum = 0;
  for (let i = 0; i < m.beams.count; i++) {
    const a = m.beams.n0[i];
    const b = m.beams.n1[i];
    const l = Math.hypot(
      pos[3 * a] - pos[3 * b],
      pos[3 * a + 1] - pos[3 * b + 1],
      pos[3 * a + 2] - pos[3 * b + 2],
    );
    sum += Math.max(0, l / m.beams.rest[i] - 1);
  }
  return sum / Math.max(1, m.beams.count);
}

/** Worst single bar's tensile strain, catches local stretch the mean hides */
export function maxTensileStrain(m: BarHingeModel): number {
  const pos = m.position;
  let worst = 0;
  for (let i = 0; i < m.beams.count; i++) {
    const a = m.beams.n0[i];
    const b = m.beams.n1[i];
    const l = Math.hypot(
      pos[3 * a] - pos[3 * b],
      pos[3 * a + 1] - pos[3 * b + 1],
      pos[3 * a + 2] - pos[3 * b + 2],
    );
    const e = l / m.beams.rest[i] - 1;
    if (e > worst) worst = e;
  }
  return worst;
}

/**
 * Examples whose declared form is not an isometry of their net, so no fold reaches it (#14, #24).
 * Goal stretch 34% (hex), 118% (decagon). Remove a name once its regenerated file folds.
 */
export const REFERENCE_ONLY_EXAMPLES: readonly string[] = ["akde-hex.fkld", "akde-decagon-pyramid.fkld"];
