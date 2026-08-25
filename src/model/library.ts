/**
 * Single lookup for the component library, merging both generated halves.
 * Every part is placeable with nets, so lookups must see REST_COMPONENTS too.
 */
import { COMPONENTS, type Component } from "./footprints.generated.js";
import { REST_COMPONENTS } from "./footprints.rest.generated.js";
import type { Footprint } from "./footprint.js";

/** Every part, both generated halves */
export const LIBRARY: Component[] = [...COMPONENTS, ...REST_COMPONENTS];

const BY_ID = new Map(LIBRARY.map((c) => [c.id, c]));

/** Part by Component.id, or undefined */
export function componentById(id: string): Component | undefined {
  return BY_ID.get(id);
}

/** Footprint by part id */
export function footprintById(id: string): Footprint | undefined {
  return BY_ID.get(id)?.footprint;
}
