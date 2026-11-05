/** "+ socket" action beside a library row, arms the part with its socket (#36) */
import { mountingOf } from "../model/part-mounting.js";

/** The action for the part with this id, or null when it needs no socket. */
export function socketAction(id: string, choose: (id: string) => void): HTMLButtonElement | null {
  const m = mountingOf(id);
  if (m.kind !== "needs-socket") return null;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "el-part-with-socket";
  btn.dataset.id = id;
  btn.textContent = "+ socket";
  btn.title = `Place ${id} together with its socket, ${m.socket}`;
  btn.addEventListener("click", () => choose(id));
  return btn;
}
