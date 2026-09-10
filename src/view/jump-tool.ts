/**
 * Two-tap jump tool: one end per lip of a cut, Escape drops the draft. Follows wire-tool.ts.
 * Snapped ends are set back into the face so lands stay on material. Flat pattern units.
 */
import type { Vec2 } from "../model/electronics.js";
import { pairContaining, type FoldAdjacency, type LipPairFlat } from "../model/fold-adjacency.js";
import {
  manualJumps,
  resolveJump,
  type JumpContext,
  type ManualJump,
} from "../model/manual-jump.js";
import { checkJump, type JumpRuleContext } from "../model/jump-rules.js";
import { appendJump, removeJump } from "../model/circuit-commands.js";
import type { SheetSpec } from "../model/fold-strain.js";
import { TAPE_MM } from "../model/tape-width.js";
import { resolveVertex, type WireVertex } from "../model/manual-wire.js";
import type { WireFault } from "../model/wire-rules.js";
import { dist, netOf, snapVertex } from "./wire-snap.js";
import { ptStr, sceneSvg, type SceneItem } from "./pcb-scene.js";
import type { WireHost } from "./wire-tool.js";

/** WireHost plus fold adjacency and the sheet. drawnJumps keeps the jump list owned by the editor */
export interface JumpHost extends WireHost {
  /** Lips the folded artifact brings together, foldAdjacency(fold, faces) */
  adjacency(): FoldAdjacency;
  /** Sheet material, for the weed floor in the land clash rule */
  sheet(): SheetSpec;
  drawnJumps(): ManualJump[];
}

/**
 * Setback of a snapped end from its lip, in tape widths. Must be over 0.5 so the land stays on material
 * and under 1 so pairContaining still sees the end on that lip.
 */
const LIP_SETBACK_TAPES = 0.6;

/** Max press drift for a tap in px, same as the modal and wire-tool.ts */
const TAP_SLOP = 5;

export class JumpTool {
  private active = false;
  /** First end once tapped, null when no jump is in progress */
  private draft: WireVertex | null = null;
  /** Pointer position in flat units, the rubber band's loose end */
  private cursor: Vec2 | null = null;
  private sel: string | null = null;
  /** An in-flight press: where it started and how far it has wandered, to tell a tap from a drag. */
  private press: { x: number; y: number; moved: number } | null = null;
  private faultList: WireFault[] = [];

  constructor(private readonly host: JumpHost) {}

  /** Arm or disarm. Disarming drops a half-drawn jump */
  setActive(on: boolean): void {
    if (on === this.active) return;
    this.active = on;
    this.draft = null;
    this.cursor = null;
    this.press = null;
    if (!on) {
      this.sel = null;
      this.faultList = [];
    }
    this.paint();
  }

  /** Selected committed jump id */
  selected(): string | null {
    return this.sel;
  }

  /** One end placed, the other not */
  drawing(): boolean {
    return this.draft !== null;
  }

  /** Faults on the jump last committed or selected */
  faults(): WireFault[] {
    return this.faultList;
  }

  // ---- pointer -------------------------------------------------------------

  onPointerDown(e: PointerEvent): boolean {
    if (!this.active || e.button !== 0) return false;
    if (!this.host.clientToFlat(e)) return false;
    this.press = { x: e.clientX, y: e.clientY, moved: 0 };
    return true;
  }

