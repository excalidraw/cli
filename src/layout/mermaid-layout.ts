// Excalidraw+'s MCP Mermaid layout (libs/server/scene-write, mermaid.layout.ts): after Pele lays a
// diagram out, its arrows are re-routed so they cross less, share ports less, and don't run
// through titles or each other; flowchart edges become elbow arrows bound to their shapes.
import {
  calculateFixedPointForElbowArrowBinding,
  getGlobalFixedPointForBindableElement,
  updateElbowArrowPoints,
} from "@excalidraw/element";
import { convertElements, randomId as nanoid, refreshBoundArrows } from "./elements";
import { measureTextLineWidth } from "./text";
import { convertMermaid } from "./mermaid-convert";
import { applyMermaidEdgeStyles, applyMermaidTheme } from "./mermaid-theme";

import type { MermaidConversion, MermaidConvertOptions, PlainMermaidConversion } from "./mermaid-convert";
import type { AddElementSkeleton } from "./elements";
import type { ExcalidrawElement } from "./elements";

/** The routing passes, in the order they run; a build can skip some, to compare. */
export type McpRoutingPass =
  | "straightenOrthogonalRoutes"
  | "separateOpposingEdges"
  | "spreadSharedPorts"
  | "simplifyRoutes"
  | "spreadParallelRuns"
  | "separateOverlappingRuns";

/** The editor's code runs as is in the browser; Excalidraw+ shims `window` for it in Node. */
const withWindowPolyfill = <T>(fn: () => T): T => fn();

/** The converter's skeletons, loosely typed: they're rewritten before conversion. */
export type MermaidSkeleton = {
  type: string;
  id?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  points?: number[][];
  start?: { id?: string };
  end?: { id?: string };
  groupIds?: string[];
  /** A frame's elements. */
  children?: string[];
  fileId?: string;
  strokeColor?: string;
  label?: { text?: string; strokeColor?: string; fontSize?: number; labelPosition?: number };
  [key: string]: unknown;
};

/** How long each step of a build took, in order (`step` is a routing pass or another step). */
export interface MermaidBuildProfile {
  timings: { step: string; ms: number }[];
  /** Routing passes to leave out, to compare a route with and without them. */
  skip?: ReadonlySet<McpRoutingPass>;
  /**
   * Set by `convertReferencedSkeletons`: the canonical input after unsupported
   * bindings are deferred, before elbow bindings are removed for the editor's
   * converter, and the arrow ends bound afterwards (the MCP lab's fixtures).
   */
  converterInput?: { skeletons: MermaidSkeleton[]; deferred: DeferredBinding[] };
}

function timed<T>(profile: MermaidBuildProfile | undefined, step: string, run: () => T): T {
  if (!profile) {
    return run();
  }

  const start = performance.now();
  const result = run();
  profile.timings.push({ step, ms: performance.now() - start });
  return result;
}

export interface MermaidBuildOptions extends MermaidConvertOptions {
  definition: string;
  style?: "excalidraw" | "clean";
  /** Adjusts the (themed) skeletons, still keyed by Mermaid ids, before conversion. */
  customize?: (skeletons: MermaidSkeleton[]) => void;
  /** Collects step timings (the admin MCP playground); writes never pass it. */
  profile?: MermaidBuildProfile;
}

/** A sync build carries Pele's model; one from the compute thread only its type and title. */
export interface MermaidBuild<Conversion extends PlainMermaidConversion = MermaidConversion> {
  conversion: Conversion;
  editable: boolean;
  /** Fresh ids, in the converter's coordinates. */
  skeletons: MermaidSkeleton[];
  /** Element id per Mermaid id (nodes, subgraphs; the first arrow per node pair). */
  elementIdByMermaidId: Map<string, string>;
  /** Element id per converter skeleton, in `conversion.skeletons` order. */
  elementIdBySkeletonIndex: (string | undefined)[];
  /** Image renders (non-editable diagram types), keyed by their fresh file id. */
  files?: Record<string, { id: string; mimeType: string; dataURL: string; created: number }>;
}

/**
 * What generated a diagram, stored with it (`customData.mcpDiagram`) so a
 * later conversation can read it back (get_diagram), edit it, and regenerate
 * the diagram in place.
 */
export interface DiagramSource {
  tool: "create_mermaid_diagram" | "create_diagram";
  /** The Mermaid definition (create_mermaid_diagram). */
  mermaid?: string;
  /** The semantic input (create_diagram), without placement fields. */
  input?: Record<string, unknown>;
  /** Layout and style options it was drawn with. */
  options?: Record<string, unknown>;
}

/** The options that were set, for storing with a diagram. */
export function definedOptions(options: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined));
}

/** `customData.mcpDiagram`: the source plus what it produced. */
export interface StoredDiagram extends DiagramSource {
  type: string;
  title: string | null;
  editable: boolean;
}

/** A change to a stored Mermaid definition: `find` must occur in it exactly once. */
export interface DiagramEdit {
  find: string;
  replace: string;
}

/**
 * The converter keys elements by Mermaid ids ("A", "Backend"), which repeat
 * across diagrams. Give every element and group a fresh id, keeping the
 * Mermaid id for the output.
 */
function remapIds(skeletons: MermaidSkeleton[], fileIds: Map<string, string>) {
  // Arrows between the same two nodes share an id ("a_b"), so every skeleton
  // gets its own; references (to nodes, which are unique) use the first.
  const newIds = skeletons.map((skeleton) => (skeleton.id ? nanoid() : undefined));
  const elementIds = new Map<string, string>();
  const groupIds = new Map<string, string>();

  for (const [index, skeleton] of skeletons.entries()) {
    if (skeleton.id && !elementIds.has(skeleton.id)) {
      elementIds.set(skeleton.id, newIds[index]!);
    }
  }

  const remapRef = (ref: { id?: string } | undefined) =>
    ref?.id && elementIds.has(ref.id) ? { ...ref, id: elementIds.get(ref.id) } : ref;

  const remapped = skeletons.map((skeleton, index) => ({
    ...skeleton,
    ...(skeleton.id ? { id: newIds[index] } : {}),
    ...(skeleton.start ? { start: remapRef(skeleton.start) } : {}),
    ...(skeleton.end ? { end: remapRef(skeleton.end) } : {}),
    ...(skeleton.children
      ? { children: skeleton.children.map((id) => elementIds.get(id) ?? id) }
      : {}),
    ...(skeleton.groupIds
      ? {
          groupIds: skeleton.groupIds.map((groupId) => {
            if (!groupIds.has(groupId)) {
              groupIds.set(groupId, nanoid());
            }
            return groupIds.get(groupId)!;
          }),
        }
      : {}),
    ...(skeleton.fileId && fileIds.has(skeleton.fileId)
      ? { fileId: fileIds.get(skeleton.fileId) }
      : {}),
  }));

  return { skeletons: remapped, elementIds, newIds };
}

// convertToExcalidrawElements binds `start`/`end` references only to these
// (it crashes on others, e.g. a sticky note); the rest are bound after it.
const CONVERTER_BINDABLE_TYPES = new Set(["rectangle", "ellipse", "diamond", "text"]);

export type DeferredBinding = { arrowId: string; side: "start" | "end"; targetId: string };

function deferUnsupportedBindings(skeletons: MermaidSkeleton[]) {
  const typeById = new Map(skeletons.map((skeleton) => [skeleton.id, skeleton.type]));
  const deferred: DeferredBinding[] = [];

  const detached = skeletons.map((skeleton) => {
    let next = skeleton;

    for (const side of ["start", "end"] as const) {
      const targetId = next[side]?.id;
      const targetType = targetId ? typeById.get(targetId) : undefined;

      if (targetId && skeleton.id && targetType && !CONVERTER_BINDABLE_TYPES.has(targetType)) {
        deferred.push({ arrowId: skeleton.id, side, targetId });
        next = { ...next, [side]: undefined };
      }
    }

    return next;
  });

  return { skeletons: detached, deferred };
}

/**
 * Binds deferred arrow ends to their target at the point the route ends on,
 * then lets the editor's binding update move the ends onto the targets'
 * outlines: a sticky note is larger than the box Pele routed to, so the
 * route ends inside it.
 */
function applyDeferredBindings(
  elements: ExcalidrawElement[],
  deferred: DeferredBinding[],
): ExcalidrawElement[] {
  const byId = new Map(elements.map((element) => [element.id, element]));
  const clamp = (value: number) => Math.min(1, Math.max(0, Number(value.toFixed(4))));

  for (const { arrowId, side, targetId } of deferred) {
    const arrow = byId.get(arrowId);
    const target = byId.get(targetId);

    if (!arrow || arrow.type !== "arrow" || !target) {
      continue;
    }

    const point = side === "start" ? arrow.points[0] : arrow.points[arrow.points.length - 1];
    const binding = {
      elementId: targetId,
      fixedPoint: [
        clamp((arrow.x + point[0] - target.x) / target.width),
        clamp((arrow.y + point[1] - target.y) / target.height),
      ],
      mode: "orbit",
    };

    Object.assign(arrow, side === "start" ? { startBinding: binding } : { endBinding: binding });
    Object.assign(target, {
      boundElements: [
        ...(target.boundElements ?? []).filter((bound) => bound.id !== arrowId),
        { id: arrowId, type: "arrow" },
      ],
    });
  }

  return deferred.length
    ? refreshBoundArrows(
        elements,
        deferred.map(({ targetId }) => targetId),
      ).elements
    : elements;
}

const SUBGRAPH_TITLE_INSET = 12;

function crossesBox(
  arrow: MermaidSkeleton,
  box: { x1: number; y1: number; x2: number; y2: number },
) {
  const points = (arrow.points ?? []).map(([px, py]) => [(arrow.x ?? 0) + px, (arrow.y ?? 0) + py]);

  return points.slice(1).some(([x2, y2], index) => {
    const [x1, y1] = points[index];
    const steps = Math.max(1, Math.ceil(Math.hypot(x2 - x1, y2 - y1) / 4));

    for (let step = 0; step <= steps; step++) {
      const x = x1 + ((x2 - x1) * step) / steps;
      const y = y1 + ((y2 - y1) * step) / steps;
      if (x > box.x1 && x < box.x2 && y > box.y1 && y < box.y2) {
        return true;
      }
    }

    return false;
  });
}

/**
 * Subgraph titles sit centered on the top edge, right where edges entering
 * the subgraph from above cross them. Each title goes to the first corner no
 * edge passes through and no shape inside covers: the top-left (where
 * Excalidraw frames and groups have theirs), the top-right, then the bottom
 * ones (as far in as the title is from the top). Not a spot along an edge,
 * which no longer reads as the group's, but for the top edge's center when the
 * subgraph's height isn't known. A title too wide for a corner stays centered.
 * When every corner is crossed, the subgraph grows down by a band for the
 * title, if only edges leaving the subgraph cross that band and it stays clear
 * of other shapes and inside the subgraphs around it; failing that, the title
 * stays at the top-left.
 */
