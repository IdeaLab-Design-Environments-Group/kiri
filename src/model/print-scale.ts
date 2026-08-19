/** Physical size of a flat pattern. Unitless ones print at DEFAULT_PRINT_SIZE, like router and STL. */
import type { FoldFile } from "./fold-file.js";
import { DEFAULT_PRINT_SIZE } from "./stl-export.js";

/** Pattern units per mm of cut. 1 for patterns already at physical size, never shrunk to fit. */
export function printScale(fold: FoldFile, sheetMm: number = DEFAULT_PRINT_SIZE): number {
  const coords = (fold.vertices_coords ?? []) as unknown[][];
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const c of coords) {
    const x = Number(c[0]) || 0;
    const y = Number(c[1]) || 0;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  if (!Number.isFinite(minX)) return 1;
  const longest = Math.max(maxX - minX, maxY - minY);
  if (!(longest > 0)) return 1;
  // same test as the router's tape width, so both agree on which patterns are unitless
  return longest < sheetMm ? sheetMm / longest : 1;
}
