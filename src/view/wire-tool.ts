/**
 * Hand-drawn copper gestures, ported from svg-pcb's addPathManipulation. Editor access goes
 * through WireHost, and nothing routes during a gesture. Points in flat pattern units.
 */
import type { Circuit, Vec2 } from "../model/electronics.js";
import type { RoutedCircuit } from "../model/electronics-routing.js";
import {
  resolveVertex,
  resolveWire,
  toFlat,
  type ManualWire,
  type WireContext,
  type WireVertex,
} from "../model/manual-wire.js";
import { checkWire, type WireFault } from "../model/wire-rules.js";
import { TAPE_MM } from "../model/tape-width.js";
import { terminals } from "../model/footprint.js";
import { footprintById } from "../model/library.js";
import { ptStr, sceneSvg, type SceneItem } from "./pcb-scene.js";

/** What the tool needs of the editor, in ElectronicsModal's own terms. DOM is one innerHTML */
export interface WireHost {
  /** Pointer client coordinates to flat pattern units, or null when the canvas cannot be measured. */
  clientToFlat(e: { clientX: number; clientY: number }): Vec2 | null;
  /** Flat pattern units to canvas world space, mirror included */
  tp(p: Vec2): Vec2;
  /** How near a tap has to land to snap, or to count as landing on a thing. Flat pattern units. */
  snapRadiusFlat(): number;
  circuit(): Circuit;
  /** Commit an edited circuit via the modal's emit(), which re-plans and repaints */
  commit(next: Circuit): void;
  context(): WireContext;
  /** The overlay `<g>` this tool owns outright. Nothing else may write to it. */
  live(): { innerHTML: string };
  /** The plan as it stands, for reading faults against. Never re-planned by this tool. */
  routed(): RoutedCircuit;
}

/** Max wander in px for a press to count as a tap, summed abs deltas as in the modal */
const TAP_SLOP = 5;

/** A vertex the author can grab: which wire (null for the wire being drawn) and which of its points. */
interface Handle {
  wire: string | null;
  index: number;
}

/** A shown vertex: position, and dangling when its target no longer exists (see place) */
interface Placed {
  at: Vec2;
  dangling: boolean;
}

/**
 * The range a hand-set wire width is held to, in millimetres. Below the floor the strip is too fine to
 * cut and weed; above the ceiling it is wider than any roll the author could buy.
 */
export const WIRE_MIN_MM = 0.5;
export const WIRE_MAX_MM = 10;

/** Net id the draft resolves under before it has one, see recheck */
const DRAFT_ID = "wire-draft";

export class WireTool {
  private active = false;
  /** The wire being drawn, in the order the author laid it down. Empty when not drawing. */
  private draft: WireVertex[] = [];
  /** Pointer in flat units, the loose end of the band or a dragged vertex */
  private cursor: Vec2 | null = null;
  private sel: string | null = null;
  private drag: Handle | null = null;
  /** An in-flight press: where it started and how far it has wandered, to tell a tap from a drag. */
  private press: { x: number; y: number; moved: number } | null = null;
  private xHeld = false;
  private draftFaults: WireFault[] = [];

  constructor(private readonly host: WireHost) {}

  /** Arm or disarm. Disarming drops the unfinished wire without committing */
  setActive(on: boolean): void {
    if (on === this.active) return;
    this.active = on;
    this.draft = [];
    this.cursor = null;
    this.drag = null;
    this.press = null;
    this.xHeld = false;
    this.draftFaults = [];
    if (!on) this.sel = null;
    this.paint();
  }

  /** Selected committed wire id */
  selected(): string | null {
    return this.sel;
  }

  /** Whether a wire is part-drawn */
  drawing(): boolean {
    return this.draft.length > 0;
  }

  /** Everything wrong with the wire being drawn, as of the last vertex laid. Empty when not drawing. */
  faults(): WireFault[] {
    return this.draftFaults;
  }

  // ---- pointer -------------------------------------------------------------

  onPointerDown(e: PointerEvent): boolean {
    if (!this.active || e.button !== 0) return false;
    const flat = this.host.clientToFlat(e);
    if (!flat) return false;
    const handle = this.handleAt(flat);
    if (this.xHeld) {
      // X modifies a handle press only, without a handle the press falls through
      if (!handle) return false;
      this.dropVertex(handle);
      return true;
    }
    // measure every press, a still press on a handle is a tap (see onPointerUp)
    this.press = { x: e.clientX, y: e.clientY, moved: 0 };
    if (handle) {
      this.drag = handle;
      this.cursor = flat;
      this.paint();
    }
    return true;
  }

