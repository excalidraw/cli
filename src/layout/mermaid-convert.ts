// Mermaid → Excalidraw skeletons, as Excalidraw+'s MCP converts them (libs/server/scene-write,
// mermaid.convert.ts), in the browser page: the page has a DOM, and measures text with the fonts
// Excalidraw draws it with.
import { PeleError, detectType, forgetTextWidths, load, parse, render } from "pele/lazy";
import { parseMermaidToExcalidraw } from "@excalidraw/mermaid-to-excalidraw";
import { loadDiagramType } from "@excalidraw/mermaid-to-excalidraw/dist/diagrams/index.js";
import { graphToExcalidraw } from "@excalidraw/mermaid-to-excalidraw/dist/graphToExcalidraw.js";
import { isSteppedDefinition } from "@excalidraw/mermaid-to-excalidraw/dist/pele/parsePele.js";
import { parseSvg, svgToDataURL } from "@excalidraw/mermaid-to-excalidraw/dist/pele/svg.js";
import { dropCrossFlowSubgraphDirections, findSubgraphCycle } from "./mermaid-direction";
import { layoutMindmap } from "./mermaid-mindmap";
import { IMAGE_SERIES_COLORS } from "./mermaid-theme";
import { measureTextLineWidth } from "./text";

import type { ParsedDiagramModel, RenderOptions } from "pele/lazy";
import type { AddElementSkeleton } from "./elements";
import type { MeasureFamily } from "./text";

export const DEFAULT_FONT_SIZE = 20;

// Same spacing as the editor's import: Excalidraw's hand-drawn strokes and
// arrowheads are heavier than Pele's, so Pele's gaps are scaled up.
const SPACING_SCALE = 1.5;
const spacing = (nodeSpacing: number, rankSpacing: number) => ({
  nodeSpacing: nodeSpacing * SPACING_SCALE,
  rankSpacing: rankSpacing * SPACING_SCALE,
});
const FLOWCHART_SPACING = spacing(40, 48);
const PELE_CONFIG = {
  flowchart: FLOWCHART_SPACING,
  class: spacing(40, 56),
  er: spacing(48, 64),
  state: spacing(40, 44),
  sequence: { actorMargin: 40 * SPACING_SCALE, messageMargin: 35 * SPACING_SCALE },
};
const PARSE_LIMITS = { limit: 50_000, maxEdges: 500 };

/** Types converted from Pele's SVG here, with their model at hand for theming and routing. */
const SVG_CONVERTED_TYPES = ["flowchart", "sequence", "class", "er", "state"];

/** Types the editor's import turns into shapes on its own; the rest become an image. */
export const LIBRARY_CONVERTED_TYPES: readonly string[] = ["gantt", "quadrantChart", "timeline"];

export type MermaidDiagramType = ParsedDiagramModel["type"];

export interface MermaidFile {
  id: string;
  mimeType: string;
  dataURL: string;
}

export interface MermaidConversion {
  type: MermaidDiagramType;
  model: ParsedDiagramModel;
  /** Skeletons with the converter's ids (Mermaid ids where it has them). */
  skeletons: AddElementSkeleton[];
  /** Set when the diagram type is rendered as an image instead of shapes. */
  files?: Record<string, MermaidFile>;
  /** Whether the diagram became editable shapes rather than an image. */
  editable: boolean;
}

export type PlainMermaidConversion = MermaidConversion;

export class MermaidSyntaxError extends Error {}

export interface MermaidLayoutOptions {
  /** Flowchart gap between nodes of a rank, in px. */
  nodeSpacing?: number;
  /** Flowchart gap between ranks, in px. */
  rankSpacing?: number;
}

export type MermaidFontFamily = MeasureFamily;

/** Excalidraw's fontFamily numbers of the fonts a conversion can use. */
const FONT_FAMILY_NUMBER: Record<MermaidFontFamily, number> = { Excalifont: 5, Nunito: 6 };

export interface MermaidConvertOptions extends MermaidLayoutOptions {
  /** "none" keeps Pele's own colors in diagrams rendered as images. */
  colors?: "auto" | "none";
  /** The font node labels are measured and drawn with. Default: Excalifont. */
  fontFamily?: MermaidFontFamily;
  /** Text size, in px. Default: 20. */
  fontSize?: number;
  /** Draw flowchart edges and state transitions as elbow arrows. Default: true. */
  elbow?: boolean;
}

const MERMAID_LINE_BREAK_TAG = /<br\s*\/?>/gi;

