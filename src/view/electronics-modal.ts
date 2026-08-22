/**
 * Electronics modal: place LEDs and the battery, copper re-planned live on every edit. The router
 * picks polarity and the pad colours show it. Flat-pattern mm throughout.
 */
import {
  type Circuit,
  type FlatFace,
  type GapEdge,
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
} from "../model/electronics.js";
import {
  type Mirror,
  buildCopperCarrierExport,
  buildCopperSvgExport,
  type ResistorShape,
  mirrorPoint,
  partShape,
  resistorShape,
  stripOutline,
  switchShape,
} from "../model/copper-svg-export.js";
import { PCB_COLOURS, designators, partSvg } from "../model/part-render.js";
import { printScale } from "../model/print-scale.js";
import { LED, placement } from "../model/parts.js";
import type { Footprint } from "../model/footprint.js";
import { type Component, BAT_COIN_20, COMPONENTS, R_1206, SW_SPDT } from "../model/footprints.generated.js";
import {
  type RoutedCircuit,
  type Terminals,
  EMPTY_ROUTE,
  TAPE_MM,
  tapeWidthFor,
  batteryTerminals,
  partFit,
  planRoutes,
} from "../model/electronics-routing.js";
import { TILE_INSET_FRAC } from "../model/tile-subdiv.js";
import type { FoldFile } from "../model/fold-file.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const MARGIN = 8; // mm, must match the SVG export

/**
 * Canvas click tool. led and battery have their own placement, resistor and switch are legacy tools
 * kept for old circuits. Any other value is a Component.id.
 */
type Tool = "led" | "battery" | "resistor" | "switch" | (string & {});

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

/** Parts the fixed tools already place, left out of the palette */
const FIXED_PLACEMENT = new Set<Footprint>([LED.footprint, BAT_COIN_20]);

/** Palette shelves by name pattern, first match wins, unmatched parts go under Other */
const PART_GROUPS: { label: string; match: RegExp }[] = [
  { label: "LEDs", match: /^LED/ },
  { label: "Resistors", match: /^R_/ },
  { label: "Capacitors", match: /^CP?_/ },
  { label: "Diodes & transistors", match: /^(Diode|SOD|SOT|TO[-_]|Q_|Bridge)/ },
  { label: "Switches & buttons", match: /^(Switch|SW_|Button|Jumper|Potentiometer)/ },
  { label: "Headers & sockets", match: /^(PinHeader|PinSocket|Header)/ },
  { label: "Connectors & terminals", match: /^(Conn|TerminalBlock)/ },
  { label: "Power", match: /^(Battery|BAT_)/ },
  { label: "Other", match: /^/ },
];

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
    const p = placement(c.footprint);
    if (!p.placeable) {
      BLOCKED.push({ component: c, why: p.why });
      continue;
    }
    OFFERED.push(c);
    PART_BY_ID.set(c.id, c);
    GROUP_OF.set(c.id, PART_GROUPS.find((g) => g.match.test(c.id))!.label);
  }
  OFFERED.sort((a, b) => a.id.localeCompare(b.id));
  BLOCKED.sort((a, b) => a.component.id.localeCompare(b.component.id));
}

admit(COMPONENTS);

/** Fetch the lazy half of the library once so search finds unplaceable parts, failure is not fatal */
let restRequest: Promise<void> | null = null;
function loadRestOfLibrary(): Promise<void> {
  restRequest ??= import("../model/footprints.rest.generated.js")
    .then((m) => admit(m.REST_COMPONENTS))
    .catch(() => {});
  return restRequest;
}

/** Max blocked parts listed for a search, the rest are counted */
const BLOCKED_SHOWN = 12;

/** Picker label: id first since notes repeat across parts, then the note */
function partLabel(c: Component): string {
  return c.note ? `${c.id} · ${c.note}` : c.id;
}

