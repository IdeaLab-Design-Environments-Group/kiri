/** Facade over routing, tape measurement and cut files for the electronics UI. Mockable in tests. */
import type { FoldFile } from "./fold-file.js";
import type { Circuit, FlatFace, GapEdge, Vec2 } from "./electronics.js";
import {
  batteryTerminals,
  patternDiag,
  planRoutes,
  tapeMmFor,
  tapeWidthFor,
  type PartPlacement,
  type RoutedCircuit,
  type Terminals,
  type Trace2D,
} from "./electronics-routing.js";
import {
  buildCopperCarrierExport,
  buildCopperSvgExport,
  type CopperCarrierExport,
  type CopperSvgExport,
  type LedPads,
  type Mirror,
  type PlacedPartMark,
} from "./copper-svg-export.js";
import type { Jump } from "./trace-types.js";
import type { SheetSpec } from "./fold-strain.js";
import type { FoldAdjacency } from "./fold-adjacency.js";

export interface ElectronicsDesignAdapter {
  route(input: RouteCircuitInput): RoutedCircuit;
  tapeWidth(input: TapeMeasureInput): number;
  tapeMm(input: TapeMeasureInput): number;
  batteryTerminals(input: BatteryTerminalInput): Terminals;
  patternDiag(faces: FlatFace[]): number;
  strips(input: CopperExportInput): CopperSvgExport;
  carrier(input: CarrierExportInput): CopperCarrierExport;
}

export interface RouteCircuitInput {
  faces: FlatFace[];
  gaps: GapEdge[];
  circuit: Circuit;
  sheetMm?: number;
  sheet?: SheetSpec;
  /** Cuts rejoined when folded, so nets may jump one. Absent routes without jumps. */
  adjacency?: FoldAdjacency;
}

export interface TapeMeasureInput {
  faces: FlatFace[];
  sheetMm?: number;
  sheet?: SheetSpec;
  circuit?: Circuit;
}

export interface BatteryTerminalInput {
  centre: Vec2;
  diag: number;
  poly?: Vec2[];
  tapeW: number;
}

export interface CopperExportInput {
  fold: FoldFile;
  traces: Trace2D[];
  tapeW: number;
  baseName?: string;
  /** Export's own param types, since routedParts() mixes in free parts with no net. */
  pads?: LedPads[];
  mirror?: Mirror;
  sheetMm?: number;
  resistors?: { a: Vec2; b: Vec2 }[];
  switches?: { a: Vec2; b: Vec2; flip?: boolean }[];
  parts?: PlacedPartMark[];
  /** Jumps on this side. The carrier marks them, both files count them. */
  jumps?: Jump[];
}

export interface CarrierExportInput extends CopperExportInput {
  keepOff?: Vec2[];
}

export const defaultElectronicsDesign: ElectronicsDesignAdapter = {
  route: ({ faces, gaps, circuit, sheetMm, sheet, adjacency }) =>
    planRoutes(faces, gaps, circuit, sheetMm, sheet, undefined, undefined, undefined, adjacency ?? null),
  tapeWidth: ({ faces, sheetMm, sheet, circuit }) => tapeWidthFor(faces, sheetMm, sheet, circuit),
  tapeMm: ({ faces, sheetMm, sheet, circuit }) => tapeMmFor(faces, sheetMm, sheet, circuit),
  batteryTerminals: ({ centre, diag, poly, tapeW }) => batteryTerminals(centre, diag, poly, tapeW),
  patternDiag,
  strips: ({ fold, traces, tapeW, baseName, pads, mirror, sheetMm, resistors, switches, parts, jumps }) =>
    buildCopperSvgExport(fold, traces, tapeW, baseName, pads, mirror, sheetMm, resistors, switches, parts, jumps),
  carrier: ({ fold, traces, tapeW, baseName, keepOff, mirror, sheetMm, pads, resistors, switches, parts, jumps }) =>
    buildCopperCarrierExport(
      fold, traces, tapeW, baseName, keepOff, mirror, sheetMm, pads, resistors, switches, parts, jumps,
    ),
};
