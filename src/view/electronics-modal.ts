/**
 * Electronics editor: place LEDs, the battery and parts on the flat pattern, with copper routed live.
 * Manual mode routes on request (see autoRoute, replan). Coordinates are flat pattern mm.
 */
import {
  type Circuit,
  type FlatFace,
  type GapEdge,
  type Led,
  type TilePoly,
  type Vec2,
  flatFaces,
  flatPoints,
  dist2,
  gapForLed,
  gapGraph,
  ledOf,
  nearestGap,
  pointInFace,
  tilePolys,
  type Net,
  type PlacedPart,
  type Terminal,
} from "../model/electronics.js";
import {
  type Mirror,
  buildCopperCarrierExport,
  buildCopperSvgExport,
  frameMirrored,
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
import {
  GND_NET_ID,
  PWR_NET_ID,
  netColour,
  nextNetColour,
  withDefaultNets,
} from "../model/net-palette.js";
import { printScale } from "../model/print-scale.js";
import { DEFAULT_SHEET, type SheetSpec } from "../model/fold-strain.js";
import { netPlacement, placement } from "../model/parts.js";
import { type Footprint, padAt, padNamed, terminals } from "../model/footprint.js";
import { type Component, BAT_COIN_20, R_1206, SW_SPDT } from "../model/footprints.generated.js";
import { LIBRARY, footprintById } from "../model/library.js";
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
import { ERRORS } from "../model/wire-rules.js";
import { WireTool, type WireHost } from "./wire-tool.js";
// scene emitter for the ratsnest overlay, see draw()
import { sceneSvg, type SceneItem } from "./pcb-scene.js";
import type { FoldFile } from "../model/fold-file.js";
import { HOME, currentRoute, goToRoute, onRouteChange } from "./route.js";

/** Editor route, #/electronics. Back leaves it */
const ROUTE = "electronics";

const SVG_NS = "http://www.w3.org/2000/svg";
const MARGIN = 8; // mm, must match the SVG export

/**
 * What the next canvas click does. `wire` hands off to WireTool, `resistor` and `switch` are legacy
 * tools kept for old circuits, any other value is a Component.id.
 */
type Tool = "led" | "battery" | "wire" | "resistor" | "switch" | (string & {});

/** Where the next part goes: `gap` across a hinge (router picks sides), `free` on a tile where dropped */
type PlaceMode = "gap" | "free";

/** Last tap's pick: kind names the Circuit list, index points into it */
type Selection = { kind: "led" | PartKind; index: number };

/** Kinds placed in series on a rail, LEDs straddle a hinge */
type PartKind = "part" | "resistor" | "switch";

/** A selection known to be one of those. */
type PartSelection = { kind: PartKind; index: number };

/** A row under a net in the panel. Derived rows come from the bus router and are never stored */
interface NetRow {
  net: string;
  /** Display label, `R1 · 2` or `Battery +` */
  label: string;
  derived: boolean;
  part?: number;
  pad?: string;
}

/** Circuit field for each rail part kind, LEDs are handled separately */
const PART_FIELD = { part: "parts", resistor: "resistors", switch: "switches" } as const;

/** Rail part from any of the three lists */
type PlacedOnRail = { x: number; y: number; flip?: boolean };

/** Minimum pick target for a placed part, in sheet mm */
const PART_PICK_FLOOR_MM = 2;

/** Minimum selection ring radius in sheet mm, so tiny parts like LED_0603 get a visible ring */
const SELECT_RING_FLOOR_MM = 1.7;

/** LED packages a saved circuit may name. First is the default for LEDs with no component */
const LED_IDS = ["LED_1206", "LED_0603"] as const;

/** LED_IDS resolved against the library */
const LED_PARTS: Component[] = LED_IDS.flatMap((id) => LIBRARY.filter((c) => c.id === id));
const LED_BY_ID = new Map(LED_PARTS.map((c) => [c.id, c]));
/** Default LED when none is set, see LED_IDS */
const DEFAULT_LED = LED_PARTS[0]!;

/** Library part for a placed LED, default if the id is gone */
function ledPart(led: Led): Component {
  return LED_BY_ID.get(led.component ?? "") ?? DEFAULT_LED;
}

/** LED terminal pitch in mm from its footprint, used only where there is no routed copper */
function ledPitch(fp: Footprint): number {
  try {
    return Math.abs(padAt(padNamed(fp, "2")).x - padAt(padNamed(fp, "1")).x);
  } catch {
    return 0;
  }
}

/** Parts a fixed tool places, kept out of the palette. LEDs are ordinary palette parts */
const FIXED_PLACEMENT = new Set<Footprint>([BAT_COIN_20]);

/**
 * Palette shelves by part id, first match wins, so narrow rules go before wide ones.
 * The final catch-all should match nothing.
 */
const PART_GROUPS: { label: string; match: RegExp }[] = [
  { label: "LEDs", match: /^LED/ },
  { label: "Resistors", match: /^R_/ },
  { label: "Capacitors", match: /^CP?_/ },
  { label: "Inductors", match: /^L_/ },
  { label: "Crystals & oscillators", match: /^(Crystal|ECS_|Osc)/ },
  { label: "Diodes & transistors", match: /^(Diode|SOD|SOT|TO[-_]|Q_|Bridge)/ },
  { label: "Switches & buttons", match: /^(Switch|SW_|Button|Jumper|Potentiometer)/ },
  { label: "Microcontrollers & modules", match: /^(ESP32|ESP_WROOM|RaspberryPi|SeeedStudio|Module_|Microchip_)/ },
  { label: "Sensors", match: /^(Sensor_|ST_VL|Mic_MEMS)/ },
  { label: "Motor drivers", match: /^MotorDriver/ },
  { label: "Analog & logic ICs", match: /^(Amplifier|OpAmp|Comparator|LevelShifter|Multiplexer)/ },
  { label: "Headers & sockets", match: /^(PinHeader|PinSocket|Header)/ },
  { label: "Connectors & terminals", match: /^(Conn|TerminalBlock|MicroSD)/ },
  { label: "Power", match: /^(Battery|BAT_)|PWRJack/ },
  { label: "IC packages", match: /^(QFN|TQFP|TSOT|TSSOP|SOIC|SSOP|HSOP|HTSSOP|VFLGA|WSON|SMD_)/ },
  { label: "Not yet shelved", match: /^/ },
];

/** Catch-all shelf heading, expected to stay empty */
export const UNSHELVED = "Not yet shelved";

/** Shelf for a part id. Exported for tests */
export function shelfFor(id: string): string {
  return PART_GROUPS.find((g) => g.match.test(id))!.label;
}

/** Library parts split into placeable and blocked with a reason, using placement's rule */
const OFFERED: Component[] = [];
const BLOCKED: { component: Component; why: string }[] = [];
const PART_BY_ID = new Map<string, Component>();
/** Shelf for each offered part, set on admit */
const GROUP_OF = new Map<string, string>();

/** Sort parts onto shelves or the blocked list, idempotent by id, sorted after */
function admit(parts: readonly Component[]): void {
  const known = new Set([...PART_BY_ID.keys(), ...BLOCKED.map((b) => b.component.id)]);
  for (const c of parts) {
    if (FIXED_PLACEMENT.has(c.footprint) || known.has(c.id)) continue;
    known.add(c.id);
    const p = netPlacement(c.footprint);
    if (!p.placeable) {
      BLOCKED.push({ component: c, why: p.why });
      continue;
    }
    OFFERED.push(c);
    PART_BY_ID.set(c.id, c);
    GROUP_OF.set(c.id, shelfFor(c.id));
  }
  OFFERED.sort((a, b) => a.id.localeCompare(b.id));
  BLOCKED.sort((a, b) => a.component.id.localeCompare(b.component.id));
}

admit(LIBRARY);

/** Library is loaded statically, kept as a resolved promise for callers that await it */
function loadRestOfLibrary(): Promise<void> {
  return Promise.resolve();
}

/** Max blocked parts listed for a search, the rest are counted */
const BLOCKED_SHOWN = 12;

/** Picker label: id first since notes repeat across parts, then the note */
function partLabel(c: Component): string {
  return c.note ? `${c.id} · ${c.note}` : c.id;
}

/** Picker count line: how many parts are on offer */
function paletteCount(searching: boolean, shown: number, blocked: number): string {
  if (!searching) {
    const all = `${OFFERED.length} parts`;
    return blocked === 0 ? all : `${all} · ${BLOCKED.length} with no terminal to wire`;
  }
  const found = `${shown} match`;
  return blocked === 0 ? found : `${found} · ${blocked} with no terminal to wire`;
}

/** True if every term of the query is in the part's id or note */
function matches(c: Component, terms: string[]): boolean {
  const hay = `${c.id} ${c.note}`.toLowerCase();
  return terms.every((t) => hay.includes(t));
}

/** Copper view: separate strips, or a carrier frame holding every trace on thin tabs */
type ViewMode = "strips" | "carrier";

/** View fraction a pad must reach before its pin name shows, later than designators */
const PAD_LABEL_VIEW_FRACTION = 0.035;

/** Assumed canvas width in px when the element cannot report one (headless DOM) */
const CANVAS_PX = 900;

/** Screen px per rendered mm for partSvg's text floor; 18 is where glyphs become legible */
const PX_PER_RENDERED_MM = 18;

export class ElectronicsModal {
  private readonly overlay: HTMLElement;
  private readonly trigger: HTMLButtonElement;
  private readonly svg: SVGSVGElement;
  private readonly statusEl: HTMLElement;
  private readonly toolButtons = new Map<Tool, HTMLButtonElement>();
  /** Hand-drawn copper. Inert unless the wire tool is armed, every handler returns false */
  private readonly wire: WireTool;
  private readonly viewButtons = new Map<ViewMode, HTMLButtonElement>();
  /** Route segment buttons, keyed by the autoRoute value they set */
  private readonly autoButtons = new Map<boolean, HTMLButtonElement>();
  private routeBtn!: HTMLButtonElement;
  /** Replan copper on every edit. Off, edits leave copper as is. View state, kept out of the Circuit */
  private autoRoute = true;
  /** Circuit edited since the copper on screen was planned */
  private stale = false;
  private readonly placeButtons = new Map<PlaceMode, HTMLButtonElement>();
  private readonly mirrorButtons = new Map<keyof Mirror, HTMLButtonElement>();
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
  private circuit: Circuit = withDefaultNets({ leds: [], battery: null });
  private routed: RoutedCircuit = EMPTY_ROUTE;

  // pan/zoom: contentBox() is the pattern box in sheet mm, view the visible window into it
  private view = { x: 0, y: 0, w: 1, h: 1 };
  private pan: { x: number; y: number; moved: number } | null = null;
  /** Free part being dragged: index, grab start, cursor position */
  private partDrag: { index: number; from: Vec2; at: Vec2 } | null = null;
  /** Zoom step the parts were last painted at (see zoomStep) */
  private drawnZoomStep = NaN;

  private editHandler: (circuit: Circuit) => void = () => {};

  constructor() {
    this.trigger = document.createElement("button");
    this.trigger.type = "button";
    this.trigger.className = "sim-trigger";
    this.trigger.textContent = "Electronics";
    this.trigger.disabled = true;
    // navigates to the editor route
    this.trigger.className = "sim-trigger el-nav";
    this.trigger.addEventListener("click", () => this.open());

    // a main region reached by a route, so no role="dialog"
    this.overlay = document.createElement("div");
    this.overlay.className = "el-page";
    this.overlay.hidden = true;
    this.overlay.innerHTML = `
      <div class="el-page-inner" role="region" aria-label="Electronics editor">
        <header class="el-page-header">
          <button type="button" class="el-back sim-modal-close" aria-label="Back to the model">← Model</button>
          <span class="el-page-title">Electronics</span>
        </header>
        <div class="el-body">
          <div class="el-toolbar">
            <div class="el-toolbar-row">
              <span class="el-group">
                <span class="el-group-label">Place</span>
                <span class="el-seg">
                  <button type="button" class="el-tool" data-tool="battery" title="Place the battery — click a tile">Battery</button>
                  <button type="button" class="el-tool" data-tool="wire" title="Draw copper by hand — tap to lay a vertex, tap the last one (or Enter) to finish, Backspace to take one back, X+tap to drop one, Delete to remove the selected wire">Wire</button>
                </span>
              </span>
              <span class="el-group el-parts">
                <label class="el-group-label el-part-label" for="el-part">Part</label>
                <span class="el-part-picker">
                  <span class="el-part-fields">
                    <input type="search" id="el-part-search" class="el-part-search" placeholder="Search by name or package" aria-label="Search the component library" autocomplete="off">
                    <span class="el-part-menu-wrap">
                      <button type="button" class="el-part-trigger" aria-haspopup="listbox" aria-expanded="false" title="Pick a library part, then click either rail to place it. The copper is broken there, so the tape does not short the part out"></button>
                      <div class="el-part-menu" role="listbox" aria-label="Component library" hidden></div>
                      <select id="el-part" class="el-part" aria-hidden="true" tabindex="-1" title="Pick a library part, then click either rail to place it. The copper is broken there, so the tape does not short the part out"></select>
                    </span>
                  </span>
                  <span class="el-part-count" aria-live="polite"></span>
                </span>
              </span>
            </div>
            <div class="el-toolbar-row">
              <span class="el-group el-place-modes">
                <span class="el-group-label">Seat</span>
                <span class="el-seg">
                  <button type="button" class="el-place" data-place="gap" title="Across a fold: the component bridges the hinge between two tiles, a pad on each side">Across a fold</button>
                  <button type="button" class="el-place" data-place="free" title="On a tile: the component stands where you put it, and its pads are wired by nets or by hand-drawn copper">On a tile</button>
                </span>
              </span>
              <span class="el-group el-view-modes">
                <span class="el-group-label">Copper</span>
                <span class="el-seg">
                  <button type="button" class="el-view" data-view="traces" title="Show the copper as separate strips">Strips</button>
                  <button type="button" class="el-view" data-view="carrier" title="Show the copper as one carrier frame holding every trace in place">Carrier</button>
                </span>
              </span>
              <span class="el-group el-route-modes">
                <span class="el-group-label">Route</span>
                <span class="el-seg">
                  <button type="button" class="el-auto" data-auto="on" title="Re-plan the copper on every edit, as it has always been">Auto</button>
                  <button type="button" class="el-auto" data-auto="off" title="Leave the copper alone while you place and move things. The canvas keeps showing the last plan until you press Route">Manual</button>
                </span>
                <button type="button" class="el-route" title="Re-plan the copper now">Route</button>
              </span>
              <span class="el-group el-mirror-modes">
                <span class="el-group-label">Mirror</span>
                <span class="el-seg">
                  <button type="button" class="el-mirror" data-axis="x" title="Mirror the cut left-right — for cutting through the backing or laying the tape adhesive side up" aria-pressed="false">⇄ Left-right</button>
                  <button type="button" class="el-mirror" data-axis="y" title="Mirror the cut top-bottom" aria-pressed="false">⇅ Top-bottom</button>
                </span>
              </span>
              <span class="el-group">
                <span class="el-group-label">Export</span>
                <span class="el-seg">
                  <button type="button" class="el-export" title="Download the copper as separate strips to cut">Strips SVG</button>
                  <button type="button" class="el-export-carrier" title="Download one carrier frame holding every trace in place: align it, stick the traces down, snip the tabs">Carrier SVG</button>
                </span>
              </span>
              <span class="el-group el-view-group">
                <span class="el-group-label">Zoom</span>
                <span class="el-seg">
                  <button type="button" class="el-zoom-out" title="Zoom out" aria-label="Zoom out">−</button>
                  <button type="button" class="el-zoom-in" title="Zoom in" aria-label="Zoom in">+</button>
                  <button type="button" class="el-fit" title="Fit to screen">Fit</button>
                </span>
              </span>
              <span class="el-group el-group-end">
                <button type="button" class="el-clear" title="Remove all LEDs, the battery and routes">Clear all</button>
              </span>
            </div>
          </div>
          <div class="el-workspace">
            <aside class="el-side" aria-label="Nets and pads">
              <div class="el-side-sect">
                <div class="el-side-head">
                  <span class="el-side-title">Nets</span>
                  <span class="el-side-tally" aria-live="polite"></span>
                  <button type="button" class="el-net-add" aria-label="New net" title="Declare a net. Names are yours — PWR, GND, SDA — and a pad is wired by putting it on one">+</button>
                </div>
                <input type="text" class="el-net-new" placeholder="New net name" aria-label="New net name" autocomplete="off">
                <div class="el-net-list" role="tree" aria-label="Declared nets"></div>
              </div>
              <div class="el-side-sect el-placed" hidden>
                <div class="el-side-head">
                  <span class="el-side-title">Parts</span>
                  <span class="el-side-tally el-placed-tally" aria-live="polite"></span>
                </div>
                <div class="el-placed-list" role="list"></div>
              </div>
              <div class="el-side-sect el-pads" hidden>
                <div class="el-side-head">
                  <span class="el-side-title el-pad-part"></span>
                </div>
                <div class="el-pad-list"></div>
              </div>
            </aside>
            <div class="el-canvas-wrap">
              <svg class="el-svg" xmlns="${SVG_NS}" aria-label="Electronics flat-pattern canvas"></svg>
            </div>
          </div>
          <div class="el-footer-row">
            <p class="el-legend">
              <span class="el-key"><i class="el-swatch el-key-pwr"></i>PWR tape</span>
              <span class="el-key"><i class="el-swatch el-key-gnd"></i>GND tape</span>
              <span class="el-key"><i class="el-swatch el-key-batt"></i>Battery</span>
              <span class="el-key"><i class="el-swatch" style="background:${SVGPCB_COLOURS.mask}"></i>Part pad — drawn, not cut</span>
              <span class="el-key"><i class="el-swatch" style="background:${SVGPCB_COLOURS.componentLabel}"></i>Part label (R1)</span>
              <span class="el-key"><i class="el-swatch el-swatch-ring el-key-led"></i>LED the copper never reached</span>
            </p>
            <span class="sim-status el-status"></span>
          </div>
        </div>
      </div>
    `;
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
    this.overlay.querySelector(".el-export")!.addEventListener("click", () => this.exportCopper());
    this.overlay.querySelector(".el-export-carrier")!.addEventListener("click", () => this.exportCarrier());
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
    this.routeBtn.addEventListener("click", () => this.routeNow());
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
    this.overlay.querySelector(".el-zoom-in")!.addEventListener("click", () => this.zoomBy(1.25));
    this.overlay.querySelector(".el-zoom-out")!.addEventListener("click", () => this.zoomBy(0.8));
    this.overlay.querySelector(".el-fit")!.addEventListener("click", () => this.fitView());
    this.overlay.querySelector(".el-back")!.addEventListener("click", () => this.goBack());
    // Pointer = pan (drag) or place (tap). Wheel = zoom toward the cursor.
    this.svg.addEventListener("pointerdown", (e) => this.onPointerDown(e));
    this.svg.addEventListener("pointermove", (e) => this.onPointerMove(e));
    this.svg.addEventListener("pointerup", (e) => this.onPointerUp(e));
    this.svg.addEventListener("pointercancel", () => (this.pan = null));
    this.svg.addEventListener("wheel", (e) => this.onWheel(e), { passive: false });
    // X is a held modifier for the wire tool, so keyup matters too
    document.addEventListener("keyup", (e) => {
      if (!this.overlay.hidden) this.wire.onKey(e);
    });
    document.addEventListener("keydown", (e) => {
      if (this.overlay.hidden) return;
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
    // load the rest of the library on open and refill the picker, held so tests can await it
    this.libraryReady = loadRestOfLibrary().then(() => this.fillPalette());
    this.emit(); // ask the controller for a fresh plan now that we're showing
  }

  /** Hide the editor, show the model page */
  private hide(): void {
    this.overlay.hidden = true;
    document.body?.classList.remove("is-electronics");
    this.trigger.classList.remove("is-active");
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
  onEdit(handler: (circuit: Circuit) => void): void {
    this.editHandler = handler;
  }

  /** Set the flat pattern to lay out on, clears the circuit if it changed */
  setPattern(fold: FoldFile | null): void {
    if (fold === this.fold) return;
    this.fold = fold;
    this.rebuildGeometry();
    // seed PWR and GND. withDefaultNets only seeds circuits that never declared a net
    this.circuit = withDefaultNets({ leds: [], battery: null });
    // drop the old pattern's copper, the new circuit is empty
    this.routed = EMPTY_ROUTE;
    this.stale = false;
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

  /** Rebuild drawn and clickable geometry from the pattern and gap */
  private rebuildGeometry(): void {
    const fold = this.fold;
    this.faces = fold ? flatFaces(fold) : [];
    this.tiles = fold ? tilePolys(fold, this.faces, this.tileGap) : [];
    this.gaps = fold ? gapGraph(fold, this.faces, this.tileGap).gaps : [];
    this.points = fold ? flatPoints(fold) : [];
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
  close(): void {
    this.goBack();
  }

  // ---- editing -------------------------------------------------------------

  /** Switch copper view (strips or carrier) */
  private selectView(mode: ViewMode): void {
    this.viewMode = mode;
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

  private selectTool(tool: Tool): void {
    // Arming anything is the end of browsing the library, whichever control did it.
    if (this.menuOpen) this.setMenuOpen(false);
    this.tool = tool;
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
    this.partTrigger.textContent = armed ? partLabel(armed) : "Pick a part…";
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
        row.setAttribute("role", "option");
        const isArmed = c === armed;
        row.setAttribute("aria-selected", isArmed ? "true" : "false");
        row.classList.toggle("is-armed", isArmed);
        row.addEventListener("click", () => this.chooseFromMenu(c.id));
        body.appendChild(row);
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
    this.circuit = { leds: [], battery: null, nets: this.nets(), terminals: [] };
    this.select(null);
    this.syncButtons();
    // Clear always replans, even with Auto off. Forced inside emit
    this.emit(true);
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
  }

  /** Set the selection and how it was made. All writes go here so the picked flag never goes stale */
  private select(sel: Selection | null, how: "picked" | "placed" = "placed"): void {
    this.selected = sel;
    this.selectedByPick = how === "picked" && sel !== null;
  }

  private onCanvasClick(e: MouseEvent): void {
    const flat = this.clientToFlat(e);
    if (!flat) return;
    // tap on a placed part picks it up whatever tool is armed, so it can be turned. Delete removes it
    const onPart = this.partAt(flat);
    if (onPart) {
      this.select(onPart, "picked");
      // pad panel follows the selection
      this.renderSide();
      this.render();
      return;
    }
    // tapping away from a picked part only deselects. Placed selections do not swallow taps
    if (this.selectedByPick) {
      this.select(null);
      this.renderSide();
      this.render();
      return;
    }
    const part = this.activePart();
    if (part) {
      // near a rail the part is stored as a point and snapped to the nearest run at plan time.
      // Away from rails it stands free on the sheet, wired by nets or drawn copper.
      const placed = this.circuit.parts ?? [];
      // gap mode: stand the part on the hinge, turned to cross it, stored as free with that angle
      if (this.placeMode === "gap") {
        const hit = nearestGap(this.gaps, flat);
        if (!hit || hit.dist > this.pickRadius()) return;
        const [p, q] = hit.gap.ends;
        // perpendicular to the hinge so a pad lands on each tile
        const rot = ((Math.atan2(q.x - p.x, -(q.y - p.y)) * 180) / Math.PI + 360) % 360;
        const mid = { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 };
        this.circuit = {
          ...this.circuit,
          parts: [...placed, { component: part.id, x: mid.x, y: mid.y, free: true, rot }],
        };
        this.select({ kind: "part", index: placed.length });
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
      this.circuit = { ...this.circuit, parts: [...placed, seat] };
      this.select({ kind: "part", index: placed.length });
      this.emit();
      return;
    }
    if (this.tool === "resistor" || this.tool === "switch") {
      // store the click as a point and snap at plan time, since runs move when the circuit does
      const near = this.nearestOnRail(flat);
      if (!near || near.dist > this.pickRadius()) return;
      const key = this.tool === "switch" ? "switches" : "resistors";
      const existing = (this.tool === "switch" ? this.circuit.switches : this.circuit.resistors) ?? [];
      this.circuit = { ...this.circuit, [key]: [...existing, { x: near.point.x, y: near.point.y }] };
      this.select({ kind: this.tool === "switch" ? "switch" : "resistor", index: existing.length });
      this.emit();
      return;
    }
    if (this.tool === "battery") {
      // toggle the battery on the clicked face
      const face = pointInFace(this.faces, flat);
      if (face < 0) return;
      this.circuit = {
        ...this.circuit,
        battery: this.circuit.battery?.face === face ? null : { face },
      };
    } else if (this.placeMode === "free") {
      // LED on a tile is a plain free part with no Led entry. Its pads default to PWR and GND,
      // changeable from the pads panel.
      const id = DEFAULT_LED.id;
      if (pointInFace(this.faces, flat) < 0) {
        this.select(null);
        this.renderSide();
        this.render();
        return;
      }
      const placed = this.circuit.parts ?? [];
      this.circuit = {
        ...this.circuit,
        parts: [...placed, { component: id, x: flat.x, y: flat.y, free: true }],
        // new parts arrive unwired, LEDs included
        terminals: this.netTerminals(),
      };
      this.select({ kind: "part", index: placed.length });
    } else {
      // LEDs straddle a gap: snap the click to the nearest hinge between two tiles.
      const hit = nearestGap(this.gaps, flat);
      if (!hit || hit.dist > this.pickRadius()) {
        this.select(null); // a tap on bare cloth clears the selection
        this.renderSide();
        this.render();
        return;
      }
      const seat = ledOf(hit.gap.faceA, hit.gap.faceB);
      const led = this.newLed(seat.a, seat.b);
      const at = this.circuit.leds.findIndex((l) => l.a === led.a && l.b === led.b);
      if (at >= 0) {
        // tapping an existing LED selects it so it can be rotated or removed
        this.select({ kind: "led", index: at }, "picked");
        this.renderSide();
        this.render();
        return;
      }
      this.circuit = { ...this.circuit, leds: [...this.circuit.leds, led] };
      this.select({ kind: "led", index: this.circuit.leds.length - 1 });
    }
    this.emit();
  }

  /** Router positions for placed library parts, defaults to empty for older plans */
  private routedParts(): { component: string; a: Vec2; b: Vec2; flip?: boolean; source?: number }[] {
    return [...(this.routed.parts ?? []), ...this.freeParts()];
  }

  /**
   * Free parts with a/b endpoints made from drop point and rotation, partFit.gap long.
   * The router skips free parts, so without this they would not be drawn.
   */
  private freeParts(): { component: string; a: Vec2; b: Vec2; flip?: boolean; source?: number }[] {
    const out: { component: string; a: Vec2; b: Vec2; flip?: boolean; source?: number }[] = [];
    (this.circuit.parts ?? []).forEach((p, source) => {
      if (!p.free) return;
      const fp = footprintById(p.component);
      if (!fp) return; // part missing from the library, skip it
      // span from the router's freeSpan, which carries the inline flip rule
      const { a, b } = freeSpan(p, fp, this.tapeW(), this.tapeMm());
      out.push({
        component: p.component,
        a, b,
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
        this.circuit = next;
        this.emit();
      },
      context: () => this.wireContext(),
      live: () => this.liveLayer(),
      routed: () => this.routed,
    };
  }

  /** Faces, gaps and tape width that wire ends resolve against, same as the router */
  private wireContext(): WireContext {
    return { faces: this.faces, gaps: this.gaps, circuit: this.circuit, tapeW: this.tapeW() };
  }

  /**
   * Routed plus hand-drawn copper, for every export.
   * planRoutes does not read circuit.wires, so the router still ignores drawn copper.
   */
  private allTraces(): Trace2D[] {
    return [...this.routed.traces, ...manualTraces(this.wireContext())];
  }

  /** Drawn wires the strips file drops because their net is neither pwr nor gnd, for the status line */
  private unlayeredWires(): number {
    return manualTraces(this.wireContext())
      .filter((t) => t.net !== "pwr" && t.net !== "gnd").length;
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
    // count panel rows, so router-wired battery and LEDs show up, see derivedRows
    const wired = this.panelRows();
    this.netTally.textContent = String(nets.length);
    this.netTally.title = `${nets.length} net${nets.length === 1 ? "" : "s"} declared`;
    if (nets.length === 0) {
      // empty-state message
      const empty = document.createElement("p");
      empty.className = "el-side-empty";
      empty.textContent = "No nets yet — name one above to declare it.";
      this.netList.appendChild(empty);
      this.renderSide();
      return;
    }
    nets.forEach((net, i) => {
      const on = wired.filter((t) => t.net === net.id);
      const open = this.openNets.has(net.id);
      const colour = netColour(net, i);

      const row = document.createElement("div");
      row.className = "el-net";
      row.setAttribute("role", "treeitem");
      row.setAttribute("aria-expanded", open ? "true" : "false");

      // disabled when empty so the rows stay aligned
      const twist = document.createElement("button");
      twist.type = "button";
      twist.className = "el-net-twist";
      twist.textContent = on.length === 0 ? "·" : open ? "▾" : "▸";
      twist.disabled = on.length === 0;
      twist.setAttribute(
        "aria-label",
        on.length === 0 ? `${net.name} has no pads` : open ? `Collapse ${net.name}` : `Expand ${net.name}`,
      );
      twist.title = on.length === 0
        ? "No pads on this net yet"
        : open ? "Hide this net's pads" : "Show this net's pads";
      twist.addEventListener("click", () => this.toggleNetOpen(net.id));

      // native colour input
      const swatch = document.createElement("input");
      swatch.type = "color";
      swatch.className = "el-net-colour";
      swatch.value = colour;
      swatch.dataset.net = net.id;
      swatch.title = `Colour for ${net.name}`;
      swatch.setAttribute("aria-label", `Colour for net ${net.name}`);
      swatch.addEventListener("change", () => this.recolourNet(net.id, swatch.value));

      // editable name for inline rename
      const name = document.createElement("input");
      name.type = "text";
      name.className = "el-net-name";
      name.value = net.name;
      name.dataset.net = net.id;
      name.setAttribute("aria-label", `Net name: ${net.name}`);
      name.addEventListener("change", () => this.renameNet(net.id, name.value));

      const tally = document.createElement("span");
      tally.className = "el-net-count";
      tally.textContent = String(on.length);
      tally.title = `${on.length} pad${on.length === 1 ? "" : "s"} on this net`;

      // show where the router could not finish this net, from planNets' stranded list
      const short = this.strandedOn(net.id);

      const del = document.createElement("button");
      del.type = "button";
      del.className = "el-net-del";
      del.textContent = "×";
      del.title = `Delete the net ${net.name}, and unwire its pads`;
      del.addEventListener("click", () => this.deleteNet(net.id));

      row.appendChild(twist);
      row.appendChild(swatch);
      row.appendChild(name);
      row.appendChild(tally);
      if (short) row.appendChild(short);
      row.appendChild(del);
      this.netList.appendChild(row);

      if (open && on.length) this.netList.appendChild(this.netChildren(on, colour));
    });
    this.renderSide();
  }

  /** A net's pads as child rows, labelled by designator and pad like `R1 · 2` */
  private netChildren(on: NetRow[], colour: string): HTMLElement {
    const kids = document.createElement("div");
    kids.className = "el-net-kids";
    kids.setAttribute("role", "group");
    for (const t of on) {
      const kid = document.createElement("div");
      kid.className = t.derived ? "el-net-kid is-derived" : "el-net-kid";
      kid.setAttribute("role", "treeitem");
      const dot = document.createElement("i");
      dot.className = "el-net-kid-dot";
      dot.setAttribute("style", `background:${colour}`);
      const label = document.createElement("span");
      label.className = "el-net-kid-name";
      label.textContent = t.label;
      kid.appendChild(dot);
      kid.appendChild(label);
      if (t.derived) {
        // router-wired row, no control since a removal would just come back on replan
        label.title = `${t.label} — wired by the router, not by hand`;
        const note = document.createElement("span");
        note.className = "el-net-kid-note";
        note.textContent = "router";
        kid.appendChild(note);
      } else {
        label.title = `Pad ${t.pad} of ${t.label.split(" · ")[0]}`;
        const off = document.createElement("button");
        off.type = "button";
        off.className = "el-net-kid-off";
        off.textContent = "×";
        off.title = `Take ${t.label} off this net`;
        off.setAttribute("aria-label", `Unwire ${t.label} from this net`);
        off.addEventListener("click", () => this.assignPad(t.part!, t.pad!, ""));
        kid.appendChild(off);
      }
      kids.appendChild(kid);
    }
    return kids;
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
    this.circuit = {
      ...this.circuit,
      nets: this.nets().map((n) => (n.id === id ? { ...n, color: colour } : n)),
    };
    this.emit();
  }

  /**
   * Selected part's pads with their nets. Hidden for LEDs and legacy parts.
   * Names come from terminals(fp), so mounting pegs are not offered.
   */
  /** Render the parts list and the selected part's pads */
  private renderSide(): void {
    this.renderParts();
    this.renderPads();
  }

  /**
   * One row per placed library part, with how many of its terminals are on a net.
   * No delete here, removal goes through removeSelected and reindexTerminals.
   */
  private renderParts(): void {
    this.partList.innerHTML = "";
    const parts = this.circuit.parts ?? [];
    if (parts.length === 0) {
      this.partsGroup.hidden = true;
      return;
    }
    this.partsGroup.hidden = false;
    this.partsTally.textContent = String(parts.length);
    this.partsTally.title = `${parts.length} part${parts.length === 1 ? "" : "s"} placed`;
    const tags = designators(parts);
    const sel = this.partSelection();
    parts.forEach((part, i) => {
      const comp = PART_BY_ID.get(part.component);
      const pads = comp ? terminals(comp.footprint).length : 0;
      const on = this.netTerminals().filter((t) => t.part === i).length;

      const row = document.createElement("button");
      row.type = "button";
      // el-placed so it does not collide with the palette's .el-part-row
      row.className = "el-placed-row";
      row.setAttribute("role", "listitem");
      row.dataset.part = String(i);
      // row and canvas selection stay in sync both ways
      const active = sel?.kind === "part" && sel.index === i;
      row.classList.toggle("is-active", active);
      row.setAttribute("aria-pressed", active ? "true" : "false");

      const tag = document.createElement("span");
      tag.className = "el-placed-tag";
      tag.textContent = tags[i] ?? `part ${i + 1}`;

      const note = document.createElement("span");
      note.className = "el-placed-note";
      note.textContent = comp ? comp.note || comp.id : part.component;

      const count = document.createElement("span");
      count.className = "el-placed-wired";
      count.textContent = `${on}/${pads}`;
      count.title = `${on} of ${pads} pad${pads === 1 ? "" : "s"} on a net`;
      // flag parts with nothing wired
      count.classList.toggle("is-unassigned", pads > 0 && on === 0);

      row.title = `${tags[i] ?? `part ${i + 1}`} — ${comp?.note || part.component}`;
      row.addEventListener("click", () => this.selectPart(i));
      row.appendChild(tag);
      row.appendChild(note);
      row.appendChild(count);
      this.partList.appendChild(row);
    });
  }

  /** Select a placed part from the list, same as a canvas click */
  private selectPart(index: number): void {
    if (!(this.circuit.parts ?? [])[index]) return;
    this.select({ kind: "part", index }, "picked");
    this.renderSide();
    this.render();
  }

  private renderPads(): void {
    this.padList.innerHTML = "";
    const sel = this.partSelection();
    const part = sel?.kind === "part" ? (this.circuit.parts ?? [])[sel.index] : undefined;
    const comp = part ? PART_BY_ID.get(part.component) : undefined;
    if (!sel || !part || !comp) {
      this.padsGroup.hidden = true;
      return;
    }
    this.padsGroup.hidden = false;
    this.padPart.textContent = `${comp.id} pads`;
    for (const [padName] of terminals(comp.footprint)) {
      const row = document.createElement("label");
      row.className = "el-pad";
      const tag = document.createElement("span");
      tag.className = "el-pad-name";
      tag.textContent = padName;
      const pick = document.createElement("select");
      pick.className = "el-pad-net";
      pick.dataset.pad = padName;
      const none = document.createElement("option");
      none.value = "";
      none.textContent = "—";
      pick.appendChild(none);
      for (const net of this.nets()) {
        const opt = document.createElement("option");
        opt.value = net.id;
        opt.textContent = net.name;
        pick.appendChild(opt);
      }
      const on = this.padNet(sel.index, padName);
      pick.value = on;
      // flag unassigned pads
      row.classList.toggle("is-unassigned", on === "");
      pick.addEventListener("change", () => this.assignPad(sel.index, padName, pick.value));
      row.appendChild(tag);
      row.appendChild(pick);
      this.padList.appendChild(row);
    }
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
    const ids = new Set(this.nets().map((n) => n.id));
    let n = 1;
    while (ids.has(`n${n}`)) n++;
    // pick the colour on creation since it is saved with the circuit
    const colour = nextNetColour(this.nets().map((x, i) => netColour(x, i)));
    this.circuit = { ...this.circuit, nets: [...this.nets(), { id: `n${n}`, name, color: colour }] };
    this.netNew.value = "";
    this.emit();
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
    this.circuit = {
      ...this.circuit,
      nets: this.nets().map((n) => (n.id === id ? { ...n, name } : n)),
    };
    this.emit();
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
    this.circuit = {
      ...this.circuit,
      nets: this.nets().filter((n) => n.id !== id),
      terminals: this.netTerminals().filter((t) => t.net !== id),
    };
    this.emit();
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
    const rest = this.netTerminals().filter((t) => !(t.part === part && t.pad === pad));
    this.circuit = {
      ...this.circuit,
      terminals: net ? [...rest, { part, pad, net }] : rest,
    };
    this.emit();
  }

  /** After deleting part `removed`, drop its terminals and shift higher indices down by one */
  private reindexTerminals(removed: number): void {
    const kept = this.netTerminals()
      .filter((t) => t.part !== removed)
      .map((t) => (t.part > removed ? { ...t, part: t.part - 1 } : t));
    if (kept.length !== this.netTerminals().length || kept.some((t, i) => t !== this.netTerminals()[i])) {
      this.circuit = { ...this.circuit, terminals: kept };
    }
  }

  /** New parts start with no nets on their pads, LEDs included. Placing and wiring are separate steps */

  /**
   * Battery and hinge LED membership of PWR and GND, derived from this.routed each render and never stored.
   * LED polarity is a routing output. Unreached copper gets no row.
   */
  private derivedRows(): NetRow[] {
    const have = new Set(this.nets().map((n) => n.id));
    if (!have.has(PWR_NET_ID) || !have.has(GND_NET_ID)) return [];
    if (!this.routed.traces.length) return []; // nothing has been routed; claim nothing
    const rows: NetRow[] = [];
    if (this.circuit.battery) {
      rows.push({ net: PWR_NET_ID, label: "Battery +", derived: true });
      rows.push({ net: GND_NET_ID, label: "Battery −", derived: true });
    }
    this.circuit.leds.forEach((_led, i) => {
      if (this.routed.unreachable.includes(i)) return;
      const pads = this.routed.pads[i];
      if (!pads || (isZero(pads.pwr) && isZero(pads.gnd))) return;
      rows.push({ net: PWR_NET_ID, label: `LED ${i + 1} +`, derived: true });
      rows.push({ net: GND_NET_ID, label: `LED ${i + 1} −`, derived: true });
    });
    return rows;
  }

  /** All net rows, wired and derived. Kept out of netTerminals so derived rows never get stored */
  private panelRows(): NetRow[] {
    const tags = designators(this.circuit.parts ?? []);
    const stored = this.netTerminals().map((t) => ({
      net: t.net,
      label: `${tags[t.part] ?? `part ${t.part}`} · ${t.pad}`,
      derived: false,
      part: t.part,
      pad: t.pad,
    }));
    return [...stored, ...this.derivedRows()];
  }

  /** Count marker for a net the router could not finish, or null */
  private strandedOn(netId: string): HTMLElement | null {
    const routed = (this.routed.nets ?? []).find((n) => n.id === netId);
    if (!routed || !routed.stranded.length) return null;
    const warn = document.createElement("span");
    warn.className = "el-net-short";
    warn.textContent = String(routed.stranded.length);
    warn.title = routed.why ?? `${routed.stranded.length} terminals could not be reached`;
    warn.setAttribute("aria-label", warn.title);
    return warn;
  }

  /** Netlist faults from resolveNetlist (via planRoutes netFaults) as one sentence */
  private netlistTrouble(): string {
    // an empty net is not a fault, only a net with one pad. Seeded PWR and GND start empty
    const wired = new Set(this.netTerminals().map((t) => t.net));
    const faults = (this.routed.netFaults ?? []).filter(
      (f) => !(f.kind === "single-terminal-net" && f.net != null && !wired.has(f.net)),
    );
    const stranded = (this.routed.nets ?? []).reduce((a, n) => a + n.stranded.length, 0);
    const parts: string[] = [];
    if (faults.length) {
      parts.push(
        `${faults.length} netlist fault${faults.length === 1 ? "" : "s"}: ${faults[0]!.why}`,
      );
    }
    if (stranded) {
      parts.push(
        `${stranded} terminal${stranded === 1 ? "" : "s"} could not be reached without crossing another net`,
      );
    }
    return parts.length ? ` · ${parts.join(" · ")}` : "";
  }

  /** Net a pad is on, "" if unassigned */
  private padNet(part: number, pad: string): string {
    return this.netTerminals().find((t) => t.part === part && t.pad === pad)?.net ?? "";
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

  /** Download routed and drawn copper as a cutting file, at preview width */
  private exportCopper(): void {
    const traces = this.allTraces();
    // drawn wires alone are enough to export
    if (!this.fold || !traces.length) {
      this.statusEl.textContent = "Nothing to export — place a battery and at least one LED, or draw a wire";
      return;
    }
    const out = buildCopperSvgExport(
      this.fold, traces, this.tapeW(), "kiri", this.routed.pads, this.mirror, this.sheetMm, this.routed.resistors, this.routed.switches, this.routedParts(),
    );
    this.download(out.filename, out.svg);
    const { pwr, gnd } = out.counts;
    const w = Math.round(out.widthMm * 100) / 100;
    let msg =
      `Exported ${out.filename} — ${pwr} PWR strip${pwr === 1 ? "" : "s"}, ` +
      `${gnd} GND strip${gnd === 1 ? "" : "s"}, ${w}mm wide${this.mirrorNote()}`;
    // strip width follows the pattern, which need not be at physical scale
    if (out.tooNarrow) msg += " — too narrow to cut; scale the pattern up before cutting";
    // warn about drawn wires the strips file left out, see unlayeredWires
    const missed = this.unlayeredWires();
    if (missed > 0) {
      msg +=
        ` — warning: ${missed} drawn wire${missed === 1 ? " is" : "s are"} not in this file;` +
        ` the strips file cuts PWR and GND only, so draw a wire from a battery terminal to put it on a rail` +
        ` (the carrier file carries them all)`;
    }
    this.statusEl.textContent = msg;
  }

  /** Swap which pad is + on the selected LED and pin it, so the router cannot flip it back */
  private rotateSelected(): void {
    const sel = this.selected;
    const part = this.partSelection();
    if (part) {
      // free parts rotate a quarter turn with R, seated parts flip on their run
      const free = part.kind === "part" ? (this.circuit.parts ?? [])[part.index] : undefined;
      if (free?.free) {
        this.circuit = {
          ...this.circuit,
          parts: (this.circuit.parts ?? []).map((p, i) =>
            i === part.index ? { ...p, rot: (((p.rot ?? 0) + 90) % 360 + 360) % 360 } : p),
        };
        this.emit();
        return;
      }
      this.turnPartRound(part);
      return;
    }
    const led = sel ? this.circuit.leds[sel.index] : undefined;
    if (!led || !sel) {
      this.statusEl.textContent = "Select a component first, then press R to turn it round";
      return;
    }
    // R cycles: router's choice, turned round, back to router's choice. A pinned LED can force a
    // PWR/GND crossing, so the decision must be returnable.
    const next: boolean | undefined =
      led.flip === undefined ? !this.plannedFlip(sel.index) : undefined;
    this.circuit = {
      ...this.circuit,
      leds: this.circuit.leds.map((l, i) => {
        if (i !== sel.index) return l;
        const { flip: _drop, ...rest } = l;
        return next === undefined ? rest : { ...rest, flip: next };
      }),
    };
    this.emit();
  }

  /**
   * Turn the selected part round: switch idle side, or terminal order for inline parts.
   * Cycles router's choice, flipped, back to router's choice, like an LED.
   */
  private turnPartRound(sel: PartSelection): void {
    const { field, items } = this.listFor(sel.kind);
    const item = items[sel.index];
    if (!item) {
      this.statusEl.textContent = "Select a component first, then press R to turn it round";
      return;
    }
    const next: boolean | undefined = item.flip === undefined ? !this.plannedPartFlip(sel) : undefined;
    this.circuit = {
      ...this.circuit,
      [field]: items.map((q, i) => {
        if (i !== sel.index) return q;
        const { flip: _drop, ...rest } = q;
        return next === undefined ? rest : { ...rest, flip: next };
      }),
    };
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
      this.circuit = { ...this.circuit, leds: this.circuit.leds.filter((_, i) => i !== sel.index) };
    } else {
      const { field, items } = this.listFor(part.kind);
      if (!items[sel.index]) return;
      this.circuit = { ...this.circuit, [field]: items.filter((_, i) => i !== sel.index) };
      // Terminal.part is an index into circuit.parts: drop this part's terminals, shift the ones above down
      if (part.kind === "part") this.reindexTerminals(sel.index);
    }
    this.select(null);
    this.emit();
  }

  /** Redraw, then notify the controller, it pushes nothing back, so the redraw must happen here */
  private emit(replanned = false): void {
    // render first, the nets panel reads derived rows from the new plan.
    // With Auto off mark stale before rendering. replanned forces a plan for edits like Clear all.
    if (replanned) this.forceReplan();
    else if (!this.autoRoute) this.stale = true;
    this.render();
    this.renderNets();
    this.editHandler(cloneCircuit(this.circuit));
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
      this.renderSide();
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
    if (!this.pan) return;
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
      this.circuit = {
        ...this.circuit,
        parts: (this.circuit.parts ?? []).map((q, i) =>
          i === drag.index ? { ...q, x: q.x + dx, y: q.y + dy } : q),
      };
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
  private forceReplan(): void {
    this.routed = this.fold
      ? planRoutes(this.faces, this.gaps, this.circuit, this.sheetMm, this.sheetSpec)
      : EMPTY_ROUTE;
    this.stale = false;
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
  private routeNow(): void {
    this.forceReplan();
    this.draw();
    this.renderNets();
    this.renderStatus();
  }

  private render(): void {
    this.replan();
    this.draw();
  }

  /** Repaint from the current plan without re-routing */
  private draw(): void {
    this.applyViewBox(); // keep the current pan/zoom window across re-renders

    const parts: string[] = [];
    // cloth backing under everything
    for (const f of this.faces) {
      if (f.poly.length < 3) continue;
      const d = "M " + f.poly.map((p, k) => (k === 0 ? "" : "L ") + ptStr(this.tp(p))).join(" ") + " Z";
      parts.push(`<path d="${d}" class="el-cloth" />`);
    }
    // grey printed tiles at 0% fold, the diamonds between them are the gaps an LED bridges
    for (const t of this.tiles) {
      if (t.ring.length < 3) continue;
      const d = "M " + t.ring.map((p, k) => (k === 0 ? "" : "L ") + ptStr(this.tp(p))).join(" ") + " Z";
      parts.push(`<path d="${d}" class="el-tile" />`);
    }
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
      const sub = (r: Vec2[]): string =>
        "M " + r.map((p, k) => (k === 0 ? "" : "L ") + ptStr(p)).join(" ") + " Z";
      // put windows in the same path so evenodd makes them holes
      const mine = windows.filter((n) => inRing(centreOf(n), outer));
      // inline style since a fill attribute loses to the .el-tape-gnd class rule
      const paint = fill ? ` style="fill:${fill}"` : "";
      parts.push(
        `<path d="${[sub(outer), ...mine.map(sub)].join(" ")}" class="${cls}"${paint} fill-rule="evenodd" />`,
      );
    }
    // hand-drawn copper over planned tape and under parts, drawn as its cut outline
    for (const t of manualTraces(this.wireContext())) {
      const ring = stripOutline(t, this.tapeW(), this.routed.pads);
      if (ring.length < 3) continue;
      const d = "M " + ring.map((p, k) => (k === 0 ? "" : "L ") + ptStr(this.tp(p))).join(" ") + " Z";
      parts.push(`<path d="${d}" class="el-tape el-wire-copper" />`);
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
      parts.push(this.selectionRing(this.tp(selSpan.a), this.tp(selSpan.b), "el-part-selected"));
    }
    this.drawnZoomStep = this.zoomStep();
    // LED pads are drawn with the other parts. Here only the selected and unreached rings
    this.circuit.leds.forEach((led, i) => {
      const pads = this.ledPads(led, i);
      if (!pads) return;
      const a = this.tp(pads.pwr), b = this.tp(pads.gnd);
      if (this.routed.unreachable.includes(i)) {
        parts.push(this.selectionRing(a, b, "el-led-orphan"));
      }
      if (this.selected?.kind === "led" && this.selected.index === i) {
        parts.push(this.selectionRing(a, b, "el-led-selected"));
      }
    });
    // ratsnest: a dashed line per connection the router could not lay. kind "wire" so it never reads as tape
    const rats: SceneItem[] = [];
    for (const n of this.routed.nets ?? []) {
      for (const [a, b] of n.ratsnest ?? []) {
        const p = this.tp(a), q = this.tp(b);
        rats.push({
          kind: "wire",
          d: `M ${ptStr(p)} L ${ptStr(q)}`,
          cls: "el-ratsnest",
          // 1px via vector-effect so it does not thin out when zoomed out
          width: 1,
        });
      }
    }
    if (rats.length) parts.push(sceneSvg(rats));

    // battery: red PWR and dark GND squares, one pad per net
    if (this.circuit.battery) {
      const f = this.faces[this.circuit.battery.face];
      if (f) {
        const term = this.defaultTerminals(f.centroid, f.poly);
        // router's settled size, maybe smaller on a tight tile, so drawn and planned pads match
        const rSq = term.half * this.scale();
        const sq = (p: Vec2, cls: string, sign: string): void => {
          const c = this.tp(p);
          parts.push(
            `<rect x="${fmt(c.x - rSq)}" y="${fmt(c.y - rSq)}" width="${fmt(2 * rSq)}" height="${fmt(2 * rSq)}" rx="${fmt(rSq * 0.22)}" class="${cls}" />`,
          );
          parts.push(`<text x="${fmt(c.x)}" y="${fmt(c.y)}" class="el-batt-sign" font-size="${fmt(rSq * 1.5)}">${sign}</text>`);
        };
        sq(term.gnd, "el-batt el-batt-gnd", "−");
        sq(term.pwr, "el-batt el-batt-pwr", "+");
      }
    }
    // static layer repaints on edits and zoom, live layer is the wire tool's and redraws per move.
    // The tool commits on pointer up.
    this.svg.innerHTML = `<g class="el-static">${parts.join("")}</g><g class="el-live"></g>`;
    // live layer was replaced with the canvas, repaint it
    this.wire.paint();
    this.renderStatus();
  }

  /** Selection ring around a part's two ends, floored at SELECT_RING_FLOOR_MM */
  private selectionRing(a: Vec2, b: Vec2, cls: string): string {
    const c = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    const r = Math.max(Math.hypot(b.x - a.x, b.y - a.y) * 0.75, SELECT_RING_FLOOR_MM);
    return `<circle cx="${fmt(c.x)}" cy="${fmt(c.y)}" r="${fmt(r)}" class="${cls}" />`;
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
    const half = ((partFit(fp).gap * this.tapeW()) / this.tapeMm()) / 2;
    const th = ((part.rot ?? 0) * Math.PI) / 180;
    const ux = Math.cos(th), uy = Math.sin(th);
    const c = { x: part.x + dx, y: part.y + dy };
    const shape = partShape(
      fp,
      this.tp({ x: c.x - ux * half, y: c.y - uy * half }),
      this.tp({ x: c.x + ux * half, y: c.y + uy * half }),
      part.flip,
      this.frameFlipped(),
    );
    if (!shape) return;
    // no designator on the ghost, it would read as a second part
    this.liveLayer().innerHTML =
      `<g class="el-part-ghost">${partSvg(fp, shape, "", { labels: false, style: "svgpcb" }).join("")}</g>`;
  }

  private partShapeOf(p: { component: string; a: Vec2; b: Vec2; flip?: boolean }): ResistorShape | null {
    const fp = PART_BY_ID.get(p.component)?.footprint;
    return fp ? partShape(fp, this.tp(p.a), this.tp(p.b), p.flip, this.frameFlipped()) : null;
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
    const out = buildCopperCarrierExport(
      // same traces as the carrier file, drawn wires included
      this.fold, this.allTraces(), this.tapeW(), "kiri", this.keepOff(), this.mirror, this.sheetMm,
      this.routed.pads, this.routed.resistors, this.routed.switches, this.routedParts(),
    );
    const ring = (r: { x0: number; y0: number; x1: number; y1: number }): string => {
      const c = [
        { x: r.x0, y: r.y0 }, { x: r.x1, y: r.y0 }, { x: r.x1, y: r.y1 }, { x: r.x0, y: r.y1 },
      ];
      return "M " + c.map((p, i) => (i === 0 ? "" : "L ") + ptStr(p)).join(" ") + " Z";
    };
    const parts: string[] = [
      // outer edge with the window as a hole so it reads as a border
      `<path d="${ring(out.frame.outer)} ${ring(out.frame.window)}" class="el-carrier" fill-rule="evenodd" />`,
    ];
    for (const path of out.tabPaths) {
      if (path.length < 2) continue;
      const d = "M " + path.map((p, i) => (i === 0 ? "" : "L ") + ptStr(p)).join(" ");
      parts.push(`<path d="${d}" class="el-carrier-tab" fill="none" stroke-width="${fmt(this.tapeW() * this.scale())}" />`);
    }
    return parts;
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
  private exportCarrier(): void {
    const traces = this.allTraces();
    if (!this.fold || !traces.length) {
      this.statusEl.textContent = "Nothing to export — place a battery and at least one LED, or draw a wire";
      return;
    }
    // carrier takes every trace whatever its net, unlike the strips file
    const out = buildCopperCarrierExport(
      this.fold, traces, this.tapeW(), "kiri", this.keepOff(), this.mirror, this.sheetMm,
      this.routed.pads, this.routed.resistors, this.routed.switches, this.routedParts(),
    );
    this.download(out.filename, out.svg);
    const w = Math.round(out.widthMm * 100) / 100;
    let msg =
      `Exported ${out.filename} — one frame holding ${out.counts.traces} trace` +
      `${out.counts.traces === 1 ? "" : "s"}, ${out.counts.tabs} tab` +
      `${out.counts.tabs === 1 ? "" : "s"} to snip, ${w}mm wide${this.mirrorNote()}`;
    if (out.padTabs > 0) {
      msg += ` — ${out.padTabs} tab${out.padTabs === 1 ? "" : "s"} grip a pad (run too short to grip elsewhere)`;
    }
    if (out.componentTabs > 0) {
      msg += ` — warning: ${out.componentTabs} tab${out.componentTabs === 1 ? "" : "s"} pass over a component`;
    }
    if (out.crossingTabs > 0) {
      msg += ` — warning: ${out.crossingTabs} tab${out.crossingTabs === 1 ? "" : "s"} cross another trace`;
    }
    if (out.unclosedCuts > 0) {
      // unclosed carrier edges are cut as plain lines and import as line art, so warn
      msg +=
        ` — ${out.unclosedCuts} cut${out.unclosedCuts === 1 ? "" : "s"} could not be closed into a shape` +
        ` and ${out.unclosedCuts === 1 ? "is" : "are"} drawn as ${out.unclosedCuts === 1 ? "a line" : "lines"}`;
    }
    if (out.tooNarrow) msg += " — too narrow to cut; scale the pattern up before cutting";
    this.statusEl.textContent = msg;
  }

  /** Note when the saved file is mirrored */
  private mirrorNote(): string {
    if (!this.mirror.x && !this.mirror.y) return "";
    const axes = [this.mirror.x ? "left-right" : "", this.mirror.y ? "top-bottom" : ""].filter(Boolean);
    return ` — mirrored ${axes.join(" and ")}`;
  }

  private download(filename: string, svg: string): void {
    const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }


  /** Battery terminals, shared with the router so copper lands on the drawn squares */
  private defaultTerminals(c: Vec2, poly?: Vec2[]): Terminals {
    // must use the router's tape width, since terminal spacing derives from it
    return batteryTerminals(c, this.diag(), poly, this.tapeW());
  }

  /** Tape width, shared with the router so drawn strips match planned clearances */
  private tapeW(): number {
    return tapeWidthFor(this.faces, this.sheetMm, this.sheetSpec, this.circuit);
  }

  /** Tape width in mm. tapeW() / tapeMm() is this pattern's scale, TAPE_MM may be the wrong roll */
  private tapeMm(): number {
    return tapeMmFor(this.faces, this.sheetMm, this.sheetSpec, this.circuit);
  }

  private diag(): number {
    return Math.hypot(this.bounds.maxX - this.bounds.minX, this.bounds.maxY - this.bounds.minY) || 1;
  }

  private renderStatus(): void {
    const n = this.circuit.leds.length;
    const batt = this.circuit.battery ? "battery set" : "no battery";
    let msg = `${n} LED${n === 1 ? "" : "s"} · ${batt}`;
    if (!this.circuit.battery && n > 0) msg += " · add a battery";
    // report unreachable and unseated LEDs separately, the fixes differ
    const unseated = (this.routed.unseated ?? []).length;
    const un = this.routed.unreachable.length - unseated;
    if (un > 0 && this.circuit.battery) msg += ` · ${un} unreachable`;
    if (unseated > 0) {
      msg += ` · ${unseated} ${unseated === 1 ? "LED does" : "LEDs do"} not fit on ${unseated === 1 ? "its" : "their"} hinge`;
    }
    // router drops parts that do not fit, report them
    const short = [
      ["switch", (this.circuit.switches ?? []).length - this.routed.switches.length],
      ["resistor", (this.circuit.resistors ?? []).length - this.routed.resistors.length],
      ["part", (this.circuit.parts ?? []).length - this.routedParts().length],
    ] as const;
    for (const [what, missing] of short) {
      if (missing > 0) {
        msg += ` · ${missing} ${what}${missing === 1 ? "" : "s"} did not fit — that run is too short for the part`;
      }
    }
    // hand wire count, plus faults on the wire being drawn
    const wires = this.wires().length;
    if (wires > 0) msg += ` · ${wires} hand wire${wires === 1 ? "" : "s"}`;
    if (this.tool === "wire") {
      // errors: cannot be cut. Warnings: can, at a cost. Rules from wire-rules.ts to match isBuildable
      const faults = this.wire.faults();
      const bad = faults.filter((f) => ERRORS.has(f.kind));
      msg += bad.length
        ? ` · this wire cannot be cut: ${bad[0]!.why}`
        : faults.length
          ? ` · ${faults.length} warning${faults.length === 1 ? "" : "s"}, still cuttable: ${faults[0]!.why}`
          : this.wire.drawing()
            ? " · tap to lay a point, tap the last one or press Enter to finish"
            : " · tap the pattern to start a wire";
    }
    msg += this.netlistTrouble();
    // stale warning before the selection hint since it is about the whole drawing
    this.routeBtn?.classList.toggle("is-stale", this.stale);
    if (this.stale) msg += " · copper is out of date — press Route";
    else if (!this.autoRoute) msg += " · routing on request";
    const sel = this.selected;
    const selPart = this.partSelection();
    const picked = sel
      ? selPart
        ? this.listFor(selPart.kind).items[selPart.index]
        : this.circuit.leds[sel.index]
      : undefined;
    if (sel && picked) {
      const what = sel.kind === "led"
        ? "LED"
        : sel.kind === "part"
          ? PART_BY_ID.get((this.circuit.parts ?? [])[sel.index]!.component)?.note ?? "Part"
          : sel.kind === "resistor" ? "Resistor" : "Switch";
      msg += ` · ${what} ${sel.index + 1} selected — R to turn it round, Delete to remove`;
      msg += picked.flip !== undefined
        ? " (orientation fixed — R again to let the router choose)"
        : " (router chooses)";
    } else if (n > 0 || this.placedCount() > 0) {
      msg += " · click a component to select it";
    }
    this.statusEl.textContent = msg;
  }
}

/**
 * Deep copy of a circuit for the store. Unnamed fields pass through ...rest by reference,
 * so new Circuit fields survive. Add a real copy here for new nested fields.
 */
function cloneCircuit(c: Circuit): Circuit {
  // named fields are deep-copied below, rest carries the others
  const { leds, battery, resistors, switches, parts, nets, terminals, wires, ...rest } = c;
  return {
    ...rest,
    // keep flip and component, written only when set so a default 1206 clones to plain {a, b}
    leds: leds.map((l) => ({
      a: l.a,
      b: l.b,
      ...(l.flip === undefined ? {} : { flip: l.flip }),
      ...(l.component === undefined ? {} : { component: l.component }),
    })),
    battery: battery ? { face: battery.face } : null,
    // keep resistors and switches and their flip, or they are lost once the circuit hits the store
    resistors: (resistors ?? []).map(withFlip),
    switches: (switches ?? []).map(withFlip),
    // copy parts, with free and rot only when set. A free part losing its flag would get a rail cut for it
    parts: (parts ?? []).map((p) => ({
      component: p.component,
      ...withFlip(p),
      ...(p.free ? { free: true } : {}),
      ...(p.rot === undefined ? {} : { rot: p.rot }),
    })),
    // copy nets, color only when set
    nets: (nets ?? []).map((n) => (n.color === undefined
      ? { id: n.id, name: n.name }
      : { id: n.id, name: n.name, color: n.color })),
    terminals: (terminals ?? []).map((t) => ({ part: t.part, pad: t.pad, net: t.net })),
    // copy wires. net and width only when set, an absent net means a net of its own
    wires: (wires ?? []).map(cloneWire),
  };
}

/** Deep copy of a hand-drawn wire */
function cloneWire(w: ManualWire): ManualWire {
  const out: ManualWire = { id: w.id, pts: w.pts.map((v) => ({ ...v })) };
  if (w.net !== undefined) out.net = w.net;
  if (w.width !== undefined) out.width = w.width;
  return out;
}

/** Copy a placed part, keeping flip only when set. Absent flip means the router chooses */
function withFlip<T extends PlacedOnRail>(p: T): PlacedOnRail {
  return p.flip === undefined ? { x: p.x, y: p.y } : { x: p.x, y: p.y, flip: p.flip };
}

/** Smallest pad dimension of a part in sheet mm, which decides if a name fits */
function padMinOf(sh: ResistorShape): number {
  let m = Infinity;
  for (const l of sh.leads) {
    m = Math.min(m, l.width, Math.hypot(l.b.x - l.a.x, l.b.y - l.a.y));
  }
  return Number.isFinite(m) ? m : 0;
}

const isZero = (p: Vec2): boolean => p.x === 0 && p.y === 0;
const fmt = (n: number): string => (Number.isFinite(n) ? String(Math.round(n * 1000) / 1000) : "0");
const ptStr = (p: Vec2): string => `${fmt(p.x)} ${fmt(p.y)}`;

/** Mean of a ring's corners, enough to find which strip a small window is in. */
function centreOf(ring: Vec2[]): Vec2 {
  let x = 0, y = 0;
  for (const p of ring) { x += p.x; y += p.y; }
  return { x: x / ring.length, y: y / ring.length };
}

/** Winding containment, same as the export */
function inRing(p: Vec2, ring: Vec2[]): boolean {
  let w = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i]!, b = ring[j]!;
    if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) w = !w;
  }
  return w;
}
