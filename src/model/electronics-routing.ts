/**
 * Copper tape auto-router. Two-rail bus: one 2-opted tour past every LED, PWR and GND on either side.
 * The router picks each LED's polarity, reported in RoutedCircuit.pads. Flat pattern mm.
 */
import {
  type Battery,
  type Circuit,
  type FlatFace,
  type GapEdge,
  type PlacedPart,
  type Vec2,
  dist2,
  gapForLed,
  pointInFace,
} from "./electronics.js";
import { DEFAULT_PRINT_SIZE } from "./stl-export.js";
import { RESISTOR, SPDT, acrossPart, inlineTerminals, padAxis } from "./parts.js";
import { footprintById } from "./library.js";
import {
  DEFAULT_SHEET,
  creaseCostFraction,
  STRAIN_BAND_CAP,
  maxTraceWidthMm,
  minWebMm,
  overStrainLimit,
  type SheetSpec,
} from "./fold-strain.js";
import { CALIBRATED_DEMAND, tapeMmForDemand, traceDemand } from "./tape-demand.js";
import { padsOnFolds, resolveNetlist, type NetlistFault } from "./netlist.js";
import { planNets, type RoutedNet } from "./net-routing.js";
import { manualTraces, wireShorts } from "./manual-wire.js";
import { type Box, type Footprint, type Pad, padAt, padSize } from "./footprint.js";
import {
  add,
  cross,
  crossesAny,
  dedupe,
  distToSeg,
  intersection,
  isOrigin,
  leftOf,
  len,
  mid,
  near,
  nearPolyline,
  patternDiag,
  polyCrosses,
  ptKey,
  scale,
  segNearSeg,
  segPointDist,
  segsCross,
  sharesEnd,
  sideOf,
  sub,
  trimEnd,
  unit,
} from "./trace-geometry.js";

/** Re-exported so callers can keep importing geometry from here */
import type {
  Corridor,
  ResistorSpan,
  LedSeat,
  PadField,
  PadPair,
  PartFit,
  PartPlacement,
  PartSpan,
  Terminals,
  Trace2D,
} from "./trace-types.js";

/** Plan types from trace-types.ts, re-exported */
export type {
  Corridor,
  LedSeat,
  PadField,
  PadPair,
  PartFit,
  PartPlacement,
  PartSpan,
  ResistorSpan,
  Terminals,
  Trace2D,
} from "./trace-types.js";

export { crossesAny, patternDiag, ptKey, segsCross, stripsOverlap } from "./trace-geometry.js";
import { type Target, nearestTour, tourOf, twoOpt } from "./led-tour.js";
import { asTree, dodgeChips, junctions, straighten } from "./trace-shaping.js";
import {
  SWITCH_PITCH_MM,
  SWITCH_ROW_MM,
  breakAndSeat,
  breakForResistors,
  breakRuns,
  byComponent,
  clearOfOtherNet,
  idleSide,
  landsBypass,
  neckFor,
  partFit,
  splitRun,
  switchLand,
  turnRound,
} from "./part-fit.js";

/** Part seating from part-fit.ts */
export {
  RESISTOR_MM,
  SWITCH_GAP_MM,
  SWITCH_KEEPOUT_MM,
  SWITCH_NECK_MM,
  SWITCH_PITCH_MM,
  SWITCH_ROW_MM,
  acrossRun,
  breakForResistors,
  breakRuns,
  freeSpan,
  partFit,
} from "./part-fit.js";
import {
  TERMINAL_TOLL,
  buildCorridor,
  chordKey,
  corridorPath,
  crossesSeam,
  reachableFaces,
  seamsOf,
  tapeOnBody,
} from "./corridor.js";

/** Travel graph and search from corridor.ts */
export {
  buildCorridor,
  corridorPath,
  reachableFaces,
  searchCorridor,
  seamCrossing,
  tapeOffBodyAt,
  tapeOnBody,
} from "./corridor.js";
import { DEFAULT_LED, batteryTerminals, ledSeat, seatLed } from "./pad-landing.js";

/** Landings, LED seats and battery terminals from pad-landing.ts */
export {
  DEFAULT_LED,
  batteryTerminals,
  landingWidth,
  landingWidthFor,
  ledSeat,
  narrowedTo,
  padRoomFor,
  seatLed,
  stripWidths,
  terminalHalfWidth,
} from "./pad-landing.js";
import {
  FOLD_PENALTY_FRAC,
  LED_GAP_FRAC,
  MIN_LAND_FRAC,
  MIN_WEED_MM,
  PRINT_SHEET_MM,
  TAPE_MM,
  tapeMmFor,
  tapeWidthFor,
  weedGapFor,
} from "./tape-width.js";

/** Tape width and weeding floor from tape-width.ts */
export {
  FOLD_PENALTY_FRAC,
  LED_GAP_FRAC,
  MIN_LAND_FRAC,
  MIN_WEED_MM,
  PRINT_SHEET_MM,
  TAPE_MM,
  tapeMmFor,
  tapeWidthFor,
  weedGapFor,
} from "./tape-width.js";
import {
  countAcuteJoins,
  countNetContacts,
  countNetCrossings,
  countOverLed,
  countUnderLed,
  countUnderTerminal,
  flawless,
  lexLess,
  overlapLength,
  selfOverlapLength,
  totalLength,
  trimAtOwnJoins,
  type PlanKey,
} from "./route-metrics.js";

/** Plan scoring from route-metrics.ts */
export {
  countAcuteJoins,
  countNetContacts,
  countNetCrossings,
  countOverLed,
  countUnderLed,
  countUnderTerminal,
  lexLess,
  overlapLength,
  selfOverlapLength,
  totalLength,
  trimAtOwnJoins,
  type PlanKey,
} from "./route-metrics.js";

