// Excalidraw+'s MCP layout check (libs/server/scene-write, scene-check.layout.ts), which its write
// tools run after every change. Here `excalidraw check` and `excalidraw mermaid` run it in the
// browser page, measuring text with the fonts Excalidraw draws it with. The fixes it suggests name
// the CLI's options where the MCP's name its tools.
import { FONT_FAMILY } from "@excalidraw/common";
import { findMissingLetters, fontForText } from "./font-coverage";
import { measureTextLineWidth } from "./text";
import { SLIDE_CONTENT_KEY, SLIDE_DECOR_KEY } from "./presentation-keys";

import type { ExcalidrawElement } from "./elements";

/**
 * Deterministic layout checks over stored elements: the problems users see
 * in AI-made scenes (text sticking out of shapes, arrows cutting through
 * shapes, labels on top of shapes, overlapping boxes), reported with element
 * ids and a fix the model can apply. Geometry is exact for rectangles,
 * diamonds and ellipses; curved arrows are checked along their points.
 */

type Point = { x: number; y: number };
type Box = { x1: number; y1: number; x2: number; y2: number };

export type LayoutIssueType =
  | "text_overflow"
  | "arrow_through_shape"
  | "arrow_inside_bound_shape"
  | "label_overlap"
  | "shape_overlap"
  | "text_overlap"
  | "unbound_arrow_end"
  | "arrow_detour"
  | "not_in_frame"
  | "word_break"
  | "line_through_text"
  | "arrow_overlap"
  | "arrow_crossing"
  | "diagram_aspect"
  | "tight_text"
  | "missing_glyphs"
  | "preexisting_issues"
  | "check_incomplete";

export interface LayoutIssue {
  type: LayoutIssueType;
  severity: "error" | "warning";
  elementIds: string[];
  message: string;
  /**
   * Who placed what the issue is about: "generator" when it involves content
   * a generator tool or compose_slide wrote (tagged in customData), else
   * "freeform" (drawn in the editor, or added with edit_scene_content: the
   * scene can't tell the two apart). Not set on check_incomplete.
   */
  source?: "generator" | "freeform";
}

const SHAPE_TYPES = new Set([
  "rectangle",
  "diamond",
  "ellipse",
  "stickynote",
  "image",
  "embeddable",
  "iframe",
]);

/** Pixels a path may graze a shape's edge before it counts as entering it. */
const EDGE_TOLERANCE = 6;
/** Arrow endpoints this close to a shape look attached to it. */
const NEAR_SHAPE_DISTANCE = 16;
const SAMPLE_STEP = 4;
const MIN_TARGET_SIZE = 32;
/** An arrow longer than this many times the distance it bridges, plus slack, detours. */
const DETOUR_FACTOR = 1.6;
const DETOUR_SLACK = 120;
/** An elbow route that reverses within this distance makes a visible U-turn hook. */
const U_TURN_SPAN = 60;
const U_TURN_MIN_LEG = 8;
/** Arrows closer than this along this length run on top of each other. */
const ARROW_OVERLAP_DISTANCE = 6;
const ARROW_OVERLAP_LENGTH = 40;
/** Ends of two arrows this close together are a shared endpoint (a merge). */
const SHARED_END_DISTANCE = 16;
/** Generated diagrams wider (or taller) than this ratio don't fit one screen. */
/** The farthest a card's drop shadow sits from it (polish guide: 6 px). */
const SHADOW_OFFSET = 16;
/** Arrow labels closer than this read as one. */
const LABEL_GAP = 6;
/** Free text closer than this to the edge of the box it sits in looks cramped. */
const MIN_TEXT_INSET = 8;
/** The inset to suggest instead. */
const TEXT_INSET = 12;

const MAX_DIAGRAM_RATIO = 3;
const MIN_DIAGRAM_ASPECT_SIZE = 1600;
/**
 * A long diagram fitted to this screen and shown at least at this scale still
 * reads (labels about 15 px and up), so it isn't reported.
 */
const READABLE_SCREEN = { width: 1920, height: 1080, minScale: 0.75 };

type Element = ExcalidrawElement & {
  containerId?: string | null;
  text?: string;
  originalText?: string;
  points?: readonly (readonly [number, number])[];
  startBinding?: { elementId: string } | null;
  endBinding?: { elementId: string } | null;
  boundElements?: readonly { id: string; type: string }[] | null;
  endArrowhead?: string | null;
  startArrowhead?: string | null;
  fontSize?: number;
  fontFamily?: number;
  textAlign?: string;
  elbowed?: boolean;
};

const isShape = (element: Element) => SHAPE_TYPES.has(element.type);

const hasLabel = (shape: Element) =>
  shape.type === "stickynote" || !!shape.boundElements?.some((bound) => bound.type === "text");

type DiagramTags = { mcpDiagramId?: string; mcpGroupTitle?: boolean } | undefined;

/**
 * Laid out by a generator tool (a diagram, chart, or table), so its text
 * placement isn't the model's to fix, e.g. the top-aligned headers of ER
 * entities.
 */
const isGenerated = (element: Element) => {
  const tags = element.customData as Record<string, unknown> | undefined;
  return !!(tags?.mcpDiagramId || tags?.mcpChartId || tags?.mcpTableId);
};

/**
 * Written by a generator tool (diagram, chart, table) or compose_slide, both
 * of which tag what they write in customData. Everything else is freeform:
 * drawn in the editor or placed with edit_scene_content, which look the same.
 */
export const isGeneratedContent = (element: ExcalidrawElement) =>
  isGenerated(element as Element) ||
  !!(element.customData as Record<string, unknown> | undefined)?.[SLIDE_CONTENT_KEY];

/**
 * What a hand-drawn figure is made of: shapes without a label, lines, free
 * text and images, none of them written by a generator tool or compose_slide
 * (their content keeps its checks). A group of these holding two shapes or
 * more is one figure, e.g. a cloud of overlapping ellipses with its name.
 */
const isDrawingPart = (element: Element) => {
  if (isGeneratedContent(element)) {
    return false;
  }
  return (
    (isShape(element) && !hasLabel(element)) ||
    element.type === "line" ||
    element.type === "freedraw" ||
    (element.type === "text" && !element.containerId)
  );
};

/**
 * A generated diagram's group title band sits on its group's top edge, so
 * the diagram's own arrows into the group cross it; nothing the model can move.
 */
const isOwnGroupTitle = (shape: Element, arrow: Element) => {
  const tags = shape.customData as DiagramTags;
  return (
    !!tags?.mcpGroupTitle && tags.mcpDiagramId === (arrow.customData as DiagramTags)?.mcpDiagramId
  );
};

function boxOf(element: Element): Box {
  if (element.points?.length) {
    const xs = element.points.map((point) => element.x + point[0]);
    const ys = element.points.map((point) => element.y + point[1]);
    return { x1: Math.min(...xs), y1: Math.min(...ys), x2: Math.max(...xs), y2: Math.max(...ys) };
  }

  return {
    x1: Math.min(element.x, element.x + element.width),
    y1: Math.min(element.y, element.y + element.height),
    x2: Math.max(element.x, element.x + element.width),
    y2: Math.max(element.y, element.y + element.height),
  };
}

const area = (box: Box) => Math.max(0, box.x2 - box.x1) * Math.max(0, box.y2 - box.y1);

function intersection(a: Box, b: Box): Box | null {
  const box = {
    x1: Math.max(a.x1, b.x1),
    y1: Math.max(a.y1, b.y1),
    x2: Math.min(a.x2, b.x2),
    y2: Math.min(a.y2, b.y2),
  };
  return box.x2 > box.x1 && box.y2 > box.y1 ? box : null;
}

const containsBox = (outer: Box, inner: Box, tolerance = 2) =>
  inner.x1 >= outer.x1 - tolerance &&
  inner.y1 >= outer.y1 - tolerance &&
  inner.x2 <= outer.x2 + tolerance &&
  inner.y2 <= outer.y2 + tolerance;

const shrink = (box: Box, by: number): Box => ({
  x1: box.x1 + by,
  y1: box.y1 + by,
  x2: box.x2 - by,
  y2: box.y2 - by,
});

/** The point in the element's unrotated frame. */
function unrotate(element: Element, point: Point): Point {
  if (!element.angle) {
    return point;
  }

  const cx = element.x + element.width / 2;
  const cy = element.y + element.height / 2;
  const cos = Math.cos(-element.angle);
  const sin = Math.sin(-element.angle);
  const dx = point.x - cx;
  const dy = point.y - cy;
  return { x: cx + dx * cos - dy * sin, y: cy + dx * sin + dy * cos };
}

/**
 * Whether `point` lies inside the shape, at least `inset` px from its outline.
 * `box`: the shape's box, when the caller has it.
 */
function isInsideShape(shape: Element, point: Point, inset = 0, box = boxOf(shape)): boolean {
  const { x, y } = unrotate(shape, point);
  const halfWidth = (box.x2 - box.x1) / 2 - inset;
  const halfHeight = (box.y2 - box.y1) / 2 - inset;

  if (halfWidth <= 0 || halfHeight <= 0) {
    return false;
  }

  const dx = Math.abs(x - (box.x1 + box.x2) / 2) / halfWidth;
  const dy = Math.abs(y - (box.y1 + box.y2) / 2) / halfHeight;

  switch (shape.type) {
    case "diamond":
      return dx + dy < 1;
    case "ellipse":
      return dx * dx + dy * dy < 1;
    default:
      return dx < 1 && dy < 1;
  }
}

function pathPoints(element: Element): Point[] {
  return (element.points ?? []).map((point) => ({
    x: element.x + point[0],
    y: element.y + point[1],
  }));
}

