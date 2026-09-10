/** Shared copper plan types for router, exporters, canvas and preview. Types only, pattern units. */
import type { Vec2 } from "./electronics.js";
import type { Box, Footprint } from "./footprint.js";

export interface Trace2D {
  pts: Vec2[];
  /** Net id. "pwr"/"gnd" for the two-rail bus, a Net.id for planNets runs, so both routers share a type. */
  net: string;
  /** Width in pattern units when not ordinary tape, so lands under switch pads do not touch the next one */
  width?: number;
  /**
   * Per-point width, index-aligned with pts. Overrides width.
   * Set by planNets to taper a leg down to a part's pad width.
   */
  widths?: number[];
}

/** LED copper ends per net, aligned with circuit.leds. LedSeat.gap apart, legs sit outboard at pitch. */
export interface PadPair {
  pwr: Vec2;
  gnd: Vec2;
  /** Component.id seated here. Absent on a zeroed entry. */
  component?: string;
}


export interface PartPlacement extends PartSpan {
  /** Component.id it was placed from */
  component: string;
  /** Index into circuit.parts, translated from the per-group index */
  source: number;
}

/** Gap a part bridges. a and b are the cut ends of the run where its contacts land. */
export interface PartSpan {
  a: Vec2;
  b: Vec2;
  /** Net it was placed on, so land copper joins it. See Trace2D.net. */
  net: string;
  /** Which side of the rail the live throw takes. Set at placement by idleSide and used everywhere. */
  flip?: boolean;
  /** Index of the placed part in breakRuns' input. Spans are not index-aligned, too-short runs drop parts. */
  source: number;
}

/** @deprecated alias of PartSpan */
export type ResistorSpan = PartSpan;


export interface Terminals {
  pwr: Vec2;
  gnd: Vec2;
  /** Half-width of each pad after clamping to the tile */
  half: number;
}


/** A piece of part metal and how wide copper may be near it */
export interface PadField {
  /** Position in pattern units */
  at: Vec2;
  /** Max copper width at that point, landingWidthFor of the room around it */
  safe: number;
  /** Range in pattern units beyond which the field has no effect */
  reach: number;
}


export interface LedSeat {
  /** Component.id it came from */
  component: string;
  footprint: Footprint;
  /** Leg centre to centre */
  pitch: number;
  /** Length of that line one leg covers */
  padW: number;
  /** Bare pattern between the legs, the strip to weed. The two nets' copper ends are this far apart. */
  gap: number;
}


/**
 * How a part meets the rail, read from its footprint. One row: rail runs along it, gap between the
 * outer pads. Two rows: rail steps across, gap is row separation plus a neck.
 */
export interface PartFit {
  rows: 1 | 2;
  /** Copper removed, in mm */
  gap: number;
  /** Copper needed either side of the break centre, in mm */
  before: number;
  after: number;
}


/** Travel network: face centres joined to their hinge midpoints, so paths stay inside the silhouette. */
export interface Corridor {
  /** Per face: its edge midpoints, the ways in and out */
  mids: Map<number, Vec2[]>;
  /** Faces owning each midpoint. A shared-edge midpoint belongs to both tiles. */
  faceOf: Map<string, number[]>;
  point: Map<string, Vec2>;
  /** Per face: midpoint pairs whose chord stays on the tile */
  chords: Map<number, Set<string>>;
  /** Extra cost to cross at this node: mountain fold, steep valley or cut */
  cost: Map<string, number>;
  /**
   * Crease severity band per node, see fold-strain.ts strainBand. Maximised along a route, cost is summed.
   * Empty when bands are off.
   */
  band: Map<string, number>;
  /**
   * Nodes copper may not use because the crease strain exceeds SheetSpec.strainLimit.
   * Empty unless a limit is set. A cost means go round, this means no route.
   */
  refused: Set<string>;
  /** Hops across an opened cut narrow enough to bridge, keyed by start node. Priced as a cut. */
  bridges: Map<string, CorridorBridge[]>;
}

/** One hop across an opened cut: where it lands, what it costs and how severe a crossing it is. */
export interface CorridorBridge {
  /** Key of the node on the far lip. */
  to: string;
  /** Added to the route's cost, like a crease's `cost`. */
  price: number;
  /** Maximised along the route, like a crease's `band`. */
  band: number;
  /**
   * Hop kind, default "bridge" across a narrow opening. A "jump" links two lips soldered after folding,
   * so its flat length is free and it has no strain band.
   */
  kind?: "bridge" | "jump";
  /** For a jump: index into `FoldAdjacency.pairs` of the seam it crosses. */
  pair?: number;
}

/** Hand-soldered rejoin across a cut: lands a and b on the two lips of seam pair. Never part of a Trace2D. */
export interface Jump {
  a: Vec2;
  b: Vec2;
  net: string;
  pair: number;
  /** Drawn by the author with the Jump tool, or emitted by the router. */
  source: "drawn" | "routed";
  /** The `ManualJump.id` a drawn jump came from. */
  id?: string;
  dirA?: Vec2;
  dirB?: Vec2;
}

/** Unordered key for the edge between two vertex ids. */
