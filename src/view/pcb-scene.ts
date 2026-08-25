/** Pure SVG renderer for scene items, no DOM. Even-odd fills, colours from CSS classes, sheet mm */

/** One drawable item. wire is the drag preview only, committed copper draws as its cut outline */
export type SceneItem =
  | { kind: "poly"; d: string; cls: string; evenodd?: boolean }
  | { kind: "wire"; d: string; cls: string; width: number }
  | { kind: "text"; x: number; y: number; size: number; cls: string; value: string }
  | { kind: "dot"; x: number; y: number; r: number; cls: string };

/** A full canvas by layer, painted in field order: cloth, tiles, copper, parts, marks */
export interface Scene {
  cloth: SceneItem[];
  tiles: SceneItem[];
  copper: SceneItem[];
  parts: SceneItem[];
  marks: SceneItem[];
}

/** Layers in paint order, matching Scene */
const LAYERS: (keyof Scene)[] = ["cloth", "tiles", "copper", "parts", "marks"];

/** Canvas number format: 3 decimals, NaN as 0. Kept in step with electronics-modal's fmt */
export function fmt(n: number): string {
  return Number.isFinite(n) ? String(Math.round(n * 1000) / 1000) : "0";
}

/** A point in a path's `d`, as the canvas writes it. */
export function ptStr(p: { x: number; y: number }): string {
  return `${fmt(p.x)} ${fmt(p.y)}`;
}

/** XML-escape text such as pad names and designators */
function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** One item as SVG, attributes in the canvas's order so output can be compared */
function itemSvg(it: SceneItem): string {
  switch (it.kind) {
    case "poly":
      // fill-rule only when asked, so solid faces match the existing canvas output
      return `<path d="${it.d}" class="${it.cls}"${it.evenodd ? ` fill-rule="evenodd"` : ""} />`;
    case "wire":
      // preview only, see SceneItem
      return (
        `<path d="${it.d}" class="${it.cls}" fill="none" ` +
        `stroke-linecap="round" stroke-linejoin="round" stroke-width="${fmt(it.width)}" />`
      );
    case "text":
      // Upright, with no transform. The y-flip is already in `x`/`y`.
      return (
        `<text x="${fmt(it.x)}" y="${fmt(it.y)}" class="${it.cls}" ` +
        `font-size="${fmt(it.size)}">${esc(it.value)}</text>`
      );
    case "dot":
      return `<circle cx="${fmt(it.x)}" cy="${fmt(it.y)}" r="${fmt(it.r)}" class="${it.cls}" />`;
  }
}

/** A list of items as one SVG fragment, in the order given. */
export function sceneSvg(items: SceneItem[]): string {
  return items.map(itemSvg).join("");
}

/** All layers in stack order. An empty layer emits nothing, no empty group */
export function sceneLayers(s: Scene): string {
  return LAYERS.map((k) => sceneSvg(s[k])).join("");
}

/** An empty scene, to build into. */
export function emptyScene(): Scene {
  return { cloth: [], tiles: [], copper: [], parts: [], marks: [] };
}