  onPointerMove(e: PointerEvent): boolean {
    if (!this.active) return false;
    const flat = this.host.clientToFlat(e);
    if (this.press) {
      this.press.moved += Math.abs(e.clientX - this.press.x) + Math.abs(e.clientY - this.press.y);
      this.press.x = e.clientX;
      this.press.y = e.clientY;
    }
    if (this.drag) {
      // a drag moves the preview only, nothing is committed
      if (flat) this.cursor = flat;
      this.paint();
      return true;
    }
    if (this.draft.length) {
      this.cursor = flat;
      this.paint();
      return true;
    }
    return this.press !== null;
  }

  onPointerUp(e: PointerEvent): boolean {
    if (!this.active) return false;
    const flat = this.host.clientToFlat(e);
    const press = this.press;
    this.press = null;
    const wandered = (press?.moved ?? 0) >= TAP_SLOP;
    if (this.drag) {
      const handle = this.drag;
      this.drag = null;
      this.cursor = null;
      // tap on the draft's last vertex finishes it. Elsewhere a still press does nothing, no undo entry
      if (!wandered) {
        if (handle.wire === null && handle.index === this.draft.length - 1) return this.finish();
        this.paint();
        return true;
      }
      if (flat) this.moveVertex(handle, flat);
      else this.paint(); // the canvas went unmeasurable mid-drag: put the vertex back where it was
      return true;
    }
    if (!press) return false;
    // a drag on empty canvas lays nothing but is still consumed, the host did not pan
    if (wandered || !flat) {
      this.paint();
      return true;
    }
    return this.tap(flat);
  }

  /** Key down and up, X is a held modifier. X is watched, never consumed */
  onKey(e: KeyboardEvent): boolean {
    if (!this.active) return false;
    if (e.key === "x" || e.key === "X") {
      this.xHeld = e.type !== "keyup";
      return false;
    }
    if (e.type === "keyup") return false;
    if (e.key === "Enter") return this.finish();
    if (e.key === "Escape") {
      if (this.draft.length) return this.finish();
      if (!this.sel) return false;
      this.sel = null;
      this.paint();
      return true;
    }
    if (e.key === "Backspace") {
      // Mid-draw it steps the draft back; with nothing being drawn it is the same as Delete, so a selected
      // wire goes rather than the part the editor would otherwise fall through to.
      if (!this.draft.length) return this.deleteSelected();
      this.draft = this.draft.slice(0, -1);
      this.recheck();
      this.paint();
      return true;
    }
    if (e.key === "Delete") return this.deleteSelected();
    return false;
  }

  /**
   * The selected wire's own width in millimetres, or null when it has none and takes the plan's tape.
   * Null too when no wire is selected, so the control reads "auto" rather than a stale number.
   */
  selectedWidthMm(): number | null {
    const w = this.wires().find((x) => x.id === this.sel);
    if (!w || !(w.width !== undefined && w.width > 0)) return null;
    const ctx = this.host.context();
    return (w.width * (ctx.tapeMm ?? TAPE_MM)) / ctx.tapeW;
  }

  /**
   * Give the selected wire a width of its own, in millimetres, or `null` to hand it back to the plan's tape.
   *
   * The range is {@link WIRE_MIN_MM}..{@link WIRE_MAX_MM}: a value outside it is clamped, not refused, so
   * typing 20 gets the widest wire there is. Anything that is not a number is refused. Like
   * {@link deleteSelected} it does nothing mid-draw, and answers whether it changed anything. The width is
   * stored in pattern units, the space every other wire dimension is in.
   */
  setSelectedWidthMm(mm: number | null): boolean {
    if (this.draft.length || !this.sel) return false;
    const ctx = this.host.context();
    let width: number | undefined;
    if (mm !== null) {
      if (!Number.isFinite(mm) || mm <= 0) return false;
      width = toFlat(Math.min(WIRE_MAX_MM, Math.max(WIRE_MIN_MM, mm)), ctx.tapeW, ctx.tapeMm ?? TAPE_MM);
    }
    const wires = this.wires();
    const at = wires.findIndex((w) => w.id === this.sel);
    if (at < 0 || wires[at]!.width === width) return false;
    const next = wires.map((w, i) => {
      if (i !== at) return w;
      const { width: _drop, ...rest } = w;
      return width === undefined ? rest : { ...rest, width };
    });
    this.commitWires(next);
    this.paint();
    return true;
  }

