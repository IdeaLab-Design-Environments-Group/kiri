/**
 * Electronics editor: place LEDs, the battery and parts on the flat pattern and plan their copper.
 * Copper is planned only by Route. Net edits always wait. LEDs and the battery wait until both exist,
 * then Auto plans. Coordinates are flat pattern mm.
 */
import {
  type Circuit,
  type FlatFace,
  type GapEdge,
  type Led,
  type TilePoly,
  type Vec2,
  BATTERY_PART,
  flatFaces,
  flatPoints,
  dist2,
  gapForLed,
  gapGraph,
  ledOf,
  pointInFace,
  tilePolys,
  type Net,
  type PlacedPart,
  type Terminal,
} from "../model/electronics.js";
import {
  type CircuitCommand,
  type PartSelection as CommandPartSelection,
  addNet as addNetCommand,
  appendLed,
  appendLegacyPart,
  appendPlacedPart,
  appendPlacedParts,
  assignPad as assignPadCommand,
  clearPlacedCircuit,
  cloneCircuit,
  cycleLedFlip,
  cyclePartFlip,
  deleteNet as deleteNetCommand,
  editCircuit,
  movePlacedPart,
  recolourNet as recolourNetCommand,
  removeLed,
  removeSelectedPart,
  renameNet as renameNetCommand,
  replaceCircuit,
  rotateFreePart,
  toggleBattery,
} from "../model/circuit-commands.js";
import {
  type Mirror,
  buildCopperCarrierExport,
  buildCopperSvgExport,
  frameMirrored,
  type PlacedPartMark,
  type ResistorShape,
  mirrorPoint,
  partShape,
  resistorShape,
  stripOutline,
  switchShape,
} from "../model/copper-svg-export.js";
import {
  SVGPCB_COLOURS, designators, partLayers, partSvg, type PartLayers,
} from "../model/part-render.js";
import { netColour, nextNetColour, withDefaultNets } from "../model/net-palette.js";
import { printScale } from "../model/print-scale.js";
import { DEFAULT_SHEET, type SheetSpec } from "../model/fold-strain.js";
import { placement } from "../model/parts.js";
import { type Footprint, terminals } from "../model/footprint.js";
import type { Component } from "../model/footprint.js";
import type { SimMaterial } from "../sim/index.js";
import {
  batteryParts, carrierFrameParts, centreOf, closedPath, fmt, inRing, isZero,
  ratsnestParts, selectionRing, substrateParts,
} from "./electronics-draw.js";
import { R_1206, SW_SPDT } from "../model/library.js";
import {
  defaultElectronicsDesign,
  type ElectronicsDesignAdapter,
} from "../model/electronics-design.js";
import { footprintById } from "../model/library.js";
import { mountingHint, mountingOf } from "../model/part-mounting.js";
import { withSocket } from "../model/socket-seat.js";
import { socketAction } from "./socket-action.js";
import { foldHover, foldInReach, missedFold, syncFirstStep } from "./placement-guide.js";
import {
  BLOCKED,
  BLOCKED_SHOWN,
  DEFAULT_LED,
  GROUP_OF,
  OFFERED,
  PART_BY_ID,
  PART_GROUPS,
  ledPart,
  ledPitch,
  loadRestOfLibrary,
  matches,
  paletteCount,
  partLabel,
} from "./electronics-palette.js";
export { UNSHELVED, shelfFor } from "./electronics-palette.js";
import {
  type ExportRequest,
  type ExportResult,
  carrierExport,
  stripsExport,
} from "./electronics-export.js";
import { shellMarkup } from "./electronics-shell.js";
import {
  type NetPanelRow,
  type NetRow,
  buildNetRows,
  buildPadRows,
  buildPartRows,
  netPanelRows,
  netTally,
  netlistTrouble,
  ledCount, partsTally, railsReady,
  statusLine, syncExportNote, syncRouteHint, syncWireDelete, syncWireWidth,
} from "./electronics-presenters.js";
// re-export the presenters so callers holding the modal can reach them
export {
  type NetPanelRow,
  type NetRow,
  type PadPanel,
  type PadPanelRow,
  type PartPanelRow,
  type StatusInput,
  buildNetRows,
  buildPadRows,
  buildPartRows,
  derivedNetRows,
  netPanelRows,
  netTally,
  netlistTrouble,
  partsTally,
  statusLine,
  strandedOn,
} from "./electronics-presenters.js";
import {
  type RoutedCircuit,
  type Terminals,
  type Trace2D,
  EMPTY_ROUTE,
  tapeMmFor,
  tapeWidthFor,
  batteryTerminals,
  partFit,
  freeSpan,
  planRoutes,
} from "../model/electronics-routing.js";
import { TILE_INSET_FRAC } from "../model/tile-subdiv.js";
import { type ManualWire, type WireContext, manualTraces } from "../model/manual-wire.js";
import { WireTool, type WireHost } from "./wire-tool.js";
import { fillPadRows, netChildren } from "./electronics-pad-rows.js";
// scene emitter for the ratsnest overlay, see draw()
import type { FoldFile } from "../model/fold-file.js";
import { HOME, currentRoute, goToRoute, onRouteChange } from "./route.js";
import { enterFocusScope } from "./dialog-focus.js";
import { downloadBlob } from "./dom.js";

/** Whether a key target is a text field, so shortcuts skip typing. Tag check for the test DOM */
function isTyping(target: unknown): boolean {
  const el = target as { tagName?: string; isContentEditable?: boolean } | null;
  if (!el) return false;
  const tag = (el.tagName ?? "").toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable === true;
}

/** Editor route, #/electronics. Back leaves it */
const ROUTE = "electronics";

const MARGIN = 8; // mm, must match the SVG export

/**
 * What the next canvas click does. `wire` hands off to WireTool, `resistor` and `switch` are legacy
 * tools kept for old circuits, any other value is a Component.id.
 */
type Tool = "led" | "battery" | "wire" | "resistor" | "switch" | (string & {});

/** Where the next part goes: `gap` across a hinge (router picks sides), `free` on a tile where dropped */
type PlaceMode = "gap" | "free";

/** Sheet side being edited. Each side is its own Circuit, only this file knows there are two */
type Side = "inside" | "outside";

/** Last tap's pick: kind names the Circuit list, index points into it */
type Selection = { kind: "led" | PartKind; index: number };

/** Kinds placed in series on a rail, LEDs straddle a hinge */
type PartKind = "part" | "resistor" | "switch";

/** A selection known to be one of those. */
type PartSelection = { kind: PartKind; index: number };

/** Circuit field for each rail part kind, LEDs are handled separately */
const PART_FIELD = { part: "parts", resistor: "resistors", switch: "switches" } as const;

/** Rail part from any of the three lists */
type PlacedOnRail = { x: number; y: number; flip?: boolean };

/** Minimum pick target for a placed part, in sheet mm */
const PART_PICK_FLOOR_MM = 2;

/**
 * How an edit affects the plan. auto: plan if Auto is on. now: always plan (Clear all).
 * later: mark stale (net edits). none: copper unaffected (rename, recolour, empty net).
 */
type Replan = "auto" | "now" | "later" | "none";

/** Copper view: separate strips, or a carrier frame holding every trace on thin tabs */
type ViewMode = "strips" | "carrier";

/** View fraction a pad must reach before its pin name shows, later than designators */
const PAD_LABEL_VIEW_FRACTION = 0.035;

/** Assumed canvas width in px when the element cannot report one (headless DOM) */
const CANVAS_PX = 900;

/** LED count from which Route is slow enough to deserve a "routing…" frame before it blocks. */
const BUSY_FEEDBACK_LEDS = 8;

/** Screen px per rendered mm for partSvg's text floor; 18 is where glyphs become legible */
const PX_PER_RENDERED_MM = 18;

export class ElectronicsModal {
  private readonly overlay: HTMLElement;
  private readonly trigger: HTMLButtonElement;
  /** Undoes {@link enterFocusScope}: set while open, so closing gives focus back to what opened it. */
  private leaveFocus: (() => void) | null = null;
  private readonly svg: SVGSVGElement;
  private readonly statusEl: HTMLElement;
  private readonly toolButtons = new Map<Tool, HTMLButtonElement>();
  /** Hand-drawn copper. Inert unless the wire tool is armed, every handler returns false */
  private readonly wire: WireTool;
  private readonly viewButtons = new Map<ViewMode, HTMLButtonElement>();
  /** Route segment buttons, keyed by the autoRoute value they set */
  private readonly autoButtons = new Map<boolean, HTMLButtonElement>();
  private routeBtn!: HTMLButtonElement;
  /** Replan on every edit, off by default. Net edits never replan, see Replan. View state only */
  private autoRoute = false;
  private readonly placeButtons = new Map<PlaceMode, HTMLButtonElement>();
  private readonly mirrorButtons = new Map<keyof Mirror, HTMLButtonElement>();
  private readonly sideButtons = new Map<Side, HTMLButtonElement>();
  private readonly buildButtons = new Map<SimMaterial, HTMLButtonElement>();
  /** Library picker, one control for the whole library */
  private readonly partSelect: HTMLSelectElement;
  /** Picker search, needed with this many footprints */
  private readonly partSearch: HTMLInputElement;
  /** How much of the library the picker shows, and how much it never can */
  private readonly partCount: HTMLElement;
  /** Opens the library menu and shows the armed part */
  private readonly partTrigger: HTMLButtonElement;
  /** Library menu, shelves open one at a time */
  private readonly partMenu: HTMLElement;
  /** Shelves the user opened, closed by default, see fillMenu */
  private readonly openShelves = new Set<string>();
  private menuOpen = false;
  /** Set by clicks inside the menu so the document close handler ignores them. Test DOM has no bubbling */
  private menuClickGuard = false;
  /** Nets sidebar: declared nets and pads of the selected part */
  private readonly netList: HTMLElement;
  private readonly netNew: HTMLInputElement;
  private readonly netTally: HTMLElement;
  private readonly partsGroup: HTMLElement;
  private readonly partsTally: HTMLElement;
  private readonly partList: HTMLElement;
  private readonly padsGroup: HTMLElement;
  private readonly padPart: HTMLElement;
  private readonly padList: HTMLElement;
  /** Nets expanded in the sidebar, by id. View state, kept out of the saved circuit, cleared on delete */
  private readonly openNets = new Set<string>();
  /** Resolves once the lazy half of the library is in the picker */
  private libraryReady: Promise<void> = Promise.resolve();

