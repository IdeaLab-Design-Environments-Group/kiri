import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  COMPONENTS,
  LED_1206,
  R_1206,
  SW_SPDT,
} from "../../../src/model/footprints.generated.js";
import { REST_COMPONENTS } from "../../../src/model/footprints.rest.generated.js";
import {
  carriesCopper,
  holes,
  isTerminal,
  MM_PER_INCH,
  padAt,
  padNamed,
  padPoints,
  padSize,
  terminals,
} from "../../../src/model/footprint.js";
import { LED, netPlacement, placement, RESISTOR, SPDT } from "../../../src/model/parts.js";
import { footprintById } from "../../../src/model/library.js";

/** Whole FabLib, both halves of the split. */
const ALL = [...COMPONENTS, ...REST_COMPONENTS];

/** Part library read from KiCad footprints by ocaml/kicad.ml, checks units, axis and terminals */
describe("model/footprints", () => {
  it("gives every part pads with an outline, numbered from one", () => {
    expect(ALL.length).toBe(129);
    for (const c of ALL) {
      // every part needs pads or the scan failed, a part without terminals is still tolerated
      expect(Object.keys(c.footprint).length, `${c.id} has no pads`).toBeGreaterThan(0);
      const t = terminals(c.footprint);
      // Pad numbers are the part's own, so they start at 1 and do not repeat.
      const indices = t.map(([, p]) => p.index);
      expect(new Set(indices).size).toBe(indices.length);
      if (t.length > 0) expect(Math.min(...indices)).toBe(1);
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
      // FabLib pegs are plated thru_hole on *.Cu, only their missing name sets them apart from terminals
      expect(carriesCopper(peg)).toBe(true);
      const name = Object.entries(SW_SPDT).find(([, p]) => p === peg)![0];
      expect(isTerminal(name, peg)).toBe(false);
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
    // FabLib's LED_1206 (3.4mm, 1.4mm pads) and R_1206 (3.0mm, 1.2mm) differ, so only check both are 1206-sized
    for (const part of [LED, RESISTOR]) {
      expect(part.pitch).toBeGreaterThan(2.5);
      expect(part.pitch).toBeLessThan(4.5);
    }
    expect(LED.pitch).not.toBeCloseTo(RESISTOR.pitch, 1);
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
    // footprint pitch is exactly 2.5mm (not 2.54mm), four places since coords quantise to a millionth of an inch
    expect(SPDT.pitch).toBeCloseTo(2.5, 4);
  });

  it("draws a rect pad as its four corners and no more", () => {
    // a rect pad outline is a closed quad of five points, curved pads are in kicad-parser.test.ts
    expect(padPoints(padNamed(LED_1206, "1")).length).toBe(5);
    expect(padPoints(padNamed(R_1206, "2")).length).toBe(5);
  });

  it("keeps the LED's pads a pad-width apart, so a break leaves copper under both", () => {
    const [a, c] = [padNamed(LED_1206, "1"), padNamed(LED_1206, "2")];
    expect(padAt(a).y).toBeCloseTo(padAt(c).y, 12);
    expect(Math.abs(padAt(c).x - padAt(a).x)).toBeCloseTo(LED.pitch, 12);
    expect(padSize(a)).toEqual(padSize(c));
  });
});


/** footprints/fab/ scan: no file missed, no id collision, names and notes match the files. */
describe("model/footprints — the scan", () => {
  const FAB = new URL("../../../footprints/fab/", import.meta.url);
  const GENERATED = [
    new URL("../../../src/model/footprints.generated.ts", import.meta.url),
    new URL("../../../src/model/footprints.rest.generated.ts", import.meta.url),
  ];

  /** Three parts whose names predate the FabLib and no filename rule produces. */
  const ALIASES: Record<string, string> = {
    "Switch_Slide_RightAngle_CnK_AYZ0102AGRLC_7.2x3mm.kicad_mod": "SW_SPDT",
    "Button_CnK_PTS636.0_6x3.5mm.kicad_mod": "SW_PUSH",
    "Battery-Holder_Coin-Cell_CR2032_Linx_BAT-HLD-001.kicad_mod": "BAT_COIN_20",
  };

  const files = readdirSync(FAB).filter((f) => f.endsWith(".kicad_mod")).sort();
  const source = (file: string) => readFileSync(new URL(file, FAB), "utf8");

  /** Source file of each part, read from the generator's doc comment. */
  const provenance = (() => {
    const map = new Map<string, string>();
    for (const url of GENERATED) {
      const text = readFileSync(url, "utf8");
      const re = /from `([^`]+\.kicad_mod)`\.\s*\*\/\s*export const (\w+): Footprint/g;
      for (let m = re.exec(text); m; m = re.exec(text)) map.set(m[2]!, m[1]!);
    }
    return map;
  })();

  /** OCaml generator id rule: non-identifier runs become _, ends trimmed, leading digit prefixed */
  function derivedId(stem: string): string {
    const s = stem.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+/, "").replace(/_+$/, "");
    if (s === "") return "part";
    return /^[0-9]/.test(s) ? `_${s}` : s;
  }

  /** Undo KiCad string escapes, descr fields carry \" around inch sizes. */
  const unescape = (s: string) =>
    s.replace(/\\(.)/g, (_, c: string) =>
      c === "n" ? "\n" : c === "r" ? "\r" : c === "t" ? "\t" : c);

  /** A descr field value: usually quoted, a bare atom in a few files. */
  const field = (text: string, name: string) => {
    const m = new RegExp(`\\(${name}\\s+(?:"((?:[^"\\\\]|\\\\.)*)"|([^\\s()]+))`).exec(text);
    if (!m) return "";
    return unescape(m[1] ?? m[2]!).replace(/\s+/g, " ").trim();
  };

  /** Note rule restated: descr without bare URLs, else tags, else the filename as words. */
  function derivedNote(file: string, text: string): string {
    const tidy = (s: string) => s.replace(/\s+/g, " ").trim().replace(/[\s,;:\-(]+$/, "");
    const descr = tidy(
      field(text, "descr")
        .split(" ")
        // a leading bracket or quote still marks a link, e.g. "TQFP, 144 Pin (http://"
        .filter((w) => !/^[([<"']*https?:\/\//.test(w))
        .join(" "),
    );
    if (descr !== "") return descr;
    const tags = tidy(field(text, "tags"));
    if (tags !== "") return tags;
    return file.replace(/\.kicad_mod$/, "").replace(/_/g, " ");
  }

  it("emits exactly one part per footprint file, and nothing for what is not a footprint", () => {
    // the vendored directory holds the FabLib LICENSE, which the scan must skip
    expect(readdirSync(FAB)).toContain("LICENSE");
    expect(files.length).toBe(129);

    // bijection between files and parts, since one missing plus one doubled keeps the count
    const byFile = new Map<string, string[]>();
    for (const c of ALL) {
      const file = provenance.get(c.id);
      expect(file, `${c.id} records no source file`).toBeDefined();
      byFile.set(file!, [...(byFile.get(file!) ?? []), c.id]);
    }
    expect([...byFile.keys()].sort()).toEqual(files);
    for (const [file, ids] of byFile) expect(ids, `${file} emitted more than once`).toHaveLength(1);
  });

  it("names a part by a rule over its filename, aliasing only where the rule cannot reach", () => {
    const aliased: string[] = [];
    for (const c of ALL) {
      const file = provenance.get(c.id)!;
      const stem = file.replace(/\.kicad_mod$/, "");
      if (ALIASES[file] !== undefined) {
        expect(c.id, `${file} should be aliased`).toBe(ALIASES[file]);
        // an alias only where the rule cannot produce the name
        expect(derivedId(stem), `${file} needs no alias`).not.toBe(ALIASES[file]);
        aliased.push(file);
        continue;
      }
      expect(c.id, `${file} was not named by the rule`).toBe(derivedId(stem));
    }
    expect(aliased.sort(), "aliases beyond the three declared ones").toEqual(Object.keys(ALIASES).sort());

    // And every name is usable: a legal identifier, and its own.
    for (const c of ALL) expect(c.id).toMatch(/^[A-Za-z_][A-Za-z0-9_]*$/);
    expect(new Set(ALL.map((c) => c.id)).size).toBe(ALL.length);
  });

  it("keeps the seven names the app and its tests already reach for", () => {
    // imported by parts.ts, the export and four test files, a rename is a vanished part
    const want: Record<string, string> = {
      LED_1206: "LED_1206.kicad_mod",
      R_1206: "R_1206.kicad_mod",
      C_1206: "C_1206.kicad_mod",
      R_2010: "R_2010.kicad_mod",
      SW_SPDT: "Switch_Slide_RightAngle_CnK_AYZ0102AGRLC_7.2x3mm.kicad_mod",
      SW_PUSH: "Button_CnK_PTS636.0_6x3.5mm.kicad_mod",
      BAT_COIN_20: "Battery-Holder_Coin-Cell_CR2032_Linx_BAT-HLD-001.kicad_mod",
    };
    for (const [id, file] of Object.entries(want)) {
      const c = ALL.find((x) => x.id === id);
      expect(c, `${id} is gone from the library`).toBeDefined();
      expect(provenance.get(id), `${id} now comes from a different part`).toBe(file);
      expect(Object.keys(c!.footprint).length).toBeGreaterThan(0);
    }
  });

  it("says what a part is in the words of its own file, not in its filename", () => {
    for (const c of ALL) {
      const file = provenance.get(c.id)!;
      expect(c.note, `${c.id} has no note`).not.toBe("");
      expect(c.note, `${c.id}'s note is not its file's`).toBe(derivedNote(file, source(file)));
    }

    // descr as is, a descr that is only a URL falls to tags, neither gives the filename
    const noteOf = (id: string) => ALL.find((c) => c.id === id)!.note;
    expect(noteOf("R_1206")).toBe("Resistor SMD 1206, hand soldering");
    expect(field(source("Switch_Slide_RightAngle_CnK_AYZ0102AGRLC_7.2x3mm.kicad_mod"), "descr")).toMatch(/^https?:\/\//);
    expect(noteOf("SW_SPDT")).toBe("switch spdt right angle slide");
    expect(field(source("Battery-Holder_Coin-Cell_CR2032_Linx_BAT-HLD-001.kicad_mod"), "descr")).toBe("");
    expect(noteOf("BAT_COIN_20")).toBe("Battery-Holder Coin-Cell CR2032 Linx BAT-HLD-001");

    // no URLs in notes: the palette shows them where the name goes
    for (const c of ALL) expect(c.note, `${c.id}`).not.toMatch(/https?:\/\//);
  });

  it("catalogues the very footprints it exported, not copies of them", () => {
    // COMPONENTS and the named consts must be the same objects
    expect(COMPONENTS.find((c) => c.id === "R_1206")!.footprint).toBe(R_1206);
    expect(COMPONENTS.find((c) => c.id === "SW_SPDT")!.footprint).toBe(SW_SPDT);
    expect(COMPONENTS.find((c) => c.id === "LED_1206")!.footprint).toBe(LED_1206);
    // id order: stable palette layout, readable diffs
    for (const list of [COMPONENTS, REST_COMPONENTS]) {
      expect(list.map((c) => c.id)).toEqual([...list.map((c) => c.id)].sort());
    }
  });

  it("offers the whole library once the circuit has nets, not just the parts a rail can take", () => {
    // placement() is for rails through a part (max three terminals), netPlacement() needs only a pad to wire
    const inSeries = ALL.filter((c) => placement(c.footprint).placeable);
    const withNets = ALL.filter((c) => netPlacement(c.footprint).placeable);
    expect(inSeries.length).toBe(37);
    expect(withNets.length).toBe(129);
    // netPlacement must accept everything placement() does
    for (const c of inSeries) expect(netPlacement(c.footprint).placeable, c.id).toBe(true);
    // every accepted part must resolve, or the palette offers what nothing can wire
    for (const c of withNets) expect(footprintById(c.id), c.id).toBeDefined();
  });

  it("refuses a part with nothing to wire, even with nets", () => {
    // one terminal is enough (a test point on a net), zero is not
    expect(netPlacement({}).placeable).toBe(false);
    const one = Object.fromEntries([Object.entries(R_1206)[0]!]);
    expect(netPlacement(one).placeable).toBe(true);
    expect(placement(one).placeable).toBe(false); // and the series test still refuses it
  });

  it("puts a part in the eagerly-loaded half exactly when a rail can take it", () => {
    // library.ts imports both halves, so this only checks the generator's split rule against placement()
    for (const c of ALL) {
      const eager = COMPONENTS.some((x) => x.id === c.id);
      expect(eager, `${c.id}: ${JSON.stringify(placement(c.footprint))}`).toBe(
        placement(c.footprint).placeable,
      );
    }
    // the two halves are disjoint and cover the library
    expect(COMPONENTS.length + REST_COMPONENTS.length).toBe(129);
    expect(new Set(ALL.map((c) => c.id)).size).toBe(129);
    // most of the library is in the half a rail cannot take
    expect(REST_COMPONENTS.length).toBeGreaterThan(COMPONENTS.length);
  });
});
