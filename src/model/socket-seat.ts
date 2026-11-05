/** Places a plug-in board with its socket (#36), offset so matching pins line up. */
import type { PlacedPart } from "./electronics.js";
import { footprintById } from "./library.js";
import { padPosition } from "./netlist.js";
import { mountingOf } from "./part-mounting.js";

/** [socket, board] for a part that needs a socket, else just the part */
export function withSocket(part: PlacedPart, tapeW: number, tapeMm: number): PlacedPart[] {
  const m = mountingOf(part.component);
  const boardFp = footprintById(part.component);
  const socketFp = m.kind === "needs-socket" ? footprintById(m.socket) : undefined;
  if (m.kind !== "needs-socket" || !boardFp || !socketFp) return [part];
  const socket: PlacedPart = { ...part, component: m.socket };
  let dx = 0, dy = 0, shared = 0;
  for (const name of Object.keys(socketFp)) {
    const s = padPosition(socket, socketFp, name, tapeW, tapeMm);
    const b = padPosition(part, boardFp, name, tapeW, tapeMm);
    if (!s || !b) continue;
    dx += s.x - b.x;
    dy += s.y - b.y;
    shared++;
  }
  if (shared === 0) return [socket, part];
  return [socket, { ...part, x: part.x + dx / shared, y: part.y + dy / shared }];
}