function placeSubgraphTitles(skeletons: MermaidSkeleton[]) {
  const byId = new Map(skeletons.map((skeleton) => [skeleton.id, skeleton]));
  const arrows = skeletons.filter((skeleton) => skeleton.type === "arrow" && skeleton.points);
  // only an arrow whose box overlaps a spot can cross it (crossesBox excludes the edges too)
  const arrowBoxes = new Map(
    arrows.map((arrow) => {
      const xs = absoluteRoute(arrow).map(([x]) => x);
      const ys = absoluteRoute(arrow).map(([, y]) => y);
      const box = {
        x1: Math.min(...xs),
        y1: Math.min(...ys),
        x2: Math.max(...xs),
        y2: Math.max(...ys),
      };
      return [arrow, box];
    }),
  );
  const crossesSpot = (box: Box) =>
    arrows.some((arrow) => boxesOverlap(arrowBoxes.get(arrow)!, box) && crossesBox(arrow, box));
  const shapes = skeletons.filter(
    (skeleton) => skeleton.type !== "arrow" && skeleton.width !== undefined,
  );

  for (const title of skeletons) {
    const subgraph = title.id?.endsWith("__title")
      ? byId.get(title.id.slice(0, -"__title".length))
      : undefined;

    if (
      subgraph?.x === undefined ||
      subgraph.width === undefined ||
      title.x === undefined ||
      title.y === undefined ||
      title.width === undefined ||
      title.height === undefined
    ) {
      continue;
    }

    const { y, width, height } = title;
    const bounded = subgraph.y !== undefined && subgraph.height !== undefined;
    const left = subgraph.x + SUBGRAPH_TITLE_INSET;
    const right = subgraph.x + subgraph.width - SUBGRAPH_TITLE_INSET - width;
    if (right < left) {
      // too wide for a corner's insets: centered, the way it came
      continue;
    }
    // the subgraphs around a title hold it, anything else is in its way
    const isFree = ({ x, y: spotY }: { x: number; y: number }) => {
      const box = { x1: x, y1: spotY, x2: x + width, y2: spotY + height };
      return (
        !crossesSpot(box) &&
        shapes.every(
          (shape) =>
            shape === title || boxHolds(getBox(shape), box) || !boxesOverlap(getBox(shape), box),
        )
      );
    };

    const candidates = [left, right, title.x].map((x) => ({ x, y }));
    if (bounded) {
      // the bottom edge, as far in as the title is from the top
      const bottom = subgraph.y! + subgraph.height! - (y - subgraph.y!) - height;
      candidates.splice(2, 1, { x: left, y: bottom }, { x: right, y: bottom });
    }
    const spot = candidates.find(isFree);
    if (spot) {
      Object.assign(title, spot);
      continue;
    }

    if (bounded) {
      const inset = y - subgraph.y!;
      const group = getBox(subgraph);
      const band = { ...group, y1: group.y2, y2: group.y2 + height + inset };
      const leaves = (arrow: MermaidSkeleton) =>
        [absoluteRoute(arrow)[0], absoluteRoute(arrow).at(-1)].some(
          (point) =>
            point && boxHolds(group, { x1: point[0], y1: point[1], x2: point[0], y2: point[1] }),
        );
      const bandFits =
        arrows.every((arrow) => leaves(arrow) || !crossesBox(arrow, band)) &&
        shapes.every((shape) => {
          const other = getBox(shape);
          return (
            shape === subgraph ||
            shape === title ||
            (boxHolds(other, group) ? boxHolds(other, band) : !boxesOverlap(other, band))
          );
        });
      const grownSpot = bandFits
        ? [left, right].map((x) => ({ x, y: group.y2 })).find(isFree)
        : undefined;
      if (grownSpot) {
        subgraph.height = subgraph.height! + height + inset;
        Object.assign(title, grownSpot);
        continue;
      }
    }

    Object.assign(title, candidates[0]);
  }
}

/** Whether `outer` holds all of `inner`. */
const boxHolds = (outer: Box, inner: Box) =>
  outer.x1 <= inner.x1 && outer.y1 <= inner.y1 && outer.x2 >= inner.x2 && outer.y2 >= inner.y2;

type Box = { x1: number; y1: number; x2: number; y2: number };

const getBox = ({ x = 0, y = 0, width = 0, height = 0 }: MermaidSkeleton): Box => ({
  x1: x,
  y1: y,
  x2: x + width,
  y2: y + height,
});

const isAxisAligned = (a: number[], b: number[]) =>
  Math.abs(a[0] - b[0]) < 0.5 || Math.abs(a[1] - b[1]) < 0.5;

const isOrthogonalRoute = (route: number[][]) =>
  route.every((point, index) => index === 0 || isAxisAligned(route[index - 1], point));

/** A route without the points in the middle of its straight runs. */
const dropStraightRunPoints = (route: number[][]) =>
  route.filter((point, index) => {
    const [before, after] = [route[index - 1], route[index + 1]];
    return (
      !before ||
      !after ||
      !(
        (Math.abs(before[0] - point[0]) < 0.5 && Math.abs(after[0] - point[0]) < 0.5) ||
        (Math.abs(before[1] - point[1]) < 0.5 && Math.abs(after[1] - point[1]) < 0.5)
      )
    );
  });

const segmentLengths = (route: number[][]) =>
  route.slice(1).map(([x, y], index) => Math.hypot(x - route[index][0], y - route[index][1]));

/** The point at a 0-1 fraction of a route's length. */
function pointAlong(route: number[][], fraction: number): number[] {
  const lengths = segmentLengths(route);
  let remaining = fraction * lengths.reduce((sum, length) => sum + length, 0);

  for (const [index, length] of lengths.entries()) {
    if (remaining <= length || index === lengths.length - 1) {
      const t = length ? Math.min(1, remaining / length) : 0;
      const [[x1, y1], [x2, y2]] = [route[index], route[index + 1]];
      return [x1 + (x2 - x1) * t, y1 + (y2 - y1) * t];
    }
    remaining -= length;
  }

  return route[0];
}

/** How far along a route (0-1, by length) the point of it closest to `point` is. */
function fractionAlong(route: number[][], [px, py]: number[]): number {
  const lengths = segmentLengths(route);
  const total = lengths.reduce((sum, length) => sum + length, 0);
  let closest = { distance: Infinity, at: 0 };
  let start = 0;

  for (const [index, length] of lengths.entries()) {
    const [[x1, y1], [x2, y2]] = [route[index], route[index + 1]];
    const t = length
      ? Math.max(0, Math.min(1, ((px - x1) * (x2 - x1) + (py - y1) * (y2 - y1)) / length ** 2))
      : 0;
    const distance = Math.hypot(x1 + (x2 - x1) * t - px, y1 + (y2 - y1) * t - py);
    if (distance < closest.distance) {
      closest = { distance, at: start + t * length };
    }
    start += length;
  }

  return total ? closest.at / total : 0.5;
}

const absoluteRoute = ({ x = 0, y = 0, points = [] }: MermaidSkeleton) =>
  points.map(([px, py]) => [x + px, y + py]);

/**
 * Sets an arrow's points (absolute) and the position and size they give it.
 * A route only adjusted keeps its label where it was (Pele places labels
 * clear of other edges), as close to it as the new route passes; a rerouted
 * one keeps it at the same share of its length.
 */
function setRoute(arrow: MermaidSkeleton, route: number[][], { rerouted = false } = {}) {
  const position = arrow.label?.labelPosition;
  if (!rerouted && arrow.label && typeof position === "number" && arrow.points?.length) {
    arrow.label = {
      ...arrow.label,
      labelPosition: fractionAlong(route, pointAlong(absoluteRoute(arrow), position)),
    };
  }

  const [originX, originY] = route[0];
  const xs = route.map(([x]) => x);
  const ys = route.map(([, y]) => y);
  Object.assign(arrow, {
    x: originX,
    y: originY,
    points: route.map(([x, y]) => [x - originX, y - originY]),
    width: Math.max(...xs) - Math.min(...xs),
    height: Math.max(...ys) - Math.min(...ys),
  });
}

/**
 * Pele routes flowchart edges orthogonally (curve: "step"), but the converter
 * attaches an edge to a diamond's or circle's outline toward its center,
 * which slants the leg into it, and splits long segments in two. A slanted
 * leg is straightened by moving its end along the node's side to where the
 * leg arrives (the editor binds it onto the outline from there), and split
 * points are dropped. A leg slanted in several pieces, or with a jog before
 * its stub, is replaced by one orthogonal leg onto the outline (see
 * `orthogonalLegInto`), so the arrow becomes an elbow arrow like the others.
 * Routes that stay slanted (self-loops, long diagonals, a curve the definition
 * asked for) are left alone.
 */
function straightenOrthogonalRoutes(skeletons: MermaidSkeleton[], nodeIds: ReadonlySet<string>) {
  const nodes = new Map(
    skeletons.flatMap((skeleton) =>
      skeleton.id && nodeIds.has(skeleton.id) && skeleton.type !== "arrow"
        ? [[skeleton.id, skeleton] as const]
        : [],
    ),
  );
  const boxes = new Map([...nodes].map(([id, node]) => [id, getBox(node)]));

  for (const arrow of skeletons) {
    if (
      arrow.type !== "arrow" ||
      (arrow.points?.length ?? 0) < 2 ||
      arrow.start?.id === arrow.end?.id
    ) {
      continue;
    }

    const route = dropStraightRunPoints(absoluteRoute(arrow));
    for (const [end, next, nodeId] of [
      [0, 1, arrow.start?.id],
      [route.length - 1, route.length - 2, arrow.end?.id],
    ] as const) {
      const box = nodeId ? boxes.get(nodeId) : undefined;
      if (!box || isAxisAligned(route[end], route[next])) {
        continue;
      }

      // The coordinate a vertical (0) or horizontal (1) leg keeps
      const axis =
        Math.abs(route[next][0] - route[end][0]) < Math.abs(route[next][1] - route[end][1]) ? 0 : 1;
      const [min, max] = axis === 0 ? [box.x1, box.x2] : [box.y1, box.y2];
      if (route[next][axis] > min && route[next][axis] < max) {
        route[end][axis] = route[next][axis];
      }
    }

    // without the points a straightened end left in a straight run, so the
    // later passes move a whole leg, not its last piece
    if (isOrthogonalRoute(route)) {
      setRoute(arrow, dropStraightRunPoints(route));
      continue;
    }

    let legged = route;
    for (const atEnd of [false, true]) {
      const node = nodes.get((atEnd ? arrow.end?.id : arrow.start?.id) ?? "");
      if (!node || !ROUND_SHAPES.has(node.type)) {
        continue;
      }
      const fromNode = atEnd ? [...legged].reverse() : legged;
      const straightened = orthogonalLegInto(fromNode, node);
      if (straightened) {
        legged = atEnd ? straightened.reverse() : straightened;
      }
    }
    if (isOrthogonalRoute(legged)) {
      setRoute(arrow, dropStraightRunPoints(legged));
    }
  }
}

