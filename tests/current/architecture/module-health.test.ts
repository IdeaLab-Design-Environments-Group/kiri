/**
 * Module shape ratchet: R11 no model import cycles, R12 no file over 1200 lines,
 * R13 generated files via facades, R14 no tracked iCloud "foo 2.ts" copies. Allowlists only shrink.
 */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, relative, resolve, dirname, sep } from "node:path";

const SRC = resolve(__dirname, "../../../src");
const REPO = resolve(__dirname, "../../..");

/** All .ts files under src/, absolute paths. */
function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (name.endsWith(".ts")) out.push(full);
  }
  return out;
}

/** src-relative posix key with .ts extension, the node id here */
function srcKey(abs: string): string {
  return relative(SRC, abs).split(sep).join("/");
}

/** Relative imports that survive to runtime. Type-only imports are erased, so they can't form cycles */
function runtimeImports(abs: string, source: string): string[] {
  const out: string[] = [];
  const re = /(?:^|\n)\s*import\s+([^;]*?)\s+from\s+["']([^"']+)["']/g;
  for (let m = re.exec(source); m; m = re.exec(source)) {
    const clause = m[1].trim();
    const spec = m[2];
    if (!spec.startsWith(".")) continue;
    if (/^type\b/.test(clause)) continue;
    const braces = clause.match(/\{([\s\S]*)\}/);
    if (braces) {
      const before = clause.slice(0, clause.indexOf("{")).replace(/,\s*$/, "").trim();
      const named = braces[1]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      // no default or namespace binding and every named specifier is type-only
      if (before === "" && named.length > 0 && named.every((n) => /^type\s/.test(n))) continue;
    }
    const target = resolve(dirname(abs), spec);
    out.push(srcKey(target).replace(/\.js$/, ".ts"));
  }
  return out;
}

/** File to runtime imports, only edges to files that exist */
function runtimeGraph(): Map<string, string[]> {
  const files = walk(SRC);
  const known = new Set(files.map(srcKey));
  const graph = new Map<string, string[]>();
  for (const abs of files) {
    const deps = runtimeImports(abs, readFileSync(abs, "utf8")).filter((d) => known.has(d));
    graph.set(srcKey(abs), deps);
  }
  return graph;
}

/** Every simple cycle once: one DFS per start node over nodes sorting at or after it */
function findCycles(graph: Map<string, string[]>): string[][] {
  const nodes = [...graph.keys()].sort();
  const cycles: string[][] = [];
  for (const start of nodes) {
    const path: string[] = [];
    const onPath = new Set<string>();
    const visit = (node: string): void => {
      path.push(node);
      onPath.add(node);
      for (const next of graph.get(node) ?? []) {
        if (next === start) cycles.push([...path]);
        else if (next > start && !onPath.has(next)) visit(next);
      }
      path.pop();
      onPath.delete(node);
    };
    visit(start);
  }
  return cycles;
}

/** Rotation-independent identity for a cycle: its member set, sorted. A -> B -> A === B -> A -> B. */
function cycleKey(cycle: string[]): string {
  return [...new Set(cycle)].sort().join(" + ");
}

/** Runtime cycles in src/model allowed for now. Delete only, never append */
/** No allowed cycles. Break a new one, never list it */
const ALLOWED_CYCLES: string[] = [];

/** Files over the 1200-line limit, budgeted at their current length. Budgets only go down */
const SIZE_BUDGETS: Record<string, number> = {
  // a raise needs a reason in the commit message, as for the ElectronicsDesignAdapter calls
  "view/electronics-modal.ts": 2325,
    "model/copper-svg-export.ts": 1357,
};

const LINE_LIMIT = 1200;

/** wc -l semantics: a trailing newline does not open a new line. */
function lineCount(source: string): number {
  return source.split("\n").length - (source.endsWith("\n") ? 1 : 0);
}

describe("architecture: module health", () => {
  it("R11: src/model has no runtime import cycles beyond the ones being removed", () => {
    const cycles = findCycles(runtimeGraph()).filter((c) =>
      c.some((f) => f.startsWith("model/")),
    );
    const unexpected = cycles
      .filter((c) => !ALLOWED_CYCLES.includes(cycleKey(c)))
      .map((c) => `${c.join(" → ")} → ${c[0]}`);
    expect(
      unexpected,
      `new runtime import cycle(s) — break the cycle, do not add to ALLOWED_CYCLES:\n${unexpected.join("\n")}`,
    ).toEqual([]);
  });

  it("R12: no src file exceeds 1200 lines (generated files and budgeted offenders aside)", () => {
    const bad: string[] = [];
    const shrunk: string[] = [];
    for (const abs of walk(SRC)) {
      const file = srcKey(abs);
      // generated modules are machine output, length not checked
      if (/\.generated\.ts$/.test(file)) continue;
      const lines = lineCount(readFileSync(abs, "utf8"));
      const budget = SIZE_BUDGETS[file];
      if (budget === undefined) {
        if (lines > LINE_LIMIT) bad.push(`${file}: ${lines} lines > ${LINE_LIMIT}`);
      } else if (lines > budget) {
        bad.push(`${file}: ${lines} lines > recorded budget ${budget} — split it, do not raise it`);
      } else if (lines <= LINE_LIMIT) {
        shrunk.push(`${file}: now ${lines} lines — delete its SIZE_BUDGETS entry`);
      }
    }
    expect(bad, bad.join("\n")).toEqual([]);
    expect(shrunk, shrunk.join("\n")).toEqual([]);
  });

  it("R13: generated footprint modules are reached through their facades, not directly", () => {
    // outside model/, use footprint.js and library.js, never the raw generated data. Keep empty
    const DIRECT_GENERATED_IMPORTS: string[] = [];
    const bad: string[] = [];
    for (const abs of walk(SRC)) {
      const file = srcKey(abs);
      if (file.startsWith("model/")) continue;
      if (DIRECT_GENERATED_IMPORTS.includes(file)) continue;
      const source = readFileSync(abs, "utf8");
      const re = /(?:import|export)\s[^;]*?from\s+["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;
      for (let m = re.exec(source); m; m = re.exec(source)) {
        const spec = m[1] ?? m[2];
        if (/\.generated\.js$/.test(spec)) bad.push(`${file} → ${spec}`);
      }
    }
    expect(
      bad,
      `import through model/library.js or model/footprint.js instead:\n${bad.join("\n")}`,
    ).toEqual([]);
  });

  it("R14: no iCloud conflict duplicates are tracked under src/ or tests/", () => {
    // iCloud writes "foo 2.ts" on sync conflicts. Check tracked files via git, untracked ones are noise
    const tracked = execFileSync("git", ["ls-files", "src", "tests"], { cwd: REPO, encoding: "utf8" })
      .split("\n")
      .filter(Boolean);
    const duplicates = tracked.filter((f) => / \d+\.tsx?$/.test(f));
    expect(duplicates, `iCloud conflict copies committed:\n${duplicates.join("\n")}`).toEqual([]);
  });
});
