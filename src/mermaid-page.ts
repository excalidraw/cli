import type { MermaidDiagramOptions, MermaidDiagramResult } from "./layout/api.js";

/**
 * Serialized by Playwright and executed in the browser; keep runtime dependencies inside it.
 * Converts a Mermaid definition as Excalidraw+'s MCP does (see src/layout), and returns the
 * elements and files, or the parse error's message.
 */
export async function convertMermaidInBrowser({
  definition,
  options,
  mermaidUrl,
  rendererUrl,
}: {
  definition: string;
  options: MermaidDiagramOptions;
  mermaidUrl: string;
  rendererUrl: string;
}) {
  const { convertMermaidDiagram } = (await import(mermaidUrl)) as {
    convertMermaidDiagram: (definition: string, options: MermaidDiagramOptions) => Promise<MermaidDiagramResult>;
  };
  const { exportToCanvas } = (await import(rendererUrl)) as typeof import("@excalidraw/utils/export");

  const first = await convertMermaidDiagram(definition, options);
  if ("error" in first) {
    return first;
  }

  // Pele sizes shapes to their labels, and Excalidraw wraps labels to their shapes, both measuring
  // text with the canvas. Until the labels' fonts are loaded, that measures a fallback font, so
  // shapes come out too small. The renderer loads exactly the faces a scene's text needs when it
  // draws, so draw the texts once, at a tiny size, then lay the diagram out again.
  const texts = first.elements.filter(
    (element): element is { type: "text"; text: string } =>
      (element as { type?: unknown }).type === "text" && typeof (element as { text?: unknown }).text === "string",
  );
  if (texts.length === 0) {
    return first;
  }
  await exportToCanvas({
    data: { elements: texts as never, files: {}, appState: {} },
    config: { getDimensions: () => ({ width: 1, height: 1, scale: 1 }) },
  });
  return convertMermaidDiagram(definition, options);
}
