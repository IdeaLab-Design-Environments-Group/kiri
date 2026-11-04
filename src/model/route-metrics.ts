/** Scores routing plans. Pure functions of laid copper, ranked by PlanKey via lexLess, worst fault first. */
import type { Vec2 } from "./electronics.js";
import type { PadPair, Trace2D } from "./trace-types.js";
import { stripWidths } from "./pad-landing.js";
import { TAPE_MM } from "./tape-width.js";
import {
  cross,
  isNearPolyline,
  isOrigin,
  polyCrosses,
  ptKey,
  intersection,
  len,
  mid,
  nearPolyline,
  segNearSeg,
  segPointDist,
  segsCross,
  segsMeet,
  stripsOverlap,
  sharesEnd,
  sub,
  unit,
} from "./trace-geometry.js";

/**
 * Plan quality as a tuple ranked worst fault first, compared by lexLess. Lower is better.
 * No amount of a lower tier may outweigh a higher one. Index 3 is a sum, see planRoutes.
 */
export type PlanKey = readonly [
  chips: number,
  terminals: number,
  crossings: number,
  defects: number,
  length: number,
];

/**
 * Whether a is strictly better than b, lexicographically.
 * upto limits the compared entries, e.g. 4 to ignore length. Equal keys give false.
 */
export function lexLess(a: PlanKey, b: PlanKey, upto: number = a.length): boolean {
  for (let i = 0; i < upto; i++) {
    if (a[i] !== b[i]) return a[i]! < b[i]!;
  }
  return false;
}

/** All entries zero, search can stop */
export function flawless(k: PlanKey): boolean {
  return k.every((v) => v === 0);
}

/** Count PWR×GND contacts. Any shared point counts, including touching waypoints and overlaps. */
export function countNetCrossings(traces: Trace2D[]): number {
  let n = 0;
  for (let i = 0; i < traces.length; i++) {
    for (let j = i + 1; j < traces.length; j++) {
      const A = traces[i]!, B = traces[j]!;
      if (A.net === B.net) continue; // same net may overlap freely: single-sided tape, one potential
      for (let a = 1; a < A.pts.length; a++) {
        for (let b = 1; b < B.pts.length; b++) {
          if (segsMeet(A.pts[a - 1]!, A.pts[a]!, B.pts[b - 1]!, B.pts[b]!)) n++;
        }
      }
    }
  }
  return n;
}

/** Different-net contacts at cut strip widths, plus meeting centrelines. Used for ranking only. */
export function countNetContacts(traces: Trace2D[], tapeW: number, pads: PadPair[], tapeMm = TAPE_MM): number {
  const ws = traces.map((t) => t.widths ?? stripWidths(t, t.width ?? tapeW, pads, tapeMm));
  let n = 0;
  for (let i = 0; i < traces.length; i++) {
    for (let j = i + 1; j < traces.length; j++) {
      const A = traces[i]!, B = traces[j]!;
      if (A.net === B.net) continue;
      for (let a = 1; a < A.pts.length; a++) {
        for (let b = 1; b < B.pts.length; b++) {
          const p = A.pts[a - 1]!, q = A.pts[a]!, c = B.pts[b - 1]!, d = B.pts[b]!;
          if (segsMeet(p, q, c, d)) { n++; continue; }
          const wa = Math.min(ws[i]![a - 1]!, ws[i]![a]!), wb = Math.min(ws[j]![b - 1]!, ws[j]![b]!);
          // a square-ended strip lies inside the round-ended one, so this far apart can't touch
          if (segNearSeg(p, q, c, d) >= (wa + wb) / 2) continue;
          if (stripsOverlap(p, q, c, d, wa, wb)) n++;
        }
      }
    }
  }
  return n;
}

/** Count traces running over an LED body */
export function countOverLed(traces: Trace2D[], pads: PadPair[]): number {
  let n = 0;
  for (const t of traces) {
    for (const p of pads) {
      if (p.pwr.x === 0 && p.pwr.y === 0 && p.gnd.x === 0 && p.gnd.y === 0) continue;
      // landing on its own pad is fine
      if (polyCrosses(t.pts, p.pwr, p.gnd)) n++;
    }
  }
  return n;
}

/**
 * Chips with tape under them: centreline within clear of the body, own pad landing allowed.
 * countOverLed misses these since it ignores tape width. Still violated on bundled models.
 */