  onPointerMove(e: PointerEvent): boolean {
    if (!this.active) return false;
    if (this.press) {
      this.press.moved += Math.abs(e.clientX - this.press.x) + Math.abs(e.clientY - this.press.y);
      this.press.x = e.clientX;
      this.press.y = e.clientY;
    }
    if (this.draft) {
      // The whole of a move: drag the rubber band, read no plan and commit nothing.
      this.cursor = this.host.clientToFlat(e);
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
    if (!press) return false;
    // a press that moved is a drag and places nothing, still consumed so the host does not pan
    if (press.moved >= TAP_SLOP || !flat) {
      this.paint();
      return true;
    }
    return this.tap(flat);
  }

  /** Keys: only Escape and Delete. A jump ends on its second tap, so no Enter or Backspace */
  onKey(e: KeyboardEvent): boolean {
    if (!this.active || e.type === "keyup") return false;
    if (e.key === "Escape") {
      if (this.draft) {
        this.draft = null;
        this.cursor = null;
        this.paint();
        return true;
      }
      if (!this.sel) return false;
      this.sel = null;
      this.faultList = [];
      this.paint();
      return true;
    }
    if (e.key === "Delete") {
      // Delete is ignored mid-draw, Escape drops a draft
      if (this.draft || !this.sel) return false;
      const id = this.sel;
      if (!this.jumps().some((j) => j.id === id)) return false;
      this.sel = null;
      this.faultList = [];
      this.host.commit(removeJump(id).apply(this.host.circuit()));
      this.paint();
      return true;
    }
    return false;
  }

  // ---- gestures ------------------------------------------------------------

  /** Tap: place the first end, or the second and commit */
  private tap(flat: Vec2): boolean {
    if (this.draft) return this.finish(flat);
    const hit = this.jumpAt(flat);
    if (hit) {
      this.sel = hit;
      this.recheck();
      this.paint();
      return true;
    }
    this.sel = null;
    this.faultList = [];
    this.draft = this.snap(flat);
    this.cursor = flat;
    this.paint();
    return true;
  }

  /** Second tap: commit via circuit-commands.ts (R10). Net comes from the ends like a wire, see netOf */
  private finish(flat: Vec2): boolean {
    const a = this.draft;
    this.draft = null;
    this.cursor = null;
    if (!a) return false;
    const b = this.snap(flat);
    const jump: ManualJump = { id: this.newId(), a, b };
    const net = netOf([a, b], this.host.circuit());
    if (net) jump.net = net;
    this.sel = jump.id;
    this.host.commit(appendJump(jump).apply(this.host.circuit()));
    this.recheck();
    this.paint();
    return true;
  }

  // ---- hit-testing and snapping -------------------------------------------

  /** Snap a tap: wire tool targets first, then nearest cut lip, else a free vertex */
  private snap(at: Vec2): WireVertex {
    const ctx = this.host.context();
    const r = this.host.snapRadiusFlat();
    const v = snapVertex(at, ctx, r);
    if (v.kind !== "free") return v;
    return this.lipVertex(at, r) ?? v;
  }

  /** Nearest lip within r, set back into its face, see LIP_SETBACK_TAPES */
  private lipVertex(at: Vec2, r: number): WireVertex | null {
    const adj = this.host.adjacency();
    const hit = pairContaining(adj, at, r);
    if (!hit) return null;
    const pair = adj.pairs[hit.pair];
    if (!pair) return null;
    const lip = lipOf(pair, hit.side);
    const on = {
      x: lip[0].x + (lip[1].x - lip[0].x) * hit.u,
      y: lip[0].y + (lip[1].y - lip[0].y) * hit.u,
    };
    const ctx = this.host.context();
    const face = ctx.faces[hit.side === "A" ? pair.faceA : pair.faceB];
    if (!face) return { kind: "free", x: on.x, y: on.y };
    const dx = face.centroid.x - on.x, dy = face.centroid.y - on.y;
    const L = Math.hypot(dx, dy);
    if (L < 1e-9) return { kind: "free", x: on.x, y: on.y };
    const back = LIP_SETBACK_TAPES * ctx.tapeW;
    return { kind: "free", x: on.x + (dx / L) * back, y: on.y + (dy / L) * back };
  }

  /** Committed jump with an end under the tap, nearest first, or null */
  private jumpAt(at: Vec2): string | null {
    const ctx = this.jumpContext();
    let best: string | null = null;
    let bestD = this.host.snapRadiusFlat();
    for (const j of this.jumps()) {
      const r = resolveJump(j, ctx);
      if (!r) continue;
      for (const p of [r.a, r.b]) {
        const d = dist(p, at);
        if (d > bestD) continue;
        bestD = d;
        best = j.id;
      }
    }
    return best;
  }

  // ---- the circuit ---------------------------------------------------------

  private jumps(): ManualJump[] {
    return this.host.drawnJumps();
  }

  /** Deterministic jump id, `j1`, `j2` */
  private newId(): string {
    const used = new Set(this.jumps().map((j) => j.id));
    let n = 1;
    while (used.has(`j${n}`)) n++;
    return `j${n}`;
  }

  private jumpContext(): JumpContext {
    return { ...this.host.context(), adjacency: this.host.adjacency() };
  }

  private ruleContext(): JumpRuleContext {
    const ctx = this.host.context();
    return {
      adjacency: this.host.adjacency(),
      tapeW: ctx.tapeW,
      tapeMm: ctx.tapeMm ?? TAPE_MM,
      sheet: this.host.sheet(),
      faces: ctx.faces,
    };
  }

  /**
   * Recheck the selected jump's faults on commit or select, never on move since routed() is expensive.
   * Its own lands are excluded, see checkJump.
   */
  private recheck(): void {
    this.faultList = [];
    const id = this.sel;
    if (!id) return;
    const mine = this.jumps().find((j) => j.id === id);
    if (!mine) return;
    const ctx = this.jumpContext();
    const j = resolveJump(mine, ctx);
    if (!j) return;
    const others = manualJumps(ctx).filter((o) => o.id !== id);
    this.faultList = checkJump(j, this.ruleContext(), this.host.routed().traces, others);
  }

  // ---- painting ------------------------------------------------------------

  /** Repaint the live layer: peer lip, first end, rubber band, selected ends and faults */
  paint(): void {
    if (!this.active) {
      this.host.live().innerHTML = "";
      return;
    }
    const items: SceneItem[] = [];
    const k = this.worldScale();
    const ctx = this.host.context();
    const width = ctx.tapeW * k;
    const peer = this.draft ? this.peerLip() : null;
    if (peer) {
      items.push({
        kind: "wire",
        d: `M ${ptStr(this.host.tp(peer[0]))} L ${ptStr(this.host.tp(peer[1]))}`,
        cls: "el-jump-peer",
        width,
      });
    }
    const r = Math.max(width * 0.6, 1);
    const at = this.draft ? this.place(this.draft) : null;
    if (at) {
      const q = this.host.tp(at);
      items.push({ kind: "dot", x: q.x, y: q.y, r, cls: "el-wire-handle" });
      if (this.cursor) {
        items.push({
          kind: "wire",
          d: `M ${ptStr(q)} L ${ptStr(this.host.tp(this.cursor))}`,
          cls: "el-wire-band",
          width,
        });
      }
    }
    const sel = this.sel ? this.jumps().find((j) => j.id === this.sel) : undefined;
    const resolved = sel ? resolveJump(sel, this.jumpContext()) : null;
    if (resolved) {
      for (const p of [resolved.a, resolved.b]) {
        const q = this.host.tp(p);
        items.push({ kind: "dot", x: q.x, y: q.y, r, cls: "el-wire-handle" });
      }
    }
    for (const f of this.faultList) {
      const q = this.host.tp(f.at);
      items.push({ kind: "dot", x: q.x, y: q.y, r: r * 1.6, cls: "el-wire-fault" });
    }
    this.host.live().innerHTML = sceneSvg(items);
  }

  /** Lip the first end welds to, or null. Reach is one tape width, same as resolveJump */
  private peerLip(): [Vec2, Vec2] | null {
    const at = this.draft ? this.place(this.draft) : null;
    if (!at) return null;
    const adj = this.host.adjacency();
    const hit = pairContaining(adj, at, this.host.context().tapeW);
    if (!hit) return null;
    const pair = adj.pairs[hit.pair];
    return pair ? lipOf(pair, hit.side === "A" ? "B" : "A") : null;
  }

  /** Current position of a stored end, or null if its target is gone */
  private place(v: WireVertex): Vec2 | null {
    return resolveVertex(v, this.host.context());
  }

  /** World units per flat unit, measured through tp like wire-tool.ts */
  private worldScale(): number {
    return dist(this.host.tp({ x: 0, y: 0 }), this.host.tp({ x: 1, y: 0 })) || 1;
  }
}

/** Lip of pair on the given side */
function lipOf(pair: LipPairFlat, side: "A" | "B"): [Vec2, Vec2] {
  return side === "A" ? pair.lipA : pair.lipB;
}