/**
 * A point along a path, on its segment `segment` (from points[segment]);
 * `first`/`last` delimit its samples in the array, including duplicate vertices.
 */
type PathSample = Point & { segment: number; first: number; last: number };

/** Samples along the path, skipping `skipStart`/`skipEnd` px at its ends. */
function samplePath(points: Point[], skipStart = 0, skipEnd = 0): PathSample[] {
  const lengths = points
    .slice(1)
    .map((point, index) => Math.hypot(point.x - points[index].x, point.y - points[index].y));
  const total = lengths.reduce((sum, length) => sum + length, 0);
  const samples: PathSample[] = [];
  let walked = 0;

  for (const [index, length] of lengths.entries()) {
    const a = points[index];
    const b = points[index + 1];
    const steps = Math.max(1, Math.ceil(length / SAMPLE_STEP));
    const first = samples.length;

    for (let step = 0; step <= steps; step++) {
      const along = walked + (length * step) / steps;

      if (along < skipStart || along > total - skipEnd) {
        continue;
      }

      samples.push({
        x: a.x + ((b.x - a.x) * step) / steps,
        y: a.y + ((b.y - a.y) * step) / steps,
        segment: index,
        first,
        last: 0,
      });
    }

    for (let sample = first; sample < samples.length; sample++) {
      samples[sample].last = samples.length - 1;
    }

    walked += length;
  }

  return samples;
}

/** Conservative sample indices for the part of a segment inside a box.
 * Original predicates and original sample coordinates still decide hits. */
function sampleWindow(a: Point, b: Point, box: Box, steps: number): [number, number] | null {
  let lo = 0,
    hi = 1;
  for (const [origin, delta, min, max] of [
    [a.x, b.x - a.x, box.x1, box.x2],
    [a.y, b.y - a.y, box.y1, box.y2],
  ]) {
    if (min > max) return null;
    if (delta === 0) {
      if (origin < min || origin > max) return null;
    } else {
      const first = (min - origin) / delta,
        last = (max - origin) / delta;
      lo = Math.max(lo, Math.min(first, last));
      hi = Math.min(hi, Math.max(first, last));
      if (lo > hi) return null;
    }
  }
  // Include one sample on either side to avoid rounding away a boundary hit.
  return [Math.max(0, Math.ceil(lo * steps) - 1), Math.min(steps, Math.floor(hi * steps) + 1)];
}

function distanceToBox(point: Point, box: Box): number {
  const dx = Math.max(box.x1 - point.x, 0, point.x - box.x2);
  const dy = Math.max(box.y1 - point.y, 0, point.y - box.y2);
  return Math.hypot(dx, dy);
}

const WHITESPACE = /\s/;
/** Characters Excalidraw may wrap after (hyphens and dashes), or around (CJK). */
const BREAK_AFTER = /[-\u2010-\u2014\u2212]/;
const CJK = /[\u1100-\u11ff\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/;

/**
 * A word that wrapping split mid-word: Excalidraw wraps labels and
 * fixed-width text into `text`, keeping the input in `originalText`, and
 * breaks a word only when it is wider than the box. Breaks at whitespace,
 * after hyphens and around CJK characters are regular wrapping.
 */
export function findBrokenWord(
  element: Pick<Element, "originalText" | "text">,
): { word: string; head: string } | undefined {
  const original = element.originalText;
  const wrapped = element.text ?? "";

  // Unknown when the two disagree (an edit that left originalText stale)
  if (
    !original ||
    original === wrapped ||
    original.replace(/\s+/g, "") !== wrapped.replace(/\s+/g, "")
  ) {
    return undefined;
  }

  let index = 0;
  for (let position = 0; position < wrapped.length; position++) {
    if (!WHITESPACE.test(wrapped[position])) {
      while (WHITESPACE.test(original[index] ?? "")) {
        index++;
      }
      index++;
      continue;
    }

    let runEnd = position;
    while (runEnd + 1 < wrapped.length && WHITESPACE.test(wrapped[runEnd + 1])) {
      runEnd++;
    }
    const run = wrapped.slice(position, runEnd + 1);
    position = runEnd;

    if (WHITESPACE.test(original[index] ?? " ")) {
      while (WHITESPACE.test(original[index] ?? "")) {
        index++;
      }
      continue;
    }

    const before = original[index - 1] ?? "";
    const after = original[index] ?? "";
    if (run.includes("\n") && !BREAK_AFTER.test(before) && !CJK.test(before) && !CJK.test(after)) {
      const start = original.slice(0, index).search(/\S+$/);
      const end = index + (original.slice(index).match(/^\S+/)?.[0].length ?? 0);
      return { word: original.slice(start, end), head: original.slice(start, index) };
    }
  }

  return undefined;
}

type Measure = (line: string, fontSize: number, fontFamily?: number) => number;

/** Font family names of Excalidraw's fontFamily numbers, for measuring. */
const FONT_FAMILY_NAMES = new Map(
  Object.entries(FONT_FAMILY).map(([name, value]) => [value as number, name]),
);

/**
 * Where the glyphs of each line of a text element are: narrower than the
 * element when it is aligned inside a wider box, and without the line
 * spacing above and below.
 */
function inkBoxes(text: Element, measure: Measure): Box[] {
  const box = boxOf(text);

  // A rotated text takes the box its rotated rectangle covers (a -90°
  // axis label is tall and narrow)
  if (text.angle) {
    const cx = (box.x1 + box.x2) / 2;
    const cy = (box.y1 + box.y2) / 2;
    const halfWidth = (box.x2 - box.x1) / 2;
    const halfHeight = (box.y2 - box.y1) / 2;
    const cos = Math.abs(Math.cos(text.angle));
    const sin = Math.abs(Math.sin(text.angle));
    const dx = halfWidth * cos + halfHeight * sin;
    const dy = halfWidth * sin + halfHeight * cos;
    return [{ x1: cx - dx, y1: cy - dy, x2: cx + dx, y2: cy + dy }];
  }

  const lines = (text.text ?? "").split("\n");
  const lineHeight = (box.y2 - box.y1) / Math.max(1, lines.length);
  const fontSize = Math.min(text.fontSize ?? lineHeight / 1.25, lineHeight);

  return lines.flatMap((line, index) => {
    if (!line.trim()) {
      return [];
    }

    const width = Math.min(box.x2 - box.x1, measure(line.trimEnd(), fontSize, text.fontFamily));
    const x1 =
      text.textAlign === "center"
        ? (box.x1 + box.x2 - width) / 2
        : text.textAlign === "right"
          ? box.x2 - width
          : box.x1;
    const top = box.y1 + index * lineHeight + (lineHeight - fontSize) / 2;

    return [{ x1, y1: top + fontSize * 0.1, x2: x1 + width, y2: top + fontSize * 0.9 }];
  });
}

function unionBox(boxes: Box[]): Box | null {
  if (!boxes.length) {
    return null;
  }

  return {
    x1: Math.min(...boxes.map((box) => box.x1)),
    y1: Math.min(...boxes.map((box) => box.y1)),
    x2: Math.max(...boxes.map((box) => box.x2)),
    y2: Math.max(...boxes.map((box) => box.y2)),
  };
}

const isInBox = (point: Point, box: Box) =>
  point.x > box.x1 && point.x < box.x2 && point.y > box.y1 && point.y < box.y2;

/** Whether a box covers part of a shape's real outline (ellipses and diamonds aren't boxes). */
function boxHitsShape(box: Box, shape: Element, shapeBox: Box): boolean {
  const overlap = intersection(box, shapeBox);

  if (!overlap) {
    return false;
  }

  if (shape.type !== "ellipse" && shape.type !== "diamond" && !shape.angle) {
    return true;
  }

  const step = Math.max(2, Math.min(overlap.x2 - overlap.x1, overlap.y2 - overlap.y1) / 8);
  for (let x = overlap.x1; x <= overlap.x2; x += step) {
    for (let y = overlap.y1; y <= overlap.y2; y += step) {
      if (isInsideShape(shape, { x, y }, 2, shapeBox)) {
        return true;
      }
    }
  }

  return false;
}

function pointsBox(points: Point[]): Box {
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  return { x1: Math.min(...xs), y1: Math.min(...ys), x2: Math.max(...xs), y2: Math.max(...ys) };
}

function squaredDistanceToSegment(point: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lengthSquared = dx * dx + dy * dy;
  const t = lengthSquared
    ? Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSquared))
    : 0;
  const x = point.x - (a.x + t * dx);
  const y = point.y - (a.y + t * dy);
  return x * x + y * y;
}

/** Where two segments cross inside both, or null (touching, parallel, or on one line). */
function segmentCrossing(p1: Point, p2: Point, q1: Point, q2: Point): Point | null {
  const rx = p2.x - p1.x;
  const ry = p2.y - p1.y;
  const sx = q2.x - q1.x;
  const sy = q2.y - q1.y;
  const denominator = rx * sy - ry * sx;
  if (Math.abs(denominator) < 1e-9) {
    return null;
  }
  const t = ((q1.x - p1.x) * sy - (q1.y - p1.y) * sx) / denominator;
  const u = ((q1.x - p1.x) * ry - (q1.y - p1.y) * rx) / denominator;
  return t > 0 && t < 1 && u > 0 && u < 1 ? { x: p1.x + t * rx, y: p1.y + t * ry } : null;
}

/**
 * How many times path `a` crosses path `b`, away from both paths' ends:
 * arrows meeting at a shape touch there by design.
 */
function countCrossings(a: Point[], b: Point[]): number {
  const ends = [a[0], a[a.length - 1], b[0], b[b.length - 1]];
  let count = 0;
  for (let i = 1; i < a.length; i++) {
    for (let j = 1; j < b.length; j++) {
      const point = segmentCrossing(a[i - 1], a[i], b[j - 1], b[j]);
      if (
        point &&
        ends.every((end) => Math.hypot(point.x - end.x, point.y - end.y) > SHARED_END_DISTANCE)
      ) {
        count++;
      }
    }
  }
  return count;
}

