import { COLOR_PALETTE, DEFAULT_STICKY_NOTE_BG } from "@excalidraw/common";

import type { ParsedDiagramModel } from "pele/lazy";
import type { AddElementSkeleton } from "./elements";

/**
 * Colors converted Mermaid diagrams. The converter draws every node white
 * (the editor's import keeps Mermaid's monochrome look); here unstyled nodes
 * get Excalidraw palette colors by meaning:
 *
 * - semantic classes (`A:::database`, `class A,B warning`) need no classDef,
 *   in flowcharts and state diagrams,
 * - otherwise the node's shape: decisions amber, databases green, start/end
 *   violet, everything else the hue of its subgraph (blue outside one),
 * - subgraphs get a light tint of their own hue.
 *
 * Nodes the diagram styles itself (style, classDef) keep their colors.
 */

type Hue = Exclude<keyof typeof COLOR_PALETTE, "transparent" | "black" | "white" | "bronze">;

const TEXT_COLOR = COLOR_PALETTE.black;
// The converter's color for unstyled nodes (NODE_BACKGROUND_COLOR)
const CONVERTER_NODE_BACKGROUND = "#ffffff";

/** Shade 1 is Excalidraw's default background pick, shade 4 its stroke pick. */
const nodeColors = (hue: Hue) => ({
  backgroundColor: COLOR_PALETTE[hue][1],
  strokeColor: COLOR_PALETTE[hue][4],
});

// Subgraph and participant hues, skipping the ones shapes carry meaning with
// (green databases, yellow decisions, violet start/end, red warnings).
const GROUP_HUES: Hue[] = ["blue", "cyan", "orange", "pink", "teal", "grape"];

/** Class names usable without a classDef, shared with create_diagram's node kinds. */
export const SEMANTIC_CLASS_HUES: Record<string, Hue> = {
  service: "blue",
  database: "green",
  queue: "yellow",
  client: "cyan",
  external: "pink",
  pending: "yellow",
  warning: "red",
  danger: "red",
  error: "red",
  success: "green",
  decision: "yellow",
  terminal: "violet",
  highlight: "orange",
  muted: "gray",
};

const NOTE_CLASS = "note";

/** Series colors (pie slices, chart bars, …) of diagrams rendered as images. */
export const IMAGE_SERIES_COLORS = (
  ["blue", "orange", "green", "red", "violet", "cyan", "pink", "teal"] as const
).map((hue) => COLOR_PALETTE[hue][3]);

const SHAPE_HUES: Record<string, Hue> = {
  diamond: "yellow",
  cylinder: "green",
  "lin-cyl": "green",
  "h-cyl": "green",
  stadium: "violet",
  circle: "violet",
  doublecircle: "violet",
  "sm-circ": "violet",
  "fr-circ": "violet",
};

type Skeleton = AddElementSkeleton & {
  id?: string;
  backgroundColor?: string;
  strokeColor?: string;
  label?: { text?: string; strokeColor?: string };
};

const isUnstyledNode = (skeleton: Skeleton) =>
  skeleton.backgroundColor === CONVERTER_NODE_BACKGROUND && !skeleton.strokeColor;

function paint(skeleton: Skeleton, hue: Hue) {
  Object.assign(skeleton, nodeColors(hue), { fillStyle: "solid" });

  if (skeleton.label) {
    skeleton.label = { ...skeleton.label, strokeColor: TEXT_COLOR };
  }
}

type FlowchartModel = Extract<ParsedDiagramModel, { type: "flowchart" }>;
type StateModel = Extract<ParsedDiagramModel, { type: "state" }>;

/** The first class of a node that names a semantic hue (or a note) and has no classDef. */
const getSemanticClass = (classes: readonly string[], classDefs: ReadonlyMap<string, unknown>) =>
  classes.find(
    (name) => !classDefs.has(name) && (name in SEMANTIC_CLASS_HUES || name === NOTE_CLASS),
  );

function themeFlowchart(model: FlowchartModel, skeletons: Skeleton[]) {
  const subgraphOf = new Map<string, string>();
  const subgraphHues = new Map<string, Hue>();

  for (const [index, subgraph] of model.subgraphs.entries()) {
    subgraphHues.set(subgraph.id, GROUP_HUES[index % GROUP_HUES.length]);
  }

  // A node of nested subgraphs takes the innermost (smallest) one's hue.
  const bySize = [...model.subgraphs].sort((a, b) => b.nodes.length - a.nodes.length);
  for (const subgraph of bySize) {
    for (const nodeId of subgraph.nodes) {
      subgraphOf.set(nodeId, subgraph.id);
    }
  }

  for (const skeleton of skeletons) {
    const id = skeleton.id ?? "";
    const subgraphHue = subgraphHues.get(id);

    if (subgraphHue) {
      if (!skeleton.backgroundColor && !skeleton.strokeColor) {
        Object.assign(skeleton, {
          backgroundColor: COLOR_PALETTE[subgraphHue][0],
          strokeColor: COLOR_PALETTE[subgraphHue][3],
          fillStyle: "solid",
          strokeStyle: "dashed",
        });
      }
      continue;
    }

    // A subgraph's title band covers its top stroke: tint it like the box.
    if (id.endsWith("__title")) {
      const hue = subgraphHues.get(id.slice(0, -"__title".length));
      if (hue && skeleton.backgroundColor === CONVERTER_NODE_BACKGROUND) {
        skeleton.backgroundColor = COLOR_PALETTE[hue][0];
      }
      continue;
    }

    const node = model.nodes.get(id);

    if (!node || !isUnstyledNode(skeleton)) {
      continue;
    }

    const semanticClass = getSemanticClass(node.classes, model.classes);

    if (semanticClass === NOTE_CLASS) {
      Object.assign(skeleton, {
        type: "stickynote",
        backgroundColor: DEFAULT_STICKY_NOTE_BG,
        strokeColor: TEXT_COLOR,
        roundness: { type: 2 },
      });
      continue;
    }

    const subgraph = subgraphOf.get(id);
    const hue =
      (semanticClass ? SEMANTIC_CLASS_HUES[semanticClass] : undefined) ??
      SHAPE_HUES[node.type ?? ""] ??
      (subgraph ? subgraphHues.get(subgraph) : undefined) ??
      "blue";

    paint(skeleton, hue);
  }
}

