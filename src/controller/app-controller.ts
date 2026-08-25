/**
 * Controller: turns view intents into service calls and store updates, and pushes state to every view.
 * Use-case logic lives in src/services.
 */
import { type AppState, AppStore } from "../model/app-store.js";
import { deriveFacts } from "../model/derive-facts.js";
import { type FoldFile, type LoadedModel } from "../model/fold-file.js";
import { canSimulate } from "../sim/index.js";
import { statusFromError } from "../core/errors.js";
import { loadedStatus, readModelFile, fetchSample } from "../services/model-loader.js";
import {
  kirigamizeMesh,
  createAkdePyramid,
  fkldFromPatternGrid,
  serializePatternGrid,
} from "../services/pattern-service.js";
import { resolveSimScene } from "../services/sim-scene-service.js";
import { resolveSvgExport } from "../services/svg-export-service.js";
import { resolveStlExport } from "../services/stl-export-service.js";
import { DEFAULT_PRINT_SIZE } from "../model/stl-export.js";
import { EMPTY_CIRCUIT, type Circuit, flatFaces, gapGraph } from "../model/electronics.js";
import { batteryTerminals, patternDiag, planRoutes, tapeWidthFor } from "../model/electronics-routing.js";
import { DEFAULT_SHEET } from "../model/fold-strain.js";
import { manualTraces } from "../model/manual-wire.js";
import { type AnchoredMesh, anchorOverlay } from "../model/trace-anchor.js";
import type { ConvertPanel } from "../view/convert-panel.js";
import type { ViewerFrame } from "../view/viewer-frame.js";
import type { HeaderActions } from "../view/header-actions.js";
import type { SimModal } from "../view/sim-modal.js";
import type { ExportModal } from "../view/export-modal.js";
import type { PatternEditorModal } from "../view/pattern-editor-modal.js";
import type { ElectronicsModal } from "../view/electronics-modal.js";
import type { PatternGrid } from "../model/pattern-grid.js";

const SAMPLE_URL = "./examples/house.fkld";
const SAMPLE_NAME = "house.fkld";

export class AppController {
  constructor(
    private readonly store: AppStore,
    private readonly convert: ConvertPanel,
    private readonly viewer: ViewerFrame,
    private readonly header: HeaderActions,
    private readonly sim: SimModal,
    private readonly exporter: ExportModal,
    private readonly patternEditor: PatternEditorModal,
    private readonly electronics: ElectronicsModal,
  ) {
    // 3D Sim folds what the viewer shows, else the loaded model
    this.sim.setProvider(() => {
      const { model, viewerShown, simMaterial } = this.store.getState();
      return resolveSimScene(model, viewerShown, simMaterial);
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
    });
    // STL export of printed tiles: height from the menu, gap from simTileGap, DEFAULT_PRINT_SIZE gives mm
    this.exporter.setStlProvider((heightUnits, maxSubdiv, printSizeMm) => {
      const { model, viewerShown, simDetail, simTileGap } = this.store.getState();
      return resolveStlExport(model, viewerShown, heightUnits, maxSubdiv ?? simDetail, simTileGap, printSizeMm ?? DEFAULT_PRINT_SIZE);
    });
    // the viewer loads models on its own, so record what it shows in the store
    this.viewer.onLoaded((object, name) => this.store.update({ viewerShown: { object, name } }));

    // View intents → controller handlers.
    this.convert.onFileChosen((file) => this.loadFromFile(file));
    this.header.onCreatePyramid(() => this.createPyramid());
    this.header.onLoadSample(() => void this.loadSample());
    this.header.onKirigamize(() => this.kirigamize());

    // pattern editor commits a drawn grid as FKLD and shows it, the serializer feeds its download
    this.patternEditor.onUse((grid) => this.usePattern(grid));
    this.patternEditor.setSerializer((grid) => serializePatternGrid(grid));

    // Electronics modal edits the circuit, the next render plans routes and pushes the preview
    this.electronics.onEdit((circuit) => this.updateCircuit(circuit));

    // Model changes → re-render every view (fires once immediately with state).
    this.store.subscribe((state) => this.render(state));
  }

