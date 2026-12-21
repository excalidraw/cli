// Compile the original modules so Bun can see the APIs they use. The browser assets are
// already built by pnpm run build. Their paths match the URLs in fonts.ts and render-session.ts.
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

const bun = process.env.BUN_EXECUTABLE || "bun";
const version = execFileSync(bun, ["--version"], { encoding: "utf8" }).trim();
if (version !== "1.5.0") {
  throw new Error(`The native build uses Bun 1.5.0. Found ${version} at ${bun}. Set BUN_EXECUTABLE to select the compiler.`);
}
const pkg = JSON.parse(await readFile("package.json", "utf8"));
const target = `${process.platform}-${process.arch}`;
const executable = process.platform === "win32" ? "excalidraw.exe" : "excalidraw";
const dir = "native/package";
const binary = join(dir, executable);
await mkdir(dir, { recursive: true });

execFileSync(bun, [
  "compile", "src/main.ts", "--trim", "--disallow-code-generation-from-strings=strict",
  "--no-compile-function-source", "--sourcemap=external", "--define", "EXCALIDRAW_NATIVE=true",
  ...["package.json", "dist/driver.js", "dist/renderer.js", "dist/layout.js", "dist/fonts", "dist/wasm"]
    .flatMap((asset) => ["--asset", asset]),
  "--outfile", binary,
], { stdio: "inherit" });

// Point npm directly at the executable. No postinstall download or JS launcher on the hot path.
const manifest = {
  name: pkg.name,
  version: pkg.version,
  license: pkg.license,
  repository: pkg.repository,
  private: true,
  os: [process.platform],
  cpu: [process.arch],
  ...(process.platform === "linux" && { libc: [process.report.getReport().header.glibcVersionRuntime ? "glibc" : "musl"] }),
  bin: { excalidraw: executable },
  files: [executable],
};
await writeFile(join(dir, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
await copyFile("LICENSE", join(dir, "LICENSE"));
const [pack] = JSON.parse(execFileSync("npm", ["pack", "--ignore-scripts", "--json"], { cwd: dir, encoding: "utf8" }));
const archive = `native/excalidraw-${target}.tgz`;
await rename(join(dir, pack.filename), archive);
console.log(`${archive} (${(pack.size / 1e6).toFixed(2)} MB)`);
