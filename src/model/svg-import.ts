/** Sanitises an untrusted SVG as text, returning inner markup and viewBox. Strips active content only. */

/** Rectangle in the file's own units, its viewBox or one from width/height */
export interface SvgBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ImportedSvg {
  /** Sanitised markup from inside the root svg, for an svg the app owns */
  inner: string;
  /** Coordinate window the markup was drawn against */
  viewBox: SvgBox;
  /** What was removed, so the user can be told */
  removed: {
    /** Elements dropped whole with their contents: script, style, foreignObject, etc. */
    elements: number;
    /** on* event handler attributes */
    handlers: number;
    /** href, xlink:href or style url() pointing outside the file */
    externalRefs: number;
  };
}

export class SvgImportError extends Error {}

/**
 * Elements dropped with their contents. style applies to the whole page, and animate/set can
 * rewrite a cleaned attribute after load.
 */
const DROP_ELEMENTS = new Set([
  "script",
  "foreignobject",
  "style",
  "handler",
  "animate",
  "animatetransform",
  "animatemotion",
  "set",
]);

/** Attributes that name a resource, so can reach outside the file */
const REF_ATTRS = new Set(["href", "xlink:href", "src", "xlink:src"]);

/** Sanitise source and extract what the view needs. Throws SvgImportError if there is no root svg. */
export function importSvg(source: string): ImportedSvg {
  const removed = { elements: 0, handlers: 0, externalRefs: 0 };
  // drop comments, prolog and doctype first: comments can hide unbalanced tags, doctypes declare entities
  const text = source
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\?[\s\S]*?\?>/g, "")
    .replace(/<!DOCTYPE[\s\S]*?>/gi, "");

  const root = findRoot(text);
  const viewBox = rootBox(root.attrs);

  const out: string[] = [];
  let i = root.contentStart;
  // depth inside a dropped subtree, skip everything while > 0 so the contents go too
  let skipDepth = 0;
  let skipName = "";

  while (i < root.contentEnd) {
    const lt = text.indexOf("<", i);
    if (lt < 0 || lt >= root.contentEnd) {
      if (skipDepth === 0) out.push(text.slice(i, root.contentEnd));
      break;
    }
    if (skipDepth === 0) out.push(text.slice(i, lt));
    const tag = readTag(text, lt);
    if (!tag) {
      // unclosed "<": step past it to avoid looping forever
      i = lt + 1;
      continue;
    }
    i = tag.end;

    if (skipDepth > 0) {
      // inside a dropped element only its own tags matter
      if (tag.name === skipName && !tag.selfClosing) skipDepth += tag.closing ? -1 : 1;
      if (skipDepth === 0) skipName = "";
      continue;
    }
    if (tag.closing) {
      out.push(`</${tag.name}>`);
      continue;
    }
    if (DROP_ELEMENTS.has(tag.name)) {
      removed.elements++;
      if (!tag.selfClosing) {
        skipDepth = 1;
        skipName = tag.name;
      }
      continue;
    }
    out.push(cleanTag(tag, removed));
  }

  return { inner: out.join(""), viewBox, removed };
}

// ---- tag scanning ----------------------------------------------------------

interface Tag {
  name: string;
  attrs: string;
  closing: boolean;
  selfClosing: boolean;
  end: number;
}

/** Read one tag from "<". Tracks quotes so ">" in a value doesn't end the tag. */
function readTag(text: string, start: number): Tag | null {
  let quote = "";
  let end = -1;
  for (let i = start + 1; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === ">") {
      end = i;
      break;
    }
  }
  if (end < 0) return null;
  let body = text.slice(start + 1, end);
  const closing = body.startsWith("/");
  if (closing) body = body.slice(1);
  const selfClosing = body.endsWith("/");
  if (selfClosing) body = body.slice(0, -1);
  const m = /^([A-Za-z_][\w.:-]*)/.exec(body.trim());
  if (!m) return null;
  const name = m[1]!.toLowerCase();
  return { name, attrs: body.trim().slice(m[1]!.length), closing, selfClosing, end: end + 1 };
}

