/**
 * Embedded FKLD viewer (public/viewer/index.html) driven by hand. Label font-size is in viewBox units,
 * so 9px covered the canvas. Local strict DOM stub, setAttribute throws on non-finite numbers.
 */
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const VIEWER = fileURLToPath(new URL("../../../public/viewer/index.html", import.meta.url));
const EXAMPLES = fileURLToPath(new URL("../../../public/examples/", import.meta.url));

/** Canvas size the stub reports, label size derives from it */
const CANVAS_PX = { width: 900, height: 600 };
/** Viewer viewBox span in user units */
const VIEWBOX_SPAN = 2;

class StubEl {
  readonly children: StubEl[] = [];
  readonly attrs: Record<string, string> = {};
  readonly handlers: Record<string, ((ev: unknown) => void)[]> = {};
  style: Record<string, string> = {};
  classList = { add() {}, remove() {}, toggle() {} };
  dataset: Record<string, string> = {};
  textContent = "";
  innerHTML = "";
  value = "";
  className = "";
  checked = false;
  hidden = false;
  type = "";

  constructor(readonly tag: string) {}

  setAttribute(name: string, value: unknown): void {
    const bad = value === undefined || value === null
      || (typeof value === "number" && !Number.isFinite(value));
    if (bad) throw new Error(`<${this.tag} ${name}="${String(value)}">`);
    this.attrs[name] = String(value);
  }
  getAttribute(name: string): string | undefined { return this.attrs[name]; }
  appendChild(child: StubEl): StubEl { this.children.push(child); return child; }
  prepend(child: StubEl): StubEl { this.children.unshift(child); return child; }
  removeChild(child: StubEl): void { this.children.splice(this.children.indexOf(child), 1); }
  remove(): void {}
  addEventListener(type: string, fn: (ev: unknown) => void): void {
    (this.handlers[type] ??= []).push(fn);
  }
  removeEventListener(): void {}
  fire(type: string): void { for (const fn of this.handlers[type] ?? []) fn({}); }
  querySelector(): StubEl { return new StubEl("div"); }
  querySelectorAll(): StubEl[] { return []; }
  getBoundingClientRect() { return { left: 0, top: 0, ...CANVAS_PX }; }
  focus(): void {}
  click(): void {}
}

interface ViewerApi {
  loadObject: (file: unknown, name: string) => void;
  render: () => void;
  layers: Record<string, { on: boolean }>;
  canvas: StubEl;
  status: StubEl;
  sample: StubEl;
  sidebar: StubEl;
  win: Record<string, unknown>;
  messageListeners: ((e: unknown) => void)[];
  toggles: { name: string; press: (on: boolean) => void }[];
}

/** Run the page's inline script against the stub and return a driver */
function loadViewer(): ViewerApi {
  const html = readFileSync(VIEWER, "utf8");
  const open = html.indexOf("<script>") + "<script>".length;
  const script = html.slice(open, html.indexOf("</script>", open));

  const byId = new Map<string, StubEl>();
  const document = {
    getElementById(id: string) {
      if (!byId.has(id)) byId.set(id, new StubEl(id));
      return byId.get(id)!;
    },
    createElement: (tag: string) => new StubEl(tag),
    createElementNS: (_ns: string, tag: string) => new StubEl(tag),
    addEventListener() {},
    querySelector: () => new StubEl("div"),
    querySelectorAll: () => [] as StubEl[],
    body: new StubEl("body"),
  };
  const messageListeners: ((e: unknown) => void)[] = [];
  const window: Record<string, unknown> = {
    addEventListener(type: string, fn: (e: unknown) => void) { if (type === "message") messageListeners.push(fn); },
    removeEventListener() {},
    location: { search: "", origin: "http://localhost:4173" }, devicePixelRatio: 2,
    requestAnimationFrame: () => 0,
  };
  window.__el = (id: string) => document.getElementById(id);
  window.parent = window;   // "not in an iframe", so the postMessage handshake stays out of the way

  const api = new Function(
    "document", "window", "FileReader", "requestAnimationFrame", "localStorage",
    `${script}\nreturn { loadObject, render, layers };`,
  )(document, window, class {}, () => 0, { getItem: () => null, setItem: () => {} }) as ViewerApi;

  const group = document.getElementById("toggle-group");
  const toggles = group.children.map((label) => {
    const box = label.children.find((c) => c.tag === "input")!;
    return {
      name: label.textContent,
      press: (on: boolean) => { box.checked = on; box.fire("change"); },
    };
  });
  return {
    ...api,
    canvas: document.getElementById("canvas"),
    status: document.getElementById("status-text"),
    sample: document.getElementById("load-sample"),
    sidebar: document.getElementById("sidebar"),
    win: window,
    messageListeners,
    toggles,
  };
}

