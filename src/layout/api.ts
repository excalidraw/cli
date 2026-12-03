// What dist/layout.js takes and returns. Kept free of imports: the CLI's Node code, which
// TypeScript checks with other settings, reads these types (and isSkeletonElement) too.

export interface MermaidDiagramOptions {
  /** Text size, in px. Default: 20. */
  fontSize?: number;
  /** Draw flowchart edges and state transitions as elbow arrows. Default: true. */
  elbow?: boolean;
  /** "excalidraw" keeps the hand-drawn look; "clean" draws smooth strokes, straight arrows and Nunito text. */
  style?: "excalidraw" | "clean";
  /** "auto" colors nodes by meaning; "none" keeps Mermaid's own colors. */
  colors?: "auto" | "none";
  /** Flowcharts: gap between nodes of a rank, in px. */
  nodeSpacing?: number;
  /** Flowcharts: gap between ranks, in px. */
  rankSpacing?: number;
  /** A title drawn above the diagram; defaults to the definition's own title. */
  title?: string;
}

export type MermaidDiagramResult =
  | {
      type: string;
      editable: boolean;
      elements: unknown[];
      files: Record<string, { id: string; mimeType: string; dataURL: string; created: number }>;
      /** What the layout check found in the diagram (at most 10). */
      layoutIssues: LayoutIssue[];
      /** What a diagram spec asked for that was left out, such as an edge to an unknown node. */
      warnings?: string[];
    }
  | { error: string };

/** A layout problem `checkScene` found, and how to fix it. */
export interface LayoutIssue {
  type: string;
  severity: "error" | "warning";
  elementIds: string[];
  message: string;
  /** "generator" when it involves a generated diagram, chart or table; "freeform" otherwise. */
  source?: "generator" | "freeform";
}

export interface CheckSceneOptions {
  /** Only report issues that involve one of these elements. */
  elementIds?: string[];
  /** Only check this frame and what's in it. */
  frameId?: string;
  /** Most issues to list; `total` counts them all. */
  maxIssues?: number;
  /** Stop checking after this long, in ms; the result then says it is incomplete. */
  budgetMs?: number;
}

export interface CheckSceneResult {
  issues: LayoutIssue[];
  total: number;
}

export type ConvertSkeletonsResult =
  | {
      elements: unknown[];
      /** What was done differently than the input asked, such as a shape grown to fit its label. */
      warnings: { type: string; message: string }[];
    }
  | { error: string };

/** Fields only element skeletons have: elements as Excalidraw stores them never do. */
const SKELETON_FIELDS = ["tempId", "label", "start", "end"];

/**
 * Whether an element is a skeleton the CLI converts: one without an id, or with a field only
 * skeletons have. Elements with an id and none of those are sent as they are, as before.
 */
export const isSkeletonElement = (element: unknown) =>
  !!element &&
  typeof element === "object" &&
  (typeof (element as { id?: unknown }).id !== "string" || SKELETON_FIELDS.some((field) => field in element));

/** A diagram spec, as the Excalidraw+ MCP's create_diagram takes it (checked by src/diagram-spec.ts). */
export interface DiagramSpecInput {
  title?: string;
  direction?: "DOWN" | "RIGHT";
  style?: "excalidraw" | "clean";
  layerSpacing?: number;
  nodeSpacing?: number;
  nodes: {
    id: string;
    label: string;
    kind?: "default" | "service" | "database" | "queue" | "client" | "external" | "warning" | "decision" | "terminal" | "note";
    group?: string;
  }[];
  groups?: { id: string; label?: string }[];
  edges: {
    from: string;
    to: string;
    label?: string;
    startArrowhead?: string;
    endArrowhead?: string;
    kind?: "default" | "success" | "failure" | "warning" | "info";
  }[];
}