/** Re-emit an open tag without the dangerous attributes */
function cleanTag(tag: Tag, removed: ImportedSvg["removed"]): string {
  const kept: string[] = [];
  for (const attr of parseAttrs(tag.attrs)) {
    const name = attr.name.toLowerCase();
    // inline event handlers run JS
    if (name.startsWith("on")) {
      removed.handlers++;
      continue;
    }
    if (REF_ATTRS.has(name)) {
      // refs may only point inside the file: #fragment or data:. Others leak a request or run javascript:
      if (!isSelfContainedRef(attr.value)) {
        removed.externalRefs++;
        continue;
      }
    } else if (/^\s*(javascript|vbscript)\s*:/i.test(decodeEntities(attr.value))) {
      // javascript: URL in some other attribute
      removed.externalRefs++;
      continue;
    }
    // url() in style can fetch, so drop the whole style
    if (name === "style" && /url\s*\(/i.test(attr.value)) {
      removed.externalRefs++;
      continue;
    }
    kept.push(attr.raw);
  }
  const attrs = kept.length ? " " + kept.join(" ") : "";
  return `<${tag.name}${attrs}${tag.selfClosing ? " /" : ""}>`;
}

interface Attr {
  name: string;
  value: string;
  raw: string;
}

function parseAttrs(src: string): Attr[] {
  const out: Attr[] = [];
  const re = /([A-Za-z_:][\w.:-]*)\s*(?:=\s*("[^"]*"|'[^']*'|[^\s"'>]+))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const rawValue = m[2] ?? "";
    const value = rawValue.replace(/^["']|["']$/g, "");
    out.push({ name: m[1]!, value, raw: m[0]! });
  }
  return out;
}

/** True for a same-document fragment or an inline data: payload */
function isSelfContainedRef(value: string): boolean {
  const v = decodeEntities(value).trim();
  if (v.startsWith("#")) return true;
  // image data only: data: HTML or SVG could bring scripts back via image or use
  return /^data:image\/(png|jpeg|jpg|gif|webp);/i.test(v);
}

/** Decode entities used to hide a scheme, like &#106;avascript: */
function decodeEntities(value: string): string {
  return value
    .replace(/&#x([\da-f]+);?/gi, (_, hex) => codePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);?/g, (_, dec) => codePoint(parseInt(dec, 10)))
    .replace(/&(amp|quot|apos|lt|gt);/gi, (_, name) => {
      const map: Record<string, string> = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" };
      return map[String(name).toLowerCase()] ?? "";
    })
    // browsers ignore control chars and whitespace in a scheme, so strip them too
    .replace(/[\u0000-\u0020\u00a0]/g, "");
}

/** Code point from a numeric entity, or "" if invalid */
function codePoint(n: number): string {
  return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
}

interface Root {
  attrs: string;
  contentStart: number;
  contentEnd: number;
}

/** Locate the root `<svg>` element and the span of its contents. */
function findRoot(text: string): Root {
  let i = 0;
  while (i < text.length) {
    const lt = text.indexOf("<", i);
    if (lt < 0) break;
    const tag = readTag(text, lt);
    if (!tag) break;
    if (tag.name === "svg" && !tag.closing) {
      // An empty root (`<svg … />`) is legal and simply draws nothing.
      if (tag.selfClosing) return { attrs: tag.attrs, contentStart: tag.end, contentEnd: tag.end };
      const close = text.toLowerCase().lastIndexOf("</svg");
      return { attrs: tag.attrs, contentStart: tag.end, contentEnd: close > tag.end ? close : text.length };
    }
    i = tag.end;
  }
  throw new SvgImportError("No <svg> element found — is this an SVG file?");
}

/** The file's drawing window: viewBox, else width/height from the origin, else a unit square */
function rootBox(attrs: string): SvgBox {
  const map = new Map(parseAttrs(attrs).map((a) => [a.name.toLowerCase(), a.value]));
  const vb = (map.get("viewbox") ?? "").trim().split(/[\s,]+/).map(Number);
  if (vb.length === 4 && vb.every((n) => Number.isFinite(n)) && vb[2]! > 0 && vb[3]! > 0) {
    return { x: vb[0]!, y: vb[1]!, w: vb[2]!, h: vb[3]! };
  }
  const w = lengthOf(map.get("width"));
  const h = lengthOf(map.get("height"));
  if (w && h) return { x: 0, y: 0, w, h };
  return { x: 0, y: 0, w: 1, h: 1 };
}

/** CSS length as a bare number, unit dropped since only proportions matter */
function lengthOf(value: string | undefined): number | null {
  if (!value) return null;
  const m = /^\s*([\d.+-]+(?:e[+-]?\d+)?)/i.exec(value);
  const n = m ? Number(m[1]) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}
