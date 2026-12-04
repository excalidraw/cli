import { mkdir } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import chalk from "chalk";
import { Command, Option } from "commander";
import { apiPath, getClient } from "../client.js";
import { getOutputOptions } from "../config.js";
import { readJsonFile, readTextFile, STDIO_PATH, writeOutputFile } from "../io.js";
import { emitOutput } from "../output.js";
import { CheckOptionsSchema, DiagramOptionsSchema, MermaidOptionsSchema, RenderOptionsSchema, parseOptions } from "../schemas.js";
import { DiagramSpecSchema } from "../diagram-spec.js";

import type { RenderedImage, RenderFormat } from "../render.js";
import type { ImageOptions, RenderOptions } from "../schemas.js";

const MIME_TYPES = {
  png: "image/png",
  svg: "image/svg+xml",
  excalidraw: "application/vnd.excalidraw+json",
} as const;

// The most important notes. The rest are in docs/rendering.md and docs/mermaid.md.
const FORMAT_NOTE = `  The format follows the --out extension, .png or .svg, unless --format is set. SVGs embed their fonts and have no size limit.`;

const FRAMES_NOTE = `  --all-frames writes each frame to the --out directory as its own file, numbered in presentation order, such as 01-intro.png.`;

const STDOUT_NOTE = `  With --out -, stdout gets only the image, without the JSON summary. Errors and retry notices go to stderr.`;

const RENDERING_DOCS = `  Fonts, proxies, browsers and size limits: https://plus.excalidraw.com/docs/cli/rendering`;

function withBrowserOptions(command: Command) {
  return command
    .addOption(
      new Option(
        "--browser-path <path>",
        "path to Chrome, Chromium, Edge, or Firefox; a binary named firefox is driven as Firefox",
      ).env(
        "EXCALIDRAW_BROWSER_PATH",
      ),
    )
    .addOption(
      new Option("--fonts-url <urls>", "comma-separated mirror URLs or local folders for CJK fonts, or none").env(
        "EXCALIDRAW_FONTS_URL",
      ),
    )
    .option("--timeout <ms>", "browser startup and render deadline; default 30000 ms");
}

function withImageOptions(command: Command) {
  return command
    .option("--padding <pixels>", "padding in scene pixels; ignored for frames; default 20")
    .option("--scale <number>", "resolution multiplier, up to 16; default 1")
    .option("--max-width <pixels>", "maximum PNG width, up to 16384; default 16384")
    .option("--max-height <pixels>", "maximum PNG height, up to 16384; default 16384")
    .option("--theme <theme>", "light or dark; defaults to the scene's export preference")
    .option("--transparent", "export with a transparent background");
}

function withRenderOptions(command: Command) {
  return withBrowserOptions(
    withImageOptions(
      command
        .requiredOption(
          "--out <file>",
          "write the image to a file (overwrites), - for stdout, or a directory with --all-frames",
        )
        .option("--format <format>", "png or svg (or excalidraw, for render); defaults to the --out extension, else png")
        .option("--frame-id <id>", "render just this frame, clipped to its bounds")
        .option("--all-frames", "render each frame to its own file in the --out directory"),
    ),
  );
}

/** The format --format names, else the one the --out extension names, else `fallback`. */
function outputFormat<F extends string>(out: string, format: F | undefined, known: readonly F[], fallback: F) {
  const extension = extname(out).slice(1).toLowerCase();
  const implied = known.find((candidate) => candidate === extension);
  if (format && implied && format !== implied) {
    throw new Error(`--format ${format} doesn't match --out ${out}.`);
  }
  return format ?? implied ?? fallback;
}

function checkStdout(out: string, format: string) {
  if (out === STDIO_PATH && format === "png" && process.stdout.isTTY) {
    throw new Error("--out - writes binary PNG to standard output; pipe it into another command or redirect it to a file.");
  }
}

/** The render options, with the format to write; `scene` allows excalidraw, the converted scene. */
function parseRenderOptions(options: unknown, { scene = false } = {}) {
  const parsed = parseOptions(RenderOptionsSchema, options);
  if (parsed.format === "excalidraw" && !scene) {
    throw new Error("--format: use png or svg. To save a workspace scene, use \"excalidraw scenes content get\".");
  }
  const extension = extname(parsed.out).slice(1).toLowerCase();
  // A directory such as "slides.svg/" names no format; only --format does.
  const format = parsed.allFrames
    ? (parsed.format ?? "png")
    : outputFormat<RenderFormat | "excalidraw">(
        parsed.out,
        parsed.format ?? (scene && extension === "json" ? "excalidraw" : undefined),
        scene ? ["png", "svg", "excalidraw"] : ["png", "svg"],
        "png",
      );
  checkStdout(parsed.out, format);
  return { ...parsed, format };
}

