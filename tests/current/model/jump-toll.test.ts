/** JUMP_TOLL_DIAGS sits on a plateau from 0.25 to 20 diagonals. Adjacency off lays 617, on 27 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { flatFaces, gapGraph, pointInFace, type FlatFace, type Vec2 } from "../../../src/model/electronics.js";
import type { FoldFile } from "../../../src/model/fold-file.js";
import { foldAdjacency, type FoldAdjacency } from "../../../src/model/fold-adjacency.js";
import { planNets } from "../../../src/model/net-routing.js";
import { totalLength } from "../../../src/model/route-metrics.js";
import { tapeWidthFor } from "../../../src/model/electronics-routing.js";
import type { ResolvedNet } from "../../../src/model/netlist.js";

const EXAMPLES = new URL("../../../public/examples/", import.meta.url).pathname;

const mid = (s: [Vec2, Vec2]): Vec2 => ({ x: (s[0].x + s[1].x) / 2, y: (s[0].y + s[1].y) / 2 });

/** One unit toward the face centroid: inside the material, off its boundary. */
function inside(p: Vec2, f: FlatFace): Vec2 {
  const dx = f.centroid.x - p.x, dy = f.centroid.y - p.y;
  const d = Math.hypot(dx, dy);
  return d < 1e-9 ? { x: p.x, y: p.y } : { x: p.x + dx / d, y: p.y + dy / d };
}

/** Terminals as scripts/_jump-sweep.ts places them: the N most separated pairs, one net each. */
function netsStraddling(adj: FoldAdjacency, faces: FlatFace[], n: number): ResolvedNet[] {
  const sep = (p: { lipA: [Vec2, Vec2]; lipB: [Vec2, Vec2] }): number => {
    const a = mid(p.lipA), b = mid(p.lipB);
    return Math.hypot(b.x - a.x, b.y - a.y);
  };
  const ranked = adj.pairs
    .map((pair, i) => ({ pair, i, sep: sep(pair) }))
    .sort((a, b) => b.sep - a.sep || a.i - b.i);
  const out: ResolvedNet[] = [];
  for (const { pair } of ranked) {
    if (out.length >= n) break;
    const fa = faces[pair.faceA], fb = faces[pair.faceB];
    if (!fa || !fb) continue;
    const a = inside(mid(pair.lipA), fa), b = inside(mid(pair.lipB), fb);
    if (pointInFace(faces, a) < 0 || pointInFace(faces, b) < 0) continue;
    const k = out.length;
    out.push({
      id: `n${k}`,
      name: `N${k}`,
      points: [{ part: 2 * k, pad: "1", at: a }, { part: 2 * k + 1, pad: "1", at: b }],
    });
  }
  return out;
}

describe("the jump toll", () => {
  const fold = JSON.parse(readFileSync(`${EXAMPLES}desk-lamp-shade.fkld`, "utf8")) as FoldFile;
  const faces = flatFaces(fold);
  const gaps = gapGraph(fold, faces).gaps;
  const tapeW = tapeWidthFor(faces);
  const adj = foldAdjacency(fold, faces);
  const nets = netsStraddling(adj, faces, 2);

  const at = (toll: number | null) =>
    planNets(nets, faces, gaps, tapeW, [], undefined, undefined, [], [], [], undefined, undefined,
      toll === null ? null : { ...adj, tollDiags: toll });
  const plan = (r: ReturnType<typeof at>) => JSON.stringify({ jumps: r.jumps, traces: r.traces });

  it("gives the same plan everywhere on the plateau", { timeout: 20_000 }, () => {
    // 0.5 to 2 diagonals gives the same whole plan, compared as JSON
    const one = plan(at(1));
    expect(plan(at(0.5)), "tollDiags 0.5 against 1.0").toBe(one);
    expect(plan(at(2)), "tollDiags 2.0 against 1.0").toBe(one);
  });

  it("does not move even at a bridge's price", { timeout: 20_000 }, () => {
    // even at 20 diagonals (BRIDGE_TOLL_DIAGS) the jump wins: going round costs 617 units vs 27
    const one = at(1), bridgePriced = at(20);
    expect(bridgePriced.jumps).toHaveLength(one.jumps.length);
    expect(
      plan(bridgePriced),
      `toll 20 lays ${totalLength(bridgePriced.traces).toFixed(1)} units over ${bridgePriced.jumps.length} jumps, ` +
      `toll 1 lays ${totalLength(one.traces).toFixed(1)} over ${one.jumps.length}`,
    ).toBe(plan(one));
    // a quarter diagonal agrees too
    expect(plan(at(0.25)), "tollDiags 0.25 against 1.0").toBe(plan(one));
  });

  it("is the presence of the hop, not its price, that decides this route", { timeout: 20_000 }, () => {
    // adjacency decides this, going round the desk-lamp-shade rim is the strip's length
    const off = at(null), on = at(1);
    expect(off.jumps).toHaveLength(0);
    expect(on.jumps).toHaveLength(2);
    expect(totalLength(off.traces), "copper with adjacency off").toBeGreaterThan(600);
    expect(totalLength(on.traces), "copper with adjacency on").toBeLessThan(60);
  });
});
