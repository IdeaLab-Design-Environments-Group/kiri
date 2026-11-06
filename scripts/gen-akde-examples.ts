/**
 * Regenerates the AKDE hex and decagon presets: FoldNet as FKLD plus a foldedForm goal from pyramidGoal.
 * The hex uses a 3.5 mm sheet, at 1 mm its apex hole is below the sim contact thickness (issue #67).
 * Run: npx vite-node scripts/gen-akde-examples.ts
 */
import { writeFileSync } from "node:fs";
import { computeState } from "@kirigami/model/geometry.js";
import { foldNetToFkld } from "@kirigami/model/fkld-bridge.js";
import { buildFoldNet } from "../src/sim/foldnet.js";
import { pyramidGoal } from "../src/sim/build.js";

const PRESETS = [
  {
    file: "akde-hex.fkld",
    N: 6,
    T: 3.5,
    title: "AKDE hex kirigami (N=6, L=100mm, H=100mm, T=3.5mm, DETC edge molecules) — guided fold",
  },
  {
    file: "akde-decagon-pyramid.fkld",
    N: 10,
    T: 1,
    title: "AKDE decagon kirigami (N=10, L=100mm, H=100mm, T=1mm, DETC edge molecules) — guided fold",
  },
];

for (const { file, N, T, title } of PRESETS) {
  const state = computeState({ edgeCount: N, edgeLength: 100, totalCurvature: 100, materialThickness: T });
  const net = buildFoldNet(state);
  const inv = 1 / net.meta.scale;
  const fkld = foldNetToFkld(net, state);
  fkld.file_frames = [
    {
      frame_classes: ["foldedForm"],
      frame_attributes: ["3D"],
      frame_inherit: true,
      frame_parent: 0,
      vertices_coords: pyramidGoal(net).map((p) => [p.x * inv, p.y * inv, p.z * inv]),
    },
  ];
  fkld["fkld:vertices_driven"] = net.vertices.map(() => 1);
  fkld.frame_title = title;
  writeFileSync(new URL(`../public/examples/${file}`, import.meta.url), JSON.stringify(fkld));
  console.log(`wrote ${file}: ${net.vertices.length} vertices, ${net.edges.length} edges`);
}
