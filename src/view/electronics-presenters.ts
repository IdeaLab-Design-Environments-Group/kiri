/** DOM-free, this-free presenters for the electronics side panels and status line, from plain data */
import type { Circuit } from "../model/electronics.js";
import type { RoutedCircuit } from "../model/electronics-routing.js";
import type { Vec2 } from "../model/electronics.js";
import { GND_NET_ID, PWR_NET_ID, netColour } from "../model/net-palette.js";
import { BATTERY_GND_PAD, BATTERY_PART, BATTERY_PWR_PAD } from "../model/electronics.js";
import { designators } from "../model/part-render.js";
import { terminals } from "../model/footprint.js";
import { PART_BY_ID } from "./electronics-palette.js";
import { ERRORS } from "../model/wire-rules.js";

const isZero = (p: Vec2): boolean => p.x === 0 && p.y === 0;

/** Battery terminals in panel order */
const BATTERY_TERMINALS = [BATTERY_PWR_PAD, BATTERY_GND_PAD];

/** A row under a net in the panel. Derived rows come from the bus router and are never stored */
export interface NetRow {
  net: string;
  /** Display label, `R1 · 2` or `Battery +` */
  label: string;
  derived: boolean;
  part?: number;
  pad?: string;
}

/**
 * Battery and hinge LED membership of PWR and GND, derived each render and never stored.
 * Battery rows come from routed.battery since a battery alone routes no traces. Unreached copper gets no row.
 */
export function derivedNetRows(circuit: Circuit, routed: RoutedCircuit): NetRow[] {
  const nets = circuit.nets ?? [];
  const have = new Set(nets.map((n) => n.id));
  if (!have.has(PWR_NET_ID) || !have.has(GND_NET_ID)) return [];
  // Nothing routed and no battery in the plan: claim nothing.
  if (!routed.traces.length && !routed.battery) return [];
  const rows: NetRow[] = [];
  // derived battery rows only for circuits saved before the battery had stored terminals
  const stored = (circuit.terminals ?? []).some((t) => t.part === BATTERY_PART);
  if (routed.battery && !stored) {
    rows.push({ net: PWR_NET_ID, label: "battery +", derived: true });
    rows.push({ net: GND_NET_ID, label: "battery −", derived: true });
  }
  circuit.leds.forEach((_led, i) => {
    if (routed.unreachable.includes(i)) return;
    const pads = routed.pads[i];
    if (!pads || (isZero(pads.pwr) && isZero(pads.gnd))) return;
    rows.push({ net: PWR_NET_ID, label: `LED ${i + 1} +`, derived: true });
    rows.push({ net: GND_NET_ID, label: `LED ${i + 1} −`, derived: true });
  });
  return rows;
}

/** All net rows, wired and derived. Kept out of circuit.terminals so derived rows never get stored */
export function netPanelRows(circuit: Circuit, routed: RoutedCircuit): NetRow[] {
  const tags = designators(circuit.parts ?? []);
  const stored = (circuit.terminals ?? []).map((t) => ({
    net: t.net,
    label: `${t.part === BATTERY_PART ? "BT1" : tags[t.part] ?? `part ${t.part}`} · ${t.pad}`,
    derived: false,
    part: t.part,
    pad: t.pad,
  }));
  return [...stored, ...derivedNetRows(circuit, routed)];
}

/** Count marker for a net the router could not finish, or null */
export function strandedOn(routed: RoutedCircuit, netId: string): { count: number; why: string } | null {
  const on = (routed.nets ?? []).find((n) => n.id === netId);
  if (!on || !on.stranded.length) return null;
  return {
    count: on.stranded.length,
    why: on.why ?? `${on.stranded.length} terminals could not be reached`,
  };
}

/** A net's tree row and its child rows */
export interface NetPanelRow {
  id: string;
  name: string;
  /** Net colour, resolved with the palette index fallback */
  colour: string;
  open: boolean;
  /** Child rows, stored pads and derived router rows */
  pads: NetRow[];
  /** Twisty glyph, disabled state and screen reader text */
  twist: { glyph: string; disabled: boolean; label: string; title: string };
  tally: { text: string; title: string };
  stranded: { count: number; why: string } | null;
  colourTitle: string;
  colourLabel: string;
  nameLabel: string;
  deleteTitle: string;
}

/** Header count of declared nets */
export function netTally(circuit: Circuit): { text: string; title: string } {
  const n = (circuit.nets ?? []).length;
  return { text: String(n), title: `${n} net${n === 1 ? "" : "s"} declared` };
}

