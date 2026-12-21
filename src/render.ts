import { z } from "zod/v4";
import { withRenderPage, type BrowserOptions, type Page } from "./render-session.js";
import { isSkeletonElement } from "./layout/api.js";

import type { CheckSceneOptions, DiagramSpecInput, MermaidDiagramOptions } from "./layout/api.js";
import type { ImageOptions } from "./schemas.js";

// Excalidraw sizes lines and arrows to their points when it restores a scene, and so does the
// renderer, so their stored width and height don't matter and can be negative: files written by
// other tools, such as Mermaid sequence diagrams' actors and blocks, have such lines.
const LINEAR_TYPES = new Set(["line", "arrow"]);

const ElementSchema = z
  .object({
    id: z.string().min(1),
    type: z.string().min(1),
    x: z.number(),
    y: z.number(),
    width: z.number(),
    height: z.number(),
    isDeleted: z.boolean().optional(),
  })
  .loose()
  .check((context) => {
    if (LINEAR_TYPES.has(context.value.type)) {
      return;
    }
    for (const key of ["width", "height"] as const) {
      const input = context.value[key];
      if (input < 0) {
        context.issues.push({ code: "too_small", origin: "number", minimum: 0, inclusive: true, input, path: [key] });
      }
    }
  });

const FRAME_TYPES = new Set(["frame", "magicframe"]);

const SceneSchema = z.object({
  elements: z.array(ElementSchema),
  appState: z.record(z.string(), z.unknown()).default({}),
  files: z.record(z.string(), z.object({ dataURL: z.string() }).loose()).default({}),
  filesFailedToEmbed: z.array(z.string()).optional(),
});

export type RenderElement = z.infer<typeof ElementSchema>;

export type RenderScene = Omit<z.infer<typeof SceneSchema>, "filesFailedToEmbed">;

export type RenderFormat = "png" | "svg";

/** The live elements of a scene, and the embedded files its images use. */
export function prepareScene(input: unknown): RenderScene {
  const scene = SceneSchema.parse(input);
  const elements = scene.elements.filter((element) => !element.isDeleted);
  if (elements.length === 0) {
    throw new Error("Cannot render an empty scene.");
  }
  // Only live images need their files. filesFailedToEmbed can also name files nothing uses anymore,
  // such as those of deleted images, which don't affect the render.
  const images = elements.filter((element) => element.type === "image");
  const usedFileIds = new Set(images.map((element) => element.fileId));
  const failed = scene.filesFailedToEmbed?.filter((fileId) => usedFileIds.has(fileId)) ?? [];
  if (failed.length > 0) {
    throw new Error(
      `Scene images could not be embedded: ${failed.join(", ")}. Fetch the scene again before rendering.`,
    );
  }

  // Only send files used by live image elements to the browser.
  const files: RenderScene["files"] = {};
  for (const element of images) {
    const fileId = element.fileId;
    const file = typeof fileId === "string" ? scene.files[fileId] : undefined;
    if (!file) {
      throw new Error(
        `Image ${element.id} is missing embedded file data. Use a complete .excalidraw export or fetch the scene content again.`,
      );
    }
    if (!/^data:image\/[a-z0-9.+-]+[;,]/i.test(file.dataURL)) {
      throw new Error(
        `Image ${element.id} must contain an embedded image data URL. External image URLs are not supported.`,
      );
    }
    files[fileId as string] = file;
  }

  return { elements, appState: scene.appState, files };
}

export function findFrame(scene: RenderScene, frameId: string) {
  const frame = scene.elements.find((element) => element.id === frameId && FRAME_TYPES.has(element.type));
  if (!frame) {
    throw new Error(`Frame not found: ${frameId}`);
  }
  if (frame.width === 0 || frame.height === 0) {
    throw new Error(`Frame has no area: ${frameId}`);
  }
  return frame;
}

/**
 * The scene's frames in presentation order, as Excalidraw+ plays them as slides: by
 * customData.slidesOrder, then in scene order. Frames without area hold nothing to draw.
 */
