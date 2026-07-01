import { defineConfig } from "vite";
import { resolve } from "node:path";

// relative base so the build works under any path, override with VITE_BASE
// AKDE pipeline is under kirigami/ via @kirigami, FKLD comes from @dayangac/fkld
export default defineConfig({
  base: process.env.VITE_BASE ?? "./",
  resolve: {
    alias: {
      "@kirigami": resolve(__dirname, "kirigami"),
    },
  },
  server: { open: true },
  build: { outDir: "dist", emptyOutDir: true },
});
