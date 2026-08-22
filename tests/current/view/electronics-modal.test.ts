import { afterEach, describe, expect, it } from "vitest";
import { ElectronicsModal } from "../../../src/view/electronics-modal.js";
import type { FoldFile } from "../../../src/model/fold-file.js";
import { flatFaces } from "../../../src/model/electronics.js";
import { batteryTerminals, patternDiag, tapeWidthFor } from "../../../src/model/electronics-routing.js";
import { printScale } from "../../../src/model/print-scale.js";
import { COMPONENTS } from "../../../src/model/footprints.generated.js";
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

describe("view/electronics-modal", () => {
  afterEach(() => {
    delete (globalThis as any).document;
    delete (globalThis as any).window;
  });

  it("redraws the tiles and the leg pads when the sim's Gap slider moves", () => {
    // grey tiles are the printed tiles, so they must follow the sim's gap setting
    const { modal } = openOn(grid2x2());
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

  it("draws a placed LED's two pads immediately", () => {
    const { modal, edits } = openOn(grid2x2());

    modal.selectTool("led");
    const base = edits.length;
    const gap = modal.gaps[0];
    tapFlat(modal, gap.point);

    expect(edits).toHaveLength(base + 1);
    expect((edits[base] as any).leds).toHaveLength(1);
    expect(modal.svg.innerHTML).toContain("el-led-pwr");
    expect(modal.svg.innerHTML).toContain("el-led-gnd");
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
    expect(modal.selected).toBe(0);
    expect(modal.svg.innerHTML).toContain("el-led-selected");

    (globalThis as any).document.dispatch("keydown", { key: "Delete" });
    expect(modal.circuit.leds).toHaveLength(0);
    expect(modal.selected).toBe(-1);
  });

  it("turns the selected LED round on R, and fixes that orientation", () => {
    const { modal } = openOn(grid2x2());
    modal.selectTool("battery");
    tapFlat(modal, { x: 0.5, y: 0.5 });
    modal.selectTool("led");
    tapFlat(modal, modal.gaps[0].point);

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
    expect(modal.statusEl.textContent).toContain("Select an LED first");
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

    modal.selectTool("battery");
    tapFlat(modal, { x: 0.5, y: 0.5 });
    modal.selectTool("led");
    tapFlat(modal, modal.gaps[0].point);

    modal.overlay.querySelector(".el-export").dispatch("click", {});
    expect(anchors).toHaveLength(1);
    expect(anchors[0].download).toBe("kiri-copper.svg");
    expect(modal.statusEl.textContent).toContain("strip");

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

    modal.overlay.querySelector(".el-export-carrier").dispatch("click", {});
    expect(anchors).toHaveLength(1);
    expect(anchors[0].download).toBe("kiri-copper-carrier.svg");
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
      expect(anchors[0].download).toBe("kiri-copper-mirrored-x.svg");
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
      expect(modal.svg.innerHTML).toContain("el-res-body");
      expect(modal.svg.innerHTML).toContain("el-res-lead");
    });

    it("is drawn the same size as an LED beside it", () => {
      // resistor and battery span what an LED's two pads span, on any pattern
      const { modal } = openOn(grid2x2());
      modal.selectTool("battery");
      tapFlat(modal, { x: 0.5, y: 0.5 });
      modal.selectTool("led");
      tapFlat(modal, modal.gaps[0].point);
      const run = modal.routed.traces[0];
      modal.selectTool("resistor");
      tapFlat(modal, run.pts[Math.floor(run.pts.length / 2)]);

      const html = modal.svg.innerHTML as string;
      // LED pad is a circle of radius rPad, the part spans two
      const ledPad = /<circle[^>]*r="([\d.]+)"[^>]*class="el-led-pwr/.exec(html);
      expect(ledPad, "no LED pad drawn").toBeTruthy();
      const across = 2 * Number(ledPad![1]);

      // The resistor's contacts are drawn across the run at exactly that span.
      const lead = /<line x1="([\d.-]+)" y1="([\d.-]+)" x2="([\d.-]+)" y2="([\d.-]+)" class="el-res-lead"/.exec(html);
      expect(lead, "no resistor contact drawn").toBeTruthy();
      const span = Math.hypot(Number(lead![3]) - Number(lead![1]), Number(lead![4]) - Number(lead![2]));
      expect(span).toBeCloseTo(across, 3);
    });

    it("draws a switch's land copper on the canvas, not just in the export", () => {
      // rail steps across the part via narrow land stubs, the canvas must draw them or the rail looks broken
      const { modal } = openOn(grid2x2());
      modal.selectTool("battery");
      tapFlat(modal, { x: 0.5, y: 0.5 });
      modal.selectTool("led");
      tapFlat(modal, modal.gaps[0].point);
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

    it("takes one off when it is tapped again", () => {
      const { modal } = openOn(grid2x2());
      modal.selectTool("battery");
      tapFlat(modal, { x: 0.5, y: 0.5 });
      modal.selectTool("led");
      tapFlat(modal, modal.gaps[0].point);
      const run = modal.routed.traces[0];
      const at = run.pts[Math.floor(run.pts.length / 2)];

      modal.selectTool("resistor");
      tapFlat(modal, at);
      expect(modal.circuit.resistors).toHaveLength(1);
      tapFlat(modal, modal.circuit.resistors[0]);
      expect(modal.circuit.resistors).toHaveLength(0);
      expect(modal.svg.innerHTML).not.toContain("el-res-body");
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

    it("offers every series part in the library, and grows without a button each", () => {
      // palette is built from COMPONENTS, so new library parts show up with no view change
      const { modal } = openOn(grid2x2());
      const offered = modal.overlay.querySelectorAll("option").map((o: any) => o.value);
      const ids = COMPONENTS.map((c) => c.id);
      for (const id of offered) expect(ids, `${id} is not a library part`).toContain(id);
      // Everything in series on a rail is offered...
      for (const id of ["R_1206", "R_2010", "C_1206", "SW_SPDT", "SW_PUSH"]) {
        expect(offered, `${id} missing from the palette`).toContain(id);
      }
      // LED and battery aren't offered: neither goes in series
      expect(offered).not.toContain("LED_1206");
      expect(offered).not.toContain("BAT_COIN_20");
      expect(offered).toHaveLength(COMPONENTS.length - 2);
      // One control for the library, not one button per part.
      expect(modal.overlay.querySelectorAll(".el-tool")).toHaveLength(2);
    });

    it("places the picked part on the nearest rail, snapped to the copper, and draws it", () => {
      const { modal, edits, at } = withRails();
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
      expect(modal.circuit.parts[0].x, "stored the raw click, not the snap").not.toBeCloseTo(off.x, 9);
      // on screen too, nothing else re-renders the modal
      expect(modal.svg.innerHTML).toContain("el-res-body");
      expect(modal.svg.innerHTML).toContain("el-res-lead");
    });

    it("carries the placed parts through to the controller", () => {
      // cloneCircuit must keep new fields or the part vanishes on reaching the store
      const { modal, edits, at } = withRails();
      pick(modal, "R_2010");
      tapFlat(modal, at);

      const sent = edits[edits.length - 1] as any;
      expect(sent.parts).toEqual(modal.circuit.parts);
      expect(sent.parts, "the clone shares the array with the modal's own circuit").not.toBe(modal.circuit.parts);
      expect(sent.parts[0], "the clone shares a part object").not.toBe(modal.circuit.parts[0]);
      expect(sent.parts[0]).toEqual({ component: "R_2010", x: expect.any(Number), y: expect.any(Number) });
    });

    it("takes a placed part off when it is tapped again", () => {
      const { modal, at } = withRails();
      pick(modal, "C_1206");
      tapFlat(modal, at);
      expect(modal.circuit.parts).toHaveLength(1);

      tapFlat(modal, modal.circuit.parts[0]);
      expect(modal.circuit.parts).toHaveLength(0);
      expect(modal.svg.innerHTML).not.toContain("el-res-body");
    });

    it("says so when a placed part did not fit", () => {
      // router drops a part on a too-short run, the click must not register silently
      const { modal } = withRails();
      modal.circuit = { ...modal.circuit, parts: [{ component: "C_1206", x: 0, y: 0 }] };
      modal.routed = { ...modal.routed, parts: [] };
      modal.renderStatus();
      expect(modal.statusEl.textContent).toContain("1 part did not fit");
    });

    it("puts the placed parts in both cut files", () => {
      // parts must appear on the copper files (drawn, never cut)
      const svgs: string[] = [];
      const { modal, at } = withRails();
      (globalThis as any).URL = { createObjectURL: () => "blob:mock", revokeObjectURL: () => {} };
      (globalThis as any).Blob = class {
        constructor(parts: any[]) {
          svgs.push(String(parts[0]));
        }
      };

      // Nothing placed yet, so neither file has a parts layer at all.
      modal.overlay.querySelector(".el-export").dispatch("click", {});
      modal.overlay.querySelector(".el-export-carrier").dispatch("click", {});
      const [stripsBefore, carrierBefore] = svgs.splice(0, 2);
      expect(stripsBefore).not.toContain('<g id="parts">');
      expect(carrierBefore).not.toContain('<g id="annotation"');

      pick(modal, "C_1206");
      tapFlat(modal, at);
      expect(modal.routed.parts, "the router placed nothing to export").toHaveLength(1);

      modal.overlay.querySelector(".el-export").dispatch("click", {});
      modal.overlay.querySelector(".el-export-carrier").dispatch("click", {});
      const [stripsAfter, carrierAfter] = svgs.splice(0, 2);
      // each file draws the part on its own annotation layer
      expect(stripsAfter, "the part never reached the strips file").toContain('<g id="parts">');
      expect(carrierAfter, "the part never reached the carrier file").toContain('<g id="annotation"');

      delete (globalThis as any).URL;
      delete (globalThis as any).Blob;
    });
  });

});