/** Prints what was done differently than a file's element skeletons asked, to stderr. */
function warnAll(warnings: readonly { message: string }[]) {
  for (const { message } of warnings) {
    warn(message);
  }
}

function warn(warning: string | undefined) {
  if (warning) {
    process.stderr.write(`${chalk.yellow(warning)}\n`);
  }
}

/** A file name for the frame: its position, then its name, or its ID for frames without one. */
function frameFileName(image: RenderedImage, index: number, count: number, format: RenderFormat) {
  const number = String(index + 1).padStart(Math.max(2, String(count).length), "0");
  const name = typeof image.frame?.name === "string" ? image.frame.name : "";
  const slug = (name || image.frame?.id || "frame")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  return `${number}${slug ? `-${slug}` : ""}.${format}`;
}

/** Writes the image or images, then prints a JSON summary unless the image itself went to stdout. */
async function renderToOutput(
  command: Command,
  scene: unknown,
  options: Omit<RenderOptions, "format"> & { format: RenderFormat },
  summary: Record<string, unknown> = {},
) {
  const { renderScene } = await import("../render.js");
  const mimeType = MIME_TYPES[options.format];

  if (options.allFrames) {
    const directory = resolve(options.out);
    // Each frame is written as soon as it's drawn, so a large deck never sits in memory. The
    // directory is made then too, after the scene and its frames passed validation.
    const frames: Record<string, unknown>[] = [];
    const warnings = new Set<string>();
    const { warning, warnings: skeletonWarnings } = await renderScene(scene, options, async (image, index, count) => {
      if (image.warning) {
        warnings.add(image.warning);
      }
      if (index === 0) {
        await mkdir(directory, { recursive: true });
      }
      const path = join(directory, frameFileName(image, index, count, options.format));
      await writeOutputFile(path, image.data);
      frames.push({
        frameId: image.frame?.id ?? null,
        name: typeof image.frame?.name === "string" ? image.frame.name : null,
        path,
        width: image.width,
        height: image.height,
      });
    });
    warnAll(skeletonWarnings);
    warnings.forEach(warn);
    warn(warning);
    emitOutput(command, { ...summary, mimeType, frames });
    return;
  }

  let rendered: RenderedImage | undefined;
  const { warning, warnings } = await renderScene(scene, options, async (image) => {
    rendered = image;
  });
  const image = rendered!;
  warnAll(warnings);
  warn(image.warning);
  warn(warning);
  await writeOutputFile(options.out, image.data);
  if (options.out !== STDIO_PATH) {
    emitOutput(command, {
      ...summary,
      path: resolve(options.out),
      mimeType,
      width: image.width,
      height: image.height,
      frameId: options.frameId ?? null,
    });
  }
}

export function registerRenderCommand(program: Command) {
  withRenderOptions(program.command("render"))
    .summary("Render a local Excalidraw file as PNG or SVG")
    .description(
      "Render a scene locally with an installed browser. No account or API key is required.",
    )
    .argument("<file>", "Excalidraw scene JSON file, or - to read stdin")
    .addHelpText(
      "after",
      `
EXAMPLES
  $ excalidraw render drawing.excalidraw --out drawing.png
  $ excalidraw render drawing.excalidraw --out drawing.svg
  $ excalidraw render drawing.excalidraw --frame-id frame_123 --out frame.png
  $ excalidraw render deck.excalidraw --all-frames --out slides/
  $ cat drawing.excalidraw | excalidraw render - --out drawing.png
  $ node generate-scene.js | excalidraw render - --out - > drawing.png
  $ excalidraw render skeletons.json --out drawing.excalidraw

NOTES
  Uses an installed Chrome, Chromium, Edge or Firefox. Nothing is uploaded.
  Elements can be skeletons, as the Excalidraw+ MCP takes them: shapes with a label, arrows with start and end. They're converted first; an .excalidraw or .json --out writes the converted scene.
${FORMAT_NOTE}
${FRAMES_NOTE}
${STDOUT_NOTE}
${RENDERING_DOCS}
`,
    )
    .action(async (file: string, options, command: Command) => {
      const parsed = parseRenderOptions(options, { scene: true });
      getOutputOptions(command.optsWithGlobals());
      const scene = await readJsonFile(file);
      if (parsed.format === "excalidraw") {
        await convertToOutput(command, scene, parsed);
        return;
      }
      await renderToOutput(command, scene, { ...parsed, format: parsed.format });
    });
}