/**
 * Nets tree entries in declaration order. Counts include derived rows, see derivedNetRows.
 * stranded shows where the router could not finish the net.
 */
export function buildNetRows(
  circuit: Circuit,
  routed: RoutedCircuit,
  openNets: ReadonlySet<string>,
): NetPanelRow[] {
  const wired = netPanelRows(circuit, routed);
  return (circuit.nets ?? []).map((net, i) => {
    const on = wired.filter((t) => t.net === net.id);
    const open = openNets.has(net.id);
    return {
      id: net.id,
      name: net.name,
      colour: netColour(net, i),
      open,
      pads: on,
      // disabled when empty so the rows stay aligned
      twist: {
        glyph: on.length === 0 ? "·" : open ? "▾" : "▸",
        disabled: on.length === 0,
        label: on.length === 0
          ? `${net.name} has no pads`
          : open ? `Collapse ${net.name}` : `Expand ${net.name}`,
        title: on.length === 0
          ? "No pads on this net yet"
          : open ? "Hide this net's pads" : "Show this net's pads",
      },
      tally: {
        text: String(on.length),
        title: `${on.length} pad${on.length === 1 ? "" : "s"} on this net`,
      },
      stranded: strandedOn(routed, net.id),
      colourTitle: `Colour for ${net.name}`,
      colourLabel: `Colour for net ${net.name}`,
      nameLabel: `Net name: ${net.name}`,
      deleteTitle: `Delete the net ${net.name}, and unwire its pads`,
    };
  });
}

/** A placed library part's row in the parts panel */
export interface PartPanelRow {
  index: number;
  /** Designator shown on the canvas, like `R1` */
  tag: string;
  /** Part note, else its id, else the raw component id for unknown parts */
  note: string;
  /** Terminals on a net out of the part's total */
  wired: { on: number; pads: number; text: string; title: string };
  /** Nothing wired, flagged like an unassigned pad */
  unassigned: boolean;
  /** Row and canvas selection stay in sync both ways */
  active: boolean;
  title: string;
}

/**
 * One row per placed library part, with how many of its terminals are on a net.
 * No delete here, removal goes through removeSelected and reindexTerminals.
 */
export function buildPartRows(
  circuit: Circuit,
  selected: { kind: string; index: number } | null,
): PartPanelRow[] {
  const parts = circuit.parts ?? [];
  const tags = designators(parts);
  const stored = circuit.terminals ?? [];
  const rows = parts.map((part, i) => {
    const comp = PART_BY_ID.get(part.component);
    const pads = comp ? terminals(comp.footprint).length : 0;
    const on = stored.filter((t) => t.part === i).length;
    const tag = tags[i] ?? `part ${i + 1}`;
    return {
      index: i,
      tag,
      note: comp ? comp.note || comp.id : part.component,
      wired: {
        on,
        pads,
        text: `${on}/${pads}`,
        title: `${on} of ${pads} pad${pads === 1 ? "" : "s"} on a net`,
      },
      unassigned: pads > 0 && on === 0,
      active: selected?.kind === "part" && selected.index === i,
      title: `${tag} — ${comp?.note || part.component}`,
    };
  });
  const battery = batteryPartRow(circuit, selected);
  // battery first, everything wires back to it
  return battery ? [battery, ...rows] : rows;
}

/** Battery's parts list row, or null. Not in Circuit.parts, addressed by BATTERY_PART */
function batteryPartRow(
  circuit: Circuit,
  selected: { kind: string; index: number } | null,
): PartPanelRow | null {
  if (!circuit.battery) return null;
  const on = (circuit.terminals ?? []).filter((t) => t.part === BATTERY_PART).length;
  return {
    index: BATTERY_PART,
    tag: "BT1",
    note: "Battery",
    wired: {
      on,
      pads: BATTERY_TERMINALS.length,
      text: `${on}/${BATTERY_TERMINALS.length}`,
      title: `${on} of ${BATTERY_TERMINALS.length} terminals on a net`,
    },
    unassigned: on === 0,
    active: selected?.kind === "part" && selected.index === BATTERY_PART,
    title: "BT1 — the battery, + on PWR and − on GND",
  };
}

/** Header count of placed parts, battery included */
export function partsTally(circuit: Circuit): { text: string; title: string } {
  const n = (circuit.parts ?? []).length + (circuit.battery ? 1 : 0);
  return { text: String(n), title: `${n} part${n === 1 ? "" : "s"} placed` };
}

