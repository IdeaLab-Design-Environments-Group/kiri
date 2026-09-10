/** Build a cutting file for one side and the message about it. No DOM, so the wording is testable */
import type { FoldFile } from "../model/fold-file.js";
import type { Vec2 } from "../model/electronics.js";
import type { Trace2D } from "../model/electronics-routing.js";
import type { LedPads, Mirror, PlacedPartMark } from "../model/copper-svg-export.js";
import type { Jump } from "../model/trace-types.js";
import type { ElectronicsDesignAdapter } from "../model/electronics-design.js";

/** Inputs for one side's cutting file, gathered by the modal */
export interface ExportRequest {
  design: ElectronicsDesignAdapter;
  /** Null before a pattern loads, an export with no pattern is refused */
  fold: FoldFile | null;
  traces: Trace2D[];
  tapeW: number;
  /** Side name, used in the filename and messages */
  side: string;
  mirror: Mirror;
  sheetMm?: number;
  pads?: LedPads[];
  resistors?: { a: Vec2; b: Vec2 }[];
  switches?: { a: Vec2; b: Vec2; flip?: boolean }[];
  parts?: PlacedPartMark[];
  keepOff?: Vec2[];
  /** Drawn wires on neither rail, which the strips file cannot carry */
  unlayeredWires?: number;
  /** Jumps on this side, their lands are already in traces */
  jumps?: Jump[];
}

/** File to save and a message, or only the message when nothing was built */
export interface ExportResult {
  filename?: string;
  svg?: string;
  message: string;
}

/** Note when the saved file is mirrored */
export function mirrorNote(mirror: Mirror): string {
  if (!mirror.x && !mirror.y) return "";
  const axes = [mirror.x ? "left-right" : "", mirror.y ? "top-bottom" : ""].filter(Boolean);
  return ` — mirrored ${axes.join(" and ")}`;
}

/** Two decimals, as cut-file widths are quoted */
function mm(widthMm: number): number {
  return Math.round(widthMm * 100) / 100;
}

/** Refusal that names the empty side */
function nothingToExport(side: string): ExportResult {
  return { message: `Nothing to export on the ${side} — place a battery and at least one LED, or draw a wire` };
}

/** Copper as separate strips, one cut layer per rail. Hand-drawn wires count as copper */
export function stripsExport(req: ExportRequest): ExportResult {
  if (!req.fold || !req.traces.length) return nothingToExport(req.side);
  const out = req.design.strips({
    fold: req.fold, traces: req.traces, tapeW: req.tapeW, baseName: `kiri-${req.side}`, pads: req.pads,
    mirror: req.mirror, sheetMm: req.sheetMm, resistors: req.resistors, switches: req.switches,
    parts: req.parts, jumps: req.jumps,
  });
  const { pwr, gnd } = out.counts;
  let message =
    `Exported ${out.filename} — ${pwr} PWR strip${pwr === 1 ? "" : "s"}, ` +
    `${gnd} GND strip${gnd === 1 ? "" : "s"}, ${mm(out.widthMm)}mm wide${mirrorNote(req.mirror)}`;
  // strip width follows the pattern, which need not be at physical scale
  if (out.tooNarrow) message += " — too narrow to cut; scale the pattern up before cutting";
  // warn about drawn wires on neither PWR nor GND, which this file leaves out
  const missed = req.unlayeredWires ?? 0;
  if (missed > 0) {
    message +=
      ` — warning: ${missed} drawn wire${missed === 1 ? " is" : "s are"} not in this file;` +
      ` the strips file cuts PWR and GND only, so draw a wire from a battery terminal to put it on a rail` +
      ` (the carrier file carries them all)`;
  }
  return { filename: out.filename, svg: out.svg, message };
}

/** Carrier frame holding every trace, drawn ones too, on any net */
export function carrierExport(req: ExportRequest): ExportResult {
  if (!req.fold || !req.traces.length) return nothingToExport(req.side);
  const out = req.design.carrier({
    fold: req.fold, traces: req.traces, tapeW: req.tapeW, baseName: `kiri-${req.side}`,
    keepOff: req.keepOff, mirror: req.mirror, sheetMm: req.sheetMm, pads: req.pads,
    resistors: req.resistors, switches: req.switches, parts: req.parts, jumps: req.jumps,
  });
  const { traces, tabs, jumps } = out.counts;
  let message =
    `Exported ${out.filename} — one frame holding ${traces} trace${traces === 1 ? "" : "s"}, ` +
    `${tabs} tab${tabs === 1 ? "" : "s"} to snip, ${mm(out.widthMm)}mm wide${mirrorNote(req.mirror)}`;
  if (out.padTabs > 0) {
    message += ` — ${out.padTabs} tab${out.padTabs === 1 ? "" : "s"} grip a pad (run too short to grip elsewhere)`;
  }
  if (out.componentTabs > 0) {
    message += ` — warning: ${out.componentTabs} tab${out.componentTabs === 1 ? "" : "s"} pass over a component`;
  }
  if (out.crossingTabs > 0) {
    message += ` — warning: ${out.crossingTabs} tab${out.crossingTabs === 1 ? "" : "s"} cross another trace`;
  }
  if (out.unclosedCuts > 0) {
    // unclosed carrier edges are cut as plain lines and import as line art, so warn
    message +=
      ` — ${out.unclosedCuts} cut${out.unclosedCuts === 1 ? "" : "s"} could not be closed into a shape` +
      ` and ${out.unclosedCuts === 1 ? "is" : "are"} drawn as ${out.unclosedCuts === 1 ? "a line" : "lines"}`;
  }
  if (out.tooNarrow) message += " — too narrow to cut; scale the pattern up before cutting";
  // jump lands look like plain tape stubs, so say the circuit stays open until they are soldered
  if (jumps > 0) {
    message +=
      ` — ${jumps} jump${jumps === 1 ? "" : "s"} to solder by hand: join each pair of J-labelled lands` +
      ` with wire once the sheet is folded`;
  }
  return { filename: out.filename, svg: out.svg, message };
}
