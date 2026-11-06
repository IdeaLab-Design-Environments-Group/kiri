import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const gpuCreate = vi.fn();
const kineticDamp = vi.fn((model, prev) => prev);
const removeRigidBodyMotion = vi.fn();

class MockOrbitControls {
  target = { set: vi.fn() };
  enableDamping = false;
  update = vi.fn();
  addEventListener = vi.fn();
  dispose = vi.fn();
  constructor(public camera: any, public domElement: any) {}
}

class MockObject3D {
  children: any[] = [];
  visible = true;
  position = { set: vi.fn() };
  add = vi.fn((...items: any[]) => {
    this.children.push(...items);
  });
  clear = vi.fn(() => {
    this.children = [];
  });
  remove = vi.fn((item: any) => {
    this.children = this.children.filter((c) => c !== item);
  });
}

class MockScene extends MockObject3D {
  background: any = null;
}

class MockGroup extends MockObject3D {}

class MockPerspectiveCamera {
  position = { set: vi.fn() };
  up = { set: vi.fn() };
  aspect: number;
  near: number;
  far: number;
  updateProjectionMatrix = vi.fn();
  constructor(_fov: number, aspect: number, near: number, far: number) {
    this.aspect = aspect;
    this.near = near;
    this.far = far;
  }
}

class MockOrthographicCamera {
  position = { set: vi.fn() };
  up = { set: vi.fn() };
  left = 0; right = 0; top = 0; bottom = 0; near = 0; far = 0;
  lookAt = vi.fn();
  updateProjectionMatrix = vi.fn();
}

class MockWebGLRenderer {
  domElement = {
    remove: vi.fn(),
    addEventListener: vi.fn(),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
  };
  setSize = vi.fn();
  setPixelRatio = vi.fn();
  setClearColor = vi.fn();
  render = vi.fn();
  dispose = vi.fn();
}

class MockBufferAttribute {
  needsUpdate = false;
  usage: any = null;
  constructor(public array: Float32Array, public itemSize: number) {}
  setUsage(usage: any) {
    this.usage = usage;
  }
  setXYZ(i: number, x: number, y: number, z: number) {
    this.array[i * 3] = x;
    this.array[i * 3 + 1] = y;
    this.array[i * 3 + 2] = z;
  }
}

class MockBufferGeometry {
  attributes = new Map<string, any>();
  index: any = null;
  setAttribute = vi.fn((name: string, value: any) => {
    this.attributes.set(name, value);
  });
  setIndex = vi.fn((value: any) => {
    this.index = value;
  });
  getAttribute = (name: string) => this.attributes.get(name);
  computeBoundingSphere = vi.fn();
  computeVertexNormals = vi.fn();
  dispose = vi.fn();
}

class MockMaterial {
  dispose = vi.fn();
  constructor(public options: any) {}
}

class MockMesh {
  constructor(public geometry: any, public material: any) {}
}

class MockLineSegments {
  constructor(public geometry: any, public material: any) {}
}

class MockLight extends MockObject3D {
  constructor(public color: any, public intensity: any) {
    super();
  }
}

class MockColor {
  constructor(public value: any) {}
}

vi.mock("three", () => ({
  Scene: MockScene,
  PerspectiveCamera: MockPerspectiveCamera,
  OrthographicCamera: MockOrthographicCamera,
  WebGLRenderer: MockWebGLRenderer,
  Group: MockGroup,
  AmbientLight: MockLight,
  DirectionalLight: MockLight,
  BufferAttribute: MockBufferAttribute,
  BufferGeometry: MockBufferGeometry,
  MeshStandardMaterial: MockMaterial,
  MeshBasicMaterial: MockMaterial,
  LineBasicMaterial: MockMaterial,
  Mesh: MockMesh,
  LineSegments: MockLineSegments,
  Color: MockColor,
  DynamicDrawUsage: "dynamic",
  DoubleSide: "double",
}));