/** Shapes the converter attaches edges to toward their center. */
const ROUND_SHAPES = new Set(["diamond", "ellipse"]);

/** How far past a shape's box a slanted leg into it may reach (Pele's ports spread less). */
const SLANTED_LEG_REACH = 60;

/**
 * An orthogonal leg into `shape` (a diamond or ellipse) at `route[0]`,
 * instead of its slanted pieces near the shape: from the first point after
 * them, straight on or with one turn onto the outline (in the direction the
 * slanted pieces mostly ran first), so Pele's spread ports are kept. Without
 * one, undefined.
 */
function orthogonalLegInto(route: number[][], shape: MermaidSkeleton): number[][] | undefined {
  const box = getBox(shape);
  const isNear = ([x, y]: number[]) =>
    x > box.x1 - SLANTED_LEG_REACH &&
    x < box.x2 + SLANTED_LEG_REACH &&
    y > box.y1 - SLANTED_LEG_REACH &&
    y < box.y2 + SLANTED_LEG_REACH;

  // the leg's last point: past the slanted segments near the shape
  let last = 0;
  for (let index = 0; index < route.length - 1 && isNear(route[index + 1]); index++) {
    if (!isAxisAligned(route[index], route[index + 1])) {
      last = index + 1;
    }
  }
  if (last === 0 || last === route.length - 1 || !isAxisAligned(route[last], route[last + 1])) {
    return undefined;
  }

  const [from, after] = [route[last], route[last + 1]];
  const runsVertically = Math.abs(from[0] - after[0]) < 0.5;
  const slantedVertically = Math.abs(from[0] - route[0][0]) < Math.abs(from[1] - route[0][1]);
  for (const vertical of slantedVertically ? [true, false] : [false, true]) {
    const onOutline = outlinePointToward(shape, from, vertical);
    // straight on, the leg runs the way the route goes on, not back over it
    const along = vertical ? 1 : 0;
    if (
      onOutline &&
      (vertical !== runsVertically ||
        Math.sign(from[along] - onOutline[along]) === Math.sign(after[along] - from[along]))
    ) {
      return [onOutline, ...route.slice(last)];
    }
  }
  return undefined;
}

/**
 * Where a vertical (or horizontal) line through `point` meets the outline of
 * a diamond or ellipse, on `point`'s side, when `point` is outside it and the
 * line meets a side clear of its corners. Otherwise undefined.
 */
function outlinePointToward(
  shape: MermaidSkeleton,
  point: number[],
  vertical: boolean,
): number[] | undefined {
  const [across, along] = vertical ? [0, 1] : [1, 0];
  const { x = 0, y = 0, width = 0, height = 0 } = shape;
  const center = [x + width / 2, y + height / 2];
  const half = [width / 2, height / 2];
  const offset = Math.abs(point[across] - center[across]) / half[across];
  // near a side corner the outline runs almost along the leg
  if (!(offset < 0.85)) {
    return undefined;
  }

  const reach = half[along] * (shape.type === "diamond" ? 1 - offset : Math.sqrt(1 - offset ** 2));
  const side = Math.sign(point[along] - center[along]);
  const onOutline = [...point];
  onOutline[along] = center[along] + side * reach;
  return side !== 0 && Math.abs(point[along] - center[along]) > reach ? onOutline : undefined;
}

/**
 * Parallel runs of two arrows closer than this read as one line (with room
 * over the layout check's 6 px for ends that binding moves a little).
 */
const RUN_GAP = 10;

/** Whether segment `index` of a route (route[index] to route[index + 1]) is vertical. */
const isVerticalSegment = (route: number[][], index: number) =>
  Math.abs(route[index][0] - route[index + 1][0]) < 0.5;

/**
 * Whether segment `index` of a route lies on a segment of another route.
 * (Plain loops: the routing passes call it for every pair of nearby routes.)
 */
function runLiesOn(route: number[][], index: number, other: number[][]): boolean {
  const vertical = isVerticalSegment(route, index);
  const across = vertical ? 0 : 1;
  const along = 1 - across;
  const from = Math.min(route[index][along], route[index + 1][along]);
  const to = Math.max(route[index][along], route[index + 1][along]);
  for (let otherIndex = 0; otherIndex < other.length - 1; otherIndex++) {
    const previous = other[otherIndex];
    const point = other[otherIndex + 1];
    if (
      isVerticalSegment(other, otherIndex) === vertical &&
      Math.abs(previous[across] - route[index][across]) < RUN_GAP &&
      Math.min(to, Math.max(previous[along], point[along])) -
        Math.max(from, Math.min(previous[along], point[along])) >
        RUN_GAP
    ) {
      return true;
    }
  }
  return false;
}

/** Whether `value` lies between `a` and `b`, more than a pixel from both. */
const isWellBetween = (value: number, a: number, b: number) =>
  value > Math.min(a, b) + 1 && value < Math.max(a, b) - 1;

/** Whether vertical segment v1–v2 and horizontal segment h1–h2 cross, away from their ends. */
const crossesAtRightAngle = (v1: number[], v2: number[], h1: number[], h2: number[]) =>
  isWellBetween(v1[0], h1[0], h2[0]) && isWellBetween(h1[1], v1[1], v2[1]);

/** How many times a route crosses the others (at right angles, away from their ends). */
function countCrossings(route: number[][], others: number[][][]): number {
  let count = 0;
  for (let index = 0; index < route.length - 1; index++) {
    const [a, b] = [route[index], route[index + 1]];
    const vertical = isVerticalSegment(route, index);
    for (const other of others) {
      for (let otherIndex = 0; otherIndex < other.length - 1; otherIndex++) {
        if (isVerticalSegment(other, otherIndex) === vertical) {
          continue;
        }
        const [c, d] = [other[otherIndex], other[otherIndex + 1]];
        if (vertical ? crossesAtRightAngle(a, b, c, d) : crossesAtRightAngle(c, d, a, b)) {
          count++;
        }
      }
    }
  }
  return count;
}
/** How far a run that lies on another arrow's moves aside (or twice that). */
const RUN_NUDGE = 12;

/** Room kept between a port and the end of its side. */
const PORT_INSET = 12;
/** Line height of arrow labels (Excalidraw's default for its fonts). */
const LABEL_LINE_HEIGHT = 1.25;

const labelSizes = new WeakMap<object, { width: number; height: number }>();

/**
 * The box an arrow's label takes, centered where it sits along the route
 * (or at `at`, a point on it).
 */
function getLabelBox(arrow: MermaidSkeleton, route: number[][], at?: number[]): Box | null {
  const { label } = arrow;
  if (!label?.text) {
    return null;
  }
  let size = labelSizes.get(label);
  if (!size) {
    const fontSize = label.fontSize ?? DEFAULT_FONT_SIZE;
    const lines = label.text.split("\n");
    size = {
      width: Math.max(...lines.map((line) => measureTextLineWidth(line, fontSize))),
      height: lines.length * fontSize * LABEL_LINE_HEIGHT,
    };
    labelSizes.set(label, size);
  }
  const { width, height } = size;
  const [x, y] = at ?? pointAlong(route, label.labelPosition ?? 0.5);
  return {
    x1: x - width / 2 - LABEL_PADDING,
    y1: y - height / 2 - LABEL_PADDING,
    x2: x + width / 2 + LABEL_PADDING,
    y2: y + height / 2 + LABEL_PADDING,
  };
}

const boxesOverlap = (a: Box, b: Box) => a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2;
const shrinkBox = ({ x1, y1, x2, y2 }: Box, by: number): Box => ({
  x1: x1 + by,
  y1: y1 + by,
  x2: x2 - by,
  y2: y2 - by,
});
/** Whether an orthogonal route runs through the inside of a box. */
const routeCrosses = (route: number[][], box: Box) =>
  route.slice(1).some(([x2, y2], index) => {
    const [x1, y1] = route[index];
    return (
      Math.max(x1, x2) > box.x1 &&
      Math.min(x1, x2) < box.x2 &&
      Math.max(y1, y2) > box.y1 &&
      Math.min(y1, y2) < box.y2
    );
  });

/**
 * Other routes between the same two sides: straight across where the sides
 * overlap, one bend for legs at right angles, else two on a run of its own
 * or halfway. Ends may move along their side (to its ends or middle, inset
 * from the corners), so arrows can enter in the order they arrive from. The
 * legs keep their directions and MIN_END_LEG.
 */
function getRouteCandidates(route: number[][], startBox: Box, endBox: Box): number[][][] {
  const last = route.length - 1;
  const [start, end] = [route[0], route[last]];
  const firstAlong = Math.abs(route[1][0] - start[0]) < 0.5 ? 1 : 0;
  const lastAlong = Math.abs(route[last - 1][0] - end[0]) < 0.5 ? 1 : 0;
  const firstDirection = Math.sign(route[1][firstAlong] - start[firstAlong]);
  const lastDirection = Math.sign(end[lastAlong] - route[last - 1][lastAlong]);
  // A point by its coordinate along an axis and across it
  const at = (along: number, alongValue: number, acrossValue: number) =>
    along === 1 ? [acrossValue, alongValue] : [alongValue, acrossValue];
  // Where an end can sit on its side, across the leg into it
  const portsOn = (box: Box, point: number[], along: number) => {
    const [from, to] = along === 1 ? [box.x1, box.x2] : [box.y1, box.y2];
    const inset = Math.max(PORT_INSET, (to - from) * 0.1);
    const span = [from + inset, to - inset];
    return { span, points: [point[1 - along], span[0], (span[0] + span[1]) / 2, span[1]] };
  };
  const startPorts = portsOn(startBox, start, firstAlong);
  const endPorts = portsOn(endBox, end, lastAlong);
  const legsFit = (from: number[], corner: number[], to: number[]) =>
    (corner[firstAlong] - from[firstAlong]) * firstDirection >= MIN_END_LEG &&
    (to[lastAlong] - corner[lastAlong]) * lastDirection >= MIN_END_LEG;
  const candidates: number[][][] = [];

  for (const startAcross of startPorts.points) {
    for (const endAcross of endPorts.points) {
      const from = at(firstAlong, start[firstAlong], startAcross);
      const to = at(lastAlong, end[lastAlong], endAcross);

      if (firstAlong !== lastAlong) {
        const corner = at(firstAlong, to[firstAlong], from[1 - firstAlong]);
        if (legsFit(from, corner, to)) {
          candidates.push([from, corner, to]);
        }
        continue;
      }

      const along = firstAlong;
      const runs = [
        ...route.slice(1, -1).map((point) => point[along]),
        (from[along] + to[along]) / 2,
      ];
      for (const run of runs) {
        const corners = [at(along, run, from[1 - along]), at(along, run, to[1 - along])];
        if (legsFit(from, corners[0], to)) {
          candidates.push(dropStraightRunPoints([from, ...corners, to]));
        }
      }
    }
  }

  // Straight across the overlap of two sides that face each other
  if (firstAlong === lastAlong && firstDirection === lastDirection) {
    const along = firstAlong;
    const [from, to] = [
      Math.max(startPorts.span[0], endPorts.span[0]),
      Math.min(startPorts.span[1], endPorts.span[1]),
    ];
    if ((end[along] - start[along]) * firstDirection >= MIN_END_LEG && from <= to) {
      for (const value of [start[1 - along], end[1 - along], (from + to) / 2, from, to]) {
        if (value >= from && value <= to) {
          candidates.push([at(along, start[along], value), at(along, end[along], value)]);
        }
      }
    }
  }

  const seen = new Set<string>();
  return candidates
    .filter((candidate) => {
      const key = candidate.map((point) => point.map(Math.round).join(",")).join(" ");
      return isOrthogonalRoute(candidate) && !seen.has(key) && seen.add(key);
    })
    .sort((a, b) => a.length - b.length);
}

