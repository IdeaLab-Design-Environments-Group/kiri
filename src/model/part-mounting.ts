/** Header or socket a library part needs, if any (#36). Only XIAO and Pico W boards get a socket. */

export type Mounting =
  | { kind: "needs-socket"; socket: string }
  | { kind: "socket"; family: string }
  | { kind: "connector" }
  | { kind: "standalone" };

/** Each plug-in board family in the library, and the socket footprint it goes in. */
const MODULE_SOCKETS: { family: string; boards: RegExp; socket: string }[] = [
  { family: "Seeed XIAO boards", boards: /^SeeedStudio_XIAO_/, socket: "Module_XIAO_Generic_SocketSMD" },
  { family: "Raspberry Pi Pico W", boards: /^RaspberryPi_PicoW_Combined$/, socket: "RaspberryPi_PicoW_SocketSMD" },
];

/** Ids of parts that are themselves the thing something plugs into. */
const CONNECTOR = /^(PinHeader_|PinSocket_|Header_|Conn_|TerminalBlock_|MicroSD_)|PWRJack/;

/** How the part with this id is mounted. An unknown id stands on its own. */
export function mountingOf(id: string): Mounting {
  for (const m of MODULE_SOCKETS) {
    if (id === m.socket) return { kind: "socket", family: m.family };
    if (m.boards.test(id)) return { kind: "needs-socket", socket: m.socket };
  }
  return CONNECTOR.test(id) ? { kind: "connector" } : { kind: "standalone" };
}

/** The short phrase shown beside a part in the library menu. */
export function mountingHint(m: Mounting): string {
  switch (m.kind) {
    case "needs-socket": return `goes in socket ${m.socket}`;
    case "socket": return `socket for ${m.family}`;
    case "connector": return "connector, mounts on its own";
    case "standalone": return "no header needed";
  }
}
