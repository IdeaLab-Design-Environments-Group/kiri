/**
 * Jump tool gestures against a fake host, no DOM or router, modelled on wire-tool.test.ts.
 * Uses desk-lamp-shade: a jump needs real severed edges, its widest rim pair is 305 units apart flat.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { JumpTool, type JumpHost } from "../../../src/view/jump-tool.js";
import { flatFaces, gapGraph, pointInFace, type Circuit, type FlatFace, type Vec2 } from "../../../src/model/electronics.js";
import { tapeMmFor, tapeWidthFor, type RoutedCircuit } from "../../../src/model/electronics-routing.js";
import { DEFAULT_SHEET } from "../../../src/model/fold-strain.js";
import type { FoldFile } from "../../../src/model/fold-file.js";
import {
  foldAdjacency,
  pairContaining,
  type FoldAdjacency,
  type LipPairFlat,
} from "../../../src/model/fold-adjacency.js";
import { manualJumps, resolveJump, type JumpContext } from "../../../src/model/manual-jump.js";
import { checkJump } from "../../../src/model/jump-rules.js";
import type { WireContext } from "../../../src/model/manual-wire.js";

const EXAMPLES = new URL("../../../public/examples/", import.meta.url).pathname;

/** Pixels per flat unit in the fake host, 1 so points are pointer coords */
const PX = 1;
/** Modal snap radius on this pattern: max(2mm, ...) in flat units, which is 2 */
const SNAP = 2;

const EMPTY_ROUTE: RoutedCircuit = {
  traces: [], pads: [], unreachable: [], unseated: [], resistors: [], switches: [], parts: [], nets: [], netFaults: [],
};

const SHADE = (): FoldFile =>
  JSON.parse(readFileSync(`${EXAMPLES}desk-lamp-shade.fkld`, "utf8")) as FoldFile;

function midOf(lip: [Vec2, Vec2]): Vec2 {
  return { x: (lip[0].x + lip[1].x) / 2, y: (lip[0].y + lip[1].y) / 2 };
}

/** Fake editor with the ten methods the tool uses. counts.routed counts fault passes */
function makeHost(circuit: Circuit): {
  host: JumpHost;
  commits: Circuit[];
  faces: FlatFace[];
  adjacency: FoldAdjacency;
  tapeW: number;
  ctx: JumpContext;
  now: () => Circuit;
  live: { innerHTML: string };
  counts: { routed: number };
} {
  const fold = SHADE();
  const faces = flatFaces(fold);
  const gaps = gapGraph(fold, faces).gaps;
  const adjacency = foldAdjacency(fold, faces);
  const tapeW = tapeWidthFor(faces, 130, DEFAULT_SHEET, circuit);
  let current = circuit;
  const commits: Circuit[] = [];
  const live = { innerHTML: "" };
  const counts = { routed: 0 };
  const wire: WireContext = { faces, gaps, circuit: current, tapeW, tapeMm: tapeMmFor(faces, 130) };
  const ctx: JumpContext = { ...wire, adjacency };
  const host: JumpHost = {
    clientToFlat: (e) => ({ x: e.clientX / PX, y: e.clientY / PX }),
    tp: (p) => ({ x: p.x * PX, y: p.y * PX }),
    snapRadiusFlat: () => SNAP,
    circuit: () => current,
    commit: (next) => {
      current = next;
      wire.circuit = next;
      ctx.circuit = next;
      commits.push(next);
    },
    context: () => wire,
    live: () => live,
    routed: () => { counts.routed++; return EMPTY_ROUTE; },
    adjacency: () => adjacency,
    sheet: () => DEFAULT_SHEET,
    drawnJumps: () => current.jumps ?? [],
  };
  return { host, commits, faces, adjacency, tapeW, ctx, now: () => current, live, counts };
}

/** Press and release in place, a tap */
function tap(tool: JumpTool, at: Vec2): void {
  const e = { button: 0, clientX: at.x * PX, clientY: at.y * PX, pointerId: 1 } as unknown as PointerEvent;
  tool.onPointerDown(e);
  tool.onPointerUp(e);
}

function ev(p: Vec2): PointerEvent {
  return { button: 0, clientX: p.x * PX, clientY: p.y * PX, pointerId: 1 } as unknown as PointerEvent;
}

