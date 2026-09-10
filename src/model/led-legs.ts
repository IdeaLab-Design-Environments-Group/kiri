/**
 * Copper under each LED leg, laid after the bus is routed: extends a run ending on the pad or adds a strip.
 * Pure planar geometry on flat-pattern mm, kept out of electronics-routing.ts.
 */
import { add, near, scale, sub, unit } from "./trace-geometry.js";
import type { PadPair, Trace2D } from "./trace-types.js";
import type { Target } from "./led-tour.js";

/**
 * Copper under each LED leg, laid as an extension of the rail that ends on the pad.
 * Always laid, outboard of where the rail stops, skipped where the rail already runs down the leg.
 */
export function seatLedLegs(laid: Trace2D[], targets: Target[], pads: PadPair[]): Trace2D[] {
  // Worked on a copy: `laid` is the routed set and the caller still holds it.
  const runs: Trace2D[] = laid.map((t) => ({ ...t, pts: [...t.pts] }));
  for (const t of targets) {
    const pair = pads[t.slot];
    if (!pair?.component) continue;
    for (const net of ["pwr", "gnd"] as const) {
      const own = net === "pwr" ? pair.pwr : pair.gnd;
      const mate = net === "pwr" ? pair.gnd : pair.pwr;
      const axis = unit(sub(own, mate));
      const anchor = add(own, scale(axis, t.reach));
      const already = runs.some(
        (r) =>
          r.net === net &&
          r.pts.some(
            (p, i) =>
              i > 0 &&
              ((near(p, own) && near(r.pts[i - 1]!, anchor)) ||
                (near(p, anchor) && near(r.pts[i - 1]!, own))),
          ),
      );
      if (already) continue;
      // Extend the run ending on this pad, but only if the leg continues the run's direction.
      // A run arriving from outboard would fold back and spike copper into the chip's body gap.
      const host = runs.find((r) => r.net === net && (near(r.pts[0]!, own) || near(r.pts[r.pts.length - 1]!, own)));
      if (host) {
        const atEnd = near(host.pts[host.pts.length - 1]!, own);
        const prev = atEnd ? host.pts[host.pts.length - 2] : host.pts[1];
        // Which way the run was travelling as it arrived, against the way the leg goes.
        const came = prev ? unit(sub(own, prev)) : axis;
        const carriesOn = came.x * axis.x + came.y * axis.y > 0;
        if (carriesOn) {
          if (atEnd) host.pts.push(anchor);
          else host.pts.unshift(anchor);
          continue;
        }
        // Run reaches the pad at an angle, so its square end cap pokes into the body gap.
        // Bring the last stretch onto the LED axis so the cap sits square to the gap.
        if (prev && Math.abs(came.x * axis.x + came.y * axis.y) < 0.999) {
          // outboard side, inboard would lay copper across the gap
          const along = anchor;
          if (atEnd) host.pts.splice(host.pts.length - 1, 0, along);
          else host.pts.splice(1, 0, along);
        }
      } else {
        // Separate full-width stub along the leg where no run ends on this pad.
        // A run passing the pad is narrowed by landingWidth, which leaves the pad under-covered.
        runs.push({ net, pts: [own, anchor] });
      }
    }
  }
  return runs;
}