/**
 * The longest stretch (px) along which arrow `a` runs within
 * ARROW_OVERLAP_DISTANCE of arrow `b`, leaving out stretches that start or end
 * at an endpoint the two share: arrows merging into (or splitting from) the
 * same point are drawn that way on purpose.
 */
function overlapLength(
  a: Point[],
  b: Point[],
  samples: PathSample[] = samplePath(a),
  /** b's box grown by ARROW_OVERLAP_DISTANCE: samples outside it aren't close */
  near: Box = shrink(pointsBox(b), -ARROW_OVERLAP_DISTANCE),
): number {
  const sharedEnds = [a[0], a[a.length - 1]].filter((end) =>
    [b[0], b[b.length - 1]].some(
      (other) => Math.hypot(end.x - other.x, end.y - other.y) <= SHARED_END_DISTANCE,
    ),
  );
  const nearSharedEnd = (point: Point) =>
    sharedEnds.some((end) => Math.hypot(point.x - end.x, point.y - end.y) <= SHARED_END_DISTANCE);
  // Per segment of a, the segments of b that come close to it: only they can
  // come close to its samples (huge diagrams compare thousands of pairs)
  const bSegmentBoxes = b.slice(1).map((point, index) => pointsBox([b[index], point]));
  const closeSegments = new Map<number, number[]>();
  const closeSegmentsOf = (segment: number) => {
    let found = closeSegments.get(segment);
    if (!found) {
      const reach = shrink(pointsBox([a[segment], a[segment + 1]]), -ARROW_OVERLAP_DISTANCE);
      found = [];
      for (const [index, box] of bSegmentBoxes.entries()) {
        if (box.x1 <= reach.x2 && reach.x1 <= box.x2 && box.y1 <= reach.y2 && reach.y1 <= box.y2) {
          found.push(index + 1);
        }
      }
      closeSegments.set(segment, found);
    }
    return found;
  };
  const isClose = (sample: PathSample) =>
    closeSegmentsOf(sample.segment).some(
      (index) =>
        squaredDistanceToSegment(sample, b[index - 1], b[index]) <= ARROW_OVERLAP_DISTANCE ** 2,
    );

  // Clip to the union of the target segments' expanded boxes, not its whole
  // path box (which can span a huge empty area). Exact distance checks still
  // decide hits; original sample indices preserve reported overlap lengths.
  const windowsBySegment = new Map<number, [number, number][]>();
  const windowsOf = (sample: PathSample) => {
    let windows = windowsBySegment.get(sample.segment);
    if (windows) return windows;
    const a0 = a[sample.segment],
      a1 = a[sample.segment + 1];
    const steps = Math.max(1, Math.ceil(Math.hypot(a1.x - a0.x, a1.y - a0.y) / SAMPLE_STEP));
    const first = sample.first;
    const ranges = closeSegmentsOf(sample.segment)
      .flatMap((index) => {
        const range = sampleWindow(
          a0,
          a1,
          shrink(bSegmentBoxes[index - 1], -ARROW_OVERLAP_DISTANCE),
          steps,
        );
        return range ? [[first + range[0], first + range[1]] as [number, number]] : [];
      })
      .sort((a, b) => a[0] - b[0]);
    windows = [];
    for (const range of ranges) {
      const last = windows[windows.length - 1];
      if (last && range[0] <= last[1] + 1) last[1] = Math.max(last[1], range[1]);
      else windows.push(range);
    }
    windowsBySegment.set(sample.segment, windows);
    return windows;
  };
  let longest = 0;
  let runStart = -1;

  for (let index = 0; index <= samples.length; index++) {
    const sample = samples[index];
    const close =
      index < samples.length &&
      sample.x >= near.x1 &&
      sample.x <= near.x2 &&
      sample.y >= near.y1 &&
      sample.y <= near.y2 &&
      isClose(sample);

    if (close && runStart < 0) {
      runStart = index;
    } else if (!close && runStart >= 0) {
      const first = samples[runStart];
      const last = samples[index - 1];
      if (!nearSharedEnd(first) && !nearSharedEnd(last)) {
        longest = Math.max(longest, (index - 1 - runStart) * SAMPLE_STEP);
      }
      runStart = -1;
    }

    // Flush a run at its first non-close sample before jumping across a gap.
    // Otherwise separate windows would be counted as one continuous overlap.
    if (!close && sample) {
      const next = windowsOf(sample).find((range) => range[1] >= index);
      if (!next) index = sample.last;
      else if (index < next[0]) index = next[0] - 1;
    }
  }

  return longest;
}

/**
 * A U-turn in an elbow route: two legs on the same axis in opposite
 * directions, joined by a short leg. Brackets around a long side (loops
 * back to an earlier step) are fine.
 */
function hasUTurn(points: Point[]): boolean {
  const legs = points
    .slice(1)
    .map((point, index) => ({ dx: point.x - points[index].x, dy: point.y - points[index].y }))
    .filter((leg) => Math.abs(leg.dx) + Math.abs(leg.dy) > 0.5);

  return legs.slice(2).some((third, index) => {
    const first = legs[index];
    const middle = legs[index + 1];
    const along = (leg: { dx: number; dy: number }) =>
      Math.abs(first.dx) >= Math.abs(first.dy) ? leg.dx : leg.dy;
    const across = (leg: { dx: number; dy: number }) =>
      Math.abs(first.dx) >= Math.abs(first.dy) ? leg.dy : leg.dx;

    return (
      Math.abs(along(first)) >= U_TURN_MIN_LEG &&
      Math.abs(along(third)) >= U_TURN_MIN_LEG &&
      Math.sign(along(first)) === -Math.sign(along(third)) &&
      Math.abs(along(middle)) < 1 &&
      Math.abs(across(middle)) < U_TURN_SPAN
    );
  });
}

/** Grid cell of the spatial index, in px. */
const INDEX_CELL = 256;
/** Boxes over more cells than this aren't gridded: every query returns them. */
const MAX_INDEX_CELLS = 4096;

/** The box an element covers when rotated: the square its half-diagonal sweeps. */
function coverBox(element: Element, box: Box): Box {
  if (!element.angle) {
    return box;
  }
  const cx = (box.x1 + box.x2) / 2;
  const cy = (box.y1 + box.y2) / 2;
  const radius = Math.hypot(box.x2 - box.x1, box.y2 - box.y1) / 2;
  return { x1: cx - radius, y1: cy - radius, x2: cx + radius, y2: cy + radius };
}

/**
 * Items by the grid cells their boxes cover, so the pairwise checks compare
 * an element only with those near it instead of with every other one (huge
 * scenes made them quadratic). `near` returns every item whose box touches
 * the query box, plus some that don't, in the items' order.
 */
function createBoxIndex<T>(items: readonly T[], boxOf: (item: T) => Box | null | undefined) {
  const cells = new Map<string, number[]>();
  const everywhere: number[] = [];
  const cellRange = (box: Box) => {
    const range = {
      x1: Math.floor(box.x1 / INDEX_CELL),
      y1: Math.floor(box.y1 / INDEX_CELL),
      x2: Math.floor(box.x2 / INDEX_CELL),
      y2: Math.floor(box.y2 / INDEX_CELL),
    };
    const count = (range.x2 - range.x1 + 1) * (range.y2 - range.y1 + 1);
    return Number.isFinite(count) && count <= MAX_INDEX_CELLS ? range : null;
  };

  items.forEach((item, index) => {
    const box = boxOf(item);
    if (!box) {
      return;
    }
    const range = cellRange(box);
    if (!range) {
      everywhere.push(index);
      return;
    }
    for (let x = range.x1; x <= range.x2; x++) {
      for (let y = range.y1; y <= range.y2; y++) {
        const key = `${x},${y}`;
        const cell = cells.get(key);
        if (cell) {
          cell.push(index);
        } else {
          cells.set(key, [index]);
        }
      }
    }
  });

  return {
    /** Items near `box`; with `after`, only those later in order than that index. */
    near(box: Box, after = -1): T[] {
      const range = cellRange(box);
      const found = new Set(everywhere);
      if (!range) {
        items.forEach((_, index) => found.add(index));
      } else {
        for (let x = range.x1; x <= range.x2; x++) {
          for (let y = range.y1; y <= range.y2; y++) {
            for (const index of cells.get(`${x},${y}`) ?? []) {
              found.add(index);
            }
          }
        }
      }
      return [...found]
        .filter((index) => index > after)
        .sort((a, b) => a - b)
        .map((index) => items[index]);
    },
  };
}

export interface CheckLayoutOptions {
  /** Only report issues that involve one of these elements. */
  focusIds?: Set<string>;
  maxIssues?: number;
  /** Stop checking after this long (ms); the result says it is incomplete. */
  budgetMs?: number;
  /** R&D (MCP lab): filled with the time each check section took, in ms. */
  sectionMs?: Record<string, number>;
  /**
   * The scene before a write: issues it already had are left out, so a write
   * reports only the problems it caused, not those of the drawing it went into.
   */
  baseline?: LayoutBaseline;
}

export interface LayoutBaseline {
  elements: readonly ExcalidrawElement[];
  /**
   * The id each copy the write made was copied from (duplicated slides and
   * shapes): a problem the copy inherited from its original isn't new.
   */
  copiedFrom?: ReadonlyMap<string, string>;
}

/** An issue and every element it is about (named or related), sorted. */
type FoundIssue = { issue: LayoutIssue; ids: string[] };

/**
 * Bound a single check's compute time. Production runs in the bounded worker
 * pool; a scene that exceeds this budget reports a partial check.
 */
