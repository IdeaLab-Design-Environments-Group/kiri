import { afterEach, describe, expect, it, vi } from "vitest";
import { ElectronicsModal, UNSHELVED, shelfFor } from "../../../src/view/electronics-modal.js";
import type { FoldFile } from "../../../src/model/fold-file.js";
import { flatFaces, pointInFace } from "../../../src/model/electronics.js";
import { batteryTerminals, patternDiag, tapeWidthFor } from "../../../src/model/electronics-routing.js";
import { printScale } from "../../../src/model/print-scale.js";
import { COMPONENTS, R_1206, SW_SPDT } from "../../../src/model/footprints.generated.js";
import { PCB_COLOURS } from "../../../src/model/part-render.js";
import { padNamed, padSize, terminals } from "../../../src/model/footprint.js";
import { netPlacement } from "../../../src/model/parts.js";
import { padPosition } from "../../../src/model/netlist.js";
import { LIBRARY, componentById } from "../../../src/model/library.js";
import { sheetFrame } from "../../../src/model/copper-svg-export.js";
import { ERRORS } from "../../../src/model/wire-rules.js";
import { installDom } from "./mock-dom.js";

/** 2x2 grid of unit quads, hinges between neighbours */
function grid2x2(): FoldFile {
  return {
    vertices_coords: [
      [0, 0], [1, 0], [2, 0],
      [0, 1], [1, 1], [2, 1],
      [0, 2], [1, 2], [2, 2],
    ],
    faces_vertices: [
      [0, 1, 4, 3],
      [1, 2, 5, 4],
      [3, 4, 7, 6],
      [4, 5, 8, 7],
    ],
    edges_vertices: [[1, 4], [3, 4], [4, 5], [4, 7]],
    edges_assignment: ["M", "M", "M", "M"],
  } as unknown as FoldFile;
}

/** Tap at a flat point through the modal's own flat-to-world transform, identity CTM so world == client */
function tapFlat(modal: any, flat: { x: number; y: number }): void {
  const svg = modal.svg;
  const { x: clientX, y: clientY } = modal.tp(flat);
  svg.dispatch("pointerdown", { button: 0, clientX, clientY, pointerId: 1 });
  svg.dispatch("pointerup", { button: 0, clientX, clientY, pointerId: 1 });
}

/** Point a fraction u along a run by length, so three are distinct even on a two-vertex run */
function alongRun(run: { pts: { x: number; y: number }[] }, u: number): { x: number; y: number } {
  const seg = run.pts.slice(1).map((b, i) => Math.hypot(b.x - run.pts[i]!.x, b.y - run.pts[i]!.y));
  const total = seg.reduce((a, b) => a + b, 0);
  let want = u * total;
  for (let i = 0; i < seg.length; i++) {
    if (want > seg[i]! && i < seg.length - 1) {
      want -= seg[i]!;
      continue;
    }
    const t = seg[i]! > 0 ? Math.min(1, want / seg[i]!) : 0;
    const a = run.pts[i]!, b = run.pts[i + 1]!;
    return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
  }
  return { ...run.pts[0]! };
}

/** Press Route. Net assignments plan on request, so fixtures that want copper ask for it */
function route(modal: any): void {
  modal.overlay.querySelector(".el-route").dispatch("click", {});
}

/** Turn Auto on, for tests about what the router does with an edit. Manual is the default */
function auto(modal: any): void {
  modal.overlay.querySelectorAll(".el-auto")[0].dispatch("click", {});
}

function openOn(fold: FoldFile): { modal: any; edits: unknown[] } {
  const { document } = installDom();
  const modal = new ElectronicsModal() as any;
  modal.mountTrigger(document.createElement("div") as unknown as HTMLElement);
  const edits: unknown[] = [];
  modal.onEdit((c: unknown) => edits.push(c));
  modal.setEnabled(true);
  modal.setPattern(fold);
  modal.open();
  return { modal, edits };
}

/** Press the Build toggle to pick the sheet material */
function selectBuild(modal: any, material: "vinyl" | "printed"): void {
  modal.overlay
    .querySelectorAll(".el-build")
    .find((b: any) => b.dataset.material === material)!
    .dispatch("click", {});
}

