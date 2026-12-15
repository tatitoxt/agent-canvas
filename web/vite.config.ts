import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  define: {
    __APP_VERSION__: JSON.stringify(process.env.SIURANA_APP_VERSION ?? process.env.npm_package_version ?? "dev"),
  },
  build: {
    // Needed to re-link lazy chunk stylesheets after a transient preload failure.
    manifest: "lazy-manifest.json",
    rollupOptions: {
      output: {
        // React's runtime changes far less often than the canvas. Keeping it
        // in a stable shared chunk avoids invalidating the browser cache when
        // app code changes and keeps the entry chunk below Vite's warning
        // threshold without delaying any code required for the initial view.
        manualChunks(id) {
          const normalized = id.replaceAll("\\", "/");
          if (/\/node_modules\/(?:react|react-dom|scheduler)\//.test(normalized)) {
            return "react-runtime";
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
