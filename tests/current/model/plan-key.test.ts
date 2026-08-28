/** PlanKey is a strict ranking: no amount of a lower entry outweighs one unit of a higher one */
import { describe, expect, it } from "vitest";
import { lexLess, type PlanKey } from "../../../src/model/electronics-routing.js";

/** Old weighted sum, to show what it would have ranked */
const oldSum = (k: PlanKey): number =>
  k[0] * 1e12 + k[1] * 1e9 + k[2] * 1e6 + k[3] + k[4] * 1e-6;

describe("model/plan-key", () => {
  it("ranks on the first entry that differs and never looks below it", () => {
    // one chip fault is worse than any amount of the lower tiers
    const oneChip: PlanKey = [1, 0, 0, 0, 0];
    const messy: PlanKey = [0, 9, 9, 9e9, 9e9];
    expect(lexLess(messy, oneChip)).toBe(true);
    expect(lexLess(oneChip, messy)).toBe(false);
  });

  it("refuses the trade the weighted sum would have made", () => {
    // the old sum ranked a crossing above 2e6 of defects, never seen in practice, possible on larger patterns
    const crossing: PlanKey = [0, 0, 1, 0, 0];
    const defects: PlanKey = [0, 0, 0, 2e6, 0];
    expect(lexLess(defects, crossing), "a crossing must outrank any quantity of defect").toBe(true);
    expect(oldSum(defects) > oldSum(crossing), "the old sum ranked them the other way").toBe(true);
  });

  it("is a strict order: equal keys are not less than each other", () => {
    const k: PlanKey = [0, 1, 2, 3.5, 4];
    expect(lexLess(k, [...k] as unknown as PlanKey)).toBe(false);
    expect(lexLess([...k] as unknown as PlanKey, k)).toBe(false);
  });

  it("compares only the leading entries when asked, which is how length is excluded", () => {
    // squared-landing gate compares all but length (`upto: 4`), squared landings are always a bit longer
    const shortPlan: PlanKey = [0, 0, 0, 5, 10];
    const longPlan: PlanKey = [0, 0, 0, 5, 99];
    expect(lexLess(shortPlan, longPlan)).toBe(true);
    expect(lexLess(shortPlan, longPlan, 4)).toBe(false);
    expect(lexLess(longPlan, shortPlan, 4)).toBe(false);
  });

  it("keeps defects as ONE entry, so joins and overlap can still be traded", () => {
    // acute joins are converted to length inside the defect entry, keep the key at five entries
    const k: PlanKey = [0, 0, 0, 1, 0];
    expect(k).toHaveLength(5);
    // equal defect totals tie, smaller wins
    expect(lexLess([0, 0, 0, 3, 0], [0, 0, 0, 4, 0])).toBe(true);
    expect(lexLess([0, 0, 0, 4, 0], [0, 0, 0, 4, 0])).toBe(false);
  });
});