function key(name: string, type: "keydown" | "keyup" = "keydown"): KeyboardEvent {
  return { key: name, type } as unknown as KeyboardEvent;
}

function armed(circuit: Circuit = { leds: [], battery: null }): ReturnType<typeof makeHost> & { tool: JumpTool } {
  const h = makeHost(circuit);
  const tool = new JumpTool(h.host);
  tool.setActive(true);
  return { ...h, tool };
}

/** Rim pair with lips furthest apart in the flat sheet */
function widestPair(adj: FoldAdjacency): { index: number; pair: LipPairFlat } {
  let index = 0;
  let best = -1;
  adj.pairs.forEach((pair, i) => {
    const d = Math.hypot(pair.lipA[0].x - pair.lipB[0].x, pair.lipA[0].y - pair.lipB[0].y);
    if (d > best) {
      best = d;
      index = i;
    }
  });
  return { index, pair: adj.pairs[index]! };
}

/** A face point on no lip, a second tap that cannot be a jump */
function offSeam(faces: FlatFace[], adj: FoldAdjacency, tapeW: number): Vec2 {
  for (let i = 0; i < faces.length; i++) {
    const c = faces[i]!.centroid;
    if (pointInFace(faces, c) !== i) continue;
    if (pairContaining(adj, c, tapeW)) continue;
    return c;
  }
  throw new Error("desk-lamp-shade should have a face whose centroid is on no lip");
}