/** Writes the scene with its element skeletons converted, as `render --out scene.excalidraw` does. */
async function convertToOutput(command: Command, input: unknown, options: RenderOptions) {
  const { convertScene, hasSkeletons } = await import("../render.js");
  let scene = input;
  if (hasSkeletons(input)) {
    const { result, warning } = await convertScene(input, options);
    warnAll(result.warnings);
    warn(warning);
    scene = result.scene;
  }
  const filled = { type: "excalidraw", version: 2, source: "https://github.com/excalidraw/cli", ...(scene as object) };
  await writeOutputFile(options.out, filled);
  if (options.out !== STDIO_PATH) {
    const elements = (filled as { elements?: unknown[] }).elements?.length ?? 0;
    emitOutput(command, { path: resolve(options.out), mimeType: MIME_TYPES.excalidraw, elements });
  }
}

export function registerSceneRenderCommand(scenes: Command) {
  withRenderOptions(scenes.command("render"))
    .summary("Render a workspace scene as a local PNG or SVG")
    .description(
      "Fetch scene content through the public API, then render it locally with an installed browser.",
    )
    .argument("<sceneId>", "scene ID to render")
    .addHelpText(
      "after",
      `
EXAMPLES
  $ excalidraw scenes render <sceneId> --out scene.png
  $ excalidraw scenes render <sceneId> --out scene.svg --theme dark
  $ excalidraw scenes render <sceneId> --frame-id <frameId> --out frame.png
  $ excalidraw scenes render <sceneId> --all-frames --out slides/
  $ excalidraw scenes render <sceneId> --out - > scene.png

NOTES
  Needs an API key that can read the scene, and an installed Chrome, Chromium, Edge or Firefox. The key never reaches the browser.
${FORMAT_NOTE}
${FRAMES_NOTE}
${STDOUT_NOTE}
${RENDERING_DOCS}
`,
    )
    .action(async (sceneId: string, options, command: Command) => {
      const parsed = parseRenderOptions(options);
      if (parsed.format === "excalidraw") {
        throw new Error("--format: use png or svg.");
      }
      const scene = await getClient(command).request(
        "GET",
        apiPath`/scenes/${sceneId}/content`,
        { raw: false },
      );
      await renderToOutput(command, scene, { ...parsed, format: parsed.format }, { sceneId });
    });
}

