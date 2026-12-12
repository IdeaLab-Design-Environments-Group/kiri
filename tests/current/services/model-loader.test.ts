import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchSample, parseLoaded, loadedStatus, readModelFile } from "../../../src/services/model-loader.js";
import { AppError } from "../../../src/core/errors.js";
import { makeCube, toAsciiStl, toBinaryStl } from "../pipeline/fixtures/targets.js";

const FOLD = JSON.stringify({
  vertices_coords: [[0, 0], [1, 0], [1, 1]],
  faces_vertices: [[0, 1, 2]],
  edges_vertices: [[0, 1], [1, 2], [2, 0]],
});

describe("services/model-loader", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("parses .fold/.fkld/.json text into a fold model", () => {
    for (const name of ["a.fold", "a.fkld", "a.json"]) {
      const m = parseLoaded(FOLD, name);
      expect(m.kind).toBe("fold");
      expect(m.name).toBe(name);
    }
  });

  it("routes .obj/.stl text into a mesh model", () => {
    const m = parseLoaded("v 0 0 0", "shape.obj");
    expect(m).toEqual({ kind: "mesh", name: "shape.obj", ext: "obj", source: "v 0 0 0" });
  });

  it("keeps binary STL bytes and decodes text formats read as bytes", () => {
    const binary = toBinaryStl(makeCube(), "solid cube");
    const m = parseLoaded(binary.buffer as ArrayBuffer, "cube.stl");
    expect(m).toEqual({ kind: "mesh", name: "cube.stl", ext: "stl", source: binary });

    const ascii = toAsciiStl(makeCube());
    expect(parseLoaded(new TextEncoder().encode(ascii).buffer as ArrayBuffer, "cube.STL")).toEqual({
      kind: "mesh",
      name: "cube.STL",
      ext: "stl",
      source: ascii,
    });
    expect(parseLoaded(new TextEncoder().encode("v 0 0 0").buffer as ArrayBuffer, "p.obj")).toMatchObject({ source: "v 0 0 0" });
    expect(parseLoaded(new TextEncoder().encode(FOLD).buffer as ArrayBuffer, "a.fold").kind).toBe("fold");
  });

  it("rejects a binary STL whose header declares too many triangles", () => {
    const bytes = new Uint8Array(84);
    new DataView(bytes.buffer).setUint32(80, 2_000_000, true);
    expect(() => parseLoaded(bytes.buffer, "huge.stl")).toThrow(/too large to process/);
  });

  it("rejects JSON that is not an object", () => {
    for (const text of ["null", "123", "[1,2]", '"x"']) {
      expect(() => parseLoaded(text, "n.fkld")).toThrow(/expected a FOLD\/FKLD object/);
    }
  });

  it("rejects meshes over the vertex/triangle caps and files over 50 MB", () => {
    const big = "v 0 0 0\n".repeat(500_001);
    expect(() => parseLoaded(big, "big.obj")).toThrow(/too large to process/);
    const onError = vi.fn();
    const onLoaded = vi.fn();
    readModelFile({ name: "huge.stl", size: 51 * 1024 * 1024 } as File, onLoaded, onError);
    expect(onLoaded).not.toHaveBeenCalled();
    expect((onError.mock.calls[0]![0] as AppError).message).toContain("too large");
  });

  it("throws AppError(parse) with the exact UI message on bad JSON", () => {
    let err: unknown;
    try {
      parseLoaded("{broken", "broken.fold");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).domain).toBe("parse");
    expect((err as AppError).message).toContain("Parse error in broken.fold");
  });

  it("throws AppError(io) with the exact UI message on unsupported extensions", () => {
    expect(() => parseLoaded("hello", "note.txt")).toThrowError(/Unsupported file type: \.txt/);
    try {
      parseLoaded("hello", "note.txt");
    } catch (e) {
      expect((e as AppError).domain).toBe("io");
    }
  });

  it("readModelFile keeps the synchronous FileReader callback timing", () => {
    class FileReaderMock {
      result = FOLD;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsArrayBuffer(): void {
        this.onload?.();
      }
    }
    const original = globalThis.FileReader;
    globalThis.FileReader = FileReaderMock as unknown as typeof FileReader;
    try {
      let loaded: unknown = null;
      readModelFile({ name: "ok.fold" } as File, (m) => (loaded = m), () => {});
      // must fire synchronously, same tick as readAsArrayBuffer
      expect(loaded).not.toBeNull();
    } finally {
      globalThis.FileReader = original;
    }
  });

  it("readModelFile forwards parse failures as AppError(parse)", () => {
    class FileReaderMock {
      result = "{broken";
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsArrayBuffer(): void {
        this.onload?.();
      }
    }
    const original = globalThis.FileReader;
    globalThis.FileReader = FileReaderMock as unknown as typeof FileReader;
    try {
      const onLoaded = vi.fn();
      const onError = vi.fn();
      readModelFile({ name: "broken.fold" } as File, onLoaded, onError);

      expect(onLoaded).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0]![0]).toBeInstanceOf(AppError);
      expect(onError.mock.calls[0]![0].domain).toBe("parse");
    } finally {
      globalThis.FileReader = original;
    }
  });

  it("readModelFile reports FileReader transport failures as AppError(io)", () => {
    class FileReaderMock {
      result = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsArrayBuffer(): void {
        this.onerror?.();
      }
    }
    const original = globalThis.FileReader;
    globalThis.FileReader = FileReaderMock as unknown as typeof FileReader;
    try {
      const onError = vi.fn();
      readModelFile({ name: "bad.fold" } as File, vi.fn(), onError);

      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0]![0]).toBeInstanceOf(AppError);
      expect(onError.mock.calls[0]![0].domain).toBe("io");
      expect(onError.mock.calls[0]![0].message).toContain("Could not read bad.fold.");
    } finally {
      globalThis.FileReader = original;
    }
  });

  it("fetchSample returns the fetched fold payload on HTTP success", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      text: async () => FOLD,
    }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchSample("/sample.fold", "sample.fold")).resolves.toEqual({
      kind: "fold",
      name: "sample.fold",
      object: JSON.parse(FOLD),
    });
    expect(fetchMock).toHaveBeenCalledWith("/sample.fold");
  });

  it("fetchSample throws AppError(io) on HTTP failure", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 404 })));

    await expect(fetchSample("/missing.fold", "missing.fold")).rejects.toMatchObject({
      domain: "io",
      message: "HTTP 404",
    });
  });

  it("loadedStatus reproduces the pre-extraction status strings", () => {
    const fold = parseLoaded(FOLD, "ok.fold");
    expect(loadedStatus(fold).msg).toContain('Loaded FOLD model "ok.fold"');
    // A FOLD file is already a pattern; it must not claim to be ready for Cut & fold, which is off for it.
    expect(loadedStatus(fold).msg).toContain("already a pattern");
    expect(loadedStatus(fold).msg).not.toMatch(/cut & fold/i);
    expect(loadedStatus(fold).kind).toBe("ok");
    const mesh = parseLoaded("v 0 0 0", "shape.stl");
    expect(loadedStatus(mesh)).toEqual({
      msg: 'Loaded STL mesh "shape.stl". Press Cut & fold to convert.',
      kind: "",
    });
  });

  it("loadedStatus marks no example reference-only now every AKDE preset folds (issues #14, #24, #67)", () => {
    for (const name of ["house.fkld", "akde-square-pyramid.fkld", "akde-decagon-pyramid.fkld", "akde-hex.fkld"]) {
      const msg = loadedStatus(parseLoaded(FOLD, name)).msg;
      expect(msg, name).toContain(`Loaded FOLD model "${name}"`);
      expect(msg, name).not.toMatch(/reference only/i);
    }
  });
});