/** A pad row under the selected part */
export interface PadPanelRow {
  pad: string;
  /** Net name, "" when unassigned */
  netName: string;
  /** Net colour, null when unassigned (dot kept at zero size) */
  colour: string | null;
  padTitle: string;
  /** Last row closes the guide line */
  last: boolean;
}

/** Pads panel data, or null when there is nothing to show */
export interface PadPanel {
  /** Panel heading naming the part */
  heading: string;
  /** Declared net names for the datalist */
  suggestions: string[];
  rows: PadPanelRow[];
}

/**
 * Selected part's pads with their nets. Null for LEDs, legacy parts and stale indices.
 * Names come from terminals(fp), so mounting pegs are not offered.
 */
export function buildPadRows(
  circuit: Circuit,
  selected: { kind: string; index: number } | null,
): PadPanel | null {
  const isBattery = selected?.kind === "part" && selected.index === BATTERY_PART;
  const part = selected?.kind === "part" ? (circuit.parts ?? [])[selected.index] : undefined;
  const comp = part ? PART_BY_ID.get(part.component) : undefined;
  if (!selected || (isBattery ? !circuit.battery : !part || !comp)) return null;
  const nets = circuit.nets ?? [];
  const stored = circuit.terminals ?? [];
  // battery has no footprint, its terminals are named directly (+ and −)
  const pads: [string, ...unknown[]][] = isBattery
    ? BATTERY_TERMINALS.map((name) => [name])
    : terminals(comp!.footprint) as never;
  return {
    heading: isBattery ? "Battery terminals" : `${comp!.id} pads`,
    suggestions: nets.map((n) => n.name),
    rows: pads.map(([padName], i) => {
      const on = stored.find((t) => t.part === selected.index && t.pad === padName)?.net ?? "";
      const at = nets.findIndex((n) => n.id === on);
      const net = at < 0 ? undefined : nets[at]!;
      return {
        pad: padName,
        netName: net?.name ?? "",
        // net colour dot, null when unassigned so names stay aligned
        colour: net ? netColour(net, at) : null,
        padTitle: isBattery ? `The battery's ${padName} terminal` : `Pad ${padName}`,
        last: i === pads.length - 1,
      };
    }),
  };
}

/** PWR and GND rails are worth planning: a battery and at least one LED (#37) */
export function railsReady(circuit: Circuit): boolean {
  return !!circuit.battery && hasLed(circuit);
}

function hasLed(circuit: Circuit): boolean {
  return ledCount(circuit) > 0;
}

/** All LEDs: hinge LEDs plus LED library parts (#57) */
export function ledCount(circuit: Circuit): number {
  return circuit.leds.length + (circuit.parts ?? []).filter((p) => /^LED/.test(p.component)).length;
}

/** Netlist faults from resolveNetlist (via planRoutes netFaults) as one sentence */
export function netlistTrouble(circuit: Circuit, routed: RoutedCircuit): string {
  // an empty net is not a fault, only a net with one pad. Seeded PWR and GND start empty
  const wired = new Set((circuit.terminals ?? []).map((t) => t.net));
  const faults = (routed.netFaults ?? []).filter(
    (f) => !(f.kind === "single-terminal-net" && f.net != null && !wired.has(f.net)),
  );
  const stranded = (routed.nets ?? []).reduce((a, n) => a + n.stranded.length, 0);
  const parts: string[] = [];
  if (faults.length) {
    parts.push(
      `${faults.length} netlist fault${faults.length === 1 ? "" : "s"}: ${faults[0]!.why}`,
    );
  }
  if (stranded) {
    parts.push(
      `${stranded} terminal${stranded === 1 ? "" : "s"} could not be reached without crossing another net`,
    );
  }
  return parts.length ? ` · ${parts.join(" · ")}` : "";
}

/** Status line inputs. routedPartCount and wire fields come from the plan and the live WireTool */
export interface StatusInput {
  circuit: Circuit;
  routed: RoutedCircuit;
  /** routedParts().length, what the plan placed */
  routedPartCount: number;
  /** Hand-drawn wire count */
  wireCount: number;
  /** Wire tool has the canvas, its hints only apply then */
  wiring: boolean;
  wireFaults: readonly { kind: string; why: string }[];
  wireDrawing: boolean;
  stale: boolean;
  autoRoute: boolean;
  /** Parts on rails, see placedCount */
  placedCount: number;
  selected: { kind: "led" | "part" | "resistor" | "switch"; index: number } | null;
  /** Selected item, undefined if the index is stale */
  picked: { flip?: boolean } | undefined;
}

