import type {
  DiagramSpecInput,
  CheckSceneOptions,
  CheckSceneResult,
  ConvertSkeletonsResult,
  MermaidDiagramOptions,
  MermaidDiagramResult,
} from "./layout/api.js";

// These functions are serialized by Playwright and executed in the browser; keep runtime
// dependencies inside each of them. dist/layout.js (src/layout) does the work.

type LayoutModule = {
  convertMermaidDiagram: (definition: string, options: MermaidDiagramOptions) => Promise<MermaidDiagramResult>;
  convertDiagramSpec: (spec: DiagramSpecInput, options: MermaidDiagramOptions) => Promise<MermaidDiagramResult>;
  checkScene: (elements: unknown[], options: CheckSceneOptions) => CheckSceneResult;
  convertSceneElements: (elements: unknown[], existing?: unknown[]) => ConvertSkeletonsResult;
};

/**
 * Converts a Mermaid definition, or a diagram spec, as Excalidraw+'s MCP does, and returns the
 * elements, files and layout issues, or the parse error's message.
 */
export async function convertMermaidInBrowser({
  definition,
  spec,
  options,
  layoutUrl,
  rendererUrl,
}: {
  definition?: string;
  spec?: DiagramSpecInput;
  options: MermaidDiagramOptions;
  layoutUrl: string;
  rendererUrl: string;
}) {
  const { convertMermaidDiagram, convertDiagramSpec } = (await import(layoutUrl)) as LayoutModule;
  const { exportToCanvas } = (await import(rendererUrl)) as typeof import("@excalidraw/utils/export");
  const convert = () => (spec ? convertDiagramSpec(spec, options) : convertMermaidDiagram(definition ?? "", options));

  const first = await convert();
  if ("error" in first) {
    return first;
  }

  // Pele sizes shapes to their labels, and Excalidraw wraps labels to their shapes, both measuring
  // text with the canvas. Until the labels' fonts are loaded, that measures a fallback font, so
  // shapes come out too small. The renderer loads exactly the faces a scene's text needs when it
  // draws, so draw the texts once, at a tiny size, then lay the diagram out again.
  const texts = first.elements.filter((element) => (element as { type?: unknown }).type === "text");
  if (texts.length === 0) {
    return first;
  }
  await exportToCanvas({
    data: { elements: texts as never, files: {}, appState: {} },
    config: { getDimensions: () => ({ width: 1, height: 1, scale: 1 }) },
  });
  return convert();
}

/** Checks a scene's layout, measuring its text in the fonts it's drawn with. */
export async function checkSceneInBrowser({
  elements,
  options,
  layoutUrl,
  rendererUrl,
}: {
  elements: unknown[];
  options: CheckSceneOptions;
  layoutUrl: string;
  rendererUrl: string;
}) {
  const { checkScene } = (await import(layoutUrl)) as LayoutModule;
  const { exportToCanvas } = (await import(rendererUrl)) as typeof import("@excalidraw/utils/export");

  // The renderer loads the faces the text needs when it draws it (see convertMermaidInBrowser)
  const texts = elements.filter(
    (element) => (element as { type?: unknown; isDeleted?: unknown }).type === "text" && !(element as { isDeleted?: unknown }).isDeleted,
  );
  if (texts.length > 0) {
    await exportToCanvas({
      data: { elements: texts as never, files: {}, appState: {} },
      config: { getDimensions: () => ({ width: 1, height: 1, scale: 1 }) },
    });
  }
  return checkScene(elements, options);
}

/**
 * Converts the element skeletons in `elements` as the Excalidraw+ MCP's edit_scene_content adds
 * them; `existing` are the elements of the scene they go into, which they can refer to.
 */
export async function convertSkeletonsInBrowser({
  elements,
  existing,
  layoutUrl,
  rendererUrl,
}: {
  elements: unknown[];
  existing: unknown[];
  layoutUrl: string;
  rendererUrl: string;
}) {
  const { convertSceneElements } = (await import(layoutUrl)) as LayoutModule;
  const { exportToCanvas } = (await import(rendererUrl)) as typeof import("@excalidraw/utils/export");

  const first = convertSceneElements(elements, existing);
  if ("error" in first) {
    return first;
  }
  // Labels are measured to size their shapes: load their fonts, then convert again (see
  // convertMermaidInBrowser)
  const texts = first.elements.filter((element) => (element as { type?: unknown }).type === "text");
  if (texts.length === 0) {
    return first;
  }
  await exportToCanvas({
    data: { elements: texts as never, files: {}, appState: {} },
    config: { getDimensions: () => ({ width: 1, height: 1, scale: 1 }) },
  });
  return convertSceneElements(elements, existing);
}
