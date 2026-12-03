// Excalidraw+'s MCP create_diagram (libs/server/scene-write, diagram.compile.ts): a semantic graph
// of nodes, groups and edges as a Mermaid flowchart, laid out like any other, with its edges styled
// afterwards. The CLI checks the input in Node (src/diagram-spec.ts).
import { COLOR_PALETTE } from "@excalidraw/common";

import type { DiagramSpecInput as DiagramLayoutInput } from "./api";
import type { MermaidSkeleton } from "./mermaid-layout";

type DiagramNodeKind = NonNullable<DiagramLayoutInput["nodes"][number]["kind"]>;
const EDGE_KINDS = ["default", "success", "failure", "warning", "info"] as const;

/** Node kinds as Mermaid shapes; colors come from the shared Mermaid theme's classes. */
const KIND_SHAPES: Record<DiagramNodeKind, [open: string, close: string]> = {
  default: ["(", ")"],
  service: ["(", ")"],
  client: ["(", ")"],
  external: ["(", ")"],
  warning: ["(", ")"],
  queue: ["(", ")"],
  note: ["[", "]"],
  database: ["[(", ")]"],
  decision: ["{", "}"],
  terminal: ["([", "])"],
};

const EDGE_KIND_COLORS: Record<(typeof EDGE_KINDS)[number], string | undefined> = {
  default: undefined,
  success: COLOR_PALETTE.green[4],
  failure: COLOR_PALETTE.red[4],
  warning: COLOR_PALETTE.yellow[4],
  info: COLOR_PALETTE.blue[4],
};

/**
 * A Mermaid string literal of plain text: `#` starts entity codes, `"` ends
 * the string, and `<` would start inline HTML.
 */
const quote = (text: string) =>
  `"${text
    .replace(/#/g, "#35;")
    .replace(/"/g, "#quot;")
    .replace(/</g, "#lt;")
    .replace(/\r?\n/g, "<br>")}"`;

export interface CompiledDiagram {
  definition: string;
  nodeIdByMermaidId: Map<string, string>;
  groupIdByMermaidId: Map<string, string>;
  edges: Array<{ from: string; to: string; edge: DiagramLayoutInput["edges"][number] }>;
  warnings: string[];
}

/** Semantic nodes, groups and edges as a Mermaid flowchart with safe generated ids. */
export function compileDiagramToMermaid(input: DiagramLayoutInput): CompiledDiagram {
  const warnings: string[] = [];
  const mermaidIdByNodeId = new Map(input.nodes.map((node, index) => [node.id, `n${index}`]));
  const groups = input.groups ?? [];
  const mermaidIdByGroupId = new Map(groups.map((group, index) => [group.id, `g${index}`]));
  const nodeLine = (node: DiagramLayoutInput["nodes"][number]) => {
    const kind = node.kind ?? "default";
    const [open, close] = KIND_SHAPES[kind];
    const className = kind === "default" || kind === "decision" || kind === "terminal" ? "" : kind;
    return `${mermaidIdByNodeId.get(node.id)}${open}${quote(node.label)}${close}${className ? `:::${className}` : ""}`;
  };

  const lines = [`flowchart ${input.direction === "RIGHT" ? "LR" : "TD"}`];

  for (const group of groups) {
    const members = input.nodes.filter((node) => node.group === group.id);

    if (!members.length) {
      warnings.push(`Skipped group ${group.id} because no node references it.`);
      continue;
    }

    lines.push(`subgraph ${mermaidIdByGroupId.get(group.id)}[${quote(group.label || " ")}]`);
    lines.push(...members.map((node) => `  ${nodeLine(node)}`));
    lines.push("end");
  }

  for (const node of input.nodes) {
    if (node.group && mermaidIdByGroupId.has(node.group)) {
      continue;
    }

    if (node.group) {
      warnings.push(
        `Node ${node.id} references unknown group ${node.group}; it was placed outside any group.`,
      );
    }

    lines.push(nodeLine(node));
  }

  const edges: CompiledDiagram["edges"] = [];

  for (const edge of input.edges) {
    const from = mermaidIdByNodeId.get(edge.from);
    const to = mermaidIdByNodeId.get(edge.to);

    if (!from || !to) {
      warnings.push(
        `Skipped edge ${edge.from}->${edge.to} because it references an unknown node id.`,
      );
      continue;
    }

    lines.push(`${from} -->${edge.label ? `|${quote(edge.label)}|` : ""} ${to}`);
    edges.push({ from, to, edge });
  }

  return {
    definition: lines.join("\n"),
    nodeIdByMermaidId: new Map([...mermaidIdByNodeId].map(([id, mermaidId]) => [mermaidId, id])),
    groupIdByMermaidId: new Map([...mermaidIdByGroupId].map(([id, mermaidId]) => [mermaidId, id])),
    edges,
    warnings,
  };
}

/**
 * Finds each compiled edge's arrow skeleton (the converter keeps one arrow
 * per edge, in order, between the same node pair) and applies the edge's
 * arrowheads and outcome color.
 */
export function styleEdges(skeletons: MermaidSkeleton[], compiled: CompiledDiagram): number[] {
  const used = new Set<number>();

  return compiled.edges.map(({ from, to, edge }) => {
    const index = skeletons.findIndex(
      (skeleton, position) =>
        !used.has(position) &&
        skeleton.type === "arrow" &&
        skeleton.start?.id === from &&
        skeleton.end?.id === to,
    );

    if (index === -1) {
      return -1;
    }

    used.add(index);
    const arrow = skeletons[index];
    const color = EDGE_KIND_COLORS[edge.kind ?? "default"];

    arrow.startArrowhead = edge.startArrowhead ?? null;
    arrow.endArrowhead = edge.endArrowhead === "none" ? null : (edge.endArrowhead ?? "triangle");

    if (color) {
      arrow.strokeColor = color;
      if (arrow.label) {
        arrow.label = { ...arrow.label, strokeColor: color };
      }
    }

    return index;
  });
}