/** Lifeline heads and feet share their participant's color. */
function themeSequence(skeletons: Skeleton[]) {
  const hues = new Map<string, Hue>();

  for (const skeleton of skeletons) {
    const participant = skeleton.id?.match(/^(.*)-(top|bottom)$/)?.[1];

    // Participant boxes come without a background
    if (participant !== undefined && !skeleton.backgroundColor && !skeleton.strokeColor) {
      if (!hues.has(participant)) {
        hues.set(participant, GROUP_HUES[hues.size % GROUP_HUES.length]);
      }
      paint(skeleton, hues.get(participant)!);
      continue;
    }

    // Notes are the only other white boxes
    if (skeleton.type === "rectangle" && skeleton.backgroundColor === CONVERTER_NODE_BACKGROUND) {
      paint(skeleton, "yellow");
    }
  }
}

/**
 * Every box of the diagram in one hue (states, classes, entities), except
 * choices (yellow) and boxes with a semantic class.
 */
function themeBoxes(skeletons: Skeleton[], hue: Hue, getClasses?: (id: string) => string[]) {
  for (const skeleton of skeletons) {
    if (!isUnstyledNode(skeleton)) {
      continue;
    }

    const semanticClass = getClasses?.(skeleton.id ?? "").find(
      (name) => name in SEMANTIC_CLASS_HUES,
    );

    paint(
      skeleton,
      semanticClass
        ? SEMANTIC_CLASS_HUES[semanticClass]
        : skeleton.type === "diamond"
          ? "yellow"
          : hue,
    );
  }
}

function getStateClasses(model: StateModel) {
  return (id: string) => {
    const classes = model.states.get(id)?.classes ?? [];
    return classes.filter((name) => !model.classes.has(name));
  };
}

/** Excalidraw stroke widths for CSS ones: thin, bold, extra bold. */
const toStrokeWidth = (cssWidth: number) => (cssWidth <= 1.5 ? 1 : cssWidth <= 3 ? 2 : 4);

/**
 * The converter drops edge styles, so `linkStyle` (including
 * `linkStyle default`) and edge classDefs are applied to the arrows here:
 * stroke color, width and dashes, and the label's text color.
 */
export function applyMermaidEdgeStyles(model: ParsedDiagramModel, skeletons: AddElementSkeleton[]) {
  if (model.type !== "flowchart") {
    return;
  }

  const arrows = (skeletons as Skeleton[]).filter((skeleton) => skeleton.type === "arrow");
  const used = new Set<Skeleton>();

  for (const edge of model.edges) {
    const declarations = [
      ...(model.defaultEdgeStyle ?? []),
      ...edge.classes.flatMap((name) => model.classes.get(name)?.styles ?? []),
      ...(edge.style ?? []),
    ];
    // Arrows come in edge order; parallel edges share their ends
    const arrow = arrows.find(
      (candidate) =>
        !used.has(candidate) &&
        (candidate as { start?: { id?: string } }).start?.id === edge.start &&
        (candidate as { end?: { id?: string } }).end?.id === edge.end,
    );

    if (!arrow) {
      continue;
    }
    used.add(arrow);

    for (const declaration of declarations) {
      const [property, ...rest] = declaration.split(":");
      const value = rest.join(":").trim();

      switch (property.trim().toLowerCase()) {
        case "stroke":
          if (value && value !== "none") {
            arrow.strokeColor = value;
          }
          break;
        case "stroke-width": {
          const width = parseFloat(value);
          if (Number.isFinite(width)) {
            Object.assign(arrow, { strokeWidth: toStrokeWidth(width) });
          }
          break;
        }
        case "stroke-dasharray": {
          const dash = parseFloat(value);
          if (Number.isFinite(dash) && dash > 0) {
            Object.assign(arrow, { strokeStyle: dash <= 2 ? "dotted" : "dashed" });
          }
          break;
        }
        case "color":
          if (arrow.label && value) {
            arrow.label = { ...arrow.label, strokeColor: value };
          }
          break;
      }
    }
  }
}

export function applyMermaidTheme(model: ParsedDiagramModel, skeletons: AddElementSkeleton[]) {
  const themed = skeletons as Skeleton[];

  switch (model.type) {
    case "flowchart":
      themeFlowchart(model, themed);
      break;
    case "sequence":
      themeSequence(themed);
      break;
    case "state":
      themeBoxes(themed, "blue", getStateClasses(model));
      break;
    case "class":
      themeBoxes(themed, "violet");
      break;
    case "er":
      themeBoxes(themed, "green");
      break;
  }
}
