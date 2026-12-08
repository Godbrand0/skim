import { resolve } from "node:path";
import { defineConfig } from "vite";
import type { Connect, Plugin } from "vite";

/** /analytics serves analytics.html in dev and preview, matching the rewrite on the host (render.yaml). */
const cleanUrls = (): Plugin => {
  const rewrite: Connect.NextHandleFunction = (req, _res, next) => {
    if (req.url === "/analytics" || req.url?.startsWith("/analytics?")) req.url = req.url.replace("/analytics", "/analytics.html");
    next();
  };
  return {
    name: "skim-clean-urls",
    configureServer: (server) => void server.middlewares.use(rewrite),
    configurePreviewServer: (server) => void server.middlewares.use(rewrite),
  };
};

export default defineConfig({
  plugins: [cleanUrls()],
  // privy.tsx is the only React file (Privy sign-in); it is loaded on demand.
  esbuild: { jsx: "automatic" },
  build: {
    target: "es2022",
    sourcemap: false,
    rollupOptions: {
      input: {
        main: resolve(import.meta.dirname, "index.html"),
        docs: resolve(import.meta.dirname, "docs.html"),
        analytics: resolve(import.meta.dirname, "analytics.html"),
      },
    },
  },
});