/** The box around a route, grown by `margin`. */
function getRouteBounds(route: number[][], margin = 0): Box {
  const xs = route.map(([x]) => x);
  const ys = route.map(([, y]) => y);
  return {
    x1: Math.min(...xs) - margin,
    y1: Math.min(...ys) - margin,
    x2: Math.max(...xs) + margin,
    y2: Math.max(...ys) + margin,
  };
}

const routeLength = (route: number[][]) =>
  segmentLengths(route).reduce((sum, length) => sum + length, 0);

/** Where along a simplified route its label may go, tried in order. */
const LABEL_PLACES = [0.5, 0.35, 0.65, 0.25, 0.75];
/** Rounds of simplifyRoutes: each simplified route can free room for others. */
const SIMPLIFY_ROUNDS = 3;
/** Diagrams with more arrows than this keep Pele's routes (the search is quadratic). */
const MAX_SIMPLIFIED_ARROWS = 150;

/**
 * Pele's stepped routes bend wherever an edge passes a waypoint (its label,
 * a long edge's slot in each rank) or a spread port, so an edge between two
 * boxes that face each other can jog four times on its way. Each route is
 * replaced by the one between the same sides (see getRouteCandidates) with
 * the fewest bends, then crossings, then length, if that's fewer bends
 * without more crossings, or fewer crossings: one that crosses no node and no
 * label, lies on no other arrow, and keeps its ends MIN_PORT_GAP from other
 * arrows' ends. Its label moves along with it, clear of nodes, arrows, and
 * labels.
 */
function simplifyRoutes(skeletons: MermaidSkeleton[], nodeIds: ReadonlySet<string>) {
  const boxes = new Map(
    skeletons.flatMap((skeleton) =>
      skeleton.id && nodeIds.has(skeleton.id) && skeleton.type !== "arrow"
        ? [[skeleton.id, getBox(skeleton)] as const]
        : [],
    ),
  );
  const routes = new Map(
    skeletons.flatMap((skeleton) => {
      const [startId, endId] = [skeleton.start?.id, skeleton.end?.id];
      if (
        skeleton.type !== "arrow" ||
        (skeleton.points?.length ?? 0) < 2 ||
        !startId ||
        !endId ||
        startId === endId ||
        !boxes.has(startId) ||
        !boxes.has(endId)
      ) {
        return [];
      }
      const route = dropStraightRunPoints(absoluteRoute(skeleton));
      return isOrthogonalRoute(route) ? [[skeleton, route] as const] : [];
    }),
  );
  if (routes.size > MAX_SIMPLIFIED_ARROWS) {
    return;
  }

  const nodeBoxes = [...boxes.values()].map((box) => shrinkBox(box, 1));
  // Arrow ends near a node (within the binding gap) are on its sides
  const isNear = (point: number[], box: Box) =>
    point[0] >= box.x1 - 8 &&
    point[0] <= box.x2 + 8 &&
    point[1] >= box.y1 - 8 &&
    point[1] <= box.y2 + 8;

  for (let round = 0; round < SIMPLIFY_ROUNDS; round++) {
    let changed = false;
    const routeBounds = new Map(
      [...routes].map(([arrow, route]) => [arrow, getRouteBounds(route)]),
    );
    const labelBoxes = new Map(
      [...routes].map(([arrow, route]) => [arrow, getLabelBox(arrow, route)]),
    );

    for (const [arrow, route] of routes) {
      // Straight routes and single bends have nothing simpler
      if (route.length < 4) {
        continue;
      }

      const startBox = boxes.get(arrow.start!.id!)!;
      const endBox = boxes.get(arrow.end!.id!)!;
      const others = [...routes].filter(([other]) => other !== arrow);
      const otherRoutes = others.map(([other, otherRoute]) => ({
        route: otherRoute,
        bounds: routeBounds.get(other)!,
      }));
      const otherLabels = others.flatMap(([other]) => labelBoxes.get(other) ?? []);
      const otherEnds = otherRoutes.flatMap(({ route: other }) => [
        other[0],
        other[other.length - 1],
      ]);
      const anchor = arrow.label?.text ? pointAlong(route, arrow.label.labelPosition ?? 0.5) : null;
      // The other routes close enough to cross or touch a route
      const routesNear = (candidate: number[][]) => {
        const bounds = getRouteBounds(candidate, RUN_GAP);
        return otherRoutes
          .filter((other) => boxesOverlap(bounds, other.bounds))
          .map((other) => other.route);
      };
      const isValid = (candidate: number[][], near: number[][][]) => {
        if (
          nodeBoxes.some((box) => routeCrosses(candidate, box)) ||
          otherLabels.some((box) => routeCrosses(candidate, box)) ||
          near.some((other) =>
            candidate.slice(1).some((_, index) => runLiesOn(candidate, index, other)),
          )
        ) {
          return false;
        }

        // Moved ends stay apart from the other ends on their node
        const ends = [
          [candidate[0], route[0], startBox],
          [candidate[candidate.length - 1], route[route.length - 1], endBox],
        ] as const;
        if (
          ends.some(
            ([point, before, box]) =>
              Math.hypot(point[0] - before[0], point[1] - before[1]) > 0.5 &&
              otherEnds.some(
                (other) =>
                  isNear(other, box) &&
                  Math.hypot(other[0] - point[0], other[1] - point[1]) < MIN_PORT_GAP,
              ),
          )
        ) {
          return false;
        }

        return !anchor || getLabelPlace(candidate) !== null;
      };
      // Where along a route the label is clear of nodes, arrows, and labels:
      // where it was, else the first clear spot from the middle outwards
      const getLabelPlace = (candidate: number[][]) =>
        [fractionAlong(candidate, anchor!), ...LABEL_PLACES].find((fraction) => {
          const box = getLabelBox(arrow, candidate, pointAlong(candidate, fraction))!;
          return (
            !nodeBoxes.some((node) => boxesOverlap(node, box)) &&
            !otherLabels.some((label) => boxesOverlap(label, box)) &&
            !otherRoutes.some((other) => routeCrosses(other.route, box))
          );
        }) ?? null;

      const current = {
        bends: route.length - 2,
        crossings: countCrossings(route, routesNear(route)),
      };
      let best: { route: number[][]; bends: number; crossings: number; length: number } | null =
        null;

      for (const candidate of getRouteCandidates(route, startBox, endBox)) {
        const bends = candidate.length - 2;
        // As many bends only pays with fewer crossings
        if (
          bends > current.bends ||
          (bends === current.bends && !current.crossings) ||
          (best && bends > best.bends)
        ) {
          continue;
        }
        const near = routesNear(candidate);
        const scored = {
          route: candidate,
          bends,
          crossings: countCrossings(candidate, near),
          length: routeLength(candidate),
        };
        const improves =
          scored.crossings <= current.crossings &&
          (bends < current.bends || scored.crossings < current.crossings);
        const beatsBest =
          !best ||
          bends < best.bends ||
          scored.crossings < best.crossings ||
          (scored.crossings === best.crossings && scored.length < best.length);
        if (improves && beatsBest && isValid(candidate, near)) {
          best = scored;
        }
      }

      if (best) {
        route.splice(0, route.length, ...best.route);
        setRoute(arrow, route, { rerouted: true });
        if (anchor) {
          arrow.label = { ...arrow.label, labelPosition: getLabelPlace(route)! };
        }
        routeBounds.set(arrow, getRouteBounds(route));
        labelBoxes.set(arrow, getLabelBox(arrow, route));
        changed = true;
      }
    }

    if (!changed) {
      break;
    }
  }
}

/** The boxes of a diagram's nodes, which arrows must not cross. */
function getNodeBoxes(skeletons: MermaidSkeleton[], nodeIds: ReadonlySet<string>) {
  return skeletons.flatMap((skeleton) =>
    skeleton.id && nodeIds.has(skeleton.id) && skeleton.type !== "arrow" ? [getBox(skeleton)] : [],
  );
}

/** Each orthogonal arrow's route in canvas coordinates, without split points. */
function getOrthogonalRoutes(skeletons: MermaidSkeleton[]) {
  return new Map(
    skeletons.flatMap((skeleton) => {
      if (skeleton.type !== "arrow" || (skeleton.points?.length ?? 0) < 2) {
        return [];
      }
      const route = dropStraightRunPoints(absoluteRoute(skeleton));
      return isOrthogonalRoute(route) ? [[skeleton, route] as const] : [];
    }),
  );
}

/**
 * The straight (axis-aligned) runs of the arrows that aren't orthogonal
 * (curves, long diagonals), each as a two-point route: the routing passes
 * don't move them, but mustn't move another arrow's run onto them.
 */
function getCurveRuns(skeletons: MermaidSkeleton[], routes: ReadonlyMap<MermaidSkeleton, unknown>) {
  return skeletons.flatMap((skeleton) => {
    if (skeleton.type !== "arrow" || routes.has(skeleton) || (skeleton.points?.length ?? 0) < 2) {
      return [];
    }
    const route = dropStraightRunPoints(absoluteRoute(skeleton));
    return route
      .slice(1)
      .flatMap((point, index) =>
        isAxisAligned(route[index], point) ? [[route[index], point]] : [],
      );
  });
}