  /**
   * Delete the selected wire. Only ever the selected one, and only when nothing is part-drawn: a key
   * mid-draw is a slip, and taking a finished wire off the board because of one is not an edit the author
   * can see coming. False when there is nothing to delete, so the key falls through.
   */
  deleteSelected(): boolean {
    if (this.draft.length || !this.sel) return false;
    const wires = this.wires();
    const kept = wires.filter((w) => w.id !== this.sel);
    if (kept.length === wires.length) return false;
    this.sel = null;
    this.commitWires(kept);
    this.paint();
    return true;
  }

  // ---- gestures ------------------------------------------------------------

  /** A tap that stayed put: finish, select, or lay a vertex down. */
  /** Tap from the keyboard cursor, same as a pointer tap (#64) */
  tapAt(flat: Vec2): boolean {
    return this.active ? this.tap(flat) : false;
  }

  private tap(flat: Vec2): boolean {
    if (this.draft.length) {
      const last = resolveVertex(this.draft[this.draft.length - 1]!, this.host.context());
      if (last && dist(last, flat) <= this.host.snapRadiusFlat()) return this.finish();
      this.draft = [...this.draft, this.snap(flat)];
      this.cursor = flat;
      this.recheck();
      this.paint();
      return true;
    }
    const hit = this.wireAt(flat);
    if (hit) {
      this.sel = hit;
      this.paint();
      return true;
    }
    this.sel = null;
    this.draft = [this.snap(flat)];
    this.cursor = flat;
    this.recheck();
    this.paint();
    return true;
  }

  /** Commit the draft if it has two or more vertices, else drop it with no undo entry */
  private finish(): boolean {
    if (!this.draft.length) return false;
    const pts = this.draft;
    this.draft = [];
    this.cursor = null;
    this.draftFaults = [];
    if (pts.length < 2) {
      this.paint();
      return true;
    }
    const wire: ManualWire = { id: this.newId(), pts };
    const net = this.netOf(pts);
    if (net) wire.net = net;
    this.sel = wire.id;
    this.commitWires([...this.wires(), wire]);
    this.paint();
    return true;
  }

  /** Drop a dragged vertex where it lands, snapped so a pad attaches */
  private moveVertex(handle: Handle, flat: Vec2): void {
    const v = this.snap(flat);
    if (handle.wire === null) {
      this.draft = this.draft.map((p, i) => (i === handle.index ? v : p));
      this.recheck();
      this.paint();
      return;
    }
    this.commitWires(this.wires().map((w) => {
      if (w.id !== handle.wire) return w;
      const pts = w.pts.map((p, i) => (i === handle.index ? v : p));
      return this.renet({ ...w, pts });
    }));
    this.paint();
  }

  /** X+tap: remove a vertex, and the wire once too few are left */
  private dropVertex(handle: Handle): void {
    if (handle.wire === null) {
      this.draft = this.draft.filter((_, i) => i !== handle.index);
      this.recheck();
      this.paint();
      return;
    }
    const next: ManualWire[] = [];
    for (const w of this.wires()) {
      if (w.id !== handle.wire) {
        next.push(w);
        continue;
      }
      const pts = w.pts.filter((_, i) => i !== handle.index);
      if (pts.length < 2) {
        if (this.sel === w.id) this.sel = null;
        continue; // the last two points cannot lose one and still be copper
      }
      next.push(this.renet({ ...w, pts }));
    }
    this.commitWires(next);
    this.paint();
  }

  // ---- hit-testing and snapping -------------------------------------------

  /**
   * Snap by priority: part pad, LED leg, battery terminal, else none. Nearness only within a tier.
   * Returns a symbolic vertex so the wire follows a moved part. No grid.
   */
  private snap(at: Vec2): WireVertex {
    const r = this.host.snapRadiusFlat();
    for (const tier of this.snapTargets()) {
      const best = this.nearestVertex(tier, at, r);
      if (best) return best;
    }
    return { kind: "free", x: at.x, y: at.y };
  }

  /** Everything a wire can attach to, in snap priority order: pads, then LED legs, then battery terminals. */
  private snapTargets(): WireVertex[][] {
    const c = this.host.context().circuit;
    const pads: WireVertex[] = [];
    (c.parts ?? []).forEach((part, i) => {
      const fp = footprintById(part.component);
      if (!fp) return;
      // terminals only, mounting pegs carry no signal
      for (const [name] of terminals(fp)) pads.push({ kind: "pad", part: i, pad: name });
    });
    const legs: WireVertex[] = [];
    (c.leds ?? []).forEach((_, i) => {
      legs.push({ kind: "led", led: i, leg: 0 });
      legs.push({ kind: "led", led: i, leg: 1 });
    });
    const batt: WireVertex[] = c.battery
      ? [{ kind: "battery", side: "pwr" }, { kind: "battery", side: "gnd" }]
      : [];
    return [pads, legs, batt];
  }