/** Count beside the picker: parts on offer and parts that cannot be placed */
function paletteCount(searching: boolean, shown: number, blocked: number): string {
  if (!searching) {
    const rest = BLOCKED.length;
    const all = `${OFFERED.length} of ${OFFERED.length + rest} parts go in series on a rail`;
    return rest === 0 ? all : `${all} — search to see the other ${rest}`;
  }
  const found = `${shown} match`;
  return blocked === 0 ? found : `${found} · ${blocked} in the library but not placeable`;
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
  private readonly viewButtons = new Map<ViewMode, HTMLButtonElement>();
  private readonly mirrorButtons = new Map<keyof Mirror, HTMLButtonElement>();
  /** Library picker, one control for the whole library */
  private readonly partSelect: HTMLSelectElement;
  /** Picker search, the list is long and names are datasheet part numbers */
  private readonly partSearch: HTMLInputElement;
  /** How much of the library the picker shows, and how much it never can */
  private readonly partCount: HTMLElement;
  /** Resolves once the lazy half of the library is in the picker */
  private libraryReady: Promise<void> = Promise.resolve();

  private tool: Tool = "led";
  private viewMode: ViewMode = "strips";
  /** Cut mirror per axis, off by default */
  private mirror: Mirror = { x: false, y: false };
  /** Cut size for a scale-less pattern, from the export menu, routing and dimensions derive from it */
  private sheetMm: number | undefined;
  /** Tile gap fraction from the sim Gap slider, must track it so placement matches the print */
  private tileGap = TILE_INSET_FRAC;
  /** Last tap's pick, an LED or a rail part, or null */
  private selected: Selection | null = null;
  private fold: FoldFile | null = null;
  private faces: FlatFace[] = [];
  private tiles: TilePoly[] = [];
  private gaps: GapEdge[] = [];
  private points: Vec2[] = [];
  private bounds = { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  private circuit: Circuit = { leds: [], battery: null };
  private routed: RoutedCircuit = EMPTY_ROUTE;

  // pan/zoom: contentBox() is the pattern box in sheet mm, view the visible window into it
  private view = { x: 0, y: 0, w: 1, h: 1 };
  private pan: { x: number; y: number; moved: number } | null = null;
  /** Zoom step the parts were last painted at (see zoomStep) */
  private drawnZoomStep = NaN;

  private editHandler: (circuit: Circuit) => void = () => {};

  constructor() {
    this.trigger = document.createElement("button");
    this.trigger.type = "button";
    this.trigger.className = "sim-trigger";
    this.trigger.textContent = "Electronics";
    this.trigger.disabled = true;
    this.trigger.addEventListener("click", () => this.open());

    this.overlay = document.createElement("div");
    this.overlay.className = "sim-overlay";
    this.overlay.hidden = true;
    this.overlay.innerHTML = `
      <div class="sim-modal el-modal" role="dialog" aria-modal="true" aria-label="LED electronics editor">
        <header class="sim-modal-header">
          <span class="sim-modal-title">Electronics</span>
          <button type="button" class="sim-modal-close" aria-label="Close">×</button>
        </header>
        <div class="sim-modal-body el-body">
          <div class="el-toolbar">
            <span class="el-group">
              <button type="button" class="el-tool" data-tool="led" title="Add an LED — click a gap between two tiles">LED</button>
              <button type="button" class="el-tool" data-tool="battery" title="Place the battery — click a tile">Battery</button>
            </span>
            <span class="el-group el-parts">
              <label class="el-part-label" for="el-part">Part</label>
              <input type="search" id="el-part-search" class="el-part-search" placeholder="Search the library" aria-label="Search the component library" autocomplete="off">
              <select id="el-part" class="el-part" title="Pick a library part, then click either rail to place it. The copper is broken there, so the tape does not short the part out"></select>
              <span class="el-part-count" aria-live="polite"></span>
            </span>
            <span class="el-group">
              <button type="button" class="el-clear" title="Remove all LEDs, the battery and routes">Clear</button>
            </span>
            <span class="el-group el-view-modes">
              <button type="button" class="el-view" data-view="traces" title="Show the copper as separate strips">Strips</button>
              <button type="button" class="el-view" data-view="carrier" title="Show the copper as one carrier frame holding every trace in place">Carrier</button>
            </span>
            <span class="el-group el-mirror-modes">
              <button type="button" class="el-mirror" data-axis="x" title="Mirror the cut left-right — for cutting through the backing or laying the tape adhesive side up" aria-pressed="false">Mirror ⇄</button>
              <button type="button" class="el-mirror" data-axis="y" title="Mirror the cut top-bottom" aria-pressed="false">Mirror ⇅</button>
            </span>
            <span class="el-group">
              <button type="button" class="el-export" title="Download the copper as separate strips to cut">Export SVG</button>
              <button type="button" class="el-export-carrier" title="Download one carrier frame holding every trace in place: align it, stick the traces down, snip the tabs">Export carrier</button>
            </span>
            <span class="el-group el-view-group">
              <button type="button" class="el-zoom-out" title="Zoom out" aria-label="Zoom out">−</button>
              <button type="button" class="el-zoom-in" title="Zoom in" aria-label="Zoom in">+</button>
              <button type="button" class="el-fit" title="Fit to screen">Fit</button>
            </span>
          </div>
          <div class="el-canvas-wrap">
            <svg class="el-svg" xmlns="${SVG_NS}" aria-label="Electronics flat-pattern canvas"></svg>
          </div>
          <div class="el-footer-row">
            <p class="el-legend">
              <span class="el-key el-key-led">● LED</span>
              <span class="el-key el-key-pwr">▬ PWR</span>
              <span class="el-key el-key-gnd">▬ GND</span>
              <span class="el-key el-key-batt">▮ Battery</span>
              <span class="el-key el-key-pad" style="color:${PCB_COLOURS.mask}">▮ Part pad, as it is cut</span>
              <span class="el-key el-key-des" style="color:${PCB_COLOURS.componentLabel}">R1 Part label</span>
            </p>
            <span class="sim-status el-status"></span>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(this.overlay);

    this.svg = this.overlay.querySelector(".el-svg")!;
    this.statusEl = this.overlay.querySelector(".el-status")!;
    this.partSelect = this.overlay.querySelector(".el-part")!;
    this.partSearch = this.overlay.querySelector(".el-part-search")!;
    this.partCount = this.overlay.querySelector(".el-part-count")!;
    this.fillPalette();
    // set value explicitly so it names a real part from the start
    this.partSelect.value = OFFERED[0]?.id ?? "";
    // picking a part arms its tool, a plain click re-arms it too
    this.partSelect.addEventListener("change", () => this.armPicked());
    this.partSelect.addEventListener("click", () => this.armPicked());
    // typing filters only, it never arms a tool
    for (const ev of ["input", "search"]) this.partSearch.addEventListener(ev, () => this.fillPalette());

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
    for (const btn of this.overlay.querySelectorAll<HTMLButtonElement>(".el-mirror")) {
      const axis = btn.dataset.axis === "y" ? "y" : "x";
      btn.addEventListener("click", () => this.toggleMirror(axis));
      this.mirrorButtons.set(axis, btn);
    }
    this.overlay.querySelector(".el-zoom-in")!.addEventListener("click", () => this.zoomBy(1.25));
    this.overlay.querySelector(".el-zoom-out")!.addEventListener("click", () => this.zoomBy(0.8));
    this.overlay.querySelector(".el-fit")!.addEventListener("click", () => this.fitView());
    this.overlay.querySelector(".sim-modal-close")!.addEventListener("click", () => this.close());
    this.overlay.addEventListener("click", (e) => {
      if (e.target === this.overlay) this.close();
    });
    // Pointer = pan (drag) or place (tap). Wheel = zoom toward the cursor.
    this.svg.addEventListener("pointerdown", (e) => this.onPointerDown(e));
    this.svg.addEventListener("pointermove", (e) => this.onPointerMove(e));
    this.svg.addEventListener("pointerup", (e) => this.onPointerUp(e));
    this.svg.addEventListener("pointercancel", () => (this.pan = null));
    this.svg.addEventListener("wheel", (e) => this.onWheel(e), { passive: false });
    document.addEventListener("keydown", (e) => {
      if (this.overlay.hidden) return;
      if (e.key === "Escape") {
        this.close();
        return;
      }
      if (e.key === "r" || e.key === "R") {
        this.rotateSelected();
        return;
      }
      if (e.key === "Delete" || e.key === "Backspace") this.removeSelected();
    });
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
    this.circuit = { leds: [], battery: null };
    this.selected = null;
    this.computeBounds();
    this.fitView();
    this.syncButtons();
    if (!this.overlay.hidden) this.render();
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

  open(): void {
    this.selectTool(this.tool);
    this.syncButtons();
    this.render();
    this.overlay.hidden = false;
    // load the rest of the library on open and refill the picker, held so tests can await it
    this.libraryReady = loadRestOfLibrary().then(() => this.fillPalette());
    this.emit(); // ask the controller for a fresh plan now that we're visible
  }

  close(): void {
    this.overlay.hidden = true;
  }

  // ---- editing -------------------------------------------------------------

  /** Switch copper view (strips or carrier) */
  private selectView(mode: ViewMode): void {
    this.viewMode = mode;
    this.render();
  }

  /** Toggle the cut mirror on one axis, the circuit itself is unchanged */
  private toggleMirror(axis: keyof Mirror): void {
    this.mirror = { ...this.mirror, [axis]: !this.mirror[axis] };
    this.syncButtons();
    this.render();
  }

  private selectTool(tool: Tool): void {
    this.tool = tool;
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
    this.partCount.textContent = paletteCount(terms.length > 0, shown.length, blocked.length);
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
    this.circuit = { leds: [], battery: null };
    this.selected = null;
    this.syncButtons();
    this.emit();
  }

  /** Sync active state on toggle buttons */
  private syncButtons(): void {
    for (const [t, btn] of this.toolButtons) btn.classList.toggle("is-active", t === this.tool);
    // picker shows active with the armed part
    const part = this.activePart();
    this.partSelect.classList.toggle("is-active", part !== null);
    if (part) this.partSelect.value = part.id;
    for (const [m, btn] of this.viewButtons) btn.classList.toggle("is-active", m === this.viewMode);
    for (const [axis, btn] of this.mirrorButtons) {
      btn.classList.toggle("is-active", this.mirror[axis]);
      btn.setAttribute("aria-pressed", this.mirror[axis] ? "true" : "false");
    }
  }

  private onCanvasClick(e: MouseEvent): void {
    const flat = this.clientToFlat(e);
    if (!flat) return;
    // tap on a placed part picks it up whatever tool is armed, so it can be turned. Delete removes it
    const onPart = this.partAt(flat);
    if (onPart) {
      this.selected = onPart;
      this.render();
      return;
    }
    const part = this.activePart();
    if (part) {
      // store as a point and snap at plan time, like a resistor, since runs move
      const near = this.nearestOnRail(flat);
      if (!near || near.dist > this.pickRadius()) return;
      const placed = this.circuit.parts ?? [];
      this.circuit = {
        ...this.circuit,
        parts: [...placed, { component: part.id, x: near.point.x, y: near.point.y }],
      };
      this.selected = { kind: "part", index: placed.length };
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
      this.selected = { kind: this.tool === "switch" ? "switch" : "resistor", index: existing.length };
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
    } else {
      // LEDs straddle a gap: snap the click to the nearest hinge between two tiles.
      const hit = nearestGap(this.gaps, flat);
      if (!hit || hit.dist > this.pickRadius()) {
        this.selected = null; // a tap on bare cloth clears the selection
        this.render();
        return;
      }
      const led = ledOf(hit.gap.faceA, hit.gap.faceB);
      const at = this.circuit.leds.findIndex((l) => l.a === led.a && l.b === led.b);
      if (at >= 0) {
        // tapping an existing LED selects it so it can be rotated or removed
        this.selected = { kind: "led", index: at };
        this.render();
        return;
      }
      this.circuit = { ...this.circuit, leds: [...this.circuit.leds, led] };
      this.selected = { kind: "led", index: this.circuit.leds.length - 1 };
    }
    this.emit();
  }

  /** Router positions for placed library parts, defaults to empty for older plans */
  private routedParts(): { component: string; a: Vec2; b: Vec2; flip?: boolean }[] {
    return this.routed.parts ?? [];
  }

  /** Parts placed on rails across all three lists */
  private placedCount(): number {
    return (this.circuit.parts ?? []).length
      + (this.circuit.resistors ?? []).length
      + (this.circuit.switches ?? []).length;
  }

  /** Nearest point on any run, where a resistor would break the copper, either rail works in series */
  private nearestOnRail(p: Vec2): { point: Vec2; dist: number } | null {
    let best: { point: Vec2; dist: number } | null = null;
    for (const t of this.routed.traces) {
      for (let i = 1; i < t.pts.length; i++) {
        const a = t.pts[i - 1]!, b = t.pts[i]!;
        const l2 = (b.x - a.x) ** 2 + (b.y - a.y) ** 2;
        if (l2 < 1e-18) continue;
        const u = Math.max(0, Math.min(1, ((p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y)) / l2));
        const q = { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
        const d = Math.hypot(p.x - q.x, p.y - q.y);
        if (!best || d < best.dist) best = { point: q, dist: d };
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
    const toFlat = (mm: number): number => (mm * this.tapeW()) / TAPE_MM;
    const fit = fp ? partFit(fp) : null;
    const along = fit ? Math.max(fit.gap, fit.before + fit.after) : 0;
    return Math.max(toFlat(PART_PICK_FLOOR_MM), toFlat(along) / 2);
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

  /** Download the planned copper as a cutting file, at preview width */
  private exportCopper(): void {
    if (!this.fold || !this.routed.traces.length) {
      this.statusEl.textContent = "Nothing to export — place a battery and at least one LED first";
      return;
    }
    const out = buildCopperSvgExport(
      this.fold, this.routed.traces, this.tapeW(), "kiri", this.routed.pads, this.mirror, this.sheetMm, this.routed.resistors, this.routed.switches, this.routedParts(),
    );
    this.download(out.filename, out.svg);
    const { pwr, gnd } = out.counts;
    const w = Math.round(out.widthMm * 100) / 100;
    let msg =
      `Exported ${out.filename} — ${pwr} PWR strip${pwr === 1 ? "" : "s"}, ` +
      `${gnd} GND strip${gnd === 1 ? "" : "s"}, ${w}mm wide${this.mirrorNote()}`;
    // strip width follows the pattern, which need not be at physical scale
    if (out.tooNarrow) msg += " — too narrow to cut; scale the pattern up before cutting";
    this.statusEl.textContent = msg;
  }

  /** Swap which pad is + on the selected LED and pin it, so the router cannot flip it back */
  private rotateSelected(): void {
    const sel = this.selected;
    const part = this.partSelection();
    if (part) {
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
    }
    this.selected = null;
    this.emit();
  }

  /** Redraw, then notify the controller, it pushes nothing back, so the redraw must happen here */
  private emit(): void {
    this.render();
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
    if (e.button !== 0) return;
    this.pan = { x: e.clientX, y: e.clientY, moved: 0 };
    this.svg.setPointerCapture(e.pointerId);
  }

  private onPointerMove(e: PointerEvent): void {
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
    const p = this.pan;
    this.pan = null;
    if (this.svg.hasPointerCapture(e.pointerId)) this.svg.releasePointerCapture(e.pointerId);
    // near-stationary press is a tap that places, otherwise it was a pan
    if (p && p.moved < 5) this.onCanvasClick(e);
  }

  // ---- rendering -----------------------------------------------------------

  /** Re-plan copper for the circuit, cheap enough per edit */
  private replan(): void {
    this.routed = this.fold ? planRoutes(this.faces, this.gaps, this.circuit, this.sheetMm) : EMPTY_ROUTE;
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
    if (this.viewMode === "carrier" && this.routed.traces.length) {
      parts.push(...this.carrierParts());
    }
    // cut notches out of the copper under an SPDT's idle throw so the canvas matches the circuit
    const windows = [
      ...this.routed.switches.map((w) => switchShape(this.tp(w.a), this.tp(w.b), w.flip)?.notch),
      ...this.routedParts().map((p) => this.partShapeOf(p)?.notch),
    ].filter((n): n is Vec2[] => !!n && n.length >= 3);

    // tape under the components so pads stay readable
    for (const t of this.routed.traces) {
      const cls = t.net === "pwr" ? "el-tape el-tape-pwr" : "el-tape el-tape-gnd";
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
      parts.push(
        `<path d="${[sub(outer), ...mine.map(sub)].join(" ")}" class="${cls}" fill-rule="evenodd" />`,
      );
    }
    // parts drawn by the same partSvg as the cut files, real pads and designators
    const drawn = this.drawnParts();
    if (drawn.length) {
      const tags = designators(drawn);
      // one group so CSS can halo the text
      parts.push(`<g class="el-part-marks">`);
      drawn.forEach((d, i) => {
        parts.push(...partSvg(d.footprint, d.shape, tags[i]!, {
          labels: this.padLabelsFit(d.shape),
          scale: this.renderScale(),
        }));
      });
      parts.push(`</g>`);
    }
    // ring the selected part on its routed copper, same as an LED
    const selPart = this.partSelection();
    const selSpan = selPart ? this.routedSpanFor(selPart) : null;
    if (selSpan) {
      const a = this.tp(selSpan.a), b = this.tp(selSpan.b);
      const c = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      // ring sits outside the part: its span or an LED marker, whichever is bigger
      const r = Math.max(Math.hypot(b.x - a.x, b.y - a.y) * 0.75, this.markerR() * 1.5);
      parts.push(`<circle cx="${fmt(c.x)}" cy="${fmt(c.y)}" r="${fmt(r)}" class="el-part-selected" />`);
    }
    this.drawnZoomStep = this.zoomStep();
    // LED: PWR pad toward face a, GND toward face b, an LED whose gap is gone is drawn as an orphan
    this.circuit.leds.forEach((led, i) => {
      const gap = gapForLed(this.gaps, led);
      if (!gap) return;
      const orphan = this.routed.unreachable.includes(i);
      const mid = gap.point;
      // polarity is what the router landed on, so the drawn +/− is the build orientation
      const planned = this.routed.pads[i];
      const pwrLeg = planned && !isZero(planned.pwr) ? planned.pwr : gap.legA;
      const gndLeg = planned && !isZero(planned.gnd) ? planned.gnd : gap.legB;
      const r = this.markerR();
      const rPad = r * 0.62;
      // pads at the pinched legs, degenerate pinch straddles the hinge normal
      let pwrPt = pwrLeg, gndPt = gndLeg;
      if (Math.hypot(pwrLeg.x - gndLeg.x, pwrLeg.y - gndLeg.y) < 1e-6) {
        const [e0, e1] = gap.ends; // perpendicular to the shared edge
        let ax = -(e1.y - e0.y), ay = e1.x - e0.x;
        const al = Math.hypot(ax, ay) || 1;
        ax /= al; ay /= al;
        const sep = r * 1.25;
        pwrPt = { x: mid.x + ax * sep, y: mid.y + ay * sep };
        gndPt = { x: mid.x - ax * sep, y: mid.y - ay * sep };
      }
      const pwr = this.tp(pwrPt);
      const gnd = this.tp(gndPt);
      const o = orphan ? " el-led-orphan" : "";
      if (this.selected?.kind === "led" && this.selected.index === i) {
        const mid2 = { x: (pwr.x + gnd.x) / 2, y: (pwr.y + gnd.y) / 2 };
        parts.push(
          `<circle cx="${fmt(mid2.x)}" cy="${fmt(mid2.y)}" r="${fmt(r * 1.5)}" class="el-led-selected" />`,
        );
      }
      // LED chip bridging the two pads, then the two coloured pads on top.
      parts.push(
        `<line x1="${fmt(pwr.x)}" y1="${fmt(pwr.y)}" x2="${fmt(gnd.x)}" y2="${fmt(gnd.y)}" class="el-led-body${o}" stroke-width="${fmt(rPad * 0.9)}" />`,
      );
      parts.push(`<circle cx="${fmt(pwr.x)}" cy="${fmt(pwr.y)}" r="${fmt(rPad)}" class="el-led-pwr${o}" />`);
      parts.push(`<circle cx="${fmt(gnd.x)}" cy="${fmt(gnd.y)}" r="${fmt(rPad)}" class="el-led-gnd${o}" />`);
    });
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
    this.svg.innerHTML = parts.join("");
    this.renderStatus();
  }

  /** Drawn shape of a placed library part, in sheet mm */
  private partShapeOf(p: { component: string; a: Vec2; b: Vec2; flip?: boolean }): ResistorShape | null {
    const fp = PART_BY_ID.get(p.component)?.footprint;
    return fp ? partShape(fp, this.tp(p.a), this.tp(p.b), p.flip) : null;
  }

  /** All canvas parts with footprints, in cut-file order so designators match the files */
  private drawnParts(): { component: string; footprint: Footprint; shape: ResistorShape }[] {
    const out: { component: string; footprint: Footprint; shape: ResistorShape }[] = [];
    const add = (component: string, footprint: Footprint, shape: ResistorShape | null): void => {
      if (shape) out.push({ component, footprint, shape });
    };
    for (const r of this.routed.resistors) {
      // The same shape the cut files draw, so the canvas cannot drift from them.
      add("R_1206", R_1206, resistorShape(this.tp(r.a), this.tp(r.b)));
    }
    for (const w of this.routed.switches) {
      add("SW_SPDT", SW_SPDT, switchShape(this.tp(w.a), this.tp(w.b), w.flip));
    }
    // other library parts, drawn from their footprints by the generic shape
    for (const p of this.routedParts()) {
      const fp = PART_BY_ID.get(p.component)?.footprint;
      if (fp) add(p.component, fp, this.partShapeOf(p));
    }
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
      this.fold, this.routed.traces, this.tapeW(), "kiri", this.keepOff(), this.mirror, this.sheetMm,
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
    if (!this.fold || !this.routed.traces.length) {
      this.statusEl.textContent = "Nothing to export — place a battery and at least one LED first";
      return;
    }
    const out = buildCopperCarrierExport(
      this.fold, this.routed.traces, this.tapeW(), "kiri", this.keepOff(), this.mirror, this.sheetMm,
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


  /** LED pad radius in sheet mm, the smaller side of the 1206 pad read by ocaml/kicad.ml */
  private ledPad(): number {
    return Math.min(LED.pad.w, LED.pad.h) / 2;
  }

  /** Marker radius, scaled from the LED pad */
  private markerR(): number {
    return this.ledPad() / 0.62;
  }

  /** Battery terminals, shared with the router so copper lands on the drawn squares */
  private defaultTerminals(c: Vec2, poly?: Vec2[]): Terminals {
    // must use the router's tape width, since terminal spacing derives from it
    return batteryTerminals(c, this.diag(), poly, this.tapeW());
  }

  /** Tape width, shared with the router so drawn strips match planned clearances */
  private tapeW(): number {
    return tapeWidthFor(this.faces, this.sheetMm);
  }

  private diag(): number {
    return Math.hypot(this.bounds.maxX - this.bounds.minX, this.bounds.maxY - this.bounds.minY) || 1;
  }

  private renderStatus(): void {
    const n = this.circuit.leds.length;
    const batt = this.circuit.battery ? "battery set" : "no battery";
    let msg = `${n} LED${n === 1 ? "" : "s"} · ${batt}`;
    if (!this.circuit.battery && n > 0) msg += " · add a battery";
    const un = this.routed.unreachable.length;
    if (un > 0 && this.circuit.battery) msg += ` · ${un} unreachable`;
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

function cloneCircuit(c: Circuit): Circuit {
  return {
    // keep flip in the clone, it is the author's orientation choice
    leds: c.leds.map((l) => (l.flip === undefined ? { a: l.a, b: l.b } : { a: l.a, b: l.b, flip: l.flip })),
    battery: c.battery ? { face: c.battery.face } : null,
    // keep resistors and switches and their flip, or they are lost once the circuit hits the store
    resistors: (c.resistors ?? []).map(withFlip),
    switches: (c.switches ?? []).map(withFlip),
    // keep parts in the clone or they are lost on reaching the store
    parts: (c.parts ?? []).map((p) => ({ component: p.component, ...withFlip(p) })),
  };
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
