/**
 * Controller: turns view intents into service calls and store updates, and pushes state to every view.
 * Use-case logic lives in src/services.
 */
import { type AppState, AppStore, type CircuitSide, type StatusKind } from "../model/app-store.js";
import { deriveFacts } from "../model/derive-facts.js";
import { type FoldFile, type LoadedModel } from "../model/fold-file.js";
import { canSimulate } from "../sim/index.js";
import { statusFromError } from "../core/errors.js";
import { loadedStatus, readModelFile, fetchSample } from "../services/model-loader.js";
import {
  kirigamizeMesh,
  fkldFromPatternGrid,
  serializePatternGrid,
} from "../services/pattern-service.js";
import { resolveSimScene } from "../services/sim-scene-service.js";
import { resolveSvgExport } from "../services/svg-export-service.js";
import { resolveStlExport } from "../services/stl-export-service.js";
import { DEFAULT_PRINT_SIZE } from "../model/stl-export.js";
import { type Circuit } from "../model/electronics.js";
import { edgeAlignAngle, patternCentre, rotateCircuit, rotateFold } from "../model/pattern-rotate.js";
import { resolveElectronicsTarget, type ElectronicsPlanningAdapter, createElectronicsPlanning } from "../services/electronics-service.js";
import type { AnchoredMesh } from "../model/trace-anchor.js";
import type { ConvertPanel, CutAndFoldState } from "../view/convert-panel.js";
import type { ViewerFrame } from "../view/viewer-frame.js";
import type { SimModal } from "../view/sim-modal.js";
import type { ExportModal } from "../view/export-modal.js";
import type { PatternEditorModal } from "../view/pattern-editor-modal.js";
import type { ElectronicsModal } from "../view/electronics-modal.js";
import type { PatternGrid } from "../model/pattern-grid.js";

const NO_CIRCUITS: AppState["circuits"] = { inside: null, outside: null };

const SAMPLE_URL = "./examples/house.fkld";
const SAMPLE_NAME = "house.fkld";