/**
 * Whether segments `from` to `to` of a route pass through a node other than
 * the two it connects (its ends sit on their outlines).
 */
function crossesOtherNode(route: number[][], from: number, to: number, boxes: Box[]) {
  const [start, end] = [route[0], route[route.length - 1]];
  const touches = (box: Box, [x, y]: number[]) =>
    x >= box.x1 - 1 && x <= box.x2 + 1 && y >= box.y1 - 1 && y <= box.y2 + 1;
  return boxes.some(
    (box) =>
      !touches(box, start) &&
      !touches(box, end) &&
      crossesBox({ type: "arrow", x: 0, y: 0, points: route.slice(from, to + 2) }, box),
  );
}

/**
 * Whether a route whose runs moved across keeps every segment's direction,
 * and the legs into its shapes MIN_END_LEG long.
 */
function keepsLegs(route: number[][], moved: number[][]) {
  return moved.slice(1).every((point, index) => {
    const along = isVerticalSegment(route, index) ? 1 : 0;
    const before = route[index + 1][along] - route[index][along];
    const after = point[along] - moved[index][along];
    const isLeg = index === 0 || index === route.length - 2;
    return Math.sign(after) === Math.sign(before) && Math.abs(after) >= (isLeg ? MIN_END_LEG : 1);
  });
}

/** Room between the parallel runs of arrows that share a channel. */
const TRACK_GAP = 20;
/** Smaller gaps tried when TRACK_GAP doesn't fit. */
const TRACK_GAPS = [TRACK_GAP, 16, 13];
/** Runs in one channel ordered by trying every order, up to this many. */
const MAX_ORDERED_RUNS = 6;

type ChannelRun = {
  arrow: MermaidSkeleton;
  route: number[][];
  /** Segment index of the run in its route. */
  index: number;
  vertical: boolean;
  /** Where the run is across the channel. */
  at: number;
  from: number;
  to: number;
  /** The segments before and after it: where they leave the run, and to which side. */
  legs: Array<{ along: number; side: number }>;
};

/** Every permutation of `items` (few: MAX_ORDERED_RUNS at most). */
function permutations<T>(items: T[]): T[][] {
  return items.length <= 1
    ? [items]
    : items.flatMap((item, index) =>
        permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [
          item,
          ...rest,
        ]),
      );
}

/**
 * Pele routes the edges that cross one channel (between two ranks or groups)
 * on tracks RUN_GAP apart, so several arrows into one node read as a knot.
 * Middle runs of different arrows closer than TRACK_GAP that run side by side
 * are spread TRACK_GAP apart around where they were, in the order in which
 * the fewest of their legs cross each other's runs. A spread that would cross
 * a node, cut a leg into a shape short, or add crossings is tried with a
 * smaller gap, then dropped.
 */
function spreadParallelRuns(skeletons: MermaidSkeleton[], nodeIds: ReadonlySet<string>) {
  const boxes = getNodeBoxes(skeletons, nodeIds);
  const routes = getOrthogonalRoutes(skeletons);
  const curveRuns = getCurveRuns(skeletons, routes);
  const runs: ChannelRun[] = [...routes].flatMap(([arrow, route]) =>
    route.slice(1, -2).map((point, offset) => {
      const index = offset + 1;
      const vertical = isVerticalSegment(route, index);
      const across = vertical ? 0 : 1;
      const [from, to] = [point[1 - across], route[index + 1][1 - across]].sort((a, b) => a - b);
      return {
        arrow,
        route,
        index,
        vertical,
        at: point[across],
        from,
        to,
        legs: [
          { along: point[1 - across], side: Math.sign(route[index - 1][across] - point[across]) },
          {
            along: route[index + 1][1 - across],
            side: Math.sign(route[index + 2][across] - point[across]),
          },
        ],
      };
    }),
  );
  const besideEachOther = (a: ChannelRun, b: ChannelRun) =>
    a.arrow !== b.arrow &&
    a.vertical === b.vertical &&
    Math.abs(a.at - b.at) < TRACK_GAP - 0.5 &&
    Math.min(a.to, b.to) - Math.max(a.from, b.from) > 0;

  // Channels: runs chained by being beside each other
  const channels: ChannelRun[][] = [];
  for (const run of runs) {
    const joined = channels.filter((channel) =>
      channel.some((other) => besideEachOther(run, other)),
    );
    const merged = [run, ...joined.flat()];
    for (const channel of joined) {
      channels.splice(channels.indexOf(channel), 1);
    }
    channels.push(merged);
  }

  /** Legs that cross `upper`'s or `lower`'s run when `upper` lies before `lower`. */
  const crossedLegs = (upper: ChannelRun, lower: ChannelRun) =>
    lower.legs.filter((leg) => leg.side < 0 && leg.along > upper.from && leg.along < upper.to)
      .length +
    upper.legs.filter((leg) => leg.side > 0 && leg.along > lower.from && leg.along < lower.to)
      .length;
  const orderCost = (order: ChannelRun[]) =>
    order.reduce(
      (sum, upper, position) =>
        sum +
        order.slice(position + 1).reduce((cost, lower) => cost + crossedLegs(upper, lower), 0),
      0,
    );
  const bounds = new Map([...routes].map(([arrow, route]) => [arrow, getRouteBounds(route)]));
  /** The channel's arrows' crossings with all others, with `moved` routes instead of theirs. */
  const crossingsOf = (arrows: Set<MermaidSkeleton>, moved?: Map<MermaidSkeleton, number[][]>) => {
    const movedBounds = new Map(
      [...(moved ?? [])].map(([arrow, route]) => [arrow, getRouteBounds(route)]),
    );
    const routeOf = (arrow: MermaidSkeleton) => moved?.get(arrow) ?? routes.get(arrow)!;
    const boundsOf = (arrow: MermaidSkeleton) => movedBounds.get(arrow) ?? bounds.get(arrow)!;
    let sum = 0;
    for (const arrow of arrows) {
      // Routes whose boxes don't overlap can't cross
      const near = [...routes.keys()].filter(
        (other) => other !== arrow && boxesOverlap(boundsOf(arrow), boundsOf(other)),
      );
      sum += countCrossings(routeOf(arrow), near.map(routeOf));
    }
    return sum;
  };

  for (const channel of channels) {
    const arrows = new Set(channel.map((run) => run.arrow));
    // A route crossing its own channel twice (a U-turn) can't be ordered
    if (channel.length < 2 || arrows.size !== channel.length) {
      continue;
    }

    const byPosition = [...channel].sort((a, b) => a.at - b.at);
    const order =
      channel.length <= MAX_ORDERED_RUNS
        ? permutations(byPosition).reduce((best, candidate) =>
            orderCost(candidate) < orderCost(best) ? candidate : best,
          )
        : byPosition;
    const center = channel.reduce((sum, run) => sum + run.at, 0) / channel.length;
    const before = crossingsOf(arrows);

    for (const gap of TRACK_GAPS) {
      const moved = new Map(
        order.map((run, position) => {
          const at = center + (position - (order.length - 1) / 2) * gap;
          const across = run.vertical ? 0 : 1;
          return [
            run.arrow,
            run.route.map((point, pointIndex) =>
              pointIndex === run.index || pointIndex === run.index + 1
                ? across === 0
                  ? [at, point[1]]
                  : [point[0], at]
                : point,
            ),
          ] as const;
        }),
      );
      const fits = order.every((run) => {
        const route = moved.get(run.arrow)!;
        return (
          keepsLegs(run.route, route) &&
          !crossesOtherNode(route, run.index - 1, run.index + 1, boxes) &&
          !curveRuns.some((curveRun) => runLiesOn(route, run.index, curveRun))
        );
      });

      if (fits && crossingsOf(arrows, moved) <= before) {
        for (const [arrow, route] of moved) {
          routes.set(arrow, route);
          bounds.set(arrow, getRouteBounds(route));
          setRoute(arrow, route);
        }
        break;
      }
    }
  }
}

/**
 * Pele can put two edges' runs on one track (edges into the same node), so
 * they read as one line. A middle run of one of them moves aside, with the
 * segments on either side growing or shrinking to meet it, to the first
 * offset that crosses no node, lies on no other arrow's run, and keeps the
 * legs into the shapes MIN_END_LEG long.
 */
function separateOverlappingRuns(skeletons: MermaidSkeleton[], nodeIds: ReadonlySet<string>) {
  const boxes = getNodeBoxes(skeletons, nodeIds);
  const routes = getOrthogonalRoutes(skeletons);
  const curveRuns = getCurveRuns(skeletons, routes);

  for (const [arrow, route] of routes) {
    // Only routes near this one can share a run with it, wherever its runs move
    const reach = getRouteBounds(route, RUN_GAP + 2 * RUN_NUDGE);
    const others = [
      ...[...routes].filter(([other]) => other !== arrow).map(([, otherRoute]) => otherRoute),
      ...curveRuns,
    ].filter((other) => boxesOverlap(reach, getRouteBounds(other)));
    for (let index = 1; index < route.length - 2; index++) {
      if (!others.some((other) => runLiesOn(route, index, other))) {
        continue;
      }

      const across = isVerticalSegment(route, index) ? 0 : 1;
      const moved = [RUN_NUDGE, -RUN_NUDGE, 2 * RUN_NUDGE, -2 * RUN_NUDGE]
        .map((offset) =>
          route.map((point, pointIndex) =>
            pointIndex === index || pointIndex === index + 1
              ? across === 0
                ? [point[0] + offset, point[1]]
                : [point[0], point[1] + offset]
              : point,
          ),
        )
        .find(
          (candidate) =>
            keepsLegs(route, candidate) &&
            [index - 1, index, index + 1].every(
              (segment) => !others.some((other) => runLiesOn(candidate, segment, other)),
            ) &&
            !crossesOtherNode(candidate, index - 1, index + 1, boxes),
        );

      if (moved) {
        route.splice(0, route.length, ...moved);
        setRoute(arrow, route);
      }
    }
  }
}

/** Arrow ends on one side of a node closer than this run on top of each other. */
const MIN_PORT_GAP = 28;
/** The share of a node's side that spread arrow ends use, around its middle. */
const PORT_SPREAD = 0.6;
/** Distance between spread arrow ends when the side has room. */
const PORT_GAP = 48;
/** Distance a crowded rectangle grows its side to give its arrow ends (see growForPorts). */
const GROWN_PORT_GAP = 24;
/** Room a grown rectangle keeps from other shapes, and inside its group's border. */
const GROWN_NODE_MARGIN = 16;

type Side = "top" | "bottom" | "left" | "right";
type PortEnd = {
  arrow: MermaidSkeleton;
  points: number[][];
  index: number;
  neighbor: number;
  along: number;
  approach: number;
};