describe("view/electronics-modal", () => {
  afterEach(() => {
    delete (globalThis as any).document;
    delete (globalThis as any).window;
    // reset the hash too, a leaked #/electronics would open the next test on the editor page
    delete (globalThis as any).location;
  });

  it("redraws the tiles and the leg pads when the sim's Gap slider moves", () => {
    // grey tiles are the printed tiles, so they must follow the sim's gap setting
    const { modal } = openOn(grid2x2());
    selectBuild(modal, "printed"); // the tiles and their gaps exist only on this build
    modal.selectTool("led");
    tapFlat(modal, { x: 1, y: 0.5 }); // the hinge between faces 0 and 1
    const placed = modal.circuit.leds.length;
    expect(placed).toBe(1);

    const narrowTiles = modal.tiles.map((t: any) => t.ring.map((p: any) => [p.x, p.y]));
    const narrowLegs = modal.gaps.map((g: any) => [g.legA.x, g.legA.y]);
    const before = modal.svg.innerHTML;

    modal.setTileGap(0.4); // the sim slider at 40%

    expect(modal.tiles.map((t: any) => t.ring.map((p: any) => [p.x, p.y]))).not.toEqual(narrowTiles);
    expect(modal.gaps.map((g: any) => [g.legA.x, g.legA.y])).not.toEqual(narrowLegs);
    expect(modal.svg.innerHTML).not.toBe(before); // and it is on screen, not just in the fields
    // LED is stored as the faces it straddles, so a wider gap moves it
    expect(modal.circuit.leds).toHaveLength(placed);
  });

  it("cuts the tiles apart on the printed build and leaves the vinyl sheet whole", () => {
    // the builds are different sheets: printed has a cut hinge gap between tiles, vinyl is scored with no gap
    const { modal } = openOn(grid2x2());
    const faces = modal.faces.map((f: any) => f.poly.map((p: any) => [p.x, p.y]));

    selectBuild(modal, "vinyl");
    expect(modal.tiles.map((t: any) => t.ring.length)).not.toContain(0);
    // vinyl: both leg pads of every gap sit on the crease
    for (const g of modal.gaps) expect([g.legA.x, g.legA.y]).toEqual([g.legB.x, g.legB.y]);
    // …and the sheet drawn is the faces themselves, with the creases scored on it.
    expect(modal.svg.innerHTML).toContain("el-sheet");
    expect(modal.svg.innerHTML).toContain("el-crease");
    expect(modal.svg.innerHTML).not.toContain("el-tile");

    selectBuild(modal, "printed");
    for (const g of modal.gaps) expect([g.legA.x, g.legA.y]).not.toEqual([g.legB.x, g.legB.y]);
    expect(modal.svg.innerHTML).toContain("el-tile");
    expect(modal.svg.innerHTML).not.toContain("el-crease");
    // The pattern is the same pattern on both: only what is cut out of it changed.
    expect(modal.faces.map((f: any) => f.poly.map((p: any) => [p.x, p.y]))).toEqual(faces);
  });

  it("keeps what is placed when the build changes, and tells the controller once", () => {
    const { modal } = openOn(grid2x2());
    const seen: string[] = [];
    modal.onMaterialChange((m: string) => seen.push(m));
    selectBuild(modal, "printed");
    modal.selectTool("led");
    tapFlat(modal, { x: 1, y: 0.5 });
    expect(modal.circuit.leds).toHaveLength(1);

    selectBuild(modal, "vinyl");
    // stored by the faces it straddles, so it lands on the same crease in the other build
    expect(modal.circuit.leds).toHaveLength(1);
    expect(seen).toEqual(["printed", "vinyl"]);

    // An update arriving FROM the store must not be reported straight back to it.
    modal.setMaterial("printed");
    expect(seen).toEqual(["printed", "vinyl"]);
    selectBuild(modal, "printed"); // already there: not a change, so not an event either
    expect(seen).toEqual(["printed", "vinyl"]);
  });

  it("asks for the folded form of the build on screen", () => {
    const { modal } = openOn(grid2x2());
    let asked = 0;
    modal.onOpenForm(() => asked++);
    modal.overlay.querySelector(".el-form").dispatch("click", {});
    expect(asked).toBe(1);
  });

  it("tells the app when Route is pressed, so the folded copper is planned too", () => {
    const { modal } = openOn(grid2x2());
    let asked = 0;
    modal.onRoute(() => asked++);
    modal.overlay.querySelector(".el-route").dispatch("click", {});
    expect(asked).toBe(1);
  });

  it("ignores a gap change that is not a change", () => {
    const { modal, edits } = openOn(grid2x2());
    const before = modal.svg.innerHTML;
    const n = edits.length;
    modal.setTileGap(modal.tileGap);
    expect(modal.svg.innerHTML).toBe(before);
    expect(edits).toHaveLength(n); // no edit emitted: the circuit never changed
  });

  it("draws a placed battery immediately, without the controller pushing anything back", () => {
    const { modal, edits } = openOn(grid2x2());
    const before = modal.svg.innerHTML;
    const base = edits.length; // open() emits once so the controller has the initial circuit

    modal.selectTool("battery");
    tapFlat(modal, { x: 0.5, y: 0.5 }); // inside face 0

    // The edit reached the controller...
    expect(edits).toHaveLength(base + 1);
    expect((edits[base] as any).battery).toEqual({ face: 0 });
    // regression: it must be on screen, nothing re-renders the modal for us
    expect(modal.svg.innerHTML).not.toBe(before);
    expect(modal.svg.innerHTML).toContain("el-batt-pwr");
    expect(modal.svg.innerHTML).toContain("el-batt-gnd");
  });

  it("draws the battery pads where the router put them, not at some other tape width", () => {
    // pad spacing follows tape width, so it must use the router's width or the pads land off the sheet
    const fold = grid2x2();
    const { modal } = openOn(fold);
    modal.selectTool("battery");
    tapFlat(modal, { x: 0.5, y: 0.5 });

    const rects = [...(modal.svg.innerHTML as string).matchAll(
      /<rect x="([\d.-]+)" y="([\d.-]+)" width="([\d.-]+)" height="([\d.-]+)"[^>]*class="el-batt /g,
    )].map((m) => ({ x: Number(m[1]) + Number(m[3]) / 2, y: Number(m[2]) + Number(m[4]) / 2 }));
    expect(rects).toHaveLength(2);

    // router terminal separation in canvas mm: flip, translate and print scale, so distance scales only
    const faces = flatFaces(fold);
    const term = batteryTerminals(faces[0]!.centroid, patternDiag(faces), faces[0]!.poly, tapeWidthFor(faces));
    const want =
      Math.hypot(term.pwr.x - term.gnd.x, term.pwr.y - term.gnd.y) * modal.scale();
    const got = Math.hypot(rects[0]!.x - rects[1]!.x, rects[0]!.y - rects[1]!.y);
    // fmt() rounds to 3 decimals, so compare at that precision
    expect(Math.abs(got - want), `pad spacing ${got} vs router ${want}`).toBeLessThan(2e-3);

    // both pads on the sheet
    const { w, h } = modal.sheet();
    for (const r of rects) {
      expect(r.x, "battery pad off the sheet in x").toBeGreaterThanOrEqual(0);
      expect(r.x, "battery pad off the sheet in x").toBeLessThanOrEqual(w);
      expect(r.y, "battery pad off the sheet in y").toBeGreaterThanOrEqual(0);
      expect(r.y, "battery pad off the sheet in y").toBeLessThanOrEqual(h);
    }
  });

  describe("what the router wired, shown but not stored", () => {
    /** Nets panel counts by net name */
    function netCounts(modal: any): Record<string, number> {
      const out: Record<string, number> = {};
      modal.overlay.querySelectorAll(".el-net").forEach((row: any) => {
        const name = row.children.find((c: any) => c.className.includes("el-net-name"));
        const tally = row.children.find((c: any) => c.className.includes("el-net-count"));
        if (name && tally) out[name.value] = Number(tally.textContent);
      });
      return out;
    }

    it("stops PWR and GND reading zero once there is a battery and a routed LED", () => {
      // the panel counts derived assignments too: a battery and routed LED must not read PWR 0 GND 0
      const { modal } = openOn(grid2x2());
      modal.selectTool("battery");
      tapFlat(modal, { x: 0.5, y: 0.5 });
      modal.selectTool("led");
      tapFlat(modal, modal.gaps[0].point);
      route(modal);
      expect(modal.routed.traces.length, "nothing routed, so nothing to derive").toBeGreaterThan(0);

      const counts = netCounts(modal);
      expect(counts.PWR, "PWR still reads zero on a routed circuit").toBeGreaterThan(0);
      expect(counts.GND, "GND still reads zero on a routed circuit").toBeGreaterThan(0);
    });

    it("puts the battery on PWR and GND the moment it is placed, and keeps it there through Route", () => {
      // a lone battery routes no traces, but its terminals are stored as PWR and GND and editable
      const { modal } = openOn(grid2x2());
      modal.selectTool("battery");
      tapFlat(modal, { x: 0.5, y: 0.5 });
      expect(netCounts(modal).PWR).toBe(1);
      expect(netCounts(modal).GND).toBe(1);

      route(modal);
      expect(modal.routed.traces, "this test is about a plan with no copper in it").toHaveLength(0);
      expect(netCounts(modal).PWR).toBe(1);
      expect(netCounts(modal).GND).toBe(1);
      // one row each: the derived pair yields to the battery's own terminals
    });

    it("claims nothing before anything is routed", () => {
      // A row saying PWR where the copper never arrived is worse than an absent row.
      const { modal } = openOn(grid2x2());
      expect(modal.routed.traces).toHaveLength(0);
      const counts = netCounts(modal);
      expect(counts.PWR ?? 0).toBe(0);
      expect(counts.GND ?? 0).toBe(0);
    });

    it("keeps the derived rows out of the circuit, and out of the store", () => {
      // derived rows must never be saved, or the stored value and the router's flip[] drift apart
      const { modal, edits } = openOn(grid2x2());
      modal.selectTool("battery");
      tapFlat(modal, { x: 0.5, y: 0.5 });
      modal.selectTool("led");
      tapFlat(modal, modal.gaps[0].point);
      route(modal);
      expect(netCounts(modal).PWR).toBeGreaterThan(0); // the rows are really there...

      // no derived rows stored. Battery terminals are, LED ones belong to the router
      const stored = (modal.circuit.terminals ?? []) as any[];
      expect(stored.every((t) => t.part === -1), "a derived row was written to the circuit").toBe(true);
      const sent = edits[edits.length - 1] as any;
      expect((sent.terminals ?? []).every((t: any) => t.part === -1), "a derived row reached the store")
        .toBe(true);
    });

    it("does not let an edit elsewhere write the derived rows into the circuit", () => {
      // assignPad and deleteNet must rebuild from stored terminals
      const { modal } = openOn(grid2x2());
      modal.selectTool("battery");
      tapFlat(modal, { x: 0.5, y: 0.5 });
      modal.selectTool("led");
      tapFlat(modal, modal.gaps[0].point);

      // deleting GND drops the battery's minus terminal but must not add a row for the LED
      const gnd = modal.circuit.nets.findIndex((n: any) => n.id === "gnd");
      modal.overlay.querySelectorAll(".el-net-del")[gnd].dispatch("click", {});

      const stored = (modal.circuit.terminals ?? []) as any[];
      expect(stored.map((t) => `${t.part}:${t.pad}`), "an edit persisted the derived rows")
        .toEqual(["-1:+"]);
    });
  });

  describe("an LED placed on a tile", () => {
    /** Arm the LED tool in free mode to place on a tile */
    function armFreeLed(modal: any): void {
      modal.selectTool("led");
      const seat = modal.overlay.querySelectorAll(".el-place").find((b: any) => b.dataset.place === "free");
      expect(seat, "no free-placement control").toBeTruthy();
      seat.dispatch("click", {});
    }

    it("lands unwired, because placing a part and wiring it are two decisions", () => {
      // a free LED lands unwired: a stored default PWR/GND looked like the author's choice
      const { modal } = openOn(grid2x2());
      armFreeLed(modal);
      tapFlat(modal, { x: 0.5, y: 0.5 });

      expect(modal.circuit.parts).toHaveLength(1);
      expect(modal.circuit.terminals ?? [], "the LED arrived already wired").toHaveLength(0);
      // its pads are still there to wire
      expect(terminals(componentById("LED_1206")!.footprint).length).toBe(2);
    });

    it("is counted, in the status line and for the Route strip", () => {
      // count library LEDs too (#57)
      const { modal } = openOn(grid2x2());
      armFreeLed(modal);
      tapFlat(modal, { x: 0.5, y: 0.5 });
      expect(modal.circuit.parts).toHaveLength(1);
      expect(modal.overlay.querySelector(".el-status").textContent).toMatch(/^1 LED · /);
      // under Manual it is unplanned and the route hint shows
      expect(modal.overlay.querySelector(".el-route-hint").hidden).toBe(false);
    });

    it("stores nothing for an LED on a hinge, whose polarity is the router's to decide", () => {
      // a hinge LED's PWR/GND membership is shown but never stored, leg polarity is a router output (flip[])
      // checked through the round trip since cloneCircuit carries unknown fields
      const { modal, edits } = openOn(grid2x2());
      modal.selectTool("led");
      tapFlat(modal, modal.gaps[0].point);
      expect(modal.circuit.leds, "no hinge LED was placed").toHaveLength(1);

      expect(modal.circuit.terminals ?? [], "a hinge LED wrote terminals into the circuit").toHaveLength(0);
      const sent = edits[edits.length - 1] as any;
      expect(sent.terminals ?? [], "terminals for a hinge LED reached the store").toHaveLength(0);
    });

    it("defaults nothing for a part from the palette either, by the other placement path", () => {
      // no part gets a default netlist. Covers the palette path, which writes circuit.parts separately
      const { modal } = openOn(grid2x2());
      modal.selectTool("battery");
      tapFlat(modal, { x: 0.5, y: 0.5 });
      const at = { x: 0.5, y: 0.5 };
      const select = modal.overlay.querySelector(".el-part");
      select.value = "R_1206";
      select.dispatch("change", {});
      tapFlat(modal, at);

      const parts = modal.circuit.parts ?? [];
      expect(parts.length, "no resistor was placed at all").toBeGreaterThan(0);
      const last = parts.length - 1;
      expect(modal.circuit.terminals.filter((t: any) => t.part === last)).toHaveLength(0);
    });
  });

  describe("the round trip to the store", () => {
    /**
     * Circuit with every optional field set, to catch fields cloneCircuit drops.
     * Adding a field to Circuit means adding it here.
     */
    function fullCircuit(): any {
      return {
        leds: [{ a: 0, b: 1, flip: true, component: "LED_0603" }],
        battery: { face: 2 },
        resistors: [{ x: 1, y: 2, flip: true }],
        switches: [{ x: 3, y: 4, flip: false }],
        parts: [{ component: "C_1206", x: 5, y: 6, flip: true, free: true, rot: 90 }],
        nets: [{ id: "n1", name: "SDA", color: "#ff8800" }],
        terminals: [{ part: 0, pad: "1", net: "n1" }],
        wires: [{
          id: "w1",
          // every vertex kind, so a clone that flattens one to a point fails
          pts: [
            { kind: "free", x: 0, y: 0 },
            { kind: "pad", part: 0, pad: "1" },
            { kind: "led", led: 0, leg: 1 },
            { kind: "battery", side: "pwr" },
          ],
          net: "n1",
          width: 2,
        }],
      };
    }

    it("hands the store every field it was given, and shares none of them", () => {
      const { modal, edits } = openOn(grid2x2());
      const full = fullCircuit();
      modal.circuit = full;
      modal.emit();

      const sent = edits[edits.length - 1] as any;
      // Every field arrives...
      expect(Object.keys(sent).sort(), "the clone dropped or invented a field").toEqual(
        Object.keys(full).sort(),
      );
      // ...with its value intact...
      expect(sent).toEqual(full);
      // no array shared with the modal's circuit
      for (const key of Object.keys(full)) {
        if (Array.isArray(full[key]) && full[key].length > 0) {
          expect(sent[key], `${key} is the same array`).not.toBe(full[key]);
          expect(sent[key][0], `${key}[0] is the same object`).not.toBe(full[key][0]);
        }
      }
      expect(sent.battery, "battery is the same object").not.toBe(full.battery);
    });

    it("carries a field the clone has never heard of, rather than dropping it", () => {
      // unknown fields survive since cloneCircuit spreads what it does not name (by reference)
      const { modal, edits } = openOn(grid2x2());
      modal.circuit = { ...fullCircuit(), somethingNobodyHasWrittenYet: 42 };
      modal.emit();

      const sent = edits[edits.length - 1] as any;
      expect(sent.somethingNobodyHasWrittenYet, "an unknown field was silently dropped").toBe(42);
    });
  });

  describe("the toolbar", () => {
    it("draws every set of mutually exclusive choices as one segmented control", () => {
      // each set of choices must be one segmented control, no loose buttons
      // read from the markup string since the mock DOM flattens innerHTML
      const { modal } = openOn(grid2x2());
      const html = modal.overlay.innerHTML as string;
      const inSegment = (at: number): boolean => {
        const opened = html.lastIndexOf('<span class="el-seg"', at);
        const closed = html.lastIndexOf("</span>", at);
        return opened !== -1 && opened > closed;
      };
      for (const cls of ["el-tool", "el-place", "el-view", "el-mirror", "el-auto", "el-face"]) {
        const found = [...html.matchAll(new RegExp(`class="${cls}"`, "g"))];
        expect(found.length, `no .${cls} buttons at all`).toBeGreaterThan(0);
        for (const m of found) {
          expect(
            inSegment(m.index!),
            `a .${cls} mode button sits loose outside a segmented control`,
          ).toBe(true);
        }
      }
    });

    it("does not label two different groups with the same word", () => {
      // no caption may repeat across the top bar and side rails
      // the pads title is excluded, it shows the selected part's name
      const { modal } = openOn(grid2x2());
      const captions = [
        ...modal.overlay.querySelectorAll(".el-group-label"),
        ...modal.overlay.querySelectorAll(".el-side-title")
          .filter((l: any) => !String(l.className ?? "").includes("el-pad-part")),
      ];
      const labels = captions
        .map((l: any) => String(l.textContent).trim())
        .filter((t: string) => t.length > 0);
      expect(new Set(labels).size, `duplicate group captions: ${labels.join(", ")}`).toBe(labels.length);
    });
  });

  describe("when the copper is re-planned", () => {
    /** The grid with an LED placed, so there is copper to go stale */
    function withCopper(): { modal: any; edits: unknown[] } {
      const got = openOn(grid2x2());
      got.modal.selectTool("battery");
      tapFlat(got.modal, { x: 0.5, y: 0.5 });
      got.modal.selectTool("led");
      tapFlat(got.modal, { x: 1, y: 0.5 });
      route(got.modal); // the battery and the LED are the PWR/GND rails, planned on request
      return got;
    }

    /** Press a toolbar button by class */
    function press(modal: any, cls: string, i = 0): void {
      modal.overlay.querySelectorAll(`.${cls}`)[i].dispatch("click", {});
    }

    it("clear routes empties the traces and keeps the parts, the nets and the hand-drawn wires", () => {
      const { modal } = withCopper();
      const wire = { id: "w1", pts: [{ x: 0.2, y: 1.4 }, { x: 0.8, y: 1.4 }] };
      modal.circuit = { ...modal.circuit, wires: [wire] };
      expect(modal.routed.traces.length).toBeGreaterThan(0);
      const leds = modal.circuit.leds.length, nets = modal.circuit.nets;
      press(modal, "el-route-clear");
      expect(modal.routed.traces).toHaveLength(0);
      expect(modal.circuit.leds).toHaveLength(leds);
      expect(modal.circuit.nets).toEqual(nets);
      expect(modal.circuit.wires).toEqual([wire]);
      expect(modal.circuit.battery).toBeTruthy();
      // The plan is gone, so the Route button and the strip say so.
      expect(modal.stale).toBe(true);
    });

    it("re-plans a part seated in a run on the spot once Auto is turned on", () => {
      // placing a part in a run plans at once under Auto. So does an LED or battery once both exist
      const { modal } = withCopper();
      auto(modal);
      const before = modal.routed.traces.length;
      expect(before).toBeGreaterThan(0);
      const run = modal.routed.traces[0];
      modal.selectTool("resistor");
      tapFlat(modal, run.pts[Math.floor(run.pts.length / 2)]);
      expect(modal.circuit.resistors).toHaveLength(1);
      expect(modal.routed.traces.length).not.toBe(before);
      expect(modal.stale).toBe(false);
    });

    it("leaves the shortcuts alone while the author is typing in the sidebar", () => {
      // shortcuts are on document, so typing in a name box must not trigger them (R rotated, Backspace deleted)
      const { modal } = withCopper();
      auto(modal); // so a shortcut that DID fire would visibly re-plan, not merely repaint
      modal.selectTool("led");
      tapFlat(modal, { x: 1, y: 0.5 }); // select the LED placed by the fixture
      expect(modal.selected).toBeTruthy();
      const leds = modal.circuit.leds.length;
      const box = modal.overlay.querySelector(".el-net-new");

      for (const key of ["P", "W", "R", "Backspace", "Delete"]) {
        (globalThis as any).document.dispatch("keydown", { key, target: box });
      }
      expect(modal.circuit.leds, "a shortcut fired from inside a text box").toHaveLength(leds);
      expect(modal.circuit.leds[0].flip, "R turned the LED round while it was being typed").toBeUndefined();

      // And the same keys outside a box still do their job.
      (globalThis as any).document.dispatch("keydown", { key: "r" });
      expect(modal.circuit.leds[0].flip).toBeTypeOf("boolean");
    });

    it("does not greet a freshly opened editor with copper it calls out of date", () => {
      // opening the page is not an edit, so copper is not stale
      const { modal } = openOn(grid2x2());
      expect(modal.stale).toBe(false);
      expect(modal.statusEl.textContent).not.toContain("out of date");
      expect(modal.overlay.querySelector(".el-route").classList.contains("is-stale")).toBe(false);
    });

    it("plans nothing at all by default, whatever the edit — Manual is where the editor starts", () => {
      // Manual by default: edits never plan, only Route does
      const { modal } = withCopper();
      expect(modal.autoRoute).toBe(false);
      const kept = modal.routed;
      const run = modal.routed.traces[0];
      modal.selectTool("resistor");
      tapFlat(modal, run.pts[Math.floor(run.pts.length / 2)]);
      expect(modal.circuit.resistors, "the edit did not land").toHaveLength(1);
      expect(modal.routed, "a placement re-planned the copper on its own").toBe(kept);
      expect(modal.stale).toBe(true);
      expect(modal.statusEl.textContent).toContain("out of date");

      press(modal, "el-route");
      expect(modal.routed).not.toBe(kept);
      expect(modal.stale).toBe(false);
    });

    it("plans under Auto when an LED or the battery joins rails that already have both", () => {
      // #37: once there is an LED and a battery, Auto plans placements at once
      const { modal } = withCopper();
      auto(modal);
      const kept = modal.routed;
      modal.selectTool("led");
      tapFlat(modal, { x: 0.5, y: 1 }); // a second hinge
      expect(modal.circuit.leds, "the edit did not land").toHaveLength(2);
      expect(modal.routed, "placing an LED did not re-plan the rails").not.toBe(kept);
      expect(modal.stale).toBe(false);
      expect(modal.statusEl.textContent).not.toContain("out of date");
    });

    it("plans under Auto the moment the battery joins an LED", () => {
      const { modal } = openOn(grid2x2());
      auto(modal);
      modal.selectTool("led");
      tapFlat(modal, { x: 1, y: 0.5 });
      modal.selectTool("battery");
      tapFlat(modal, { x: 0.5, y: 0.5 });
      expect(modal.circuit.battery, "the edit did not land").toBeTruthy();
      expect(modal.stale).toBe(false);
      expect(modal.routed.traces.length).toBeGreaterThan(0);
      expect(modal.statusEl.textContent).not.toContain("out of date");
    });

    it("waits under Auto while there is only an LED, and says what it is waiting for", () => {
      // nothing to draw: no plan and no leftover netlist fault
      const { modal } = openOn(grid2x2());
      auto(modal);
      const kept = modal.routed;
      modal.selectTool("led");
      tapFlat(modal, { x: 1, y: 0.5 });
      expect(modal.circuit.leds, "the edit did not land").toHaveLength(1);
      expect(modal.routed, "an LED with no battery was planned").toBe(kept);
      expect(modal.stale).toBe(true);
      const msg = modal.statusEl.textContent;
      expect(msg).toContain("copper is planned once there is an LED and a battery — or press Route");
      expect(msg).not.toContain("netlist fault");
      expect(msg).not.toContain("out of date");
    });

    it("still waits for Route under Manual when the battery joins an LED", () => {
      const { modal } = openOn(grid2x2());
      const kept = modal.routed;
      modal.selectTool("led");
      tapFlat(modal, { x: 1, y: 0.5 });
      modal.selectTool("battery");
      tapFlat(modal, { x: 0.5, y: 0.5 });
      expect(modal.circuit.battery, "the edit did not land").toBeTruthy();
      expect(modal.routed, "Manual planned on its own").toBe(kept);
      expect(modal.stale).toBe(true);
      expect(modal.statusEl.textContent).toContain("copper is out of date — press Route");
    });

    it("leaves the copper alone under Manual, and says the drawing is out of date", () => {
      // Manual keeps the old plan and marks it stale in the status line and Route button
      const { modal } = withCopper();
      const kept = modal.routed;
      press(modal, "el-auto", 1); // Manual
      modal.selectTool("led");
      tapFlat(modal, { x: 0.5, y: 1 });
      expect(modal.circuit.leds).toHaveLength(2); // the edit landed
      expect(modal.routed, "the plan is the one from before the edit").toBe(kept);
      expect(modal.stale).toBe(true);
      expect(modal.statusEl.textContent).toContain("out of date");
      expect(modal.overlay.querySelector(".el-route").classList.contains("is-stale")).toBe(true);
    });

    it("plans on request, without calling that an edit", () => {
      // Route changes no circuit, so no edit goes to the store
      const { modal, edits } = withCopper();
      press(modal, "el-auto", 1);
      modal.selectTool("led");
      tapFlat(modal, { x: 0.5, y: 1 });
      const n = edits.length;
      press(modal, "el-route");
      expect(modal.stale).toBe(false);
      expect(modal.routed.traces.length).toBeGreaterThan(0);
      expect(edits).toHaveLength(n);
      expect(modal.statusEl.textContent).not.toContain("out of date");
    });

    it("re-plans the moment Auto is turned back on", () => {
      // otherwise the mode claims live copper while the screen shows stale copper
      const { modal } = withCopper();
      press(modal, "el-auto", 1);
      modal.selectTool("led");
      tapFlat(modal, { x: 0.5, y: 1 });
      expect(modal.stale).toBe(true);
      press(modal, "el-auto", 0); // Auto
      expect(modal.stale).toBe(false);
      expect(modal.autoRoute).toBe(true);
    });

    it("clears the copper on Clear all whatever the mode says", () => {
      // Clear removes the copper too
      const { modal } = withCopper();
      press(modal, "el-auto", 1);
      press(modal, "el-clear");
      expect(modal.circuit.leds).toEqual([]);
      expect(modal.routed.traces).toEqual([]);
      expect(modal.stale).toBe(false);
    });
  });

  describe("sides", () => {
    /** Press a toolbar button by class */
    function press(modal: any, cls: string, i = 0): void {
      modal.overlay.querySelectorAll(`.${cls}`)[i].dispatch("click", {});
    }

    it("opens on the inside, and keeps each side's circuit independent across a switch", () => {
      const { modal } = openOn(grid2x2());
      expect(modal.side).toBe("inside");

      modal.selectTool("battery");
      tapFlat(modal, { x: 0.5, y: 0.5 });
      expect(modal.circuit.battery).toEqual({ face: 0 });

      // outside starts as its own empty circuit
      press(modal, "el-face", 1); // Outside
      expect(modal.side).toBe("outside");
      expect(modal.circuit.battery).toBeNull();

      modal.selectTool("battery");
      tapFlat(modal, { x: 1.5, y: 0.5 }); // a different tile, so the two batteries are distinguishable
      expect(modal.circuit.battery).toEqual({ face: 1 });

      // back inside, the battery is where it was left
      press(modal, "el-face", 0); // Inside
      expect(modal.side).toBe("inside");
      expect(modal.circuit.battery).toEqual({ face: 0 });
    });

    it("tells the controller which side each edit is on, and which side is open after a switch", () => {
      const { document } = installDom();
      const modal = new ElectronicsModal() as any;
      modal.mountTrigger(document.createElement("div") as unknown as HTMLElement);
      const edits: [any, string][] = [];
      modal.onEdit((c: unknown, side: string) => edits.push([c, side]));
      modal.setEnabled(true);
      modal.setPattern(grid2x2());
      modal.open();

      modal.selectTool("battery");
      tapFlat(modal, { x: 0.5, y: 0.5 });
      expect(edits.at(-1)![1]).toBe("inside");

      // a side switch is reported so the 3D view follows the editor
      press(modal, "el-face", 1);
      expect(edits.at(-1)![1]).toBe("outside");
      expect(edits.at(-1)![0].battery).toBeNull();

      modal.selectTool("battery");
      tapFlat(modal, { x: 1.5, y: 0.5 });
      expect(edits.at(-1)).toEqual([expect.objectContaining({ battery: { face: 1 } }), "outside"]);

      press(modal, "el-face", 0);
      expect(edits.at(-1)).toEqual([expect.objectContaining({ battery: { face: 0 } }), "inside"]);
    });

    it("keeps each side's routed plan and stale flag separate", () => {
      // Manual, so switching sides cannot re-plan. Checks each side's plan and stale flag survive untouched
      const { modal } = openOn(grid2x2());
      press(modal, "el-auto", 1); // Manual
      modal.selectTool("battery");
      tapFlat(modal, { x: 0.5, y: 0.5 });
      modal.selectTool("led");
      tapFlat(modal, { x: 1, y: 0.5 });
      expect(modal.stale, "an edit under Manual marks the side stale").toBe(true);
      press(modal, "el-route"); // plan the inside once, on request
      const insidePlan = modal.routed;
      expect(insidePlan.traces.length).toBeGreaterThan(0);
      expect(modal.stale).toBe(false);

      press(modal, "el-face", 1); // outside: empty and never planned
      expect(modal.routed.traces).toEqual([]);
      expect(modal.stale).toBe(false);

      press(modal, "el-face", 0); // inside: untouched
      expect(modal.routed).toBe(insidePlan);
      expect(modal.stale).toBe(false);
    });

    it("exports either side without switching to it first", () => {
      const anchors: any[] = [];
      const { modal } = openOn(grid2x2());
      const origCreate = (globalThis as any).document.createElement;
      (globalThis as any).document.createElement = (tag: string) => {
        const el = origCreate.call((globalThis as any).document, tag);
        if (tag === "a") anchors.push(el);
        return el;
      };
      (globalThis as any).URL = { createObjectURL: () => "blob:mock", revokeObjectURL: () => {} };
      (globalThis as any).Blob = class { constructor(readonly parts: any[]) {} };

      // place on the outside under Manual without routing, then switch to the empty inside
      press(modal, "el-face", 1);
      press(modal, "el-auto", 1); // Manual
      modal.selectTool("battery");
      tapFlat(modal, { x: 0.5, y: 0.5 });
      modal.selectTool("led");
      tapFlat(modal, { x: 1, y: 0.5 });
      expect(modal.routed.traces, "outside was never routed on request").toEqual([]);
      press(modal, "el-face", 0); // back to the (empty) inside
      expect(modal.side).toBe("inside");

      // exporting outside strips plans it on demand without switching the editor's side
      press(modal, "el-export", 1); // Strips SVG, outside
      expect(modal.side, "export must not leave the editor on the other side").toBe("inside");
      expect(anchors).toHaveLength(1);
      expect(anchors[0].download).toBe("kiri-outside-copper.svg");
      expect(modal.statusEl.textContent).toContain("strip");

      // The inside, still empty, correctly reports nothing to export.
      press(modal, "el-export", 0); // Strips SVG, inside
      expect(modal.statusEl.textContent).toContain("Nothing to export on the inside");

      (globalThis as any).document.createElement = origCreate;
      delete (globalThis as any).URL;
      delete (globalThis as any).Blob;
    });

    it("resets both sides on a new pattern", () => {
      const { modal } = openOn(grid2x2());
      modal.selectTool("battery");
      tapFlat(modal, { x: 0.5, y: 0.5 });
      press(modal, "el-face", 1);
      modal.selectTool("battery");
      tapFlat(modal, { x: 1.5, y: 0.5 });
      expect(modal.circuit.battery).not.toBeNull();

      modal.setPattern(grid2x2()); // a different FoldFile object, same shape
      expect(modal.circuit.battery, "outside not cleared by a new pattern").toBeNull();
      press(modal, "el-face", 0);
      expect(modal.circuit.battery, "inside not cleared by a new pattern").toBeNull();
      // setPattern does not silently change which side is being viewed.
      press(modal, "el-face", 1);
      expect(modal.side).toBe("outside");
    });
  });

  describe("as a page rather than a dialog", () => {
    it("is a region on the page, and claims nothing about the rest of it", () => {
      // a page must not claim role="dialog" aria-modal, that hides the header from screen readers
      const { modal } = openOn(grid2x2());
      const shell = modal.overlay.innerHTML as string;
      expect(modal.overlay.className).toContain("el-page");
      expect(modal.overlay.className, "still an overlay over the app").not.toContain("sim-overlay");
      expect(shell).not.toContain("aria-modal");
      expect(shell).not.toContain('role="dialog"');
      // no close button, a page is left via Back
      expect(shell).toContain("el-back");
      expect(shell).not.toContain('aria-label="Close"');
    });

    it("takes the model page down while it is up, and gives it back on the way out", () => {
      // hidden by a body class, never moved: layout is bound to #app and the viewer iframe reloads if re-parented
      const { modal } = openOn(grid2x2());
      const body = (globalThis as any).document.body;
      expect(body.classList.contains("is-electronics")).toBe(true);
      expect(modal.trigger.classList.contains("is-active"), "the nav link does not say where you are").toBe(true);

      modal.close();
      expect(body.classList.contains("is-electronics")).toBe(false);
      expect(modal.trigger.classList.contains("is-active")).toBe(false);
    });

    it("opens at its own URL, and the browser's Back leaves it", () => {
      const loc = { hash: "#/" };
      (globalThis as any).location = loc;
      const { document } = installDom();
      const listeners: (() => void)[] = [];
      (globalThis as any).window = { addEventListener: (_t: string, fn: () => void) => listeners.push(fn) };
      const modal = new ElectronicsModal() as any;
      modal.mountTrigger(document.createElement("div") as unknown as HTMLElement);
      modal.setPattern(grid2x2());

      modal.open();
      expect(loc.hash, "the editor did not put itself in the address bar").toBe("#/electronics");
      expect(modal.overlay.hidden).toBe(false);

      // browser back: hash returns to the model page and hashchange fires
      loc.hash = "#/";
      for (const fn of listeners) fn();
      expect(modal.overlay.hidden, "Back left the editor showing").toBe(true);
      expect((globalThis as any).document.body.classList.contains("is-electronics")).toBe(false);

      // ...and Forward brings it back, without the trigger being clicked again.
      loc.hash = "#/electronics";
      for (const fn of listeners) fn();
      expect(modal.overlay.hidden).toBe(false);

      delete (globalThis as any).location;
    });

    it("starts on the editor when the page is loaded straight at its URL", () => {
      // a pasted or bookmarked #/electronics must open the editor
      (globalThis as any).location = { hash: "#/electronics" };
      installDom();
      const modal = new ElectronicsModal() as any;
      expect(modal.overlay.hidden).toBe(false);
      delete (globalThis as any).location;
    });
  });

  it("draws a placed LED immediately, as the footprint that will be cut", () => {
    // drawn as the library part through partSvg, same as what gets cut
    const { modal, edits } = openOn(grid2x2());

    modal.selectTool("led");
    const base = edits.length;
    const gap = modal.gaps[0];
    tapFlat(modal, gap.point);

    expect(edits).toHaveLength(base + 1);
    expect((edits[base] as any).leds).toHaveLength(1);
    // two pads in PCB copper and mask, inside the copper layer
    expect(modal.svg.innerHTML).toContain('<g id="F.Cu">');
    expect(modal.svg.innerHTML).toContain(PCB_COLOURS.mask);
    expect(modal.drawnParts().map((d: any) => d.component)).toEqual(["LED_1206"]);
    expect(modal.drawnParts()[0].shape.leads).toHaveLength(2);
    // And nothing is left of the bespoke marker it used to be drawn as.
    expect(modal.svg.innerHTML).not.toContain("el-led-pwr");
    expect(modal.svg.innerHTML).not.toContain("el-led-gnd");
    expect(modal.svg.innerHTML).not.toContain("el-led-body");
  });

  it("selects an LED when it is tapped, and removes it on Delete", () => {
    // tapping an LED selects it so it can be turned round, it doesn't delete
    const { modal } = openOn(grid2x2());
    modal.selectTool("led");
    const gap = modal.gaps[0];
    tapFlat(modal, gap.point);
    expect(modal.circuit.leds).toHaveLength(1);

    tapFlat(modal, gap.point);
    expect(modal.circuit.leds, "a second tap selects rather than deletes").toHaveLength(1);
    expect(modal.selected).toEqual({ kind: "led", index: 0 });
    expect(modal.svg.innerHTML).toContain("el-led-selected");

    (globalThis as any).document.dispatch("keydown", { key: "Delete" });
    expect(modal.circuit.leds).toHaveLength(0);
    expect(modal.selected).toBeNull();
  });

  it("turns the selected LED round on R, and fixes that orientation", () => {
    const { modal } = openOn(grid2x2());
    auto(modal); // the router's own output is what this test is about
    modal.selectTool("battery");
    tapFlat(modal, { x: 0.5, y: 0.5 });
    modal.selectTool("led");
    tapFlat(modal, modal.gaps[0].point);
    route(modal);

    const before = modal.routed.pads[0];
    (globalThis as any).document.dispatch("keydown", { key: "r" });

    // pads swapped, and the flip is stored on the LED so the router keeps it
    const after = modal.routed.pads[0];
    expect(after.pwr).toEqual(before.gnd);
    expect(after.gnd).toEqual(before.pwr);
    expect(modal.circuit.leds[0].flip).toBeTypeOf("boolean");

    // pressing again hands orientation back to the router, since a forced flip can cause crossings
    (globalThis as any).document.dispatch("keydown", { key: "r" });
    expect(modal.circuit.leds[0].flip).toBeUndefined();
    expect(modal.routed.pads[0].pwr).toEqual(before.pwr);
  });

  it("says what to do when R is pressed with nothing selected", () => {
    const { modal } = openOn(grid2x2());
    (globalThis as any).document.dispatch("keydown", { key: "r" });
    expect(modal.statusEl.textContent).toContain("select a component first");
  });

  it("exports the copper as a download, and says what there is to cut", () => {
    const anchors: any[] = [];
    const { modal } = openOn(grid2x2());
    const origCreate = (globalThis as any).document.createElement;
    (globalThis as any).document.createElement = (tag: string) => {
      const el = origCreate.call((globalThis as any).document, tag);
      if (tag === "a") anchors.push(el);
      return el;
    };
    (globalThis as any).URL = { createObjectURL: () => "blob:mock", revokeObjectURL: () => {} };
    (globalThis as any).Blob = class { constructor(readonly parts: any[]) {} };

    // nothing placed: say so, no empty download
    modal.overlay.querySelector(".el-export").dispatch("click", {});
    expect(anchors).toHaveLength(0);
    expect(modal.statusEl.textContent).toContain("Nothing to export");
    // ...and says it under the export buttons too, where the person who pressed one is looking, not only in the
    // line at the foot of the page.
    const note = modal.overlay.querySelector(".el-export-note");
    expect(note.hidden).toBe(false);
    expect(note.textContent).toContain("Nothing to export on the inside");

    modal.selectTool("battery");
    tapFlat(modal, { x: 0.5, y: 0.5 });
    // Placing something is an edit, and the refusal no longer describes the sheet: it goes.
    expect(note.hidden, "a stale refusal outlived the edit").toBe(true);
    expect(note.textContent).toBe("");
    modal.selectTool("led");
    tapFlat(modal, modal.gaps[0].point);

    // one Strips button per side, the first is inside
    modal.overlay.querySelector(".el-export").dispatch("click", {});
    expect(anchors).toHaveLength(1);
    expect(anchors[0].download).toBe("kiri-inside-copper.svg");
    expect(modal.statusEl.textContent).toContain("strip");
    expect(note.hidden, "a saved file left a refusal showing").toBe(true);

    (globalThis as any).document.createElement = origCreate;
    delete (globalThis as any).URL;
    delete (globalThis as any).Blob;
  });

  it("draws the carrier frame only in carrier view, and marks the active mode", () => {
    const { modal } = openOn(grid2x2());
    modal.selectTool("battery");
    tapFlat(modal, { x: 0.5, y: 0.5 });
    modal.selectTool("led");
    tapFlat(modal, modal.gaps[0].point);
    route(modal);

    // Strips view: copper, no frame.
    expect(modal.svg.innerHTML).toContain("el-tape");
    expect(modal.svg.innerHTML).not.toContain("el-carrier");

    modal.selectView("carrier");
    expect(modal.svg.innerHTML).toContain("el-carrier");
    expect(modal.svg.innerHTML).toContain("el-carrier-tab");
    expect(modal.svg.innerHTML).toContain("el-tape"); // the traces are still shown, inside the frame
    // mock DOM can't see innerHTML elements, so check the drawing changes and skip the button highlight

    modal.selectView("strips");
    expect(modal.svg.innerHTML).not.toContain("el-carrier");
  });

  it("marks the view button that was pressed as the active one", () => {
    const { modal } = openOn(grid2x2());
    const views = modal.overlay.querySelectorAll(".el-view");
    for (const i of [1, 0]) {
      views[i].dispatch("click", {});
      expect(views.map((b: any) => b.classList.contains("is-active"))).toEqual(views.map((_: any, j: number) => j === i));
    }
  });

  it("exports the carrier as its own file", () => {
    const anchors: any[] = [];
    const { modal } = openOn(grid2x2());
    const origCreate = (globalThis as any).document.createElement;
    (globalThis as any).document.createElement = (tag: string) => {
      const el = origCreate.call((globalThis as any).document, tag);
      if (tag === "a") anchors.push(el);
      return el;
    };
    (globalThis as any).URL = { createObjectURL: () => "blob:mock", revokeObjectURL: () => {} };
    (globalThis as any).Blob = class { constructor(readonly parts: any[]) {} };

    modal.selectTool("battery");
    tapFlat(modal, { x: 0.5, y: 0.5 });
    modal.selectTool("led");
    tapFlat(modal, modal.gaps[0].point);

    // first (inside) Carrier button
    modal.overlay.querySelector(".el-export-carrier").dispatch("click", {});
    expect(anchors).toHaveLength(1);
    expect(anchors[0].download).toBe("kiri-inside-copper-carrier.svg");
    expect(modal.statusEl.textContent).toContain("tab");

    (globalThis as any).document.createElement = origCreate;
    delete (globalThis as any).URL;
    delete (globalThis as any).Blob;
  });

  it("treats a drag as a pan, not a placement", () => {
    const { modal, edits } = openOn(grid2x2());
    modal.selectTool("battery");
    const base = edits.length;
    const svg = modal.svg;
    svg.dispatch("pointerdown", { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    svg.dispatch("pointermove", { button: 0, clientX: 90, clientY: 90, pointerId: 1 });
    svg.dispatch("pointerup", { button: 0, clientX: 90, clientY: 90, pointerId: 1 });
    expect(edits).toHaveLength(base); // no new edit: the drag panned
  });

  it("frames the whole drawing on a pattern the print size scales up", () => {
    // framing and zoom clamp must use the printScale-scaled box (65x here), or Fit shows an empty corner
    const fold = grid2x2();
    const { modal } = openOn(fold);
    const k = printScale(fold);
    expect(k, "fixture must actually exercise the scaling").toBeGreaterThan(1);

    const MARGIN = 8;
    const b = modal.bounds;
    // Where `tp()` puts the pattern: scaled by k, offset by the margin.
    const drawnW = (b.maxX - b.minX) * k, drawnH = (b.maxY - b.minY) * k;

    const box = (): number[] => (modal.svg.getAttribute("viewBox") as string).split(" ").map(Number);
    modal.overlay.querySelector(".el-fit").dispatch("click", {});
    const [vx, vy, vw, vh] = box();
    expect(vx, "Fit crops the left of the drawing").toBeLessThanOrEqual(MARGIN);
    expect(vy, "Fit crops the top of the drawing").toBeLessThanOrEqual(MARGIN);
    expect(vx + vw, "Fit crops the right of the drawing").toBeGreaterThanOrEqual(MARGIN + drawnW);
    expect(vy + vh, "Fit crops the bottom of the drawing").toBeGreaterThanOrEqual(MARGIN + drawnH);

    // zoom out can still reach the whole sheet, the clamp uses the same box
    for (let i = 0; i < 30; i++) modal.zoomBy(1 / 1.12);
    expect(box()[2], "zoom-out clamped tighter than the drawing").toBeGreaterThanOrEqual(drawnW);
  });

  describe("mirroring", () => {
    /** Tap at a client point, identity mock CTM makes it a world point */
    const tapWorld = (modal: any, x: number, y: number): void => {
      modal.svg.dispatch("pointerdown", { button: 0, clientX: x, clientY: y, pointerId: 1 });
      modal.svg.dispatch("pointerup", { button: 0, clientX: x, clientY: y, pointerId: 1 });
    };

    it("draws the mirrored layout, not just exports one", () => {
      // canvas must mirror with the file or parts placed on screen come out reversed on the mat
      const { modal } = openOn(grid2x2());
      modal.selectTool("battery");
      tapFlat(modal, { x: 0.5, y: 0.5 });
      const plain = modal.svg.innerHTML;

      modal.toggleMirror("x");
      expect(modal.svg.innerHTML).not.toBe(plain);

      // Reflection is its own inverse: flipping back restores exactly what was there.
      modal.toggleMirror("x");
      expect(modal.svg.innerHTML).toBe(plain);
    });

    it("still places parts where the cursor is once the view is mirrored", () => {
      // tp and clientToFlat must agree on mirroring, or taps land on the tile's mirrored twin
      const { modal, edits } = openOn(grid2x2());
      modal.selectTool("battery");

      // Face 0 in the unmirrored view, tapped through the plain transform.
      tapFlat(modal, { x: 0.5, y: 0.5 });
      const target = modal.tp({ x: 0.5, y: 0.5 });
      expect((edits[edits.length - 1] as any).battery).toEqual({ face: 0 });

      modal.toggleMirror("x");
      // Same tile, now drawn somewhere else. Tap where it is drawn now.
      const moved = modal.tp({ x: 0.5, y: 0.5 });
      expect(moved.x).not.toBeCloseTo(target.x, 6);
      const before = edits.length;
      tapWorld(modal, moved.x, moved.y);

      // tapping the battery's tile toggles it off, so the click resolved to face 0
      expect(edits).toHaveLength(before + 1);
      expect((edits[before] as any).battery).toBeNull();
    });

    it("shows which way it is flipped, and says so on the file it saves", () => {
      const { modal } = openOn(grid2x2());
      const btnX = modal.overlay.querySelector(".el-mirror");
      expect(btnX.classList.contains("is-active")).toBe(false);

      btnX.dispatch("click", {});
      expect(btnX.classList.contains("is-active")).toBe(true);
      expect(btnX.getAttribute("aria-pressed")).toBe("true");

      // And the saved file is named and reported as mirrored.
      const anchors: any[] = [];
      const origCreate = (globalThis as any).document.createElement.bind((globalThis as any).document);
      (globalThis as any).document.createElement = (tag: string) => {
        const el = origCreate(tag);
        if (tag === "a") anchors.push(el);
        return el;
      };
      (globalThis as any).URL = { createObjectURL: () => "blob:x", revokeObjectURL: () => {} };
      (globalThis as any).Blob = class {};

      modal.selectTool("battery");
      tapFlat(modal, { x: 0.5, y: 0.5 });
      modal.selectTool("led");
      tapFlat(modal, modal.gaps[0].point);
      modal.overlay.querySelector(".el-export").dispatch("click", {});

      expect(anchors).toHaveLength(1);
      expect(anchors[0].download).toBe("kiri-inside-copper-mirrored-x.svg");
      expect(modal.statusEl.textContent).toContain("mirrored left-right");

      (globalThis as any).document.createElement = origCreate;
      delete (globalThis as any).URL;
      delete (globalThis as any).Blob;
    });
  });

  describe("resistors", () => {
    it("places one on the nearest rail, and draws it straight away", () => {
      const { modal, edits } = openOn(grid2x2());
      modal.selectTool("battery");
      tapFlat(modal, { x: 0.5, y: 0.5 });
      modal.selectTool("led");
      tapFlat(modal, modal.gaps[0].point);
      route(modal);
      expect(modal.routed.traces.length).toBeGreaterThan(0);

      // Somewhere on a run of copper.
      const run = modal.routed.traces[0];
      const at = run.pts[Math.floor(run.pts.length / 2)];
      const base = edits.length;
      modal.selectTool("resistor");
      tapFlat(modal, at);

      const circuit = edits[edits.length - 1] as any;
      expect(edits.length).toBeGreaterThan(base);
      expect(circuit.resistors).toHaveLength(1);
      // On screen, not merely in the circuit: nothing else re-renders the modal.
      expect(modal.svg.innerHTML).toContain('<g id="F.Cu">');
      expect(modal.svg.innerHTML).toContain(PCB_COLOURS.copper);
    });

    it("is drawn at its own footprint's size, not the tape's", () => {
      // size comes from the part's own footprint pad and must not change with the tape
      const measure = (): number => {
        const { modal } = openOn(grid2x2());
        auto(modal); // the router's own output is what this test is about
        modal.selectTool("battery");
        tapFlat(modal, { x: 0.5, y: 0.5 });
        modal.selectTool("led");
        tapFlat(modal, modal.gaps[0].point);
        route(modal);
        const run = modal.routed.traces[0];
        modal.selectTool("resistor");
        tapFlat(modal, run.pts[Math.floor(run.pts.length / 2)]);
        // the LED is in the same list, so filter for the resistor
        const drawn = modal.drawnParts().filter((d: any) => d.component === "R_1206");
        expect(drawn, "no resistor drawn").toHaveLength(1);
        // read from the shape handed to the renderer, since pads draw as true outlines
        const lead = drawn[0].shape.leads[0];
        return Math.hypot(lead.b.x - lead.a.x, lead.b.y - lead.a.y);
      };
      const span = measure();
      expect(span).toBeCloseTo(padSize(padNamed(R_1206, "1")).h, 4);
      // same on a different-size pattern with different tape
      expect(measure()).toBeCloseTo(span, 9);
    });

    it("draws a switch's land copper on the canvas, not just in the export", () => {
      // rail steps across the part via narrow land stubs, the canvas must draw them or the rail looks broken
      const { modal } = openOn(grid2x2());
      auto(modal); // the router's own output is what this test is about
      modal.selectTool("battery");
      tapFlat(modal, { x: 0.5, y: 0.5 });
      modal.selectTool("led");
      tapFlat(modal, modal.gaps[0].point);
      route(modal);
      const before = modal.routed.traces.length;
      const run = modal.routed.traces.find((t: any) => t.net === "pwr");
      modal.selectTool("switch");
      tapFlat(modal, run.pts[Math.floor(run.pts.length / 2)]);

      expect(modal.routed.switches.length).toBeGreaterThan(0);
      const lands = modal.routed.traces.filter((t: any) => t.width !== undefined);
      expect(lands).toHaveLength(2);
      // The break makes one more run, and the two lands are two more again.
      expect(modal.routed.traces.length).toBe(before + 3);
      // Each land is narrower than the tape, and each is drawn.
      for (const l of lands) expect(l.width).toBeLessThan(modal.tapeW());
      expect((modal.svg.innerHTML.match(/class="el-tape/g) ?? []).length)
        .toBe(modal.routed.traces.length);
    });

    it("selects one when it is tapped again, and removes it on Delete", () => {
      // tapping a part selects it like an LED, Delete removes it
      const { modal } = openOn(grid2x2());
      auto(modal); // the router's own output is what this test is about
      modal.selectTool("battery");
      tapFlat(modal, { x: 0.5, y: 0.5 });
      modal.selectTool("led");
      tapFlat(modal, modal.gaps[0].point);
      route(modal);
      const run = modal.routed.traces[0];
      const at = run.pts[Math.floor(run.pts.length / 2)];

      modal.selectTool("resistor");
      tapFlat(modal, at);
      expect(modal.circuit.resistors).toHaveLength(1);

      tapFlat(modal, modal.circuit.resistors[0]);
      expect(modal.circuit.resistors, "a second tap selects rather than deletes").toHaveLength(1);
      expect(modal.selected).toEqual({ kind: "resistor", index: 0 });
      expect(modal.svg.innerHTML).toContain("el-part-selected");

      (globalThis as any).document.dispatch("keydown", { key: "Delete" });
      expect(modal.circuit.resistors).toHaveLength(0);
      expect(modal.selected).toBeNull();
      // parts group still holds the LED, but no resistor
      expect(modal.drawnParts().map((d: any) => d.component)).toEqual(["LED_1206"]);
    });
  });

  describe("library parts", () => {
    /** Circuit with copper and a mid-run point to place parts on */
    function withRails(): { modal: any; edits: unknown[]; at: { x: number; y: number } } {
      const { modal, edits } = openOn(grid2x2());
      modal.selectTool("battery");
      tapFlat(modal, { x: 0.5, y: 0.5 });
      modal.selectTool("led");
      tapFlat(modal, modal.gaps[0].point);
      route(modal);
      expect(modal.routed.traces.length).toBeGreaterThan(0);
      const run = modal.routed.traces[0];
      return { modal, edits, at: run.pts[Math.floor(run.pts.length / 2)] };
    }

    /** Arm the palette on a library part like the picker does */
    function pick(modal: any, id: string): void {
      const select = modal.overlay.querySelector(".el-part");
      select.value = id;
      select.dispatch("change", {});
      expect(modal.tool).toBe(id);
    }


    it("stands a part on the sheet where there is no rail, instead of swallowing the click", () => {
      // most parts can only be placed free, so a click in that mode must place one or say why
      const { modal, edits } = openOn(grid2x2());
      modal.selectTool("battery");
      tapFlat(modal, { x: 0.5, y: 0.5 });
      modal.selectTool("led");
      tapFlat(modal, modal.gaps[0].point);
      route(modal);
      const before = modal.routed.traces;
      expect(before.length).toBeGreaterThan(0);

      // placed on a rail on purpose: parts past three terminals never seat, whatever they are near
      const spot = before[0].pts[Math.floor(before[0].pts.length / 2)];
      expect(pointInFace(modal.faces, spot)).toBeGreaterThanOrEqual(0);
      expect(modal.nearestOnRail(spot).dist).toBeLessThan(modal.pickRadius());

      modal.selectPlaceMode("free");
      pick(modal, "Conn_USB_C_Socket_Molex_2171790001");
      tapFlat(modal, spot!);

      const circuit = edits[edits.length - 1] as any;
      expect(circuit.parts).toHaveLength(1);
      expect(circuit.parts[0].free).toBe(true);
      expect(circuit.parts[0].x).toBeCloseTo(spot!.x, 9);
      expect(circuit.parts[0].y).toBeCloseTo(spot!.y, 9);
      // And no copper was cut for it: a free part is not in series with anything.
      expect(modal.routed.traces).toEqual(before);
    });

    it("draws a free part on the canvas, at the size the rail would have given it", () => {
      // the router skips free parts, so they must still be drawn
      const { modal } = openOn(grid2x2());
      modal.selectTool("battery");
      tapFlat(modal, { x: 0.5, y: 0.5 });
      const before = modal.svg.innerHTML as string;

      modal.selectPlaceMode("free");
      pick(modal, "Conn_USB_C_Socket_Molex_2171790001");
      tapFlat(modal, { x: 1.2, y: 1.2 });
      expect(modal.circuit.parts[0].free).toBe(true);

      // On the canvas, not merely in the circuit.
      expect(modal.svg.innerHTML).not.toBe(before);
      expect(modal.svg.innerHTML).toContain('<g id="F.Cu">');
      // drawn from its own footprint: 26 terminals, 26 contacts
      const drawn = modal.routedParts().find((p: any) => p.source === 0);
      expect(drawn).toBeDefined();
      expect(modal.partShapeOf(drawn).leads).toHaveLength(26);
    });

    it("drags a free part to a new place, committing once on release", () => {
      const { modal, edits } = openOn(grid2x2());
      modal.selectPlaceMode("free");
      pick(modal, "Conn_USB_C_Socket_Molex_2171790001");
      tapFlat(modal, { x: 1.2, y: 1.2 });
      const from = { ...modal.circuit.parts[0] };
      const base = edits.length;

      const grab = modal.tp({ x: from.x, y: from.y });
      const drop = modal.tp({ x: from.x + 0.6, y: from.y + 0.4 });
      modal.svg.dispatch("pointerdown", { clientX: grab.x, clientY: grab.y, pointerId: 1, button: 0 });
      modal.svg.dispatch("pointermove", { clientX: drop.x, clientY: drop.y, pointerId: 1 });
      // mid-drag nothing moves or re-plans, a full plan is too slow per pointer-move
      expect(modal.circuit.parts[0].x).toBeCloseTo(from.x, 9);
      expect(edits.length).toBe(base);
      expect(modal.liveLayer().innerHTML).toContain("el-part-ghost");

      modal.svg.dispatch("pointerup", { clientX: drop.x, clientY: drop.y, pointerId: 1 });
      expect(modal.circuit.parts[0].x).toBeCloseTo(from.x + 0.6, 6);
      expect(modal.circuit.parts[0].y).toBeCloseTo(from.y + 0.4, 6);
      expect(edits.length).toBe(base + 1); // once, on release
      expect(modal.circuit.parts[0].free).toBe(true);
    });

    it("does not drag a SEATED part, whose place belongs to the run it breaks", () => {
      // seated parts stay put under drag, the copper break would not follow. Only free parts move
      const { modal } = openOn(grid2x2());
      modal.selectTool("battery");
      tapFlat(modal, { x: 0.5, y: 0.5 });
      modal.selectTool("led");
      tapFlat(modal, modal.gaps[0].point);
      route(modal);
      const run = modal.routed.traces[0];
      const on = run.pts[Math.floor(run.pts.length / 2)];
      modal.selectPlaceMode("free");
      pick(modal, "R_1206");
      tapFlat(modal, on);
      expect(modal.circuit.parts[0].free).toBeUndefined(); // seated, not free
      const was = { ...modal.circuit.parts[0] };

      const grab = modal.tp({ x: was.x, y: was.y });
      modal.svg.dispatch("pointerdown", { clientX: grab.x, clientY: grab.y, pointerId: 1, button: 0 });
      modal.svg.dispatch("pointermove", { clientX: grab.x + 40, clientY: grab.y + 30, pointerId: 1 });
      modal.svg.dispatch("pointerup", { clientX: grab.x + 40, clientY: grab.y + 30, pointerId: 1 });

      expect(modal.circuit.parts[0].x).toBeCloseTo(was.x, 9);
      expect(modal.circuit.parts[0].y).toBeCloseTo(was.y, 9);
    });

    it("still pans when the drag started away from any part", () => {
      // part grab is checked before this.pan is armed, so it could swallow a pan
      const { modal } = openOn(grid2x2());
      modal.selectPlaceMode("free");
      pick(modal, "Conn_USB_C_Socket_Molex_2171790001");
      tapFlat(modal, { x: 1.2, y: 1.2 });
      const before = { ...modal.view };

      const away = modal.tp({ x: 40, y: 40 });
      modal.svg.dispatch("pointerdown", { clientX: away.x, clientY: away.y, pointerId: 1, button: 0 });
      modal.svg.dispatch("pointermove", { clientX: away.x + 60, clientY: away.y + 40, pointerId: 1 });
      modal.svg.dispatch("pointerup", { clientX: away.x + 60, clientY: away.y + 40, pointerId: 1 });
      expect(modal.view).not.toEqual(before);
      expect(modal.circuit.parts[0].x).toBeCloseTo(1.2, 9); // and moved nothing
    });

    it("turns a free part a quarter at a time, and all the way back round", () => {
      // seated parts flip (angle follows the run), free parts rotate with R
      const { modal } = openOn(grid2x2());
      modal.selectPlaceMode("free");
      pick(modal, "Conn_USB_C_Socket_Molex_2171790001");
      tapFlat(modal, { x: 1.2, y: 1.2 });
      expect(modal.circuit.parts[0].rot).toBeUndefined();

      const press = () => (globalThis as any).document.dispatch("keydown", { key: "r" });
      press();
      expect(modal.circuit.parts[0].rot).toBe(90);
      press(); press();
      expect(modal.circuit.parts[0].rot).toBe(270);
      press();
      expect(modal.circuit.parts[0].rot).toBe(0); // round, not 360
      // And the turn reaches the drawing, not just the circuit.
      modal.circuit = { ...modal.circuit, parts: [{ ...modal.circuit.parts[0], rot: 90 }] };
      const turned = modal.routedParts().find((p: any) => p.source === 0);
      expect(Math.abs(turned.b.x - turned.a.x)).toBeLessThan(Math.abs(turned.b.y - turned.a.y));
    });

    it("puts an LED on a tile when asked to, instead of always bridging a fold", () => {
      // tile mode works for any part. An LED on a tile gets no Led entry, so the author wires both pads
      const { modal } = openOn(grid2x2());
      modal.selectTool("led");
      modal.selectPlaceMode("free");
      tapFlat(modal, { x: 1.2, y: 1.2 });

      expect(modal.circuit.leds).toHaveLength(0);
      expect(modal.circuit.parts).toHaveLength(1);
      expect(modal.circuit.parts[0].free).toBe(true);
      expect(modal.circuit.parts[0].component).toMatch(/^LED_/);
      expect(modal.circuit.parts[0].x).toBeCloseTo(1.2, 9);
    });

    it("still bridges a fold with an LED in gap mode, exactly as it always did", () => {
      // default LED placement is unchanged
      const { modal } = openOn(grid2x2());
      modal.selectTool("led");
      tapFlat(modal, modal.gaps[0].point);
      expect(modal.circuit.leds).toHaveLength(1);
      expect(modal.circuit.parts ?? []).toHaveLength(0);
    });

    it("stands a part across a fold in gap mode, turned to cross the hinge", () => {
      // the reverse: a two-pad chip can bridge a fold like an LED
      const { modal } = openOn(grid2x2());
      const g = modal.gaps[0];
      pick(modal, "C_1206");
      tapFlat(modal, g.point);

      const part = modal.circuit.parts[0];
      expect(part.free).toBe(true);          // no rail is cut for it
      expect(part.rot).toBeDefined();
      // centred on the hinge with its axis across the fold, or both pads land on one tile
      const [p, q] = g.ends;
      expect(part.x).toBeCloseTo((p.x + q.x) / 2, 9);
      expect(part.y).toBeCloseTo((p.y + q.y) / 2, 9);
      const drawn = modal.routedParts().find((r: any) => r.source === 0);
      const along = { x: drawn.b.x - drawn.a.x, y: drawn.b.y - drawn.a.y };
      const hinge = { x: q.x - p.x, y: q.y - p.y };
      const dot = (along.x * hinge.x + along.y * hinge.y)
        / (Math.hypot(along.x, along.y) * Math.hypot(hinge.x, hinge.y));
      expect(Math.abs(dot)).toBeLessThan(1e-6); // perpendicular
    });

    it("drops nothing in the margin, where there is no sheet to stick a part to", () => {
      const { modal, edits } = openOn(grid2x2());
      const outside = { x: 40, y: 40 };
      expect(pointInFace(modal.faces, outside)).toBe(-1);
      const base = edits.length;
      modal.selectPlaceMode("free");
      pick(modal, "Conn_USB_C_Socket_Molex_2171790001");
      tapFlat(modal, outside);
      expect(edits.length).toBe(base);
    });

    it("offers every part in the library it can wire, and grows without a button each", () => {
      // every part with a terminal is offered
      const { modal } = openOn(grid2x2());
      const offered = modal.overlay.querySelector(".el-part")
        .querySelectorAll("option").map((o: any) => o.value);
      const wirable = LIBRARY.filter((c) => netPlacement(c.footprint).placeable && !FIXED.has(c.id));
      expect(offered.sort()).toEqual(wirable.map((c) => c.id).sort());
      // Including the parts that were refused before...
      for (const id of ["R_1206", "C_1206", "SW_SPDT"]) expect(offered).toContain(id);
      expect(offered.some((id: string) => /USB_C/.test(id)), "no USB socket on offer").toBe(true);
      // LEDs are offered too, the LED tool still places one across a hinge
      for (const id of ["LED_1206", "LED_0603"]) expect(offered).toContain(id);
      // the battery is the one fixed part, it pins to a face
      expect(offered).not.toContain("BAT_COIN_20");
      // a single control for the whole library
      const tools = modal.overlay.querySelectorAll(".el-tool").map((b: any) => b.dataset.tool);
      expect(tools.filter((t: string) => offered.includes(t))).toEqual([]);
    });

    /** Parts placed by the fixed tools, never offered by the library picker */
    // only the battery, LEDs are ordinary parts
    const FIXED = new Set(["BAT_COIN_20"]);

    /** Library picker rows: value, text, disabled */
    function rows(modal: any): { value: string; text: string; disabled: boolean }[] {
      return modal.overlay.querySelector(".el-part").querySelectorAll("option").map((o: any) => ({
        value: o.value,
        text: o.textContent,
        disabled: o.disabled === true,
      }));
    }

    /** Type into the palette search box */
    function search(modal: any, query: string): void {
      const box = modal.overlay.querySelector(".el-part-search");
      box.value = query;
      box.dispatch("input", {});
    }

    it("shelves the parts it offers into named groups, and puts every one of them on a shelf", () => {
      // parts are grouped into shelves, and every offered part must be on one
      const { modal } = openOn(grid2x2());
      const groups = modal.overlay.querySelector(".el-part").querySelectorAll("optgroup");
      expect(groups.length).toBeGreaterThan(1);
      for (const g of groups) expect(g.getAttribute("label")).toBeTruthy();
      const shelved = groups.flatMap((g: any) => g.children.map((o: any) => o.value));
      expect(shelved.sort()).toEqual(rows(modal).map((r) => r.value).sort());
      // The library's own kinds, not one shelf per part.
      const labels = groups.map((g: any) => g.getAttribute("label"));
      expect(labels).toContain("resistors");
      expect(labels).toContain("switches & buttons");
      expect(labels.length).toBeLessThan(rows(modal).length);
    });

    it("narrows the picker to what is typed, matching the note as well as the id", () => {
      // names are datasheet part numbers, so search is the way in
      const { modal } = openOn(grid2x2());
      const all = rows(modal).length;
      search(modal, "resistor");
      const hits = rows(modal);
      expect(hits.length).toBeGreaterThan(0);
      expect(hits.length).toBeLessThan(all);
      for (const r of hits) {
        const c = COMPONENTS.find((x) => x.id === r.value)!;
        expect(`${c.id} ${c.note}`.toLowerCase(), `${c.id} does not match "resistor"`)
          .toContain("resistor");
      }
      // every term must match, so more words narrow
      search(modal, "resistor 2010");
      expect(rows(modal).map((r) => r.value)).toEqual(["R_2010"]);
      // And clearing it gives the whole shelf back.
      search(modal, "");
      expect(rows(modal)).toHaveLength(all);
    });

    it("keeps the armed part in the picker even when the search excludes it, and does not re-arm", () => {
      // filtering must not change the armed part
      const { modal } = openOn(grid2x2());
      modal.selectPlaceMode("free");
      pick(modal, "C_1206");
      search(modal, "resistor");
      expect(modal.tool, "typing re-armed the tool").toBe("C_1206");
      expect(rows(modal).map((r) => r.value)).toContain("C_1206");
      expect(modal.overlay.querySelector(".el-part").value).toBe("C_1206");
    });

    it("has the whole library the moment it opens, without fetching a second half", async () => {
      // the library loads in one piece, so nothing needs to be awaited
      const { modal } = openOn(grid2x2());
      const before = rows(modal).length;
      const usb = LIBRARY.find((c) => /USB_C/.test(c.id))!;
      expect(usb, "the library has no USB-C part to look for").toBeTruthy();

      search(modal, usb.id.toLowerCase());
      const row = rows(modal).find((r) => r.text.includes(usb.id));
      expect(row, `${usb.id} is in the library but the picker never heard of it`).toBeTruthy();
      expect(row!.disabled, "a wirable part was offered greyed out").toBe(false);

      // awaiting libraryReady changes nothing
      search(modal, "");
      await modal.libraryReady;
      expect(rows(modal)).toHaveLength(before);
    });

    it("needs no redraw for a library half, because there is no second half", async () => {
      // the count is right on first paint, before any await
      vi.resetModules();
      const { ElectronicsModal: Fresh } = await import("../../../src/view/electronics-modal.js");
      const { document } = installDom();
      const modal = new (Fresh as any)() as any;
      modal.mountTrigger(document.createElement("div") as unknown as HTMLElement);
      modal.setEnabled(true);
      modal.setPattern(grid2x2());
      modal.open();

      const count = modal.overlay.querySelector(".el-part-count");
      const before = count.textContent;
      await modal.libraryReady;
      expect(before, "the count changed once the old fetch settled").toBe(count.textContent);
      expect(before).not.toContain("search to see");
    });

    it("arms a part that used to be refused, and places it", () => {
      // a USB socket is four pads to wire, so it is offered and placeable
      const { modal, at } = withRails();
      const usb = LIBRARY.find((c) => /USB_C/.test(c.id))!;
      pick(modal, usb.id);
      expect(modal.tool).toBe(usb.id);

      tapFlat(modal, at);
      expect(modal.circuit.parts.map((p: any) => p.component)).toEqual([usb.id]);
    });

    it("will not arm a tool on a part the palette does not offer", () => {
      // fixed tools' parts stay off the palette, and the canvas is never armed with a tool that places nothing
      const { modal } = openOn(grid2x2());
      modal.selectPlaceMode("free");
      pick(modal, "C_1206");
      const select = modal.overlay.querySelector(".el-part");
      // the battery, since arming an LED is legitimate
      select.value = "BAT_COIN_20"; // placed by the battery tool, never by the library picker
      select.dispatch("change", {});
      expect(modal.tool).toBe("C_1206");
    });

    it("says how many parts are on offer, and counts the hits while searching", () => {
      // the count line says how many parts are offered. The search hint is the box's placeholder
      const { modal } = openOn(grid2x2());
      const count = modal.overlay.querySelector(".el-part-count");
      expect(count.textContent).toBe(`${rows(modal).length} parts`);
      expect(modal.overlay.querySelector(".el-part-search").getAttribute("placeholder"))
        .toBe("search by name or package");

      search(modal, "resistor");
      expect(count.textContent).toContain(`${rows(modal).length} match`);
    });

    /** Library menu shelves: label, open, rows */
    function shelves(modal: any): { label: string; open: boolean; rows: string[] }[] {
      return modal.overlay.querySelectorAll(".el-part-shelf").map((sh: any) => {
        const head = sh.children.find((c: any) => c.className.includes("el-part-shelf-head"));
        const body = sh.children.find((c: any) => c.className.includes("el-part-shelf-body"));
        return {
          label: head.textContent,
          open: head.getAttribute("aria-expanded") === "true",
          rows: body.children.map((r: any) => r.dataset.id ?? r.textContent),
        };
      });
    }

    /** Click a shelf heading by its label */
    function openShelf(modal: any, label: string): void {
      const head = modal.overlay.querySelectorAll(".el-part-shelf-head")
        .find((h: any) => h.textContent === label);
      expect(head, `no shelf called ${label}`).toBeTruthy();
      head.dispatch("click", {});
    }

    it("shows the library as shelves that are shut until they are asked for", async () => {
      // shelves start shut, each one line with a count
      const { modal } = openOn(grid2x2());
      await modal.libraryReady;
      const shut = shelves(modal);
      expect(shut.length, "no shelves at all").toBeGreaterThan(1);
      // every shelf shows its tally
      for (const sh of shut) expect(sh.rows.length).toBeGreaterThan(0);
      // ...and all of them are shut, bar the one holding whatever is armed.
      const armed = modal.tool;
      const openOnes = shut.filter((sh) => sh.open);
      expect(openOnes.length, "more than the armed part's shelf was open").toBeLessThanOrEqual(1);
      if (openOnes.length === 1) expect(openOnes[0]!.rows).toContain(armed);
    });

    it("opens a shelf on a click and shuts it on the next one", async () => {
      const { modal } = openOn(grid2x2());
      await modal.libraryReady;
      const before = shelves(modal).find((sh) => sh.label.startsWith("capacitors"))!;
      expect(before.open, "Capacitors was already open").toBe(false);

      openShelf(modal, before.label);
      const opened = shelves(modal).find((sh) => sh.label.startsWith("capacitors"))!;
      expect(opened.open).toBe(true);
      expect(opened.rows).toContain("C_1206");

      openShelf(modal, before.label);
      expect(shelves(modal).find((sh) => sh.label.startsWith("capacitors"))!.open).toBe(false);
    });

    it("arms the part on the row that was clicked, and puts the menu away", async () => {
      const { modal } = openOn(grid2x2());
      await modal.libraryReady;
      modal.overlay.querySelector(".el-part-trigger").dispatch("click", {});
      expect(modal.picker.open).toBe(true);

      const capacitors = shelves(modal).find((sh) => sh.label.startsWith("capacitors"))!;
      openShelf(modal, capacitors.label);
      const row = modal.overlay.querySelectorAll(".el-part-row")
        .find((r: any) => r.dataset.id === "C_1206");
      row.dispatch("click", {});

      expect(modal.tool, "the clicked row did not arm its part").toBe("C_1206");
      expect(modal.picker.open, "choosing a part left the menu up").toBe(false);
      // trigger shows the armed part
      expect(modal.overlay.querySelector(".el-part-trigger").textContent).toContain("C_1206");
    });

    it("says beside a searched part which socket it needs, or that it needs none", async () => {
      // #36: a searched part says whether and which header or socket it goes in
      const { modal } = openOn(grid2x2());
      await modal.libraryReady;
      const hint = (id: string): string | undefined => {
        const row = modal.overlay.querySelectorAll(".el-part-row").find((r: any) => r.dataset.id === id);
        expect(row, `no row for ${id}`).toBeTruthy();
        return row.children.find((c: any) => c.className.includes("el-part-mount"))?.textContent;
      };
      search(modal, "xiao");
      expect(hint("SeeedStudio_XIAO_RP2040")).toBe("goes in socket Module_XIAO_Generic_SocketSMD");
      expect(hint("Module_XIAO_Generic_SocketSMD")).toBe("socket for Seeed XIAO boards");
      search(modal, "R_1206");
      expect(hint("R_1206")).toBe("no header needed");
    });

    /** The "+ socket" action beside a searched part, or undefined */
    function withSocketAction(modal: any, id: string): any {
      return modal.overlay.querySelectorAll(".el-part-with-socket").find((b: any) => b.dataset.id === id);
    }

    it("offers to place a part that needs a socket together with that socket", async () => {
      // #36: a board that plugs into a socket can be placed with its socket at once
      const { modal } = openOn(grid2x2());
      await modal.libraryReady;
      search(modal, "xiao");
      expect(withSocketAction(modal, "SeeedStudio_XIAO_RP2040"), "no + socket beside the board").toBeTruthy();
      // the socket itself and standalone parts have nothing to pair with
      expect(withSocketAction(modal, "Module_XIAO_Generic_SocketSMD")).toBeUndefined();
      search(modal, "R_1206");
      expect(withSocketAction(modal, "R_1206")).toBeUndefined();
      search(modal, "pico");
      expect(withSocketAction(modal, "RaspberryPi_PicoW_Combined")).toBeTruthy();
    });

    it("places the socket and the board on it, pin over pin, as one edit", async () => {
      const { modal, edits } = openOn(grid2x2());
      await modal.libraryReady;
      modal.selectPlaceMode("free");
      search(modal, "xiao");
      withSocketAction(modal, "SeeedStudio_XIAO_RP2040").dispatch("click", {});
      expect(modal.tool).toBe("SeeedStudio_XIAO_RP2040");
      expect(modal.picker.open, "choosing put the menu away").toBe(false);
      const base = edits.length;
      tapFlat(modal, { x: 1.2, y: 1.2 });

      expect(edits.length, "the pair was more than one edit").toBe(base + 1);
      const parts = (edits[edits.length - 1] as any).parts;
      expect(parts.map((p: any) => p.component))
        .toEqual(["Module_XIAO_Generic_SocketSMD", "SeeedStudio_XIAO_RP2040"]);
      const [socket, board] = parts;
      expect(socket.free && board.free).toBe(true);
      expect(board.rot ?? 0).toBe(socket.rot ?? 0);
      // socket at the tap, board on top with pin n over socket pin n
      expect(socket.x).toBeCloseTo(1.2, 9);
      expect(socket.y).toBeCloseTo(1.2, 9);
      const w = modal.tapeW(), mm = modal.tapeMm();
      const sFp = componentById(socket.component)!.footprint, bFp = componentById(board.component)!.footprint;
      for (let n = 1; n <= 14; n++) {
        const at = padPosition(board, bFp, String(n), w, mm)!;
        let nearest = "", best = Infinity;
        for (let m = 1; m <= 14; m++) {
          const s = padPosition(socket, sFp, String(m), w, mm)!;
          const d = Math.hypot(s.x - at.x, s.y - at.y);
          if (d < best) [best, nearest] = [d, String(m)];
        }
        expect(nearest, `board pin ${n} is over socket pin ${nearest}`).toBe(String(n));
      }
      // the board is selected, so R and Delete act on it
      expect(modal.selected).toEqual({ kind: "part", index: 1 });
    });

    it("places just the part on a plain pick, and drops the pairing when another part is armed", async () => {
      const { modal } = openOn(grid2x2());
      await modal.libraryReady;
      modal.selectPlaceMode("free");
      search(modal, "xiao");
      modal.overlay.querySelectorAll(".el-part-row")
        .find((r: any) => r.dataset.id === "SeeedStudio_XIAO_RP2040").dispatch("click", {});
      tapFlat(modal, { x: 1.2, y: 1.2 });
      expect(modal.circuit.parts.map((p: any) => p.component)).toEqual(["SeeedStudio_XIAO_RP2040"]);

      search(modal, "xiao");
      withSocketAction(modal, "SeeedStudio_XIAO_RP2040").dispatch("click", {});
      search(modal, "xiao");
      modal.overlay.querySelectorAll(".el-part-row")
        .find((r: any) => r.dataset.id === "SeeedStudio_XIAO_ESP32C3").dispatch("click", {});
      tapFlat(modal, { x: 0.6, y: 1.6 });
      expect(modal.circuit.parts.map((p: any) => p.component))
        .toEqual(["SeeedStudio_XIAO_RP2040", "SeeedStudio_XIAO_ESP32C3"]);
    });

    it("opens the shelves a search matches, rather than making them be hunted for", async () => {
      const { modal } = openOn(grid2x2());
      await modal.libraryReady;
      search(modal, "capacitor");

      expect(modal.picker.open, "typing did not bring the list out").toBe(true);
      const found = shelves(modal);
      expect(found.length).toBeGreaterThan(0);
      for (const sh of found) expect(sh.open, `${sh.label} stayed shut while searching`).toBe(true);
      // And clearing the box shuts them again, bar the armed part's own.
      search(modal, "");
      expect(shelves(modal).filter((sh) => sh.open).length).toBeLessThanOrEqual(1);
    });

    it("closes the menu on Escape, and leaves the page where it is", async () => {
      // Escape does not leave the page, Back does
      const { modal } = openOn(grid2x2());
      await modal.libraryReady;
      modal.overlay.querySelector(".el-part-trigger").dispatch("click", {});
      expect(modal.picker.open).toBe(true);

      (globalThis as any).document.dispatch("keydown", { key: "Escape" });
      expect(modal.picker.open, "Escape left the menu up").toBe(false);
      expect(modal.overlay.hidden, "Escape threw the whole editor away with the menu").toBe(false);

      (globalThis as any).document.dispatch("keydown", { key: "Escape" });
      expect(modal.overlay.hidden, "a second Escape closed the page -- a page is not dismissible").toBe(false);

      // Back leaves and restores the model page body class
      modal.overlay.querySelector(".el-back").dispatch("click", {});
      expect(modal.overlay.hidden).toBe(true);
      expect((globalThis as any).document.body.classList.contains("is-electronics")).toBe(false);
    });

    it("places the picked part on the nearest rail, snapped to the copper, and draws it", () => {
      const { modal, edits, at } = withRails();
      modal.selectPlaceMode("free");
      pick(modal, "C_1206");

      // click off the copper stores the snapped point on the run
      const off = { x: at.x + 0.02, y: at.y + 0.02 };
      const snap = modal.nearestOnRail(off);
      const base = edits.length;
      tapFlat(modal, off);

      expect(edits.length).toBeGreaterThan(base);
      expect(modal.circuit.parts).toHaveLength(1);
      expect(modal.circuit.parts[0].component).toBe("C_1206");
      expect(modal.circuit.parts[0].x).toBeCloseTo(snap.point.x, 9);
      expect(modal.circuit.parts[0].y).toBeCloseTo(snap.point.y, 9);
      // measured as a distance: the nearby rail is near vertical, so the snap moves y and not x
      const moved = Math.hypot(modal.circuit.parts[0].x - off.x, modal.circuit.parts[0].y - off.y);
      expect(moved, "stored the raw click, not the snap").toBeGreaterThan(1e-9);
      // on screen too, nothing else re-renders the modal
      expect(modal.svg.innerHTML).toContain('<g id="F.Cu">');
      expect(modal.svg.innerHTML).toContain(PCB_COLOURS.mask);
    });

    it("carries the placed parts through to the controller", () => {
      // cloneCircuit must keep new fields or the part vanishes on reaching the store
      const { modal, edits, at } = withRails();
      modal.selectPlaceMode("free");
      pick(modal, "R_2010");
      tapFlat(modal, at);

      const sent = edits[edits.length - 1] as any;
      expect(sent.parts).toEqual(modal.circuit.parts);
      expect(sent.parts, "the clone shares the array with the modal's own circuit").not.toBe(modal.circuit.parts);
      expect(sent.parts[0], "the clone shares a part object").not.toBe(modal.circuit.parts[0]);
      // rot must survive the clone: a seated part takes its run's angle at drop time (placementOf)
      expect(sent.parts[0]).toEqual({
        component: "R_2010", x: expect.any(Number), y: expect.any(Number), rot: expect.any(Number),
      });
    });

    it("selects a placed part when it is tapped again, and removes it on Delete", () => {
      const { modal, at } = withRails();
      auto(modal); // the router's own output is what this test is about
      modal.selectPlaceMode("free");
      pick(modal, "C_1206");
      tapFlat(modal, at);
      expect(modal.circuit.parts).toHaveLength(1);

      tapFlat(modal, modal.circuit.parts[0]);
      expect(modal.circuit.parts, "a second tap selects rather than deletes").toHaveLength(1);
      expect(modal.selected).toEqual({ kind: "part", index: 0 });
      expect(modal.svg.innerHTML).toContain("el-part-selected");

      (globalThis as any).document.dispatch("keydown", { key: "Delete" });
      expect(modal.circuit.parts).toHaveLength(0);
      expect(modal.selected).toBeNull();
      expect(modal.drawnParts().map((d: any) => d.component)).toEqual(["LED_1206"]);
    });

    it("places several of the same part on one rail, and routes every one of them", () => {
      // several capacitors: a tap near a placed part must add a new one
      const { modal } = withRails();
      auto(modal); // the router's own output is what this test is about
      modal.selectPlaceMode("free");
      pick(modal, "C_1206");
      const run = modal.routed.traces.find((t: any) => t.net === "pwr");
      // three points spread along the run, each on its own segment
      const spots = [0.2, 0.5, 0.8].map((u) => alongRun(run, u));
      for (const spot of spots) tapFlat(modal, spot);

      expect(modal.circuit.parts).toHaveLength(3);
      for (const p of modal.circuit.parts) expect(p.component).toBe("C_1206");
      // And all three are on the copper, not merely in the circuit.
      expect(modal.routedParts()).toHaveLength(3);
      expect(modal.routedParts().map((p: any) => p.source).sort()).toEqual([0, 1, 2]);
      expect(modal.drawnParts().filter((d: any) => d.component === "C_1206")).toHaveLength(3);
      expect(modal.statusEl.textContent).not.toContain("did not fit");
    });

    it("places different parts on the same rail together", () => {
      // resistor, capacitor, bigger resistor on one rail, each broken with its own fit on what the last left.
      // An SPDT can't fit after that (needs a 6.5mm break plus 4.3mm each side), the next test checks it.
      const { modal } = withRails();
      const run = modal.routed.traces.find((t: any) => t.net === "pwr");
      const spots = [0.2, 0.5, 0.8].map((u) => alongRun(run, u));
      const ids = ["R_1206", "C_1206", "R_2010"];
      ids.forEach((id, i) => {
        pick(modal, id);
        tapFlat(modal, spots[i]!);
      });

      expect(modal.circuit.parts.map((p: any) => p.component)).toEqual(ids);
      expect(modal.routedParts()).toHaveLength(3);
      expect(new Set(modal.routedParts().map((p: any) => p.component))).toEqual(new Set(ids));
      expect(modal.statusEl.textContent).not.toContain("did not fit");
    });

    it("says so when the rail has no room left for one more part", () => {
      // switch has no run long enough left: refuse and report it, don't drop or overlap it
      const { modal } = withRails();
      auto(modal); // the router's own output is what this test is about
      const run = modal.routed.traces.find((t: any) => t.net === "pwr");
      const spots = [0.2, 0.5, 0.8].map((u) => alongRun(run, u));
      // free mode so every part goes onto the rail, gap mode would put them on hinges
      modal.selectPlaceMode("free");
      ["R_1206", "C_1206", "R_2010"].forEach((id, i) => {
        pick(modal, id);
        tapFlat(modal, spots[i]!);
      });
      pick(modal, "SW_SPDT");
      tapFlat(modal, alongRun(run, 0.35));

      expect(modal.circuit.parts).toHaveLength(4);   // the click was taken
      expect(modal.routedParts()).toHaveLength(3);   // the switch could not be seated
      expect(modal.routedParts().map((p: any) => p.component)).not.toContain("SW_SPDT");
      expect(modal.statusEl.textContent).toContain("did not fit");
    });

    it("picks up the part that was tapped, not its neighbour", () => {
      const { modal } = withRails();
      modal.selectPlaceMode("free");
      pick(modal, "C_1206");
      const run = modal.routed.traces.find((t: any) => t.net === "pwr");
      for (const u of [0.25, 0.75]) tapFlat(modal, alongRun(run, u));
      expect(modal.circuit.parts).toHaveLength(2);

      tapFlat(modal, modal.circuit.parts[1]);
      expect(modal.selected).toEqual({ kind: "part", index: 1 });
      // And Delete takes that one off, leaving its neighbour where it was.
      const kept = { ...modal.circuit.parts[0] };
      (globalThis as any).document.dispatch("keydown", { key: "Delete" });
      expect(modal.circuit.parts).toEqual([kept]);
    });

    it("puts a picked part down on the next tap instead of dropping another copy", () => {
      // placing is always armed, so tapping away from a selected part must not place another
      const { modal } = withRails();
      modal.selectPlaceMode("free");
      pick(modal, "C_1206");
      const run = modal.routed.traces.find((t: any) => t.net === "pwr");
      tapFlat(modal, alongRun(run, 0.25));
      expect(modal.circuit.parts).toHaveLength(1);

      tapFlat(modal, modal.circuit.parts[0]); // pick it up
      expect(modal.selected).toEqual({ kind: "part", index: 0 });

      tapFlat(modal, alongRun(run, 0.75)); // and tap away
      expect(modal.circuit.parts, "the tap that deselects placed a part").toHaveLength(1);
      expect(modal.selected).toBeNull();

      // the next tap places, only one tap is swallowed
      tapFlat(modal, alongRun(run, 0.75));
      expect(modal.circuit.parts).toHaveLength(2);
    });

    it("keeps placing on tap after tap, because placing does not count as picking one up", () => {
      // a selection made by placing swallows nothing
      const { modal } = withRails();
      modal.selectPlaceMode("free");
      pick(modal, "C_1206");
      const run = modal.routed.traces.find((t: any) => t.net === "pwr");
      for (const u of [0.2, 0.5, 0.8]) tapFlat(modal, alongRun(run, u));
      expect(modal.circuit.parts).toHaveLength(3);
    });

    it("turns a selected part round on R, and hands the choice back on a second press", () => {
      // switch orientation decides where the idle throw ends up. R overrides the router, R again reverts
      const { modal } = withRails();
      auto(modal); // the router's own output is what this test is about
      modal.selectPlaceMode("free");
      pick(modal, "SW_SPDT");
      const run = modal.routed.traces.find((t: any) => t.net === "pwr");
      tapFlat(modal, alongRun(run, 0.5));
      expect(modal.routedParts()).toHaveLength(1);
      const chosen = modal.routedParts()[0].flip;

      tapFlat(modal, modal.circuit.parts[0]); // select it
      (globalThis as any).document.dispatch("keydown", { key: "r" });
      expect(modal.circuit.parts[0].flip).toBe(!chosen);
      expect(modal.routedParts()[0].flip, "the router ignored the authored turn").toBe(!chosen);

      (globalThis as any).document.dispatch("keydown", { key: "r" });
      expect(modal.circuit.parts[0].flip).toBeUndefined();
      expect(modal.routedParts()[0].flip).toBe(chosen);
    });

    it("turns an in-line part end for end, swapping which terminal lands on which cut end", () => {
      // in line with the rail there is no idle terminal, so turning swaps its two ends
      const { modal } = withRails();
      auto(modal); // the router's own output is what this test is about
      modal.selectPlaceMode("free");
      pick(modal, "C_1206");
      const run = modal.routed.traces.find((t: any) => t.net === "pwr");
      tapFlat(modal, alongRun(run, 0.5));
      const before = modal.routedParts()[0];
      const ends = { a: { ...before.a }, b: { ...before.b } };

      tapFlat(modal, modal.circuit.parts[0]);
      (globalThis as any).document.dispatch("keydown", { key: "r" });

      const after = modal.routedParts()[0];
      expect(after.a).toEqual(ends.b);
      expect(after.b).toEqual(ends.a);
    });

    /** Declare a net through the net bar */
    function addNet(modal: any, name: string): void {
      const box = modal.overlay.querySelector(".el-net-new");
      box.value = name;
      modal.overlay.querySelector(".el-net-add").dispatch("click", {});
    }

    /** Net chips: name and pad count */
    function netChips(modal: any): { name: string; count: string }[] {
      return modal.overlay.querySelectorAll(".el-net").map((chip: any) => ({
        name: chip.children.find((c: any) => c.className.includes("el-net-name")).value,
        count: chip.children.find((c: any) => c.className.includes("el-net-count")).textContent,
      }));
    }

    /** Terminals of library parts, battery excluded */
    function padTerminals(modal: any): any[] {
      return (modal.circuit.terminals ?? []).filter((t: any) => t.part !== -1);
    }

    /** Put a placed part's pad on a net by typing its name in the pad panel */
    function wirePad(modal: any, pad: string, netName: string): void {
      const box = modal.overlay.querySelectorAll(".el-pad-net").find((p: any) => p.dataset.pad === pad);
      expect(box, `no pad row called ${pad}`).toBeTruthy();
      box.value = netName;
      box.dispatch("change", {});
    }

    /** Place a library part on the rail and select it */
    function placeAndSelect(modal: any, id: string, at: { x: number; y: number }): void {
      pick(modal, id);
      tapFlat(modal, at);
      const placed = modal.circuit.parts[modal.circuit.parts.length - 1];
      tapFlat(modal, placed); // a tap on a placed part selects it
    }

    /**
     * Two hinge spots for two separate free parts. On a small pattern pickRadius floors at 2 units,
     * so tile points would seat on a rail. Gap 0 holds withRails' LED.
     */
    function spots(modal: any): { x: number; y: number }[] {
      expect(modal.gaps.length, "this pattern has too few hinges to hold two parts apart").toBeGreaterThan(2);
      return [modal.gaps[1].point, modal.gaps[2].point];
    }

    /** Parts list rows without the battery's BT1 row, which has its own tests */
    function partRows(modal: any): { tag: string; wired: string; active: boolean }[] {
      return allPartRows(modal).filter((r) => r.tag !== "BT1");
    }

    /** Every parts list row, battery included */
    function allPartRows(modal: any): { tag: string; wired: string; active: boolean }[] {
      return modal.overlay.querySelectorAll(".el-placed-row").map((row: any) => ({
        tag: row.children.find((c: any) => c.className.includes("el-placed-tag")).textContent,
        wired: row.children.find((c: any) => c.className.includes("el-placed-wired")).textContent,
        active: row.classList.contains("is-active"),
      }));
    }

    describe("when a pad is put on a net", () => {
      it("does not re-plan the copper, even under Auto — the Route button says when", () => {
        // wiring pads does not plan per pad, even under Auto
        const { modal, at } = withRails();
        auto(modal); // the router's own output is what this test is about
        expect(modal.autoRoute, "this test is about the Auto default").toBe(true);
        addNet(modal, "SIG");
        placeAndSelect(modal, "C_1206", at);
        const kept = modal.routed;

        wirePad(modal, "1", "SIG");
        expect(padTerminals(modal), "the assignment did not land").toHaveLength(1);
        expect(modal.routed, "wiring a pad re-planned the copper").toBe(kept);
        expect(modal.stale).toBe(true);
        expect(modal.statusEl.textContent).toContain("out of date");

        wirePad(modal, "2", "SIG"); // second pad completes the net, still no plan
        expect(modal.routed).toBe(kept);

        modal.overlay.querySelector(".el-route").dispatch("click", {});
        expect(modal.stale).toBe(false);
        expect(modal.routed, "Route did not plan the wired net").not.toBe(kept);
      });

      it("plans nothing for a net that is only renamed, recoloured or declared", () => {
        // these change no copper, so no re-plan and no stale flag
        const { modal } = withRails();
        const kept = modal.routed;
        addNet(modal, "SIG");
        expect(modal.routed).toBe(kept);
        expect(modal.stale, "declaring an empty net cannot have staled the copper").toBe(false);

        const chip = modal.overlay.querySelectorAll(".el-net")
          .find((r: any) => r.children.some((c: any) => c.className.includes("el-net-name") && c.value === "SIG"));
        const name = chip.children.find((c: any) => c.className.includes("el-net-name"));
        name.value = "SDA";
        name.dispatch("change", {});
        expect(modal.circuit.nets.some((n: any) => n.name === "SDA")).toBe(true);
        expect(modal.routed).toBe(kept);
        expect(modal.stale).toBe(false);
      });

      it("marks the copper out of date when a net is deleted", () => {
        // deleting a net leaves copper for a missing net, so mark it stale without re-planning
        const { modal, at } = withRails();
        addNet(modal, "SIG");
        placeAndSelect(modal, "C_1206", at);
        wirePad(modal, "1", "SIG");
        modal.overlay.querySelector(".el-route").dispatch("click", {});
        expect(modal.stale).toBe(false);

        const chip = modal.overlay.querySelectorAll(".el-net")
          .find((r: any) => r.children.some((c: any) => c.className.includes("el-net-name") && c.value === "SIG"));
        chip.children.find((c: any) => c.className.includes("el-net-del")).dispatch("click", {});
        expect(modal.circuit.nets.some((n: any) => n.name === "SIG")).toBe(false);
        expect(modal.stale).toBe(true);
      });
    });

    describe("what the router could not do", () => {
      it("says so when a net has only one pad on it, the commonest authoring slip", () => {
        // single-terminal nets come out of resolveNetlist as faults, and the view must show them
        const { modal, at } = withRails();
        addNet(modal, "SIG");
        placeAndSelect(modal, "C_1206", at);
        wirePad(modal, "1", "SIG");
        // wiring does not route, so read faults off the plan Route makes
        modal.overlay.querySelector(".el-route").dispatch("click", {});

        expect(modal.routed.netFaults.map((f: any) => f.kind)).toContain("single-terminal-net");
        expect(modal.statusEl.textContent).toContain("netlist fault");
        expect(modal.statusEl.textContent).toContain("only one terminal");
      });

      it("marks the net the router could not finish, with the count and the reason", () => {
        // driven from a router result, a geometry that strands today might not tomorrow
        const { modal } = withRails();
        addNet(modal, "SIG");
        const id = modal.circuit.nets.find((n: any) => n.name === "SIG").id;
        modal.routed = {
          ...modal.routed,
          nets: [{ id, name: "SIG", traces: [], stranded: [1, 2], why: "two of three terminals on \"SIG\" could not be reached" }],
        };
        modal.renderNets();
        modal.renderStatus();

        const row = modal.overlay.querySelectorAll(".el-net")
          .find((r: any) => r.children.some((c: any) => c.className.includes("el-net-name") && c.value === "SIG"));
        const mark = row.children.find((c: any) => c.className.includes("el-net-short"));
        expect(mark, "the net the router gave up on is not marked").toBeTruthy();
        expect(mark.textContent).toBe("2");
        expect(mark.title).toContain("could not be reached");
        expect(modal.statusEl.textContent).toContain("2 terminals could not be reached");
      });

      it("does not greet a fresh pattern with faults it did not cause", () => {
        // unwired seeded PWR/GND must not be reported as faults on a fresh pattern
        const { modal } = withRails();
        expect(modal.circuit.nets.length).toBeGreaterThan(0);
        expect(modal.statusEl.textContent).not.toContain("netlist fault");
      });

      it("leaves a net alone when the router finished it", () => {
        const { modal } = withRails();
        addNet(modal, "SIG");
        const id = modal.circuit.nets.find((n: any) => n.name === "SIG").id;
        modal.routed = { ...modal.routed, nets: [{ id, name: "SIG", traces: [], stranded: [] }] };
        modal.renderNets();
        expect(modal.overlay.querySelectorAll(".el-net-short")).toHaveLength(0);
      });
    });

    describe("the parts list", () => {
      it("keeps the first part reachable, and its wiring readable, once a second is placed", () => {
        // "first added component disappears": check the sidebar, the model was never wrong
        const { modal, at } = withRails();
        addNet(modal, "SIG");
        const [a, b] = spots(modal);
        placeAndSelect(modal, "C_1206", a!);
        wirePad(modal, "1", "SIG");
        // check the net was declared, Terminal.net holds the id
        expect(modal.circuit.nets.find((n: any) => n.name === "SIG")).toBeTruthy();

        placeAndSelect(modal, "R_1206", b!);
        expect(partRows(modal)).toHaveLength(2);

        // select the first library part from the list. Row 0 is the battery
        modal.overlay.querySelectorAll(".el-placed-row")[1].dispatch("click", {});
        expect(modal.selected).toEqual({ kind: "part", index: 0 });
        expect(modal.overlay.querySelector(".el-pad-part").textContent).toContain("C_1206");
        const pick = modal.overlay.querySelectorAll(".el-pad-net").find((p: any) => p.dataset.pad === "1");
        expect(pick.value, "the first part's assignment is not readable again").toBe("SIG");
      });

      it("lists the battery as a part of its own, first, with both terminals wired", () => {
        // the battery gets a parts list row
        const { modal, at } = withRails();
        placeAndSelect(modal, "C_1206", at);
        expect(allPartRows(modal).map((r) => r.tag)).toEqual(["BT1", "C1"]);
        expect(allPartRows(modal)[0]!.wired).toBe("2/2");
      });

      it("offers the battery's two terminals, reading PWR and GND", () => {
        const { modal } = withRails();
        modal.overlay.querySelectorAll(".el-placed-row")[0].dispatch("click", {}); // BT1
        expect(modal.selected).toEqual({ kind: "part", index: -1 });
        expect(modal.overlay.querySelector(".el-pad-part").textContent).toContain("Battery");
        const rows = modal.overlay.querySelectorAll(".el-pad-net")
          .map((box: any) => [box.dataset.pad, box.value]);
        expect(rows).toEqual([["+", "PWR"], ["−", "GND"]]);
      });

      it("runs copper to the battery on a circuit with no hinge LED to bus", () => {
        // with only free LEDs there is no bus, so the netlist must reach the battery
        const { modal } = openOn(grid2x2());
        modal.selectTool("battery");
        tapFlat(modal, { x: 0.5, y: 0.5 });
        modal.selectPlaceMode("free");
        placeAndSelect(modal, "LED_1206", { x: 1.5, y: 0.5 });
        wirePad(modal, "1", "PWR");
        wirePad(modal, "2", "GND");
        placeAndSelect(modal, "LED_1206", { x: 1.5, y: 1.5 });
        wirePad(modal, "1", "PWR");
        wirePad(modal, "2", "GND");
        route(modal);

        expect(modal.circuit.leds, "this is the netlist case: no hinge LED, so no bus").toHaveLength(0);
        const faces = flatFaces(grid2x2());
        const term = batteryTerminals(
          faces[modal.circuit.battery.face].centroid,
          patternDiag(faces),
          faces[modal.circuit.battery.face].poly,
          modal.tapeW(),
        );
        const near = modal.routed.traces
          .filter((t: any) => t.net === "pwr")
          .flatMap((t: any) => t.pts)
          .some((p: any) => Math.hypot(p.x - term.pwr.x, p.y - term.pwr.y) < modal.tapeW());
        expect(near, "no PWR copper reaches the battery's + terminal").toBe(true);
        const nearGnd = modal.routed.traces
          .filter((t: any) => t.net === "gnd")
          .flatMap((t: any) => t.pts)
          .some((p: any) => Math.hypot(p.x - term.gnd.x, p.y - term.gnd.y) < modal.tapeW());
        expect(nearGnd, "no GND copper reaches the battery's − terminal").toBe(true);
        expect(modal.routed.netFaults, "the battery was reported rather than routed").toEqual([]);
      });

      it("reports a battery terminal left behind by a battery that is gone", () => {
        // a loaded file can hold a battery terminal with no battery, so report it
        const { modal } = withRails();
        modal.circuit.battery = null;
        route(modal);
        const fault = modal.routed.netFaults.find((f: any) => f.part === -1);
        expect(fault?.why).toContain("no battery on this side");
      });

      it("takes the battery's terminals off the circuit when the battery comes off the sheet", () => {
        const { modal } = withRails();
        expect(modal.circuit.terminals.some((t: any) => t.part === -1)).toBe(true);
        modal.selectTool("battery");
        tapFlat(modal, { x: 0.5, y: 0.5 }); // the face it is on: a second tap takes it off
        expect(modal.circuit.battery).toBeNull();
        expect(modal.circuit.terminals.some((t: any) => t.part === -1)).toBe(false);
        expect(allPartRows(modal).map((r) => r.tag)).not.toContain("BT1");
      });

      it("says how many of each part's pads are on a net, and marks one with none", () => {
        const { modal, at } = withRails();
        addNet(modal, "SIG");
        placeAndSelect(modal, "SW_SPDT", at); // three terminals, none defaulted
        expect(partRows(modal)[0]!.wired).toBe("0/3");

        wirePad(modal, "1", "SIG");
        expect(partRows(modal)[0]!.wired).toBe("1/3");
      });

      it("marks the selected row, and follows the canvas selection", () => {
        const { modal, at } = withRails();
        const [a, b] = spots(modal);
        placeAndSelect(modal, "C_1206", a!);
        placeAndSelect(modal, "R_1206", b!);
        expect(partRows(modal).map((r) => r.active)).toEqual([false, true]);

        tapFlat(modal, modal.circuit.parts[0]); // picked up on the canvas instead
        expect(partRows(modal).map((r) => r.active)).toEqual([true, false]);
      });

      it("follows a part picked up on the canvas, from the press rather than the click", () => {
        // pressing a free part selects it at once, a press without a move commits nothing
        const { modal, at } = withRails();
        const [a, b] = spots(modal);
        placeAndSelect(modal, "C_1206", a!);
        placeAndSelect(modal, "R_1206", b!);
        const p0 = modal.circuit.parts[0];
        expect(p0.free, "the part was seated in a rail, so pressing it starts no drag").toBe(true);
        const { x: clientX, y: clientY } = modal.tp(p0);
        modal.svg.dispatch("pointerdown", { button: 0, clientX, clientY, pointerId: 1 });
        expect(partRows(modal).map((r) => r.active)).toEqual([true, false]);
        expect(modal.overlay.querySelector(".el-pad-part").textContent).toContain("C_1206");
      });

      it("empties itself when a new pattern is loaded under it", () => {
        // circuit resets with the pattern, so the list must too
        const { modal, at } = withRails();
        placeAndSelect(modal, "C_1206", at);
        expect(partRows(modal)).toHaveLength(1);
        modal.setPattern(grid2x2());
        expect(partRows(modal)).toHaveLength(0);
        expect(modal.overlay.querySelector(".el-placed").hidden).toBe(true);
        expect(modal.overlay.querySelector(".el-pads").hidden).toBe(true);
      });

      it("is not shown at all until something is placed", () => {
        // empty only on an untouched pattern, withRails places a battery
        const { modal } = openOn(grid2x2());
        expect(modal.overlay.querySelector(".el-placed").hidden).toBe(true);
        modal.selectTool("battery");
        tapFlat(modal, { x: 0.5, y: 0.5 });
        expect(modal.overlay.querySelector(".el-placed").hidden).toBe(false);
      });
    });

    describe("nets", () => {
      it("declares a net, and refuses a name already in use", () => {
        const { modal } = withRails();
        addNet(modal, "PWR");
        addNet(modal, "GND");
        expect(netChips(modal).map((n) => n.name)).toEqual(["PWR", "GND"]);

        addNet(modal, "pwr"); // same name, different case -- a typo, not a design
        expect(netChips(modal)).toHaveLength(2);
        expect(modal.statusEl.textContent).toContain("already a net called pwr");
      });

      it("keeps a net's id when it is renamed, so the pads on it stay wired", () => {
        // rename keeps the id, Terminal.net points at it
        const { modal, at } = withRails();
        addNet(modal, "PWR");
        const id = modal.circuit.nets[0].id;
        placeAndSelect(modal, "C_1206", at);
        wirePad(modal, "1", "PWR");
        expect(padTerminals(modal)).toEqual([{ part: 0, pad: "1", net: id }]);

        const box = modal.overlay.querySelector(".el-net-name");
        box.value = "VCC";
        box.dispatch("change", {});

        // compare fields, nets also carry color
        expect(modal.circuit.nets[0].id).toBe(id);
        expect(modal.circuit.nets[0].name).toBe("VCC");
        expect(padTerminals(modal), "the rename unwired the pad").toEqual([
          { part: 0, pad: "1", net: id },
        ]);
      });

      it("unwires the pads on a net when the net is deleted", () => {
        const { modal, at } = withRails();
        addNet(modal, "PWR");
        placeAndSelect(modal, "C_1206", at);
        wirePad(modal, "1", "PWR");
        expect(padTerminals(modal)).toHaveLength(1);

        const before = modal.circuit.nets.length;
        const doomed = modal.circuit.nets.find((n: any) => n.name === "PWR").id;
        modal.overlay.querySelectorAll(".el-net-del")[
          modal.circuit.nets.findIndex((n: any) => n.id === doomed)
        ].dispatch("click", {});

        // one fewer net and the right one gone. Circuits start with PWR and GND
        expect(modal.circuit.nets).toHaveLength(before - 1);
        expect(modal.circuit.nets.map((n: any) => n.id)).not.toContain(doomed);
        // the battery's terminal on the other rail survives
        expect(padTerminals(modal), "a terminal was left pointing at a deleted net").toHaveLength(0);
        expect((modal.circuit.terminals ?? []).map((t: any) => t.net)).not.toContain(doomed);
        // two: the capacitor pad and the battery's plus, both on PWR
        expect(modal.statusEl.textContent).toContain("unwired 2 pads");
      });

      it("offers a part's terminals by name, and not its mounting pegs", () => {
        // pad names come from terminals(fp), so locating pegs are not offered
        const { modal, at } = withRails();
        addNet(modal, "PWR");
        placeAndSelect(modal, "SW_SPDT", at);
        const offered = modal.overlay.querySelectorAll(".el-pad-net").map((p: any) => p.dataset.pad);
        expect(offered).toEqual(terminals(SW_SPDT).map(([name]) => name));
        expect(offered).toHaveLength(3); // the three throws, not the five copper pads
      });

      it("shows the pad panel only for a part that has pads to wire", () => {
        const { modal, at } = withRails();
        addNet(modal, "PWR");
        // LED polarity belongs to the router, no pads to assign
        tapFlat(modal, modal.gaps[0].point);
        expect(modal.selected.kind).toBe("led");
        expect(modal.overlay.querySelector(".el-pads").hidden).toBe(true);

        placeAndSelect(modal, "C_1206", at);
        expect(modal.overlay.querySelector(".el-pads").hidden).toBe(false);
      });

      it("declares a net from the pad row when the name typed is not one yet", () => {
        // typing a new name wires the pad and declares the net in one step
        const { modal, at } = withRails();
        const before = modal.circuit.nets.length;
        placeAndSelect(modal, "C_1206", at);
        wirePad(modal, "1", "SDA");

        const made = modal.circuit.nets.find((n: any) => n.name === "SDA");
        expect(made, "typing a new name did not declare the net").toBeTruthy();
        expect(modal.circuit.nets).toHaveLength(before + 1);
        // Wired to the net it just made, not merely alongside it.
        expect(padTerminals(modal)).toEqual([{ part: 0, pad: "1", net: made.id }]);
        // And it is a net like any other: coloured, and offered to every row after it.
        expect(made.color).toBeTruthy();
        expect(made.id).not.toBe("");
      });

      it("takes an existing net by name rather than declaring a second one that reads the same", () => {
        // typing an existing name in another case reuses the net, no second GND
        const { modal, at } = withRails();
        addNet(modal, "GND");
        const n = modal.circuit.nets.length;
        placeAndSelect(modal, "C_1206", at);
        wirePad(modal, "1", "gnd");

        expect(modal.circuit.nets).toHaveLength(n);
        expect(padTerminals(modal)[0].net).toBe(
          modal.circuit.nets.find((x: any) => x.name === "GND").id,
        );
      });

      it("moves a pad from one net to another rather than putting it on both", () => {
        // Two nets on one pad is a short, and the router would dutifully build it.
        const { modal, at } = withRails();
        addNet(modal, "PWR");
        addNet(modal, "GND");
        placeAndSelect(modal, "C_1206", at);
        wirePad(modal, "1", "PWR");
        wirePad(modal, "1", "GND");
        expect(padTerminals(modal)).toHaveLength(1);
        expect(padTerminals(modal)[0].net).toBe(modal.circuit.nets[1].id);

        // and the blank option removes it from the net
        const pick = modal.overlay.querySelectorAll(".el-pad-net").find((p: any) => p.dataset.pad === "1");
        pick.value = "";
        pick.dispatch("change", {});
        expect(padTerminals(modal)).toHaveLength(0);
      });

      it("clears a pad with its x button, and as soon as the net box is emptied", () => {
        const { modal, at } = withRails();
        placeAndSelect(modal, "C_1206", at);
        const box = (pad: string) => modal.overlay.querySelectorAll(".el-pad-net").find((p: any) => p.dataset.pad === pad);
        const off = (pad: string) => modal.overlay.querySelectorAll(".el-pad-off")[Number(pad) - 1];
        wirePad(modal, "1", "PWR");
        wirePad(modal, "2", "GND");
        expect(padTerminals(modal)).toHaveLength(2);
        off("1").dispatch("click", {});
        expect(padTerminals(modal)).toHaveLength(1);
        expect(box("1").value).toBe("");
        // Emptying the box commits on the input event, with no blur or Enter.
        box("2").value = "";
        box("2").dispatch("input", {});
        expect(padTerminals(modal)).toHaveLength(0);
      });

      it("renumbers the terminals when a part below them is deleted", () => {
        // Terminal.part is an index into circuit.parts, so deleting a part must reindex terminals
        const { modal } = withRails();
        addNet(modal, "PWR");
        const net = modal.circuit.nets[0].id;
        const run = modal.routed.traces.find((t: any) => t.net === "pwr");
        // free mode so the parts do not snap to the same hinge midpoint
        modal.selectPlaceMode("free");
        placeAndSelect(modal, "C_1206", alongRun(run, 0.25));
        wirePad(modal, "1", "PWR");
        placeAndSelect(modal, "R_1206", alongRun(run, 0.75));
        wirePad(modal, "2", "PWR");
        expect(modal.circuit.parts.map((p: any) => p.component)).toEqual(["C_1206", "R_1206"]);
        expect(padTerminals(modal)).toEqual([
          { part: 0, pad: "1", net },
          { part: 1, pad: "2", net },
        ]);

        // Select the capacitor -- part 0 -- and delete it.
        tapFlat(modal, modal.circuit.parts[0]);
        expect(modal.selected).toEqual({ kind: "part", index: 0 });
        (globalThis as any).document.dispatch("keydown", { key: "Delete" });

        expect(modal.circuit.parts.map((p: any) => p.component)).toEqual(["R_1206"]);
        // capacitor terminal removed, resistor reindexed to 0. Battery uses -1, so never shifts
        expect(padTerminals(modal)).toEqual([{ part: 0, pad: "2", net }]);
      });

      it("carries the nets and the terminals through to the controller", () => {
        // nets must survive the round trip through the clone
        const { modal, edits, at } = withRails();
        addNet(modal, "PWR");
        placeAndSelect(modal, "C_1206", at);
        wirePad(modal, "1", "PWR");

        const sent = edits[edits.length - 1] as any;
        expect(sent.nets).toEqual(modal.circuit.nets);
        expect(sent.terminals).toEqual(modal.circuit.terminals);
        expect(sent.nets, "the clone shares the modal's own array").not.toBe(modal.circuit.nets);
        expect(sent.terminals[0], "the clone shares a terminal object").not.toBe(modal.circuit.terminals[0]);
      });

      it("keeps the declared nets through Clear, and drops what they were wired to", () => {
        const { modal, at } = withRails();
        addNet(modal, "PWR");
        placeAndSelect(modal, "C_1206", at);
        wirePad(modal, "1", "PWR");

        const declared = modal.circuit.nets.map((n: any) => n.name);
        modal.overlay.querySelector(".el-clear").dispatch("click", {});
        // Clear keeps every declared net, including the seeded PWR and GND
        expect(modal.circuit.nets.map((n: any) => n.name), "the net names were thrown away").toEqual(declared);
        expect(modal.circuit.terminals, "a terminal outlived the part it was on").toHaveLength(0);
        expect(modal.circuit.parts ?? []).toHaveLength(0);
      });

      it("offers every part in the library, all of them wirable", () => {
        // nothing offered that the library cannot resolve
        const { modal } = openOn(grid2x2());
        const offered = rows(modal).map((r) => r.value);
        expect(offered.length).toBeGreaterThan(100);
        for (const id of offered) {
          expect(componentById(id), `${id} is offered and does not resolve`).toBeTruthy();
        }
      });
    });

    it("says so when a placed part did not fit", () => {
      // router drops a part on a too-short run, the click must not register silently
      const { modal } = withRails();
      modal.circuit = { ...modal.circuit, parts: [{ component: "C_1206", x: 0, y: 0 }] };
      modal.routed = { ...modal.routed, parts: [] };
      modal.renderStatus();
      expect(modal.statusEl.textContent).toContain("1 part did not fit");
    });

    it("keys the legend to the colours actually on the canvas", () => {
      // legend must only name colours the canvas paints
      const { modal } = openOn(grid2x2());
      const legend = modal.overlay.innerHTML as string;
      expect(legend).toContain(PCB_COLOURS.mask);
      expect(legend).toContain(PCB_COLOURS.componentLabel);
      expect(legend, "the legend still keys the old grey contact").not.toContain("el-key-res");
    });

    it("draws each part as its real footprint pads, not an invented body", () => {
      // each terminal is drawn as its real cut pad outline, copper with the mask opening over it
      const { modal, at } = withRails();
      auto(modal); // the router's own output is what this test is about
      modal.selectPlaceMode("free");
      pick(modal, "C_1206");
      tapFlat(modal, at);

      const html = modal.svg.innerHTML as string;
      // LED shares the group, so count the capacitor alone
      const drawn = modal.drawnParts().filter((d: any) => d.component === "C_1206");
      expect(drawn).toHaveLength(1);
      // grouped by layer across the board like svg-pcb, so read pads from the layer groups
      const groupOf = (id: string): string => {
        const m = new RegExp(`<g id="${id}"[^>]*>([\\s\\S]*?)</g>`).exec(html);
        expect(m, `the board has no ${id} layer`).toBeTruthy();
        return m![1]!;
      };
      const marks = groupOf("F.Cu") + groupOf("F.Mask") + groupOf("origins");
      // one copper and one mask path per footprint terminal, counted from the library
      const pins = terminals(drawn[0].footprint).length;
      expect(pins).toBe(2); // a 1206 capacitor
      expect(drawn[0].shape.leads).toHaveLength(pins);
      // counted over the whole group, LED pads included
      const all = modal.drawnParts().reduce((n: number, d: any) => n + terminals(d.footprint).length, 0);
      // copper has no stroke, the opaque mask covers it
      expect(groupOf("F.Cu"), "the pads still carry the kiri rim").not.toContain("stroke-width");
      const copper = marks.match(new RegExp(`fill="${PCB_COLOURS.copper}"`, "g")) ?? [];
      const mask = marks.match(new RegExp(`fill="${PCB_COLOURS.mask}"`, "g")) ?? [];
      expect(copper).toHaveLength(all);
      expect(mask).toHaveLength(all);
      expect(marks, "the black cartoon body is still being drawn").not.toContain("#111111");
      expect(marks, "the grey cartoon contacts are still being drawn").not.toContain("#c3cad6");
      // And the origin dot that says where the part's own centre is.
      expect(marks).toContain(PCB_COLOURS.origin);
    });

    it("numbers the designators per family across every part on the canvas at once", () => {
      // LED, battery and library parts share one designator sequence, matching the cut file
      const { modal } = withRails();
      auto(modal); // the router's own output is what this test is about
      const mid = (t: any): { x: number; y: number } => t.pts[Math.floor(t.pts.length / 2)];
      // roomiest run of each net, so every part has space to sit
      const runLen = (t: any): number => {
        let s = 0;
        for (let i = 1; i < t.pts.length; i++) s += Math.hypot(t.pts[i].x - t.pts[i - 1].x, t.pts[i].y - t.pts[i - 1].y);
        return s;
      };
      const roomiest = (net: string): any =>
        modal.routed.traces.filter((t: any) => t.net === net).sort((a: any, b: any) => runLen(b) - runLen(a))[0];
      // one of each kind on its own run, a second part on one run won't fit
      modal.selectTool("resistor");
      tapFlat(modal, mid(roomiest("pwr")));
      modal.selectTool("switch");
      // longest GND run first: a switch is refused near bends or the other rail
      sw: for (const t of modal.routed.traces.filter((x: any) => x.net === "gnd").sort((a: any, b: any) => runLen(b) - runLen(a))) {
        for (const p of t.pts) {
          tapFlat(modal, p);
          if (modal.drawnParts().some((d: any) => d.component === "SW_SPDT")) break sw;
        }
      }
      modal.selectPlaceMode("free");
      pick(modal, "R_2010");
      // try every point of every bare run until one takes the part
      outer: for (const t of modal.routed.traces.filter((x: any) => x.width === undefined)) {
        for (const p of t.pts) {
          tapFlat(modal, p);
          if (modal.routedParts().length) break outer;
        }
      }
      // LEDs come last, the order both cut files use (see drawnParts)
      expect(modal.drawnParts().map((d: any) => d.component))
        .toEqual(["R_1206", "SW_SPDT", "R_2010", "LED_1206"]);

      // Zoomed in far enough that the text is worth emitting at all.
      modal.zoomBy(4);
      const html = modal.svg.innerHTML as string;
      const tags = [...html.matchAll(
        new RegExp(`fill="${PCB_COLOURS.componentLabel}"[^>]*>([^<]+)<`, "g"),
      )].map((m) => m[1]);
      // both resistors numbered in one family, whichever list they came from
      expect(tags).toEqual(["R1", "SW1", "R2", "LED1"]);
    });

    it("holds the pin names back until a pad is big enough on screen to carry one", () => {
      // labels appear with zoom, designator then pin names, and nothing moves
      const { modal, at } = withRails();
      modal.selectPlaceMode("free");
      pick(modal, "C_1206");
      tapFlat(modal, at);
      modal.fitView();
      modal.draw();

      const placement = (): string[] =>
        modal.drawnParts().map((d: any) => JSON.stringify(d.shape.leads));
      const where = placement();
      const html = (): string => modal.svg.innerHTML as string;

      // at Fit a 1206 is a few pixels, so no labels
      const before = html();
      expect(before, "a pin name at Fit, where it is a smear").not.toContain(PCB_COLOURS.padLabel);
      expect(before, "a designator at Fit, where it is a smear").not.toContain(PCB_COLOURS.componentLabel);
      expect(modal.drawnParts().every((d: any) => !modal.padLabelsFit(d.shape))).toBe(true);

      // zoom repaints parts without editing the circuit
      let designatorAt = 0, pinNamesAt = 0, zoom = 1;
      for (let i = 0; i < 10 && !pinNamesAt; i++) {
        modal.zoomBy(1.5);
        zoom *= 1.5;
        if (!designatorAt && html().includes(PCB_COLOURS.componentLabel)) designatorAt = zoom;
        if (!pinNamesAt && html().includes(PCB_COLOURS.padLabel)) pinNamesAt = zoom;
        // Whatever is or is not written, the copper never moves to make room for it.
        expect(placement(), `parts moved at ${zoom.toFixed(2)}x`).toEqual(where);
      }

      expect(designatorAt, "the designator never appeared").toBeGreaterThan(0);
      expect(pinNamesAt, "the pin names never appeared").toBeGreaterThan(0);
      // designator first: it sits beside the part, pin names sit inside pads
      expect(designatorAt).toBeLessThan(pinNamesAt);
      // both must appear at a reachable zoom
      expect(pinNamesAt, "pin names need an unreasonable zoom").toBeLessThan(12);
      expect(html()).not.toBe(before);
    });

    it("puts the placed parts in both cut files", () => {
      // parts must appear on the copper files (drawn, never cut)
      const svgs: string[] = [];
      const { modal, at } = withRails();
      auto(modal); // the router's own output is what this test is about
      (globalThis as any).URL = { createObjectURL: () => "blob:mock", revokeObjectURL: () => {} };
      (globalThis as any).Blob = class {
        constructor(parts: any[]) {
          svgs.push(String(parts[0]));
        }
      };

      // no library part placed yet. Both files have a parts layer for the LED but no capacitor
      modal.overlay.querySelector(".el-export").dispatch("click", {});
      modal.overlay.querySelector(".el-export-carrier").dispatch("click", {});
      const [stripsBefore, carrierBefore] = svgs.splice(0, 2);
      expect(stripsBefore).not.toContain(">C1<");
      expect(carrierBefore).not.toContain(">C1<");

      modal.selectPlaceMode("free");
      pick(modal, "C_1206");
      tapFlat(modal, at);
      expect(modal.routed.parts, "the router placed nothing to export").toHaveLength(1);

      modal.overlay.querySelector(".el-export").dispatch("click", {});
      modal.overlay.querySelector(".el-export-carrier").dispatch("click", {});
      const [stripsAfter, carrierAfter] = svgs.splice(0, 2);
      // each file draws the part on its own annotation layer
      expect(stripsAfter, "the part never reached the strips file").toContain('<g id="parts">');
      expect(carrierAfter, "the part never reached the carrier file").toContain('<g id="annotation"');
      expect(stripsAfter, "the part is not named in the strips file").toContain(">C1<");
      expect(carrierAfter, "the part is not named in the carrier file").toContain(">C1<");

      delete (globalThis as any).URL;
      delete (globalThis as any).Blob;
    });
  });


  it("lands a net's copper on the pad the canvas draws, in the canvas's own flipped frame", () => {
    // tp() maps y to maxY - y, so the canvas frame is mirrored and an across-run perpendicular flips sign
    // partShape must use flat units like placementOf. Only a test through tp() sees this
    const { modal } = openOn(grid2x2());
    auto(modal); // the router's own output is what this test is about
    const f = modal.faces;
    modal.circuit = {
      ...modal.circuit,
      parts: [
        { component: "Module_XIAO_Generic_SocketSMD", x: f[0].centroid.x, y: f[0].centroid.y, free: true, rot: 0 },
        { component: "C_1206", x: f[3].centroid.x, y: f[3].centroid.y, free: true, rot: 0 },
      ],
      terminals: [{ part: 0, pad: "1", net: "pwr" }, { part: 1, pad: "1", net: "pwr" }],
    };
    modal.render();

    const xiao = modal.drawnParts().find((d: any) => d.component.startsWith("Module_XIAO"));
    expect(xiao, "the socket was not drawn at all").toBeTruthy();
    const traces = modal.routed.traces.filter((t: any) => t.net === "pwr");
    expect(traces.length, "the net laid no copper to land anywhere").toBeGreaterThan(0);
    // every endpoint of the net's copper, in the drawn frame
    const ends = traces
      .flatMap((t: any) => [t.pts[0], t.pts[t.pts.length - 1]])
      .map((p: any) => modal.tp(p));
    const reach = (name: string): number => {
      const l = xiao.shape.leads.find((q: any) => q.name === name);
      const c = { x: (l.a.x + l.b.x) / 2, y: (l.a.y + l.b.y) / 2 };
      return Math.min(...ends.map((e: any) => Math.hypot(e.x - c.x, e.y - c.y)));
    };

    expect(reach("1"), "no copper ends on the pad the canvas labels 1").toBeLessThan(1e-6);
    // pad 5 is where the mirrored frame put it
    expect(reach("5"), "copper ends on drawn pad 5 — the frame's reflection is back").toBeGreaterThan(5);
  });

  describe("which LED", () => {
    it("draws each LED from its own footprint, so two packages on one circuit differ", () => {
      // saved circuits may name either package, so each LED uses its own footprint
      const { modal } = openOn(grid2x2());
      modal.selectTool("battery");
      tapFlat(modal, { x: 0.5, y: 0.5 });
      modal.selectTool("led");
      tapFlat(modal, modal.gaps[0].point);
      tapFlat(modal, modal.gaps[1].point);
      // The second is a 0603, the way a file that carries one says so.
      modal.circuit = {
        ...modal.circuit,
        leds: modal.circuit.leds.map((l: any, i: number) => (i === 1 ? { ...l, component: "LED_0603" } : l)),
      };

      const leds = modal.drawnParts().filter((d: any) => d.component.startsWith("LED_"));
      expect(leds.map((d: any) => d.component)).toEqual(["LED_1206", "LED_0603"]);
      // lead height comes from the footprint
      for (const d of leds) {
        const l = d.shape.leads[0];
        expect(Math.hypot(l.b.x - l.a.x, l.b.y - l.a.y))
          .toBeCloseTo(padSize(padNamed(d.footprint, "1")).h, 4);
      }
      const span = (d: any): number =>
        Math.hypot(d.shape.leads[0].b.x - d.shape.leads[0].a.x, d.shape.leads[0].b.y - d.shape.leads[0].a.y);
      expect(span(leds[0]), "both LEDs came out the same size").toBeGreaterThan(span(leds[1]));
      // pads carry terminal names, pad 1 (anode) on the PWR pad
      expect(leds[0].shape.leads.map((l: any) => l.name)).toEqual(["1", "2"]);
    });

    it("places a hinge LED as the default package, naming it by leaving the field out", () => {
      // no LED package picker in the toolbar. component stays absent so old and new circuits serialise alike
      const { modal, edits } = openOn(grid2x2());
      expect(modal.overlay.querySelector(".el-led-part"), "the LED package picker is still in the toolbar")
        .toBe(null);

      modal.selectTool("led");
      tapFlat(modal, modal.gaps[0].point);
      expect(modal.circuit.leds).toEqual([{ a: modal.gaps[0].faceA, b: modal.gaps[0].faceB }]);
      // survives the clone with no invented field
      const sent = edits[edits.length - 1] as any;
      expect(sent.leds.map((l: any) => l.component)).toEqual([undefined]);
    });

    it("keeps the hinge pick radius off the LED's size", () => {
      // pick radius depends on the pattern size
      const { modal } = openOn(grid2x2());
      const diag = Math.hypot(
        modal.bounds.maxX - modal.bounds.minX, modal.bounds.maxY - modal.bounds.minY,
      );
      expect(modal.pickRadius()).toBe(Math.max(2, diag * 0.06));
    });

    it("paints a declared net's copper in the colour the author gave it, not in GND black", () => {
      // fill= loses to any CSS rule, so net colour must be emitted as style to beat .el-tape-gnd
      const { modal } = openOn(grid2x2());
      modal.circuit = {
        ...modal.circuit,
        nets: [{ id: "sig", name: "SIG", color: "#16a34a" }],
        parts: [
          { component: "R_1206", x: modal.faces[0].centroid.x, y: modal.faces[0].centroid.y, free: true },
          { component: "R_1206", x: modal.faces[1].centroid.x, y: modal.faces[1].centroid.y, free: true },
        ],
        terminals: [{ part: 0, pad: "1", net: "sig" }, { part: 1, pad: "1", net: "sig" }],
      };
      modal.render();

      const html = modal.svg.innerHTML as string;
      if (html.includes("el-tape el-tape-gnd")) {
        // net colour as inline style so a class cannot override it
        expect(html).toContain("style=\"fill:#16a34a\"");
        expect(html).not.toMatch(/class="el-tape el-tape-gnd" fill="#16a34a"/);
      }
    });

    it("draws a line from a terminal the router could not reach to the copper it belongs on, and none once the net is whole", () => {
      // stranded pads get a line on the canvas, and it goes once copper joins them
      const { modal } = openOn(grid2x2());
      auto(modal); // the router's own output is what this test is about

      // net with pads on faces the router cannot join: no battery, no copper
      modal.circuit = {
        ...modal.circuit,
        nets: [{ id: "x1", name: "X1", color: "#1f6feb" }],
        parts: [
          { component: "R_1206", x: modal.faces[0].centroid.x, y: modal.faces[0].centroid.y, free: true },
          // off the material, faceOfPoint returns -1 so it can never be reached
          { component: "R_1206", x: 100, y: 100, free: true },
        ],
        terminals: [
          { part: 0, pad: "1", net: "x1" },
          { part: 1, pad: "1", net: "x1" },
        ],
      };
      modal.render();

      const stranded = (modal.routed.nets ?? []).reduce(
        (a: number, n: any) => a + n.stranded.length, 0);
      expect(stranded, "the fixture is meant to strand a terminal").toBeGreaterThan(0);
      expect(modal.svg.innerHTML).toContain("el-ratsnest");

      // no netlist, nothing missing
      modal.circuit = { ...modal.circuit, nets: [], terminals: [] };
      modal.render();
      expect(modal.svg.innerHTML).not.toContain("el-ratsnest");
    });

    it("rings an LED the copper never reached, and the one that is selected", () => {
      // orphan and selected marks are all that mark an LED beyond its footprint. No battery, nothing reachable
      const { modal } = openOn(grid2x2());
      modal.selectTool("led");
      tapFlat(modal, modal.gaps[0].point);
      route(modal);
      expect(modal.routed.unreachable).toContain(0);
      expect(modal.svg.innerHTML).toContain("el-led-orphan");
      expect(modal.svg.innerHTML).toContain("el-led-selected");

      // ring has a minimum size, a 0603 is 1.5mm across
      const r = [...(modal.svg.innerHTML as string).matchAll(
        /r="([\d.]+)" class="el-led-(?:orphan|selected)"/g,
      )].map((m) => Number(m[1]));
      expect(r).toHaveLength(2);
      for (const x of r) expect(x).toBeGreaterThanOrEqual(1.7);
    });
  });


  /** Wire tool in the modal: arming, pointer, store round trip, live repaint. Gestures: wire-tool.test.ts */
  describe("drawing copper by hand", () => {
    /** Palette button that arms tool */
    function toolBtn(modal: any, tool: string): any {
      return modal.overlay.querySelectorAll(".el-tool").find((b: any) => b.dataset.tool === tool);
    }

    it("arms from the palette, and abandons a part-drawn wire when another tool is picked", () => {
      const { modal } = openOn(grid2x2());
      // inert until armed: with the LED tool a tap places an LED
      tapFlat(modal, { x: 0.3, y: 0.3 });
      expect(modal.wire.drawing()).toBe(false);

      toolBtn(modal, "wire").click();
      expect(toolBtn(modal, "wire").classList.contains("is-active")).toBe(true);
      // It places no part, so the library picker must not read as armed alongside it.
      expect(modal.activePart()).toBe(null);

      tapFlat(modal, { x: 0.3, y: 0.3 });
      expect(modal.wire.drawing()).toBe(true);

      // switching tools drops a half-drawn wire. Any tool works, battery is used
      toolBtn(modal, "battery").click();
      expect(modal.wire.drawing()).toBe(false);
      expect(modal.circuit.wires ?? []).toHaveLength(0);
    });

    it("takes the pointer while armed, so drawing a wire never pans the canvas", () => {
      const { modal } = openOn(grid2x2());
      toolBtn(modal, "wire").click();
      const box = (): string => modal.svg.getAttribute("viewBox") as string;
      const before = box();
      const at = modal.tp({ x: 0.3, y: 0.3 });
      modal.svg.dispatch("pointerdown", { button: 0, clientX: at.x, clientY: at.y, pointerId: 1 });
      modal.svg.dispatch("pointermove", { clientX: at.x + 40, clientY: at.y + 40, pointerId: 1 });
      expect(box()).toBe(before);
    });

    it("commits the wire on the finishing tap, and the store gets it", () => {
      const { modal, edits } = openOn(grid2x2());
      toolBtn(modal, "wire").click();
      const a = { x: 0.3, y: 0.3 }, b = { x: 1.7, y: 0.3 };
      tapFlat(modal, a);
      tapFlat(modal, b);
      // nothing committed until the wire is finished
      expect(modal.circuit.wires ?? []).toHaveLength(0);
      tapFlat(modal, b); // tapping the last point laid is the finish gesture

      expect(modal.circuit.wires).toHaveLength(1);
      expect(modal.circuit.wires[0].pts).toHaveLength(2);
      // drawn as the cut outline
      expect(modal.svg.innerHTML).toContain("el-wire-copper");

      // cloneCircuit drops unnamed fields, so wires must survive the trip to the store
      const stored = edits[edits.length - 1] as any;
      expect(stored.wires).toHaveLength(1);
      expect(stored.wires[0].pts).toEqual(modal.circuit.wires[0].pts);
      // stored copy of the array
      expect(stored.wires[0].pts[0]).not.toBe(modal.circuit.wires[0].pts[0]);
    });

    it("keeps a wire drawn onto a part's pad attached to that part", () => {
      const { modal, edits } = openOn(grid2x2());
      // battery and LED so there is copper and a terminal to snap to
      modal.selectTool("battery");
      tapFlat(modal, { x: 0.5, y: 0.5 });
      modal.selectTool("led");
      tapFlat(modal, modal.gaps[0].point);
      route(modal);
      expect(modal.routed.traces.length).toBeGreaterThan(0);
      const pwr = batteryTerminals(
        modal.faces[0].centroid, patternDiag(modal.faces), modal.faces[0].poly, modal.tapeW(),
      ).pwr;

      toolBtn(modal, "wire").click();
      tapFlat(modal, pwr);
      tapFlat(modal, { x: 1.7, y: 1.7 });
      tapFlat(modal, { x: 1.7, y: 1.7 });

      const wire = modal.circuit.wires[0];
      // stored as what it is attached to, so the wire follows it
      expect(wire.pts[0].kind).toBe("battery");
      // carries the rail's net, so it is not counted as crossing it
      expect(wire.net).toBe("pwr");
      expect((edits[edits.length - 1] as any).wires[0].net).toBe("pwr");
    });

    it("repaints the wire's own layer, leaving the rest of the canvas byte-identical", () => {
      const { modal } = openOn(grid2x2());
      toolBtn(modal, "wire").click();
      tapFlat(modal, { x: 0.3, y: 0.3 });

      // in the mock DOM the live layer has its own innerHTML, so svg.innerHTML is just the static half
      const staticBefore = modal.svg.innerHTML as string;
      expect(staticBefore).toContain("el-static");
      expect(staticBefore).toContain("el-live");
      const liveBefore = modal.liveLayer().innerHTML as string;

      const at = modal.tp({ x: 1.2, y: 0.9 });
      modal.svg.dispatch("pointermove", { clientX: at.x, clientY: at.y, pointerId: 1 });

      // The rubber band moved...
      const liveAfter = modal.liveLayer().innerHTML as string;
      expect(liveAfter).not.toBe(liveBefore);
      expect(liveAfter).toContain("el-wire-band");
      // static half unchanged by the live repaint. The test below checks no repaint happened
      expect(modal.svg.innerHTML).toBe(staticBefore);
    });

    it("does not repaint the canvas at all on a pointer move", () => {
      // assert draw() is not called: it is deterministic, so a redundant repaint leaves content identical
      // a full re-plan is slow, so the tool commits once on pointer up
      const { modal } = openOn(grid2x2());
      toolBtn(modal, "wire").click();
      tapFlat(modal, { x: 0.3, y: 0.3 });

      let draws = 0;
      const real = modal.draw.bind(modal);
      modal.draw = () => {
        draws++;
        return real();
      };

      const at = modal.tp({ x: 1.2, y: 0.9 });
      modal.svg.dispatch("pointermove", { clientX: at.x, clientY: at.y, pointerId: 1 });
      expect(draws, "the canvas was repainted during a drag").toBe(0);
      // the band still moved, without a repaint
      expect(modal.liveLayer().innerHTML).toContain("el-wire-band");

      // same on a second move
      const on = modal.tp({ x: 1.4, y: 1.1 });
      modal.svg.dispatch("pointermove", { clientX: on.x, clientY: on.y, pointerId: 1 });
      expect(draws).toBe(0);
    });

    it("puts the live layer back after the canvas is repainted under it", () => {
      const { modal } = openOn(grid2x2());
      toolBtn(modal, "wire").click();
      tapFlat(modal, { x: 0.3, y: 0.3 });
      const at = modal.tp({ x: 1.2, y: 0.9 });
      modal.svg.dispatch("pointermove", { clientX: at.x, clientY: at.y, pointerId: 1 });
      expect(modal.liveLayer().innerHTML).toContain("el-wire-band");

      // the wire in progress survives a zoom rebuild
      modal.zoomBy(1.25);
      modal.render();
      expect(modal.liveLayer().innerHTML).toContain("el-wire-band");
    });

    /** Capture each SVG the modal downloads, in order. Returns the list and a teardown */
    function catchDownloads(): { svgs: string[]; done: () => void } {
      const svgs: string[] = [];
      (globalThis as any).URL = { createObjectURL: () => "blob:mock", revokeObjectURL: () => {} };
      (globalThis as any).Blob = class {
        constructor(parts: any[]) {
          svgs.push(String(parts[0]));
        }
      };
      return {
        svgs,
        done: () => {
          delete (globalThis as any).URL;
          delete (globalThis as any).Blob;
        },
      };
    }

    /** Draw one wire through the given flat points, finishing on the last */
    function drawWire(modal: any, pts: { x: number; y: number }[]): void {
      toolBtn(modal, "wire").click();
      for (const p of pts) tapFlat(modal, p);
      tapFlat(modal, pts[pts.length - 1]!); // tapping the last point laid finishes the wire
    }

    it("exports a sheet whose only copper is hand-drawn", () => {
      // wires shown on the canvas must be in the cut file
      const { modal } = openOn(grid2x2());
      const { svgs, done } = catchDownloads();

      modal.selectTool("battery");
      tapFlat(modal, { x: 0.5, y: 0.5 });
      expect(modal.routed.traces, "the router planned copper; this case is about a sheet with none")
        .toHaveLength(0);

      // nothing drawn yet, so nothing to cut and the status says so
      modal.overlay.querySelector(".el-export").dispatch("click", {});
      expect(svgs).toHaveLength(0);
      expect(modal.statusEl.textContent).toContain("Nothing to export");

      // a wire off the battery PWR terminal is PWR copper and gets a layer
      const term = batteryTerminals(
        modal.faces[0].centroid, patternDiag(modal.faces), modal.faces[0].poly, modal.tapeW(),
      );
      drawWire(modal, [term.pwr, { x: 1.6, y: 0.6 }]);
      expect(modal.circuit.wires[0].net).toBe("pwr");

      modal.overlay.querySelector(".el-export").dispatch("click", {});
      expect(svgs, "a sheet with copper on it exported nothing").toHaveLength(1);
      expect(modal.statusEl.textContent).toContain("1 PWR strip");
      done();
    });

    it("puts the drawn wire's own geometry in the strips file", () => {
      // the file's copper must match the canvas, checked as geometry so file formatting can change
      const { modal } = openOn(grid2x2());
      const { svgs, done } = catchDownloads();
      modal.selectTool("battery");
      tapFlat(modal, { x: 0.5, y: 0.5 });
      const term = batteryTerminals(
        modal.faces[0].centroid, patternDiag(modal.faces), modal.faces[0].poly, modal.tapeW(),
      );
      const far = { x: 1.6, y: 0.6 };
      drawWire(modal, [term.pwr, far]);

      modal.overlay.querySelector(".el-export").dispatch("click", {});
      const pwr = /<g id="pwr"[^>]*>([\s\S]*?)<\/g>/.exec(svgs[0]!)![1]!;
      const nums = [...pwr.matchAll(/[-\d.]+ [-\d.]+/g)].map((m) => {
        const [x, y] = m[0].split(" ").map(Number);
        return { x: x!, y: y! };
      });
      expect(nums.length, "no copper on the PWR layer").toBeGreaterThan(3);

      // far end of the wire, in sheet coordinates, has copper within half a tape width
      const { T, scale } = sheetFrame(modal.fold, { x: false, y: false }, undefined);
      const want = T(far);
      const near = Math.min(...nums.map((p) => Math.hypot(p.x - want.x, p.y - want.y)));
      expect(near).toBeLessThanOrEqual(modal.tapeW() * scale);
      done();
    });

    it("cuts a wire on no rail on a layer of its own in the strips file, and holds it in the carrier", () => {
      // a free-to-free wire is its own net, so strips gives it its own layer
      const { modal } = openOn(grid2x2());
      const { svgs, done } = catchDownloads();
      drawWire(modal, [{ x: 0.4, y: 0.4 }, { x: 1.6, y: 0.6 }]);
      expect(modal.circuit.wires[0].net, "a free wire should carry no net").toBeUndefined();

      modal.overlay.querySelector(".el-export").dispatch("click", {});
      expect(svgs, "the file was not built at all").toHaveLength(1);
      expect(svgs[0]).toMatch(/<g id="net-[^"]+"[^>]*>\s*<path /);
      expect(modal.statusEl.textContent).toContain("1 strip on 1 other net");

      modal.overlay.querySelector(".el-export-carrier").dispatch("click", {});
      expect(svgs).toHaveLength(2);
      expect(modal.statusEl.textContent).toContain("holding 1 trace");
      done();
    });

    it("tells an unbuildable wire apart from a merely costly one", () => {
      // errors (cannot cut) and warnings (costly) must read differently
      const { modal } = openOn(grid2x2());
      toolBtn(modal, "wire").click();
      // off the material: off-body is an error, so the line says it cannot be cut
      tapFlat(modal, { x: -8, y: -8 });
      tapFlat(modal, { x: -9, y: -9 });
      const faults = modal.wire.faults();
      expect(faults.length, "the fixture drew a wire the rules are happy with").toBeGreaterThan(0);
      expect(faults.some((f: any) => ERRORS.has(f.kind)), "no error among the faults").toBe(true);
      expect(modal.statusEl.textContent).toContain("not cuttable as drawn");
      expect(modal.statusEl.textContent).not.toContain("still cuttable");
      // #64: finishing lays it anyway, as the line says
      (globalThis as any).document.dispatch("keydown", { key: "Enter" });
      expect(modal.circuit.wires).toHaveLength(1);
    });

    it("gives the wire tool the keys it needs, and leaves the others alone", () => {
      const { modal } = openOn(grid2x2());
      toolBtn(modal, "wire").click();
      tapFlat(modal, { x: 0.3, y: 0.3 });
      tapFlat(modal, { x: 1.7, y: 0.3 });
      (globalThis as any).document.dispatch("keydown", { key: "Enter" });
      expect(modal.circuit.wires).toHaveLength(1);
      expect(modal.wire.drawing()).toBe(false);

      // Delete removes the selected wire without falling through to removeSelected
      (globalThis as any).document.dispatch("keydown", { key: "Delete" });
      expect(modal.circuit.wires).toHaveLength(0);
    });
  });


  describe("shelving the library", () => {
    /** Every part the palette can shelve: the whole library, LEDs and coin cell included */
    const shelved = LIBRARY.map((c) => ({ id: c.id, shelf: shelfFor(c.id) }));

    it("leaves nothing on the catch-all shelf", () => {
      // no part should land on the catch-all shelf, which only exists as a backstop
      const stray = shelved.filter((s) => s.shelf === UNSHELVED).map((s) => s.id);
      expect(stray, `${stray.length} parts have no named shelf`).toEqual([]);
    });

    it("keeps every shelf small enough to read", () => {
      // no shelf may hold a third of the library. Headers & sockets is largest at 27
      const size = new Map<string, number>();
      for (const s of shelved) size.set(s.shelf, (size.get(s.shelf) ?? 0) + 1);
      const worst = [...size].sort((a, b) => b[1] - a[1])[0]!;
      expect(worst[1], `"${worst[0]}" holds ${worst[1]} parts`).toBeLessThanOrEqual(30);
      expect(size.size, "the library should fill most of the shelves").toBeGreaterThanOrEqual(10);
    });

    it("shelves a part by what it does, not by the package it is moulded in", () => {
      // rule order matters here
      expect(shelfFor("Multiplexer_8_1_Texas_CD74HC4051M96_SOIC_16")).toBe("analog & logic ICs");
      expect(shelfFor("MotorDriver_BipolarStepper_Trinamic_TMC2226_HTSSOP_28_EP")).toBe("motor drivers");
      expect(shelfFor("SOIC_8_3_9x4_9mm_P1_27mm")).toBe("IC packages");
      // suffix pair one letter apart: transistor vs package outline
      expect(shelfFor("SOT_23_5")).toBe("diodes & transistors");
      expect(shelfFor("TSOT_23_5")).toBe("IC packages");
    });

    it("still shelves an unrecognised part rather than dropping it", () => {
      expect(shelfFor("Fnord_Widget_9000")).toBe(UNSHELVED);
    });
  });

});