/** Full status line. Order: counts, netlist faults, stale copper, selection hint */
export function statusLine(input: StatusInput): string {
  const { circuit, routed } = input;
  const n = ledCount(circuit);
  const batt = circuit.battery ? "battery set" : "no battery";
  // empty circuit is not written as a fault
  let msg = n > 0
    ? `${n} LED${n === 1 ? "" : "s"} · ${batt}`
    : circuit.battery ? "no LEDs yet · battery set" : "no LEDs or battery yet";
  if (!circuit.battery && n > 0) msg += " · add a battery";
  // warn about free LEDs with no pad on a net (#57)
  const onNet = new Set((circuit.terminals ?? []).map((t) => t.part));
  const dark = (circuit.parts ?? []).filter((p, i) => p.free && /^LED/.test(p.component) && !onNet.has(i)).length;
  if (dark > 0) {
    msg += ` · ${dark} free LED part${dark === 1 ? " is" : "s are"} on no net yet — select one and set its pads` +
      " to PWR and GND";
  }
  // battery pads shrink to fit a small tile, but only so far
  if (circuit.battery && routed.batteryOverhang) {
    msg += " · the battery's pads hang off its tile — move it to a bigger one";
  }
  // report unreachable and unseated LEDs separately, the fixes differ
  const unseated = (routed.unseated ?? []).length;
  const un = routed.unreachable.length - unseated;
  if (un > 0 && circuit.battery) msg += ` · ${un} unreachable`;
  if (unseated > 0) {
    msg += ` · ${unseated} ${unseated === 1 ? "LED does" : "LEDs do"} not fit on ${unseated === 1 ? "its" : "their"} hinge`;
  }
  // router drops parts that do not fit, report them
  const short = [
    ["switch", (circuit.switches ?? []).length - routed.switches.length],
    ["resistor", (circuit.resistors ?? []).length - routed.resistors.length],
    ["part", (circuit.parts ?? []).length - input.routedPartCount],
  ] as const;
  for (const [what, missing] of short) {
    if (missing > 0) {
      msg += ` · ${missing} ${what}${missing === 1 ? "" : "s"} did not fit — that run is too short for the part`;
    }
  }
  // hand wire count, plus faults on the wire being drawn
  const wires = input.wireCount;
  if (wires > 0) msg += ` · ${wires} hand wire${wires === 1 ? "" : "s"}`;
  if (input.wiring) {
    // errors: not cuttable as drawn. Warnings: cuttable at a cost. Rules from wire-rules.ts
    const faults = input.wireFaults;
    const bad = faults.filter((f) => ERRORS.has(f.kind as never));
    msg += bad.length
      // finishing still lays the wire and the router reports the short, so do not word it as a refusal (#64)
      ? ` · laid if you finish, but not cuttable as drawn: ${bad[0]!.why}`
      : faults.length
        ? ` · ${faults.length} warning${faults.length === 1 ? "" : "s"}, still cuttable: ${faults[0]!.why}`
        : input.wireDrawing
          ? " · tap to lay a point, tap the last one or press Enter to finish"
          : " · tap the pattern to start a wire";
  }
  // skip stale netlist faults while Auto waits for the other half of the rails
  const waiting = input.autoRoute && input.stale && !!circuit.battery !== hasLed(circuit);
  if (!waiting) msg += netlistTrouble(circuit, routed);
  // stale warning before the selection hint since it is about the whole drawing
  if (waiting) msg += " · copper is planned once there is an LED and a battery — or press Route";
  else if (input.stale) msg += " · copper is out of date — press Route";
  else if (!input.autoRoute) msg += " · routing on request";
  const sel = input.selected;
  const picked = input.picked;
  if (sel?.kind === "part" && sel.index === BATTERY_PART) {
    // battery has its own hint: no turning, removed by tapping its tile
    msg += " · Battery selected — its two terminals are in the pads panel";
  } else if (sel && picked) {
    const what = sel.kind === "led"
      ? "LED"
      : sel.kind === "part"
        ? PART_BY_ID.get((circuit.parts ?? [])[sel.index]?.component ?? "")?.note ?? "Part"
        : sel.kind === "resistor" ? "Resistor" : "Switch";
    msg += ` · ${what} ${sel.index + 1} selected — R to turn it round, Delete to remove`;
    msg += picked.flip !== undefined
      ? " (orientation fixed — R again to let the router choose)"
      : " (router chooses)";
  } else if (n > 0 || input.placedCount > 0) {
    msg += " · click a component to select it";
  }
  return msg;
}