/**
 * Pele ends edges that reach a node from the same side a few pixels apart,
 * so their last stretches run on top of each other: the converging arrows of
 * a busy architecture read as one.
 * Ends closer than MIN_PORT_GAP on a side are spread over its middle, in the
 * order the edges arrive from, so none cross; an end's last straight leg into
 * the side moves with it.
 */
function spreadSharedPorts(
  skeletons: MermaidSkeleton[],
  nodeIds: ReadonlySet<string>,
  growNodes = true,
) {
  const nodes = new Map(
    skeletons.flatMap((skeleton) =>
      skeleton.id && nodeIds.has(skeleton.id) && skeleton.type !== "arrow"
        ? [[skeleton.id, skeleton] as const]
        : [],
    ),
  );
  const absolutePoints = new Map<MermaidSkeleton, number[][]>();
  const portsBySide = new Map<string, PortEnd[]>();

  for (const arrow of skeletons) {
    if (
      arrow.type !== "arrow" ||
      (arrow.points?.length ?? 0) < 2 ||
      arrow.start?.id === arrow.end?.id
    ) {
      continue;
    }

    const points = absoluteRoute(arrow);
    absolutePoints.set(arrow, points);

    for (const [index, neighbor, nodeId] of [
      [0, 1, arrow.start?.id],
      [points.length - 1, points.length - 2, arrow.end?.id],
    ] as const) {
      const node = nodeId ? nodes.get(nodeId) : undefined;
      if (!node) {
        continue;
      }

      const box = getBox(node);
      const [x, y] = points[index];
      const distances: Array<[Side, number]> = [
        ["top", Math.abs(y - box.y1)],
        ["bottom", Math.abs(y - box.y2)],
        ["left", Math.abs(x - box.x1)],
        ["right", Math.abs(x - box.x2)],
      ];
      const [side, distance] = distances.sort((a, b) => a[1] - b[1])[0];
      if (distance > 8) {
        continue;
      }

      const horizontalSide = side === "top" || side === "bottom";
      const key = `${nodeId}:${side}`;
      portsBySide.set(key, [
        ...(portsBySide.get(key) ?? []),
        {
          arrow,
          points,
          index,
          neighbor,
          along: horizontalSide ? x : y,
          approach: horizontalSide ? points[neighbor][0] : points[neighbor][1],
        },
      ]);
    }
  }

  const moved = new Set<MermaidSkeleton>();

  for (const [key, ports] of portsBySide) {
    if (ports.length < 2) {
      continue;
    }

    const byAlong = [...ports].sort((a, b) => a.along - b.along);
    const crowded = byAlong.some(
      (port, index) => index > 0 && port.along - byAlong[index - 1].along < MIN_PORT_GAP,
    );
    if (!crowded) {
      continue;
    }

    const [nodeId, side] = key.split(":") as [string, Side];
    if (growNodes) {
      growForPorts(nodes.get(nodeId)!, side, ports.length, skeletons, portsBySide);
    }
    const box = getBox(nodes.get(nodeId)!);
    const horizontalSide = side === "top" || side === "bottom";
    const [sideStart, sideEnd] = horizontalSide ? [box.x1, box.x2] : [box.y1, box.y2];
    const gap = Math.min(PORT_GAP, ((sideEnd - sideStart) * PORT_SPREAD) / (ports.length - 1));
    const center = (sideStart + sideEnd) / 2;
    const axis = horizontalSide ? 0 : 1;

    [...ports]
      .sort((a, b) => a.approach - b.approach)
      .forEach((port, order) => {
        const target = center + (order - (ports.length - 1) / 2) * gap;
        const delta = target - port.along;
        if (Math.abs(delta) < 0.5) {
          return;
        }

        const end = port.points[port.index];
        const next = port.points[port.neighbor];
        // A straight leg into the side moves along; a slanted one only bends
        if (Math.abs(next[axis] - end[axis]) < 2) {
          next[axis] += delta;
        }
        end[axis] += delta;
        moved.add(port.arrow);
      });
  }

  for (const arrow of moved) {
    setRoute(arrow, absolutePoints.get(arrow)!);
  }
}

/**
 * A small node many edges end on (a shared library, a database) has no room
 * to spread their ends: they'd sit a few px apart, arrowheads piled up. A
 * rectangle grows along that side, around its middle, until its ends fit
 * GROWN_PORT_GAP apart, when the grown box keeps GROWN_NODE_MARGIN from the
 * other shapes (and inside its groups) and crosses no other edge. A node with
 * ends on the sides that would move keeps its size.
 */
function growForPorts(
  node: MermaidSkeleton,
  side: Side,
  count: number,
  skeletons: MermaidSkeleton[],
  portsBySide: ReadonlyMap<string, PortEnd[]>,
) {
  const horizontalSide = side === "top" || side === "bottom";
  const box = getBox(node);
  const length = horizontalSide ? box.x2 - box.x1 : box.y2 - box.y1;
  const needed = (GROWN_PORT_GAP * (count - 1)) / PORT_SPREAD;
  const movingSides = horizontalSide ? ["left", "right"] : ["top", "bottom"];
  if (
    node.type !== "rectangle" ||
    length >= needed ||
    movingSides.some((moving) => portsBySide.has(`${node.id}:${moving}`))
  ) {
    return;
  }

  const grow = (needed - length) / 2;
  const grown: Box = horizontalSide
    ? { ...box, x1: box.x1 - grow, x2: box.x2 + grow }
    : { ...box, y1: box.y1 - grow, y2: box.y2 + grow };
  const fits = skeletons.every((other) => {
    if (other === node) {
      return true;
    }
    if (other.type === "arrow") {
      // Its own edges end on the sides that keep their place
      return (
        other.start?.id === node.id ||
        other.end?.id === node.id ||
        !routeCrosses(absoluteRoute(other), grown)
      );
    }
    const otherBox = getBox(other);
    const holdsNode =
      otherBox.x1 <= box.x1 &&
      otherBox.y1 <= box.y1 &&
      otherBox.x2 >= box.x2 &&
      otherBox.y2 >= box.y2;
    return holdsNode
      ? grown.x1 >= otherBox.x1 + GROWN_NODE_MARGIN &&
          grown.x2 <= otherBox.x2 - GROWN_NODE_MARGIN &&
          grown.y1 >= otherBox.y1 + GROWN_NODE_MARGIN &&
          grown.y2 <= otherBox.y2 - GROWN_NODE_MARGIN
      : !boxesOverlap(shrinkBox(grown, -GROWN_NODE_MARGIN), otherBox);
  });
  if (!fits) {
    return;
  }

  Object.assign(
    node,
    horizontalSide
      ? { x: grown.x1, width: grown.x2 - grown.x1 }
      : { y: grown.y1, height: grown.y2 - grown.y1 },
  );
}

/** Distance of a rerouted edge from the nodes it goes around. */
const DETOUR_MARGIN = 36;

/**
 * Pele draws `A --> B` and `B --> A` between neighbors as two lines a few px
 * apart (braided curves in state diagrams), so a label on the back edge
 * ("retry", "rollback") covers the forward one. The back edge (the labeled
 * one, else the later one) is rerouted around the two nodes, on the first
 * side no other node blocks, and the forward edge runs straight between them.
 */
function separateOpposingEdges(skeletons: MermaidSkeleton[], nodeIds: ReadonlySet<string>) {
  const nodes = new Map(
    skeletons.flatMap((skeleton) =>
      skeleton.id && nodeIds.has(skeleton.id) && skeleton.type !== "arrow"
        ? [[skeleton.id, skeleton] as const]
        : [],
    ),
  );
  const arrows = skeletons.filter(
    (skeleton) =>
      skeleton.type === "arrow" &&
      (skeleton.points?.length ?? 0) >= 2 &&
      nodes.has(skeleton.start?.id ?? "") &&
      nodes.has(skeleton.end?.id ?? ""),
  );
  const rerouted = new Set<MermaidSkeleton>();

  for (const [index, first] of arrows.entries()) {
    const second = arrows
      .slice(index + 1)
      .find(
        (candidate) =>
          !rerouted.has(candidate) &&
          candidate.start?.id === first.end?.id &&
          candidate.end?.id === first.start?.id,
      );

    if (!second || rerouted.has(first) || first.start?.id === first.end?.id) {
      continue;
    }

    const [back, forward] = first.label && !second.label ? [first, second] : [second, first];
    const source = getBox(nodes.get(back.start!.id!)!);
    const target = getBox(nodes.get(back.end!.id!)!);
    const center = (box: Box) => ({ x: (box.x1 + box.x2) / 2, y: (box.y1 + box.y2) / 2 });
    const [sc, tc] = [center(source), center(target)];
    const horizontal = Math.abs(tc.x - sc.x) >= Math.abs(tc.y - sc.y);
    // Where an edge runs across the line between the nodes: its points' mean
    const offset = ({ x = 0, y = 0, points = [] }: MermaidSkeleton) =>
      points.reduce((sum, [px, py]) => sum + (horizontal ? y + py : x + px), 0) / points.length;
    // The span both nodes share across that line, for a straight forward edge
    const [shared1, shared2] = horizontal
      ? [Math.max(source.y1, target.y1), Math.min(source.y2, target.y2)]
      : [Math.max(source.x1, target.x1), Math.min(source.x2, target.x2)];

    // Both run straight across between the nodes, not around anything
    if (
      shared1 >= shared2 ||
      [back, forward].some((arrow) => offset(arrow) < shared1 || offset(arrow) > shared2)
    ) {
      continue;
    }

    const below = Math.max(source.y2, target.y2) + DETOUR_MARGIN;
    const above = Math.min(source.y1, target.y1) - DETOUR_MARGIN;
    const right = Math.max(source.x2, target.x2) + DETOUR_MARGIN;
    const left = Math.min(source.x1, target.x1) - DETOUR_MARGIN;
    const routes = horizontal
      ? [
          [
            [sc.x, source.y2],
            [sc.x, below],
            [tc.x, below],
            [tc.x, target.y2],
          ],
          [
            [sc.x, source.y1],
            [sc.x, above],
            [tc.x, above],
            [tc.x, target.y1],
          ],
        ]
      : [
          [
            [source.x2, sc.y],
            [right, sc.y],
            [right, tc.y],
            [target.x2, tc.y],
          ],
          [
            [source.x1, sc.y],
            [left, sc.y],
            [left, tc.y],
            [target.x1, tc.y],
          ],
        ];
    // Every other node, except boxes around either end (composite states)
    const obstacles = [...nodes.values()]
      .map(getBox)
      .filter(
        (box) =>
          ![sc, tc].some(({ x, y }) => x >= box.x1 && x <= box.x2 && y >= box.y1 && y <= box.y2),
      );
    const isClear = (points: number[][]) =>
      !obstacles.some((box) => crossesBox({ type: "arrow", x: 0, y: 0, points }, box));
    // The forward edge (target → source) straight across the gap between them
    const middle = (shared1 + shared2) / 2;
    const straight = horizontal
      ? target.x2 <= source.x1
        ? [
            [target.x2, middle],
            [source.x1, middle],
          ]
        : [
            [target.x1, middle],
            [source.x2, middle],
          ]
      : target.y2 <= source.y1
        ? [
            [middle, target.y2],
            [middle, source.y1],
          ]
        : [
            [middle, target.y1],
            [middle, source.y2],
          ];
    const route = routes.find(isClear);

    if (!route || !isClear(straight)) {
      continue;
    }

    setRoute(back, route, { rerouted: true });
    setRoute(forward, straight, { rerouted: true });

    rerouted.add(back).add(forward);
  }
}

