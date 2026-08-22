import { describe, expect, it } from "vitest";
import {
  COMPONENTS,
  LED_1206,
  R_1206,
  SW_SPDT,
} from "../../../src/model/footprints.generated.js";
import {
  holes,
  isTerminal,
  MM_PER_INCH,
  padAt,
  padNamed,
  padPoints,
  padSize,
  terminals,
} from "../../../src/model/footprint.js";
import { LED, RESISTOR, SPDT } from "../../../src/model/parts.js";

/** Part library read from KiCad footprints by ocaml/kicad.ml, checks units, axis and terminals */
describe("model/footprints", () => {
  it("gives every part terminals, numbered from one", () => {
    expect(COMPONENTS.length).toBeGreaterThan(0);
    for (const c of COMPONENTS) {
      const t = terminals(c.footprint);
      expect(t.length, `${c.id} has no terminals`).toBeGreaterThan(0);
      // Pad numbers are the part's own, so they start at 1 and do not repeat.
      const indices = t.map(([, p]) => p.index);
      expect(new Set(indices).size).toBe(indices.length);
      expect(Math.min(...indices)).toBe(1);
      for (const [name, pad] of t) {
        expect(padPoints(pad).length, `${c.id}.${name} has no outline`).toBeGreaterThan(2);
        const { w, h } = padSize(pad);
        expect(w, `${c.id}.${name} is flat`).toBeGreaterThan(0);
        expect(h).toBeGreaterThan(0);
      }
    }
  });

  it("keeps millimetres out of the stored representation and inches out of the model", () => {
    // 1206 pad is a few hundredths of an inch, a dropped scale would be 25x off
    const pad = padNamed(R_1206, "1");
    expect(Math.abs(pad.pos[0])).toBeLessThan(0.5);        // inches, as stored
    expect(Math.abs(padAt(pad).x)).toBeGreaterThan(1);     // millimetres, as read
    expect(padAt(pad).x * (1 / MM_PER_INCH)).toBeCloseTo(pad.pos[0], 12);
  });

  it("tells a terminal from a mounting hole", () => {
    // switch pegs are cut but on no copper layer, so rails never target them
    const pegs = holes(SW_SPDT);
    expect(pegs.length).toBe(2);
    for (const peg of pegs) {
      expect(isTerminal(peg)).toBe(false);
      expect(peg.drill!.diameter).toBeGreaterThan(0);
    }
    expect(terminals(SW_SPDT).map(([n]) => n)).toEqual(["1", "2", "3"]);
  });

  it("reads a two-terminal part as a gap the rail can be broken by", () => {
    for (const part of [LED, RESISTOR]) {
      expect(part.pitch).toBeGreaterThan(part.pad.w);
      // gap is pitch less one pad, so each pad still lands on copper
      expect(part.gap).toBeCloseTo(part.pitch - part.pad.w, 12);
      expect(part.gap).toBeGreaterThan(0);
    }
    // both are 1206 packages, so pitches match
    expect(LED.pitch).toBeCloseTo(RESISTOR.pitch, 12);
  });

  it("moves only the switch's common, and moves it across", () => {
    // part is single-row SMD: all three terminals share an edge
    const rows = new Set(terminals(SW_SPDT).map(([, p]) => p.pos[1]));
    expect(rows.size, "the stored footprint should be the manufacturer's, unmodified").toBe(1);

    // model puts the common on the far side so a rail runs through
    expect(Math.sign(SPDT.common.y)).toBe(-Math.sign(SPDT.throwA.y));
    expect(SPDT.rowSep).toBeCloseTo(SPDT.throwA.y - SPDT.common.y, 12);
    expect(SPDT.rowSep).toBeGreaterThan(0);

    // throws stay in their row, a pitch either side of the common
    expect(SPDT.throwA.y).toBeCloseTo(SPDT.throwB.y, 12);
    expect(SPDT.throwB.x - SPDT.common.x).toBeCloseTo(SPDT.pitch, 12);
    expect(SPDT.common.x - SPDT.throwA.x).toBeCloseTo(SPDT.pitch, 12);
  });

  it("takes the switch pitch from the file rather than from the package name", () => {
    // footprint pitch is exactly 2.5mm (not 2.54mm)
    expect(SPDT.pitch).toBeCloseTo(2.5, 9);
  });

  it("keeps the LED's pads a pad-width apart, so a break leaves copper under both", () => {
    const [a, c] = [padNamed(LED_1206, "1"), padNamed(LED_1206, "2")];
    expect(padAt(a).y).toBeCloseTo(padAt(c).y, 12);
    expect(Math.abs(padAt(c).x - padAt(a).x)).toBeCloseTo(LED.pitch, 12);
    expect(padSize(a)).toEqual(padSize(c));
  });
});
