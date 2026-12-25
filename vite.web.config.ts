import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Workspace web pages are served under /web and may be exposed behind a
// reverse-proxy path prefix. Relative asset URLs preserve that prefix.
export default defineConfig({
  root: resolve(__dirname, "src/ui/web"),
  plugins: [react()],
  base: "./",
  build: {
    outDir: resolve(__dirname, "dist/web"),
    emptyOutDir: true,
    rollupOptions: {
      output: {
        entryFileNames: "assets/[name]-[hash].js",
        chunkFileNames: "assets/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash][extname]",
      },
    },
  },
});