export function getSkeletonBounds(skeletons: MermaidSkeleton[]) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const { x = 0, y = 0, width = 0, height = 0, points } of skeletons) {
    const xs = points?.length ? points.map((point) => x + point[0]) : [x, x + width];
    const ys = points?.length ? points.map((point) => y + point[1]) : [y, y + height];
    minX = Math.min(minX, ...xs);
    minY = Math.min(minY, ...ys);
    maxX = Math.max(maxX, ...xs);
    maxY = Math.max(maxY, ...ys);
  }

  return Number.isFinite(minX)
    ? { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
    : { x: 0, y: 0, width: 0, height: 0 };
}

/** The converter's default font size, for labels that don't set one. */
const DEFAULT_FONT_SIZE = 20;
/** Below this scale, strokes and arrowheads are drawn thin to match the small shapes. */
const THIN_STROKE_SCALE = 0.6;
/** Excalidraw's padding between a container and its label (BOUND_TEXT_PADDING). */
const LABEL_PADDING = 5;
/**
 * The share of a container's size its label may use (Excalidraw's
 * getMaxContainerWidth/Height): all of a rectangle, half of a diamond, the
 * inscribed square of an ellipse.
 */
const LABEL_AREA_SHARE: Record<string, number> = {
  rectangle: 1,
  diamond: 0.5,
  ellipse: Math.SQRT1_2,
};

/**
 * The label padding doesn't shrink with the diagram, so a shrunk container
 * has less room for its (shrunk) text than before, and words break mid-word.
 * Grows the container around its center by the room the padding took.
 */
function keepLabelRoom(skeleton: MermaidSkeleton, scale: number): MermaidSkeleton {
  const share = LABEL_AREA_SHARE[skeleton.type];

  if (scale >= 1 || !share || !skeleton.label || skeleton.width === undefined) {
    return skeleton;
  }

  const grow = (2 * LABEL_PADDING * (1 - scale)) / share;
  return {
    ...skeleton,
    x: (skeleton.x ?? 0) - grow / 2,
    y: (skeleton.y ?? 0) - grow / 2,
    width: skeleton.width + grow,
    height: (skeleton.height ?? 0) + grow,
  };
}

/**
 * Scales skeletons (positions, sizes, points, font sizes) to fit `box` and
 * centers them in it. Never grows them past `maxScale`.
 */
export function fitSkeletonsInto(
  skeletons: MermaidSkeleton[],
  box: { x: number; y: number; width: number; height: number },
  maxScale = 1,
): { skeletons: MermaidSkeleton[]; scale: number } {
  const bounds = getSkeletonBounds(skeletons);
  const scaleBy = (scale: number) => {
    // Never rounded up: a label a fraction larger than its shrunk container wraps
    const scaleFont = (size: unknown) =>
      Math.max(
        1,
        Math.floor((typeof size === "number" ? size : DEFAULT_FONT_SIZE) * scale * 10) / 10,
      );

    return skeletons.map((skeleton) =>
      keepLabelRoom(
        {
          ...skeleton,
          x: ((skeleton.x ?? 0) - bounds.x) * scale,
          y: ((skeleton.y ?? 0) - bounds.y) * scale,
          ...(skeleton.width !== undefined ? { width: skeleton.width * scale } : {}),
          ...(skeleton.height !== undefined ? { height: skeleton.height * scale } : {}),
          ...(skeleton.points
            ? { points: skeleton.points.map(([px, py]) => [px * scale, py * scale]) }
            : {}),
          ...(skeleton.type === "text" ? { fontSize: scaleFont(skeleton.fontSize) } : {}),
          ...(scale < THIN_STROKE_SCALE && skeleton.type !== "text" && skeleton.type !== "image"
            ? { strokeWidth: 1 }
            : {}),
          ...(skeleton.label
            ? { label: { ...skeleton.label, fontSize: scaleFont(skeleton.label.fontSize) } }
            : {}),
        },
        scale,
      ),
    );
  };

  let scale = Math.min(
    maxScale,
    bounds.width ? box.width / bounds.width : maxScale,
    bounds.height ? box.height / bounds.height : maxScale,
  );
  let scaled = scaleBy(scale);
  let scaledBounds = getSkeletonBounds(scaled);

  // Containers grown for their labels can stick out a little: shrink a bit
  // more (the growth rises as the scale drops, hence a few rounds)
  for (
    let round = 0;
    round < 4 && (scaledBounds.width > box.width || scaledBounds.height > box.height);
    round++
  ) {
    scale *= Math.min(box.width / scaledBounds.width, box.height / scaledBounds.height) - 0.001;
    scaled = scaleBy(scale);
    scaledBounds = getSkeletonBounds(scaled);
  }

  const dx = box.x + (box.width - scaledBounds.width) / 2 - scaledBounds.x;
  const dy = box.y + (box.height - scaledBounds.height) / 2 - scaledBounds.y;

  return {
    scale,
    skeletons: scaled.map((skeleton) => ({
      ...skeleton,
      x: (skeleton.x ?? 0) + dx,
      y: (skeleton.y ?? 0) + dy,
    })),
  };
}

/**
 * Lays out and colors a Mermaid definition as skeletons with fresh ids,
 * without writing anything. Throws `MermaidSyntaxError` for invalid input.
 */
export function prepareMermaidSkeletons(conversion: MermaidConversion, options: MermaidBuildOptions): MermaidConversion {
  const { profile } = options;
  const step = <T>(name: string, run: () => T): T => timed(profile, name, run);
  const routingPass = (pass: McpRoutingPass, run: () => void) => {
    if (!profile?.skip?.has(pass)) {
      step(pass, run);
    }
  };

  const skeletonsToRoute = conversion.skeletons as unknown as MermaidSkeleton[];

  step("theme", () => {
    if (options.colors !== "none") {
      applyMermaidTheme(conversion.model, conversion.skeletons);
    }

    applyMermaidEdgeStyles(conversion.model, conversion.skeletons);
  });

  const { model } = conversion;
  if (TRIANGLE_HEAD_TYPES.has(model.type)) {
    fillArrowheads(skeletonsToRoute);
  }

  if (model.type === "flowchart") {
    routingPass("straightenOrthogonalRoutes", () =>
      straightenOrthogonalRoutes(skeletonsToRoute, new Set(model.nodes.keys())),
    );
  }

  if (model.type === "flowchart" || model.type === "state") {
    const nodeIds = new Set(model.type === "flowchart" ? model.nodes.keys() : model.states.keys());
    routingPass("separateOpposingEdges", () => separateOpposingEdges(skeletonsToRoute, nodeIds));
    routingPass("spreadSharedPorts", () => spreadSharedPorts(skeletonsToRoute, nodeIds));
  }

  if (model.type === "er") {
    // ER cards have separately positioned rows and dividers: spread their
    // relation ends without resizing the cards.
    const nodeIds = new Set(
      skeletonsToRoute.flatMap((skeleton) =>
        skeleton.type === "arrow"
          ? [skeleton.start?.id, skeleton.end?.id].filter((id): id is string => !!id)
          : [],
      ),
    );
    routingPass("spreadSharedPorts", () => spreadSharedPorts(skeletonsToRoute, nodeIds, false));
  }

  if (model.type === "flowchart") {
    const nodeIds = new Set(model.nodes.keys());
    routingPass("simplifyRoutes", () => simplifyRoutes(skeletonsToRoute, nodeIds));
    routingPass("spreadParallelRuns", () => spreadParallelRuns(skeletonsToRoute, nodeIds));
    routingPass("separateOverlappingRuns", () =>
      separateOverlappingRuns(skeletonsToRoute, nodeIds),
    );
  }

  // Swimlane headers share the __title suffix, but occupy an entire lane
  // edge (rotated for horizontal flows). Keep their laid-out alignment.
  if (model.type !== "flowchart" || model.mermaidType !== "swimlane") {
    step("placeSubgraphTitles", () => placeSubgraphTitles(skeletonsToRoute));
  }
  return conversion;
}

/** Apply caller customization and fresh ids after layout (no expensive routing). */
export function finishMermaidBuild<Conversion extends PlainMermaidConversion>(
  conversion: Conversion,
  options: MermaidBuildOptions,
): MermaidBuild<Conversion> {
  const { editable } = conversion;
  const skeletonsToRoute = conversion.skeletons as unknown as MermaidSkeleton[];
  options.customize?.(skeletonsToRoute);

  const fileIds = new Map(
    Object.keys(conversion.files ?? {}).map((fileId) => [fileId, nanoid(40)]),
  );
  const { skeletons, elementIds, newIds } = remapIds(skeletonsToRoute, fileIds);
  const clean = options.style === "clean";
  // Mind map connectors are curves by design; elsewhere clean arrows are straight
  const straightArrows = clean && conversion.type !== "mindmap";

  return {
    conversion,
    editable,
    // Clean: no hand-drawn strokes, and arrows as straight segments, not curves
    skeletons: skeletons
      .map((skeleton) =>
        // Pele routes only flowchart edges orthogonally (curve: "step"); --no-elbow keeps them plain
        conversion.type === "flowchart" && options.elbow !== false ? toElbowArrow(skeleton) : skeleton,
      )
      .map((skeleton) =>
        skeleton.type === "image" || !clean
          ? skeleton
          : {
              ...skeleton,
              roughness: 0,
              ...(skeleton.type === "arrow" && straightArrows ? { roundness: null } : {}),
            },
      ),
    elementIdByMermaidId: elementIds,
    elementIdBySkeletonIndex: newIds,
    ...(conversion.files
      ? {
          files: Object.fromEntries(
            Object.values(conversion.files).map((file) => {
              const id = fileIds.get(file.id)!;
              return [id, { ...file, id, created: Date.now() }];
            }),
          ),
        }
      : {}),
  };
}

/** Diagram types whose arrows get small filled heads instead of open ones. */
const TRIANGLE_HEAD_TYPES = new Set(["flowchart", "sequence"]);

