/** Worker that plans folded copper: FoldedOverlayJob in, FoldedOverlayReply out. */
import { runFoldedOverlayJob, type FoldedOverlayJob, type FoldedOverlayReply } from "./electronics-service.js";

/** Worker global, narrowed since the project compiles against the DOM lib. */
const scope = self as unknown as {
  onmessage: ((e: MessageEvent<FoldedOverlayJob>) => void) | null;
  postMessage(reply: FoldedOverlayReply): void;
};

scope.onmessage = (e) => scope.postMessage(runFoldedOverlayJob(e.data));
