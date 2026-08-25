import { afterEach, describe, expect, it } from "vitest";
import { HOME, currentRoute, goToRoute, onRouteChange } from "../../../src/view/route.js";

/** Fake address bar, the only thing the module reads and writes */
function installLocation(hash: string): { hash: string } {
  const loc = { hash };
  (globalThis as any).location = loc;
  return loc;
}

describe("view/route", () => {
  afterEach(() => {
    delete (globalThis as any).location;
    delete (globalThis as any).window;
  });

  it("reads the page name out of the hash", () => {
    installLocation("#/electronics");
    expect(currentRoute()).toBe("electronics");
  });

  it("reads the front page as the empty name, however the hash is written", () => {
    // no hash, "#" and "#/" are all home
    for (const hash of ["", "#", "#/"]) {
      installLocation(hash);
      expect(currentRoute(), `"${hash}" is not the front page`).toBe(HOME);
    }
  });

  it("navigates by writing the hash, which is what gives Back something to return to", () => {
    const loc = installLocation("#/");
    goToRoute("electronics");
    expect(loc.hash).toBe("#/electronics");
    goToRoute(HOME);
    expect(loc.hash).toBe("#/");
  });

  it("does not rewrite the hash it is already on", () => {
    // do not rewrite the same hash, it could add a history entry and break Back
    const loc = installLocation("#/electronics");
    let writes = 0;
    Object.defineProperty(loc, "hash", {
      get: () => "#/electronics",
      set: () => { writes++; },
    });
    goToRoute("electronics");
    expect(writes).toBe(0);
  });

  it("passes the new page to its listeners when the browser changes the hash", () => {
    installLocation("#/");
    const seen: string[] = [];
    const listeners: (() => void)[] = [];
    (globalThis as any).window = { addEventListener: (_t: string, fn: () => void) => listeners.push(fn) };
    onRouteChange((r) => seen.push(r));

    (globalThis as any).location.hash = "#/electronics";
    for (const fn of listeners) fn(); // the browser firing `hashchange`
    expect(seen).toEqual(["electronics"]);
  });

  it("is inert where there is no URL at all, rather than throwing", () => {
    // no location (test DOM, file://) must not throw
    delete (globalThis as any).location;
    delete (globalThis as any).window;
    expect(currentRoute()).toBe(HOME);
    expect(() => goToRoute("electronics")).not.toThrow();
    expect(() => onRouteChange(() => {})).not.toThrow();
  });
});
