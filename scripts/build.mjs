// Bundle the CLI and the script run by the local browser separately.
import { build } from "esbuild";

await build({
  entryPoints: ["src/main.ts"],
  outdir: "dist",
  bundle: true,
  // Keep the renderer and proxy client lazy for commands that do not use them.
  splitting: true,
  format: "esm",
  platform: "node",
  target: "node22",
  minify: true,
  // commander is CommonJS and requires Node built-ins, which ESM output can only do through require.
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
  logLevel: "warning",
});

await build({
  entryPoints: ["src/render-driver.ts"],
  outfile: "dist/driver.js",
  bundle: true,
  format: "esm",
  platform: "browser",
  minify: true,
});
