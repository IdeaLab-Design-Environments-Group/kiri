/**
 * Regenerates the AKDE decagon preset: FoldNet as FKLD plus a foldedForm goal from pyramidGoal.
 * akde-hex.fkld is not regenerated, its fold doesn't settle (issue #14).
 * Run: npx vite-node scripts/gen-akde-examples.ts
 */
import { writeFileSync } from "node:fs";
import { computeState } from "@kirigami/model/geometry.js";
import { foldNetToFkld } from "@kirigami/model/fkld-bridge.js";
import { buildFoldNet } from "../src/sim/foldnet.js";
import { pyramidGoal } from "../src/sim/build.js";

const PRESETS = [
  {
    file: "akde-decagon-pyramid.fkld",
    N: 10,
    title: "AKDE decagon kirigami (N=10, L=100mm, H=100mm, T=1mm, DETC edge molecules) — guided fold",
  },
];

for (const { file, N, title } of PRESETS) {
  const state = computeState({ edgeCount: N, edgeLength: 100, totalCurvature: 100, materialThickness: 1 });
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
