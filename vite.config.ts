import { defineConfig } from "vite";

// Relative base so the site works at https://<user>.github.io/<repo>/
// The build goes to /docs so GitHub Pages can serve it from the main branch.
export default defineConfig({
  base: "./",
  build: { outDir: "docs", emptyOutDir: true, target: "es2022", chunkSizeWarningLimit: 4000 },
});
