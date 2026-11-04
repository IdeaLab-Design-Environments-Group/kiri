/** Crease price vs the same planRoutes at price 0, crossings counted by face transition. Recorded values. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type Led, flatFaces, gapGraph, ledOf, pointInFace } from "../../../src/model/electronics.js";
import { FOLD_PENALTY_FRAC, patternDiag, planRoutes, totalLength } from "../../../src/model/electronics-routing.js";
import { STRAIN_BAND_CAP } from "../../../src/model/fold-strain.js";

const EXAMPLES = new URL("../../../public/examples/", import.meta.url).pathname;

/** gapFrac picks the build: shipped printed-sheet gap by default, or 0 for scored vinyl. */
function load(name: string, gapFrac?: number) {
  const fold = JSON.parse(readFileSync(`${EXAMPLES}${name}`, "utf8"));
  const faces = flatFaces(fold);
  return { faces, gaps: gapGraph(fold, faces, gapFrac).gaps };
}

function ledsOn(gaps: { faceA: number; faceB: number }[], max: number): Led[] {
  const leds: Led[] = [];
  const seen = new Set<string>();
  for (const g of gaps) {
    const l = ledOf(g.faceA, g.faceB);
    const k = `${l.a}_${l.b}`;
    if (seen.has(k)) continue;
    seen.add(k);
    leds.push(l);
    if (leds.length >= max) break;
  }
  return leds;
}

/** Tension (mountain) and compression (valley) crossings, by the face the copper is on. */
function crossings(name: string, ledCount: number, creaseFrac?: number, bandCap = 0, gapFrac?: number) {
  const { faces, gaps } = load(name, gapFrac);
  const leds = ledsOn(gaps, ledCount);
  // bandCap defaults to 0 so the length-only baseline stays length-only (akde-hex 12 LEDs: 19 vs 23)
  const r = planRoutes(faces, gaps, { leds, battery: { face: 0 } },
                       undefined, undefined, creaseFrac, bandCap);
  const gapFor = new Map<string, (typeof gaps)[number]>();
  for (const g of gaps) gapFor.set(`${Math.min(g.faceA, g.faceB)}_${Math.max(g.faceA, g.faceB)}`, g);
  const step = patternDiag(faces) / 3000;
  let tension = 0;
  let compression = 0;
  for (const t of r.traces) {
    let last = -1;
    for (let i = 1; i < t.pts.length; i++) {
      const a = t.pts[i - 1]!;
      const b = t.pts[i]!;
      const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / step));
      for (let k = 0; k <= n; k++) {
        const p = { x: a.x + ((b.x - a.x) * k) / n, y: a.y + ((b.y - a.y) * k) / n };
        const f = pointInFace(faces, p);
        if (f < 0) continue;
        if (last >= 0 && f !== last) {
          const g = gapFor.get(`${Math.min(f, last)}_${Math.max(f, last)}`);
          // no gap edge means a flat facet diagonal inside one tile, nothing folds there
          if (g) {
            if (g.dihedral != null ? g.dihedral > 0 : g.assignment === "M") tension++;
            else if (g.assignment !== "C") compression++;
          }
        }
        last = f;
      }
    }
  }
  return { tension, compression, len: +totalLength(r.traces).toFixed(2) };
}

describe("model/crease-price", () => {
  it("buys tension crossings, and pays for them in copper", { timeout: 60000 }, () => {
    // church: 2 fewer crossings for 9.3% more copper, both pinned
    const priced = crossings("church.fkld", 12);
    const lengthOnly = crossings("church.fkld", 12, 0);
    expect(lengthOnly.tension).toBe(15);
    expect(priced.tension).toBe(13);
    expect(lengthOnly.len).toBeCloseTo(13.62, 2);
    expect(priced.len).toBeCloseTo(14.88, 2);
    // fewer creases crossed, more copper spent
    expect(priced.tension).toBeLessThan(lengthOnly.tension);
    expect(priced.len).toBeGreaterThan(lengthOnly.len);
  });

  it("still avoids mountains on a vinyl sheet, where there is no hinge to measure a strain across", () => {
    // Vinyl has no gap, so no bend width: measuredHingeMm falls back to mountain-full-price.
    // Zero width must never mean zero strain, which would make every crease free.
    const priced = crossings("church.fkld", 12, undefined, 0, 0);
    const lengthOnly = crossings("church.fkld", 12, 0, 0, 0);
    expect(priced.tension).toBeLessThan(lengthOnly.tension);
    expect(priced.len).toBeGreaterThan(lengthOnly.len);

    // same plan as the strain model: at 0.4mm every tension crossing is past fatigue strain anyway
    expect(priced).toEqual(crossings("church.fkld", 12));
  }, 15_000);

  it("sits on a plateau: the exact penalty value is not a number this system defends", { timeout: 60000 }, () => {
    // plans match from 0.3 of the diagonal to the full one (Nakaya et al.), the graded price widened the plateau
    const knee = crossings("church.fkld", 12, FOLD_PENALTY_FRAC);
    expect(knee).toEqual(crossings("church.fkld", 12, 1));
    expect(knee).toEqual(crossings("church.fkld", 12, 0.7));
    expect(knee).toEqual(crossings("church.fkld", 12, 0.3));
  });

  describe("the bottleneck ordering", () => {
    /** searchCorridor minimises the worst crease band first (strainBand), then the price sum */
    it("steers a route on its own, with no crease price at all", { timeout: 60000 }, () => {
      // on akde-hex: on church, banded and flat plan identically once cross-net contact is refused
      const flat = crossings("akde-hex.fkld", 12, 0, 0);
      const banded = crossings("akde-hex.fkld", 12, 0, STRAIN_BAND_CAP);
      expect(flat.tension).toBe(23);
      expect(banded.tension).toBe(19);
      expect(flat.len).toBeCloseTo(1496.25, 2);
      expect(banded.len).toBeCloseTo(1512.53, 2);
      // same trade as the price: fewer crossings, more copper
      expect(banded.tension).toBeLessThan(flat.tension);
      expect(banded.len).toBeGreaterThan(flat.len);

      // 15 crossings and 13.62 units both ways, same unpriced route as "buys tension crossings"
      const church = crossings("church.fkld", 12, 0, 0);
      expect(church.tension).toBe(15);
      expect(crossings("church.fkld", 12, 0, STRAIN_BAND_CAP)).toEqual(church);
    });

    it("adds nothing on top of the crease price on the shipped sheet", { timeout: 60000 }, () => {
      // at 0.4mm copper passes the threshold by ~15 deg, so most bands cap equal, see scripts/bench-band.ts
      const priced = crossings("church.fkld", 12, undefined, 0);
      const both = crossings("church.fkld", 12, undefined, STRAIN_BAND_CAP);
      expect(both.tension).toBe(priced.tension);
      expect(both.len).toBeCloseTo(priced.len, 2);
    });

    it("leaves every route untouched when it is switched off", { timeout: 60000 }, () => {
      // bandCap 0 is the router without bands
      const before = crossings("church.fkld", 12, undefined, 0);
      // 13 and 14.88 from the priced plan in "buys tension crossings"
      expect(before.tension).toBe(13);
      expect(before.len).toBeCloseTo(14.88, 2);
    });
  });
});