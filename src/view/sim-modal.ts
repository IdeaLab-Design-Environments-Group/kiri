import type { FoldDrive, FoldScene, SimMaterial } from "../sim/index.js";
import { DEFAULT_MAX_SUBDIV, TILE_INSET_FRAC } from "../model/tile-subdiv.js";
import type { AnchoredMesh } from "../model/trace-anchor.js";
import type { SimView } from "./sim-view.js";
import { enterFocusScope } from "./dialog-focus.js";

/** Returns a ready fold scene when the sim opens, or null when no model is loaded. */
export type SimSceneProvider = (material?: SimMaterial) => { scene: FoldScene; title: string } | null;

/** Simulate modal: fold sim with planned copper in 3D. Folds once on open, lazy loads three.js */
export class SimModal {
  private readonly overlay: HTMLElement;
  private readonly trigger: HTMLButtonElement;
  /** Undoes {@link enterFocusScope}: set while open, so closing gives focus back to what opened it. */
  private leaveFocus: (() => void) | null = null;
  private readonly mount: HTMLElement;
  private readonly titleEl: HTMLElement;
  private readonly statusEl: HTMLElement;
  /** Live mean tensile bar strain, see SimView.setStatusListener */
  private readonly strainEl: HTMLElement;
  private readonly foldSlider: HTMLInputElement;
  private readonly foldValue: HTMLElement;
  private readonly detailControl: HTMLElement;
  private readonly detailSlider: HTMLInputElement;
  private readonly detailValue: HTMLElement;
  private readonly gapControl: HTMLElement;
  private readonly gapSlider: HTMLInputElement;
  private readonly gapValue: HTMLElement;
  private readonly tabs: HTMLButtonElement[];
  private traces: AnchoredMesh[] = [];
  private showElectronics = true;
  private readonly elecControl: HTMLElement;
  private readonly elecToggle: HTMLInputElement;
  private provider: SimSceneProvider | null = null;
  private canvas: SimView | null = null;
  private material: SimMaterial = "vinyl";
  private detail = DEFAULT_MAX_SUBDIV;
  private gap = TILE_INSET_FRAC;
  private materialListener: ((m: SimMaterial) => void) | null = null;
  private detailListener: ((d: number) => void) | null = null;
  private gapListener: ((g: number) => void) | null = null;
  /** Idle build of the inactive material, so the first tab switch doesn't block */
  private idleWarm: number | null = null;
  /** Invalidates a queued tab rebuild if the user clicks back before the next paint */
  private materialLoad = 0;
  /** True from open until the opening fold arrives or the slider is taken. Rebuilds refold from flat */
  private autoFold = false;
  private readonly prefersReducedMotion: () => boolean;
  /** The reduced-motion setting as read on the latest open. */
  private reduceMotion = false;