  /** Single render path: derive view data from state and push to all views. */
  private render(state: Readonly<AppState>): void {
    const m = state.model;
    this.convert.renderFacts(m ? deriveFacts(m) : []);
    this.convert.setStatus(state.status.msg, state.status.kind);
    this.header.setKirigamizeEnabled(!!m);
    // sim is enabled for what would be simulated: viewer model first, else the loaded fold
    const simObject = state.viewerShown?.object ?? (m?.kind === "fold" ? m.object : null);
    this.sim.setEnabled(!!simObject && canSimulate(simObject));
    // Export is available for any displayed FKLD/FOLD pattern (even non-simulable ones).
    this.exporter.setEnabled(!!simObject);
    // Electronics: place LEDs and battery on any shown flat pattern. No auto-router, nothing pushed back
    this.electronics.setEnabled(!!simObject);
    this.electronics.setPattern(simObject);
    // the sim gap is the build's only gap, Electronics re-derives tiles and gaps from it
    this.electronics.setTileGap(state.simTileGap);
    this.sim.setTraces(this.tracesForSim(simObject));
  }

  /** Store the authored LED circuit, the render redraws it */
  updateCircuit(circuit: Circuit): void {
    this.store.update({ circuit });
  }

  /** Planned copper pinned to the mesh for the sim, routed here since the modal may never open */
  private tracesForSim(fold: FoldFile | null): AnchoredMesh[] {
    const { circuit: stored, simTileGap } = this.store.getState();
    const circuit = stored ?? EMPTY_CIRCUIT;
    // hand-drawn wires alone are real copper, so draw them without an LED or battery
    if (!fold || (!circuit.leds.length && !circuit.battery && !circuit.wires?.length)) return [];
    try {
      const faces = flatFaces(fold);
      // same gap as Electronics and the printed tiles, so legs land on the pads
      const gaps = gapGraph(fold, faces, simTileGap).gaps;
      const sheetMm = this.exporter.printSizeMm();
      // one spec for both plan and width, since under tapeChoice "area" the width depends on the sheet
      const sheet = DEFAULT_SHEET;
      const routed = planRoutes(faces, gaps, circuit, sheetMm, sheet);
      // width depends on the circuit too, so it matches what planRoutes planned
      const tapeW = tapeWidthFor(faces, sheetMm, sheet, circuit);
      const face = circuit.battery ? faces[circuit.battery.face] : null;
      const term = face
        ? batteryTerminals(face.centroid, patternDiag(faces), face.poly, tapeW)
        : null;
      // author-drawn wires resolve to Trace2D and go ahead of the routed copper
      const drawn = manualTraces({ faces, gaps, circuit, tapeW });
      return anchorOverlay([...drawn, ...routed.traces], routed.pads, term, tapeW, faces);
    } catch {
      // A pattern the router cannot read is not a reason to break the simulation.
      return [];
    }
  }

  // ---- intents (each: a service call + a store update) ---------------------

  loadFromFile(file: File): void {
    readModelFile(
      file,
      (model) => this.apply(model),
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
  kirigamize(): void {
    const m = this.store.model;
    if (!m) return;
    if (m.kind === "fold") {
      this.viewer.show(m.object, m.name); // already a pattern, just show it
      this.store.setStatus(`Showing "${m.name}" in the viewer (already a FOLD/FKLD pattern).`, "ok");
      return;
    }
    this.store.setStatus(`Kirigamizing ${m.name}… (plan cuts → unfold → emit → verify)`, "");
    try {
      const outcome = kirigamizeMesh(m.text, m.ext, m.name);
      this.showPattern(outcome.fkld, outcome.name);
      this.store.setStatus(outcome.summary, outcome.ok ? "ok" : "bad");
    } catch (err) {
      // PipelineError keeps its "<stage>: <message>" text, others get the kirigamize prefix
      const { msg, kind } = statusFromError(err, "pipeline", "kirigamize failed");
      this.store.setStatus(msg, kind);
    }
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

  /** Generate an AKDE pyramid via the transferred creation pipeline (see pattern-service). */
  createPyramid(): void {
    try {
      const outcome = createAkdePyramid();
      this.showPattern(outcome.fkld, outcome.name);
      this.store.setStatus(outcome.summary, "ok");
    } catch (err) {
      const { msg, kind } = statusFromError(err, "create");
      this.store.setStatus(msg, kind);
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
        this.store.setStatus("Sample fetch failed (serve over http). The viewer shows it by default.", "");
    }
  }

  // ---- model transitions --------------------------------------------------

  /** Commit a loaded model with its status line and an empty circuit */
  private apply(model: LoadedModel): void {
    this.store.update({ model, status: loadedStatus(model), circuit: null });
  }

  /** Commit a generated pattern and show it in the viewer. */
  private showPattern(fkld: FoldFile, name: string): void {
    this.apply({ kind: "fold", name, object: fkld });
    this.viewer.show(fkld, name);
  }
}