export function countUnderLed(
  traces: Trace2D[],
  pads: PadPair[],
  clear: number,
  padR: number,
): number {
  let n = 0;
  for (const pad of pads) {
    if (isOrigin(pad.pwr) && isOrigin(pad.gnd)) continue;
    let bad = false;
    for (const t of traces) {
      // pad this run may land on: its rail's own, none for a declared net
      const own: Vec2 | null =
        t.net === "pwr" ? pad.pwr : t.net === "gnd" ? pad.gnd : null;
      for (let i = 1; i < t.pts.length && !bad; i++) {
        const a = t.pts[i - 1]!, b = t.pts[i]!;
        // a segment clear of the chip can't have a closer sample, so skip it. Margin absorbs rounding.
        if (segNearSeg(a, b, pad.pwr, pad.gnd) >= clear * (1 + 1e-9)) continue;
        const L = len(sub(b, a));
        const steps = Math.max(2, Math.ceil(L / (clear * 0.5)));
        for (let k = 0; k <= steps; k++) {
          const u = k / steps;
          const m = { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
          if (own && len(sub(m, own)) <= padR) continue; // landing on its own pad is expected
          if (segPointDist(pad.pwr, pad.gnd, m) < clear) { bad = true; break; }
        }
      }
      if (bad) break;
    }
    if (bad) n++;
  }
  return n;
}




/** Runs passing under the other net's battery terminal, which shorts the battery */
export function countUnderTerminal(
  traces: Trace2D[],
  term: PadPair,
  clear: number,
): number {
  let n = 0;
  for (const t of traces) {
    // a rail clears the other rail's terminal, a declared net clears both
    const forbidden =
      t.net === "pwr" ? [term.gnd] : t.net === "gnd" ? [term.pwr] : [term.pwr, term.gnd];
    for (let i = 1; i < t.pts.length; i++) {
      const a = t.pts[i - 1]!, b = t.pts[i]!;
      if (forbidden.some((f) => segPointDist(a, b, f) < clear)) {
        n++;
        break; // one fault per run is enough to report
      }
    }
  }
  return n;
}

/**
 * Length where PWR and GND lie on each other, sampled. Same-net overlap is fine.
 * Unsolved: both nets share one spine through the pattern.
 */
export function overlapLength(traces: Trace2D[], tol: number): number {
  // Each unordered pair of nets once. Counting per run would charge PWR/GND twice and change
  // the score the bus router relies on.
  const nets = [...new Set(traces.map((t) => t.net))];
  const pairs: [string, string][] = [];
  for (let i = 0; i < nets.length; i++) {
    for (let j = i + 1; j < nets.length; j++) {
      // PWR first for the rail pair so the sampled side stays the same
      const [a, b] = [nets[i]!, nets[j]!];
      pairs.push(b === "pwr" ? [b, a] : [a, b]);
    }
  }
  let shared = 0;
  for (const [from, to] of pairs) {
  const gnd = traces.filter((t) => t.net === to);
  for (const a of traces.filter((t) => t.net === from)) {
    for (let i = 1; i < a.pts.length; i++) {
      const p = a.pts[i - 1]!, q = a.pts[i]!;
      const L = len(sub(q, p));
      if (L < 1e-12) continue;
      const steps = Math.max(2, Math.ceil(L / tol));
      let hits = 0;
      for (let k = 0; k < steps; k++) {
        const u = (k + 0.5) / steps;
        const m = { x: p.x + (q.x - p.x) * u, y: p.y + (q.y - p.y) * u };
        if (gnd.some((b) => isNearPolyline(b.pts, m, tol))) hits++;
      }
      shared += (L * hits) / steps;
    }
  }
  }
  return shared;
}


/** Length a net lays within tol of a non-adjacent part of itself. Adjacent segments are skipped. */
export function selfOverlapLength(traces: Trace2D[], tol: number): number {
  let sum = 0;
  // every net present, so declared nets also pay for overlapping themselves
  for (const net of new Set(traces.map((t) => t.net))) {
    const mine = traces.filter((t) => t.net === net);
    for (let ti = 0; ti < mine.length; ti++) {
      const a = mine[ti]!;
      for (let i = 1; i < a.pts.length; i++) {
        const p = a.pts[i - 1]!, q = a.pts[i]!;
        const L = len(sub(q, p));
        if (L < 1e-12) continue;
        const steps = Math.max(2, Math.ceil(L / tol));
        let hits = 0;
        for (let k = 0; k < steps; k++) {
          const u = (k + 0.5) / steps;
          const m = { x: p.x + (q.x - p.x) * u, y: p.y + (q.y - p.y) * u };
          let near = false;
          for (let tj = 0; tj < mine.length && !near; tj++) {
            const b = mine[tj]!;
            for (let j = 1; j < b.pts.length && !near; j++) {
              if (tj === ti && Math.abs(j - i) <= 1) continue;
              const c = b.pts[j - 1]!, d = b.pts[j]!;
              // bounding-box reject before the distance test
              if (m.x < Math.min(c.x, d.x) - tol || m.x > Math.max(c.x, d.x) + tol) continue;
              if (m.y < Math.min(c.y, d.y) - tol || m.y > Math.max(c.y, d.y) + tol) continue;
              if (sharesEnd(p, q, c, d)) continue;
              if (segPointDist(c, d, m) <= tol) near = true;
            }
          }
          if (near) hits++;
        }
        sum += (L * hits) / steps;
      }
    }
  }
  return sum;
}


/** Joins where two runs of one net leave a point at a sharp angle. The wedge tears on weeding. */
export function countAcuteJoins(traces: Trace2D[], minAngle = Math.PI / 6): number {
  let n = 0;
  // every net present, for a bus circuit this is just {pwr, gnd}
  for (const net of new Set(traces.map((t) => t.net))) {
    const mine = traces.filter((t) => t.net === net);
    const at = new Map<string, Vec2[]>();
    for (const t of mine) {
      for (let i = 0; i < t.pts.length; i++) {
        const here = t.pts[i]!;
        const away = t.pts[i === 0 ? 1 : i - 1];
        if (!away) continue;
        const k = ptKey(here);
        at.set(k, [...(at.get(k) ?? []), { x: away.x - here.x, y: away.y - here.y }]);
      }
    }
    for (const dirs of at.values()) {
      for (let i = 0; i < dirs.length; i++) {
        for (let j = i + 1; j < dirs.length; j++) {
          const a = Math.atan2(dirs[i]!.y, dirs[i]!.x);
          const b = Math.atan2(dirs[j]!.y, dirs[j]!.x);
          let d = Math.abs(a - b);
          if (d > Math.PI) d = 2 * Math.PI - d;
          if (d < minAngle) n++;
        }
      }
    }
  }
  return n;
}

/**
 * Where two runs of one net cross, cut the redundant tail at the crossing.
 * Tails carrying a pad or terminal stay. Parallel runs are not trimmed.
 */
export function trimAtOwnJoins(traces: Trace2D[], required: Vec2[]): Trace2D[] {
  const needed = new Set(required.map(ptKey));
  const out = traces.map((t) => ({ ...t, pts: t.pts.slice() }));

  // junctions are required too, cutting one strands the run attached there
  const seen = new Map<string, number>();
  for (const t of out) {
    for (const k of new Set(t.pts.map(ptKey))) seen.set(k, (seen.get(k) ?? 0) + 1);
  }
  for (const [k, n] of seen) if (n > 1) needed.add(k);

  // trim the longest redundant tail first, rechecking each round
  for (;;) {
    let best: { i: number; fromEnd: boolean; cut: { index: number; at: Vec2 }; saved: number } | null = null;
    for (let i = 0; i < out.length; i++) {
      const t = out[i]!;
      const others = out.filter((o, k) => k !== i && o.net === t.net);
      if (!others.length) continue;
      for (const fromEnd of [true, false]) {
        const cut = firstJoin(t.pts, others, fromEnd);
        if (!cut) continue;
        const tail = fromEnd ? t.pts.slice(cut.index + 1) : t.pts.slice(0, cut.index + 1);
        if (!tail.length || tail.some((p) => needed.has(ptKey(p)))) continue;
        const from = fromEnd ? cut.at : cut.at;
        let saved = len(sub(tail[fromEnd ? 0 : tail.length - 1]!, from));
        for (let k = 1; k < tail.length; k++) saved += len(sub(tail[k]!, tail[k - 1]!));
        if (!best || saved > best.saved) best = { i, fromEnd, cut, saved };
      }
    }
    if (!best) break;
    const t = out[best.i]!;
    t.pts = best.fromEnd
      ? [...t.pts.slice(0, best.cut.index + 1), best.cut.at]
      : [best.cut.at, ...t.pts.slice(best.cut.index + 1)];
    // rebuild junctions each round as runs shorten
    const again = new Map<string, number>();
    for (const o of out) for (const k of new Set(o.pts.map(ptKey))) again.set(k, (again.get(k) ?? 0) + 1);
    for (const [k, n] of again) if (n > 1) needed.add(k);
  }

  return out.filter((t) => t.pts.length >= 2);
}



/** Crossing nearest the chosen end of pts: segment index before it and the point */
function firstJoin(
  pts: Vec2[],
  others: Trace2D[],
  fromEnd: boolean,
): { index: number; at: Vec2 } | null {
  const order = fromEnd
    ? [...Array(pts.length - 1).keys()].reverse()
    : [...Array(pts.length - 1).keys()];
  for (const i of order) {
    const a = pts[i]!, b = pts[i + 1]!;
    for (const o of others) {
      for (let j = 1; j < o.pts.length; j++) {
        const c = o.pts[j - 1]!, d = o.pts[j]!;
        if (!segsCross(a, b, c, d)) continue;
        const at = intersection(a, b, c, d);
        if (at) return { index: i, at };
      }
    }
  }
  return null;
}


/** Total copper length */
export function totalLength(traces: Trace2D[]): number {
  let s = 0;
  for (const t of traces) {
    for (let i = 1; i < t.pts.length; i++) s += len(sub(t.pts[i]!, t.pts[i - 1]!));
  }
  return s;
}

