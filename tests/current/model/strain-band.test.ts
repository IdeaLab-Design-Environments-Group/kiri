import { describe, expect, it } from "vitest";
import {
  DEFAULT_SHEET,
  outerFibreMm,
  foldStrain,
  strainBand,
  STRAIN_BAND_CAP,
  STRAIN_BAND_RATIO,
} from "../../../src/model/fold-strain.js";

const hinge = 2;

describe("strainBand", () => {
  it("puts a fold the copper survives in band 0", () => {
    // below fatigue strain the band must be zero
    const gentle = 0.5;
    expect(foldStrain(hinge, gentle)).toBeLessThan(DEFAULT_SHEET.routingThresholdStrain);
    expect(strainBand(hinge, gentle)).toBe(0);
  });

  it("puts a flat crease in band 0", () => {
    expect(strainBand(hinge, 0)).toBe(0);
  });

  it("charges a valley nothing, whichever way it is folded", () => {
    // compression wrinkles the foil without parting it, so only tension is banded
    expect(strainBand(hinge, -90)).toBe(0);
    expect(strainBand(hinge, -170)).toBe(0);
  });

  it("rises with the fold, in ratio-fold steps", () => {
    const eps = DEFAULT_SHEET.routingThresholdStrain;
    // angles at known multiples of the threshold, fibre distance from outerFibreMm so it tracks the adhesive term
    const degFor = (mult: number) =>
      ((eps * mult * hinge) / outerFibreMm(DEFAULT_SHEET)) * (180 / Math.PI);
    expect(strainBand(hinge, degFor(0.9), DEFAULT_SHEET, STRAIN_BAND_RATIO, 99)).toBe(0);
    expect(strainBand(hinge, degFor(1.5), DEFAULT_SHEET, STRAIN_BAND_RATIO, 99)).toBe(1);
    expect(strainBand(hinge, degFor(3), DEFAULT_SHEET, STRAIN_BAND_RATIO, 99)).toBe(2);
    expect(strainBand(hinge, degFor(9), DEFAULT_SHEET, STRAIN_BAND_RATIO, 99)).toBe(4);
  });

  it("is monotone in the fold angle", () => {
    let last = -1;
    for (const deg of [0, 1, 5, 10, 30, 60, 90, 150, 179]) {
      const b = strainBand(hinge, deg, DEFAULT_SHEET, STRAIN_BAND_RATIO, 99);
      expect(b).toBeGreaterThanOrEqual(last);
      last = b;
    }
  });

  it("caps, so two hopeless creases compare equal", () => {
    // past a few multiples of the threshold copper is treated as failing, so the band caps
    expect(strainBand(hinge, 60)).toBe(STRAIN_BAND_CAP);
    expect(strainBand(hinge, 170)).toBe(STRAIN_BAND_CAP);
    expect(strainBand(hinge, 60)).toBe(strainBand(hinge, 170));
  });

  it("widens with a thinner substrate, because a thin film survives more", () => {
    const thin = { ...DEFAULT_SHEET, substrateMm: 0.05 };
    // 2 mm hinge: shipped sheet crosses threshold at 12.1°, the thin film at 31.3°, so 20° separates them
    expect(strainBand(hinge, 20)).toBeGreaterThan(0);
    expect(strainBand(hinge, 20, thin)).toBe(0);
  });

  it("reports band 0 when the sheet declares no routing threshold", () => {
    expect(strainBand(hinge, 90, { ...DEFAULT_SHEET, routingThresholdStrain: 0 })).toBe(0);
  });
});