const CHECK_BUDGET_MS = 2000;

export function checkSceneLayout(
  allElements: readonly ExcalidrawElement[],
  options: CheckLayoutOptions = {},
): { issues: LayoutIssue[]; total: number } {
  const { found, incomplete } = findLayoutIssues(allElements, options);
  let issues = found;

  // Issues the scene had before the write, by type and the elements they are
  // about (messages carry sizes and labels, which a write may change), are
  // left out before truncating, so old issues can't crowd out a new one
  const { baseline } = options;
  let preexisting: FoundIssue[] = [];
  if (baseline) {
    const keyOf = ({ issue, ids }: FoundIssue, copiedFrom?: ReadonlyMap<string, string>) =>
      `${issue.type}:${(copiedFrom ? [...new Set(ids.map((id) => copiedFrom.get(id) ?? id))].sort() : ids).join(",")}`;
    const existed = new Set(
      baseline.elements.filter((element) => !element.isDeleted).map((element) => element.id),
    );
    // What was there of the focus: changed elements and the originals of copies
    const focusIds = options.focusIds
      ? new Set(
          [...options.focusIds]
            .map((id) => baseline.copiedFrom?.get(id) ?? id)
            .filter((id) => existed.has(id)),
        )
      : undefined;

    if (!focusIds || focusIds.size) {
      const before = new Set(
        findLayoutIssues(baseline.elements, { ...options, focusIds }).found.map((old) =>
          keyOf(old),
        ),
      );
      issues = found.filter((item) => !before.has(keyOf(item, baseline.copiedFrom)));
      preexisting = found.filter((item) => before.has(keyOf(item, baseline.copiedFrom)));
    }
  }

  const all = issues.map(({ issue }) => issue);
  if (incomplete) {
    all.push({
      type: "check_incomplete",
      severity: "warning",
      elementIds: [],
      message: `The layout check stopped after ${(options.budgetMs ?? CHECK_BUDGET_MS) / 1000} s: the scene is too big to check at once, so some issues may be missing. Check one frame (--frame-id) or the elements you changed (--element-ids).`,
    });
  }

  const order: Record<LayoutIssue["severity"], number> = { error: 0, warning: 1 };
  all.sort((a, b) => order[a.severity] - order[b.severity]);
  const listed = all.slice(0, options.maxIssues ?? 30);

  // Left out, but not silently: a write that tried to fix one of them (a
  // move that still overlaps) would otherwise look clean
  if (preexisting.length) {
    listed.push(describePreexisting(preexisting, options.focusIds));
  }

  return { issues: listed, total: all.length };
}

/** One entry for the problems the changed elements already had before a write. */
function describePreexisting(
  preexisting: FoundIssue[],
  focusIds: ReadonlySet<string> | undefined,
): LayoutIssue {
  const elementIds = [
    ...new Set(preexisting.flatMap(({ ids }) => ids.filter((id) => !focusIds || focusIds.has(id)))),
  ].slice(0, 20);
  const counts = new Map<string, number>();
  for (const { issue } of preexisting) {
    counts.set(issue.type, (counts.get(issue.type) ?? 0) + 1);
  }
  const types = [...counts].map(([type, count]) => `${count} ${type}`).join(", ");
  const count = preexisting.length;

  return {
    type: "preexisting_issues",
    severity: "warning",
    elementIds,
    message: `The changed elements already had ${count} layout problem${count === 1 ? "" : "s"} before this write (${types}), not listed above. If this write was meant to fix one, it is still there. excalidraw check with these --element-ids lists them. In a person's drawing they may be its style: change them only if you placed these elements or the user asks.`,
  };
}

