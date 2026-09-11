/** Header action bar: Create pyramid and cut&fold, after any page triggers. Emits intents only */
import { el } from "./dom.js";

export class HeaderActions {
  readonly element: HTMLElement;
  private readonly createBtn: HTMLButtonElement;
  private readonly kirigamizeBtn: HTMLButtonElement;

  constructor() {
    this.element = el("div", "header-actions");
    this.createBtn = el("button", "sim-trigger") as HTMLButtonElement;
    this.createBtn.type = "button";
    this.createBtn.textContent = "create pyramid";
    this.kirigamizeBtn = el("button", "export-trigger") as HTMLButtonElement;
    this.kirigamizeBtn.type = "button";
    this.kirigamizeBtn.textContent = "cut&fold ▶";
    this.kirigamizeBtn.disabled = true;
  }

  /** Append after earlier triggers to keep order: [3D Sim] … [Create pyramid] [cut&fold ▶] */
  appendActionButtons(): void {
    this.element.append(this.createBtn, this.kirigamizeBtn);
  }

  /** Generate an AKDE pyramid with the creation pipeline */
  onCreatePyramid(handler: () => void): void {
    this.createBtn.addEventListener("click", handler);
  }

  onKirigamize(handler: () => void): void {
    this.kirigamizeBtn.addEventListener("click", () => handler());
  }

  setKirigamizeEnabled(enabled: boolean): void {
    this.kirigamizeBtn.disabled = !enabled;
  }
}