export class AppController {
  constructor(
    private readonly store: AppStore,
    private readonly convert: ConvertPanel,
    private readonly viewer: ViewerFrame,
    private readonly sim: SimModal,
    private readonly exporter: ExportModal,
    private readonly patternEditor: PatternEditorModal,
    private readonly electronics: ElectronicsModal,
    private readonly electronicsPlanning: ElectronicsPlanningAdapter = createElectronicsPlanning(),
  ) {
    // 3D Sim folds what the viewer shows, else the loaded model
    this.sim.setProvider((requestedMaterial) => {
      const { model, viewerShown, simMaterial } = this.store.getState();
      return resolveSimScene(model, viewerShown, requestedMaterial ?? simMaterial);
    });
    // sim Vinyl/3D-printed tabs set the material, the provider rebuilds on the next loadWorld()
    this.sim.onMaterialChange((material) => this.store.update({ simMaterial: material }));
    // store the sim detail slider so STL export uses the same detail
    this.sim.onDetailChange((detail) => this.store.update({ simDetail: detail }));
    // store the sim gap slider so STL export uses the same tile gap
    this.sim.onGapChange((gap) => this.store.update({ simTileGap: gap }));

    // SVG export uses the same source (black cut, blue score)
    this.exporter.setProvider(() => {
      const { model, viewerShown } = this.store.getState();
      return resolveSvgExport(model, viewerShown, this.exporter.printSizeMm());
    });
    // one print size for all layers and the router. Changing it re-plans, the tape stays 3.25mm wide
    this.exporter.onPrintSize((mm) => {
      this.electronics.setPrintSize(mm);
      // Re-render so the copper on the 3D model is re-planned at the new size too.
      this.render(this.store.getState());
      // The open Export modal's SVG previews are cut at this size too (debounced inside).
      this.exporter.refreshPreviews();
    });
    // STL export of printed tiles: height from the menu, gap from simTileGap, DEFAULT_PRINT_SIZE gives mm
    this.exporter.setStlProvider((heightUnits, maxSubdiv, printSizeMm) => {
      const { model, viewerShown, simDetail, simTileGap } = this.store.getState();
      return resolveStlExport(model, viewerShown, heightUnits, maxSubdiv ?? simDetail, simTileGap, printSizeMm ?? DEFAULT_PRINT_SIZE);
    });
    // the viewer loads models on its own, so record what it shows in the store.
    // a different pattern drops the circuit, its face and gap indices mean nothing there
    this.viewer.onLoaded((object, name) => {
      const { model, viewerShown, circuits } = this.store.getState();
      const same = resolveElectronicsTarget(model, viewerShown)?.object === object;
      this.store.update({ viewerShown: { object, name }, circuits: same ? circuits : NO_CIRCUITS });
    });

    // Rotate turns the sheet and its circuit together
    this.viewer.onRotate((degrees) => this.rotatePattern(degrees));
    this.viewer.onAlignEdge((edge, axis) => {
      const { model, viewerShown } = this.store.getState();
      const target = resolveElectronicsTarget(model, viewerShown);
      const degrees = target ? edgeAlignAngle(target.object, edge, axis) : null;
      if (degrees != null) this.rotatePattern(degrees);
    });

    // View intents → controller handlers.
    this.convert.onFileChosen((file) => this.loadFromFile(file));
    this.convert.onCutAndFold(() => void this.kirigamize());

    // pattern editor commits a drawn grid as FKLD and shows it, the serializer feeds its download
    this.patternEditor.onUse((grid) => this.usePattern(grid));
    this.patternEditor.setSerializer((grid) => serializePatternGrid(grid));

    // Electronics modal edits the circuit, the next render plans routes and pushes the preview
    this.electronics.onEdit((circuit, side) => this.updateCircuit(circuit, side));
    // one material app-wide. The printed build has hinge gaps between tiles and vinyl does not,
    // so routing and folding have to use the same one
    this.electronics.onMaterialChange((material) => this.store.update({ simMaterial: material }));
    // Folded form: 3D sim with planned copper. A background planner opens it at once, copper follows.
    this.electronics.onOpenForm(() => {
      this.electronics.close();
      const { model, viewerShown } = this.store.getState();
      this.sim.setTraces(this.tracesForSim(resolveElectronicsTarget(model, viewerShown)?.object ?? null, true));
      void this.sim.open();
    });
    // Route button: same folded-copper request, without leaving the editor
    this.electronics.onRoute(() => {
      const { model, viewerShown } = this.store.getState();
      this.sim.setTraces(this.tracesForSim(resolveElectronicsTarget(model, viewerShown)?.object ?? null, true));
    });

    // Model changes → re-render every view (fires once immediately with state).
    this.store.subscribe((state) => this.render(state));
  }

  /** Single render path: derive view data from state and push to all views. */
  private render(state: Readonly<AppState>): void {
    const m = state.model;
    this.convert.renderFacts(m ? deriveFacts(m) : []);
    this.convert.setStatus(state.status.msg, state.status.kind);
    this.convert.setCutAndFold(this.cutAndFoldState(m));
    // sim is enabled for what would be simulated: viewer model first, else the loaded fold
    const simObject = resolveElectronicsTarget(m, state.viewerShown)?.object ?? null;
    this.sim.setEnabled(!!simObject && canSimulate(simObject));
    // Export is available for any displayed FKLD/FOLD pattern (even non-simulable ones).
    this.exporter.setEnabled(!!simObject);
    // Electronics: place LEDs and battery on any shown flat pattern. No auto-router, nothing pushed back
    this.electronics.setEnabled(!!simObject);
    this.electronics.setPattern(simObject);
    // the sim gap is the build's only gap, Electronics re-derives tiles and gaps from it
    this.electronics.setTileGap(state.simTileGap);
    // …and the material, so the editor draws and routes the build the sim folds.
    this.electronics.setMaterial(state.simMaterial);
    this.sim.setTraces(this.tracesForSim(simObject));
  }

