/** Composition root: builds the store, views and controller and mounts them. */
import "./styles.css";
import { AppStore } from "./model/app-store.js";
import { ConvertPanel } from "./view/convert-panel.js";
import { ViewerFrame } from "./view/viewer-frame.js";
import { installResizableLayout } from "./view/layout.js";
import { HeaderActions } from "./view/header-actions.js";
import { SimModal } from "./view/sim-modal.js";
import { ExportModal } from "./view/export-modal.js";
import { PatternEditorModal } from "./view/pattern-editor-modal.js";
import { ElectronicsModal } from "./view/electronics-modal.js";
import { ExamplesPage } from "./view/examples-page.js";
import { TutorialsPage } from "./view/tutorials-page.js";
import { AppController } from "./controller/app-controller.js";

const app = document.getElementById("app");
if (!app) throw new Error("Missing #app root");

// ---- Model ----------------------------------------------------------------
const store = new AppStore();

// ---- Views (two columns + header actions + sim modal) ---------------------
const convert = new ConvertPanel();
const viewer = new ViewerFrame();
app.append(convert.element, viewer.element);
installResizableLayout(app, convert.element, viewer.element);

const simModal = new SimModal();
const exportModal = new ExportModal();
const patternEditor = new PatternEditorModal();
const electronics = new ElectronicsModal();
const examples = new ExamplesPage();
const tutorials = new TutorialsPage();
const header = new HeaderActions();
simModal.mountTrigger(header.element); // 3D Sim trigger first…
exportModal.mountTrigger(header.element); // …then Export SVG…
// Pattern editor trigger is left out of the header on request. The modal is still built and wired.
electronics.mountTrigger(header.element); // …then Electronics (LED copper-tape routing)…
examples.mountTrigger(header.element); // then Examples
tutorials.mountTrigger(header.element); // then Tutorials
header.appendActionButtons(); // …then Create / Load sample / Kirigamize ▶
document.querySelector(".app-header")?.appendChild(header.element);

// ---- Controller -----------------------------------------------------------
const controller = new AppController(store, convert, viewer, header, simModal, exportModal, patternEditor, electronics);

// load a picked example like the bundled sample
examples.onPick((slug) => void controller.loadExample(slug));

// load the bundled FKLD example on first paint (no-op under file://)
void controller.loadSample(false);
