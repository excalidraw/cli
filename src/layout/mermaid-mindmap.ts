import { COLOR_PALETTE, getFontString, getLineHeight } from "@excalidraw/common";
import { measureText, normalizeText, wrapText } from "@excalidraw/element";

import type { ParsedDiagramModel } from "pele/lazy";
import type { AddElementSkeleton } from "./elements";

/**
 * Mermaid `mindmap` as an editable, two-sided mind map: the central idea in
 * the middle, its branches split between the right and the left side
 * (balanced by height, clockwise from the top right), each side a tidy tree
 * growing outward. Every branch has its own hue; connectors are curves bound
 * to both nodes, so the map stays connected when nodes move.
 */

type MindmapModel = Extract<ParsedDiagramModel, { type: "mindmap" }>;

/** A node of Pele's mindmap model (the parts used here). */
interface MindmapNode {
  id: number;
  nodeId: string;
  descr: string;
  /** Mermaid's node shape: 0 default, 1 rounded, 2 square, 3 circle, 4 cloud, 5 bang, 6 hexagon. */
  type: number;
  children: MindmapNode[];
}

type Hue = "blue" | "orange" | "green" | "grape" | "cyan" | "pink" | "teal" | "yellow";

/** Branch hues in order; violet is the center's. */
const BRANCH_HUES: Hue[] = ["blue", "orange", "green", "grape", "cyan", "pink", "teal", "yellow"];
const ROOT_HUE = "violet";
const TEXT_COLOR = COLOR_PALETTE.black;
const FONT_FAMILY = 5;

/** Per depth (0 = center): font size, widest text before wrapping, padding. */
const LEVELS = [
  { fontSize: 28, maxTextWidth: 240, padX: 28, padY: 18 },
  { fontSize: 22, maxTextWidth: 220, padX: 20, padY: 12 },
  { fontSize: 18, maxTextWidth: 200, padX: 16, padY: 10 },
];
const MIN_NODE_WIDTH = 72;
/** Horizontal gap from the center to its branches, and from a node to its children. */
const ROOT_GAP = 90;
const BRANCH_GAP = 56;
/** Vertical gap between the first-level branches, and between deeper siblings. */
const BRANCH_SPACING = 32;
const SIBLING_SPACING = 14;
/** Shapes Mermaid draws round: circle, cloud, bang. */
const ROUND_SHAPES = new Set([3, 4, 5]);

const levelOf = (depth: number) => LEVELS[Math.min(depth, LEVELS.length - 1)];

interface Placed {
  node: MindmapNode;
  key: string;
  depth: number;
  hue: Hue | typeof ROOT_HUE;
  text: string;
  width: number;
  height: number;
  /** Height of the node and everything below it, laid out. */
  treeHeight: number;
  children: Placed[];
  x: number;
  y: number;
  side: "left" | "right";
}

function measure(node: MindmapNode, depth: number, key: string, hue: Placed["hue"]): Placed {
  const { fontSize, maxTextWidth, padX, padY } = levelOf(depth);
  const font = getFontString({ fontSize, fontFamily: FONT_FAMILY });
  const text = wrapText(
    normalizeText(node.descr.replace(/<br\s*\/?>/gi, "\n")),
    font,
    maxTextWidth,
  );
  const metrics = measureText(text, font, getLineHeight(FONT_FAMILY));
  // An ellipse holds its label in the inscribed rectangle
  const share = ROUND_SHAPES.has(node.type) ? Math.SQRT1_2 : 1;

  return {
    node,
    key,
    depth,
    hue,
    text,
    width: Math.max(MIN_NODE_WIDTH, Math.ceil((metrics.width + 2 * padX) / share)),
    height: Math.ceil((metrics.height + 2 * padY) / share),
    treeHeight: 0,
    children: [],
    x: 0,
    y: 0,
    side: "right",
  };
}

const spacingBelow = (depth: number) => (depth === 0 ? BRANCH_SPACING : SIBLING_SPACING);

/** Measures a branch and lays out the heights of its subtrees. */
function measureTree(
  node: MindmapNode,
  depth: number,
  hue: Placed["hue"],
  keyOf: (node: MindmapNode) => string,
): Placed {
  const placed = measure(node, depth, keyOf(node), hue);
  placed.children = node.children.map((child, index) =>
    measureTree(
      child,
      depth + 1,
      depth === 0 ? BRANCH_HUES[index % BRANCH_HUES.length] : hue,
      keyOf,
    ),
  );
  const childrenHeight =
    placed.children.reduce((sum, child) => sum + child.treeHeight, 0) +
    spacingBelow(depth) * Math.max(0, placed.children.length - 1);
  placed.treeHeight = Math.max(placed.height, childrenHeight);
  return placed;
}

/** Places a node with its inner edge at `edgeX`, centered on `centerY`, and its subtree outward. */
function placeTree(placed: Placed, side: Placed["side"], edgeX: number, centerY: number) {
  placed.side = side;
  placed.x = side === "right" ? edgeX : edgeX - placed.width;
  placed.y = centerY - placed.height / 2;
  stackChildren(
    placed.children,
    side,
    side === "right" ? placed.x + placed.width + BRANCH_GAP : placed.x - BRANCH_GAP,
    centerY,
    spacingBelow(placed.depth),
  );
}

function stackChildren(
  children: Placed[],
  side: Placed["side"],
  edgeX: number,
  centerY: number,
  spacing: number,
) {
  const total =
    children.reduce((sum, child) => sum + child.treeHeight, 0) +
    spacing * Math.max(0, children.length - 1);
  let top = centerY - total / 2;

  for (const child of children) {
    placeTree(child, side, edgeX, top + child.treeHeight / 2);
    top += child.treeHeight + spacing;
  }
}