  /** Turn the shown pattern anticlockwise by `degrees`, keeping both circuits on it. */
  rotatePattern(degrees: number): void {
    const { model, viewerShown, circuits } = this.store.getState();
    const target = resolveElectronicsTarget(model, viewerShown);
    if (!target || !Number.isFinite(degrees) || degrees % 360 === 0) return;
    const centre = patternCentre(target.object);
    const turned = rotateFold(target.object, degrees, centre);
    const move = (c: Circuit): Circuit => rotateCircuit(c, centre, degrees);
    // update the editor first so render finds it on the turned pattern and leaves it alone
    this.electronics.carryPattern(turned, move);
    this.store.update({
      model: model?.kind === "fold" && model.object === target.object ? { ...model, object: turned } : model,
      viewerShown: { object: turned, name: target.name },
      circuits: {
        inside: circuits.inside && move(circuits.inside),
        outside: circuits.outside && move(circuits.outside),
      },
    });
    this.viewer.show(turned, target.name);
  }

  /** Store one side's circuit, keep the other side's, and show this side. */
  updateCircuit(circuit: Circuit, side: CircuitSide = "inside"): void {
    this.store.update({ circuits: { ...this.store.getState().circuits, [side]: circuit }, circuitSide: side });
  }

  /** Planned copper pinned to the mesh for the sim, routed here since the modal may never open */
  private tracesForSim(fold: FoldFile | null, force = false): AnchoredMesh[] {
    const { circuits, circuitSide, simTileGap } = this.store.getState();
    const seen: { msg: string | null; kind: StatusKind } = { msg: null, kind: "" };
    const traces = this.electronicsPlanning.foldedOverlay({
      fold,
      circuit: circuits[circuitSide],
      tileGap: simTileGap,
      sheetMm: this.exporter.printSizeMm(),
      force,
      onWarning: (message) => { seen.msg = message; seen.kind = "bad"; },
      onDeferred: (message) => { seen.msg = message; seen.kind = ""; },
      onBusy: (message) => { seen.msg = message; seen.kind = ""; },
      // a plan landed for the current inputs, so re-render
      onPlanned: () => this.render(this.store.getState()),
    });
    const warning = seen.msg;
    // Showing a warning is a store update too, so report each distinct warning once.
    if (warning !== this.lastCopperWarning) {
      // drop a stale "copper missing" line once the copper is there
      const stale = this.lastCopperWarning;
      this.lastCopperWarning = warning;
      if (warning) this.store.setStatus(warning, seen.kind);
      else if (stale !== null && this.store.getState().status.msg === stale) this.store.setStatus("");
    }
    return traces;
  }

  private lastCopperWarning: string | null = null;

  // ---- intents (each: a service call + a store update) ---------------------

  loadFromFile(file: File): void {
    readModelFile(
      file,
      (model) => this.applyImported(model),
      (err) => {
        // parse errors clear the model, IO errors (unsupported type, unreadable file) keep it
        if (err.domain === "parse") this.store.update({ model: null, status: { msg: err.message, kind: "bad" } });
        else this.store.setStatus(err.message, "bad");
      },
    );
  }

  /**
   * Pipeline M1–M5: condition, curvature, cut plan, seamed unfold, pack, emit FKLD, sim fold, d_H check.
   * FOLD/FKLD models go straight to the viewer.
   */
  async kirigamize(): Promise<void> {
    const m = this.store.model;
    if (!m || this.busy) return;
    if (m.kind === "fold") {
      this.viewer.show(m.object, m.name); // already a pattern, just show it
      this.store.setStatus(`Showing "${m.name}" in the viewer (already a FOLD/FKLD pattern).`, "ok");
      return;
    }
    this.busy = true;
    this.convert.setCutAndFold(this.cutAndFoldState(m));
    this.store.setStatus(`Kirigamizing ${m.name}… (plan cuts → unfold → emit → verify)`, "");
    try {
      // The pipeline is synchronous: let the status line and the disabled button paint first.
      await nextPaint();
      const outcome = kirigamizeMesh(m.source, m.ext, m.name);
      this.showPattern(outcome.fkld, outcome.name);
      this.store.setStatus(outcome.summary, outcome.ok ? "ok" : "bad");
    } catch (err) {
      // PipelineError keeps its "<stage>: <message>" text, others get the kirigamize prefix
      const { msg, kind } = statusFromError(err, "pipeline", "Cut & fold failed");
      this.store.setStatus(msg, kind);
    } finally {
      this.busy = false;
      this.convert.setCutAndFold(this.cutAndFoldState(this.store.model));
    }
  }

