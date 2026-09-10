/** Where a tap attaches, shared by the wire and jump tools. Pure, flat pattern units */
import type { Circuit, Vec2 } from "../model/electronics.js";
import { resolveVertex, type WireContext, type WireVertex } from "../model/manual-wire.js";
import { terminals } from "../model/footprint.js";
import { footprintById } from "../model/library.js";

export function dist(a: Vec2, b: Vec2): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/**
 * Snap by priority: part pad, LED leg, battery terminal, else none. Nearness only within a tier.
 * Returns a symbolic vertex so the wire follows a moved part. No grid.
 */
export function snapVertex(at: Vec2, ctx: WireContext, r: number): WireVertex {
  for (const tier of snapTargets(ctx.circuit)) {
    const best = nearestVertex(tier, at, r, ctx);
    if (best) return best;
  }
  return { kind: "free", x: at.x, y: at.y };
}

/** Everything a wire can attach to, in snap priority order: pads, then LED legs, then battery terminals. */
export function snapTargets(c: Circuit): WireVertex[][] {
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
export function nearestVertex(
  list: WireVertex[],
  at: Vec2,
  r: number,
  ctx: WireContext,
): WireVertex | null {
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

/**
 * Net a run of vertices is drawn on, first answer wins. Avoids false crosses-net errors.
 * LED legs name no net, the router picks which leg takes which rail.
 */
export function netOf(pts: WireVertex[], c: Circuit): string | undefined {
  for (const v of pts) {
    if (v.kind === "battery") return v.side;
    if (v.kind !== "pad") continue;
    const t = (c.terminals ?? []).find((t) => t.part === v.part && t.pad === v.pad);
    if (t) return t.net;
  }
  return undefined;
}
