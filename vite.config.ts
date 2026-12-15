import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";
import { manifestKey } from "./scripts/manifest-key.mjs";

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// Extension pages + background service worker. The content script is built
// separately (vite.content.config.ts) because it must be a single classic script.
export default defineConfig({
  // manifestKey: pins the extension ID by putting dist.pem's public key in the manifest.
  plugins: [react(), tailwindcss(), manifestKey({ root: r(".") })],
  resolve: { alias: { "@": r("./src") } },
  base: "",
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "chrome120",
    modulePreload: false,
    rollupOptions: {
      input: {
        sidepanel: r("./sidepanel.html"),
        options: r("./options.html"),
        "service-worker": r("./src/background/service-worker.ts"),
      },
      output: {
        entryFileNames: (chunk) =>
          chunk.name === "service-worker" ? "service-worker.js" : "assets/[name]-[hash].js",
      },
    },
  },
});
