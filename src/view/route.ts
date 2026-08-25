/** Current app page, kept in the URL hash so it works under file:// */

/** Route name of the front page: model, viewer, convert panel */
export const HOME = "";

/** Whether this environment has a URL to keep the route in at all (a test DOM does not). */
function addressable(): boolean {
  return typeof location !== "undefined" && typeof location.hash === "string";
}

/** Page named by the URL: #/electronics is "electronics", anything else is HOME */
export function currentRoute(): string {
  if (!addressable()) return HOME;
  const raw = location.hash.replace(/^#\/?/, "").trim();
  return raw;
}

/** Go to a page via the hash. No-op without a URL, so callers must not wait for hashchange */
export function goToRoute(name: string): void {
  if (!addressable()) return;
  const next = name === HOME ? "#/" : `#/${name}`;
  if (location.hash !== next) location.hash = next;
}

/** Register a listener for page changes. Fires on `hashchange`, never on registration. */
export function onRouteChange(handler: (route: string) => void): void {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  window.addEventListener("hashchange", () => handler(currentRoute()));
}