function findLayoutIssues(
  allElements: readonly ExcalidrawElement[],
  options: CheckLayoutOptions,
): { found: FoundIssue[]; incomplete: boolean } {
  let section = "setup";
  let sectionStart = performance.now();
  const mark = (next: string) => {
    if (options.sectionMs) {
      const now = performance.now();
      options.sectionMs[section] = (options.sectionMs[section] ?? 0) + now - sectionStart;
      sectionStart = now;
    }
    section = next;
  };

  // A composed slide's decoration overlaps its content by design
  const elements = (allElements as readonly Element[]).filter(
    (element) =>
      !element.isDeleted &&
      !(element.customData as Record<string, unknown> | undefined)?.[SLIDE_DECOR_KEY],
  );
  const byId = new Map(elements.map((element) => [element.id, element]));
  const shapes = elements.filter(isShape);
  const boxes = new Map(elements.map((element) => [element.id, boxOf(element)]));

  const pathCache = new Map<string, Point[]>();
  const sampleCache = new Map<string, PathSample[]>();
  const pathOf = (arrow: Element) => {
    let path = pathCache.get(arrow.id);
    if (!path) {
      path = pathPoints(arrow);
      pathCache.set(arrow.id, path);
    }
    return path;
  };
  const samplesOf = (arrow: Element) => {
    let samples = sampleCache.get(arrow.id);
    if (!samples) {
      samples = samplePath(pathOf(arrow));
      sampleCache.set(arrow.id, samples);
    }
    return samples;
  };

  const someSampleNear = (arrow: Element, box: Box, predicate: (point: Point) => boolean) => {
    const path = pathOf(arrow);
    const samples = samplesOf(arrow);
    // Use actual segment boundaries, not steps + 1: floating-point rounding
    // in samplePath can exclude a segment's final sample at the total length.
    for (let first = 0; first < samples.length; ) {
      const { segment, last } = samples[first];
      const a = path[segment];
      const b = path[segment + 1];
      const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / SAMPLE_STEP));
      const range = sampleWindow(a, b, box, steps);
      if (range) {
        const end = Math.min(last, first + range[1]);
        for (let index = first + range[0]; index <= end; index++) {
          if (predicate(samples[index])) return true;
        }
      }
      first = last + 1;
    }
    return false;
  };

  const penetratesOwnShape = (arrow: Element, shape: Element, side: "start" | "end") => {
    const points = pathOf(arrow);
    const lengths = points
      .slice(1)
      .map((point, index) => Math.hypot(point.x - points[index].x, point.y - points[index].y));
    const total = lengths.reduce((sum, length) => sum + length, 0);
    const walked = [0];
    for (const length of lengths) walked.push(walked[walked.length - 1] + length);
    const samples = samplesOf(arrow);
    const shapeBox = boxes.get(shape.id)!;
    let count = 0;
    for (let first = 0; first < samples.length; ) {
      const { segment, last } = samples[first];
      const length = lengths[segment];
      const steps = Math.max(1, Math.ceil(length / SAMPLE_STEP));
      const range = sampleWindow(
        points[segment],
        points[segment + 1],
        coverBox(shape, shapeBox),
        steps,
      );
      if (range) {
        const end = Math.min(last, first + range[1]);
        for (let index = first + range[0]; index <= end; index++) {
          const along = walked[segment] + (length * (index - first)) / steps;
          if (along < (side === "start" ? 0 : 12) || along > total - (side === "end" ? 0 : 12))
            continue;
          if (isInsideShape(shape, samples[index], EDGE_TOLERANCE * 2, shapeBox) && ++count > 2)
            return true;
        }
      }
      first = last + 1;
    }
    return false;
  };

  const labelOf = (element: Element): string | undefined => {
    if (element.type === "text") {
      return element.text;
    }
    const textId = element.boundElements?.find((bound) => bound.type === "text")?.id;
    return textId ? byId.get(textId)?.text : undefined;
  };
  const describe = (element: Element) => {
    const label = labelOf(element)?.replace(/\s+/g, " ").trim();
    const shortLabel = label && label.length > 40 ? `${label.slice(0, 37)}...` : label;
    return `${element.type}${shortLabel ? ` "${shortLabel}"` : ""} (${element.id})`;
  };
  /** A text element, or the label of the shape it belongs to. */
  const describeText = (owner: Element) =>
    owner.type === "text" ? describe(owner) : `the label of ${describe(owner)}`;
  const found: FoundIssue[] = [];
  const focus = options.focusIds;
  /** With a focus, work that can only report elements outside it is skipped. */
  const touchesFocus = (...ids: (string | undefined)[]) =>
    !focus || ids.some((id) => id !== undefined && focus.has(id));
  const deadline = Date.now() + (options.budgetMs ?? CHECK_BUDGET_MS);
  let incomplete = false;
  /** Called once per element of every loop: past the budget, the rest is skipped. */
  const outOfTime = () => (incomplete ||= Date.now() > deadline);
  /** `relatedIds`: elements the issue is about beyond the ones it names. */
  const report = (issue: LayoutIssue, relatedIds: readonly string[] = []) => {
    const ids = [...new Set([...issue.elementIds, ...relatedIds])].sort();
    if (!focus || ids.some((id) => focus.has(id))) {
      const generated = ids.some((id) => {
        const element = byId.get(id);
        return !!element && isGeneratedContent(element);
      });
      found.push({ issue: { ...issue, source: generated ? "generator" : "freeform" }, ids });
    }
  };
  const widths = new Map<string, number>();
  const measure: Measure = (line, fontSize, fontFamily) => {
    const family = (fontFamily !== undefined && FONT_FAMILY_NAMES.get(fontFamily)) || "Excalifont";
    const key = `${fontSize}:${family}:${line}`;
    let width = widths.get(key);
    if (width === undefined) {
      width = measureTextLineWidth(line, fontSize, family);
      widths.set(key, width);
    }
    return width;
  };
  const texts = elements.filter((element) => element.type === "text");
  const inkById = new Map(texts.map((text) => [text.id, inkBoxes(text, measure)]));
  // Where everything is, so each check compares an element only with those near it
  const elementIndex = createBoxIndex(elements, (element) =>
    coverBox(element, boxes.get(element.id)!),
  );
  const shapeIndex = createBoxIndex(shapes, (shape) => coverBox(shape, boxes.get(shape.id)!));
  const shapeOrder = new Map(shapes.map((shape, index) => [shape.id, index]));
  // Backgrounds: lanes, group boundaries and cards holding other content.
  // Arrows and labels may cross them freely. Found when first asked about.
  const backgrounds = new Map<string, boolean>();
  const isBackground = (shape: Element) => {
    let background = backgrounds.get(shape.id);
    if (background === undefined) {
      const box = boxes.get(shape.id)!;
      background = false;
      for (const other of elementIndex.near(box)) {
        if (outOfTime()) {
          break;
        }
        if (
          other.id !== shape.id &&
          other.containerId !== shape.id &&
          (isShape(other) || (other.type === "text" && !other.containerId)) &&
          area(boxes.get(other.id)!) < area(box) &&
          containsBox(box, boxes.get(other.id)!, 0)
        ) {
          background = true;
          break;
        }
      }
      backgrounds.set(shape.id, background);
    }
    return background;
  };
  // Lines a point lies on (within a px), e.g. a sequence diagram's lifelines
  const isOnLine = (point: Point) =>
    elementIndex
      .near({ x1: point.x - 1, y1: point.y - 1, x2: point.x + 1, y2: point.y + 1 })
      .some((line) => {
        if (line.type !== "line") {
          return false;
        }
        const path = pathPoints(line);
        return path
          .slice(1)
          .some((b, index) => squaredDistanceToSegment(point, path[index], b) <= 1);
      });
  // Shapes that frame a point, e.g. a lane, group boundary or card behind it.
  const shapesAround = (point: Point) =>
    shapeIndex
      .near({ x1: point.x, y1: point.y, x2: point.x, y2: point.y })
      .filter((shape) => isInsideShape(shape, point, 0, boxes.get(shape.id)!));

  // Grouped drawings (isDrawingPart): their shapes overlap on purpose, and
  // text on one sits in the whole figure, not in the piece under its corner
  const groupMembers = new Map<string, Element[]>();
  for (const element of elements) {
    for (const groupId of element.groupIds ?? []) {
      const members = groupMembers.get(groupId);
      if (members) {
        members.push(element);
      } else {
        groupMembers.set(groupId, [element]);
      }
    }
  }
  const drawingGroups = new Map<string, boolean>();
  const isDrawingGroup = (groupId: string) => {
    let drawing = drawingGroups.get(groupId);
    if (drawing === undefined) {
      const members = groupMembers.get(groupId) ?? [];
      drawing = members.filter(isShape).length > 1 && members.every(isDrawingPart);
      drawingGroups.set(groupId, drawing);
    }
    return drawing;
  };
  /**
   * Whether two elements are parts of one grouped drawing: the innermost
   * group they share is a drawing (groups around it hold more, so a group
   * around a non-drawing one is none either). Two drawings grouped with a
   * labeled node or an arrow are checked against each other as before.
   */
  const inSameDrawing = (a: Element, b: Element) => {
    const shared = a.groupIds?.find((groupId) => b.groupIds?.includes(groupId));
    return !!shared && isDrawingGroup(shared);
  };
  type Figure = { id: string; groupId: string; shapes: Element[]; box: Box };
  /** Per drawing group, the figure each of its shapes belongs to. */
  const figuresByGroup = new Map<string, Map<string, Figure>>();
  const figuresOf = (groupId: string) => {
    let figures = figuresByGroup.get(groupId);
    if (figures) {
      return figures;
    }
    // A figure is the shapes that partially overlap, directly or through
    // others: a shape nested in another is content on it (a box on a board),
    // and shapes apart from each other (two clouds) are two figures
    const pieces = groupMembers.get(groupId)!.filter(isShape);
    const pieceIndex = createBoxIndex(pieces, (piece) => boxes.get(piece.id)!);
    const order = new Map(pieces.map((piece, index) => [piece.id, index]));
    const parent = pieces.map((_, index) => index);
    const root = (index: number): number =>
      parent[index] === index ? index : (parent[index] = root(parent[index]));
    for (const [index, piece] of pieces.entries()) {
      const box = boxes.get(piece.id)!;
      for (const other of pieceIndex.near(box, index)) {
        const otherBox = boxes.get(other.id)!;
        if (
          intersection(box, otherBox) &&
          !containsBox(box, otherBox, 4) &&
          !containsBox(otherBox, box, 4)
        ) {
          parent[root(order.get(other.id)!)] = root(index);
        }
      }
    }
    const byRoot = new Map<number, Element[]>();
    for (const [index, piece] of pieces.entries()) {
      byRoot.set(root(index), [...(byRoot.get(root(index)) ?? []), piece]);
    }
    figures = new Map();
    for (const [rootIndex, members] of byRoot) {
      if (members.length < 2) {
        continue;
      }
      const figure = {
        id: `${groupId}:${rootIndex}`,
        groupId,
        shapes: members,
        box: unionBox(members.map((member) => boxes.get(member.id)!))!,
      };
      for (const member of members) {
        figures.set(member.id, figure);
      }
    }
    figuresByGroup.set(groupId, figures);
    return figures;
  };
  /** The figure a shape is a piece of, in its outermost drawing group. */
  const figureOf = (shape: Element): Figure | undefined => {
    let outermost: string | undefined;
    for (const groupId of shape.groupIds ?? []) {
      if (!isDrawingGroup(groupId)) {
        break;
      }
      outermost = groupId;
    }
    return outermost ? figuresOf(outermost).get(shape.id) : undefined;
  };
  const describeFigure = (figure: Figure) =>
    `the drawing of ${figure.shapes.length} grouped shapes (group ${figure.groupId})`;

  mark("text overflow");
  // Text sticking out of the shape it sits in (or its own container)
  for (const text of elements) {
    if (outOfTime()) {
      break;
    }

    if (text.type !== "text") {
      continue;
    }

    const brokenWord = findBrokenWord(text);
    if (brokenWord) {
      const owner = text.containerId ? byId.get(text.containerId) : undefined;
      report({
        type: "word_break",
        severity: "error",
        elementIds: [...(owner ? [owner.id] : []), text.id],
        message: `${describe(owner ?? text)} breaks the word "${brokenWord.word}" mid-word, after "${brokenWord.head}": its box is narrower than the word. Use shorter words, a smaller fontSize, or a wider box.`,
      });
    }

    const fontFamily = text.fontFamily ?? FONT_FAMILY.Excalifont;
    const missingLetters = findMissingLetters(text.originalText ?? text.text ?? "", fontFamily);
    if (missingLetters.length) {
      const owner = text.containerId ? byId.get(text.containerId) : undefined;
      const replacement = fontForText(fontFamily, [text.originalText ?? text.text ?? ""]);
      report({
        type: "missing_glyphs",
        severity: "warning",
        elementIds: [...(owner ? [owner.id] : []), text.id],
        message: `${describeText(owner ?? text)} uses ${FONT_FAMILY_NAMES.get(fontFamily)} (fontFamily ${fontFamily}), which has no ${missingLetters.join(" ")}: the editor draws them in a thin fallback font. Set fontFamily ${replacement} (${FONT_FAMILY_NAMES.get(replacement)}) on this text.`,
      });
    }

    const ink = inkById.get(text.id)!;
    const container = text.containerId ? byId.get(text.containerId) : undefined;

    if (container && isShape(container)) {
      const containerBox = boxes.get(container.id)!;
      if (!containsBox(containerBox, boxes.get(text.id)!, 4)) {
        report({
          type: "text_overflow",
          severity: "error",
          elementIds: [container.id, text.id],
          message: `The label of ${describe(container)} does not fit inside it. Enlarge the shape or shorten the label.`,
        });
      } else if (
        container.type === "rectangle" &&
        !isGenerated(container) &&
        (text.textAlign !== "center" || text.verticalAlign !== "middle")
      ) {
        // The editor keeps aligned labels at its fixed 5 px padding
        report({
          type: "tight_text",
          severity: "warning",
          elementIds: [container.id, text.id],
          message: `The ${text.textAlign !== "center" ? text.textAlign : text.verticalAlign}-aligned label of ${describe(container)} sits 5 px from the box's edge, which looks cramped. Patch its alignment (update {"id": "${container.id}", "label": {"textAlign": "${text.textAlign}", "verticalAlign": "${text.verticalAlign}"}}) to turn it into an inset label ${TEXT_INSET} px or more from the edges (widen the box first if its longest word doesn't fit with 8 px on each side), or center it.`,
        });
      }
      continue;
    }

    const textBox = unionBox(ink);
    if (container || !textBox) {
      continue;
    }

    // The smallest shape, or grouped drawing (checked by its whole box), the
    // text starts in
    const anchor = { x: textBox.x1 + 2, y: textBox.y1 + 2 };
    const [hostEntry] = shapesAround(anchor)
      .map((shape) => {
        const figure = figureOf(shape);
        return { shape, figure, box: figure?.box ?? boxes.get(shape.id)! };
      })
      .sort((a, b) => area(a.box) - area(b.box));

    if (hostEntry) {
      const { shape: host, figure, box: hostBox } = hostEntry;
      if (!containsBox(hostBox, textBox, 4)) {
        const overflow = Math.round(
          Math.max(textBox.x2 - hostBox.x2, textBox.y2 - hostBox.y2, hostBox.x1 - textBox.x1),
        );
        report({
          type: "text_overflow",
          severity: "error",
          elementIds: [text.id, host.id],
          message: figure
            ? `${describe(text)} sticks out of ${describeFigure(figure)} by ${overflow}px. Shorten the text, lower its fontSize, or enlarge the drawing.`
            : `${describe(text)} sticks out of ${describe(host)} by ${overflow}px. Shorten the text, lower its fontSize, widen the shape, or make it the shape's label.`,
        });
      } else if (!figure && host.type === "rectangle" && !isGenerated(text)) {
        const inset = Math.min(
          textBox.x1 - hostBox.x1,
          textBox.y1 - hostBox.y1,
          hostBox.x2 - textBox.x2,
          hostBox.y2 - textBox.y2,
        );
        if (inset < MIN_TEXT_INSET) {
          report({
            type: "tight_text",
            severity: "warning",
            elementIds: [text.id, host.id],
            message: `${describe(text)} sits ${Math.max(0, Math.round(inset))} px from the edge of ${describe(host)}, which looks cramped. Keep text at least ${TEXT_INSET} px inside the box: move it inward, give it a narrower width, or enlarge the box.`,
          });
        }
      }
      continue;
    }

    // Free text partially covering a shape it doesn't start in (text within a
    // grouped drawing's box sits on the drawing)
    for (const shape of shapeIndex.near(textBox)) {
      const shapeBox = boxes.get(shape.id)!;
      const figure = figureOf(shape);
      if (
        ink.some((line) => boxHitsShape(shrink(line, 1), shape, shapeBox)) &&
        !containsBox(textBox, shapeBox) &&
        !(figure && containsBox(figure.box, textBox, 4))
      ) {
        report({
          type: "text_overlap",
          severity: "warning",
          elementIds: [text.id, shape.id],
          message: `${describe(text)} overlaps ${describe(shape)}. Move the text off the shape or make it the shape's label.`,
        });
        break;
      }
    }
  }

  mark("arrows vs shapes");
  // Arrows
  for (const arrow of elements) {
    if (arrow.type !== "arrow" || !arrow.points || arrow.points.length < 2 || outOfTime()) {
      continue;
    }

    const points = pathOf(arrow);
    const start = points[0];
    const end = points[points.length - 1];
    const startShape = arrow.startBinding ? byId.get(arrow.startBinding.elementId) : undefined;
    const endShape = arrow.endBinding ? byId.get(arrow.endBinding.elementId) : undefined;
    // An arrow outside the focus can still pass through a focused shape
    const arrowInFocus = touchesFocus(arrow.id, startShape?.id, endShape?.id);
    // Grown by a pixel: a straight horizontal or vertical arrow has no area
    const arrowBox = shrink(boxes.get(arrow.id)!, -1);

    for (const shape of shapeIndex.near(arrowBox)) {
      if (
        (!arrowInFocus && !touchesFocus(shape.id)) ||
        shape.id === startShape?.id ||
        shape.id === endShape?.id ||
        // Another piece of the grouped drawing the arrow is bound to
        (startShape && inSameDrawing(shape, startShape)) ||
        (endShape && inSameDrawing(shape, endShape)) ||
        isBackground(shape) ||
        isOwnGroupTitle(shape, arrow)
      ) {
        continue;
      }

      const shapeBox = boxes.get(shape.id)!;

      // A lane, group or card the arrow starts or ends in is its background,
      // and so is a grouped drawing it starts or ends on
      if (
        !intersection(arrowBox, shapeBox) ||
        (figureOf(shape)?.shapes ?? [shape]).some(
          (piece) =>
            isInsideShape(piece, start, 0, boxes.get(piece.id)!) ||
            isInsideShape(piece, end, 0, boxes.get(piece.id)!),
        )
      ) {
        continue;
      }

      // A shape without an outline (e.g. a title band) is only its text
      const outlineless = shape.strokeColor === "transparent";
      const labelId = shape.boundElements?.find((bound) => bound.type === "text")?.id;
      const label = labelId ? byId.get(labelId) : undefined;
      const textBox = label ? shrink(boxes.get(label.id)!, 2) : undefined;
      const hits = outlineless
        ? textBox && someSampleNear(arrow, textBox, (point) => isInBox(point, textBox))
        : someSampleNear(arrow, coverBox(shape, shapeBox), (point) =>
            isInsideShape(shape, point, EDGE_TOLERANCE, shapeBox),
          );

      if (hits) {
        report({
          type: "arrow_through_shape",
          severity: "error",
          elementIds: [arrow.id, shape.id],
          message: `${describe(arrow)} passes through ${describe(shape)}. Reroute it around the shape (elbowed arrow with a detour, or move the shape), or connect from another side.`,
        });
      }
    }

    if (!arrowInFocus) {
      continue;
    }

    // Elbow routes much longer than the distance between their ends: U-turns
    // between shapes too close together, or bound sides facing away
    const pathLength = points
      .slice(1)
      .reduce(
        (sum, point, index) =>
          sum + Math.abs(point.x - points[index].x) + Math.abs(point.y - points[index].y),
        0,
      );
    const directLength = Math.abs(end.x - start.x) + Math.abs(end.y - start.y);

    if (
      arrow.elbowed &&
      // Not a self-loop
      !(startShape && startShape.id === endShape?.id) &&
      pathLength > directLength * DETOUR_FACTOR + DETOUR_SLACK
    ) {
      report({
        type: "arrow_detour",
        severity: "warning",
        elementIds: [
          arrow.id,
          ...[startShape?.id, endShape?.id].filter((id): id is string => !!id),
        ],
        message: `${describe(arrow)} takes a detour (${Math.round(pathLength)}px of line for ${Math.round(directLength)}px between its ends). Leave at least 60px between the shapes' facing sides, or bind the sides that face each other.`,
      });
    } else if (
      arrow.elbowed &&
      !(startShape && startShape.id === endShape?.id) &&
      hasUTurn(points)
    ) {
      report({
        type: "arrow_detour",
        severity: "warning",
        elementIds: [
          arrow.id,
          ...[startShape?.id, endShape?.id].filter((id): id is string => !!id),
        ],
        message: `${describe(arrow)} makes a U-turn: it leaves a side facing away from its target and turns back within ${U_TURN_SPAN}px. Bind the sides that face each other (fixedPoint), or leave at least ${U_TURN_SPAN}px between the shapes.`,
      });
    }

    // Running inside its own start/end shape (e.g. "inside" bindings that
    // start at a diamond's center instead of its edge)
    for (const [shape, side] of [
      [startShape, "start"],
      [endShape, "end"],
    ] as const) {
      if (!shape || !isShape(shape)) {
        continue;
      }

      // A leader line or callout (from a text label, or bound at one end
      // only) may deliberately point at a spot inside its target with an
      // "inside" binding
      const binding = (side === "start" ? arrow.startBinding : arrow.endBinding) as
        | { mode?: string }
        | null
        | undefined;
      const connectsShapes = !!startShape && isShape(startShape) && !!endShape && isShape(endShape);
      if (binding?.mode === "inside" && !connectsShapes) {
        continue;
      }

      // From a container to a shape inside it (a composite state's
      // transition to one of its states), the arrow can only run inside
      const otherEnd = side === "start" ? end : start;
      if (isInsideShape(shape, otherEnd, 0, boxes.get(shape.id)!)) {
        continue;
      }

      const ownEnd = side === "start" ? start : end;

      if (
        penetratesOwnShape(arrow, shape, side) ||
        isInsideShape(shape, ownEnd, EDGE_TOLERANCE * 2, boxes.get(shape.id)!)
      ) {
        report({
          type: "arrow_inside_bound_shape",
          severity: "error",
          elementIds: [arrow.id, shape.id],
          message: `${describe(arrow)} runs inside ${describe(shape)} instead of stopping at its edge. Bind with mode "orbit" and a fixedPoint on the edge facing the other end (diamonds: a vertex).`,
        });
      }
    }

    // Unbound ends that look attached
    for (const [binding, point, head, side] of [
      [arrow.startBinding, start, arrow.startArrowhead, "start"],
      [arrow.endBinding, end, arrow.endArrowhead, "end"],
    ] as const) {
      if (binding) {
        continue;
      }

      // Only ends with an arrowhead point at something; badges and icons
      // (under MIN_TARGET_SIZE) aren't targets.
      if (!head) {
        continue;
      }

      // An end on a line points at the line (a sequence message at a lifeline)
      if (isOnLine(point)) {
        continue;
      }

      const near = shapeIndex
        .near(shrink({ x1: point.x, y1: point.y, x2: point.x, y2: point.y }, -NEAR_SHAPE_DISTANCE))
        .find(
          (shape) =>
            shape.width >= MIN_TARGET_SIZE &&
            shape.height >= MIN_TARGET_SIZE &&
            distanceToBox(point, boxes.get(shape.id)!) <= NEAR_SHAPE_DISTANCE &&
            !isInsideShape(shape, side === "start" ? end : start, 0, boxes.get(shape.id)!) &&
            !containsBox(boxes.get(shape.id)!, arrowBox),
        );

      if (near) {
        report({
          type: "unbound_arrow_end",
          severity: "warning",
          elementIds: [arrow.id, near.id],
          message: `The ${side} of ${describe(arrow)} touches ${describe(near)} but is not bound to it, so it detaches when the shape moves. Add ${side}Binding { elementId, fixedPoint, mode: "orbit" }.`,
        });
      }
    }
  }

  mark("arrow labels");
  // Arrow labels on top of shapes or other labels
  const arrowLabels = elements.filter((text) => {
    const container = text.type === "text" && text.containerId ? byId.get(text.containerId) : null;
    return container?.type === "arrow";
  });

  const labelIndex = createBoxIndex(arrowLabels, (label) =>
    shrink(boxes.get(label.id)!, -LABEL_GAP / 2),
  );
  const labelCrossers = elements.filter(
    (other) => other.type === "arrow" && !!other.points?.length,
  );
  const labelCrosserIndex = createBoxIndex(labelCrossers, (other) =>
    shrink(boxes.get(other.id)!, -1),
  );

  for (const [index, label] of arrowLabels.entries()) {
    if (outOfTime()) {
      break;
    }

    const arrow = byId.get(label.containerId!)!;
    const labelBox = shrink(boxes.get(label.id)!, 2);

    for (const shape of shapeIndex.near(labelBox)) {
      const shapeBox = boxes.get(shape.id)!;
      // Backgrounds (lanes, groups) behind the label are fine
      if (isBackground(shape) && !containsBox(labelBox, shapeBox)) {
        const bound = [arrow.startBinding?.elementId, arrow.endBinding?.elementId];
        if (!bound.includes(shape.id)) {
          continue;
        }
        // an arrow from the container to a shape inside it is labeled inside it
        const path = pathPoints(arrow);
        const otherEnd = arrow.startBinding?.elementId === shape.id ? path.at(-1) : path[0];
        if (otherEnd && isInsideShape(shape, otherEnd, 0, shapeBox)) {
          continue;
        }
      }

      const overlap = intersection(labelBox, shapeBox);
      if (overlap && area(overlap) > 16 && boxHitsShape(labelBox, shape, shapeBox)) {
        report({
          type: "label_overlap",
          severity: "error",
          elementIds: [arrow.id, shape.id],
          message: `The label of ${describe(arrow)} covers ${describe(shape)}. Shorten the label, make the arrow longer (more space between the shapes), or move the label with label.position (0 = start, 1 = end).`,
        });
      }
    }

    for (const other of labelCrosserIndex.near(labelBox)) {
      if (other.type !== "arrow" || other.id === arrow.id || !other.points?.length) {
        continue;
      }

      if (!intersection(labelBox, shrink(boxes.get(other.id)!, -1))) {
        continue;
      }

      const crossing = someSampleNear(
        other,
        labelBox,
        (point) =>
          point.x > labelBox.x1 &&
          point.x < labelBox.x2 &&
          point.y > labelBox.y1 &&
          point.y < labelBox.y2,
      );

      if (crossing) {
        report({
          type: "label_overlap",
          severity: "warning",
          elementIds: [arrow.id, other.id],
          message: `${describe(other)} runs across the label of ${describe(arrow)}. Move the label with label.position or reroute one of the arrows.`,
        });
      }
    }

    // Labels closer than a few pixels read as one ("Yes No", "GoogleEmail")
    for (const other of labelIndex.near(shrink(boxes.get(label.id)!, -LABEL_GAP / 2), index)) {
      if (
        intersection(
          shrink(boxes.get(label.id)!, -LABEL_GAP / 2),
          shrink(boxes.get(other.id)!, -LABEL_GAP / 2),
        )
      ) {
        report({
          type: "label_overlap",
          severity: "warning",
          elementIds: [arrow.id, other.containerId!],
          message: `The labels of ${describe(arrow)} and ${describe(byId.get(other.containerId!)!)} overlap or run together. Move one with label.position, space the arrows apart, or (generated diagrams) shorten or drop one label.`,
        });
      }
    }
  }

  mark("shape overlaps");
  // Shapes partially overlapping (containment is intended: lanes, cards on
  // boards). Only where it hides content: labeled shapes, cards and groups
  // holding other elements, or text under the overlap. Unlabeled shapes
  // overlapping are a drawing (clouds, a rocket), translucent ones a Venn
  // diagram, markers (dots, badges) sit on things on purpose, and a card's
  // drop shadow sits behind it. The pieces of a grouped drawing (a cloud of
  // ellipses) overlap each other by design, a shape within a drawing's box
  // sits on it, and two drawings overlapping are reported once.
  // Whether `front`, in front of `shape`, covers its label where they
  // overlap: a sticky note's whole body, else the label's text
  const coversLabel = (shape: Element, front: Element, overlap: Box) =>
    shapeOrder.get(front.id)! > shapeOrder.get(shape.id)! &&
    (shape.type === "stickynote" ||
      !!shape.boundElements?.some(
        (bound) =>
          bound.type === "text" && inkById.get(bound.id)?.some((ink) => intersection(ink, overlap)),
      ));
  const isMarker = (shape: Element) =>
    shape.width < MIN_TARGET_SIZE && shape.height < MIN_TARGET_SIZE;
  // A same-size copy a few px off, behind a card, is its drop shadow: it
  // overlaps whatever its card does, so it isn't checked itself
  const isShadowOf = (behind: Element, front: Element) =>
    !hasLabel(behind) &&
    Math.abs(behind.width - front.width) <= 2 &&
    Math.abs(behind.height - front.height) <= 2 &&
    Math.abs(behind.x - front.x) <= SHADOW_OFFSET &&
    Math.abs(behind.y - front.y) <= SHADOW_OFFSET;
  // Shapes are in z-order: a shadow has its card above it
  const shadows = new Map<string, boolean>();
  const isShadow = (shape: Element) => {
    let shadow = shadows.get(shape.id);
    if (shadow === undefined) {
      shadow = false;
      const reach = shrink(boxes.get(shape.id)!, -(SHADOW_OFFSET + 2));
      for (const front of shapeIndex.near(reach, shapeOrder.get(shape.id)!)) {
        if (outOfTime()) {
          break;
        }
        if (isShadowOf(shape, front)) {
          shadow = true;
          break;
        }
      }
      shadows.set(shape.id, shadow);
    }
    return shadow;
  };
  const freeInk = texts
    .filter((text) => !text.containerId)
    .flatMap((text) => inkById.get(text.id)!);

  // Quarter turns keep rectangles axis aligned, so swapping their extents
  // gives an exact box. Other rotations need oriented intersections, not an
  // enlarged bounding box that could introduce new false positives.
  const overlapBoxes = new Map(
    shapes.map((shape) => {
      const box = boxes.get(shape.id)!;
      const turns = (shape.angle ?? 0) / (Math.PI / 2);
      const quarterTurns = Math.round(turns);
      if (
        shape.type !== "rectangle" ||
        !(shape.customData as DiagramTags)?.mcpDiagramId ||
        Math.abs(turns - quarterTurns) > 1e-10 ||
        Math.abs(quarterTurns % 2) !== 1
      ) {
        return [shape.id, box];
      }
      const cx = (box.x1 + box.x2) / 2;
      const cy = (box.y1 + box.y2) / 2;
      const halfWidth = (box.y2 - box.y1) / 2;
      const halfHeight = (box.x2 - box.x1) / 2;
      return [
        shape.id,
        { x1: cx - halfWidth, y1: cy - halfHeight, x2: cx + halfWidth, y2: cy + halfHeight },
      ];
    }),
  );

  const reportedOverlaps = new Set<string>();

  for (const [index, a] of shapes.entries()) {
    if (outOfTime()) {
      break;
    }

    const aBox = overlapBoxes.get(a.id)!;
    const aFigure = figureOf(a);

    for (const b of shapeIndex.near(shrink(aBox, 2), index)) {
      if (outOfTime()) {
        break;
      }
      // Its issue names only the two shapes
      if (!touchesFocus(a.id, b.id)) {
        continue;
      }

      const bBox = overlapBoxes.get(b.id)!;
      const overlap = intersection(shrink(aBox, 2), shrink(bBox, 2));

      if (!overlap || containsBox(aBox, bBox, 4) || containsBox(bBox, aBox, 4)) {
        continue;
      }

      const bFigure = figureOf(b);
      const pair = [aFigure?.id ?? a.id, bFigure?.id ?? b.id].sort().join(" ");
      if (
        inSameDrawing(a, b) ||
        (aFigure && containsBox(aFigure.box, bBox, 4)) ||
        (bFigure && containsBox(bFigure.box, aBox, 4)) ||
        reportedOverlaps.has(pair)
      ) {
        continue;
      }

      if (
        isMarker(a) ||
        isMarker(b) ||
        isShadow(a) ||
        isShadow(b) ||
        a.opacity < 100 ||
        b.opacity < 100 ||
        !(
          // a shape half in a background (a node across its group's
          // border) is misplaced whatever it covers
          (
            (!isBackground(a) && !isBackground(b)
              ? coversLabel(a, b, overlap) || coversLabel(b, a, overlap)
              : hasLabel(a) || hasLabel(b)) ||
            (isBackground(a) && isBackground(b)) ||
            freeInk.some((line) => intersection(line, overlap))
          )
        )
      ) {
        continue;
      }

      reportedOverlaps.add(pair);
      report({
        type: "shape_overlap",
        severity: "warning",
        elementIds: [a.id, b.id],
        message: `${aFigure ? `${describe(a)} of ${describeFigure(aFigure)}` : describe(a)} and ${bFigure ? `${describe(b)} of ${describeFigure(bFigure)}` : describe(b)} partially overlap (${Math.round(overlap.x2 - overlap.x1)}x${Math.round(overlap.y2 - overlap.y1)}px). Move one apart, or nest one fully inside the other if that is intended.`,
      });
    }
  }

  mark("text overlaps");
  // Text on top of other text (labels included; arrow labels are checked above)
  const ownerOf = (text: Element) => (text.containerId ? byId.get(text.containerId) : undefined);
  const plainTexts = texts.filter((text) => ownerOf(text)?.type !== "arrow");
  const textBoxes = new Map(plainTexts.map((text) => [text.id, unionBox(inkById.get(text.id)!)]));
  const textIndex = createBoxIndex(plainTexts, (text) => textBoxes.get(text.id));

  for (const [index, a] of plainTexts.entries()) {
    if (outOfTime()) {
      break;
    }

    const aBox = textBoxes.get(a.id);
    if (!aBox) {
      continue;
    }

    for (const b of textIndex.near(aBox, index)) {
      if (outOfTime()) {
        break;
      }
      // Its issue names only the two texts' owners
      if (!touchesFocus((ownerOf(a) ?? a).id, (ownerOf(b) ?? b).id)) {
        continue;
      }

      const bBox = textBoxes.get(b.id);
      if (!aBox || !bBox || !intersection(aBox, bBox)) {
        continue;
      }

      const overlaps = inkById.get(a.id)!.some((line) =>
        inkById.get(b.id)!.some((other) => {
          const shared = intersection(line, other);
          return !!shared && area(shared) > 4;
        }),
      );

      if (overlaps) {
        const aOwner = ownerOf(a) ?? a;
        const bOwner = ownerOf(b) ?? b;
        report({
          type: "text_overlap",
          severity: "warning",
          elementIds: [aOwner.id, bOwner.id],
          message: `${describeText(aOwner)} overlaps ${describeText(bOwner)}. Move one apart, shorten it, or give it a wider box.`,
        });
      }
    }
  }

  mark("lines through text");
  // Lines and arrows running through text: gridlines through value labels,
  // axes through milestone labels. Arrows through shapes are checked above.
  const diagramOf = (element: Element) =>
    (element.customData as { mcpDiagramId?: string } | undefined)?.mcpDiagramId;
  const zIndex = new Map(elements.map((element, index) => [element.id, index]));
  // An opaque shape drawn above a line hides it, label included
  const hidesLine = (shape: Element | undefined, line: Element) =>
    !!shape &&
    shape.backgroundColor !== "transparent" &&
    shape.fillStyle === "solid" &&
    shape.opacity === 100 &&
    zIndex.get(shape.id)! > zIndex.get(line.id)!;

  for (const line of elements) {
    if (outOfTime()) {
      break;
    }

    if (
      (line.type !== "line" && line.type !== "arrow") ||
      !line.points ||
      line.points.length < 2 ||
      // A fill without an outline (a polygon's tinted area) draws no line
      line.strokeColor === "transparent"
    ) {
      continue;
    }

    const lineBox = shrink(boxes.get(line.id)!, -1);
    const samples = samplePath(pathPoints(line), 10, 10);
    const ends = [line.startBinding?.elementId, line.endBinding?.elementId];

    for (const text of textIndex.near(lineBox)) {
      const owner = ownerOf(text);
      const textBox = textBoxes.get(text.id);
      if (
        !textBox ||
        !intersection(lineBox, textBox) ||
        ends.includes(text.id) ||
        // Arrows through shapes (and their labels) are arrow_through_shape
        (line.type === "arrow" && owner) ||
        hidesLine(owner, line) ||
        // Generated diagrams place their own text
        (diagramOf(line) && diagramOf(line) === diagramOf(owner ?? text))
      ) {
        continue;
      }

      const ink = inkById.get(text.id)!.map((box) => shrink(box, 1));
      if (samples.some((point) => ink.some((box) => isInBox(point, box)))) {
        report({
          type: "line_through_text",
          severity: "warning",
          elementIds: [line.id, (owner ?? text).id],
          message: `${describe(line)} runs through ${describeText(owner ?? text)}. Move the text clear of the line${line.type === "arrow" ? ", or reroute the arrow" : ", or shorten the line (skip gridlines that would cross a label)"}.`,
        });
      }
    }
  }

  mark("arrow pairs");
  // Arrows drawn on top of each other: readers can't tell which goes where
  const arrows = elements.filter(
    (element) => element.type === "arrow" && element.points && element.points.length >= 2,
  );
  const nearBoxes = new Map(
    arrows.map((arrow) => [arrow.id, shrink(boxes.get(arrow.id)!, -ARROW_OVERLAP_DISTANCE)]),
  );
  const arrowIndex = createBoxIndex(arrows, (arrow) => nearBoxes.get(arrow.id));

  // Arrows crossing each other, per generated diagram ("" for the rest)
  const crossingsByDiagram = new Map<string, Array<[Element, Element, number]>>();

  for (const [index, a] of arrows.entries()) {
    if (outOfTime()) {
      break;
    }

    const aBox = nearBoxes.get(a.id)!;

    for (const b of arrowIndex.near(aBox, index)) {
      if (outOfTime()) {
        break;
      }

      const bBox = nearBoxes.get(b.id)!;
      if (!touchesFocus(a.id, b.id) || !intersection(aBox, bBox)) {
        continue;
      }

      const aPath = pathOf(a);
      const bPath = pathOf(b);
      const crossings = countCrossings(aPath, bPath);
      if (crossings) {
        const diagramId = diagramOf(a) && diagramOf(a) === diagramOf(b) ? diagramOf(a)! : "";
        crossingsByDiagram.set(diagramId, [
          ...(crossingsByDiagram.get(diagramId) ?? []),
          [a, b, crossings],
        ]);
      }
      const length = Math.max(
        overlapLength(aPath, bPath, samplesOf(a), bBox),
        overlapLength(bPath, aPath, samplesOf(b), aBox),
      );

      if (length >= ARROW_OVERLAP_LENGTH) {
        const generated = !!diagramOf(a) && diagramOf(a) === diagramOf(b);
        report({
          type: "arrow_overlap",
          severity: "warning",
          elementIds: [a.id, b.id],
          message: `${describe(a)} and ${describe(b)} run on top of each other for ${length}px, so readers can't tell them apart. ${generated ? "Regenerate the diagram in another direction, or with more --node-spacing or --rank-spacing (flowcharts). Never drop or merge an edge the drawing needs to avoid an overlap: when none of these separates them, keep the version where they overlap least." : "Bind one to another side or fixedPoint, or move the shapes apart."}`,
        });
      }
    }
  }

  // One warning per diagram: a tangle is one problem, fixed by one
  // regeneration, and a single crossing isn't worth one
  for (const [diagramId, pairs] of crossingsByDiagram) {
    const total = pairs.reduce((sum, [, , count]) => sum + count, 0);
    if (total < 2) {
      continue;
    }
    const shown = pairs.slice(0, 3);
    const listed = `${shown.map(([a, b]) => `${describe(a)} × ${describe(b)}`).join("; ")}${pairs.length > shown.length ? `; and ${pairs.length - shown.length} more pairs` : ""}`;
    report(
      {
        type: "arrow_crossing",
        severity: "warning",
        elementIds: [...new Set(shown.flatMap(([a, b]) => [a.id, b.id]))],
        message: diagramId
          ? `Arrows in diagram ${diagramId} cross ${total} times (${listed}), which makes the flow hard to follow. Regenerate it with the crossing edges, or the nodes they lead to, declared in another order (Mermaid: swap their lines; diagram specs: reorder nodes or edges), or with a Mermaid edge to a group instead of one to each of its nodes. Never drop an edge or group the drawing needs to avoid a crossing: some can't be avoided (two sources each linked to the same two targets), so keep the version with the fewest.`
          : `Arrows cross ${total} times (${listed}). Reroute one of each pair (bind it to another side, or move a shape) so they don't cross.`,
      },
      pairs.flatMap(([a, b]) => [a.id, b.id]),
    );
  }

  mark("diagram aspect");
  // Generated diagrams far wider (or taller) than a screen: everything gets
  // tiny when fitted. Slides fit their diagrams themselves.
  const diagrams = new Map<string, Element[]>();
  for (const element of elements) {
    const diagramId = diagramOf(element);
    if (diagramId && !element.frameId) {
      diagrams.set(diagramId, [...(diagrams.get(diagramId) ?? []), element]);
    }
  }

  for (const [diagramId, members] of diagrams) {
    const bounds = unionBox(members.map(boxOf))!;
    const width = Math.round(bounds.x2 - bounds.x1);
    const height = Math.round(bounds.y2 - bounds.y1);
    const wide = width >= MIN_DIAGRAM_ASPECT_SIZE && width >= height * MAX_DIAGRAM_RATIO;
    const tall = height >= MIN_DIAGRAM_ASPECT_SIZE && height >= width * MAX_DIAGRAM_RATIO;
    const readable =
      Math.min(READABLE_SCREEN.width / width, READABLE_SCREEN.height / height) >=
      READABLE_SCREEN.minScale;

    if ((wide || tall) && !readable) {
      report(
        {
          type: "diagram_aspect",
          severity: "warning",
          elementIds: [],
          message: `Diagram ${diagramId} is ${width}x${height}px, too ${wide ? "wide" : "tall"} to read on one screen. Regenerate it ${wide ? "top to bottom (Mermaid flowchart TB; diagram spec direction DOWN)" : "left to right (Mermaid flowchart LR; diagram spec direction RIGHT)"}. If that comes out ${wide ? "too tall" : "too wide"}, keep the main direction and stack each group the other way: Mermaid subgraphs with their own "direction ${wide ? "TB" : "LR"}" inside "flowchart ${wide ? "LR" : "TB"}".`,
        },
        members.map((member) => member.id),
      );
    }
  }

  mark("frames");
  // Content drawn on a frame (a slide) without being part of it: it doesn't
  // move with the slide, and presenting or exporting the slide can drop it
  const frames = elements.filter(
    (element) => element.type === "frame" || element.type === "magicframe",
  );
  for (const element of elements) {
    if (
      element.frameId ||
      element.containerId ||
      element.type === "frame" ||
      element.type === "magicframe"
    ) {
      continue;
    }

    const box = boxes.get(element.id)!;
    const frame = frames.find((candidate) => containsBox(boxes.get(candidate.id)!, box, 0));

    if (frame) {
      report({
        type: "not_in_frame",
        severity: "error",
        elementIds: [element.id, frame.id],
        message: `${describe(element)} sits on slide ${frame.id} but is not part of it: set its frameId to "${frame.id}".`,
      });
    }
  }

  mark("end");

  return { found, incomplete };
}
