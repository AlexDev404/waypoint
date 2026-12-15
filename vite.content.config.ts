import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

// Content script: one self-contained classic script (no imports at runtime).
export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  build: {
    outDir: "dist",
    emptyOutDir: false,
    target: "chrome120",
    lib: {
      entry: fileURLToPath(new URL("./src/content/content.ts", import.meta.url)),
      formats: ["iife"],
      name: "WaypointContent",
      fileName: () => "content.js",
    },
  },
});
