/** Square-lattice crease painter compiled to a triangulated FOLD draft. Secondary design path, pure. */

/** FOLD edge assignments this editor produces */
export type CreaseAssignment = "M" | "V" | "B" | "C" | "F";

/** Edge mark: a crease, or "G" for a guide that is neither cut nor scored */
export type GridMark = CreaseAssignment | "G";

/** Lattice edge kind: horizontal, vertical, "\" diagonal or "/" diagonal */
export type EdgeKind = "h" | "v" | "d" | "a";

/** A clickable lattice edge: two vertex ids and its geometry kind. */
export interface CandidateEdge {
  a: number;
  b: number;
  kind: EdgeKind;
}

/** Plain FOLD draft, the service adds the fkld: keys */
export interface FoldDraft {
  vertices_coords: number[][];
  edges_vertices: [number, number][];
  edges_assignment: CreaseAssignment[];
  faces_vertices: number[][];
  /** Per edge: "seam" for cut edges, else null */
  cutType: (string | null)[];
  /** Parallel to edges: true for a guide. A guide is emitted as a flat "F" edge. */
  guide: boolean[];
  counts: Record<CreaseAssignment, number>;
}

const MIN_DIM = 1;
const MAX_DIM = 40;

/** Paintable cols × rows square lattice. Assignments are sparse, keyed by unordered vertex pair. */
export class PatternGrid {
  cols: number;
  rows: number;
  cellMm: number;
  private readonly assign = new Map<string, GridMark>();

  constructor(cols = 6, rows = 6, cellMm = 10) {
    this.cols = clampDim(cols);
    this.rows = clampDim(rows);
    this.cellMm = cellMm > 0 ? cellMm : 10;
  }

  /** Lattice vertex index for grid coordinate (i, j), 0 ≤ i ≤ cols, 0 ≤ j ≤ rows. */
  vid(i: number, j: number): number {
    return j * (this.cols + 1) + i;
  }

  /** Inverse of vid */
  ij(vid: number): [number, number] {
    const w = this.cols + 1;
    return [vid % w, Math.floor(vid / w)];
  }

  private key(a: number, b: number): string {
    return a < b ? `${a}:${b}` : `${b}:${a}`;
  }

  get(a: number, b: number): GridMark | undefined {
    return this.assign.get(this.key(a, b));
  }

  has(a: number, b: number): boolean {
    return this.assign.has(this.key(a, b));
  }

  /** Set (or, with `null`, clear) the assignment of the edge between two lattice vertices. */
  set(a: number, b: number, asg: GridMark | null): void {
    const k = this.key(a, b);
    if (asg == null) this.assign.delete(k);
    else this.assign.set(k, asg);
  }

  clear(): void {
    this.assign.clear();
  }

  get paintedCount(): number {
    return this.assign.size;
  }

  /** Outer perimeter sides, auto-assigned "B" in the build */
  isPerimeterSide(a: number, b: number): boolean {
    const [ai, aj] = this.ij(a);
    const [bi, bj] = this.ij(b);
    if (aj === bj) return aj === 0 || aj === this.rows; // horizontal side
    if (ai === bi) return ai === 0 || ai === this.cols; // vertical side
    return false;
  }

  /** Every clickable lattice edge: all H/V grid sides plus both per-cell diagonals. */
  candidates(): CandidateEdge[] {
    const out: CandidateEdge[] = [];
    for (let j = 0; j <= this.rows; j++)
      for (let i = 0; i < this.cols; i++)
        out.push({ a: this.vid(i, j), b: this.vid(i + 1, j), kind: "h" });
    for (let i = 0; i <= this.cols; i++)
      for (let j = 0; j < this.rows; j++)
        out.push({ a: this.vid(i, j), b: this.vid(i, j + 1), kind: "v" });
    for (let cj = 0; cj < this.rows; cj++)
      for (let ci = 0; ci < this.cols; ci++) {
        out.push({ a: this.vid(ci, cj + 1), b: this.vid(ci + 1, cj), kind: "d" }); // "\" TL–BR
        out.push({ a: this.vid(ci, cj), b: this.vid(ci + 1, cj + 1), kind: "a" }); // "/" BL–TR
      }
    return out;
  }
}

function clampDim(n: number): number {
  const r = Math.round(n);
  if (!Number.isFinite(r)) return 6;
  return Math.max(MIN_DIM, Math.min(MAX_DIM, r));
}

