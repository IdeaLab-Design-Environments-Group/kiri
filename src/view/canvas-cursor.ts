/**
 * Keyboard cursor for the electronics canvas (#64). Arrows move it (Shift for bigger steps), Enter or
 * Space taps like a pointer. Lives in viewBox space and stays inside the visible window.
 */
import type { Vec2 } from "../model/electronics.js";

/** What the cursor needs from its canvas, all in world (viewBox) coordinates */
export interface CursorHost {
  /** The window of the canvas on screen. */
  view(): { x: number; y: number; w: number; h: number };
  /** Where a newly focused cursor starts: the middle of the pattern. */
  home(): Vec2;
  /** Tap at this point, same as a pointer tap */
  tap(at: Vec2): void;
  /** Short sentence on what is under the cursor and what Enter would do */
  describe(at: Vec2): string;
  /** Extra SVG marks under the cursor, e.g. the fold a tap would seat on */
  marks(at: Vec2): string;
  /** Group to draw into and line to describe in, re-read every paint */
  layer(): { innerHTML: string } | null;
  say(text: string): void;
}

/** Arrow steps across the visible window */
const STEPS_ACROSS = 60;
/** How much further a Shift+arrow goes. */
const BIG_STEP = 6;

const MOVES: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
};

export class CanvasCursor {
  /** Where the cursor is, or was when the canvas last had focus. */
  private at: Vec2 | null = null;
  private shown = false;

  constructor(private readonly host: CursorHost) {}

  /** Where the cursor is, or null while the canvas does not have focus. */
  where(): Vec2 | null {
    return this.shown ? this.at : null;
  }

  /** One arrow press, in world units. */
  step(): number {
    return this.host.view().w / STEPS_ACROSS;
  }

  /** Show on focus, at the last spot if still in view */
  show(): void {
    this.shown = true;
    this.at = this.clamp(this.at ?? this.host.home());
    this.paint();
  }

  /** Hide on blur, remembering the position */
  hide(): void {
    this.shown = false;
    this.paint();
  }

  /** Handle arrows, Enter and Space, returns false for keys the editor owns */
  onKey(e: { key: string; shiftKey?: boolean; preventDefault?(): void }): boolean {
    if (!this.shown) this.show();
    const move = MOVES[e.key];
    if (move) {
      const d = this.step() * (e.shiftKey ? BIG_STEP : 1);
      this.at = this.clamp({ x: this.at!.x + move[0] * d, y: this.at!.y + move[1] * d });
      e.preventDefault?.(); // or the page scrolls under the cursor
      this.paint();
      return true;
    }
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault?.();
      this.host.tap(this.at!);
      this.paint();
      return true;
    }
    return false;
  }

  /** Redraw after a move or a canvas repaint */
  paint(): void {
    const layer = this.host.layer();
    const at = this.where();
    if (!at) {
      if (layer) layer.innerHTML = "";
      this.host.say("");
      return;
    }
    const v = this.host.view();
    const r = Math.min(v.w, v.h) / 40;
    if (layer) {
      layer.innerHTML = this.host.marks(at) +
        `<g class="el-cursor-mark">` +
        `<circle cx="${at.x}" cy="${at.y}" r="${r}" />` +
        `<path d="M${at.x - 2 * r} ${at.y}H${at.x + 2 * r}M${at.x} ${at.y - 2 * r}V${at.y + 2 * r}" />` +
        `</g>`;
    }
    this.host.say(this.host.describe(at));
  }

  /** Keep a point inside the visible window. */
  private clamp(p: Vec2): Vec2 {
    const v = this.host.view();
    return {
      x: Math.min(v.x + v.w, Math.max(v.x, p.x)),
      y: Math.min(v.y + v.h, Math.max(v.y, p.y)),
    };
  }
}

/** What is under the cursor, for describeSpot */
export interface Spot {
  /** Armed tool: led, battery, wire, or a library part name */
  tool: string;
  /** Parts across a fold (gap) or on a tile (free) */
  mode: "gap" | "free";
  /** Label of the placed part under the cursor, if any */
  onPart: string | null;
  /** A fold is in reach, so a tap would seat across it */
  onFold: boolean;
  /** Whether the cursor is over the sheet at all. */
  onTile: boolean;
}

/** Live-region sentence: where the cursor is and what Enter would do */
export function describeSpot(s: Spot): string {
  if (s.tool === "wire") {
    return s.onTile
      ? "On the sheet. Space lays a wire point here; Enter finishes the wire."
      : "Off the sheet. Move onto the pattern to lay a wire point.";
  }
  if (s.onPart) return `On ${s.onPart}. Enter picks it up; then R turns it and Delete removes it.`;
  if (s.tool === "battery") {
    return s.onTile ? "On a tile. Enter puts the battery here." : "Off the sheet. Move onto a tile for the battery.";
  }
  const what = s.tool === "led" ? "an LED" : s.tool;
  if (s.mode === "gap") {
    if (s.onFold) return `On a fold. Enter places ${what} across it.`;
    return s.onTile ? "On a tile, away from every fold. Move closer to a fold to place across it." : "Off the sheet.";
  }
  return s.onTile ? `On a tile. Enter places ${what} here.` : "Off the sheet. Move onto a tile.";
}