export function orderedFrames(scene: RenderScene) {
  const slidesOrder = (frame: RenderElement) => {
    const customData = frame.customData;
    const order =
      customData && typeof customData === "object" && "slidesOrder" in customData ? customData.slidesOrder : undefined;
    return typeof order === "number" ? order : Number.MAX_SAFE_INTEGER;
  };
  const frames = scene.elements
    .filter((element) => FRAME_TYPES.has(element.type) && element.width > 0 && element.height > 0)
    .sort((a, b) => slidesOrder(a) - slidesOrder(b));
  if (frames.length === 0) {
    throw new Error("The scene has no frames to render.");
  }
  return frames;
}

export type RenderedImage = {
  data: Buffer;
  width: number;
  height: number;
  frame: RenderElement | null;
  /** Why the PNG is smaller than --scale asked for, if it is. */
  warning?: string;
};

/** Draws the scene, or one frame of it, in the page. */
async function renderInPage(
  page: Page,
  scene: RenderScene,
  frame: RenderElement | null,
  format: RenderFormat,
  options: ImageOptions,
): Promise<RenderedImage> {
  const result = await page.evaluate("render", {
    scene,
    frame,
    format,
    options: {
      padding: options.padding,
      scale: options.scale,
      maxWidth: options.maxWidth,
      maxHeight: options.maxHeight,
      theme: options.theme,
      transparent: options.transparent,
    },
  });
  const data = typeof result.data === "string" ? Buffer.from(result.data, "utf8") : result.data;
  if (format === "png" && !data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) {
    throw new Error("The browser could not encode the scene as PNG. Try smaller output dimensions.");
  }
  const warning = "limitedBy" in result ? scaleWarning(result.limitedBy, options) : undefined;
  return { data, width: result.width, height: result.height, frame, ...(warning && { warning }) };
}

/** Says which limit made a PNG smaller than --scale asked for, and how to get the full size. */
function scaleWarning(limitedBy: "maxWidth" | "maxHeight" | "pixels" | null, options: ImageOptions) {
  if (!limitedBy) {
    return undefined;
  }
  const smaller = `The PNG is smaller than --scale ${options.scale} would make it`;
  if (limitedBy === "pixels") {
    return `${smaller}: PNGs are limited to 64 megapixels. Render an SVG for full size.`;
  }
  const [flag, value] = limitedBy === "maxWidth" ? ["--max-width", options.maxWidth] : ["--max-height", options.maxHeight];
  if (value < 16384) {
    return `${smaller} because of ${flag} ${value}. Raise it, up to 16384, or render an SVG for full size.`;
  }
  return `${smaller}: PNGs are limited to 16384 pixels per side. Render an SVG for full size.`;
}

/**
 * Renders a scene, one frame of it, or each of its frames, in one browser session, and passes each
 * image to `onImage` as it's drawn. With all frames, each frame gets the whole --timeout.
 */
export async function renderScene(
  input: unknown,
  options: ImageOptions & { format: RenderFormat; frameId?: string; allFrames?: boolean },
  onImage: (image: RenderedImage, index: number, count: number) => Promise<void>,
) {
  const framesOf = (scene: RenderScene) =>
    options.allFrames ? orderedFrames(scene) : [options.frameId === undefined ? null : findFrame(scene, options.frameId)];
  // A finished scene is checked before the browser starts; one with skeletons once they're converted
  const ready = hasSkeletons(input) ? undefined : prepareScene(input);
  const readyFrames = ready && framesOf(ready);
  let warnings: SkeletonWarning[] = [];
  const { warning } = await withRenderPage(options, async ({ page, restartDeadline }) => {
    let scene = ready;
    if (!scene) {
      const converted = await convertSkeletonsInPage(page, input);
      warnings = converted.warnings;
      scene = prepareScene(converted.scene);
    }
    const frames = readyFrames ?? framesOf(scene);
    for (const [index, frame] of frames.entries()) {
      if (index > 0) {
        restartDeadline();
      }
      await onImage(await renderInPage(page, scene, frame, options.format, options), index, frames.length);
    }
  }, options.format === "svg");
  return { warning, warnings };
}