/** Compile the lattice to a flat triangulated FOLD draft in mm. Crossed diagonals get a centre vertex. */
export function gridToFold(grid: PatternGrid): FoldDraft {
  const { cols, rows, cellMm } = grid;
  const W = cols + 1;
  const vid = (i: number, j: number) => j * W + i;

  const vertices_coords: number[][] = [];
  for (let j = 0; j <= rows; j++)
    for (let i = 0; i <= cols; i++) vertices_coords.push([i * cellMm, j * cellMm]);

  const edges_vertices: [number, number][] = [];
  const edges_assignment: CreaseAssignment[] = [];
  const cutType: (string | null)[] = [];
  const guide: boolean[] = [];
  const seen = new Set<string>();
  const addEdge = (a: number, b: number, mark: GridMark, onRim = false): void => {
    const k = a < b ? `${a}:${b}` : `${b}:${a}`;
    if (seen.has(k)) return;
    seen.add(k);
    // A guide on the rim is still the rim.
    const asg: CreaseAssignment = mark === "G" ? (onRim ? "B" : "F") : mark;
    edges_vertices.push([a, b]);
    edges_assignment.push(asg);
    cutType.push(asg === "C" ? "seam" : null);
    guide.push(mark === "G" && !onRim);
  };

  // pass 1: axis-aligned sides, once each
  for (let j = 0; j <= rows; j++)
    for (let i = 0; i < cols; i++) {
      const a = vid(i, j);
      const b = vid(i + 1, j);
      const rim = j === 0 || j === rows;
      addEdge(a, b, grid.get(a, b) ?? (rim ? "B" : "F"), rim);
    }
  for (let i = 0; i <= cols; i++)
    for (let j = 0; j < rows; j++) {
      const a = vid(i, j);
      const b = vid(i, j + 1);
      const rim = i === 0 || i === cols;
      addEdge(a, b, grid.get(a, b) ?? (rim ? "B" : "F"), rim);
    }

  // pass 2: diagonals and triangulation per cell
  const faces_vertices: number[][] = [];
  for (let cj = 0; cj < rows; cj++)
    for (let ci = 0; ci < cols; ci++) {
      const BL = vid(ci, cj);
      const BR = vid(ci + 1, cj);
      const TL = vid(ci, cj + 1);
      const TR = vid(ci + 1, cj + 1);
      const mAsg = grid.get(TL, BR); // "\" main diagonal
      const aAsg = grid.get(BL, TR); // "/" anti-diagonal

      if (mAsg != null && aAsg != null) {
        const c = vertices_coords.length;
        vertices_coords.push([(ci + 0.5) * cellMm, (cj + 0.5) * cellMm]);
        addEdge(TL, c, mAsg);
        addEdge(c, BR, mAsg);
        addEdge(BL, c, aAsg);
        addEdge(c, TR, aAsg);
        faces_vertices.push([BL, BR, c], [BR, TR, c], [TR, TL, c], [TL, BL, c]);
      } else if (aAsg != null) {
        addEdge(BL, TR, aAsg);
        faces_vertices.push([BL, BR, TR], [BL, TR, TL]);
      } else {
        addEdge(TL, BR, mAsg ?? "F");
        faces_vertices.push([BL, BR, TL], [BR, TR, TL]);
      }
    }

  const counts: Record<CreaseAssignment, number> = { M: 0, V: 0, B: 0, C: 0, F: 0 };
  for (const a of edges_assignment) counts[a]++;

  return { vertices_coords, edges_vertices, edges_assignment, faces_vertices, cutType, guide, counts };
}

// ---- presets (foldable demos that also exercise both build paths) ----------

/** Accordion: interior verticals alternate M and V */
export function presetAccordion(grid: PatternGrid): void {
  grid.clear();
  for (let i = 1; i < grid.cols; i++) {
    const asg: CreaseAssignment = i % 2 === 1 ? "M" : "V";
    for (let j = 0; j < grid.rows; j++) grid.set(grid.vid(i, j), grid.vid(i, j + 1), asg);
  }
}

/** Square waterbomb tessellation: interior grid lines mountain, both diagonals valley. */
export function presetWaterbomb(grid: PatternGrid): void {
  grid.clear();
  for (let i = 1; i < grid.cols; i++)
    for (let j = 0; j < grid.rows; j++) grid.set(grid.vid(i, j), grid.vid(i, j + 1), "M");
  for (let j = 1; j < grid.rows; j++)
    for (let i = 0; i < grid.cols; i++) grid.set(grid.vid(i, j), grid.vid(i + 1, j), "M");
  for (let cj = 0; cj < grid.rows; cj++)
    for (let ci = 0; ci < grid.cols; ci++) {
      grid.set(grid.vid(ci, cj + 1), grid.vid(ci + 1, cj), "V"); // "\"
      grid.set(grid.vid(ci, cj), grid.vid(ci + 1, cj + 1), "V"); // "/"
    }
}

/** A vent slit demo: a row of central cut (C) edges flanked by valley folds. */
export function presetCutWindow(grid: PatternGrid): void {
  grid.clear();
  const jMid = Math.floor(grid.rows / 2);
  for (let i = 1; i < grid.cols - 1; i++) {
    grid.set(grid.vid(i, jMid), grid.vid(i + 1, jMid), "C");
  }
  // hinge the flap above and below the slit so it opens when folded
  for (let i = 1; i < grid.cols - 1; i++) {
    if (jMid - 1 >= 0) grid.set(grid.vid(i, jMid - 1), grid.vid(i + 1, jMid - 1), "V");
    if (jMid + 1 <= grid.rows) grid.set(grid.vid(i, jMid + 1), grid.vid(i + 1, jMid + 1), "V");
  }
}