function example(name: string): unknown {
  return JSON.parse(readFileSync(EXAMPLES + name, "utf8"));
}

const MODELS = readdirSync(EXAMPLES).filter((f) => f.endsWith(".fkld"));

function texts(root: StubEl): StubEl[] {
  const out: StubEl[] = root.tag === "text" ? [root] : [];
  for (const child of root.children) out.push(...texts(child));
  return out;
}

describe("view/fkld-viewer", () => {
  it("has a model to draw", () => {
    expect(MODELS.length).toBeGreaterThan(0);
  });

  it("draws every layer of every bundled model, on and off, without throwing", () => {
    const viewer = loadViewer();
    for (const name of MODELS) {
      viewer.loadObject(example(name), name);
      for (const toggle of viewer.toggles) {
        expect(() => toggle.press(true), `${name}: ${toggle.name} on`).not.toThrow();
        expect(() => toggle.press(false), `${name}: ${toggle.name} off`).not.toThrow();
      }
    }
  });

  it("sizes labels in user units, so a label cannot swamp the viewBox", () => {
    // every label has a size, and it is a small fraction of the 2-unit viewBox
    const viewer = loadViewer();
    viewer.loadObject(example("house.fkld"), "house.fkld");
    for (const name of ["Vertices", "Face Text", "Molecules"]) {
      viewer.toggles.find((t) => t.name === name)!.press(true);
    }
    const labels = texts(viewer.canvas);
    expect(labels.length).toBeGreaterThan(0);
    for (const label of labels) {
      const size = Number(label.getAttribute("font-size"));
      expect(size, `<text> with no font-size: ${label.textContent}`).toBeGreaterThan(0);
      expect(size).toBeLessThan(VIEWBOX_SPAN / 10);
    }
  });

  it("scales a label to the canvas: nine pixels of a six-hundred-pixel side", () => {
    // 9px on a 600px side is 9 * 2 / 600 = 0.03 user units
    const viewer = loadViewer();
    viewer.loadObject(example("house.fkld"), "house.fkld");
    viewer.toggles.find((t) => t.name === "Vertices")!.press(true);
    const size = Number(texts(viewer.canvas)[0]!.getAttribute("font-size"));
    expect(size).toBeCloseTo((9 * VIEWBOX_SPAN) / Math.min(CANVAS_PX.width, CANVAS_PX.height), 6);
  });

  it("says so when a layer the file has no data for is switched on", () => {
    // house.fkld is darted, so no molecules: Molecules draws nothing and needs a visible note
    const viewer = loadViewer();
    viewer.loadObject(example("house.fkld"), "house.fkld");
    viewer.toggles.find((t) => t.name === "Molecules")!.press(true);
    expect(viewer.status.textContent).toMatch(/annotates none/);
  });

  it("stays quiet when the layer does have something to draw", () => {
    const viewer = loadViewer();
    viewer.loadObject(example("akde-hex.fkld"), "akde-hex.fkld");
    viewer.toggles.find((t) => t.name === "Molecules")!.press(true);
    expect(viewer.status.textContent).not.toMatch(/annotates none/);
    expect(texts(viewer.canvas).some((t) => t.textContent.startsWith("θ="))).toBe(true);
  });

  it("points at Vertices when Curvature is switched on alone", () => {
    // Curvature only recolours vertex dots, so alone it shows nothing
    const viewer = loadViewer();
    viewer.loadObject(example("house.fkld"), "house.fkld");
    viewer.toggles.find((t) => t.name === "Curvature")!.press(true);
    expect(viewer.status.textContent).toMatch(/switch Vertices on/);
  });

  it("gives text the same stroke escape hatch the shapes have", () => {
    // label halo needs non-scaling-stroke or its width is in user units
    const css = readFileSync(VIEWER, "utf8");
    const rule = /svg polygon,[^{]*\{\s*vector-effect: non-scaling-stroke;/.exec(css);
    expect(rule, "the non-scaling-stroke rule moved or was renamed").not.toBeNull();
    expect(rule![0]).toContain("svg text");
  });

  it("loads the bundled sample from a button, where the one-entry dropdown used to be", () => {
    // Load sample is a button here, no one-entry select
    const html = readFileSync(VIEWER, "utf8");
    expect(html).toContain('id="load-sample"');
    expect(html, "the one-entry Example dropdown is back").not.toContain('id="example-select"');

    const viewer = loadViewer();
    expect(viewer.sample.handlers.click ?? [], "the button is markup with nothing behind it")
      .toHaveLength(1);
  });

  it("states no font-size in CSS pixels for the SVG labels", () => {
    const css = readFileSync(VIEWER, "utf8");
    for (const cls of ["face-text", "vert-text"]) {
      const rule = new RegExp(`svg \\.${cls}\\s*\\{[^}]*\\}`).exec(css)?.[0] ?? "";
      expect(rule, `svg .${cls} rule not found`).not.toBe("");
      expect(rule).not.toMatch(/font-size/);
    }
  });

  it("HTML-escapes every file-supplied string the sidebar prints", () => {
    const viewer = loadViewer();
    viewer.loadObject({
      vertices_coords: [[0, 0], [1, 0], [0, 1]],
      faces_vertices: [[0, 1, 2]],
      edges_vertices: [[0, 1], [1, 2], [2, 0]],
      edges_assignment: ["<img src=x onerror=assign>", "B", "B"],
      frame_unit: "<img src=x onerror=unit>",
      frame_attributes: ["<img src=x onerror=attr>"],
      "fkld:meta_fkldSpec": "<img src=x onerror=spec>",
      "fkld:edges_cutType": ["<img src=x onerror=cut>", null, null],
      "fkld:vertices_curvatureClass": ["<img src=x onerror=curv>", null, null],
      "fkld:faces_materialId": ["<img src=x onerror=mat>"],
    }, "evil.fkld");
    const html = viewer.sidebar.innerHTML;
    expect(html).not.toMatch(/<img/);
    for (const tag of ["assign", "unit", "attr", "spec", "cut", "curv", "mat"]) {
      expect(html, tag).toContain(`&lt;img src=x onerror=${tag}&gt;`);
    }
  });

  it("only accepts kirigamizer:load from its parent window on the same origin", () => {
    const viewer = loadViewer();
    const parent = { postMessage() {} };
    viewer.win.parent = parent;
    expect(viewer.messageListeners).toHaveLength(1);
    const send = (source: unknown, origin: string) => viewer.messageListeners[0]!({
      source, origin, data: { type: "kirigamizer:load", fkld: { vertices_coords: [[0, 0]] }, name: "m.fkld" },
    });
    const status = () => viewer.status.textContent;

    send({}, "http://localhost:4173");
    send(parent, "https://evil.example");
    expect(status()).not.toMatch(/m\.fkld/);

    send(parent, "http://localhost:4173");
    expect(status()).toMatch(/m\.fkld/);
  });
  it("shows the x/y/z view buttons only while the folded shape is on screen", () => {
    const viewer = loadViewer();
    const house = example("house.fkld") as { vertices_coords: number[][]; file_frames?: unknown[] };
    const withFold = {
      ...house,
      file_frames: [{
        frame_classes: ["foldedForm"],
        vertices_coords: house.vertices_coords.map((c) => [c[0] ?? 0, c[1] ?? 0, 0]),
      }],
    };
    const el = (id: string) => (viewer.win.__el as (i: string) => StubEl)(id);
    viewer.loadObject(withFold, "fold.fkld");
    expect(el("view-group").hidden).toBe(true); // flat pattern: a 2D sheet, no axis snaps
    el("shape-toggle").fire("click");
    expect(el("view-group").hidden).toBe(false); // Folded mode
    el("shape-toggle").fire("click");
    expect(el("view-group").hidden).toBe(true);
  });
  it("has no viewer Import file input", () => {
    expect(readFileSync(VIEWER, "utf8")).not.toContain('id="file-input"');
  });
});