/** One strip of copper tape: centreline and net */
export interface RoutedCircuit {
  traces: Trace2D[];
  /** Aligned with circuit.leds, unroutable ones get zeroed pads */
  pads: PadPair[];
  /** LEDs with no copper: no battery, no gap, no path, or no seat (see seatLed). Their pads are zeroed. */
  unreachable: number[];
  /** Where each resistor landed: the two ends of the break its leads bridge */
  resistors: PartSpan[];
  /** Same for each switch: the break between its second and third pin */
  switches: PartSpan[];
  /** Every other library part, with the component id it was placed from. Empty array if none. */
  parts: PartPlacement[];
  /** Per declared net: copper laid and unreached terminals. Empty if the circuit has no nets. */
  nets: RoutedNet[];
  /** Netlist faults, separate from routing faults. Always an array. */
  netFaults: NetlistFault[];
  /**
   * Whether the plan's circuit had a battery. Recorded since the live circuit may be newer than the plan.
   * Missing reads as no battery.
   */
  battery?: boolean;
  /** Battery tile too narrow for its pads, which overhang it. See batteryTerminals. */
  batteryOverhang?: true;
  /** LEDs whose package does not fit their hinge. Subset of unreachable, since the fix differs. */
  unseated: number[];
}

/** Where a placed library part landed */
export const EMPTY_ROUTE: RoutedCircuit = {
  traces: [], pads: [], unreachable: [], unseated: [], resistors: [], switches: [], parts: [], nets: [], netFaults: [],
};

/** Extra cost to pass a hinge with an LED on it. Finite so dead-end tiles stay reachable. */
/** Pad step-off and max shortcut reach toward the mate pad, as fractions of the LED's pad gap */
const PAD_STEP_OFF = 0.5;
const PAD_INTRUDE_MAX = 0.35;

/** Max fold a landing may make to come in along the chip axis, as a cosine. -1 straight, +1 doubled back. */
const LANDING_FOLD_MAX = 0.3;

/** Cost factor for stepping along this net's own tape, so branches merge into the trunk */
const BRANCH_GAIN = 0.25;

/** Cost multiplier for routing in the other net's lane, tuned for 3.25mm tape */
const LANE_TOLL = 3;

/** Cost to pass the other net's battery terminal. Large (shorts the source), finite so it stays reachable. */
interface Rail {
  /** One polyline per branch, each starting at a point the net already reached */
  paths: Vec2[][];
  used: Map<string, number>;
}