export function registerMermaidCommand(program: Command) {
  withBrowserOptions(
    withImageOptions(
      program
        .command("mermaid")
        .summary("Convert a Mermaid diagram into an Excalidraw scene, PNG or SVG")
        .description(
          "Convert a Mermaid definition into editable Excalidraw elements, laid out as Excalidraw+'s MCP does it, and save it as a scene file or render it. Runs locally with an installed browser; no account or API key is required.",
        )
        .argument("<file>", "Mermaid definition file, or - to read stdin")
        .requiredOption("--out <file>", "write the result to a file (overwrites), or - for stdout")
        .option("--format <format>", "excalidraw, png, or svg; defaults to the --out extension, else excalidraw")
        .option("--style <style>", "excalidraw (hand-drawn, the default) or clean (smooth strokes, straight arrows, Nunito text)")
        .option("--colors <colors>", "auto colors nodes by meaning (the default); none keeps Mermaid's own colors")
        .option("--title <text>", "title drawn above the diagram; defaults to the definition's own title")
        .option("--node-spacing <pixels>", "flowcharts: gap between nodes of a rank, 20 to 300; default 60")
        .option("--rank-spacing <pixels>", "flowcharts: gap between ranks, 20 to 400; default 72")
        // Elbow arrows used to be opt-in; --elbow keeps working for scripts that pass it
        .addOption(new Option("--elbow").hideHelp())
        .option("--no-elbow", "draw flowchart edges and state transitions as straight or curved arrows, not elbow arrows")
        .option("--font-size <pixels>", "font size of the diagram's text; default 20"),
    ),
  )
    .addHelpText(
      "after",
      `
EXAMPLES
  $ excalidraw mermaid flow.mmd --out flow.excalidraw
  $ excalidraw mermaid flow.mmd --out flow.png --scale 2
  $ excalidraw mermaid flow.mmd --out flow.svg --style clean --title "Checkout"
  $ echo "graph LR; A-->B" | excalidraw mermaid - --out - > flow.excalidraw
  $ excalidraw mermaid flow.mmd --out flow.excalidraw && excalidraw scenes create --name "Flow" --collection-id <collectionId> --file flow.excalidraw

NOTES
  Flowcharts (including swimlane-beta), sequence, class, ER and state diagrams, mind maps, Gantt charts, quadrant charts and timelines become editable shapes. Other types, such as pie charts, become one image.
  Flowchart edges are elbow arrows bound to their shapes, routed to cross and overlap less, and stay orthogonal when a shape is moved. Nodes are colored by meaning: decisions, databases, start and end, or classes such as A:::database.
  The format follows the --out extension (.excalidraw, .json, .png, .svg) unless --format is set. Other extensions get an Excalidraw scene.
  Uses an installed Chrome, Chromium, Edge or Firefox, also for scenes: it measures the text so shapes fit their labels.
  With --out -, stdout gets only the scene, PNG or SVG, without the JSON summary. A syntax error names the line to fix.
  More: https://plus.excalidraw.com/docs/cli/mermaid
`,
    )
    .action(async (file: string, options, command: Command) => {
      const parsed = parseOptions(MermaidOptionsSchema, options);
      getOutputOptions(command.optsWithGlobals());
      const format = diagramFormat(parsed);
      const definition = await readTextFile(file);
      if (definition.trim() === "") {
        throw new Error("The Mermaid definition is empty.");
      }
      await writeDiagram(command, definition, parsed, format);
    });
}

/** The format --format names, else the one the --out extension names (.json too), else excalidraw. */
function diagramFormat(options: { out: string; format?: "excalidraw" | RenderFormat }) {
  const extension = extname(options.out).slice(1).toLowerCase();
  const format = outputFormat(
    options.out,
    options.format ?? (extension === "json" ? "excalidraw" : undefined),
    ["excalidraw", "png", "svg"] as const,
    "excalidraw",
  );
  checkStdout(options.out, format);
  return format;
}

/** Lays a Mermaid definition or a diagram spec out, and writes it as a scene or an image. */
async function writeDiagram(
  command: Command,
  input: Parameters<typeof import("../render.js").convertMermaid>[0],
  options: Parameters<typeof import("../render.js").convertMermaid>[1] & ImageOptions,
  format: "excalidraw" | RenderFormat,
) {
  const { convertMermaid } = await import("../render.js");
  const { result, warning } = await convertMermaid(
    input,
    options,
    format === "excalidraw" ? undefined : { format, options },
  );
  result.warnings.forEach(warn);
  warn(result.image?.warning);
  warn(warning);

  const summary = { path: resolve(options.out), mimeType: MIME_TYPES[format] };
  if (result.image) {
    await writeOutputFile(options.out, result.image.data);
    if (options.out !== STDIO_PATH) {
      emitOutput(command, { ...summary, width: result.image.width, height: result.image.height });
    }
    return;
  }
  await writeOutputFile(options.out, result.scene);
  if (options.out !== STDIO_PATH) {
    emitOutput(command, { ...summary, elements: result.scene.elements.length, layoutIssues: result.layoutIssues });
  }
}

