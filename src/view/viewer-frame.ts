/** Viewer iframe: queues a payload until the viewer posts ready. The shown model lives in the store */
import type { FoldFile } from "../model/fold-file.js";
import { el } from "./dom.js";

interface LoadPayload {
  type: "kirigamizer:load";
  fkld: FoldFile;
  name: string;
}

export class ViewerFrame {
  readonly element: HTMLElement;
  private readonly iframe: HTMLIFrameElement;
  private ready = false;
  private pending: LoadPayload | null = null;
  private loadedHandler: (object: FoldFile, name: string) => void = () => {};

  constructor() {
    this.element = el("section", "column viewer-column");
    this.iframe = el("iframe", "viewer-frame") as HTMLIFrameElement;
    this.iframe.src = "./viewer/index.html";
    this.iframe.title = "FKLD viewer";
    this.element.append(this.iframe);

    window.addEventListener("message", (e: MessageEvent) => {
      // Accept only our own viewer iframe, served from the same origin.
      if (e.source !== this.iframe.contentWindow || e.origin !== window.location.origin) return;
      const msg = e.data;
      if (!msg) return;
      if (msg.type === "kirigamizer:viewer-ready") {
        this.ready = true;
        if (this.pending) {
          this.post(this.pending);
          this.pending = null;
        }
      } else if (msg.type === "kirigamizer:viewer-loaded" && msg.fkld) {
        // viewer loaded a model by any path, report it so viewerShown tracks the screen
        this.loadedHandler(msg.fkld as FoldFile, (msg.name as string) ?? "viewer-model");
      }
    });
  }

  /** Register a callback fired whenever the viewer's displayed model changes (any load path). */
  onLoaded(handler: (object: FoldFile, name: string) => void): void {
    this.loadedHandler = handler;
  }

  /** Show a FOLD/FKLD object in the viewer (queued until the viewer is ready). */
  show(object: FoldFile, name: string): void {
    const payload: LoadPayload = { type: "kirigamizer:load", fkld: object, name };
    if (this.ready) this.post(payload);
    else this.pending = payload;
    // notify eagerly, the viewer's loaded echo repeats it harmlessly
    this.loadedHandler(object, name);
  }

  private post(payload: LoadPayload): void {
    this.iframe.contentWindow?.postMessage(payload, window.location.origin);
  }
}