describe("JumpTool drawing", () => {
  it("makes one jump from two taps on corresponding rim points", () => {
    const { tool, commits, now, adjacency, ctx } = armed();
    const { index, pair } = widestPair(adjacency);

    tap(tool, midOf(pair.lipA));
    expect(commits).toHaveLength(0); // one end down is not a connection, and nothing is committed for it
    expect(tool.drawing()).toBe(true);

    tap(tool, midOf(pair.lipB));
    expect(commits).toHaveLength(1);
    expect(tool.drawing()).toBe(false);

    const jumps = now().jumps ?? [];
    expect(jumps).toHaveLength(1);
    // both ends snapped to a lip and set back into their faces, so it resolves onto the tapped pair
    const resolved = resolveJump(jumps[0]!, ctx)!;
    expect(resolved.pair).toBe(index);
    expect(resolved.pair).toBeGreaterThanOrEqual(0);
    // set back from the lip, a land on the edge hangs ribbon corners off the sheet
    for (const p of [resolved.a, resolved.b]) expect(pointInFace(ctx.faces, p)).toBeGreaterThanOrEqual(0);
    expect(checkJump(resolved, {
      adjacency, tapeW: ctx.tapeW, tapeMm: ctx.tapeMm!, sheet: DEFAULT_SHEET, faces: ctx.faces,
    }, [], [])).toEqual([]);
  });

  it("abandons the half-drawn jump on Escape, committing nothing", () => {
    const { tool, commits, now, adjacency } = armed();
    const { pair } = widestPair(adjacency);
    tap(tool, midOf(pair.lipA));
    expect(tool.onKey(key("Escape"))).toBe(true);
    expect(tool.drawing()).toBe(false);
    expect(commits).toHaveLength(0);
    expect(now().jumps ?? []).toHaveLength(0);
  });

  it("abandons it when the tool is disarmed, rather than committing copper nobody asked for", () => {
    const { tool, commits, adjacency } = armed();
    const { pair } = widestPair(adjacency);
    tap(tool, midOf(pair.lipA));
    tool.setActive(false);
    expect(tool.drawing()).toBe(false);
    expect(commits).toHaveLength(0);
  });

  it("still commits a jump to nowhere, and reports why it will not work", () => {
    const { tool, commits, now, ctx, adjacency, faces, tapeW } = armed();
    const { pair } = widestPair(adjacency);
    tap(tool, midOf(pair.lipA));
    tap(tool, offSeam(faces, adjacency, tapeW));

    // a bad second tap still commits, and a fault says what is wrong
    expect(commits).toHaveLength(1);
    const resolved = resolveJump((now().jumps ?? [])[0]!, ctx)!;
    expect(resolved.pair).toBe(-1);
    const faults = checkJump(resolved, {
      adjacency, tapeW: ctx.tapeW, tapeMm: ctx.tapeMm!, sheet: DEFAULT_SHEET, faces: ctx.faces,
    }, [], []);
    expect(faults.map((f) => f.kind)).toContain("jump-not-adjacent");
    // the tool reads the same faults for the status line
    expect(tool.faults().map((f) => f.kind)).toContain("jump-not-adjacent");
  });

  it("reads no plan on a pointer move — the rubber band must not cost a fault pass", () => {
    const { tool, counts, commits, adjacency } = armed();
    const { pair } = widestPair(adjacency);
    tap(tool, midOf(pair.lipA));
    const before = counts.routed;
    for (let i = 0; i < 20; i++) tool.onPointerMove(ev({ x: 100 + i, y: 40 }));
    expect(counts.routed).toBe(before);
    expect(commits).toHaveLength(0);
  });

  it("highlights the peer lip once the first end is down", () => {
    const { tool, live, adjacency } = armed();
    const { pair } = widestPair(adjacency);
    expect(live.innerHTML).not.toContain("el-jump-peer");

    tap(tool, midOf(pair.lipA));
    expect(live.innerHTML).toContain("el-jump-peer");
    // highlight the lip it welds to, which can be far across the sheet
    const b = midOf(pair.lipB);
    const drawn = [...live.innerHTML.matchAll(/M ([\d.-]+) ([\d.-]+) L ([\d.-]+) ([\d.-]+)/g)]
      .map((m) => ({ a: { x: +m[1]!, y: +m[2]! }, b: { x: +m[3]!, y: +m[4]! } }));
    const peer = drawn.find((d) =>
      Math.hypot(midOf([d.a, d.b]).x - b.x, midOf([d.a, d.b]).y - b.y) < 0.05);
    expect(peer, "the peer lip should be drawn where lip B is").toBeDefined();

    tool.onKey(key("Escape"));
    expect(live.innerHTML).not.toContain("el-jump-peer");
  });

  it("removes the selected jump on Delete, and never one that is still being drawn", () => {
    const { tool, now, ctx, adjacency, faces, tapeW } = armed();
    const { pair } = widestPair(adjacency);
    tap(tool, midOf(pair.lipA));
    tap(tool, midOf(pair.lipB));
    // the new jump is selected, so Delete works on it at once
    expect(tool.selected()).toBe((now().jumps ?? [])[0]!.id);

    // Delete mid-draw does not remove a finished jump. Starting a draft clears the selection
    tap(tool, offSeam(faces, adjacency, tapeW));
    expect(tool.drawing()).toBe(true);
    expect(tool.onKey(key("Delete"))).toBe(false);
    expect(now().jumps ?? []).toHaveLength(1);
    tool.onKey(key("Escape"));

    // tapping a committed jump's land selects it, like a wire's body
    const end = resolveJump((now().jumps ?? [])[0]!, ctx)!.a;
    tap(tool, end);
    expect(tool.selected()).toBe("j1");
    expect(tool.onKey(key("Delete"))).toBe(true);
    expect(now().jumps ?? []).toHaveLength(0);
  });

  it("gives each jump its own id, and keeps both on the circuit", () => {
    const { tool, now, adjacency, ctx } = armed();
    const pairs = adjacency.pairs;
    const first = widestPair(adjacency);
    const second = pairs.findIndex((p, i) =>
      i !== first.index && Math.hypot(p.lipA[0].x - p.lipB[0].x, p.lipA[0].y - p.lipB[0].y) > 100);
    expect(second).toBeGreaterThanOrEqual(0);

    tap(tool, midOf(first.pair.lipA));
    tap(tool, midOf(first.pair.lipB));
    tool.onKey(key("Escape")); // clear the selection so the next tap starts a jump
    tap(tool, midOf(pairs[second]!.lipA));
    tap(tool, midOf(pairs[second]!.lipB));

    const jumps = now().jumps ?? [];
    expect(jumps.map((j) => j.id)).toEqual(["j1", "j2"]);
    expect(manualJumps({ ...ctx, circuit: now() }).map((j) => j.pair)).toEqual([first.index, second]);
  });
});