vi.mock("three/examples/jsm/controls/OrbitControls.js", () => ({
  OrbitControls: MockOrbitControls,
}));

// FoldRunner owns the settle cadence and fold-run.test.ts tests it. Here only that the canvas drives it
vi.mock("../../../src/sim/stabilize.js", async () => {
  const actual = await vi.importActual<any>("../../../src/sim/stabilize.js");
  return {
    ...actual,
    kineticDamp,
    removeRigidBodyMotion,
  };
});

vi.mock("../../../src/sim/gpu/index.js", () => ({
  GpuFoldSolver: {
    create: gpuCreate,
  },
}));

/** pinned: nodes the solver may not move (legacy). Soft-guided scenes have none and step like free meshes */
function makeScene({ pinned = false }: { pinned?: boolean } = {}) {
  const position = new Float32Array([
    0, 0, 0,
    1, 0, 0,
    0, 1, 0,
  ]);
  const model = {
    position,
    velocity: new Float32Array(position.length),
    driven: new Uint8Array(pinned ? [1, 0, 0] : [0, 0, 0]),
    fixed: new Uint8Array(pinned ? [1, 0, 0] : [0, 0, 0]),
    beams: { count: 0, n0: new Int32Array(0), n1: new Int32Array(0), rest: new Float32Array(0), k: new Float32Array(0) },
  } as any;
  const solver = { foldPercent: 0, step: vi.fn(), enableCollision: vi.fn() } as any;
  return {
    net: {
      faces: [[0, 1, 2]],
      edges: [
        { a: 0, b: 1, assignment: "M", faces: [0, 1] },
        { a: 1, b: 2, assignment: "B", faces: [0] },
      ],
      meta: { s: 10, H: 8, rApex: 1 },
    },
    model,
    solver,
  } as any;
}

/** Two right triangles folded on their shared diagonal, smallest printed-tile scene. rest is flat */
function makePrintedScene() {
  const position = new Float32Array([
    0, 0, 0,
    1, 0, 0,
    1, 1, 0,
    0, 1, 0,
  ]);
  const model = {
    numNodes: 4,
    position,
    rest: position.slice(),
    velocity: new Float32Array(position.length),
    driven: new Uint8Array(4),
    fixed: new Uint8Array(4),
    beams: { count: 0, n0: new Int32Array(0), n1: new Int32Array(0), rest: new Float32Array(0), k: new Float32Array(0) },
    creases: {
      count: 1,
      n1: new Int32Array([1]),
      n2: new Int32Array([3]),
      n3: new Int32Array([0]),
      n4: new Int32Array([2]),
      face1: new Int32Array([0]),
      face2: new Int32Array([1]),
      k: new Float32Array([1]),
      targetTheta: new Float32Array([1.0]), // well past MIN_FOLD, so the faces score as folding hard
      assignment: ["M"],
    },
  } as any;
  const solver = { foldPercent: 0, step: vi.fn(), enableCollision: vi.fn() } as any;
  return {
    material: "printed",
    net: {
      faces: [[0, 1, 2], [0, 2, 3]],
      edges: [
        { a: 0, b: 2, assignment: "M", faces: [0, 1] },
        { a: 0, b: 1, assignment: "B", faces: [0] },
        { a: 1, b: 2, assignment: "B", faces: [0] },
        { a: 2, b: 3, assignment: "B", faces: [1] },
        { a: 0, b: 3, assignment: "B", faces: [1] },
      ],
      meta: { s: 10, H: 8, rApex: 1 },
    },
    model,
    solver,
  } as any;
}

const makeContainer = (): any => ({ clientWidth: 500, clientHeight: 400, appendChild: vi.fn() });

/** Printed tiles are the last layer added to the group */
function tileCount(canvas: any): number {
  const mesh = canvas.group.children[canvas.group.children.length - 1];
  return mesh.geometry.getAttribute("position").array.length / (18 * 3 * 3); // 6-gon prism per tile
}

