// Bundles src/layout/index.ts into dist/layout.js, the browser module `excalidraw mermaid` and
// `excalidraw check` load next to dist/renderer.js. Pele lays diagrams out with code per diagram type
// that it imports on first use; without code splitting, esbuild keeps that code in this one file,
// which the browser only fetches for those commands.
import { build } from "esbuild";

await build({
  entryPoints: ["src/layout/index.ts"],
  outfile: "dist/layout.js",
  bundle: true,
  format: "esm",
  platform: "browser",
  target: ["chrome110", "firefox115"],
  minify: true,
  legalComments: "none",
  define: { "process.env.NODE_ENV": '"production"' },
  conditions: ["production"],
  logLevel: "warning",
});