  /** The nearest of these vertices to `at` within `r`, by where each one currently resolves. */
  private nearestVertex(list: WireVertex[], at: Vec2, r: number): WireVertex | null {
    const ctx = this.host.context();
    let best: WireVertex | null = null;
    let bestD = r;
    for (const v of list) {
      const p = resolveVertex(v, ctx);
      if (!p) continue; // dangling: the part is gone, or the hinge under the chip is
      const d = dist(p, at);
      if (d <= bestD) {
        bestD = d;
        best = v;
      }
    }
    return best;
  }

  /** Handle under a tap, on the draft or the selected wire only. Dangling vertices can be grabbed */
  private handleAt(at: Vec2): Handle | null {
    const r = this.host.snapRadiusFlat();
    let best: Handle | null = null;
    let bestD = r;
    const consider = (wire: string | null, pts: WireVertex[]): void => {
      this.place(wire, pts).forEach((p, index) => {
        if (!p) return;
        const d = dist(p.at, at);
        if (d > bestD) return;
        bestD = d;
        best = { wire, index };
      });
    };
    consider(null, this.draft);
    const sel = this.sel ? this.wires().find((w) => w.id === this.sel) : undefined;
    if (sel) consider(sel.id, sel.pts);
    return best;
  }

  /** The committed wire whose body a tap lands on, nearest first, or null. */
  private wireAt(at: Vec2): string | null {
    const ctx = this.host.context();
    let best: string | null = null;
    let bestD = this.host.snapRadiusFlat();
    for (const w of this.wires()) {
      const t = resolveWire(w, ctx);
      if (!t) continue;
      for (let i = 1; i < t.pts.length; i++) {
        const d = distToSeg(at, t.pts[i - 1]!, t.pts[i]!);
        if (d > bestD) continue;
        bestD = d;
        best = w.id;
      }
    }
    return best;
  }

  // ---- the circuit ---------------------------------------------------------

  private wires(): ManualWire[] {
    return this.host.circuit().wires ?? [];
  }

  private commitWires(wires: ManualWire[]): void {
    this.host.commit({ ...this.host.circuit(), wires });
  }

  /** Deterministic wire ids w1, w2, matching the modal */
  private newId(): string {
    const used = new Set(this.wires().map((w) => w.id));
    let n = 1;
    while (used.has(`w${n}`)) n++;
    return `w${n}`;
  }

  /**
   * Net a run of vertices is drawn on, first answer wins. Avoids false crosses-net errors.
   * LED legs name no net, the router picks which leg takes which rail.
   */
  private netOf(pts: WireVertex[]): string | undefined {
    const c = this.host.circuit();
    for (const v of pts) {
      if (v.kind === "battery") return v.side;
      if (v.kind !== "pad") continue;
      const t = (c.terminals ?? []).find((t) => t.part === v.part && t.pad === v.pad);
      if (t) return t.net;
    }
    return undefined;
  }

  /** Fill in an edited wire's inferred net, never overwriting one it has */
  private renet(w: ManualWire): ManualWire {
    if (w.net !== undefined) return w;
    const net = this.netOf(w.pts);
    return net ? { ...w, net } : w;
  }

  /** Re-check draft faults on vertex add, remove or move. Unnamed drafts check under DRAFT_ID */
  private recheck(): void {
    this.draftFaults = [];
    if (this.draft.length < 2) return;
    const ctx = this.host.context();
    const net = this.netOf(this.draft);
    const t = resolveWire({ id: DRAFT_ID, pts: this.draft, ...(net ? { net } : {}) }, ctx);
    if (t) this.draftFaults = checkWire(t, ctx, this.host.routed());
  }

  // ---- painting ------------------------------------------------------------