/**
 * Small filled heads instead of the open "arrow" ones, which are wide and
 * read as a smear on thick edges. Arrows without an endArrowhead get the
 * default "arrow" one.
 */
function fillArrowheads(skeletons: MermaidSkeleton[]) {
  const head = (arrowhead: unknown) => (arrowhead === "arrow" ? "triangle" : arrowhead);

  for (const skeleton of skeletons) {
    if (skeleton.type === "arrow") {
      Object.assign(skeleton, {
        startArrowhead: head(skeleton.startArrowhead),
        endArrowhead: head(skeleton.endArrowhead === undefined ? "arrow" : skeleton.endArrowhead),
      });
    }
  }
}

/**
 * An arrow along an orthogonal route as an elbow arrow, which stays
 * orthogonal when what it connects is moved (see bindElbowArrows). Other
 * arrows (self-loops, curves) are kept as they are.
 */
function toElbowArrow(skeleton: MermaidSkeleton): MermaidSkeleton {
  if (
    skeleton.type !== "arrow" ||
    !skeleton.points ||
    skeleton.points.length < 2 ||
    (skeleton.start?.id && skeleton.start.id === skeleton.end?.id)
  ) {
    return skeleton;
  }

  const points = dropStraightRunPoints(skeleton.points);
  if (!isOrthogonalRoute(points)) {
    return skeleton;
  }

  return { ...skeleton, points, elbowed: true, roundness: null };
}

export function convertReferencedSkeletons(
  skeletons: MermaidSkeleton[],
  profile?: MermaidBuildProfile,
): ExcalidrawElement[] {
  const { skeletons: convertible, deferred } = deferUnsupportedBindings(skeletons);
  if (profile) {
    profile.converterInput = { skeletons: convertible, deferred };
  }
  const isDirect = (skeleton: MermaidSkeleton) =>
    skeleton.type === "arrow" &&
    skeleton.elbowed === true &&
    Boolean(skeleton.id && skeleton.points);
  // Include arrows with both bindings deferred: their middle segments must
  // be fixed before sticky-note binding refreshes their end legs.
  const unbound = timed(
    profile,
    "convertElements",
    () =>
      convertElements(
        convertible.map((skeleton) =>
          isDirect(skeleton) ? { ...skeleton, start: undefined, end: undefined } : skeleton,
        ) as unknown as AddElementSkeleton[],
      ) as ExcalidrawElement[],
  );
  const bound = timed(profile, "bindElbowArrows", () =>
    bindElbowArrows(unbound, convertible.filter(isDirect)),
  );
  return applyDeferredBindings(bound, deferred);
}

/**
 * Preserve the laid-out elbow routes without the converter binding and
 * rerouting each arrow several times first. The arrows were converted unbound; each
 * end is bound with the editor's own elbow binding on our route
 * (calculateFixedPointForElbowArrowBinding: the outline point at the binding
 * gap, keeping our place along the side), and the route is fitted to those
 * ends with its middle segments fixed. Routes that can't be fitted
 * get the editor's route between the bound ends, like the converter's.
 */
function bindElbowArrows(
  elements: ExcalidrawElement[],
  skeletons: MermaidSkeleton[],
): ExcalidrawElement[] {
  const skeletonById = new Map(skeletons.map((skeleton) => [skeleton.id!, skeleton]));
  const elementsMap = new Map(elements.map((element) => [element.id, element]));
  const labelPositions = new Map<string, number>();
  const boundArrowIds = new Map<string, string[]>();

  const next = withWindowPolyfill(() =>
    elements.map((element) => {
      const skeleton = skeletonById.get(element.id);
      if (!skeleton || element.type !== "arrow") {
        return element;
      }

      const route = absoluteRoute(skeleton);
      const [originX, originY] = route[0];
      const onRoute = {
        ...element,
        x: originX,
        y: originY,
        points: route.map(([x, y]) => [x - originX, y - originY]),
        startBinding: null,
        endBinding: null,
      };
      const bindEnd = (side: "start" | "end", snapToMiddle: boolean) => {
        const target = skeleton[side]?.id ? elementsMap.get(skeleton[side].id) : undefined;
        if (!target) {
          return { point: route[side === "start" ? 0 : route.length - 1], binding: null };
        }
        const { fixedPoint } = calculateFixedPointForElbowArrowBinding(
          onRoute as never,
          target as never,
          side,
          elementsMap as never,
          { value: 1 } as never,
          true,
          snapToMiddle,
        );
        const point = getGlobalFixedPointForBindableElement(
          fixedPoint,
          target as never,
          elementsMap as never,
        );
        return {
          point: [point[0], point[1]],
          binding: { elementId: target.id, fixedPoint, mode: "orbit" as const },
        };
      };

      let ends = [bindEnd("start", false), bindEnd("end", false)];
      const fitted = fitRouteToEnds(route, ends[0].point, ends[1].point);
      let update: Record<string, unknown>;
      if (fitted) {
        const position = skeleton.label?.labelPosition;
        if (typeof position === "number") {
          labelPositions.set(element.id, fractionAlong(fitted, pointAlong(route, position)));
        }
        const [fittedX, fittedY] = fitted[0];
        const points = fitted.map(([x, y]) => [x - fittedX, y - fittedY]);
        const xs = points.map(([x]) => x);
        const ys = points.map(([, y]) => y);
        update = {
          x: fittedX,
          y: fittedY,
          points,
          width: Math.max(...xs) - Math.min(...xs),
          height: Math.max(...ys) - Math.min(...ys),
          fixedSegments:
            points.length > 3
              ? points.slice(2, -1).map((end, index) => ({
                  start: points[index + 1],
                  end,
                  index: index + 2,
                }))
              : null,
        };
      } else {
        // as the converter binds: snapped to a side's middle, then routed by the editor
        ends = [bindEnd("start", true), bindEnd("end", true)];
        const [startX, startY] = ends[0].point;
        const points = [
          [0, 0],
          [ends[1].point[0] - startX, ends[1].point[1] - startY],
        ];
        update = {
          x: startX,
          y: startY,
          ...updateElbowArrowPoints(
            { ...element, x: startX, y: startY, points } as never,
            elementsMap as never,
            {
              points: points as never,
              startBinding: ends[0].binding as never,
              endBinding: ends[1].binding as never,
            },
          ),
        };
      }

      for (const { binding } of ends) {
        if (binding) {
          boundArrowIds.set(binding.elementId, [
            ...(boundArrowIds.get(binding.elementId) ?? []),
            element.id,
          ]);
        }
      }
      return Object.assign({}, element, update, {
        startBinding: ends[0].binding,
        endBinding: ends[1].binding,
      }) as ExcalidrawElement;
    }),
  );

  return next.map((element) => {
    if (element.type === "text" && element.containerId && labelPositions.has(element.containerId)) {
      return Object.assign({}, element, { labelPosition: labelPositions.get(element.containerId) });
    }
    const arrowIds = boundArrowIds.get(element.id);
    return arrowIds
      ? (Object.assign({}, element, {
          boundElements: [
            ...(element.boundElements ?? []).filter((bound) => !arrowIds.includes(bound.id)),
            ...arrowIds.map((id) => ({ id, type: "arrow" as const })),
          ],
        }) as ExcalidrawElement)
      : element;
  });
}

/**
 * The shortest first or last leg of an elbow route: shorter ones hide under
 * the arrowhead or turn the arrow back on itself.
 */
const MIN_END_LEG = 8;

/**
 * An orthogonal route moved onto new ends. Binding moves an end out to the
 * binding gap and snaps one near the middle of a side (a diamond's vertex)
 * onto it, so the legs into the shapes slide sideways with their ends. A leg
 * the gap left shorter than MIN_END_LEG pushes the run before it outwards
 * (just that far: the runs beside it are on their own tracks), or, between
 * two shapes too close for that, the run goes halfway. A straight route
 * whose ends no longer line up gets a jog halfway. Null when a leg would
 * still be too short.
 */
function fitRouteToEnds(route: number[][], start: number[], end: number[]): number[][] | null {
  if (route.length === 2) {
    if (isAxisAligned(start, end)) {
      return [start, end];
    }
    const along = Math.abs(route[1][1] - route[0][1]) > Math.abs(route[1][0] - route[0][0]) ? 1 : 0;
    const middle = (start[along] + end[along]) / 2;
    return along === 1
      ? [start, [start[0], middle], [end[0], middle], end]
      : [start, [middle, start[1]], [middle, end[1]], end];
  }

  const points = route.map((point) => [...point]);
  const last = points.length - 1;
  // Each leg: its tip, its corner, the axis it runs along, its direction
  // (corner to tip), and the point before its corner on the same run
  const legs = (
    [
      [0, 1, 2, start],
      [last, last - 1, last - 2, end],
    ] as const
  ).map(([tip, corner, before, value]) => {
    const along = Math.abs(route[corner][0] - route[tip][0]) < 0.5 ? 1 : 0;
    const direction = Math.sign(route[tip][along] - route[corner][along]);
    return { tip, corner, before, value, along, direction };
  });
  const legLength = ({ tip, corner, along, direction }: (typeof legs)[number]) =>
    (points[tip][along] - points[corner][along]) * direction;

  for (const { tip, corner, value, along } of legs) {
    points[tip] = [...value];
    points[corner][1 - along] = value[1 - along];
  }

  for (const leg of legs) {
    if (legLength(leg) < MIN_END_LEG && leg.before !== 0 && leg.before !== last) {
      const run = points[leg.tip][leg.along] - leg.direction * MIN_END_LEG;
      points[leg.corner][leg.along] = run;
      points[leg.before][leg.along] = run;
    }
  }

  // Two parallel legs joined by one run, too close for both: halfway
  if (
    last === 3 &&
    legs[0].along === legs[1].along &&
    legs.some((leg) => legLength(leg) < MIN_END_LEG)
  ) {
    const along = legs[0].along;
    const run = (points[0][along] + points[3][along]) / 2;
    points[1][along] = run;
    points[2][along] = run;
  }

  const fitted = dropStraightRunPoints(points);
  return legs.every((leg) => legLength(leg) >= MIN_END_LEG - 0.5) && isOrthogonalRoute(fitted)
    ? fitted
    : null;
}

/** Converts, lays out and colors a Mermaid definition as skeletons with fresh ids. */
export async function buildMermaidSkeletons(options: MermaidBuildOptions): Promise<MermaidBuild> {
  const conversion = await convertMermaid(options.definition, {
    ...options,
    // Clean diagrams read like the clean slides and tables: Nunito text
    fontFamily: options.style === "clean" ? "Nunito" : "Excalifont",
  });
  return finishMermaidBuild(prepareMermaidSkeletons(conversion, options), options);
}