/** Plan copper for circuit. Deterministic, since preview and SVG export route separately and must agree. */
export function planRoutes(
  faces: FlatFace[],
  gaps: GapEdge[],
  circuit: Circuit,
  /** Sheet size a scale-less pattern is cut at. All clearances scale from it via the tape width. */
  sheetMm: number = PRINT_SHEET_MM,
  /** Substrate sheet: sets crease cost, max tape width and net clearance. See creaseFraction, fold-strain.ts */
  sheet: SheetSpec = DEFAULT_SHEET,
  /** Crease price as a fraction of the bbox diagonal. 0 gives a length-only baseline. */
  creasePenaltyFrac: number = FOLD_PENALTY_FRAC,
  /**
   * Cap on crease severity bands minimised before cost, see fold-strain.ts strainBand.
   * 0 turns bands off for a baseline. On by default at STRAIN_BAND_CAP.
   */
  bandCap: number = STRAIN_BAND_CAP,
  graded: boolean = true,
): RoutedCircuit {
  // append new optional params, never insert: an inserted one compiles and silently gets the wrong argument
  const pads: PadPair[] = circuit.leds.map(() => ({ pwr: { x: 0, y: 0 }, gnd: { x: 0, y: 0 } }));
  const unreachable: number[] = [];
  const battery: Battery | null = circuit.battery;
  if (!battery || !faces[battery.face]) {
    circuit.leds.forEach((_, i) => unreachable.push(i));
    // still route the netlist, it needs no battery
    const only = routeDeclaredNets(
      circuit, faces, gaps, tapeWidthFor(faces, sheetMm, sheet, circuit), [], sheet,
      tapeMmFor(faces, sheetMm, sheet, circuit),
    );
    return {
      traces: only.traces, pads, unreachable, unseated: [], resistors: [], switches: [], parts: [],
      nets: only.nets, netFaults: only.faults, battery: !!circuit.battery,
    };
  }

  const diag = patternDiag(faces);
  const tapeW = tapeWidthFor(faces, sheetMm, sheet, circuit); // tape in this pattern's units, see tapeWidthFor
  // tapeMm from the same call as tapeW, their ratio converts every mm figure below
  const tapeMm = tapeMmFor(faces, sheetMm, sheet, circuit);
  const centre = faces[battery.face]!.centroid;
  const term = batteryTerminals(centre, diag, faces[battery.face]!.poly, tapeW);

  // wirable LEDs, skip a missing gap or a part that does not seat (seatLed)
  const targets: Target[] = [];
  const unseated: number[] = [];
  const seatedSpans: [Vec2, Vec2][] = [];
  circuit.leds.forEach((led, slot) => {
    const gap = gapForLed(gaps, led);
    const seat = ledSeat(led.component);
    let legs = gap && seat ? seatLed(gap, faces, seat, tapeW, tapeMm) : null;
    // legs are laid unchecked after routing, so keep the whole leg span a tape width off earlier LEDs
    if (legs && seat) {
      const reach = (seat.padW * tapeW) / tapeMm;
      const axis = unit(sub(legs[0], legs[1]));
      const span: [Vec2, Vec2] = [add(legs[0], scale(axis, reach)), add(legs[1], scale(axis, -reach))];
      if (seatedSpans.some(([a, b]) => segNearSeg(a, b, span[0], span[1]) < tapeW)) legs = null;
      else seatedSpans.push(span);
    }
    if (!gap || !seat || !legs) {
      unreachable.push(slot);
      // hinge and part exist but the package won't fit the tile, also covers parts with no two-pad seat
      if (gap && (seat ? !legs : !!footprintById(led.component ?? DEFAULT_LED))) unseated.push(slot);
      return;
    }
    targets.push({
      pinned: led.flip,
      slot,
      hinge: gap.point,
      ends: gap.ends,
      legs,
      legFaces: [gap.faceA, gap.faceB],
      component: seat.component,
      reach: (seat.padW * tapeW) / tapeMm,
    });
  });
  if (!targets.length) {
    // No LEDs, but declared nets may still need routing.
    // Pass the battery squares so the netlist can reach them, see netlist.ts BATTERY_PART.
    const only = routeDeclaredNets(circuit, faces, gaps, tapeW, [], sheet, tapeMm, term);
    return {
      traces: only.traces, pads, unreachable, unseated, resistors: [], switches: [], parts: [],
      nets: only.nets, netFaults: only.faults, battery: !!circuit.battery,
      ...(term.overhang ? { batteryOverhang: true as const } : {}),
    };
  }

  // Drop LEDs on islands the battery cannot reach. Crease crossing penalty scales with the diagonal.
  const corridor = buildCorridor(
    faces, gaps, patternDiag(faces) * creasePenaltyFrac, tapeW, sheet, tapeMm, bandCap, graded);
  // reachable faces from each terminal, unreachable LEDs are reported
  // memoised, every candidate plan asks about the same legs
  const onBodyMemo = new Map<string, boolean>();
  const legOnBody = (a: Vec2, b: Vec2): boolean => {
    const k = `${a.x},${a.y},${b.x},${b.y}`;
    let v = onBodyMemo.get(k);
    if (v === undefined) onBodyMemo.set(k, (v = tapeOnBody(faces, tapeW, a, b)));
    return v;
  };
  const reachPwr = reachableFaces(corridor, battery.face, term.pwr, legOnBody);
  const reachGnd = reachableFaces(corridor, battery.face, term.gnd, legOnBody);
  for (let i = targets.length - 1; i >= 0; i--) {
    const t = targets[i]!;
    const by = (reach: Set<number>): boolean => reach.has(t.legFaces[0]) || reach.has(t.legFaces[1]);
    if (by(reachPwr) && by(reachGnd)) continue;
    unreachable.push(t.slot);
    targets.splice(i, 1);
  }
  unreachable.sort((a, b) => a - b);
  if (!targets.length) {
    // No LEDs, but declared nets may still need routing.
    // Pass the battery squares so the netlist can reach them, see netlist.ts BATTERY_PART.
    const only = routeDeclaredNets(circuit, faces, gaps, tapeW, [], sheet, tapeMm, term);
    return {
      traces: only.traces, pads, unreachable, unseated, resistors: [], switches: [], parts: [],
      nets: only.nets, netFaults: only.faults, battery: !!circuit.battery,
      ...(term.overhang ? { batteryOverhang: true as const } : {}),
    };
  }

  // Tour: nearest neighbour from the battery, then 2-opt.
  // A 2-opt optimum has no self-crossings, and the rails only cross where the tour does.
  const order = twoOpt(nearestTour(centre, targets), centre, targets);

  // each net takes the pad on its own bank of the travel direction
  const dirs: Vec2[] = [];
  for (let i = 0; i < order.length; i++) {
    const prev = i === 0 ? centre : targets[order[i - 1]!]!.hinge;
    const next = i === order.length - 1 ? null : targets[order[i + 1]!]!.hinge;
    const here = targets[order[i]!]!.hinge;
    dirs.push(unit(next ? sub(next, prev) : sub(here, prev)));
  }

  // PWR bank is the side the + terminal is on as the bus leaves the battery
  const bank = sideOf(centre, dirs[0]!, term.pwr) || 1;

  const spine: Vec2[] = [centre, ...order.map((oi) => targets[oi]!.hinge)];
  const laneOf = (p: Vec2): number => {
    let best = Infinity, side = 1;
    for (let i = 1; i < spine.length; i++) {
      const a = spine[i - 1]!, b = spine[i]!;
      const d = segPointDist(a, b, p);
      if (d < best) { best = d; side = sideOf(a, unit(sub(b, a)), p); }
    }
    return side;
  };
  const lanePref = new Map<string, { pwr: number; gnd: number }>();
  for (const [key, p] of corridor.point) {
    const lane = laneOf(p);
    lanePref.set(key, {
      pwr: lane === bank ? 0 : LANE_TOLL,
      gnd: lane === bank ? LANE_TOLL : 0,
    });
  }

  // flip[i] swaps LED i's pads between banks, a local change on a chain
  /** Force pinned LEDs to their authored orientation */
  const pin = (f: boolean[]): boolean[] => {
    for (let i = 0; i < order.length; i++) {
      const p = targets[order[i]!]!.pinned;
      if (p !== undefined) f[i] = p;
    }
    return f;
  };

  const seeds: boolean[][] = [
    // geometric seed: each pad on the bank it already faces
    order.map((oi, i) => sideOf(targets[oi]!.hinge, dirs[i]!, targets[oi]!.legs[0]!) !== bank),
    order.map(() => false),
    order.map(() => true),
  ];

  // Each net runs pad to pad in tour order on its own bank, through the corridor graph to stay on the body.
  // Occupied hinges are expensive to pass, so tiles behind them stay reachable.
  const occupied = new Set(targets.map((t) => ptKey(t.hinge)));
  let dirPwr = false, dirGnd = false;
  const padsFor = (f: boolean[]): PadPair[] => {
    const out = pads.map((p) => p);
    for (let i = 0; i < order.length; i++) {
      const t = targets[order[i]!]!;
      const [l0, l1] = t.legs;
      out[t.slot] = f[i]
        ? { pwr: l1, gnd: l0, component: t.component }
        : { pwr: l0, gnd: l1, component: t.component };
    }
    return out;
  };

  // Rank: over-LED, then crossings, then overlap. Overlap is never traded for the other two.
  const clearW = tapeW * 0.5; // half a tape width: closer than this and copper is under the chip
  // pad half-width plus half a strip, so copper clears the pad itself
  const termClear = term.half + clearW;
  const overlapTol = tapeW * 0.75; // closer than this and the strips are on each other
  const score = (tr: Trace2D[], f: boolean[]): PlanKey => [
    // Chips first, then terminals, weighted apart so one fault is never traded for the other.
    countUnderLed(tr, padsFor(f), clearW, clearW * 1.2) + countOverLed(tr, padsFor(f)),
    countUnderTerminal(tr, term, termClear),
    // measured on copper outlines, see countNetContacts
    countNetContacts(tr, tapeW, padsFor(f), tapeMm),
    // One summed tier: acute joins (as length, overlapTol * 4), cross-net overlap and self overlap.
    // Splitting them into separate tuple entries would change the objective.
    countAcuteJoins(tr) * overlapTol * 4 + overlapLength(tr, overlapTol) + selfOverlapLength(tr, overlapTol),
    // length ranks last, shorter wins a tie
    totalLength(tr),
  ];

  const onBody = legOnBody;

  /** Each LED body as a segment between its copper ends, and each pad with its mate */
  const bodies = targets.map((t) => [t.legs[0], t.legs[1]] as [Vec2, Vec2]);
  const padOf = new Map<string, { own: Vec2; mate: Vec2; reach: number }>();
  for (const t of targets) {
    padOf.set(ptKey(t.legs[0]), { own: t.legs[0], mate: t.legs[1], reach: t.reach });
    padOf.set(ptKey(t.legs[1]), { own: t.legs[1], mate: t.legs[0], reach: t.reach });
  }
  const hitsAnyBody = (a: Vec2, b: Vec2): boolean => bodies.some(([c, d]) => segsCross(a, b, c, d));

  /**
   * Bring each landing in along the chip axis over the leg length, so the outboard leg sits on copper.
   * Skipped where the straight run in would leave the material or cross a chip.
   */
  /** Is there material all round c out to r, the mitre's worst reach */
  const clearAround = (c: Vec2, r: number): boolean => {
    for (let k = 0; k < 8; k++) {
      const a = (k / 8) * Math.PI * 2;
      if (pointInFace(faces, { x: c.x + Math.cos(a) * r, y: c.y + Math.sin(a) * r }) < 0) return false;
    }
    return true;
  };

  const landPads = (t: Trace2D): Trace2D => {
    if (t.pts.length < 2) return t;
    const pts = t.pts.slice();
    // Last end first: splicing at the front would shift the back one's index.
    for (const end of [pts.length - 1, 0]) {
      if (pts.length < 2) break;
      const pad = padOf.get(ptKey(pts[end]!));
      if (!pad) continue;
      const anchor = add(pad.own, scale(unit(sub(pad.own, pad.mate)), pad.reach));
      const nb = pts[end === 0 ? 1 : pts.length - 2]!;
      if (dist2(nb, anchor) < pad.reach * 0.05) continue; // the run already comes in along the axis
      // bend at the anchor must be a corner or it tears and the mitre leaves the shape
      const toNb = unit(sub(nb, anchor));
      const toPad = unit(sub(pad.own, anchor));
      if (toNb.x * toPad.x + toNb.y * toPad.y > LANDING_FOLD_MAX) continue;
      if (!onBody(nb, anchor) || !onBody(anchor, pad.own) || hitsAnyBody(nb, anchor)) continue;
      // the mitre sticks out past both arms, so check clearance around the bend itself
      if (!clearAround(anchor, tapeW * 0.75)) continue;
      pts.splice(end === 0 ? 1 : pts.length - 1, 0, anchor);
    }
    return { ...t, pts };
  };


  // memoise tours by pads, the descent revisits the same assignments
  const tourCache = new Map<string, number[]>();
  const cachedTour = (from: Vec2, pts: Vec2[]): number[] => {
    const key = `${ptKey(from)}|${pts.map(ptKey).join(",")}`;
    const hit = tourCache.get(key);
    if (hit) return hit;
    const made = tourOf(from, pts);
    tourCache.set(key, made);
    return made;
  };

  // branching off earlier pads is tried once after the polarity search, kept if it scores better
  let branching = false;
  // cheap travel along own tape, tried after the polarity search and kept if it scores better
  let merging = false;
  const build = (f: boolean[], perNetOrder = false): Trace2D[] => {
    // what the first net routed, the second pays a toll to reuse it
    /** Route one net with a toll on waypoints in avoid. Returns the route and its waypoints. */
    const railPts = (
      net: "pwr" | "gnd",
      rev: boolean,
      avoid: Map<string, number>,
      theirTape: Vec2[][] | null,
      perNet: boolean,
      mayBranch: boolean,
      merging: boolean,
    ): { paths: Vec2[][]; used: Map<string, number> } => {
      const lane = (key: string): number => (net === "pwr" ? lanePref.get(key)?.pwr : lanePref.get(key)?.gnd) ?? 0;
      // never route through the other net's terminal
      const forbidden = net === "pwr" ? term.gnd : term.pwr;
      // this net's own pad order, see tourOf
      const mineFirst = net === "pwr" ? term.pwr : term.gnd;
      const myPads = order.map((oi, i) => {
        const t = targets[oi]!;
        const swap = net === "pwr" ? f[i]! : !f[i]!;
        return swap ? t.legs[1] : t.legs[0];
      });
      const own = perNet ? cachedTour(mineFirst, myPads) : order.map((_, k) => k);
      const seq = rev ? own.slice().reverse() : own;
      const pick = (i: number): { pad: Vec2; face: number } => {
        const t = targets[order[i]!]!;
        const swap = net === "pwr" ? f[i]! : !f[i]!;
        return swap
          ? { pad: t.legs[1], face: t.legFaces[1] }
          : { pad: t.legs[0], face: t.legFaces[0] };
      };
      const mine = net === "pwr" ? term.pwr : term.gnd;
      const paths: Vec2[][] = [];
      // Hops start from the nearest point already reached, so the net stays one piece without doubling back.
      const reached: { pt: Vec2; face: number }[] = [{ pt: mine, face: battery.face }];
      // Escape point off the terminal, away from the other one. Spliced in only if the first segment sweeps it.
      const escape = add(mine, scale(unit(sub(mine, forbidden)), termClear * 0.9));
      const used = new Map<string, number>();
      for (const i of seq) {
        const { pad, face } = pick(i);
        // the LED being landed on is allowed
        const t = targets[order[i]!]!;
        const blocked = new Set(occupied);
        blocked.delete(ptKey(t.hinge));
        // toll the other net's route and this net's own so far, so neither doubles back
        const toll = new Map(avoid);
        for (const k of lanePref.keys()) toll.set(k, (toll.get(k) ?? 0) + lane(k));
        for (const [k, p] of corridor.point) {
          if (Math.sqrt(dist2(p, forbidden)) < termClear) toll.set(k, (toll.get(k) ?? 0) + TERMINAL_TOLL);
        }
        // branch off an earlier pad only when clearly nearer, to keep the nets running parallel
        const last = reached[reached.length - 1]!;
        let from = last;
        if (mayBranch) {
          for (const r of reached) {
            if (dist2(r.pt, pad) < dist2(from.pt, pad) * BRANCH_GAIN) from = r;
          }
        }
        const branch: Vec2[] = [from.pt];
        for (const p of corridorPath(corridor, from.face, face, blocked, toll, {
          at: forbidden,
          r: termClear,
        }, from.pt, onBody, merging ? new Set(used.keys()) : null, theirTape)) {
          branch.push(p);
          used.set(ptKey(p), (used.get(ptKey(p)) ?? 0) + 1);
        }
        branch.push(pad);
        paths.push(branch);
        reached.push({ pt: pad, face });
      }
      // only the branch starting at the terminal can cross the other one
      for (const b of paths) {
        if (b.length >= 2 && ptKey(b[0]!) === ptKey(mine) &&
            segPointDist(b[0]!, b[1]!, forbidden) < termClear && onBody(mine, escape)) {
          b.splice(1, 0, escape);
        }
      }
      if (!paths.length) paths.push([mine]);
      return { paths, used };
    };

    // PWR routes first, GND pays a toll on PWR's waypoints to go round the other way
    /** Route both nets: PWR first, GND paying a toll on PWR's waypoints */
    const routeBoth = (perNet: boolean, mayBranch: boolean): { pwr: Rail; gnd: Rail } => {
      const a = railPts("pwr", dirPwr, new Map(), null, perNet, mayBranch, merging);
      // GND routes knowing where PWR's tape is, so it can go round it
      return { pwr: a, gnd: railPts("gnd", dirGnd, a.used, a.paths, perNet, mayBranch, merging) };
    };
    /** Pads this net must reach, the only valid branch ends */
    const padsOf = (fl: boolean[], net: "pwr" | "gnd"): Vec2[] =>
      order.map((oi, i) => {
        const t = targets[oi]!;
        const swap = net === "pwr" ? fl[i]! : !fl[i]!;
        return swap ? t.legs[1] : t.legs[0];
      });

    const finish = (r: { pwr: Rail; gnd: Rail }): Trace2D[] => {
      const keepPwr = [term.pwr, ...padsOf(f, "pwr")];
      const keepGnd = [term.gnd, ...padsOf(f, "gnd")];
      // Push runs that pass too close to the other net's terminal out around it.
      // Pad-landing segments are not covered by the corridor or straightening.
      /** Push spans that end up too close to a chip out around it, on finished geometry. Own pads exempt. */
      const clearChips = (rail: Vec2[], net: "pwr" | "gnd", f: boolean[]): Vec2[] => {
        const pads = padsFor(f).filter((p) => !(isOrigin(p.pwr) && isOrigin(p.gnd)));
        const out: Vec2[] = [rail[0]!];
        for (let i = 1; i < rail.length; i++) {
          const a = out[out.length - 1]!;
          const b = rail[i]!;
          const hit = pads.find((p) => {
            const own = net === "pwr" ? p.pwr : p.gnd;
            if (len(sub(a, own)) < clearW * 1.2 || len(sub(b, own)) < clearW * 1.2) return false;
            return segNearSeg(a, b, p.pwr, p.gnd) < clearW;
          });
          if (hit) {
            const c = { x: (hit.pwr.x + hit.gnd.x) / 2, y: (hit.pwr.y + hit.gnd.y) / 2 };
            const d = unit(sub(b, a));
            const n = leftOf(d);
            const side = sideOf(a, d, c) > 0 ? -1 : 1;
            const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
            // Try a sidestep at the span midpoint, then one abreast of the chip.
            // A chord running along the hinge can cross the chip far from the midpoint.
            const along = (c.x - a.x) * d.x + (c.y - a.y) * d.y;
            const foot = add(a, scale(d, Math.max(0, Math.min(len(sub(b, a)), along))));
            const abreast = add(foot, scale(n, side * (len(sub(hit.pwr, hit.gnd)) / 2 + clearW * 1.6)));
            const w = [add(mid, scale(n, side * clearW * 1.6)), abreast].find(
              (q) =>
                segNearSeg(a, q, hit.pwr, hit.gnd) >= clearW &&
                segNearSeg(q, b, hit.pwr, hit.gnd) >= clearW &&
                onBody(a, q) && onBody(q, b),
            );
            if (w) out.push(w);
          }
          out.push(b);
        }
        return out;
      };

      const clearTerm = (rail: Vec2[], forbidden: Vec2): Vec2[] => {
        const out: Vec2[] = [rail[0]!];
        for (let i = 1; i < rail.length; i++) {
          const a = out[out.length - 1]!, b = rail[i]!;
          if (segPointDist(a, b, forbidden) >= termClear) {
            out.push(b);
            continue;
          }
          // Step aside, perpendicular to the run, on the far side from the terminal.
          const d = unit(sub(b, a));
          const n = leftOf(d);
          const side = sideOf(a, d, forbidden) > 0 ? -1 : 1;
          const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
          const w = add(mid, scale(n, side * termClear * 1.2));
          const ok =
            segPointDist(a, w, forbidden) >= termClear &&
            segPointDist(w, b, forbidden) >= termClear &&
            onBody(a, w) && onBody(w, b);
          if (ok) out.push(w);
          out.push(b);
        }
        return out;
      };
      /**
       * Pull a run back out of the chip it just landed on. If a pad segment reaches past PAD_INTRUDE_MAX
       * across the chip, step off on the far side first. Skipped when the detour leaves material or hits a chip.
       */
      const clearPads = (rail: Vec2[]): Vec2[] => {
        const out: Vec2[] = [rail[0]!];
        for (let i = 1; i < rail.length; i++) {
          const a = out[out.length - 1]!, b = rail[i]!;
          // pad can be at either end: leaving it, or arriving over the chip
          const pad = padOf.get(ptKey(a)) ?? padOf.get(ptKey(b));
          if (!pad) {
            out.push(b);
            continue;
          }
          const gap2 = dist2(pad.own, pad.mate);
          if (gap2 < 1e-18) {
            out.push(b);
            continue;
          }
          // How far along its own chip's axis does this departure reach?
          const ax = sub(pad.mate, pad.own);
          let reach = 0;
          for (let k = 0; k <= 12; k++) {
            const u = k / 12;
            const m = { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
            reach = Math.max(reach, ((m.x - pad.own.x) * ax.x + (m.y - pad.own.y) * ax.y) / gap2);
          }
          if (reach <= PAD_INTRUDE_MAX) {
            out.push(b);
            continue;
          }
          const away = add(pad.own, scale(unit(sub(pad.own, pad.mate)), Math.sqrt(gap2) * PAD_STEP_OFF));
          if (onBody(a, away) && onBody(away, b) && !hitsAnyBody(a, away) && !hitsAnyBody(away, b)) out.push(away);
          out.push(b);
        }
        return out;
      };
      const padClear = (ts: Trace2D[]): Trace2D[] => ts.map((t) => ({ ...t, pts: clearPads(t.pts) }));

      const rawGnd = asTree(r.gnd.paths.map((b: Vec2[]) => dedupe(dodgeChips(b, targets, onBody))), "gnd", term.gnd, padsOf(f, "gnd"))
        .map((t) => ({ ...t, pts: clearChips(clearTerm(t.pts, term.pwr), "gnd", f) }));
      const rawPwr = asTree(r.pwr.paths.map((b: Vec2[]) => dedupe(dodgeChips(b, targets, onBody))), "pwr", term.pwr, padsOf(f, "pwr"))
        .map((t) => ({ ...t, pts: clearChips(clearTerm(t.pts, term.gnd), "pwr", f) }));
      const outPwr = straighten(
        rawPwr, [...keepPwr, ...junctions(rawPwr)], bodies, onBody, rawGnd, clearW, overlapTol,
        term.gnd, termClear, [term.pwr, term.gnd], termClear * 2.5,
      );
      const outGnd = straighten(
        rawGnd, [...keepGnd, ...junctions(rawGnd)], bodies, onBody, outPwr, clearW, overlapTol,
        term.pwr, termClear, [term.pwr, term.gnd], termClear * 2.5,
      );
      // pad clearance on both candidates before scoring, so neither wins with an overshoot
      const straightened = padClear([...outPwr, ...outGnd]);
      const asRouted = padClear([...rawPwr, ...rawGnd]);
      const keep = [...keepPwr, ...keepGnd];
      const a = trimAtOwnJoins(straightened, keep);
      const b = trimAtOwnJoins(asRouted, keep);
      return lexLess(score(b, f), score(a, f)) ? b : a;
    };
    // Shared hinge order keeps nets parallel, per-net order stops zigzags. Neither wins everywhere.
    if (perNetOrder) return finish(routeBoth(true, branching));
    // try both visiting orders and let the score pick
    const shared = finish(routeBoth(false, branching));
    const perNet = finish(routeBoth(true, branching));
    return lexLess(score(perNet, f), score(shared, f)) ? perNet : shared;
  };


  const buildCache = new Map<string, { tr: Trace2D[]; sc: PlanKey }>();
  const buildAndScore = (f: boolean[]): { tr: Trace2D[]; sc: PlanKey } => {
    let key = "";
    for (let k = 0; k < f.length; k++) key += f[k] ? "1" : "0";
    if (branching) key += "B";
    if (merging) key += "M";
    if (dirPwr) key += "P";
    if (dirGnd) key += "G";
    const hit = buildCache.get(key);
    if (hit) return hit;
    const tr = build(f);
    const sc = score(tr, f);
    const res = { tr, sc };
    buildCache.set(key, res);
    return res;
  };

  // First-improvement flips from each seed, keep the best. No one seed wins everywhere.
  let flip = pin(seeds[0]!.slice());
  let { tr: best, sc: bestS } = buildAndScore(flip);
  for (const seed of seeds) {
    const f = pin(seed.slice());
    let { tr, sc } = buildAndScore(f);
    for (let sweep = 0; sweep < order.length && !flawless(sc); sweep++) {
      let moved = false;
      for (let i = 0; i < order.length && !flawless(sc); i++) {
        if (targets[order[i]!]!.pinned !== undefined) continue; // the author fixed this one
        f[i] = !f[i];
        const { tr: cand, sc: cs } = buildAndScore(f);
        if (lexLess(cs, sc)) {
          tr = cand;
          sc = cs;
          moved = true;
        } else {
          f[i] = !f[i];
        }
      }
      if (!moved) break;
    }
    if (lexLess(sc, bestS)) {
      bestS = sc;
      best = tr;
      flip = f.slice();
    }
  }

  // pad-to-pad branching cuts overlap and copper but can add crossings, so keep it only if it scores better
  merging = true;
  const { tr: merged, sc: mSc } = buildAndScore(flip);
  if (lexLess(mSc, bestS)) {
    best = merged;
    bestS = mSc;
  } else {
    merging = false;
  }

  branching = true;
  const { tr: branched, sc: bSc } = buildAndScore(flip);
  if (lexLess(bSc, bestS)) {
    best = branched;
    bestS = bSc;
  } else {
    branching = false;
  }

  // with polarity fixed, try each net in both directions (four builds)
  for (const [dp, dg] of [[false, false], [true, false], [false, true], [true, true]] as [boolean, boolean][]) {
    const keepP: boolean = dirPwr;
    const keepG: boolean = dirGnd;
    dirPwr = dp;
    dirGnd = dg;
    const { tr: cand, sc: sc } = buildAndScore(flip);
    if (lexLess(sc, bestS)) {
      bestS = sc;
      best = cand;
    } else {
      dirPwr = keepP;
      dirGnd = keepG;
    }
  }

  // Land pads on the finished plan, run by run, kept only where the objective does not get worse.
  // landPads guards folds, this catches terminal sweeps and self overlap visible only in the whole plan.
  for (let i = 0; i < best.length; i++) {
    const landed = landPads(best[i]!);
    if (landed === best[i]) continue;
    const cand = best.slice();
    cand[i] = landed;
    // compare only up to the length term, a squared landing is always a little longer
    if (!lexLess(score(best, flip), score(cand, flip), 4)) best = cand;
  }

  // Square runs as a post-step, kept only if the score does not get worse.
  // Inside the polarity search it pushed the descent into worse optima.
  for (let i = 0; i < order.length; i++) {
    const t = targets[order[i]!]!;
    const [l0, l1] = t.legs;
    pads[t.slot] = flip[i]
      ? { pwr: l1, gnd: l0, component: t.component }
      : { pwr: l0, gnd: l1, component: t.component };
  }

  // each LED from leg end to leg end, the copper seatLedLegs lays after the breaks
  const ledPads = targets.flatMap((t) => (pads[t.slot]?.component ? [pads[t.slot]!] : []));
  const ledKeepOut = {
    segs: targets.flatMap((t) => {
      const pair = pads[t.slot];
      if (!pair?.component) return [];
      const axis = unit(sub(pair.pwr, pair.gnd));
      return [{ a: add(pair.pwr, scale(axis, t.reach)), b: add(pair.gnd, scale(axis, -t.reach)) }];
    }),
    clear: tapeW,
    weed: (MIN_WEED_MM * tapeW) / tapeMm,
  };
  const withRes = breakForResistors(best, circuit.resistors ?? [], tapeW, tapeMm, ledKeepOut);
  // turning a resistor round swaps which terminal lands on which cut end, matters for polarised parts
  const resistorFlips = circuit.resistors ?? [];
  withRes.placed = withRes.placed.map((s) => (resistorFlips[s.source]?.flip ? turnRound(s) : s));
  // terminals run across the rail, so the part needs only its half-gap plus a pad each side
  const toFlat = (mm: number): number => (mm * tapeW) / tapeMm;
  const swPad = SPDT.pad;
  // wider tape needs a longer neck, see neckFor
  const swGap = SWITCH_ROW_MM + neckFor({ pitch: SWITCH_PITCH_MM, pad: swPad }, tapeMm);
  const swReach = toFlat(swGap / 2 + swPad.w);
  // Refuse seats that short the nets through the part, or whose lands run over an LED chip or other-net leg.
  const clearOfLeds = (lands: Trace2D[]): boolean =>
    lands.every((l) => l.pts.slice(1).every((b, i) => ledKeepOut.segs.every((s, k) => {
      const pair = ledPads[k]!;
      const [from, to] = l.net === "pwr" ? [pair.pwr, s.b] : l.net === "gnd" ? [pair.gnd, s.a] : [s.a, s.b];
      return segNearSeg(l.pts[i]!, b, from, to) >= ((l.width ?? tapeW) + tapeW) / 2;
    })));
  const switchFlips = circuit.switches ?? [];
  const withSw = breakAndSeat(withRes.traces, circuit.switches ?? [], toFlat(swGap), {
    before: swReach,
    after: swReach,
  }, ledKeepOut, (span, laid) => {
    // Pick switch orientation before lands are laid so its own lands don't vote.
    // Author's choice first, else the side the copper leaves free.
    span.flip = switchFlips[span.source]?.flip ?? idleSide(
      span,
      laid,
      toFlat(SWITCH_PITCH_MM),
      toFlat(swPad.w) / 2,
      toFlat(SWITCH_ROW_MM),
    );
    const pad = { w: toFlat(swPad.w), h: toFlat(swPad.h) };
    return clearOfOtherNet(span, laid, tapeW, toFlat(SWITCH_PITCH_MM), pad, toFlat(SWITCH_ROW_MM)) &&
      !landsBypass(span, laid, tapeW, toFlat(SWITCH_PITCH_MM), pad, toFlat(SWITCH_ROW_MM)) &&
      clearOfLeds(
        switchLand(span, toFlat(SWITCH_PITCH_MM), toFlat(swPad.w), toFlat(swPad.h), toFlat(SWITCH_ROW_MM)),
      );
  });
  const swLands = withSw.placed.flatMap((span) =>
    switchLand(
      span,
      toFlat(SWITCH_PITCH_MM),
      toFlat(swPad.w),
      toFlat(swPad.h),
      toFlat(SWITCH_ROW_MM),
    ),
  );

  // Other library parts, grouped by component and broken in drop order, each group after the last one's breaks.
  const placedParts: PartPlacement[] = [];
  const partLands: Trace2D[] = [];
  let partTraces = withSw.traces;
  for (const [id, group] of byComponent(circuit.parts ?? [])) {
    const fp = footprintById(id);
    // part missing from the library is left unplaced and reported
    if (!fp) continue;
    const fit = partFit(fp, tapeMm);
    if (!(fit.gap > 0)) continue; // nothing to break a rail for
    // refuse gaps below the weeding floor seatLed uses
    if (fit.gap < MIN_WEED_MM) continue;
    const drops = group.map((g) => g.part);
    const across = fit.rows === 2 ? acrossPart(fp) : null;
    const reach = { before: toFlat(fit.before), after: toFlat(fit.after) };
    const broke = across
      ? breakAndSeat(partTraces, drops, toFlat(fit.gap), reach, ledKeepOut, (span, broken) => {
        // against current copper, own lands excluded, other parts' lands included
        const laid = [...broken, ...swLands, ...partLands];
        // The author's choice where there is one, as with the switch above.
        span.flip = drops[span.source]?.flip ?? idleSide(
          span,
          laid,
          toFlat(across.pitch),
          toFlat(across.pad.w) / 2,
          toFlat(across.rowSep),
        );
        const pad = { w: toFlat(across.pad.w), h: toFlat(across.pad.h) };
        return clearOfOtherNet(span, laid, tapeW, toFlat(across.pitch), pad, toFlat(across.rowSep)) &&
          !landsBypass(span, laid, tapeW, toFlat(across.pitch), pad, toFlat(across.rowSep)) &&
          clearOfLeds(switchLand(span, toFlat(across.pitch), toFlat(across.pad.w), toFlat(across.pad.h),
            toFlat(across.rowSep)));
      })
      : breakRuns(partTraces, drops, toFlat(fit.gap), reach, ledKeepOut);
    partTraces = broke.traces;
    if (across) {
      for (const span of broke.placed) {
        partLands.push(
          ...switchLand(
            span,
            toFlat(across.pitch),
            toFlat(across.pad.w),
            toFlat(across.pad.h),
            toFlat(across.rowSep),
          ),
        );
      }
    }
    for (const span of broke.placed) {
      // in-line parts have no idle terminal, so a turn just swaps the two ends
      const turned = !across && drops[span.source]?.flip ? turnRound(span) : span;
      placedParts.push({ ...turned, component: id, source: group[span.source]!.at });
    }
  }

  const busTraces = [...seatLedLegs(partTraces, targets, pads), ...swLands, ...partLands];
  // Route declared nets after the bus, around it. Bus copper is pinned to hinges, nets can go anywhere.
  const netted = routeDeclaredNets(circuit, faces, gaps, tapeW, busTraces, sheet, tapeMm, term);

  return {
    traces: [...busTraces, ...netted.traces],
    pads,
    unreachable,
    unseated,
    resistors: withRes.placed,
    switches: withSw.placed,
    parts: placedParts,
    nets: netted.nets,
    netFaults: netted.faults,
    battery: !!circuit.battery,
    ...(term.overhang ? { batteryOverhang: true as const } : {}),
  };
}

/** Does a tape strip from a to b stay on the material. Checks both strip edges. Shared with wire rules. */
/**
 * Route the author's declared nets clear of the bus and each other.
 * Bus runs come tagged with their rail net, so a net named pwr or gnd taps that rail.
 */
function routeDeclaredNets(
  circuit: Circuit,
  faces: FlatFace[],
  gaps: GapEdge[],
  tapeW: number,
  bus: Trace2D[],
  sheet: SheetSpec = DEFAULT_SHEET,
  tapeMm: number = TAPE_MM,
  /** Battery terminal squares for the netlist to route to, see netlist.ts BATTERY_PART */
  batteryPads?: { pwr: Vec2; gnd: Vec2 },
): { traces: Trace2D[]; nets: RoutedNet[]; faults: NetlistFault[] } {
  // hand wires are obstacles for nets, a bus already crossing one is reported as a short here
  const drawn = manualTraces({ faces, gaps, circuit, tapeW, tapeMm });
  if (!circuit.nets?.length) return { traces: [], nets: [], faults: wireShorts(drawn, bus, tapeW) };
  // keep rail widths so nets clear the narrowed rail
  const asRail = (t: Trace2D): { net: string; pts: Vec2[]; widths?: number[] } => ({
    net: t.net,
    pts: t.pts,
    ...(t.widths ? { widths: t.widths } : t.width !== undefined ? { widths: t.pts.map(() => t.width!) } : {}),
  });
  const rails = bus.map(asRail);
  const { nets, faults: netFaults, fields, pads } =
    resolveNetlist(circuit, tapeW, tapeMm, new Set(rails.map((r) => r.net)), batteryPads);
  const faults = [...netFaults, ...padsOnFolds(pads, gaps)];
  if (!nets.length) return { traces: [], nets: [], faults: [...faults, ...wireShorts(drawn, bus, tapeW)] };
  // Bus goes in as rails only, an untagged copy would block every tap. Hand wires go in tagged
  // with their net too, but stay out of resolveNetlist's rail set.
  const routed = planNets(nets, faces, gaps, tapeW, [], sheet, tapeMm, [...rails, ...drawn.map(asRail)], fields, pads);
  return {
    traces: routed.traces,
    nets: routed.nets,
    faults: [...faults, ...wireShorts(drawn, [...bus, ...routed.traces], tapeW)],
  };
}

/**
 * Copper under each LED leg, laid as an extension of the rail that ends on the pad.
 * Always laid, outboard of where the rail stops, skipped where the rail already runs down the leg.
 */
function seatLedLegs(laid: Trace2D[], targets: Target[], pads: PadPair[]): Trace2D[] {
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
      } else if (carriedBy(runs, net, own, anchor, axis)) {
        // A run passes through the pad near the leg's line: no stub from the pad, it would retrace that tape.
        continue;
      } else {
        // Separate full-width stub along the leg where no run ends on this pad.
        // A run passing the pad is narrowed by landingWidth, which leaves the pad under-covered.
        runs.push({ net, pts: [own, anchor] });
      }
    }
  }
  return runs;
}