export function registerDiagramCommand(program: Command) {
  withBrowserOptions(
    withImageOptions(
      program
        .command("diagram")
        .summary("Lay out a diagram spec (nodes, groups and edges) as an Excalidraw scene, PNG or SVG")
        .description(
          "Lay out a diagram described as JSON nodes, groups and edges, as the Excalidraw+ MCP's create_diagram does, and save it as a scene file or render it. Nodes are sized and placed for you; their kind sets their shape and color. Runs locally with an installed browser; no account or API key is required.",
        )
        .argument("<file>", "diagram spec JSON file, or - to read stdin")
        .requiredOption("--out <file>", "write the result to a file (overwrites), or - for stdout")
        .option("--format <format>", "excalidraw, png, or svg; defaults to the --out extension, else excalidraw")
        .option("--style <style>", "excalidraw (hand-drawn) or clean; overrides the spec's style")
        .option("--title <text>", "title drawn above the diagram; overrides the spec's title"),
    ),
  )
    .addHelpText(
      "after",
      `
EXAMPLES
  $ excalidraw diagram architecture.json --out architecture.excalidraw
  $ excalidraw diagram architecture.json --out architecture.svg --style clean
  $ echo '{"nodes":[{"id":"a","label":"Client"},{"id":"b","label":"API","kind":"service"}],"edges":[{"from":"a","to":"b"}]}' | excalidraw diagram - --out - > flow.excalidraw

NOTES
  The spec has nodes ({id, label, kind, group}), edges ({from, to, label, kind, startArrowhead, endArrowhead}), and optionally groups ({id, label}), title, direction (DOWN or RIGHT), style, nodeSpacing and layerSpacing.
  Node kinds: default, service, database, queue, client, external, warning, decision, terminal, note. Edge kinds color arrows by outcome: success, failure, warning, info.
  Uses an installed Chrome, Chromium, Edge or Firefox, also for scenes: it measures the text so shapes fit their labels.
  More: https://plus.excalidraw.com/docs/cli/mermaid#diagram-specs
`,
    )
    .action(async (file: string, options, command: Command) => {
      const parsed = parseOptions(DiagramOptionsSchema, options);
      getOutputOptions(command.optsWithGlobals());
      const format = diagramFormat(parsed);
      const spec = parseDiagramSpec(await readJsonFile(file), file);
      await writeDiagram(command, { spec }, parsed, format);
    });
}

/** The spec, or an error that lists what's wrong with it, before a browser starts. */
function parseDiagramSpec(input: unknown, file: string) {
  const result = DiagramSpecSchema.safeParse(input);
  if (result.success) {
    return result.data;
  }
  const issues = result.error.issues.slice(0, 10).map((issue) => {
    const path = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
    return `  - ${path}${issue.message}`;
  });
  throw new Error([`${file === STDIO_PATH ? "stdin" : file} is not a valid diagram spec:`, ...issues].join("\n"));
}

export function registerCheckCommand(program: Command) {
  withBrowserOptions(
    program
      .command("check")
      .summary("Find layout problems in a local Excalidraw file")
      .description(
        "Check a scene's layout as the Excalidraw+ MCP does after every write: text that doesn't fit its shape, arrows through shapes or on top of each other, overlapping labels and shapes, and more. Each issue names its elements and how to fix it. Runs locally with an installed browser; no account or API key is required.",
      )
      .argument("<file>", "Excalidraw scene JSON file, or - to read stdin")
      .option("--frame-id <id>", "check only this frame and what's in it")
      .option("--element-ids <ids>", "comma-separated IDs: report only issues that involve these elements")
      .option("--max-issues <n>", "most issues to list, 1 to 1000; default 30")
      .option("--strict", "exit with status 1 when there are warnings, not only errors"),
  )
    .addHelpText(
      "after",
      `
EXAMPLES
  $ excalidraw check drawing.excalidraw
  $ excalidraw check deck.excalidraw --frame-id <frameId>
  $ excalidraw scenes content get <sceneId> --out - | excalidraw check -
  $ excalidraw mermaid flow.mmd --out flow.excalidraw && excalidraw check flow.excalidraw --strict

NOTES
  Prints {"issues": [...], "total": n}. Each issue has a type, a severity (error or warning), the IDs of the elements it's about, and a message with the fix.
  Exits with status 1 when an issue is an error, or with --strict, any issue, so scripts and agents can stop on them.
  Uses an installed Chrome, Chromium, Edge or Firefox to measure text in the fonts it's drawn with. Nothing is uploaded.
  More: https://plus.excalidraw.com/docs/cli/scene-content#checking-the-layout
`,
    )
    .action(async (file: string, options, command: Command) => {
      const parsed = parseOptions(CheckOptionsSchema, options);
      getOutputOptions(command.optsWithGlobals());
      const scene = await readJsonFile(file);
      const { checkScene } = await import("../render.js");
      const { result, warning } = await checkScene(scene, parsed);
      warnAll(result.warnings);
      warn(warning);
      emitOutput(command, { issues: result.issues, total: result.total });
      const failing = result.issues.filter(
        (issue) => issue.severity === "error" || (parsed.strict && issue.type !== "check_incomplete"),
      );
      if (failing.length > 0) {
        process.exitCode = 1;
      }
    });
}