  private tool: Tool = "led";
  /** Gap by default, since a fold is where copper most wants to cross */
  private placeMode: PlaceMode = "gap";
  /** Drop the armed part with its socket (#36). Cleared by arming anything */
  private withSocketArmed = false;
  private viewMode: ViewMode = "strips";
  /** Cut mirror per axis, off by default */
  private mirror: Mirror = { x: false, y: false };
  /** Cut size for a scale-less pattern, from the export menu, routing and dimensions derive from it */
  private sheetMm: number | undefined;
  /**
   * Sheet properties, shared by replan, tapeW and tapeMm so router and canvas plan at one tape width.
   * Nothing sets it yet, so it is DEFAULT_SHEET. Named sheetSpec since sheet is the page box.
   */
  private sheetSpec: SheetSpec = DEFAULT_SHEET;
  /** Tile gap fraction from the sim Gap slider, must track it so placement matches the print */
  private tileGap = TILE_INSET_FRAC;
  /** Build material, shared with the 3D sim. Printed has cut hinge gaps, vinyl is one scored sheet */
  private material: SimMaterial = "vinyl";
  /** Called when the Build toggle changes, so the controller can share it with the sim */
  private materialHandler: (m: SimMaterial) => void = () => {};
  /** Asked for the folded form of the current build */
  private formHandler: () => void = () => {};
  /** Called when Route is pressed, so the folded copper can plan too */
  private routeHandler: () => void = () => {};
  /** Last tap's pick, an LED or a rail part, or null */
  private selected: Selection | null = null;
  /**
   * Selection was picked by tapping a placed part, as opposed to made by placing it.
   * A picked selection swallows the next bare-sheet tap so tapping away deselects.
   */
  private selectedByPick = false;
  private fold: FoldFile | null = null;
  private faces: FlatFace[] = [];
  private tiles: TilePoly[] = [];
  private gaps: GapEdge[] = [];
  private points: Vec2[] = [];
  private bounds = { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  /** One circuit per side, read through the circuit, routed and stale accessors */
  private insideCircuit: Circuit = withDefaultNets({ leds: [], battery: null });
  private outsideCircuit: Circuit = withDefaultNets({ leds: [], battery: null });
  private insideRouted: RoutedCircuit = EMPTY_ROUTE;
  private outsideRouted: RoutedCircuit = EMPTY_ROUTE;
  private insideStale = false;
  private outsideStale = false;
  private side: Side = "inside";

  /** Active side's circuit */
  private get circuit(): Circuit {
    return this.side === "inside" ? this.insideCircuit : this.outsideCircuit;
  }
  private set circuit(c: Circuit) {
    if (this.side === "inside") this.insideCircuit = c;
    else this.outsideCircuit = c;
  }
  /** Active side's last plan. Each side keeps its own plan and stale flag */
  private get routed(): RoutedCircuit {
    return this.side === "inside" ? this.insideRouted : this.outsideRouted;
  }
  private set routed(r: RoutedCircuit) {
    if (this.side === "inside") this.insideRouted = r;
    else this.outsideRouted = r;
  }
  /** Active side edited since its copper was planned. Kept per side */
  private get stale(): boolean {
    return this.side === "inside" ? this.insideStale : this.outsideStale;
  }
  private set stale(s: boolean) {
    if (this.side === "inside") this.insideStale = s;
    else this.outsideStale = s;
  }

  // pan/zoom: contentBox() is the pattern box in sheet mm, view the visible window into it
  private view = { x: 0, y: 0, w: 1, h: 1 };
  private pan: { x: number; y: number; moved: number } | null = null;
  /** Free part being dragged: index, grab start, cursor position */
  private partDrag: { index: number; from: Vec2; at: Vec2 } | null = null;
  /** Zoom step the parts were last painted at (see zoomStep) */
  private drawnZoomStep = NaN;

  private editHandler: (circuit: Circuit, side: Side) => void = () => {};

  constructor(
    /** Routing, tape and cutter file work, injected so tests skip real routing */
    private readonly design: ElectronicsDesignAdapter = defaultElectronicsDesign,
  ) {
    this.trigger = document.createElement("button");
    this.trigger.type = "button";
    this.trigger.className = "sim-trigger";
    this.trigger.textContent = "electronics";
    this.trigger.disabled = true;
    // navigates to the editor route
    this.trigger.className = "sim-trigger el-nav";
    this.trigger.addEventListener("click", () => this.open());

    // a main region reached by a route, so no role="dialog"
    this.overlay = document.createElement("div");
    this.overlay.className = "el-page";
    this.overlay.hidden = true;
    this.overlay.innerHTML = shellMarkup();
    // insert beside #app and hide it. Moving the viewer iframe reloads the FKLD preview blank
    const appRoot = document.querySelector("#app");
    if (appRoot && typeof (appRoot as HTMLElement).insertAdjacentElement === "function") {
      (appRoot as HTMLElement).insertAdjacentElement("afterend", this.overlay);
    } else {
      document.body.appendChild(this.overlay);
    }

    this.svg = this.overlay.querySelector(".el-svg")!;
    // create before the first render, draw() repaints through it
    this.wire = new WireTool(this.wireHost());
    this.statusEl = this.overlay.querySelector(".el-status")!;
    this.partSelect = this.overlay.querySelector(".el-part")!;
    this.partSearch = this.overlay.querySelector(".el-part-search")!;
    this.partCount = this.overlay.querySelector(".el-part-count")!;
    this.partTrigger = this.overlay.querySelector(".el-part-trigger")!;
    this.partMenu = this.overlay.querySelector(".el-part-menu")!;
    this.netList = this.overlay.querySelector(".el-net-list")!;
    this.netNew = this.overlay.querySelector(".el-net-new")!;
    this.netTally = this.overlay.querySelector(".el-side-tally")!;
    // separate class so the nets tally lookup cannot hit this one
    this.partsGroup = this.overlay.querySelector(".el-placed")!;
    this.partsTally = this.overlay.querySelector(".el-placed-tally")!;
    this.partList = this.overlay.querySelector(".el-placed-list")!;
    this.padsGroup = this.overlay.querySelector(".el-pads")!;
    this.padPart = this.overlay.querySelector(".el-pad-part")!;
    this.padList = this.overlay.querySelector(".el-pad-list")!;
    this.overlay.querySelector(".el-net-add")!.addEventListener("click", () => this.addNet());
    this.netNew.addEventListener("keydown", (e: KeyboardEvent) => {
      // Enter adds the net
      if (e.key === "Enter") this.addNet();
    });
    this.partTrigger.addEventListener("click", () => this.toggleMenu());
    // click elsewhere closes the menu, the guard flags clicks on the menu itself
    document.addEventListener("click", () => {
      if (this.menuClickGuard) this.menuClickGuard = false;
      else if (this.menuOpen) this.setMenuOpen(false);
    });
    this.fillPalette();
    // set value explicitly so it names a real part from the start
    this.partSelect.value = OFFERED[0]?.id ?? "";
    // picking a part arms its tool, a plain click re-arms it too
    this.partSelect.addEventListener("change", () => this.armPicked());
    this.partSelect.addEventListener("click", () => this.armPicked());
    // typing filters only, it never arms a tool
    for (const ev of ["input", "search"]) {
      this.partSearch.addEventListener(ev, () => {
        // typing opens the menu and the matching shelves, see fillMenu
        this.fillPalette();
        if (this.partSearch.value.trim()) this.setMenuOpen(true);
      });
    }
    this.partSearch.addEventListener("click", () => (this.menuClickGuard = true));

    for (const btn of this.overlay.querySelectorAll<HTMLButtonElement>(".el-tool")) {
      const tool = btn.dataset.tool as Tool;
      btn.addEventListener("click", () => this.selectTool(tool));
      this.toolButtons.set(tool, btn);
    }
    this.overlay.querySelector(".el-clear")!.addEventListener("click", () => this.clear());
    this.overlay.querySelector(".el-wire-delete")!.addEventListener("click", () => {
      this.wire.deleteSelected();
      this.renderStatus();
    });
    const widthBox = this.overlay.querySelector<HTMLInputElement>(".el-wire-width")!;
    widthBox.addEventListener("change", () => {
      // Empty is "auto": hand the wire back to the plan's tape. Something unreadable is put back as it was.
      const text = widthBox.value.trim();
      this.wire.setSelectedWidthMm(text === "" ? null : Number(text));
      // Show what was kept: a clamped 20 reads 10, an unreadable entry reads as the wire still is.
      const kept = this.wire.selectedWidthMm();
      widthBox.value = kept === null ? "" : String(Math.round(kept * 100) / 100);
      this.renderStatus();
    });
    for (const btn of this.overlay.querySelectorAll<HTMLButtonElement>(".el-export")) {
      const side: Side = btn.dataset.side === "outside" ? "outside" : "inside";
      btn.addEventListener("click", () => this.exportCopper(side));
    }
    for (const btn of this.overlay.querySelectorAll<HTMLButtonElement>(".el-export-carrier")) {
      const side: Side = btn.dataset.side === "outside" ? "outside" : "inside";
      btn.addEventListener("click", () => this.exportCarrier(side));
    }
    for (const btn of this.overlay.querySelectorAll<HTMLButtonElement>(".el-view")) {
      const mode = btn.dataset.view as ViewMode;
      btn.addEventListener("click", () => this.selectView(mode));
      this.viewButtons.set(mode, btn);
    }
    for (const btn of this.overlay.querySelectorAll<HTMLButtonElement>(".el-auto")) {
      const on = btn.dataset.auto !== "off";
      btn.addEventListener("click", () => this.setAutoRoute(on));
      this.autoButtons.set(on, btn);
    }
    this.routeBtn = this.overlay.querySelector<HTMLButtonElement>(".el-route")!;
    // notify the app first so the folded copper plan starts before this blocks
    this.routeBtn.addEventListener("click", () => { this.routeHandler(); this.routeNowWithFeedback(); });
    this.overlay.querySelector(".el-route-clear")!.addEventListener("click", () => this.clearRoutes());
    for (const btn of this.overlay.querySelectorAll<HTMLButtonElement>(".el-place")) {
      const mode = btn.dataset.place === "free" ? "free" : "gap";
      btn.addEventListener("click", () => this.selectPlaceMode(mode));
      this.placeButtons.set(mode, btn);
    }
    for (const btn of this.overlay.querySelectorAll<HTMLButtonElement>(".el-mirror")) {
      const axis = btn.dataset.axis === "y" ? "y" : "x";
      btn.addEventListener("click", () => this.toggleMirror(axis));
      this.mirrorButtons.set(axis, btn);
    }
    for (const btn of this.overlay.querySelectorAll<HTMLButtonElement>(".el-build")) {
      const m: SimMaterial = btn.dataset.material === "printed" ? "printed" : "vinyl";
      btn.addEventListener("click", () => this.selectMaterial(m, "user"));
      this.buildButtons.set(m, btn);
    }
    this.overlay.querySelector(".el-form")!.addEventListener("click", () => this.formHandler());
    for (const btn of this.overlay.querySelectorAll<HTMLButtonElement>(".el-face")) {
      const side: Side = btn.dataset.side === "outside" ? "outside" : "inside";
      btn.addEventListener("click", () => this.selectSide(side));
      this.sideButtons.set(side, btn);
    }
    this.overlay.querySelector(".el-zoom-in")!.addEventListener("click", () => this.zoomBy(1.25));
    this.overlay.querySelector(".el-zoom-out")!.addEventListener("click", () => this.zoomBy(0.8));
    this.overlay.querySelector(".el-fit")!.addEventListener("click", () => this.fitView());
    this.overlay.querySelector(".el-back")!.addEventListener("click", () => this.goBack());
    // Pointer = pan (drag) or place (tap). Wheel = zoom toward the cursor.
    this.svg.addEventListener("pointerdown", (e) => this.onPointerDown(e));
    this.svg.addEventListener("pointermove", (e) => this.onPointerMove(e));
    this.svg.addEventListener("pointerup", (e) => this.onPointerUp(e));
    this.svg.addEventListener("pointercancel", () => (this.pan = null));
    this.svg.addEventListener("pointerleave", () => this.paintFoldHover(null));
    this.svg.addEventListener("wheel", (e) => this.onWheel(e), { passive: false });
    // X is a held modifier for the wire tool, so keyup matters too
    document.addEventListener("keyup", (e) => {
      if (!this.overlay.hidden && !isTyping(e.target)) this.wire.onKey(e);
    });
    document.addEventListener("keydown", (e) => {
      if (this.overlay.hidden) return;
      // skip shortcuts while typing, R and Backspace would hit the selection
      if (isTyping(e.target)) return;
      if (this.wire.onKey(e)) return this.renderStatus();
      if (e.key === "Escape") {
        // Escape only closes the parts menu. Back leaves the page
        if (this.menuOpen) this.setMenuOpen(false);
        return;
      }
      if (e.key === "r" || e.key === "R") {
        this.rotateSelected();
        return;
      }
      if (e.key === "Delete" || e.key === "Backspace") this.removeSelected();
    });

    // last in the constructor, show() needs every field built.
    // Back, Forward and pasted URLs arrive here
    onRouteChange((route) => this.syncRoute(route));
    // a load straight at the editor URL starts on the editor
    if (currentRoute() === ROUTE) this.show();
  }

  /** Show or hide the editor to match the route. Sole owner of page visibility */
  private syncRoute(route: string): void {
    if (route === ROUTE) this.show();
    else this.hide();
  }

  /** Show the editor, hide the model page */
  private show(): void {
    if (!this.overlay.hidden) return;
    this.selectTool(this.tool);
    this.syncButtons();
    this.render();
    this.overlay.hidden = false;
    document.body?.classList.add("is-electronics");
    this.trigger.classList.add("is-active");
    // A page, not a dialog: focus goes in, with no trap, and back to the Electronics button on the way out.
    this.leaveFocus ??= enterFocusScope(this.overlay, this.trigger);
    // load the rest of the library on open and refill the picker, held so tests can await it
    this.libraryReady = loadRestOfLibrary().then(() => this.fillPalette());
    // "none": showing the page is not an edit, so copper is not marked stale
    this.emit("none");
  }

  /** Hide the editor, show the model page */
  private hide(): void {
    this.overlay.hidden = true;
    document.body?.classList.remove("is-electronics");
    this.trigger.classList.remove("is-active");
    this.leaveFocus?.();
    this.leaveFocus = null;
  }

  /** Back control: go to the model page. Browser Back goes through syncRoute */
  private goBack(): void {
    goToRoute(HOME);
    this.hide();
  }

  // ---- public lifecycle (mirrors SimModal / ExportModal) -------------------

  mountTrigger(container: HTMLElement): void {
    container.appendChild(this.trigger);
  }

  setEnabled(enabled: boolean): void {
    this.trigger.disabled = !enabled;
  }

  /** Handler for every circuit change */
  onEdit(handler: (circuit: Circuit, side: Side) => void): void {
    this.editHandler = handler;
  }

  /** Set the flat pattern to lay out on, clears the circuit if it changed */
  setPattern(fold: FoldFile | null): void {
    if (fold === this.fold) return;
    this.fold = fold;
    this.rebuildGeometry();
    // reset both sides for a new pattern, running the same command per side
    const openSide = this.side;
    for (const s of ["inside", "outside"] as const) {
      this.side = s;
      // seed PWR and GND. withDefaultNets only seeds circuits that never declared a net
      this.runCommand(replaceCircuit(withDefaultNets({ leds: [], battery: null })));
      // drop the old pattern's copper, the new circuit is empty
      this.routed = EMPTY_ROUTE;
      this.stale = false;
    }
    this.side = openSide;
    this.openNets.clear();
    this.select(null);
    this.computeBounds();
    this.fitView();
    this.syncButtons();
    // repaint the sidebar too, a new pattern resets the circuit
    if (!this.overlay.hidden) {
      this.renderNets();
      this.render();
    }
  }

  /** Set the tile gap from the Gap slider. LEDs are stored by face pair, so they re-land on the new pads */
  setTileGap(gap: number): void {
    if (gap === this.tileGap) return;
    this.tileGap = gap;
    this.rebuildGeometry();
    // render only, the circuit is unchanged and this runs inside the controller's render
    if (!this.overlay.hidden) this.render();
  }

  /** Gap for this build: the Gap slider when printed, 0 for vinyl where creases are scored */
  private buildGap(): number {
    return this.material === "printed" ? this.tileGap : 0;
  }

  /** Rebuild drawn and clickable geometry from pattern, build and gap */
  private rebuildGeometry(): void {
    const fold = this.fold;
    const gap = this.buildGap();
    this.faces = fold ? flatFaces(fold) : [];
    this.tiles = fold ? tilePolys(fold, this.faces, gap) : [];
    this.gaps = fold ? gapGraph(fold, this.faces, gap).gaps : [];
    this.points = fold ? flatPoints(fold) : [];
  }

  /** Switch build. Parts keep their faces, copper is replanned. from stops store and toggle echoing */
  private selectMaterial(m: SimMaterial, from: "user" | "store"): void {
    if (m === this.material) return;
    this.material = m;
    this.rebuildGeometry();
    this.syncButtons();
    if (from === "user") this.materialHandler(m);
    if (!this.overlay.hidden) {
      this.render();
      this.renderNets();
      this.renderStatus();
    }
  }

  /** Set the build from the store */
  setMaterial(m: SimMaterial): void {
    this.selectMaterial(m, "store");
  }

  /** Called when the Build toggle changes */
  onMaterialChange(handler: (m: SimMaterial) => void): void {
    this.materialHandler = handler;
  }

  /** Called when Folded form is pressed */
  onOpenForm(handler: () => void): void {
    this.formHandler = handler;
  }

  /** Called when Route is pressed, the controller plans folded copper too */
  onRoute(handler: () => void): void {
    this.routeHandler = handler;
  }

  /** Set the print size and re-plan, since tape is a fixed 3.25mm whatever the sheet */
  setPrintSize(mm: number): void {
    if (mm === this.sheetMm) return;
    const was = this.scale();
    this.sheetMm = mm;
    // refit only when scale() changed, so pan and zoom survive otherwise
    if (this.scale() !== was) this.fitView();
    if (!this.overlay.hidden) this.emit();
  }

  /** Go to the editor. Write the URL so Back works, then show directly since hashchange may not fire */
  open(): void {
    goToRoute(ROUTE);
    this.show();
  }

  /** Leave the editor, same path as the Back control */
  close(): void { this.goBack(); }

  // ---- editing -------------------------------------------------------------

  /** Switch copper view (strips or carrier) */
  private selectView(mode: ViewMode): void {
    this.viewMode = mode;
    this.syncButtons();
    this.render();
  }

  /** Set where the next part goes. Placed parts stay put and the armed tool is kept */
  private selectPlaceMode(mode: PlaceMode): void {
    this.placeMode = mode;
    this.syncButtons();
    this.renderStatus();
  }

  /** Toggle the cut mirror on one axis, the circuit itself is unchanged */
  private toggleMirror(axis: keyof Mirror): void {
    this.mirror = { ...this.mirror, [axis]: !this.mirror[axis] };
    this.syncButtons();
    this.render();
  }

  /** Switch the side being edited. Each side keeps its state, the selection is cleared */
  private selectSide(side: Side): void {
    if (side === this.side) return;
    this.side = side;
    this.editHandler(cloneCircuit(this.circuit), side); // the 3D view follows the side that is open
    this.select(null);
    this.syncButtons();
    this.render();
    this.renderNets();
  }

  private selectTool(tool: Tool): void {
    // Arming anything is the end of browsing the library, whichever control did it.
    if (this.menuOpen) this.setMenuOpen(false);
    this.tool = tool;
    this.withSocketArmed = false;
    // arming a tool means placing, so the picked part no longer swallows the next tap
    this.selectedByPick = false;
    // disarming the wire tool abandons a half-drawn wire
    this.wire.setActive(tool === "wire");
    this.syncButtons();
  }

  /** Arm the picked part, ignoring disabled rows for parts that cannot be placed */
  private armPicked(): void {
    const id = this.partSelect.value;
    if (PART_BY_ID.has(id)) this.selectTool(id);
  }

  /**
   * Rebuild the picker from the search box. Unplaceable parts are listed greyed out only while searching.
   * The armed part always stays listed so the view matches what the next click places.
   */
  private fillPalette(): void {
    const terms = this.partSearch.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const armed = PART_BY_ID.get(this.tool);
    const shown = OFFERED.filter((c) => c === armed || matches(c, terms));
    const blocked = terms.length ? BLOCKED.filter((b) => matches(b.component, terms)) : [];

    this.partSelect.innerHTML = "";
    for (const { label } of PART_GROUPS) {
      const on = shown.filter((c) => GROUP_OF.get(c.id) === label);
      if (on.length === 0) continue;
      const group = this.addGroup(label);
      for (const c of on) {
        const opt = document.createElement("option");
        opt.value = c.id;
        opt.textContent = partLabel(c);
        group.appendChild(opt);
      }
    }
    if (shown.length === 0) this.addGroup("No part matches").disabled = true;
    if (blocked.length > 0) {
      const group = this.addGroup("In the library, but not in series on a rail");
      group.disabled = true;
      for (const b of blocked.slice(0, BLOCKED_SHOWN)) {
        const opt = document.createElement("option");
        opt.disabled = true;
        opt.textContent = `${b.component.id} — ${b.why}`;
        group.appendChild(opt);
      }
      if (blocked.length > BLOCKED_SHOWN) {
        const more = document.createElement("option");
        more.disabled = true;
        more.textContent = `…and ${blocked.length - BLOCKED_SHOWN} more`;
        group.appendChild(more);
      }
    }
    // a rebuilt select loses its selection, so set it again
    if (armed) this.partSelect.value = armed.id;
    this.fillMenu(shown, blocked, terms.length > 0, armed);
    this.partCount.textContent = paletteCount(terms.length > 0, shown.length, blocked.length);
  }

  /**
   * Build the library menu, one collapsible shelf per group. The hidden select still holds the value.
   * Open shelves: every shelf with a hit while searching, else the user's plus the armed part's.
   */
  private fillMenu(
    shown: Component[], blocked: { component: Component; why: string }[], searching: boolean,
    armed: Component | undefined,
  ): void {
    this.partMenu.innerHTML = "";
    this.partTrigger.textContent = armed ? partLabel(armed) + (this.withSocketArmed ? " + socket" : "") : "Pick a part…";
    this.partTrigger.classList.toggle("is-empty", !armed);

    for (const { label } of PART_GROUPS) {
      const on = shown.filter((c) => GROUP_OF.get(c.id) === label);
      if (on.length === 0) continue;
      const holdsArmed = armed !== undefined && on.includes(armed);
      const open = searching || this.openShelves.has(label) || holdsArmed;
      const body = this.addShelf(label, on.length, open);
      for (const c of on) {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "el-part-row";
        row.dataset.id = c.id;
        row.textContent = partLabel(c);
        // Issue #36: which header or socket the part needs, or that it needs none.
        const mount = row.appendChild(document.createElement("span"));
        mount.className = "el-part-mount";
        mount.textContent = mountingHint(mountingOf(c.id));
        row.setAttribute("role", "option");
        const isArmed = c === armed;
        row.setAttribute("aria-selected", isArmed ? "true" : "false");
        row.classList.toggle("is-armed", isArmed);
        row.addEventListener("click", () => this.chooseFromMenu(c.id));
        body.appendChild(row);
        // Arming clears the pairing, so "+ socket" sets it after arming the part.
        const pair = socketAction(c.id, (id) => { this.chooseFromMenu(id); this.withSocketArmed = true; this.fillPalette(); });
        if (pair) body.appendChild(pair);
      }
    }
    if (shown.length === 0) this.addShelf("No part matches", 0, false, true);
    if (blocked.length > 0) {
      // open by default, shut it would read as "no such part"
      const body = this.addShelf("In the library, but with no terminal to wire", blocked.length, true, true);
      for (const b of blocked.slice(0, BLOCKED_SHOWN)) {
        body.appendChild(this.deadRow(`${b.component.id} — ${b.why}`));
      }
      if (blocked.length > BLOCKED_SHOWN) {
        body.appendChild(this.deadRow(`…and ${blocked.length - BLOCKED_SHOWN} more`));
      }
    }
  }

  /** Add a shelf heading button and return its part box */
  private addShelf(label: string, count: number, open: boolean, dead = false): HTMLElement {
    const shelf = document.createElement("div");
    shelf.className = "el-part-shelf";
    const head = document.createElement("button");
    head.type = "button";
    head.className = "el-part-shelf-head";
    head.textContent = label;
    head.setAttribute("aria-expanded", open ? "true" : "false");
    head.classList.toggle("is-open", open);
    head.disabled = dead;
    if (count > 0) {
      const tally = document.createElement("span");
      tally.className = "el-part-shelf-count";
      tally.textContent = String(count);
      head.appendChild(tally);
    }
    if (!dead) head.addEventListener("click", () => this.toggleShelf(label));
    const body = document.createElement("div");
    body.className = "el-part-shelf-body";
    body.hidden = !open;
    shelf.appendChild(head);
    shelf.appendChild(body);
    this.partMenu.appendChild(shelf);
    return body;
  }

  /** Disabled row naming a part that cannot be armed and why */
  private deadRow(text: string): HTMLElement {
    const row = document.createElement("div");
    row.className = "el-part-row is-dead";
    row.textContent = text;
    return row;
  }

  /** Toggle a shelf, menu stays open */
  private toggleShelf(label: string): void {
    this.menuClickGuard = true;
    if (this.openShelves.has(label)) this.openShelves.delete(label);
    else this.openShelves.add(label);
    this.fillPalette();
  }

  /** Arm the part on a menu row and close the menu */
  private chooseFromMenu(id: string): void {
    this.menuClickGuard = true;
    this.partSelect.value = id;
    this.armPicked();
    this.setMenuOpen(false);
    this.fillPalette();
  }

  /** Place a library part, plus socket if armed, and select it as one edit */
  private dropPart(part: PlacedPart): void {
    const parts = this.withSocketArmed ? withSocket(part, this.tapeW(), this.tapeMm()) : [part];
    const at = (this.circuit.parts ?? []).length;
    this.runCommand(appendPlacedParts(parts));
    this.select({ kind: "part", index: at + parts.length - 1 });
  }

  private toggleMenu(): void {
    this.menuClickGuard = true;
    this.setMenuOpen(!this.menuOpen);
  }

  /** Show or hide the menu and sync the trigger state */
  private setMenuOpen(open: boolean): void {
    this.menuOpen = open;
    this.partMenu.hidden = !open;
    this.partTrigger.setAttribute("aria-expanded", open ? "true" : "false");
    this.partTrigger.classList.toggle("is-open", open);
    if (open) this.fillPalette();
  }

  /** New hinge LED. Package left unset so it means the default 1206, see ledPart */
  private newLed(a: number, b: number): Led {
    return { a, b };
  }

  /** Append a shelf to the picker and return it */
  private addGroup(label: string): HTMLOptGroupElement {
    const group = document.createElement("optgroup");
    group.setAttribute("label", label);
    this.partSelect.appendChild(group);
    return group;
  }

  /** Library part the current tool places, or null */
  private activePart(): { id: string; footprint: Footprint } | null {
    return PART_BY_ID.get(this.tool) ?? null;
  }

  private clear(): void {
    // keep declared nets, drop terminals since their parts are gone
    this.runCommand(clearPlacedCircuit(this.nets()));
    this.select(null);
    this.syncButtons();
    // Clear always replans, even with Auto off. Forced inside emit
    this.emit("now");
  }

  /** Sync active state on toggle buttons */
  private syncButtons(): void {
    for (const [t, btn] of this.toolButtons) btn.classList.toggle("is-active", t === this.tool);
    // picker shows active with the armed part
    const part = this.activePart();
    this.partSelect.classList.toggle("is-active", part !== null);
    this.partTrigger.classList.toggle("is-active", part !== null);
    if (part) this.partSelect.value = part.id;
    for (const [m, btn] of this.viewButtons) btn.classList.toggle("is-active", m === this.viewMode);
    for (const [on, btn] of this.autoButtons) {
      btn.classList.toggle("is-active", on === this.autoRoute);
      btn.setAttribute("aria-pressed", on === this.autoRoute ? "true" : "false");
    }
    for (const [m, btn] of this.placeButtons) {
      btn.classList.toggle("is-active", m === this.placeMode);
      btn.setAttribute("aria-pressed", m === this.placeMode ? "true" : "false");
    }
    for (const [axis, btn] of this.mirrorButtons) {
      btn.classList.toggle("is-active", this.mirror[axis]);
      btn.setAttribute("aria-pressed", this.mirror[axis] ? "true" : "false");
    }
    for (const [s, btn] of this.sideButtons) {
      btn.classList.toggle("is-active", s === this.side);
      btn.setAttribute("aria-pressed", s === this.side ? "true" : "false");
    }
    for (const [m, btn] of this.buildButtons) {
      btn.classList.toggle("is-active", m === this.material);
      btn.setAttribute("aria-pressed", m === this.material ? "true" : "false");
    }
  }

  /** Set the selection and how it was made. All writes go here so the picked flag never goes stale */
  private select(sel: Selection | null, how: "picked" | "placed" = "placed"): void {
    this.selected = sel;
    this.selectedByPick = how === "picked" && sel !== null;
  }

  /** Apply a circuit command. Gestures stay in the view, mutation rules in the model */
  private runCommand(command: CircuitCommand): void {
    this.circuit = editCircuit(this.circuit, command);
  }

  private onCanvasClick(e: MouseEvent): void {
    const flat = this.clientToFlat(e);
    if (!flat) return;
    // tap on a placed part picks it up whatever tool is armed, so it can be turned. Delete removes it
    const onPart = this.partAt(flat);
    if (onPart) {
      this.select(onPart, "picked");
      // pad panel follows the selection
      this.renderSidebar();
      this.render();
      return;
    }
    // tapping away from a picked part only deselects. Placed selections do not swallow taps
    if (this.selectedByPick) {
      this.select(null);
      this.renderSidebar();
      this.render();
      return;
    }
    const part = this.activePart();
    if (part) {
      // near a rail the part is stored as a point and snapped at plan time. Away from rails it stands free.
      // Gap mode stands it on the hinge, turned to cross it, stored free with that angle.
      if (this.placeMode === "gap") {
        const gap = foldInReach(this.gaps, flat, this.pickRadius());
        if (!gap) return void (this.statusEl.textContent = missedFold("the part"));
        const [p, q] = gap.ends;
        // perpendicular to the hinge so a pad lands on each tile
        const rot = ((Math.atan2(q.x - p.x, -(q.y - p.y)) * 180) / Math.PI + 360) % 360;
        const mid = { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 };
        this.dropPart({ component: part.id, x: mid.x, y: mid.y, free: true, rot });
        this.emit();
        return;
      }
      const near = this.nearestOnRail(flat);
      // only parts placement() accepts (max three terminals) can seat in a rail, others always stand free
      const canSeat = placement(part.footprint).placeable;
      const onRail = canSeat && near && near.dist <= this.pickRadius();
      // clicks off the sheet are ignored
      if (!onRail && pointInFace(this.faces, flat) < 0) return;
      // store a seated part at its run's angle so padPosition and the drawing agree, see placementOf
      const seat: PlacedPart = onRail
        ? { component: part.id, x: near!.point.x, y: near!.point.y, rot: near!.rot }
        : { component: part.id, x: flat.x, y: flat.y, free: true };
      this.dropPart(seat);
      this.emit();
      return;
    }
    if (this.tool === "resistor" || this.tool === "switch") {
      // store the click as a point and snap at plan time, since runs move when the circuit does
      const near = this.nearestOnRail(flat);
      if (!near || near.dist > this.pickRadius()) return;
      const existing = (this.tool === "switch" ? this.circuit.switches : this.circuit.resistors) ?? [];
      this.runCommand(appendLegacyPart(this.tool === "switch" ? "switch" : "resistor", { x: near.point.x, y: near.point.y }));
      this.select({ kind: this.tool === "switch" ? "switch" : "resistor", index: existing.length });
      this.emit();
      return;
    }
    if (this.tool === "battery") {
      // toggle the battery on the clicked face
      const face = pointInFace(this.faces, flat);
      if (face < 0) return;
      this.runCommand(toggleBattery(face));
    } else if (this.placeMode === "free") {
      // LED on a tile is a plain free part with no Led entry. Lands unwired, the status line says so
      const id = DEFAULT_LED.id;
      if (pointInFace(this.faces, flat) < 0) {
        this.select(null);
        this.renderSidebar();
        this.render();
        return;
      }
      const placed = this.circuit.parts ?? [];
      this.runCommand(appendPlacedPart({ component: id, x: flat.x, y: flat.y, free: true }));
      this.select({ kind: "part", index: placed.length });
    } else {
      // LEDs straddle a gap: snap the click to the nearest hinge between two tiles.
      const gap = foldInReach(this.gaps, flat, this.pickRadius());
      if (!gap) {
        this.select(null); // a tap on bare cloth clears the selection
        this.renderSidebar();
        this.render();
        this.statusEl.textContent = missedFold("an LED"); // after render(), which rewrites the line (#58)
        return;
      }
      const seat = ledOf(gap.faceA, gap.faceB);
      const led = this.newLed(seat.a, seat.b);
      const at = this.circuit.leds.findIndex((l) => l.a === led.a && l.b === led.b);
      if (at >= 0) {
        // tapping an existing LED selects it so it can be rotated or removed
        this.select({ kind: "led", index: at }, "picked");
        this.renderSidebar();
        this.render();
        return;
      }
      this.runCommand(appendLed(led));
      this.select({ kind: "led", index: this.circuit.leds.length - 1 });
    }
    // LED or battery defers until both exist, then plans like any placement (#37)
    this.emit(railsReady(this.circuit) ? "auto" : "later");
  }

  /** Router positions for placed library parts, defaults to empty for older plans */
  private routedParts(): { component: string; a: Vec2; b: Vec2; flip?: boolean; free?: boolean; source?: number }[] {
    return [...(this.routed.parts ?? []), ...this.freeParts()];
  }

  /**
   * Free parts with a/b endpoints made from drop point and rotation, partFit.gap long.
   * The router skips free parts, so without this they would not be drawn.
   */
  private freeParts(): { component: string; a: Vec2; b: Vec2; flip?: boolean; free?: boolean; source?: number }[] {
    const out: { component: string; a: Vec2; b: Vec2; flip?: boolean; free?: boolean; source?: number }[] = [];
    (this.circuit.parts ?? []).forEach((p, source) => {
      if (!p.free) return;
      const fp = footprintById(p.component);
      if (!fp) return; // part missing from the library, skip it
      // span from the router's freeSpan, which carries the inline flip rule
      const { a, b } = freeSpan(p, fp, this.tapeW(), this.tapeMm());
      out.push({
        component: p.component,
        a, b, free: true,
        ...(p.flip === undefined ? {} : { flip: p.flip }),
        source,
      });
    });
    return out;
  }

  /** Parts placed on rails across all three lists */
  private placedCount(): number {
    return (this.circuit.parts ?? []).length
      + (this.circuit.resistors ?? []).length
      + (this.circuit.switches ?? []).length;
  }

  /** Nearest point on any run, where a resistor would break the copper, either rail works in series */
  private nearestOnRail(p: Vec2): { point: Vec2; dist: number; rot: number } | null {
    let best: { point: Vec2; dist: number; rot: number } | null = null;
    for (const t of this.routed.traces) {
      for (let i = 1; i < t.pts.length; i++) {
        const a = t.pts[i - 1]!, b = t.pts[i]!;
        const l2 = (b.x - a.x) ** 2 + (b.y - a.y) ** 2;
        if (l2 < 1e-18) continue;
        const u = Math.max(0, Math.min(1, ((p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y)) / l2));
        const q = { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
        const d = Math.hypot(p.x - q.x, p.y - q.y);
        // run direction here, so the part is stored at its seated angle
        if (!best || d < best.dist) {
          best = { point: q, dist: d, rot: (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI };
        }
      }
    }
    return best;
  }

  /** Part under a tap at p, nearest first, or null. Pick target is the part's own size on the sheet */
  private partAt(p: Vec2): Selection | null {
    let best: Selection | null = null;
    let bestD = Infinity;
    const consider = (kind: Selection["kind"], i: number, at: PlacedOnRail, fp: Footprint | null): void => {
      const d = Math.hypot(at.x - p.x, at.y - p.y);
      if (d > this.partPickRadius(fp) || d >= bestD) return;
      bestD = d;
      best = { kind, index: i };
    };
    (this.circuit.parts ?? []).forEach((q, i) =>
      consider("part", i, q, PART_BY_ID.get(q.component)?.footprint ?? null));
    (this.circuit.resistors ?? []).forEach((q, i) => consider("resistor", i, q, R_1206));
    (this.circuit.switches ?? []).forEach((q, i) => consider("switch", i, q, SW_SPDT));
    return best;
  }

  /** Pick radius: half the part's extent along the rail in flat units, floored at PART_PICK_FLOOR_MM */
  private partPickRadius(fp: Footprint | null): number {
    const toFlat = (mm: number): number => (mm * this.tapeW()) / this.tapeMm();
    const fit = fp ? partFit(fp) : null;
    const along = fit ? Math.max(fit.gap, fit.before + fit.after) : 0;
    return Math.max(toFlat(PART_PICK_FLOOR_MM), toFlat(along) / 2);
  }

  // ---- hand-drawn wires ----------------------------------------------------

  /** Callbacks WireTool uses into this editor. Nothing is cached, so it sees current state */
  private wireHost(): WireHost {
    return {
      clientToFlat: (e) => this.clientToFlat(e as MouseEvent),
      tp: (p) => this.tp(p),
      // use the part pick radius, pickRadius is 6% of the pattern and far too wide for snapping to pads
      snapRadiusFlat: () => this.partPickRadius(null),
      circuit: () => this.circuit,
      commit: (next) => {
        this.runCommand(replaceCircuit(next));
        this.emit();
      },
      context: () => this.wireContext(),
      live: () => this.liveLayer(),
      routed: () => this.routed,
    };
  }

  /** Faces, gaps and tape width that wire ends resolve against, same as the router */
  private wireContext(): WireContext {
    const { faces, gaps, circuit, sheetSpec: sheet } = this;
    return { faces, gaps, circuit, tapeW: this.tapeW(), tapeMm: this.tapeMm(), sheet };
  }

  /**
   * Routed plus hand-drawn copper, for every export.
   * routed.traces never includes the wires, planRoutes routes around them.
   */
  private allTraces(): Trace2D[] {
    return [...this.routed.traces, ...manualTraces(this.wireContext())];
  }

  /** Wire tool overlay group, re-queried since draw() replaces it. Stub before the first draw */
  private liveLayer(): { innerHTML: string } {
    return (this.svg.querySelector(".el-live") as { innerHTML: string } | null) ?? { innerHTML: "" };
  }

  /** Hand-drawn wires */
  private wires(): ManualWire[] {
    return this.circuit.wires ?? [];
  }

  // ---- nets ---------------------------------------------------------------

  /** Draw the nets sidebar. DOM, so it updates on circuit changes and not on pan */
  private renderNets(): void {
    this.netList.innerHTML = "";
    const nets = this.nets();
    const tally = netTally(this.circuit);
    this.netTally.textContent = tally.text;
    this.netTally.title = tally.title;
    if (nets.length === 0) {
      // empty-state message
      const empty = document.createElement("p");
      empty.className = "el-side-empty";
      empty.textContent = "no nets yet — name one above to declare it.";
      this.netList.appendChild(empty);
      this.renderSidebar();
      return;
    }
    for (const net of buildNetRows(this.circuit, this.routed, this.openNets)) {
      const row = document.createElement("div");
      row.className = "el-net";
      row.setAttribute("role", "treeitem");
      row.setAttribute("aria-expanded", net.open ? "true" : "false");

      const twist = document.createElement("button");
      twist.type = "button";
      twist.className = "el-net-twist";
      twist.textContent = net.twist.glyph;
      twist.disabled = net.twist.disabled;
      twist.setAttribute("aria-label", net.twist.label);
      twist.title = net.twist.title;
      twist.addEventListener("click", () => this.toggleNetOpen(net.id));

      // native colour input
      const swatch = document.createElement("input");
      swatch.type = "color";
      swatch.className = "el-net-colour";
      swatch.value = net.colour;
      swatch.dataset.net = net.id;
      swatch.title = net.colourTitle;
      swatch.setAttribute("aria-label", net.colourLabel);
      swatch.addEventListener("change", () => this.recolourNet(net.id, swatch.value));

      // editable name for inline rename
      const name = document.createElement("input");
      name.type = "text";
      name.className = "el-net-name";
      name.value = net.name;
      name.dataset.net = net.id;
      name.setAttribute("aria-label", net.nameLabel);
      name.addEventListener("change", () => this.renameNet(net.id, name.value));

      const count = document.createElement("span");
      count.className = "el-net-count";
      count.textContent = net.tally.text;
      count.title = net.tally.title;

      const short = this.strandedMark(net);

      const del = document.createElement("button");
      del.type = "button";
      del.className = "el-net-del";
      del.textContent = "×";
      del.title = net.deleteTitle;
      del.addEventListener("click", () => this.deleteNet(net.id));

      row.appendChild(twist);
      row.appendChild(swatch);
      row.appendChild(name);
      row.appendChild(count);
      if (short) row.appendChild(short);
      row.appendChild(del);
      this.netList.appendChild(row);

      if (net.open && net.pads.length) this.netList.appendChild(netChildren(net.pads, net.colour, (part, pad) => this.assignPad(part, pad, "")));
    }
    this.renderSidebar();
  }

  /** Count marker for a net the router could not finish, or null. strandedOn decides, this draws */
  private strandedMark(net: NetPanelRow): HTMLElement | null {
    if (!net.stranded) return null;
    const warn = document.createElement("span");
    warn.className = "el-net-short";
    warn.textContent = String(net.stranded.count);
    warn.title = net.stranded.why;
    warn.setAttribute("aria-label", warn.title);
    return warn;
  }

  /** Toggle a net's branch. View state only */
  private toggleNetOpen(id: string): void {
    if (this.openNets.has(id)) this.openNets.delete(id);
    else this.openNets.add(id);
    this.renderNets();
  }

  /** Recolour a net. Goes through emit() since the colour is saved and drawn on the canvas */
  private recolourNet(id: string, raw: string): void {
    const colour = (raw ?? "").trim();
    if (!colour) return;
    this.runCommand(recolourNetCommand(id, colour));
    this.emit("none"); // a colour is how the net is drawn, not where its copper runs
  }

  /**
   * Selected part's pads with their nets. Hidden for LEDs and legacy parts.
   * Names come from terminals(fp), so mounting pegs are not offered.
   */
  /** Render the parts list and selected part's pads. Named renderSidebar since side now means sheet face */
  private renderSidebar(): void {
    this.renderParts();
    this.renderPads();
  }

  /**
   * One row per placed library part, with how many of its terminals are on a net.
   * No delete here, removal goes through removeSelected and reindexTerminals.
   */
  private renderParts(): void {
    this.partList.innerHTML = "";
    const rows = buildPartRows(this.circuit, this.partSelection());
    if (rows.length === 0) {
      this.partsGroup.hidden = true;
      return;
    }
    this.partsGroup.hidden = false;
    const tally = partsTally(this.circuit);
    this.partsTally.textContent = tally.text;
    this.partsTally.title = tally.title;
    for (const part of rows) {
      const row = document.createElement("button");
      row.type = "button";
      // el-placed so it does not collide with the palette's .el-part-row
      row.className = "el-placed-row";
      row.setAttribute("role", "listitem");
      row.dataset.part = String(part.index);
      row.classList.toggle("is-active", part.active);
      row.setAttribute("aria-pressed", part.active ? "true" : "false");

      const tag = document.createElement("span");
      tag.className = "el-placed-tag";
      tag.textContent = part.tag;

      const note = document.createElement("span");
      note.className = "el-placed-note";
      note.textContent = part.note;

      const count = document.createElement("span");
      count.className = "el-placed-wired";
      count.textContent = part.wired.text;
      count.title = part.wired.title;
      count.classList.toggle("is-unassigned", part.unassigned);

      row.title = part.title;
      row.addEventListener("click", () => this.selectPart(part.index));
      row.appendChild(tag);
      row.appendChild(note);
      row.appendChild(count);
      this.partList.appendChild(row);
    }
  }

  /** Select a part from the list like a canvas click. Battery is BATTERY_PART, selectable only here */
  private selectPart(index: number): void {
    if (index === BATTERY_PART ? !this.circuit.battery : !(this.circuit.parts ?? [])[index]) return;
    this.select({ kind: "part", index }, "picked");
    this.renderSidebar();
    this.render();
  }

  /** Selected part's pads as a tree like renderNets. Typing a new net name declares it, see ensureNet */
  private renderPads(): void {
    this.padList.innerHTML = "";
    const sel = this.partSelection();
    const panel = buildPadRows(this.circuit, sel);
    if (!sel || !panel) {
      this.padsGroup.hidden = true;
      return;
    }
    this.padsGroup.hidden = false;
    this.padPart.textContent = panel.heading;

    fillPadRows(this.padList, panel, `el-nets-${sel.index}`, {
      assign: (pad, name) => this.wirePad(sel.index, pad, name),
    });
  }

  /** Put a pad on the named net, declaring it if needed. Empty clears it. Case-insensitive, see nameTaken */
  private wirePad(part: number, pad: string, raw: string): void {
    const id = this.ensureNet(raw);
    this.assignPad(part, pad, id);
  }

  /** Id of the net named raw, declared if new, "" if blank. Uses mintNet like addNet */
  private ensureNet(raw: string): string {
    const name = raw.trim();
    if (!name) return "";
    const found = this.nets().find((n) => n.name.trim().toLowerCase() === name.toLowerCase());
    if (found) return found.id;
    const net = this.mintNet(name);
    this.runCommand(addNetCommand(net));
    return net.id;
  }

  /** New named, coloured net with a unique id. Not added to the circuit here */
  private mintNet(name: string): Net {
    const ids = new Set(this.nets().map((n) => n.id));
    let n = 1;
    while (ids.has(`n${n}`)) n++;
    // pick the colour on creation since it is saved with the circuit
    return { id: `n${n}`, name, color: nextNetColour(this.nets().map((x, i) => netColour(x, i))) };
  }

  /** Declared nets, in order */
  private nets(): Net[] {
    return this.circuit.nets ?? [];
  }

  /** Fill colour for a run, or null for the stylesheet. PWR and GND keep the stylesheet's red and black */
  private netFill(netId: string): string | null {
    if (netId === "pwr" || netId === "gnd") return null;
    const i = this.nets().findIndex((n) => n.id === netId);
    return i < 0 ? null : netColour(this.nets()[i]!, i);
  }

  /** All pad assignments. Terminal.part indexes circuit.parts, see removeSelected */
  private netTerminals(): Terminal[] {
    return this.circuit.terminals ?? [];
  }

  /** Declare a net from the name box. Name must be unique, the id is internal and never changes */
  private addNet(): void {
    const name = this.netNew.value.trim();
    if (!name) return;
    if (this.nameTaken(name, null)) {
      this.statusEl.textContent = `There is already a net called ${name} — names have to be unique`;
      return;
    }
    this.runCommand(addNetCommand(this.mintNet(name)));
    this.netNew.value = "";
    this.emit("none"); // a net with no pads on it yet has no copper to plan
  }

  /** Rename a net, keeping its id and pads */
  private renameNet(id: string, raw: string): void {
    const name = raw.trim();
    const was = this.nets().find((n) => n.id === id);
    if (!was) return;
    if (!name || this.nameTaken(name, id)) {
      this.statusEl.textContent = !name
        ? "A net needs a name"
        : `There is already a net called ${name} — names have to be unique`;
      this.renderNets(); // put the box back to the name that actually holds
      return;
    }
    this.runCommand(renameNetCommand(id, name));
    this.emit("none"); // the id is what the terminals hold, so the runs are the same runs
  }

  /** Whether a name is in use, ignoring exceptId. Case-insensitive */
  private nameTaken(name: string, exceptId: string | null): boolean {
    const key = name.toLowerCase();
    return this.nets().some((n) => n.id !== exceptId && n.name.toLowerCase() === key);
  }

  /** Delete a net and every pad assignment on it */
  private deleteNet(id: string): void {
    const on = this.netTerminals().filter((t) => t.net === id).length;
    const net = this.nets().find((n) => n.id === id);
    this.openNets.delete(id);
    // always "later": a false stale costs one Route press, stale copper on a deleted net costs a cut file
    this.runCommand(deleteNetCommand(id));
    this.emit("later");
    // set the message after emit, render() rewrites the status line
    if (net) {
      this.statusEl.textContent = on > 0
        ? `Deleted net ${net.name} and unwired ${on} pad${on === 1 ? "" : "s"}`
        : `Deleted net ${net.name}`;
    }
  }

  /** Assign one pad of a part to a net, or clear it. A pad is on at most one net */
  private assignPad(part: number, pad: string, net: string): void {
    // open the target branch so the new row is visible
    if (net) this.openNets.add(net);
    // never replan on pad assignment, see Replan
    this.runCommand(assignPadCommand(part, pad, net));
    this.emit("later");
  }

  /** New parts start with no nets on their pads, LEDs included. Placing and wiring are separate steps */

  /** All net rows, wired and derived, from netPanelRows. Derived rows read this.routed */
  private panelRows(): NetRow[] {
    return netPanelRows(this.circuit, this.routed);
  }

  /** Netlist faults as one sentence, see electronics-presenters.ts */
  private netlistTrouble(): string {
    return netlistTrouble(this.circuit, this.routed);
  }

  /** Selection if it is a part on a rail, else null */
  private partSelection(): PartSelection | null {
    const sel = this.selected;
    return sel && sel.kind !== "led" ? { kind: sel.kind, index: sel.index } : null;
  }

  /** Circuit list and field a selection indexes into */
  private listFor(kind: PartKind): {
    field: (typeof PART_FIELD)[keyof typeof PART_FIELD];
    items: PlacedOnRail[];
  } {
    const field = PART_FIELD[kind];
    return { field, items: (this.circuit[field] ?? []) as PlacedOnRail[] };
  }

  /** Routed span of the selected part, for ringing the copper it broke */
  private routedSpanFor(sel: PartSelection): { a: Vec2; b: Vec2 } | null {
    const from = sel.kind === "part"
      ? this.routedParts()
      : sel.kind === "resistor" ? this.routed.resistors : this.routed.switches;
    return (from as { a: Vec2; b: Vec2; source?: number }[]).find((s) => s.source === sel.index) ?? null;
  }

  /** Click distance to a hinge (flat mm) that drops an LED */
  private pickRadius(): number {
    const diag = Math.hypot(this.bounds.maxX - this.bounds.minX, this.bounds.maxY - this.bounds.minY);
    return Math.max(2, diag * 0.06);
  }

  /** Run fn with side temporarily active, then restore it. Lets exports read any side without rendering */
  private withSide<T>(side: Side, fn: () => T): T | undefined {
    const prior = this.side;
    this.side = side;
    try {
      // replan a stale side before exporting so a cut file never uses an outdated plan.
      // Check stale since an empty side can hold a fresh empty plan that is not EMPTY_ROUTE.
      if (this.stale && !this.forceReplan()) {
        // The re-plan failed, so the plan in hand is the stale one: say so and make no file from it.
        this.statusEl.textContent += " — export cancelled";
        return undefined;
      }
      return fn();
    } finally {
      this.side = prior;
    }
  }

  /** Download routed and drawn copper as a cutting file, at preview width */
  private exportCopper(side: Side): void {
    this.withSide(side, () => this.saveExport(stripsExport(this.exportRequest(side))));
  }

  /** Swap which pad is + on the selected LED and pin it, so the router cannot flip it back */
  private rotateSelected(): void {
    const sel = this.selected;
    const part = this.partSelection();
    // battery has no orientation to turn
    if (part?.index === BATTERY_PART) return;
    if (part) {
      // free parts rotate a quarter turn with R, seated parts flip on their run
      const free = part.kind === "part" ? (this.circuit.parts ?? [])[part.index] : undefined;
      if (free?.free) {
        this.runCommand(rotateFreePart(part.index));
        this.emit();
        return;
      }
      this.turnPartRound(part);
      return;
    }
    const led = sel ? this.circuit.leds[sel.index] : undefined;
    if (!led || !sel) {
      this.statusEl.textContent = "select a component first, then press R to turn it round";
      return;
    }
    // R cycles: router's choice, turned round, back to router's choice. A pinned LED can force a
    // PWR/GND crossing, so the decision must be returnable.
    this.runCommand(cycleLedFlip(sel.index, this.plannedFlip(sel.index)));
    this.emit();
  }

  /**
   * Turn the selected part round: switch idle side, or terminal order for inline parts.
   * Cycles router's choice, flipped, back to router's choice, like an LED.
   */
  private turnPartRound(sel: PartSelection): void {
    const { items } = this.listFor(sel.kind);
    const item = items[sel.index];
    if (!item) {
      this.statusEl.textContent = "select a component first, then press R to turn it round";
      return;
    }
    this.runCommand(cyclePartFlip(sel as CommandPartSelection, this.plannedPartFlip(sel)));
    this.emit();
  }

  /** Router's current flip for this part, so the first turn flips what is on screen */
  private plannedPartFlip(sel: PartSelection): boolean {
    const from = sel.kind === "part"
      ? this.routedParts()
      : sel.kind === "resistor" ? this.routed.resistors : this.routed.switches;
    return (from as { flip?: boolean; source?: number }[]).find((s) => s.source === sel.index)?.flip ?? false;
  }

  /** Router's current flip for this LED, so the first rotate starts from what is shown */
  private plannedFlip(i: number): boolean {
    const led = this.circuit.leds[i];
    const gap = led ? gapForLed(this.gaps, led) : null;
    const pads = this.routed.pads[i];
    if (!gap || !pads) return false;
    return dist2(pads.pwr, gap.legB) < dist2(pads.pwr, gap.legA);
  }

  private removeSelected(): void {
    const sel = this.selected;
    if (!sel) return;
    const part = this.partSelection();
    if (!part) {
      if (!this.circuit.leds[sel.index]) return;
      this.runCommand(removeLed(sel.index));
    } else {
      const { items } = this.listFor(part.kind);
      if (!items[sel.index]) return;
      this.runCommand(removeSelectedPart(part as CommandPartSelection));
    }
    this.select(null);
    this.emit();
  }

  /** Redraw, then notify the controller, it pushes nothing back, so the redraw must happen here */
  private emit(replan: Replan = "auto"): void {
    syncExportNote(this.overlay, ""); // an edit may have put something there to export: the old refusal is stale
    // render first, the nets panel reads derived rows from the new plan. Mark stale before rendering.
    // "now" forces a plan here. "later" and "none" draw via draw() so Auto cannot replan.
    if (replan === "now") this.forceReplan();
    else if (replan === "later") this.stale = true;
    else if (replan === "auto" && !this.autoRoute) this.stale = true;
    if (replan === "auto") this.render();
    else this.draw();
    this.renderNets();
    this.editHandler(cloneCircuit(this.circuit), this.side);
  }

  // ---- geometry ------------------------------------------------------------

  private computeBounds(): void {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of this.points) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
    if (!Number.isFinite(minX)) {
      minX = minY = 0;
      maxX = maxY = 1;
    }
    this.bounds = { minX, minY, maxX, maxY };
  }

  /** Pattern box in sheet mm, derived each call since tp() scales by print size, which can change later */
  private contentBox(): { w: number; h: number } {
    const k = this.scale();
    return {
      w: Math.max((this.bounds.maxX - this.bounds.minX) * k, 1e-3),
      h: Math.max((this.bounds.maxY - this.bounds.minY) * k, 1e-3),
    };
  }

  /** Sheet mm per pattern unit, as the export uses, so the carrier lands on the drawn traces */
  private scale(): number {
    return this.fold ? printScale(this.fold, this.sheetMm) : 1;
  }

  /** Sheet shared with the export: pattern plus margin */
  private sheet(): { w: number; h: number } {
    const k = this.scale();
    return {
      w: (this.bounds.maxX - this.bounds.minX) * k + 2 * MARGIN,
      h: (this.bounds.maxY - this.bounds.minY) * k + 2 * MARGIN,
    };
  }

  /** Flat mm to world: margin shift, Y flip and the export mirror, so placement sees the mirrored cut */
  /** Whether tp reverses orientation, so part shapes are not drawn mirrored against placementOf */
  private frameFlipped(): boolean {
    return frameMirrored((q) => this.tp(q));
  }

  private tp(p: Vec2): Vec2 {
    const { w, h } = this.sheet();
    const k = this.scale();
    return mirrorPoint(
      { x: (p.x - this.bounds.minX) * k + MARGIN, y: (this.bounds.maxY - p.y) * k + MARGIN },
      w,
      h,
      this.mirror,
    );
  }

  /** Pointer position to flat mm, through the live viewBox */
  private clientToFlat(e: MouseEvent): Vec2 | null {
    const w = this.clientToWorld(e);
    if (!w) return null;
    // undo the mirror (its own inverse), then the shift and flip
    const sheet = this.sheet();
    const s = mirrorPoint(w, sheet.w, sheet.h, this.mirror);
    const k = this.scale();
    return {
      x: (s.x - MARGIN) / k + this.bounds.minX,
      y: this.bounds.maxY - (s.y - MARGIN) / k,
    };
  }

  /** Pointer position to world space via the screen CTM */
  private clientToWorld(e: MouseEvent): Vec2 | null {
    const ctm = this.svg.getScreenCTM();
    if (!ctm) return null;
    const pt = this.svg.createSVGPoint();
    pt.x = e.clientX;
    pt.y = e.clientY;
    const loc = pt.matrixTransform(ctm.inverse());
    return { x: loc.x, y: loc.y };
  }

  // ---- pan / zoom ----------------------------------------------------------

  /** Frame the whole pattern with a small relative pad */
  private fitView(): void {
    const content = this.contentBox();
    const pad = Math.max(content.w, content.h) * 0.06;
    // pattern sits at [MARGIN, MARGIN, content.w, content.h] in world space (see tp)
    this.view = { x: MARGIN - pad, y: MARGIN - pad, w: content.w + 2 * pad, h: content.h + 2 * pad };
    this.applyViewBox();
  }

  /** Apply view to the SVG viewBox */
  private applyViewBox(): void {
    const v = this.view;
    this.svg.setAttribute("viewBox", `${fmt(v.x)} ${fmt(v.y)} ${fmt(v.w)} ${fmt(v.h)}`);
  }

  /** Zoom by factor (>1 in) about a world point, default the view centre */
  private zoomBy(factor: number, about?: Vec2): void {
    const v = this.view;
    const c = about ?? { x: v.x + v.w / 2, y: v.y + v.h / 2 };
    // clamp between ~50x in and the whole content plus slack out
    const content = this.contentBox();
    const minW = Math.max(content.w, content.h) / 50;
    const maxW = Math.max(content.w, content.h) * 1.5;
    let nw = v.w / factor;
    nw = Math.min(maxW, Math.max(minW, nw));
    const scale = nw / v.w;
    const nh = v.h * scale;
    // Keep the `about` point fixed under the cursor.
    this.view = { x: c.x - (c.x - v.x) * scale, y: c.y - (c.y - v.y) * scale, w: nw, h: nh };
    this.applyViewBox();
    // repaint part text only when the zoom step changes
    if (this.zoomStep() !== this.drawnZoomStep) this.draw();
  }

  private onWheel(e: WheelEvent): void {
    e.preventDefault();
    const about = this.clientToWorld(e) ?? undefined;
    this.zoomBy(e.deltaY < 0 ? 1.12 : 1 / 1.12, about);
  }

  private onPointerDown(e: PointerEvent): void {
    // wire tool repaints only its layer, so refresh the status here or faults show one edit late
    if (this.wire.onPointerDown(e)) return this.renderStatus();
    // A click on the canvas is a placement, and it puts the library away first.
    if (this.menuOpen) this.setMenuOpen(false);
    if (e.button !== 0) return;
    // grabbing a free part drags it, checked before pan arms. Seated parts do not drag.
    // Works under any tool since pressing on a part already means select.
    const flat = this.clientToFlat(e);
    const hit = flat ? this.partAt(flat) : null;
    if (flat && hit && hit.kind === "part" && (this.circuit.parts ?? [])[hit.index]?.free) {
      this.partDrag = { index: hit.index, from: flat, at: flat };
      this.select(hit, "picked");
      // update the sidebar on press too, a press with no move commits nothing
      this.renderSidebar();
      this.svg.setPointerCapture(e.pointerId);
      return;
    }
    this.pan = { x: e.clientX, y: e.clientY, moved: 0 };
    this.svg.setPointerCapture(e.pointerId);
  }

  private onPointerMove(e: PointerEvent): void {
    if (this.wire.onPointerMove(e)) return this.renderStatus();
    // drag paints the ghost into the live layer only, a full replan per move is too slow
    if (this.partDrag) {
      const flat = this.clientToFlat(e);
      if (flat) {
        this.partDrag.at = flat;
        this.paintPartGhost();
      }
      return;
    }
    if (!this.pan) return this.paintFoldHover(e);
    const ctm = this.svg.getScreenCTM();
    if (!ctm) return;
    const dxPix = e.clientX - this.pan.x;
    const dyPix = e.clientY - this.pan.y;
    // ctm.a / ctm.d are pixels per world unit
    this.view.x -= dxPix / (ctm.a || 1);
    this.view.y -= dyPix / (ctm.d || 1);
    this.applyViewBox();
    this.pan.moved += Math.abs(dxPix) + Math.abs(dyPix);
    this.pan.x = e.clientX;
    this.pan.y = e.clientY;
  }

  /** Highlight the fold a tap would seat on (#58). Skipped during a wire preview */
  private paintFoldHover(e: PointerEvent | null): void {
    if (this.tool === "wire") return;
    const at = e && this.placeMode === "gap" && (this.tool === "led" || this.activePart()) ? this.clientToFlat(e) : null;
    this.liveLayer().innerHTML = at ? foldHover(this.gaps, at, this.pickRadius(), (p) => this.tp(p)) : "";
  }

  private onPointerUp(e: PointerEvent): void {
    if (this.wire.onPointerUp(e)) return this.renderStatus();
    const drag = this.partDrag;
    this.partDrag = null;
    if (drag) {
      if (this.svg.hasPointerCapture(e.pointerId)) this.svg.releasePointerCapture(e.pointerId);
      this.liveLayer().innerHTML = "";
      const dx = drag.at.x - drag.from.x, dy = drag.at.y - drag.from.y;
      // press without movement is a selection, skip the replan
      if (Math.hypot(dx, dy) < 1e-9) return this.render();
      this.runCommand(movePlacedPart(drag.index, dx, dy));
      this.emit();
      return;
    }
    const p = this.pan;
    this.pan = null;
    if (this.svg.hasPointerCapture(e.pointerId)) this.svg.releasePointerCapture(e.pointerId);
    // near-stationary press is a tap that places, otherwise it was a pan
    if (p && p.moved < 5) this.onCanvasClick(e);
  }

  // ---- rendering -----------------------------------------------------------

  /** Replan copper unless Auto is off. Then the last plan stays and stale flags it */
  private replan(): void {
    if (!this.autoRoute) return;
    this.forceReplan();
  }

  /** Plan regardless of mode. Used by new pattern, Clear all and the Route button */
  private forceReplan(): boolean {
    try {
      this.routed = this.fold
        ? this.design.route({
            faces: this.faces, gaps: this.gaps, circuit: this.circuit, sheetMm: this.sheetMm, sheet: this.sheetSpec,
          })
        : EMPTY_ROUTE;
      this.stale = false;
      return true;
    } catch (err) {
      // Keep the last plan on screen (still marked stale) and say why, rather than letting the click die silently.
      console.error(err);
      this.stale = true;
      this.statusEl.textContent = `routing failed: ${err instanceof Error ? err.message : String(err)}`;
      return false;
    }
  }

  /** Toggle Auto routing. Turning it on replans at once */
  private setAutoRoute(on: boolean): void {
    if (on === this.autoRoute) return;
    this.autoRoute = on;
    this.syncButtons();
    if (on) this.routeNow();
    else this.renderStatus();
  }

  /** Route button. Not an edit, so nothing goes to the store. Repaints nets since derived rows read the plan */
  /** Route button. Routing is synchronous and takes seconds on big boards (8+ LEDs), so there paint
   *  "routing…" first — two frames, so the browser actually shows it before the thread is busy. Small
   *  boards route on the spot, as before. */
  private routeNowWithFeedback(): void {
    if (this.circuit.leds.length < BUSY_FEEDBACK_LEDS) {
      this.routeNow();
      return;
    }
    this.routeBtn.disabled = true;
    this.statusEl.textContent = "routing…";
    requestAnimationFrame(() => requestAnimationFrame(() => {
      try {
        this.routeNow();
      } finally {
        this.routeBtn.disabled = false;
      }
    }));
  }

  /** Empty the router's traces and keep everything the author made: parts, nets and hand-drawn wires.
   *  Not an edit — the circuit is unchanged — so nothing is stored. Marked stale when there is something
   *  to route, so the Route button says the copper is gone and not just hidden. */
  private clearRoutes(): void {
    this.routed = EMPTY_ROUTE;
    this.stale = this.circuit.leds.length > 0 || this.placedCount() > 0;
    this.draw();
    this.renderNets();
  }

  private routeNow(): void {
    const ok = this.forceReplan();
    const failure = this.statusEl.textContent;
    this.draw();
    this.renderNets();
    this.renderStatus();
    if (!ok) this.statusEl.textContent = failure; // renderStatus would paint over the reason
  }

  private render(): void {
    this.replan();
    this.draw();
  }

  /** Repaint from the current plan without re-routing */
  private draw(): void {
    this.applyViewBox(); // keep the current pan/zoom window across re-renders

    // substrate for the current build, see electronics-sheet.ts
    const parts: string[] = substrateParts(
      this.material, this.faces, this.tiles, this.gaps, (p) => this.tp(p),
    );
    // carrier view: the frame and tabs
    if (this.viewMode === "carrier" && this.allTraces().length) {
      parts.push(...this.carrierParts());
    }
    // cut notches out of the copper under an SPDT's idle throw so the canvas matches the circuit
    const windows = [
      ...this.routed.switches.map((w) =>
        switchShape(this.tp(w.a), this.tp(w.b), w.flip, this.frameFlipped())?.notch),
      ...this.routedParts().map((p) => this.partShapeOf(p)?.notch),
    ].filter((n): n is Vec2[] => !!n && n.length >= 3);

    // tape under the components so pads stay readable
    for (const t of this.routed.traces) {
      const cls = t.net === "pwr" ? "el-tape el-tape-pwr" : "el-tape el-tape-gnd";
      // declared nets use their colour, bus rails keep their classes
      const fill = this.netFill(t.net);
      // one path per run with mitred joins, per-segment paths showed a seam at every bend
      if (t.pts.length < 2) continue;
      // draw the cut outline, which shows the narrowing between nets under a chip
      const ring = stripOutline(t, this.tapeW(), this.routed.pads);
      if (ring.length < 3) continue;
      const outer = ring.map((p) => this.tp(p));
      // put windows in the same path so evenodd makes them holes
      const mine = windows.filter((n) => inRing(centreOf(n), outer));
      // inline style since a fill attribute loses to the .el-tape-gnd class rule
      const paint = fill ? ` style="fill:${fill}"` : "";
      parts.push(
        `<path d="${[outer, ...mine].map(closedPath).join(" ")}" class="${cls}"${paint} fill-rule="evenodd" />`,
      );
    }
    // hand-drawn copper over planned tape and under parts, drawn as its cut outline
    for (const t of manualTraces(this.wireContext())) {
      const ring = stripOutline(t, this.tapeW(), this.routed.pads);
      if (ring.length < 3) continue;
      parts.push(`<path d="${closedPath(ring.map((p) => this.tp(p)))}" class="el-tape el-wire-copper" />`);
    }
    // parts drawn from their footprints with the cut-file code, grouped by layer across the board
    // (copper, mask, drills, labels) like svg-pcb, so masks do not cover neighbours' labels
    const drawn = this.drawnParts();
    if (drawn.length) {
      const tags = designators(drawn);
      const board = drawn.map((d, i) => partLayers(d.footprint, d.shape, tags[i]!, {
        labels: this.padLabelsFit(d.shape),
        scale: this.renderScale(),
        style: "svgpcb",
      }));
      const layer = (id: string, cls: string, pick: (l: PartLayers) => string[]): void => {
        const body = board.flatMap(pick);
        if (!body.length) return;
        parts.push(`<g id="${id}"${cls ? ` class="${cls}"` : ""}>`, ...body, `</g>`);
      };
      layer("F.Cu", "", (l) => l.copper);
      layer("F.Mask", "", (l) => l.mask);
      layer("drills", "", (l) => l.drills);
      layer("origins", "", (l) => l.origin);
      // both label groups use el-part-marks to stay off the hit test. Halo is designators only, see styles.css
      layer("padLabels", "el-part-marks", (l) => l.padLabels);
      layer("componentLabels", "el-part-marks el-component-labels", (l) => l.componentLabels);
    }
    // ring the selected part on its routed copper, same as an LED
    const selPart = this.partSelection();
    const selSpan = selPart ? this.routedSpanFor(selPart) : null;
    if (selSpan) {
      parts.push(selectionRing(this.tp(selSpan.a), this.tp(selSpan.b), "el-part-selected"));
    }
    this.drawnZoomStep = this.zoomStep();
    // LED pads are drawn with the other parts. Here only the selected and unreached rings
    this.circuit.leds.forEach((led, i) => {
      const pads = this.ledPads(led, i);
      if (!pads) return;
      const a = this.tp(pads.pwr), b = this.tp(pads.gnd);
      if (this.routed.unreachable.includes(i)) {
        parts.push(selectionRing(a, b, "el-led-orphan"));
      }
      if (this.selected?.kind === "led" && this.selected.index === i) {
        parts.push(selectionRing(a, b, "el-led-selected"));
      }
    });
    parts.push(...ratsnestParts(this.routed.nets, (p) => this.tp(p)));
    const battFace = this.circuit.battery ? this.faces[this.circuit.battery.face] : null;
    if (battFace) {
      const term = this.defaultTerminals(battFace.centroid, battFace.poly);
      parts.push(...batteryParts(term, term.half * this.scale(), (p) => this.tp(p)));
    }
    // static layer repaints on edits and zoom, live layer is the wire tool's and redraws per move.
    // The tool commits on pointer up.
    this.svg.innerHTML = `<g class="el-static">${parts.join("")}</g><g class="el-live"></g>`;
    // live layer was replaced with the canvas, repaint it
    this.wire.paint();
    this.renderStatus();
  }

  /**
   * LED pad positions in flat units, or null if its hinge is gone. Router pads when routed (pwr is anode).
   * Unrouted LEDs are drawn at their own pitch centred on the hinge.
   */
  private ledPads(led: Led, i: number): { pwr: Vec2; gnd: Vec2 } | null {
    const gap = gapForLed(this.gaps, led);
    if (!gap) return null;
    const planned = this.routed.pads[i];
    if (planned && !isZero(planned.pwr) && !isZero(planned.gnd)) {
      return { pwr: planned.pwr, gnd: planned.gnd };
    }
    // lie along the hinge legs, or across the shared edge when the legs coincide
    let ax = gap.legA.x - gap.legB.x, ay = gap.legA.y - gap.legB.y;
    if (Math.hypot(ax, ay) < 1e-6) {
      const [e0, e1] = gap.ends;
      ax = -(e1.y - e0.y); ay = e1.x - e0.x;
    }
    const al = Math.hypot(ax, ay) || 1;
    ax /= al; ay /= al;
    // flat units, so convert the mm half-pitch out of the print scale
    const sep = ledPitch(ledPart(led).footprint) / 2 / (this.scale() || 1);
    const mid = gap.point;
    return {
      pwr: { x: mid.x + ax * sep, y: mid.y + ay * sep },
      gnd: { x: mid.x - ax * sep, y: mid.y - ay * sep },
    };
  }

  /** Drawn shape of a placed library part, in sheet mm */
  /** Draw the dragged part's outline at the cursor in the live layer, so its pads show during the drag */
  private paintPartGhost(): void {
    const d = this.partDrag;
    if (!d) return;
    const part = (this.circuit.parts ?? [])[d.index];
    const fp = part ? footprintById(part.component) : null;
    if (!part || !fp) return;
    const dx = d.at.x - d.from.x, dy = d.at.y - d.from.y;
    // same span and shape as the standing part, see freeParts
    const { a, b } = freeSpan({ ...part, x: part.x + dx, y: part.y + dy }, fp, this.tapeW(), this.tapeMm());
    const shape = partShape(fp, this.tp(a), this.tp(b), part.flip, this.frameFlipped(), part.free);
    if (!shape) return;
    // no designator on the ghost, it would read as a second part
    this.liveLayer().innerHTML =
      `<g class="el-part-ghost">${partSvg(fp, shape, "", { labels: false, style: "svgpcb" }).join("")}</g>`;
  }

  private partShapeOf(p: PlacedPartMark): ResistorShape | null {
    const fp = PART_BY_ID.get(p.component)?.footprint;
    return fp ? partShape(fp, this.tp(p.a), this.tp(p.b), p.flip, this.frameFlipped(), p.free) : null;
  }

  /** All canvas parts with footprints, in cut-file order so designators match the files */
  private drawnParts(): { component: string; footprint: Footprint; shape: ResistorShape }[] {
    const out: { component: string; footprint: Footprint; shape: ResistorShape }[] = [];
    const add = (component: string, footprint: Footprint, shape: ResistorShape | null): void => {
      if (shape) out.push({ component, footprint, shape });
    };
    for (const r of this.routed.resistors) {
      // The same shape the cut files draw, so the canvas cannot drift from them.
      add("R_1206", R_1206, resistorShape(this.tp(r.a), this.tp(r.b), this.frameFlipped()));
    }
    for (const w of this.routed.switches) {
      add("SW_SPDT", SW_SPDT, switchShape(this.tp(w.a), this.tp(w.b), w.flip, this.frameFlipped()));
    }
    // other library parts, drawn from their footprints by the generic shape
    for (const p of this.routedParts()) {
      const fp = PART_BY_ID.get(p.component)?.footprint;
      if (fp) add(p.component, fp, this.partShapeOf(p));
    }
    // LEDs last, matching cut file order so designators agree. Drawn inline, pad 1 on PWR.
    // No flip passed, the turn already chose which hinge leg is PWR.
    this.circuit.leds.forEach((led, i) => {
      const pads = this.ledPads(led, i);
      if (!pads) return;
      const c = ledPart(led);
      add(c.id, c.footprint,
        partShape(c.footprint, this.tp(pads.pwr), this.tp(pads.gnd), undefined, this.frameFlipped()));
    });
    return out;
  }

  /** True when the part's pads are large enough on screen to hold pin names */
  private padLabelsFit(sh: ResistorShape): boolean {
    return padMinOf(sh) >= this.view.w * PAD_LABEL_VIEW_FRACTION;
  }

  /** Rendered units per sheet mm, so partSvg can drop text too small to read */
  private renderScale(): number {
    const px = (this.svg as { clientWidth?: number }).clientWidth || CANVAS_PX;
    return px / Math.max(this.view.w, 1e-9) / PX_PER_RENDERED_MM;
  }

  /** Zoom quantised into 1.25x steps, label decisions change only between steps */
  private zoomStep(): number {
    return Math.round(Math.log(Math.max(this.view.w, 1e-9)) / Math.log(1.25));
  }

  /** Carrier frame and tabs from the export itself, preview world coords are the export's sheet coords */
  private carrierParts(): string[] {
    if (!this.fold) return [];
    const out = this.design.carrier({
      // same traces as the carrier file, drawn wires included
      fold: this.fold, traces: this.allTraces(), tapeW: this.tapeW(), baseName: "kiri",
      keepOff: this.keepOff(), mirror: this.mirror, sheetMm: this.sheetMm, pads: this.routed.pads,
      resistors: this.routed.resistors, switches: this.routed.switches, parts: this.routedParts(),
    });
    return carrierFrameParts(out.frame, out.tabPaths, this.tapeW() * this.scale());
  }

  /** Pads and battery terminals, where a carrier tab must not grip */
  private keepOff(): Vec2[] {
    const out: Vec2[] = [];
    for (const p of this.routed.pads) {
      if (!isZero(p.pwr)) out.push(p.pwr);
      if (!isZero(p.gnd)) out.push(p.gnd);
    }
    const batt = this.circuit.battery;
    const face = batt ? this.faces[batt.face] : null;
    if (face) {
      const t = this.defaultTerminals(face.centroid, face.poly);
      out.push(t.pwr, t.gnd);
    }
    return out;
  }

  /** Download the carrier frame */
  private exportCarrier(side: Side): void {
    this.withSide(side, () => this.saveExport(carrierExport(this.exportRequest(side))));
  }

  /** Export inputs for the active side as plain data, so electronics-export never sees two sides */
  private exportRequest(side: Side): ExportRequest {
    return {
      design: this.design, fold: this.fold, traces: this.allTraces(), tapeW: this.tapeW(), side,
      mirror: this.mirror, sheetMm: this.sheetMm, pads: this.routed.pads, resistors: this.routed.resistors,
      switches: this.routed.switches, parts: this.routedParts(), keepOff: this.keepOff(),
    };
  }

  /** Save the file if built and always write the status line */
  private saveExport(out: ExportResult): void {
    const saved = !!out.filename && out.svg !== undefined;
    if (saved) downloadBlob(out.filename!, new Blob([out.svg!], { type: "image/svg+xml" }));
    this.statusEl.textContent = out.message;
    syncExportNote(this.overlay, saved ? "" : out.message); // a refusal is also written under the buttons
  }


  /** Battery terminals, shared with the router so copper lands on the drawn squares */
  private defaultTerminals(c: Vec2, poly?: Vec2[]): Terminals {
    // must use the router's tape width, since terminal spacing derives from it
    return this.design.batteryTerminals({ centre: c, diag: this.diag(), poly, tapeW: this.tapeW() });
  }

  /** Tape width, shared with the router so drawn strips match planned clearances */
  private tapeW(): number {
    const { faces, sheetMm, sheetSpec: sheet, circuit } = this;
    return this.design.tapeWidth({ faces, sheetMm, sheet, circuit });
  }

  /** Tape width in mm. tapeW() / tapeMm() is this pattern's scale, TAPE_MM may be the wrong roll */
  private tapeMm(): number {
    const { faces, sheetMm, sheetSpec: sheet, circuit } = this;
    return this.design.tapeMm({ faces, sheetMm, sheet, circuit });
  }

  private diag(): number {
    return Math.hypot(this.bounds.maxX - this.bounds.minX, this.bounds.maxY - this.bounds.minY) || 1;
  }

  /** Write the status line from statusLine, adding live wire faults and the stale Route button state */
  private renderStatus(): void {
    const selPart = this.partSelection();
    const sel = this.selected;
    syncRouteHint(this.routeBtn, ledCount(this.circuit), this.stale);
    syncFirstStep(this.overlay.querySelector<HTMLElement>(".el-empty-hint"), this.circuit, this.placeMode);
    syncWireDelete(this.overlay.querySelector(".el-wire-sect"), this.wire.selected());
    syncWireWidth(this.overlay.querySelector(".el-wire-sect"), this.wire.selectedWidthMm(), this.tapeMm());
    this.statusEl.textContent = statusLine({
      circuit: this.circuit,
      routed: this.routed,
      routedPartCount: this.routedParts().length,
      wireCount: this.wires().length,
      wiring: this.tool === "wire",
      wireFaults: this.wire.faults(),
      wireDrawing: this.wire.drawing(),
      stale: this.stale,
      autoRoute: this.autoRoute,
      placedCount: this.placedCount(),
      selected: sel ?? null,
      picked: sel
        ? selPart
          ? this.listFor(selPart.kind).items[selPart.index]
          : this.circuit.leds[sel.index]
        : undefined,
    });
  }
}

/** Smallest pad dimension of a part in sheet mm, which decides if a name fits */
function padMinOf(sh: ResistorShape): number {
  let m = Infinity;
  for (const l of sh.leads) {
    m = Math.min(m, l.width, Math.hypot(l.b.x - l.a.x, l.b.y - l.a.y));
  }
  return Number.isFinite(m) ? m : 0;
}