  /** True while a kirigamize run is in flight (blocks re-entry). */
  private busy = false;

  /**
   * What the Cut & fold button should say and do for the model in hand. It is for a 3D mesh only: a FOLD or
   * FKLD file is already a pattern, so the button used to be lit and then merely re-showed the same file.
   * The hint is what tells you which case you are in.
   */
  private cutAndFoldState(model: Readonly<AppState>["model"]): CutAndFoldState {
    if (this.busy) return { enabled: false, busy: true, hint: "Working… the button comes back when the pattern is ready." };
    if (!model) return { enabled: false, hint: "Load a 3D model (.obj or .stl) to turn it into a pattern." };
    if (model.kind === "fold") {
      return { enabled: false, hint: "This is already a pattern, so there is nothing to cut. Use Simulate to fold it." };
    }
    return { enabled: true, hint: "Cuts the mesh into a flat pattern that folds back into the model." };
  }

  /** Commit a hand-drawn crease pattern (the editor's lattice) as an FKLD pattern and show it. */
  usePattern(grid: PatternGrid): void {
    try {
      const outcome = fkldFromPatternGrid(grid);
      this.showPattern(outcome.fkld, outcome.name);
      this.store.setStatus(outcome.summary, outcome.ok ? "ok" : "bad");
      this.patternEditor.close();
    } catch (err) {
      const { msg, kind } = statusFromError(err, "create", "pattern editor failed");
      this.store.setStatus(msg, kind);
    }
  }

  /**
   * Load a bundled example by slug, same path as loadSample.
   * Errors go to the status line since the page has already returned to the model.
   */
  async loadExample(slug: string): Promise<void> {
    const name = `${slug}.fkld`;
    try {
      const model = await fetchSample(`./examples/${name}`, name);
      this.apply(model);
      if (model.kind === "fold") this.viewer.show(model.object, model.name);
    } catch {
      this.store.setStatus(`Could not load ${name}: the examples need the app served over http. Run "npm run dev" and open the printed address, or drop a model file on the left.`, "bad");
    }
  }

  async loadSample(announce = true): Promise<void> {
    try {
      const model = await fetchSample(SAMPLE_URL, SAMPLE_NAME);
      this.apply(model);
      if (model.kind === "fold") this.viewer.show(model.object, model.name);
      if (announce) this.store.setStatus("Loaded bundled sample into the viewer.", "ok");
    } catch {
      if (announce)
        this.store.setStatus("Could not load the house example: serve the app over http (run \"npm run dev\" and open the printed address), or drop a model file on the left.", "");
    }
  }

  // ---- model transitions --------------------------------------------------

  /** Commit a loaded model with its status line and an empty circuit */
  private apply(model: LoadedModel): void {
    this.store.update({ model, status: loadedStatus(model), circuits: NO_CIRCUITS });
  }

  /**
   * Commit a model imported from a file. A pattern is shown in the viewer (as examples are), so Sim,
   * Electronics and Export, which prefer the viewer's model, use the imported one. A mesh has no pattern
   * yet: the stale viewer model is dropped from state so those features do not act on it.
   */
  private applyImported(model: LoadedModel): void {
    this.apply(model);
    if (model.kind === "fold") {
      this.store.update({ viewerShown: { object: model.object, name: model.name } });
      this.viewer.show(model.object, model.name);
    } else {
      this.store.update({
        viewerShown: null,
        status: {
          msg: `Loaded ${model.ext.toUpperCase()} mesh "${model.name}". The viewer still shows the previous pattern; press Cut & fold to convert this mesh.`,
          kind: "",
        },
      });
    }
  }

  /** Commit a generated pattern and show it in the viewer. */
  private showPattern(fkld: FoldFile, name: string): void {
    this.apply({ kind: "fold", name, object: fkld });
    this.viewer.show(fkld, name);
  }
}

/** Resolve after the browser has painted: two animation frames, with a timer fallback when rAF is missing. */
export function nextPaint(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame !== "function") {
      setTimeout(resolve, 0);
      return;
    }
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
}