  /** Repaint the live layer, the only DOM written. Colours come from el-wire-* classes */
  paint(): void {
    if (!this.active) {
      this.host.live().innerHTML = "";
      return;
    }
    const items: SceneItem[] = [];
    const k = this.worldScale();
    const width = this.host.context().tapeW * k;
    const sel = this.sel ? this.wires().find((w) => w.id === this.sel) : undefined;
    const selPlaced = sel ? this.place(sel.id, sel.pts) : [];
    if (sel) {
      const pts = onWire(selPlaced);
      if (pts.length > 1) items.push({ kind: "wire", d: this.path(pts), cls: "el-wire-sel", width });
    }
    const draftPlaced = this.place(null, this.draft);
    const draft = onWire(draftPlaced);
    if (draft.length > 1) items.push({ kind: "wire", d: this.path(draft), cls: "el-wire-draft", width });
    // rubber band only while drawing
    if (draft.length && this.cursor && !this.drag) {
      const from = draft[draft.length - 1]!;
      items.push({ kind: "wire", d: this.path([from, this.cursor]), cls: "el-wire-band", width });
    }
    const r = Math.max(width * 0.6, 1);
    // dangling vertices get their own marker, the copper does not run through them
    for (const p of [...draftPlaced, ...selPlaced]) {
      if (!p) continue;
      const q = this.host.tp(p.at);
      items.push({ kind: "dot", x: q.x, y: q.y, r, cls: p.dangling ? "el-wire-dangling" : "el-wire-handle" });
    }
    for (const f of this.draftFaults) {
      const q = this.host.tp(f.at);
      items.push({ kind: "dot", x: q.x, y: q.y, r: r * 1.6, cls: "el-wire-fault" });
    }
    this.host.live().innerHTML = sceneSvg(items);
  }

  /** Screen position of each wire vertex, index-aligned. Dangling ones are inferred and flagged */
  private place(id: string | null, pts: WireVertex[]): (Placed | null)[] {
    const ctx = this.host.context();
    const out: (Placed | null)[] = pts.map((v, i) => {
      if (this.drag && this.drag.wire === id && this.drag.index === i && this.cursor) {
        return { at: this.cursor, dangling: false };
      }
      const p = resolveVertex(v, ctx);
      return p ? { at: p, dangling: false } : null;
    });
    const known = out.map((p, i) => (p ? i : -1)).filter((i) => i >= 0);
    if (!known.length || known.length === out.length) return out; // nothing to infer from, or nothing to infer
    for (let i = 0; i < out.length; i++) {
      if (!out[i]) out[i] = { at: this.inferAt(i, out, known), dangling: true };
    }
    return out;
  }

  /** Spot for dangling vertex i: between resolved neighbours, else extended or one snap radius off */
  private inferAt(i: number, at: (Placed | null)[], known: number[]): Vec2 {
    const first = known[0]!;
    const last = known[known.length - 1]!;
    const p = (j: number): Vec2 => at[j]!.at;
    if (i > first && i < last) {
      const l = known.filter((j) => j < i).pop()!;
      const r = known.find((j) => j > i)!;
      const t = (i - l) / (r - l);
      return { x: p(l).x + (p(r).x - p(l).x) * t, y: p(l).y + (p(r).y - p(l).y) * t };
    }
    const anchor = i < first ? first : last;
    const inner = i < first ? known[1] : known[known.length - 2];
    let step: Vec2 = { x: this.host.snapRadiusFlat() * 2, y: 0 };
    if (inner !== undefined) {
      const n = Math.abs(anchor - inner);
      const d = { x: (p(anchor).x - p(inner).x) / n, y: (p(anchor).y - p(inner).y) / n };
      if (Math.hypot(d.x, d.y) > 1e-9) step = d;
    }
    const n = Math.abs(i - anchor);
    return { x: p(anchor).x + step.x * n, y: p(anchor).y + step.y * n };
  }

  private path(pts: Vec2[]): string {
    return pts.map((p, i) => `${i ? "L" : "M"} ${ptStr(this.host.tp(p))}`).join(" ");
  }

  /** World units per flat unit, measured through tp (affine, so any unit step works) */
  private worldScale(): number {
    const a = this.host.tp({ x: 0, y: 0 });
    const b = this.host.tp({ x: 1, y: 0 });
    return dist(a, b) || 1;
  }
}

/** Placed vertices the copper runs through, dangling ones dropped as resolveWire does */
function onWire(placed: (Placed | null)[]): Vec2[] {
  return placed.filter((p): p is Placed => !!p && !p.dangling).map((p) => p.at);
}

function dist(a: Vec2, b: Vec2): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** Distance from p to segment ab, for hit-testing a wire */
function distToSeg(p: Vec2, a: Vec2, b: Vec2): number {
  const l2 = (b.x - a.x) ** 2 + (b.y - a.y) ** 2;
  if (l2 < 1e-18) return dist(p, a);
  const u = Math.max(0, Math.min(1, ((p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y)) / l2));
  return dist(p, { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u });
}