  /** prefersReducedMotion is read on each open, defaults to the OS setting via matchMedia */
  constructor({ prefersReducedMotion = osPrefersReducedMotion }: { prefersReducedMotion?: () => boolean } = {}) {
    this.prefersReducedMotion = prefersReducedMotion;
    this.trigger = document.createElement("button");
    this.trigger.type = "button";
    this.trigger.className = "sim-trigger";
    this.trigger.textContent = "Simulate";
    this.trigger.disabled = true;
    this.trigger.addEventListener("click", () => {
      this.open().catch((err) => {
        // the 3D chunk fetch is the usual failure, and a retry fixes it
        this.statusEl.textContent =
          `Could not load the 3D viewer: ${(err as Error).message ?? err}. Click again to retry.`;
        console.error(err);
      });
    });

    this.overlay = document.createElement("div");
    this.overlay.className = "sim-overlay";
    this.overlay.hidden = true;
    this.overlay.innerHTML = `
      <div class="sim-modal" role="dialog" aria-modal="true" aria-label="3D fold simulation">
        <header class="sim-modal-header">
          <span class="sim-modal-title">3D fold simulation</span>
          <button type="button" class="sim-modal-close" aria-label="close">×</button>
        </header>
        <div class="sim-modal-body">
          <div class="sim-tabs" role="tablist">
            <button type="button" class="sim-tab is-active" data-material="vinyl" role="tab" aria-selected="true">vinyl / paper</button>
            <button type="button" class="sim-tab" data-material="printed" role="tab" aria-selected="false">3D-printed</button>
          </div>
          <div class="sim-canvas-mount"></div>
        </div>
        <footer class="sim-modal-footer">
          <span class="sim-status" role="status"></span>
          <span class="sim-strain" title="mean stretch of the sheet. Paper bends, it does not stretch, so a real fold stays near 0% — a large figure means what you are looking at is not a fold the material could make."></span>
          <label class="sim-fold-control sim-detail-control" title="pave the harder-folding faces with more, smaller tiles. Level 0 = one tile per face; 4 splits the sharpest folds 4 deep. Finer tiles leave narrower gaps, so the model folds less far.">
            detail <span class="sim-detail-value">0</span>
            <input type="range" class="sim-detail-slider" min="0" max="4" step="1" value="0" />
          </label>
          <label class="sim-fold-control sim-gap-control" title="width of the bare-hinge gaps between the printed tiles (tile shrink toward its centroid). Matches the STL export.">
            gap <span class="sim-gap-value">16%</span>
            <input type="range" class="sim-gap-slider" min="2" max="45" step="1" value="16" />
          </label>
          <label class="sim-fold-control">
            fold <span class="sim-fold-value">0%</span>
            <input type="range" class="sim-fold-slider" min="0" max="100" step="1" value="0" />
          </label>
          <label class="sim-fold-control sim-elec-control" title="show the copper, the LED footprints and the battery pads on the model">
            <input type="checkbox" class="sim-elec-toggle" checked /> Electronics
          </label>
          <button type="button" class="sim-reset-btn">reset fold</button>
        </footer>
      </div>
    `;
    document.body.appendChild(this.overlay);
    this.mount = this.overlay.querySelector(".sim-canvas-mount")!;
    this.elecControl = this.overlay.querySelector(".sim-elec-control")!;
    this.elecToggle = this.overlay.querySelector(".sim-elec-toggle")!;
    this.elecControl.hidden = true;
    this.elecToggle.addEventListener("change", () => {
      this.showElectronics = this.elecToggle.checked;
      this.canvas?.setOverlayVisible(this.showElectronics);
    });
    this.titleEl = this.overlay.querySelector(".sim-modal-title")!;
    this.statusEl = this.overlay.querySelector(".sim-status")!;
    this.strainEl = this.overlay.querySelector(".sim-strain")!;
    this.foldSlider = this.overlay.querySelector(".sim-fold-slider")!;
    this.foldValue = this.overlay.querySelector(".sim-fold-value")!;
    this.detailControl = this.overlay.querySelector(".sim-detail-control")!;
    this.detailSlider = this.overlay.querySelector(".sim-detail-slider")!;
    this.detailValue = this.overlay.querySelector(".sim-detail-value")!;
    this.gapControl = this.overlay.querySelector(".sim-gap-control")!;
    this.gapSlider = this.overlay.querySelector(".sim-gap-slider")!;
    this.gapValue = this.overlay.querySelector(".sim-gap-value")!;
    this.tabs = Array.from(this.overlay.querySelectorAll<HTMLButtonElement>(".sim-tab[data-material]"));
    for (const tab of this.tabs) {
      tab.addEventListener("click", () => this.selectMaterial(tab.dataset.material as SimMaterial));
    }

    this.foldSlider.addEventListener("input", () => {
      this.autoFold = false; // the user has it now: stop the opening fold and go where they drag
      this.applyFold();
    });
    this.detailSlider.addEventListener("input", () => this.applyDetail());
    this.gapSlider.addEventListener("input", () => this.applyGap());
    this.syncDetailVisibility();
    this.overlay.querySelector(".sim-modal-close")!.addEventListener("click", () => this.close());
    this.overlay.querySelector(".sim-reset-btn")!.addEventListener("click", () => this.loadWorld());
    this.overlay.addEventListener("click", (e) => {
      if (e.target === this.overlay) this.close();
    });
    document.addEventListener("keydown", (e) => {
      if (this.overlay.hidden) return;
      if (e.key === "Escape") this.close();
    });
  }

  mountTrigger(container: HTMLElement): void {
    container.appendChild(this.trigger);
  }

  /** Copper pinned to the mesh. Held until a scene exists, since the circuit can change while closed */
  setTraces(traces: AnchoredMesh[]): void {
    this.traces = traces;
    this.canvas?.setOverlay(traces);
    this.canvas?.setOverlayVisible(this.showElectronics);
    this.syncElecToggle();
  }

  /** Hide the toggle when nothing is placed. Title mentions copper only when there is some */
  private syncElecToggle(): void {
    this.elecControl.hidden = this.traces.length === 0;
    const copper = this.traces.some((t) => t.kind !== "led-body" && t.kind !== "mark");
    this.titleEl.textContent = copper ? "3D fold simulation — the copper on the folded model" : "3D fold simulation";
  }

  setProvider(provider: SimSceneProvider): void {
    this.provider = provider;
  }

  /** Notified on Vinyl / 3D-printed tab change */
  onMaterialChange(cb: (m: SimMaterial) => void): void {
    this.materialListener = cb;
  }

