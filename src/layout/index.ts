// Entry point of dist/layout.js, the browser bundle `excalidraw mermaid` and `excalidraw check` load
// next to the renderer (see scripts/build-layout.mjs). Pele lays diagrams out, mermaid-to-excalidraw
// reads them from Pele's SVG with DOMParser, and text is measured with the canvas, so all of it runs
// in the browser.
import { getBindingGap, syncInvalidIndices } from "@excalidraw/element";
import { syncArrowBoundElements } from "./elements";
import { LIBRARY_CONVERTED_TYPES, MermaidSyntaxError } from "./mermaid-convert";
import { buildMermaidSkeletons, convertReferencedSkeletons, definedOptions } from "./mermaid-layout";
import { compileDiagramToMermaid, styleEdges } from "./diagram-compile";

import type { DiagramSource, MermaidSkeleton } from "./mermaid-layout";
import { placeMermaidSkeletons } from "./mermaid-place";
import { randomId } from "./elements";

import type { ExcalidrawElement } from "./elements";
import { checkSceneLayout } from "./scene-check";
import { LayoutError } from "./elements";
import { convertSkeletons } from "./skeletons";

import type {
  DiagramSpecInput,
  CheckSceneOptions,
  CheckSceneResult,
  ConvertSkeletonsResult,
  MermaidDiagramOptions,
  MermaidDiagramResult,
} from "./api";

export type * from "./api";

/** Budget of a check the CLI runs for its own output, such as a Mermaid diagram's. */
const CHECK_BUDGET_MS = 10_000;

/**
 * The scene's layout problems, as Excalidraw+'s MCP reports them after a write: text sticking out
 * of shapes, arrows through shapes or on top of each other, overlapping labels, and more, each with
 * the elements it's about and a fix.
 */
export function checkScene(elements: readonly ExcalidrawElement[], options: CheckSceneOptions = {}): CheckSceneResult {
  const live = elements.filter((element) => !element.isDeleted);
  let focusIds = options.elementIds ? new Set(options.elementIds) : undefined;
  if (options.frameId !== undefined) {
    const inFrame = live.filter((element) => element.id === options.frameId || element.frameId === options.frameId);
    // Labels go with their shapes
    const ids = new Set(inFrame.map((element) => element.id));
    for (const element of live) {
      if ("containerId" in element && element.containerId && ids.has(element.containerId)) {
        ids.add(element.id);
      }
    }
    focusIds = focusIds ? new Set([...focusIds].filter((id) => ids.has(id))) : ids;
  }
  return checkSceneLayout(live, {
    focusIds,
    maxIssues: options.maxIssues,
    budgetMs: options.budgetMs ?? CHECK_BUDGET_MS,
  });
}

/**
 * Converts a Mermaid definition into Excalidraw elements as Excalidraw+'s MCP does
 * (`create_mermaid_diagram`): laid out by Pele, colored by meaning, with arrows routed around
 * each other and flowchart edges as bound elbow arrows.
 */