const CSS_VARIABLE_DECLARATION = /(--[\w-]+)\s*:\s*([^;"]*)/g;

/**
 * Pele colors its SVGs through CSS variables with fallbacks
 * (`fill="var(--pele-series-1,#4c78a8)"`). Browsers resolve them, but other
 * renderers draw every such fill black, so they are replaced by their values:
 * `overrides`, the SVG's own declarations, or the fallback.
 */
export function resolveSvgVariables(svg: string, overrides: Record<string, string> = {}) {
  const declared = new Map<string, string>();
  for (const [, name, value] of svg.matchAll(CSS_VARIABLE_DECLARATION)) {
    declared.set(name, value.trim());
  }

  const resolve = (text: string, depth = 0): string => {
    let result = "";
    let index = 0;

    for (let start = text.indexOf("var(", index); start !== -1; start = text.indexOf("var(", index)) {
      // The matching parenthesis, and the first top-level comma before it
      let level = 0;
      let comma = -1;
      let end = start + 4;
      for (; end < text.length; end++) {
        const char = text[end];
        if (char === "(") {
          level++;
        } else if (char === ")") {
          if (level === 0) {
            break;
          }
          level--;
        } else if (char === "," && level === 0 && comma === -1) {
          comma = end;
        }
      }

      const name = text.slice(start + 4, comma === -1 ? end : comma).trim();
      const fallback = comma === -1 ? "" : text.slice(comma + 1, end).trim();
      const value = overrides[name] ?? declared.get(name) ?? fallback;
      result += text.slice(index, start) + (depth < 8 ? resolve(value, depth + 1) : fallback);
      index = end + 1;
    }

    return result + text.slice(index);
  };

  return resolve(svg);
}

/** Pele's series variables, set to Excalidraw palette colors. */
const IMAGE_SERIES_VARIABLES = Object.fromEntries(
  IMAGE_SERIES_COLORS.map((color, index) => [`--pele-series-${index + 1}`, color]),
);

/**
 * Renders a diagram that has no editable conversion as an image. Its title is
 * left out: the scene shows it as text, editable like other diagrams' titles.
 */
function renderImage(model: ParsedDiagramModel, renderOptions: RenderOptions, colors: MermaidConvertOptions["colors"]) {
  const { title } = model as { title?: string };
  // render() takes only the model object parse() returned, so the title is
  // unset on it for the render
  Object.assign(model, { title: undefined });

  try {
    const { svg, width, height } = render(model, renderOptions);
    return {
      svg: resolveSvgVariables(svg, colors === "none" ? {} : IMAGE_SERIES_VARIABLES),
      width,
      height,
    };
  } finally {
    Object.assign(model, { title });
  }
}

function getPeleConfig({ nodeSpacing, rankSpacing, elbow = true }: MermaidConvertOptions) {
  return {
    ...PELE_CONFIG,
    flowchart: {
      // Stepped edges run on their own tracks between the ranks: orthogonal
      // routes that become elbow arrows (see toElbowArrow)
      curve: elbow ? "step" : "linear",
      nodeSpacing: nodeSpacing ?? FLOWCHART_SPACING.nodeSpacing,
      rankSpacing: rankSpacing ?? FLOWCHART_SPACING.rankSpacing,
    },
  };
}

type PeleConfig = ReturnType<typeof getPeleConfig>;

/** The model, and the definition it parsed from (`<br>` replaced, if only that parses). */
function parseDefinition(definition: string, config: PeleConfig) {
  const parseOnce = (source: string) => parse(source, { ...PARSE_LIMITS, config: config as never });

  try {
    return { model: parseOnce(definition), parsedDefinition: definition };
  } catch (error) {
    // `<br>` doesn't parse everywhere `\n` does (bare ids, subgraph titles)
    const fallback = definition.replace(MERMAID_LINE_BREAK_TAG, "\\n");

    if (fallback !== definition) {
      try {
        return { model: parseOnce(fallback), parsedDefinition: fallback };
      } catch {
        // Report the original error
      }
    }

    throw error instanceof PeleError ? new MermaidSyntaxError(error.message) : error;
  }
}

/**
 * Parses and lays out a Mermaid definition. Throws `MermaidSyntaxError` with
 * Pele's message (line, column and an excerpt) for invalid definitions.
 */
export async function convertMermaid(definition: string, options: MermaidConvertOptions = {}): Promise<MermaidConversion> {
  const fontSize = options.fontSize ?? DEFAULT_FONT_SIZE;
  const config = getPeleConfig(options);
  let type: ReturnType<typeof detectType> = null;
  try {
    type = detectType(definition);
  } catch {
    // parse() reports it
  }
  await load(type);
  const { model, parsedDefinition } = parseDefinition(definition, config);

  if (model.type === "flowchart") {
    const cycle = findSubgraphCycle(model);
    if (cycle) {
      throw new MermaidSyntaxError(
        `Subgraphs ${cycle.join(", ")} are listed inside each other. A subgraph can sit in only one other: move one of them out.`,
      );
    }
    dropCrossFlowSubgraphDirections(model);
  }

  if (model.type === "mindmap") {
    return { type: model.type, model, skeletons: layoutMindmap(model, options), editable: true };
  }

  const family = options.fontFamily ?? "Excalifont";
  const fontFamily = FONT_FAMILY_NUMBER[family];

  if (LIBRARY_CONVERTED_TYPES.includes(model.type)) {
    // Gantt charts, quadrant charts and timelines: the editor's import lays them out itself
    const result = await parseMermaidToExcalidraw(parsedDefinition, {
      themeVariables: { fontSize: `${fontSize}px` },
    });
    const skeletons = (result.elements as AddElementSkeleton[]).map((skeleton) => withFontFamily(skeleton, fontFamily));
    return { type: model.type, model, skeletons, editable: true };
  }

  const editable = SVG_CONVERTED_TYPES.includes(model.type);
  // Pele caches the widths it measured: after the fonts finished loading, they're measured again
  forgetTextWidths();
  const renderOptions: RenderOptions = {
    fontSize,
    responsive: false,
    autoDirection: false,
    config: config as never,
    ...(editable
      ? { measurer: { width: (text: string, size: number) => measureTextLineWidth(text, size, family) }, fontFamily: family }
      : {}),
  };

  if (!editable) {
    const { svg, width, height } = renderImage(model, renderOptions, options.colors);
    const fileId = `mermaid-${model.type}`;
    return {
      type: model.type,
      model,
      skeletons: [
        { type: "image", x: 0, y: 0, width, height, status: "saved", fileId } as unknown as AddElementSkeleton,
      ],
      files: { [fileId]: { id: fileId, mimeType: "image/svg+xml", dataURL: svgToDataURL(svg) } },
      editable: false,
    };
  }

  const { svg } = render(model, renderOptions);
  const root = parseSvg(svg);
  const stepped = () => isSteppedDefinition(parsedDefinition, config as never);
  const measureText = (text: string, size?: number) => measureTextLineWidth(text, size ?? fontSize, family);
  const diagram = await loadDiagramType(model.type as "flowchart");
  const graph =
    model.type === "flowchart"
      ? diagram.parsePeleFlowchart(model, root, { fontSize, measureText, stepped })
      : model.type === "sequence"
        ? (diagram as any).parsePeleSequence(model, root, { fontSize, measureText })
        : model.type === "class"
          ? (diagram as any).parsePeleClass(model, root, { fontSize })
          : model.type === "er"
            ? (diagram as any).parsePeleERD(model, root, { fontSize })
            : (diagram as any).parsePeleState(model, root, { fontSize, stepped });
  const skeletons = graphToExcalidraw(graph, { fontSize }).elements as unknown as AddElementSkeleton[];

  return {
    type: model.type,
    model,
    skeletons: skeletons.map((skeleton) => withFontFamily(skeleton, fontFamily)),
    editable: true,
  };
}

/** A text or label the converter left in the default font, in `fontFamily`. */
function withFontFamily(skeleton: AddElementSkeleton, fontFamily: number): AddElementSkeleton {
  if (fontFamily === FONT_FAMILY_NUMBER.Excalifont) {
    return skeleton;
  }
  const withLabel = skeleton as AddElementSkeleton & { label?: { fontFamily?: number } };
  const isDefault = (value: unknown) => value === undefined || value === FONT_FAMILY_NUMBER.Excalifont;
  if (skeleton.type === "text" && isDefault((skeleton as { fontFamily?: number }).fontFamily)) {
    return { ...skeleton, fontFamily } as AddElementSkeleton;
  }
  if (withLabel.label && isDefault(withLabel.label.fontFamily)) {
    return { ...skeleton, label: { ...withLabel.label, fontFamily } } as AddElementSkeleton;
  }
  return skeleton;
}