  /** Notified on detail slider change, shared with export */
  onDetailChange(cb: (d: number) => void): void {
    this.detailListener = cb;
  }

  /** Notified on gap slider change, shared with the STL export */
  onGapChange(cb: (g: number) => void): void {
    this.gapListener = cb;
  }

  /** Switch the sim material tab: update state, then rebuild (fold % preserved). */
  private selectMaterial(m: SimMaterial): void {
    this.setMaterialTabsActive(m);
    if (m === this.material) return;
    this.material = m;
    this.syncDetailVisibility(); // detail only affects the 3D-printed tiles
    this.materialListener?.(m); // update the store before rebuilding so the provider sees the new material
    if (this.canvas) {
      // let the tab and loading message paint before the first scene build
      this.statusEl.textContent = `Preparing ${m === "printed" ? "3D-printed" : "vinyl / paper"} simulation…`;
      const load = ++this.materialLoad;
      const rebuild = (): void => {
        if (load === this.materialLoad && m === this.material && !this.overlay.hidden) this.loadWorld();
      };
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(rebuild);
      else rebuild(); // non-browser test environments
    }
  }

  private setMaterialTabsActive(m: SimMaterial): void {
    for (const tab of this.tabs) {
      const on = tab.dataset.material === m;
      tab.classList.toggle("is-active", on);
      tab.setAttribute("aria-selected", String(on));
    }
  }

  /** Detail and gap only matter for printed tiles, hidden in vinyl mode */
  private syncDetailVisibility(): void {
    const hidden = this.material !== "printed";
    this.detailControl.hidden = hidden;
    this.gapControl.hidden = hidden;
  }

  private applyDetail(): void {
    this.detail = Number(this.detailSlider.value);
    this.detailValue.textContent = String(this.detail);
    this.canvas?.setTileDetail(this.detail);
    this.detailListener?.(this.detail);
  }

  private applyGap(): void {
    this.gap = Number(this.gapSlider.value) / 100; // slider shows a %, stored as the corner→centroid shrink fraction
    this.gapValue.textContent = `${this.gapSlider.value}%`;
    this.canvas?.setTileGap(this.gap);
    this.gapListener?.(this.gap);
  }

  /** Enable/disable the 3D Sim button (e.g. only when a foldable model is loaded). */
  setEnabled(enabled: boolean): void {
    this.trigger.disabled = !enabled;
  }

  /** Whether Simulate is on for what is open: the welcome card offers it only then. */
  isEnabled(): boolean {
    return !this.trigger.disabled;
  }

  async open(): Promise<void> {
    this.overlay.hidden = false;
    // The fold slider first: it is the one thing this dialog is for, and the arrow keys then fold the model.
    this.leaveFocus ??= enterFocusScope(this.overlay, this.trigger, { trap: true, initial: this.foldSlider });
    if (!this.canvas) {
      this.statusEl.textContent = "loading 3D viewer…";
      const Canvas = await loadSimCanvas(this.reloads++);
      try {
        this.canvas = new Canvas(this.mount);
      } catch (err) {
        // The chunk loaded, so a retry will not help: this is the renderer itself (typically no WebGL).
        // Stay open so the reason is visible, with nothing half-built left behind.
        this.canvas = null;
        this.mount.textContent = "";
        this.statusEl.textContent =
          `3D rendering is not available in this browser (WebGL could not start: ${(err as Error).message ?? err}).`;
        console.error(err);
        return;
      }
      if (this.overlay.hidden) return;
    }
    this.reduceMotion = this.prefersReducedMotion();
    this.autoFold = true;
    this.loadWorld();
  }

  /** Chunk re-fetch count, see loadSimCanvas */
  private reloads = 0;

  close(): void {
    this.overlay.hidden = true;
    this.leaveFocus?.();
    this.leaveFocus = null;
    this.materialLoad++;
    this.cancelIdleWarm();
    this.canvas?.stop();
  }