export async function convertMermaidDiagram(
  definition: string,
  options: MermaidDiagramOptions,
  diagram?: {
    /** Stored with the diagram instead of the definition. */
    source: DiagramSource;
    nodeIdByMermaidId?: ReadonlyMap<string, string>;
    customize?: (skeletons: MermaidSkeleton[]) => void;
  },
): Promise<MermaidDiagramResult> {
  let build;
  try {
    build = await buildMermaidSkeletons({ ...options, definition, customize: diagram?.customize });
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
    source: diagram?.source ?? {
      tool: "create_mermaid_diagram",
      mermaid: definition,
      options: definedOptions({
        colors: options.colors,
        style: options.style,
        nodeSpacing: options.nodeSpacing,
        rankSpacing: options.rankSpacing,
      }),
    },
    nodeIdByMermaidId: diagram?.nodeIdByMermaidId,
    origin: { x: 0, y: 0 },
  });
  const { elements } = syncArrowBoundElements(convertReferencedSkeletons(skeletons));
  const finished = syncInvalidIndices(finishElements(elements) as never) as unknown as ExcalidrawElement[];

  return {
    type: build.conversion.type,
    editable: build.editable,
    elements: finished,
    files: build.files ?? {},
    layoutIssues: checkScene(finished, { maxIssues: 10 }).issues,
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
  return elements.map((element): ExcalidrawElement => {
    if (element.type === "stickynote") {
      return { ...element, created: null } as unknown as ExcalidrawElement;
    }
    if (element.type !== "line" && element.type !== "arrow") {
      return element;
    }
    const points = element.points as readonly (readonly [number, number])[];
    const xs = points.map(([x]) => x);
    const ys = points.map(([, y]) => y);
    const sized = { ...element, width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
    if (element.type !== "arrow" || ("elbowed" in element && element.elbowed)) {
      return sized;
    }
    const withGap = (binding: { elementId: string; mode?: string; gap?: number } | null) => {
      const target = binding && byId.get(binding.elementId);
      return binding?.mode === "orbit" && binding.gap === undefined && target
        ? { ...binding, gap: getBindingGap(target as never) }
        : binding;
    };
    return {
      ...sized,
      startBinding: withGap(element.startBinding),
      endBinding: withGap(element.endBinding),
    } as ExcalidrawElement;
  });
}

/**
 * Converts the element skeletons among `elements` (see isSkeletonElement) into finished
 * elements, as the Excalidraw+ MCP's edit_scene_content adds them. `existing` are elements of the
 * scene the result goes into, which skeletons can refer to; only what changes is returned for them.
 */
export function convertSceneElements(
  elements: readonly Record<string, unknown>[],
  existing: readonly Record<string, unknown>[] = [],
): ConvertSkeletonsResult {
  const ids = new Set(elements.map((element) => element.id));
  try {
    const converted = convertSkeletons([...existing.filter((element) => !ids.has(element.id)), ...elements]);
    const given = new Set(existing.length ? elements.map((element) => element.id) : []);
    const returned = existing.length
      ? new Set([...converted.addedIds, ...converted.changedIds, ...given])
      : undefined;
    return {
      elements: returned ? converted.elements.filter((element) => returned.has(element.id)) : converted.elements,
      warnings: converted.warnings.map(({ type, message }) => ({ type, message })),
    };
  } catch (error) {
    if (error instanceof LayoutError) {
      return { error: error.message };
    }
    throw error;
  }
}

/**
 * Lays out a diagram spec as Excalidraw+'s MCP create_diagram does: compiled to a Mermaid flowchart
 * of the nodes' kinds and groups, laid out and colored like one, its edges styled by kind.
 */
export async function convertDiagramSpec(
  spec: DiagramSpecInput,
  options: Pick<MermaidDiagramOptions, "style" | "title">,
): Promise<MermaidDiagramResult> {
  const compiled = compileDiagramToMermaid(spec);
  const style = options.style ?? spec.style;
  const result = await convertMermaidDiagram(
    compiled.definition,
    { style, title: options.title ?? spec.title, nodeSpacing: spec.nodeSpacing, rankSpacing: spec.layerSpacing },
    {
      source: {
        tool: "create_diagram",
        input: definedOptions({
          title: spec.title,
          direction: spec.direction,
          nodes: spec.nodes,
          groups: spec.groups,
          edges: spec.edges,
        }),
        options: definedOptions({ style, nodeSpacing: spec.nodeSpacing, layerSpacing: spec.layerSpacing }),
      },
      nodeIdByMermaidId: new Map([...compiled.nodeIdByMermaidId, ...compiled.groupIdByMermaidId]),
      customize: (skeletons) => {
        styleEdges(skeletons, compiled);
      },
    },
  );
  return "error" in result || !compiled.warnings.length ? result : { ...result, warnings: compiled.warnings };
}
