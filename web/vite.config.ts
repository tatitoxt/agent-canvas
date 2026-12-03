import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    rollupOptions: {
      output: {
        // Framework and canvas runtimes change far less often than app code.
        // Stable shared chunks avoid invalidating their browser caches on
        // routine UI edits and keep the application entry smaller without
        // delaying code required to render the initial canvas.
        manualChunks(id) {
          const normalized = id.replaceAll("\\", "/");
          if (/\/node_modules\/(?:react|react-dom|scheduler)\//.test(normalized)) {
            return "react-runtime";
          }
          if (/\/node_modules\/@xyflow\/(?:react|system)\//.test(normalized)) {
            return "canvas-flow";
          }
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/api": "http://127.0.0.1:4242",
      "/ws": { target: "ws://127.0.0.1:4242", ws: true },
    },
  },
});