  private loadWorld(): void {
    this.cancelIdleWarm();
    let built: ReturnType<SimSceneProvider> = null;
    try {
      built = this.provider?.(this.material) ?? null;
    } catch (err) {
      this.statusEl.textContent = `Cannot build the 3D scene for this model: ${(err as Error).message ?? err}`;
      console.error(err);
      this.canvas?.stop();
      return;
    }
    if (!built) {
      this.statusEl.textContent = "no foldable model — load a FOLD/FKLD crease pattern, then reopen.";
      this.canvas?.stop();
      return;
    }
    if (!this.canvas) return;
    try {
      this.canvas.setScene(built.scene);
      this.canvas.setTileDetail(this.detail); // honor the current adaptive-detail setting
      this.canvas.setTileGap(this.gap); // …and the current gap width
      // reapply on each build, setScene replaces the geometry the copper is pinned to
      this.canvas.setOverlay(this.traces);
      this.canvas.setOverlayVisible(this.showElectronics);
      this.canvas.setStatusListener(({ stretch, held, drive, error }) => {
        if (error) {
          this.statusEl.textContent = `Fold stopped: ${error}`;
          return;
        }
        const pct = stretch * 100;
        // red past 5% strain, as in Origami Simulator
        this.strainEl.classList.toggle("is-hot", pct > 5);
        // coordinated: panels turn on their hinges together. guided: fallback (see fold-kinematics.ts)
        const how = drive === "kinematic" ? "coordinated" : "guided";
        this.strainEl.textContent = held
          ? `${how} · stretch ${pct.toFixed(1)}% (held)`
          : `${how} · stretch ${pct.toFixed(1)}%`;
      });
      this.syncDetailVisibility();
      this.canvas.setProgressListener((applied) => this.followFold(applied));
      if (this.autoFold) {
        this.startOpeningFold(built.scene.model.foldDrive);
      } else {
        this.applyFold();
        if (this.reduceMotion) this.canvas.hurryToTarget({ draw: false });
        else this.canvas.warmToTarget();
      }
      this.canvas.start();
      const { net } = built.scene;
      const shell = net.meta.N > 0 && net.faces.length === 7 * net.meta.N;
      const triLabel = shell
        ? `${net.faces.length} tris (${net.meta.N}-tri shell at full fold)`
        : `${net.faces.length} tris`;
      this.statusEl.textContent =
        `Folding ${built.title} — ${net.vertices.length} verts, ${triLabel}, ` +
        `${built.scene.model.creases.count} creases. Drag to orbit.`;
      this.warmInactiveMaterial();
    } catch (err) {
      this.statusEl.textContent = `Cannot simulate this model: ${(err as Error).message}`;
      this.canvas.stop();
    }
  }

  /** Fill the other material's service cache when the browser is idle */
  private warmInactiveMaterial(): void {
    const idle = (window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    }).requestIdleCallback;
    if (!idle || !this.provider || this.overlay.hidden) return;
    const current = this.material;
    this.idleWarm = idle.call(window, () => {
      this.idleWarm = null;
      if (!this.overlay.hidden && this.material === current) {
        this.provider?.(current === "vinyl" ? "printed" : "vinyl");
      }
    }, { timeout: 1500 });
  }

  private cancelIdleWarm(): void {
    if (this.idleWarm == null) return;
    const cancel = (window as Window & { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback;
    cancel?.call(window, this.idleWarm);
    this.idleWarm = null;
  }

  private applyFold(): void {
    const pct = Number(this.foldSlider.value);
    this.foldValue.textContent = `${pct}%`;
    this.canvas?.setFoldPercent(pct / 100);
  }

  /** Fold the model once on open (#56). Reduced motion opens folded, AKDE models run frames faster */
  private startOpeningFold(drive: FoldDrive | undefined): void {
    if (!this.canvas) return;
    this.canvas.setFoldPercent(1);
    if (this.reduceMotion) {
      this.autoFold = false;
      this.showFold(1);
      this.canvas.hurryToTarget({ draw: false });
      return;
    }
    this.showFold(0);
    if (drive === "chord") this.canvas.hurryToTarget({ draw: true });
  }

  /** Slider follows the opening fold, display only, target stays 1 */
  private followFold(applied: number): void {
    if (!this.autoFold) return;
    this.showFold(applied);
    if (applied >= 1) this.autoFold = false;
  }

  private showFold(applied: number): void {
    const pct = Math.round(applied * 100);
    this.foldSlider.value = String(pct);
    this.foldValue.textContent = `${pct}%`;
  }
}

/** The OS "reduce motion" setting; false where there is no matchMedia (tests, old browsers). */
function osPrefersReducedMotion(): boolean {
  const mm = typeof window === "undefined" ? undefined : window.matchMedia;
  return typeof mm === "function" && mm.call(window, "(prefers-reduced-motion: reduce)").matches;
}

/** Fetch the 3D chunk. Retries use a fresh query since the browser caches a failed import */
async function loadSimCanvas(attempt: number): Promise<new (mount: HTMLElement) => SimView> {
  const mod = await (attempt === 0
    ? import("./sim-canvas.js")
    : import(/* @vite-ignore */ `./sim-canvas.js?reload=${attempt}`));
  return (mod as { SimCanvas: new (mount: HTMLElement) => SimView }).SimCanvas;
}
