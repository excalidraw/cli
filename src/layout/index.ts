// Entry point of dist/mermaid.js, the browser bundle `excalidraw mermaid` loads next to the renderer
// (see scripts/build-mermaid.mjs). Pele lays diagrams out, mermaid-to-excalidraw reads them from
// Pele's SVG with DOMParser, and text is measured with the canvas, so all of it runs in the browser.
import { getBindingGap, syncInvalidIndices } from "@excalidraw/element";
import { syncArrowBoundElements } from "./elements";
import { LIBRARY_CONVERTED_TYPES, MermaidSyntaxError } from "./mermaid-convert";
import { buildMermaidSkeletons, convertReferencedSkeletons, definedOptions } from "./mermaid-layout";
import { placeMermaidSkeletons } from "./mermaid-place";
import { randomId } from "./elements";

import type { ExcalidrawElement } from "./elements";
import type { MermaidDiagramOptions, MermaidDiagramResult } from "./api";

export type { MermaidDiagramOptions, MermaidDiagramResult } from "./api";

/**
 * Converts a Mermaid definition into Excalidraw elements as Excalidraw+'s MCP does
 * (`create_mermaid_diagram`): laid out by Pele, colored by meaning, with arrows routed around
 * each other and flowchart edges as bound elbow arrows.
 */
export async function convertMermaidDiagram(
  definition: string,
  options: MermaidDiagramOptions,
): Promise<MermaidDiagramResult> {
  let build;
  try {
    build = await buildMermaidSkeletons({ ...options, definition });
  } catch (error) {
    if (error instanceof MermaidSyntaxError || (error instanceof Error && error.name === "PeleError")) {
      return { error: error.message };
    }
    throw error;
  }
  // The editor's import draws the titles of the types it lays out itself (Gantt charts, timelines)
  const ownTitle = LIBRARY_CONVERTED_TYPES.includes(build.conversion.type) ? undefined : build.conversion.model.title;
  const title = options.title ?? ownTitle ?? undefined;
  const { skeletons } = placeMermaidSkeletons(build, {
    style: options.style,
    title,
    diagramId: randomId(10),
    // Stored like the MCP stores it, so its get_diagram and replaceDiagramId work on the diagram
    source: {
      tool: "create_mermaid_diagram",
      mermaid: definition,
      options: definedOptions({
        colors: options.colors,
        style: options.style,
        nodeSpacing: options.nodeSpacing,
        rankSpacing: options.rankSpacing,
      }),
    },
    origin: { x: 0, y: 0 },
  });
  const { elements } = syncArrowBoundElements(convertReferencedSkeletons(skeletons));

  return {
    type: build.conversion.type,
    editable: build.editable,
    elements: syncInvalidIndices(finishElements(elements) as never) as unknown as ExcalidrawElement[],
    files: build.files ?? {},
  };
}

/**
 * The last touches for editors other than the current one:
 *
 * - The converter stores a line drawn up or to the left (a sequence diagram's actor or block
 *   border) with a negative width or height. Excalidraw sizes lines to their points when it opens a
 *   file; they're sized that way here too, so the file reads the same in tools that don't.
 * - Straight and curved arrows bind in "orbit" mode, which keeps them clear of their shapes by a gap
 *   that current editors work out themselves. Excalidraw 0.18.1, the stable SDK, reads that gap
 *   from the binding instead, and without one drops it to zero as soon as a bound shape moves, so
 *   the binding gets it too. Elbow arrows keep their fixed-point bindings.
 * - The editor prints a sticky note's `created` date in its corner; a generated note (a flowchart
 *   node with the `note` class) has no date worth showing.
 */
function finishElements(elements: ExcalidrawElement[]): ExcalidrawElement[] {
  const byId = new Map(elements.map((element) => [element.id, element]));
  return elements.map((element) => {
    if (element.type === "stickynote") {
      return { ...element, created: null };
    }
    if (element.type !== "line" && element.type !== "arrow") {
      return element;
    }
    const points = element.points as readonly (readonly [number, number])[];
    const xs = points.map(([x]) => x);
    const ys = points.map(([, y]) => y);
    const sized = { ...element, width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
    if (element.type !== "arrow" || element.elbowed) {
      return sized;
    }
    const withGap = (binding: { elementId: string; mode?: string; gap?: number } | null) => {
      const target = binding && byId.get(binding.elementId);
      return binding?.mode === "orbit" && binding.gap === undefined && target
        ? { ...binding, gap: getBindingGap(target as never) }
        : binding;
    };
    return { ...sized, startBinding: withGap(element.startBinding), endBinding: withGap(element.endBinding) };
  });
}