/**
 * The first `count` branches go right, the rest left: the split whose sides
 * differ least in height (more on the right on a tie).
 */
function splitBranches(branches: Placed[]): number {
  if (branches.length < 2) {
    return branches.length;
  }

  const height = (list: Placed[]) =>
    list.reduce((sum, branch) => sum + branch.treeHeight, 0) +
    BRANCH_SPACING * Math.max(0, list.length - 1);
  let best = Math.ceil(branches.length / 2);
  let bestDifference = Infinity;

  for (let count = 1; count < branches.length; count++) {
    const difference = Math.abs(height(branches.slice(0, count)) - height(branches.slice(count)));
    if (
      difference < bestDifference - 0.5 ||
      (Math.abs(difference - bestDifference) <= 0.5 && count > best)
    ) {
      best = count;
      bestDifference = difference;
    }
  }

  return best;
}

const flatten = (placed: Placed): Placed[] => [placed, ...placed.children.flatMap(flatten)];

/** Smoothstep samples: a curve that leaves and arrives horizontally. */
const CURVE_STEPS = [0, 0.156, 0.5, 0.844, 1];

export interface MindmapLayoutOptions {
  /** "none" draws the map in black and white. */
  colors?: "auto" | "none";
}

/**
 * Skeletons for a mindmap model: shapes keyed by their Mermaid node id
 * (unique), and curved connectors referencing them by `start`/`end`.
 */
export function layoutMindmap(
  model: ParsedDiagramModel,
  options: MindmapLayoutOptions = {},
): AddElementSkeleton[] {
  const root = (model as MindmapModel).nodes[0] as unknown as MindmapNode | undefined;

  if (!root) {
    return [];
  }

  // Mermaid ids repeat when nodes are plain text ("Pricing" twice)
  const seen = new Map<string, number>();
  const keys = new Map<MindmapNode, string>();
  const keyOf = (node: MindmapNode) => {
    let key = keys.get(node);
    if (!key) {
      const count = seen.get(node.nodeId) ?? 0;
      seen.set(node.nodeId, count + 1);
      key = count ? `${node.nodeId}__${count + 1}` : node.nodeId;
      keys.set(node, key);
    }
    return key;
  };

  const tree = measureTree(root, 0, ROOT_HUE, keyOf);
  const rightCount = splitBranches(tree.children);
  const right = tree.children.slice(0, rightCount);
  // Clockwise: the left side runs from the bottom up
  const left = tree.children.slice(rightCount).reverse();

  tree.x = -tree.width / 2;
  tree.y = -tree.height / 2;
  stackChildren(right, "right", tree.x + tree.width + ROOT_GAP, 0, BRANCH_SPACING);
  stackChildren(left, "left", tree.x - ROOT_GAP, 0, BRANCH_SPACING);

  const colored = options.colors !== "none";
  const shapes: AddElementSkeleton[] = [];
  const connectors: AddElementSkeleton[] = [];

  for (const placed of flatten(tree)) {
    const palette = COLOR_PALETTE[placed.hue];
    const isRoot = placed.depth === 0;
    const backgroundColor = !colored ? "transparent" : placed.depth <= 1 ? palette[1] : palette[0];
    const strokeColor = colored ? palette[4] : TEXT_COLOR;

    shapes.push({
      type: ROUND_SHAPES.has(placed.node.type) ? "ellipse" : "rectangle",
      id: placed.key,
      x: placed.x,
      y: placed.y,
      width: placed.width,
      height: placed.height,
      backgroundColor,
      fillStyle: "solid",
      strokeColor,
      strokeWidth: isRoot ? 4 : placed.depth === 1 ? 2 : 1,
      // Square nodes ([text]) keep their corners
      ...(placed.node.type === 2 ? {} : { roundness: { type: 3 } }),
      label: {
        text: placed.text,
        fontSize: levelOf(placed.depth).fontSize,
        fontFamily: FONT_FAMILY,
        strokeColor: TEXT_COLOR,
      },
    } as unknown as AddElementSkeleton);

    // Connectors leave the parent's facing side, spread so they don't stack
    const children = placed.children;
    for (const side of ["right", "left"] as const) {
      const sideChildren = children.filter((child) => child.side === side);
      const spread = Math.min(placed.height * 0.5, (sideChildren.length - 1) * 10);

      for (const [index, child] of sideChildren.entries()) {
        const startX = side === "right" ? placed.x + placed.width : placed.x;
        const startY =
          placed.y +
          placed.height / 2 +
          (sideChildren.length > 1
            ? -spread / 2 + (spread * index) / (sideChildren.length - 1)
            : 0);
        const endX = side === "right" ? child.x : child.x + child.width;
        const endY = child.y + child.height / 2;
        const dx = endX - startX;
        const dy = endY - startY;

        connectors.push({
          type: "arrow",
          id: `${placed.key}__to__${child.key}`,
          x: startX,
          y: startY,
          points: CURVE_STEPS.map((step, position) => [
            dx * [0, 0.25, 0.5, 0.75, 1][position],
            dy * step,
          ]),
          roundness: { type: 2 },
          startArrowhead: null,
          endArrowhead: null,
          strokeColor: colored ? COLOR_PALETTE[child.hue][4] : TEXT_COLOR,
          strokeWidth: placed.depth === 0 ? 2 : 1,
          start: { id: placed.key },
          end: { id: child.key },
        } as unknown as AddElementSkeleton);
      }
    }
  }

  return [...shapes, ...connectors];
}
