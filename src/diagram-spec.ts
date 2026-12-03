// The input of `excalidraw diagram`: a semantic graph, as the Excalidraw+ MCP's create_diagram takes it
// (libs/server/scene-write, diagram.compile.ts), checked before a browser starts. src/layout compiles
// it to a Mermaid flowchart and lays it out.
import { z } from "zod/v4";

const diagramIdSchema = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[A-Za-z0-9_.:-]+$/);

export const NODE_KINDS = [
  "default",
  "service",
  "database",
  "queue",
  "client",
  "external",
  "warning",
  "decision",
  "terminal",
  "note",
] as const;

export type DiagramNodeKind = (typeof NODE_KINDS)[number];

const ARROWHEADS = [
  "arrow",
  "bar",
  "circle",
  "circle_outline",
  "triangle",
  "triangle_outline",
  "diamond",
  "diamond_outline",
  "cardinality_one",
  "cardinality_many",
  "cardinality_one_or_many",
  "cardinality_exactly_one",
  "cardinality_zero_or_one",
  "cardinality_zero_or_many",
] as const;

const EDGE_KINDS = ["default", "success", "failure", "warning", "info"] as const;

/** Most edges one diagram takes. */
export const MAX_DIAGRAM_EDGES = 250;

/** One create_diagram edge. */
export const diagramEdgeSchema = z.object({
  from: z.string().min(1).describe("Source node id"),
  to: z.string().min(1).describe("Target node id"),
  label: z
    .string()
    .max(120)
    .optional()
    .describe("Optional edge label, e.g. an event name, API path, or condition"),
  startArrowhead: z
    .enum(ARROWHEADS)
    .optional()
    .describe("Arrowhead at the SOURCE end. Default: none. See endArrowhead."),
  endArrowhead: z
    .enum(["none", ...ARROWHEADS])
    .optional()
    .describe(
      "Arrowhead at the TARGET end. Default: triangle (a small filled head). arrow = a wide open head; triangle_outline = inheritance or an implemented interface; diamond_outline/diamond = aggregation/composition; bar = blocker; cardinality_* = entity-relationship ends (prefer create_mermaid_diagram with erDiagram for real ER diagrams).",
    ),
  kind: z
    .enum(EDGE_KINDS)
    .optional()
    .describe(
      "Arrow color by OUTCOME, not by the literal yes/no: success (green) reaches the goal, failure (red) real errors or blocked paths, warning (amber) retries/pending, info (blue) notable data flows. Default: neutral.",
    ),
});

/**
 * create_diagram's fields that shape the diagram itself, without where it
 * goes in a scene.
 */
export const diagramLayoutShape = {
  title: z.string().optional().describe("Optional title drawn above the diagram"),
  direction: z
    .enum(["DOWN", "RIGHT"])
    .optional()
    .describe(
      "Main reading direction. DOWN for workflows, flowcharts, and architecture with groups; RIGHT for a short chain or pipeline (a row of about 8 nodes at most). Default: DOWN.",
    ),
  style: z
    .enum(["excalidraw", "clean"])
    .optional()
    .describe(
      "Visual style. 'excalidraw' keeps the hand-drawn look, 'clean' uses straight strokes and arrows and Nunito text. Default: excalidraw.",
    ),
  layerSpacing: z
    .number()
    .min(32)
    .max(400)
    .optional()
    .describe("Gap between layers (ranks) in px. Default: 72."),
  nodeSpacing: z
    .number()
    .min(24)
    .max(300)
    .optional()
    .describe("Gap between sibling nodes in a layer in px. Default: 60."),
  nodes: z
    .array(
      z.object({
        id: diagramIdSchema.describe("Stable semantic node id referenced by edges"),
        label: z
          .string()
          .min(1)
          .max(300)
          .describe("Node label. Keep it short; use \\n for intentional line breaks."),
        kind: z
          .enum(NODE_KINDS)
          .optional()
          .describe(
            "Semantic category controlling shape and color. decision renders a diamond, terminal a pill (start/end), database a green box, note a sticky note (comments, assumptions, open questions attached to other nodes).",
          ),
        group: z
          .string()
          .optional()
          .describe("Optional group id this node belongs to (system boundary, team, zone)."),
      }),
    )
    .min(1)
    .max(150)
    .describe("Semantic graph nodes. The tool sizes and positions them automatically."),
  groups: z
    .array(
      z.object({
        id: diagramIdSchema.describe("Stable group id referenced from node.group"),
        label: z.string().max(120).optional().describe("Group boundary label"),
      }),
    )
    .max(24)
    .optional()
    .describe("Optional group boundaries (systems, teams, trust zones) drawn around member nodes."),
  edges: z.array(diagramEdgeSchema).max(MAX_DIAGRAM_EDGES).describe("Directed edges."),
};

export const DiagramSpecSchema = z.object(diagramLayoutShape).superRefine((spec, context) => {
  const problem = findDuplicateIds(spec);
  if (problem) {
    context.issues.push({ code: "custom", message: problem, input: spec });
  }
});

export type DiagramSpec = z.infer<typeof DiagramSpecSchema>;


/** Why the spec's ids clash, if they do: node ids, and group ids, must be unique and distinct. */
function findDuplicateIds(input: Pick<DiagramSpec, "nodes" | "groups">): string | undefined {
  const nodeIds = new Set<string>();

  for (const node of input.nodes) {
    if (nodeIds.has(node.id)) {
      return `Duplicate node id '${node.id}'. Node ids must be unique.`;
    }

    nodeIds.add(node.id);
  }

  const groupIds = new Set<string>();

  for (const group of input.groups ?? []) {
    if (groupIds.has(group.id)) {
      return `Duplicate group id '${group.id}'. Group ids must be unique.`;
    }

    if (nodeIds.has(group.id)) {
      return `Group id '${group.id}' collides with a node id. Use distinct ids.`;
    }

    groupIds.add(group.id);
  }

  return undefined;
}