/** Whether the canvas should say the copper is not there yet: parts exist, but the plan is stale or missing. */
export function routeHintShown(ledCount: number, stale: boolean): boolean {
  return ledCount > 0 && stale;
}

/**
 * Keep the Route button and the strip on the canvas in step with the plan.
 *
 * Manual routing is the default, so a freshly placed LED has no copper under it and the status line was
 * the only sign. The button takes `is-stale` (it pulses) and the `.el-route-hint` strip in the same
 * editor body is shown for as long as the plan is out of date.
 */
export function syncRouteHint(
  routeBtn: { classList: { toggle(name: string, force?: boolean): unknown }; closest?(sel: string): unknown } | null | undefined,
  ledCount: number,
  stale: boolean,
): void {
  routeBtn?.classList.toggle("is-stale", stale);
  const body = routeBtn?.closest?.(".el-body") as
    | { querySelector(sel: string): { hidden: boolean } | null; classList?: { toggle(name: string, force?: boolean): unknown } }
    | null | undefined;
  // The stylesheet draws the planned copper dimmed and dashed under this class, so old copper is not read as
  // current. Hand-drawn wires are not the plan's and stay solid.
  body?.classList?.toggle("is-route-stale", stale);
  const strip = body?.querySelector(".el-route-hint");
  if (strip) strip.hidden = !routeHintShown(ledCount, stale);
}

/**
 * Show the selected wire's width in the sidebar: its own width in millimetres, or empty with the plan's tape
 * as the placeholder when it takes that. Left alone while the box has focus, so a refresh does not rewrite
 * what the author is in the middle of typing.
 */
export function syncWireWidth(
  group: Element | null | undefined,
  widthMm: number | null,
  autoMm: number,
): void {
  const box = (group as { querySelector?(sel: string): unknown } | null | undefined)
    ?.querySelector?.(".el-wire-width") as
    | { value: string; placeholder: string; ownerDocument?: { activeElement: unknown } }
    | null | undefined;
  if (!box) return;
  box.placeholder = `auto (${Math.round(autoMm * 100) / 100})`;
  if (box.ownerDocument?.activeElement === box) return;
  box.value = widthMm === null ? "" : String(Math.round(widthMm * 100) / 100);
}

/**
 * The line under the export buttons: shown while it has text, hidden when it is empty.
 *
 * A refusal ("nothing to export on the inside") used to be only the line at the foot of the page, easy to miss when
 * the button you pressed is in the side panel: it looked like a button that does nothing.
 */
export function syncExportNote(root: Element | null | undefined, text: string): void {
  const note = root?.querySelector?.(".el-export-note") as { textContent: string | null; hidden: boolean } | null | undefined;
  if (!note) return;
  note.textContent = text;
  note.hidden = text === "";
}

/** Tab slider labels per detail level, 1-based */
export const TAB_DETAIL_NAMES = ["one per run", "few", "normal", "many", "most"] as const;

/** Label for the nearest slider level */
export function tabDetailName(level: number): string {
  const i = Math.max(0, Math.min(TAB_DETAIL_NAMES.length - 1, Math.round(level) - 1));
  return TAB_DETAIL_NAMES[Number.isFinite(i) ? i : 2]!;
}

/** Write the tab slider label */
export function syncTabDetail(root: Element | null | undefined, level: number): void {
  const out = root?.querySelector?.(".el-tab-detail-value") as { textContent: string | null } | null | undefined;
  if (out) out.textContent = tabDetailName(level);
}

/** Wire group elements, any may be missing */
export interface WireSection {
  group: { hidden: boolean } | null;
  width: { disabled: boolean } | null;
  del: { disabled: boolean } | null;
  note: { hidden: boolean } | null;
}

/** Show the Wire group whenever the wire tool is armed, greyed out until a wire is selected (#64) */
export function syncWireSection(els: WireSection, armed: boolean, selectedWire: string | null): void {
  const none = selectedWire === null;
  if (els.group) els.group.hidden = !armed && none;
  if (els.width) els.width.disabled = none;
  if (els.del) els.del.disabled = none;
  if (els.note) els.note.hidden = !none;
}