const SkeletonSceneSchema = z
  .object({
    elements: z.array(z.record(z.string(), z.unknown())),
  })
  .loose();

export type SkeletonWarning = { type: string; message: string };

/** Whether the scene has element skeletons to convert (see isSkeletonElement). */
export function hasSkeletons(input: unknown) {
  const scene = SkeletonSceneSchema.safeParse(input);
  return scene.success && scene.data.elements.some(isSkeletonElement);
}

/**
 * The scene with its element skeletons converted into finished elements, as the Excalidraw+ MCP's
 * edit_scene_content adds them. With `existing`, the elements of the scene they go into, which they
 * can refer to, the scene keeps only what's new or changed.
 */
async function convertSkeletonsInPage(page: Page, input: unknown, existing: unknown[] = []) {
  const scene = SkeletonSceneSchema.parse(input);
  const converted = await page.evaluate("skeletons", {
    elements: scene.elements,
    existing,
  });
  if ("error" in converted) {
    throw new Error(converted.error);
  }
  return { scene: { ...scene, elements: converted.elements }, warnings: converted.warnings };
}

/** Converts a scene's element skeletons in a browser page (see convertSkeletonsInPage). */
export async function convertScene(input: unknown, options: BrowserOptions & { existing?: unknown[] }) {
  return withRenderPage(options, ({ page }) => convertSkeletonsInPage(page, input, options.existing));
}

export type MermaidOptions = BrowserOptions & MermaidDiagramOptions;

/**
 * Converts a Mermaid definition into Excalidraw elements as Excalidraw+'s MCP does, and optionally
 * renders the result in the same browser session.
 */
export async function convertMermaid(
  input: string | { spec: DiagramSpecInput },
  options: MermaidOptions,
  render?: { format: RenderFormat; options: ImageOptions },
) {
  return withRenderPage(options, async ({ page }) => {
    const converted = await page.evaluate("mermaid", {
      ...(typeof input === "string" ? { definition: input } : { spec: input.spec }),
      options: {
        elbow: options.elbow,
        fontSize: options.fontSize,
        style: options.style,
        colors: options.colors,
        nodeSpacing: options.nodeSpacing,
        rankSpacing: options.rankSpacing,
        title: options.title,
      },
    });
    if ("error" in converted) {
      throw new Error(
        typeof input === "string"
          ? `Could not convert the Mermaid diagram: ${converted.error}`
          : `Could not lay out the diagram: ${converted.error}`,
      );
    }
    const scene = {
      type: "excalidraw",
      version: 2,
      source: "https://github.com/excalidraw/cli",
      elements: converted.elements,
      appState: { viewBackgroundColor: "#ffffff", gridSize: 20 },
      files: converted.files,
    };
    const image = render ? await renderInPage(page, prepareScene(scene), null, render.format, render.options) : undefined;
    return {
      scene,
      image,
      type: converted.type,
      editable: converted.editable,
      layoutIssues: converted.layoutIssues,
      warnings: converted.warnings ?? [],
    };
  }, render?.format === "svg");
}

/**
 * Checks a scene's layout as Excalidraw+'s MCP does after a write, in a browser page, which
 * measures the text with the fonts it's drawn in.
 */
export async function checkScene(input: unknown, options: BrowserOptions & CheckSceneOptions) {
  const validate = (input: unknown) => {
    const scene = SceneSchema.parse(input);
    if (options.frameId !== undefined) {
      findFrame({ elements: scene.elements.filter((element) => !element.isDeleted), appState: {}, files: {} }, options.frameId);
    }
    return scene;
  };
  const ready = hasSkeletons(input) ? undefined : validate(input);
  return withRenderPage(options, async ({ page }) => {
    const converted = ready ? undefined : await convertSkeletonsInPage(page, input);
    const scene = ready ?? validate(converted!.scene);
    const result = await page.evaluate("check", {
      elements: scene.elements,
      options: {
        elementIds: options.elementIds,
        frameId: options.frameId,
        maxIssues: options.maxIssues,
        budgetMs: options.budgetMs,
      },
    });
    return { ...result, warnings: converted?.warnings ?? [] };
  });
}