/** Lays a leg without a stub where a run passes through its pad near the leg's line, so no tape is retraced. */
function carriedBy(runs: Trace2D[], net: string, own: Vec2, anchor: Vec2, axis: Vec2): boolean {
  for (const r of runs) {
    if (r.net !== net) continue;
    for (let i = 1; i < r.pts.length - 1; i++) {
      if (!near(r.pts[i]!, own)) continue;
      for (const j of [i + 1, i - 1]) {
        const d = unit(sub(r.pts[j]!, own));
        if (d.x * axis.x + d.y * axis.y < Math.cos(Math.PI / 4)) continue;
        // Out to the pad and straight back: the spike is dropped and the leg's own strip lays that copper.
        if (near(r.pts[i - 1]!, r.pts[i + 1]!)) {
          const tip = r.pts[i - 1]!;
          if (Math.abs(cross(unit(sub(tip, own)), axis)) > 0.05 || dist2(tip, own) > dist2(anchor, own)) return false;
          r.pts.splice(i, 2);
          runs.push({ net, pts: [own, tip, anchor] });
          return true;
        }
        if (dist2(r.pts[j]!, own) < dist2(anchor, own) * 0.98) {
          if (Math.abs(cross(d, axis)) > 0.05) continue;
          runs.push({ net, pts: [r.pts[j]!, anchor] });
          return true;
        }
        // The run already leaves the pad within about 7 degrees of the leg's line: over the leg's reach that
        // is a drift of under an eighth of the reach, so the leg is on the tape and nothing is inserted. An
        // anchor here would be a vertex a little off the run's own line, and the sharp corner it makes
        // with the segment arriving at the pad stops being adjacent to it -- the pair `selfOverlapLength`
        // forgives -- so a fold that was always there is suddenly charged as the run lying on itself
        // (akde-hex at three LEDs: 10.0 -> 18.1 units, and 5.6 charged to any wire drawn along the run).
        if (Math.abs(cross(d, axis)) <= 0.12) return true;
        if (dist2(r.pts[j]!, anchor) > 1e-9) r.pts.splice(Math.max(i, j), 0, anchor);
        return true;
      }
    }
  }
  return false;
}
