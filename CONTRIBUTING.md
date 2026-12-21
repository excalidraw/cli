# Contributing

You need Node.js 22.18+ or 24+ and pnpm. The tests are TypeScript files run directly by Node's built-in test runner, which relies on type stripping from those versions. The published CLI still supports Node.js 22.

```bash
pnpm install
pnpm run build       # typecheck src/, then bundle it into dist/
pnpm run typecheck   # typecheck src/ and test/
```

esbuild bundles the Node CLI into `dist/main.js` and lazy chunks. The published package has no runtime dependencies. Keep libraries in `devDependencies`. Only the README banner generator uses Playwright.

The build also turns the prebuilt browser bundle from `@excalidraw/utils` into `dist/renderer.js` (see `scripts/build-renderer.mjs`), so users don't install the whole package. Its inlined fonts become files in `dist/fonts/` that the browser requests only when a scene needs them, and the font-subsetting WebAssembly, which only SVG export uses, becomes base64 text in `dist/wasm/`, loaded only for SVGs. Xiaolai, the 13 MB CJK font, doesn't ship: `dist/fonts/remote.json` lists its files, which the CLI downloads from CDN mirrors on first use, checks against their sha256, and caches. `scripts/fonts.json` identifies each font by sha256 and gives its path in the `@excalidraw/excalidraw` release the mirrors serve.

`excalidraw mermaid` runs in the same browser page as the renderer, from `dist/layout.js` (see `scripts/build-layout.mjs`), which the browser loads only for Mermaid conversions and layout checks. Its code is in `src/layout/` and lays diagrams out as the Excalidraw+ MCP does: Pele lays the diagram out, `@excalidraw/mermaid-to-excalidraw` reads it from Pele's SVG, and the layout passes re-route and color it before `@excalidraw/element` converts it. `src/layout/` is browser code, typechecked with `tsconfig.layout.json`, which resolves packages as a bundler does. Pele and the editor measure text with the canvas, so the page loads the labels' fonts and lays the diagram out again before returning it.

The CLI launches a browser with a private profile and a temporary loopback server. `src/render-driver.ts` runs in the browser and receives one JSON job at a time. `src/render-session.ts` allows only known assets and checks the session path, host, driver header and result origin. The page can connect only to its own server or load embedded data. SVG sessions allow JavaScript code generation for the font subsetter. Keep scene data out of executable scripts.

The build also writes `dist/reference.json`, every command's usage, arguments, options, examples and notes (see `src/reference.ts`). The [CLI docs](https://plus.excalidraw.com/docs/cli) are generated from the published package's copy and from the guides in `docs/`, which the package ships, so a release updates them: keep the guides' file names stable, and write each help line as one complete example or note. Keep the README short, and put the details in `docs/`.

## Standalone executable

Install Bun 1.5.0 or set `BUN_EXECUTABLE` to its path. Run `pnpm run build:native` to build the Node package, compile the CLI for the host with `bun compile --trim` and pack `native/excalidraw-<platform>-<arch>.tgz`. The archive contains the executable, manifest and license. The compiler embeds the same renderer, layout, fonts and WebAssembly as the Node build. The Commander patch removes a redundant import of the global `process` object that keeps unused runtime code in the binary. Recheck the archive size when changing Commander or Bun.

To exercise the binary locally, run `EXCALIDRAW_TEST_BINARY="$PWD/native/package/excalidraw" node --test test/integration.test.ts test/render-validation.test.ts test/features.test.ts test/oauth.test.ts test/mcp.test.ts test/render.test.ts`. Tests that modify a copied JavaScript installation still use that copy.

## Renderer updates

To update the renderer, bump its pinned version in `devDependencies`, run `node scripts/update-fonts.mjs @excalidraw/excalidraw@<version>` with a release that ships the same fonts, and rebuild. The build fails if the bundle's layout changed. The README's CJK fonts section names that release too.

## Tests

```bash
pnpm run test
```

This builds the package, typechecks the tests, and runs the offline suite against `dist/main.js` with a mock API. It needs no credentials.

### Rendering

```bash
pnpm run test:render
EXCALIDRAW_BROWSER_PATH=/path/to/chromium pnpm run test:render   # if no browser is found
```

These render local fixtures and scenes from a mock API with an installed Chrome, Chromium or Edge, then check PNG dimensions and pixels. Run them once more with `EXCALIDRAW_BROWSER_PATH=/path/to/firefox` when you touch the renderer, since Firefox is the fallback. A snap-packaged Firefox can't read the profile the CLI writes to `/tmp`; point `TMPDIR` at a folder the snap can reach, such as `~/snap/firefox/common/tmp`. Font downloads go to a local mock mirror with a temporary cache, so the tests never use the network or your font cache.

`pnpm run bench` (after a build) times complete commands and reports package and install sizes; add `--install` to measure a real install with dependencies.

### Live API

```bash
EXCALIDRAW_API_URL="https://api.excalidraw.com" \
EXCALIDRAW_API_KEY="your_api_key" \
pnpm run test:e2e
```

The e2e suite runs real commands against a live workspace and deletes the resources it creates. It is skipped unless both variables are set. Invite and log commands need admin rights, so use a workspace key with full permissions or a personal key that belongs to an admin. Set `EXCALIDRAW_E2E_DEBUG=1` to print a summary of each response.

## CI

The native workflow builds and tests the packed executable on Linux x64, Linux arm64 and macOS arm64. Linux x64 also runs the Chrome rendering suite.

Every pull request runs the offline, rendering (with Chrome) and live API tests on Node 22. The live API tests use the test workspace key from the `EXCALIDRAW_E2E_API_KEY` secret, and `EXCALIDRAW_API_URL` from a repository variable if set. Pull requests from forks don't get the key, so their live API tests skip; a maintainer can push a fork's changes to a branch here to run them.

## Pull requests

Write the notes as [.github/PULL_REQUEST_GUIDE.md](.github/PULL_REQUEST_GUIDE.md) describes: short bullets about what changes for users, screenshots of anything visible, and test results.

## Releasing

Bump `version` in `package.json` on `master`, then push `master` to the `release` branch:

```bash
git push origin master:release
```

The release workflow runs the build and the offline and rendering tests, publishes the version to npm, tags it `v<version>`, and attaches the tested native archives to the GitHub release with generated notes. Prerelease versions such as `0.2.0-beta.1` are published under the `next` tag instead of `latest`. If the version is already on npm, the workflow does nothing.

npm publishing uses [trusted publishing](https://docs.npmjs.com/trusted-publishers): on npmjs.com, the `@excalidraw/cli` package settings list this repository and the `release.yml` workflow. Before the first release, while the package doesn't exist on npm yet, add an npm token with publish access to `@excalidraw` as the `NPM_TOKEN` repository secret, then delete it once trusted publishing is set up. Packages get a provenance attestation once this repository is public.