describe("view/sim-canvas", () => {
  const raf = vi.fn();

  beforeEach(() => {
    gpuCreate.mockReset();
    kineticDamp.mockClear();
    removeRigidBodyMotion.mockClear();
    (globalThis as any).window = { devicePixelRatio: 2 };
    (globalThis as any).requestAnimationFrame = raf;
    raf.mockReset();
  });

  afterEach(() => {
    delete (globalThis as any).window;
    delete (globalThis as any).requestAnimationFrame;
  });

  it("uses the CPU solver for guided and free scenes", { timeout: 15000 }, async () => {
    const { SimCanvas } = await import("../../../src/view/sim-canvas.js");
    const container = {
      clientWidth: 500,
      clientHeight: 400,
      appendChild: vi.fn(),
    } as any;
    const canvas = new SimCanvas(container);

    canvas.setScene(makeScene({ pinned: true }));
    expect(canvas.backend()).toBe("cpu");

    canvas.setScene(makeScene({ pinned: false }));
    expect(canvas.backend()).toBe("cpu");
  });

  it("updates fold target, resizes, starts, stops, and disposes renderer resources", async () => {
    const { SimCanvas } = await import("../../../src/view/sim-canvas.js");
    const container = {
      clientWidth: 480,
      clientHeight: 360,
      appendChild: vi.fn(),
    } as any;
    const canvas = new SimCanvas(container);
    const scene = makeScene({ pinned: false });
    gpuCreate.mockReturnValueOnce(null);
    canvas.setScene(scene);

    canvas.setFoldPercent(0.25);
    expect(canvas.getFoldPercent()).toBe(0.25);

    canvas.resize(800, 600);
    const renderer = (canvas as any).renderer as MockWebGLRenderer;
    expect(renderer.setSize).toHaveBeenCalledWith(800, 600);

    canvas.start();
    expect(raf).toHaveBeenCalled();
    canvas.stop();

    canvas.dispose();
    expect(renderer.dispose).toHaveBeenCalled();
    expect(renderer.domElement.remove).toHaveBeenCalled();
  });

  it("drives the fold runner on each animation frame", async () => {
    const { SimCanvas } = await import("../../../src/view/sim-canvas.js");
    const container = {
      clientWidth: 400,
      clientHeight: 300,
      appendChild: vi.fn(),
    } as any;
    const canvas = new SimCanvas(container);
    const scene = makeScene({ pinned: false });
    gpuCreate.mockReturnValueOnce(null);
    canvas.setScene(scene);
    canvas.setFoldPercent(1);
    canvas.start();

    const loop = raf.mock.calls[0]?.[0] as (() => void) | undefined;
    expect(loop).toBeTypeOf("function");
    loop?.();

    expect(scene.solver.step).toHaveBeenCalled();
    expect(removeRigidBodyMotion).toHaveBeenCalled();
  });

  it("says the guide has let go, even after the mesh has stopped moving", async () => {
    // guide lets go a second after settling, so status updates on held too
    const { SimCanvas } = await import("../../../src/view/sim-canvas.js");
    const container = { clientWidth: 400, clientHeight: 300, appendChild: vi.fn() } as any;
    const canvas = new SimCanvas(container);
    const scene = makeScene({ pinned: false });
    scene.model.softDriven = true;
    scene.model.guideWeight = 1;
    gpuCreate.mockReturnValueOnce(null);
    canvas.setScene(scene);

    const seen: boolean[] = [];
    canvas.setStatusListener(({ held }: { held: boolean }) => seen.push(held));
    canvas.setFoldPercent(1);
    canvas.start();
    const loop = raf.mock.calls[0]?.[0] as (() => void) | undefined;
    for (let i = 0; i < 400; i++) loop?.(); // fold, arrive, and let go

    // no beams, so stretch stays 0 and only held changes
    expect(seen[0]).toBe(true); // holding while it folds
    expect(seen.at(-1)).toBe(false); // and it says so when it lets go
  });

  /** Softly guided scene, so it goes to a goal and can be fast-forwarded */
  function guidedScene() {
    const scene = makeScene({ pinned: false });
    scene.model.softDriven = true;
    scene.model.guideWeight = 1;
    return scene;
  }

  it("fast-forwards to the target without drawing the way there, then shows the folded pose", async () => {
    const { SimCanvas } = await import("../../../src/view/sim-canvas.js");
    const canvas = new SimCanvas(makeContainer()) as any;
    canvas.setScene(guidedScene());
    const progress: number[] = [];
    canvas.setProgressListener((p: number) => progress.push(p));
    canvas.setFoldPercent(1);
    canvas.hurryToTarget({ draw: false });
    expect(canvas.group.visible).toBe(false); // nothing of the flat sheet or the fold in between
    canvas.start();
    const loop = raf.mock.calls[0]?.[0] as () => void;
    for (let i = 0; i < 50 && progress.at(-1) !== 1; i++) loop();

    expect(progress.at(-1)).toBe(1);
    expect(progress.filter((p) => p < 1)).toEqual([]); // no partial pose was reported, so none was drawn
    expect(canvas.group.visible).toBe(true);
  });

  it("fast-forwards a drawn fold in far fewer animation frames than the normal pace", async () => {
    const { SimCanvas } = await import("../../../src/view/sim-canvas.js");
    const rafsToFold = (hurry: boolean): number => {
      raf.mockReset();
      const canvas = new SimCanvas(makeContainer()) as any;
      canvas.setScene(guidedScene());
      let applied = 0;
      canvas.setProgressListener((p: number) => (applied = p));
      canvas.setFoldPercent(1);
      if (hurry) canvas.hurryToTarget({ draw: true });
      expect(canvas.group.visible).toBe(true);
      canvas.start();
      const loop = raf.mock.calls[0]?.[0] as () => void;
      let n = 0;
      while (applied !== 1 && n < 1000) {
        loop();
        n++;
      }
      return n;
    };
    const normal = rafsToFold(false);
    const hurried = rafsToFold(true);
    expect(normal).toBeGreaterThan(50);
    expect(hurried).toBeLessThan(normal / 5);
  });

  it("a new fold target ends the fast-forward and shows the model again", async () => {
    const { SimCanvas } = await import("../../../src/view/sim-canvas.js");
    const canvas = new SimCanvas(makeContainer()) as any;
    canvas.setScene(guidedScene());
    canvas.setFoldPercent(1);
    canvas.hurryToTarget({ draw: false });
    canvas.setFoldPercent(0.4); // the user took the slider
    expect(canvas.group.visible).toBe(true);
  });

  it("does not fast-forward a free fold, which has to be watched", async () => {
    const { SimCanvas } = await import("../../../src/view/sim-canvas.js");
    const canvas = new SimCanvas(makeContainer()) as any;
    canvas.setScene(makeScene({ pinned: false }));
    canvas.setFoldPercent(1);
    canvas.hurryToTarget({ draw: false });
    expect(canvas.group.visible).toBe(true);
  });

  it("aims the camera at the folded goal of a guided fold", async () => {
    const { SimCanvas } = await import("../../../src/view/sim-canvas.js");
    const canvas = new SimCanvas(makeContainer()) as any;
    const scene = guidedScene();
    scene.model.numNodes = 3;
    scene.model.rest = scene.model.position.slice();
    scene.model.driven = new Uint8Array([1, 1, 1]);
    scene.model.goal = new Float32Array([20, 0, 0, 21, 0, 0, 20, 1, 1]);
    canvas.setScene(scene);
    expect(canvas.controls.target.set).toHaveBeenLastCalledWith(20.5, 0.5, 0.5);
  });

  it("stops the fold and reports it when the solver throws", async () => {
    // a throwing frame must not stop loop from scheduling the next one
    const { SimCanvas } = await import("../../../src/view/sim-canvas.js");
    const container = { clientWidth: 400, clientHeight: 300, appendChild: vi.fn() } as any;
    const canvas = new SimCanvas(container);
    const scene = makeScene({ pinned: false });
    scene.solver.step.mockImplementation(() => {
      throw new RangeError("Map maximum size exceeded");
    });
    gpuCreate.mockReturnValueOnce(null);
    canvas.setScene(scene);

    const errors: (string | undefined)[] = [];
    canvas.setStatusListener(({ error }: { error?: string }) => errors.push(error));
    canvas.setFoldPercent(1);
    canvas.start();
    const loop = raf.mock.calls[0]?.[0] as (() => void) | undefined;
    loop?.();
    loop?.();

    expect(errors).toEqual(["Map maximum size exceeded"]);
    expect(scene.solver.step).toHaveBeenCalledTimes(1);
    expect(raf.mock.calls.length).toBeGreaterThan(2); // still rendering, so the model can be orbited
  });

  it("splits the printed tiles when Detail is turned up, and puts them back when it is turned down", async () => {
    // Detail must split tiles. Default level stays one tile per face
    const { SimCanvas } = await import("../../../src/view/sim-canvas.js");
    const canvas = new SimCanvas(makeContainer()) as any;
    canvas.setScene(makePrintedScene());
    expect(tileCount(canvas)).toBe(2); // default: one tile per face

    canvas.setTileDetail(2);
    expect(tileCount(canvas)).toBe(2 * 4 ** 2); // the level IS the subdivision cap

    canvas.setTileDetail(0);
    expect(tileCount(canvas)).toBe(2);
  });

  it("keeps a re-split fold live, so the new closure limit is actually settled onto", async () => {
    // Detail changes the closure limit, so the fold must re-run
    const { SimCanvas } = await import("../../../src/view/sim-canvas.js");
    const canvas = new SimCanvas(makeContainer()) as any;
    canvas.setScene(makePrintedScene());
    canvas.frozen = true;
    canvas.setTileDetail(3);
    expect(canvas.frozen).toBe(false);
  });

  it("colours the overlay from the layout's own palettes, not from copies of them", async () => {
    const { SimCanvas } = await import("../../../src/view/sim-canvas.js");
    const { SVGPCB_COLOURS } = await import("../../../src/model/part-render.js");
    const { GND_COLOUR, PWR_COLOUR } = await import("../../../src/model/net-palette.js");
    const container = {
      clientWidth: 400,
      clientHeight: 300,
      appendChild: vi.fn(),
    } as any;
    const canvas = new SimCanvas(container);
    gpuCreate.mockReturnValueOnce(null);
    canvas.setScene(makeScene({ pinned: false }));

    const tri = [
      { tri: [0, 1, 2], bary: [1, 0, 0] },
      { tri: [0, 1, 2], bary: [0, 1, 0] },
      { tri: [0, 1, 2], bary: [0, 0, 1] },
    ];
    const kinds = ["pwr", "gnd", "led-pwr", "led-gnd", "led-body", "batt-pwr", "batt-gnd", "mark", "n3"];
    canvas.setOverlay(kinds.map((kind) => ({ kind, tris: tri })) as any);

    const colours = ((canvas as any).overlayMeshes as any[]).map((m) => m.material.options.color);
    const hex = (css: string) => Number.parseInt(css.slice(1), 16);
    expect(colours).toEqual([
      hex(PWR_COLOUR),
      hex(GND_COLOUR),
      hex(SVGPCB_COLOURS.mask), // a pad is the mask opening: in the svgpcb style it covers the copper whole
      hex(SVGPCB_COLOURS.mask),
      hex(SVGPCB_COLOURS.copper), // the body, under the pads, which the layout does not draw
      hex(SVGPCB_COLOURS.mask),
      hex(SVGPCB_COLOURS.mask),
      0xffffff, // the polarity marks: white on purpose, and no palette's to own
      0x4a8fd8, // a declared net the table cannot list, so the NET_COLOUR fallback
    ]);
  });
});
