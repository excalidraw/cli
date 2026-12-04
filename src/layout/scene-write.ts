// The add pipeline of Excalidraw+'s MCP (libs/server/scene-write, scene-write.ts), which turns
// element skeletons into finished elements for edit_scene_content: tempId references, labels as
// bound text, shapes grown to fit their labels, elbow arrows routed by the editor's router, and
// bindings kept in sync. The CLI runs it in the browser page on files whose elements are skeletons.
import {
  Scene as ExcalidrawScene,
  getBoundTextElement,
  isElbowArrow,
  measureText,
  normalizeText,
  redrawTextBoundingBox,
  syncInvalidIndices,
  validateElbowPoints,
  updateElbowArrowPoints,
  wrapText,
} from "@excalidraw/element";
import { getFontString } from "@excalidraw/common";
import { LayoutError as SceneWriteError, convertElements, randomId as nanoid } from "./elements";
import { getInsetLabelsByBoxId, getLabelPadding, insetEdgeLabels } from "./inset-labels";

import type { AddElementSkeleton, ExcalidrawElement } from "./elements";
import type { ExcalidrawElementSkeleton } from "@excalidraw/element/transform";

/** The editor's code runs as is in the browser; Excalidraw+ shims `window` for it in Node. */
const withWindowPolyfill = <T>(fn: () => T): T => fn();

type ElbowArrowWithFixedSegments = ExcalidrawElement & {
  points: readonly (readonly [number, number])[];
  fixedSegments: readonly { index: number }[] | null;
};

export type PreparedAddElementSkeleton = ExcalidrawElementSkeleton & {
  id: string;
} & Record<string, any>;

const VALID_BINDING_MODES = new Set(["inside", "orbit", "skip"] as const);

export function findDuplicateIds(ids: string[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();

  for (const id of ids) {
    if (seen.has(id)) {
      duplicates.add(id);
      continue;
    }

    seen.add(id);
  }

  return [...duplicates].sort();
}

export function extractConflictingIds(
  currentElements: ExcalidrawElement[],
  newElements: ExcalidrawElement[],
): string[] {
  const currentIds = new Set(currentElements.map((element) => element.id));
  return [
    ...new Set(newElements.map((element) => element.id).filter((id) => currentIds.has(id))),
  ].sort();
}


function sanitizeBinding(
  binding: { elementId: string; fixedPoint: [number, number]; mode?: unknown } | null | undefined,
) {
  if (!binding) {
    return binding;
  }

  return {
    elementId: binding.elementId,
    fixedPoint: binding.fixedPoint,
    ...(typeof binding.mode === "string" && VALID_BINDING_MODES.has(binding.mode as never)
      ? { mode: binding.mode }
      : {}),
  };
}

/** Distance between the points of a densified freedraw stroke, in px. */
const STROKE_POINT_SPACING = 4;
const MAX_STROKE_POINTS = 4000;

type StrokePoint = readonly [number, number];

/**
 * The editor smooths a freedraw stroke as if it were pen input, a point every
 * few pixels; a model's sparse points come out as a teardrop instead of a
 * circle, a flat wave instead of a zig-zag. A centripetal Catmull-Rom curve
 * through the model's points, sampled densely, keeps the shape it meant: the
 * stroke passes through every point it gave. A stroke whose first and last
 * points meet closes smoothly.
 */
export function densifyStrokePoints(points: readonly StrokePoint[]): StrokePoint[] {
  const distinct = points.filter(
    (point, index) =>
      index === 0 || point[0] !== points[index - 1][0] || point[1] !== points[index - 1][1],
  );

  if (distinct.length < 2) {
    return [...points];
  }

  const last = distinct.length - 1;
  const isClosed =
    distinct.length > 3 &&
    distinct[0][0] === distinct[last][0] &&
    distinct[0][1] === distinct[last][1];
  const at = (index: number): StrokePoint => {
    if (index >= 0 && index <= last) {
      return distinct[index];
    }
    if (isClosed) {
      // The closing point repeats the first one, so wrap past both
      return distinct[index < 0 ? last - 1 : 1];
    }
    return distinct[Math.max(0, Math.min(last, index))];
  };
  const knot = (a: StrokePoint, b: StrokePoint) =>
    Math.max(Math.sqrt(Math.hypot(b[0] - a[0], b[1] - a[1])), 1e-6);
  const length = distinct
    .slice(1)
    .reduce(
      (sum, point, index) =>
        sum + Math.hypot(point[0] - distinct[index][0], point[1] - distinct[index][1]),
      0,
    );
  const spacing = Math.max(STROKE_POINT_SPACING, length / MAX_STROKE_POINTS);
  const round = (value: number) => Math.round(value * 10) / 10;
  const result: StrokePoint[] = [distinct[0]];

  for (let index = 0; index < last; index++) {
    const [p0, p1, p2, p3] = [at(index - 1), at(index), at(index + 1), at(index + 2)];
    const t1 = knot(p0, p1);
    const t2 = t1 + knot(p1, p2);
    const t3 = t2 + knot(p2, p3);
    const steps = Math.max(1, Math.ceil(Math.hypot(p2[0] - p1[0], p2[1] - p1[1]) / spacing));

    for (let step = 1; step <= steps; step++) {
      const t = t1 + ((t2 - t1) * step) / steps;
      // Barry-Goldman pyramid for a centripetal Catmull-Rom segment
      const lerp = (a: StrokePoint, b: StrokePoint, ta: number, tb: number): StrokePoint => [
        ((tb - t) / (tb - ta)) * a[0] + ((t - ta) / (tb - ta)) * b[0],
        ((tb - t) / (tb - ta)) * a[1] + ((t - ta) / (tb - ta)) * b[1],
      ];
      const a1 = lerp(p0, p1, 0, t1);
      const a2 = lerp(p1, p2, t1, t2);
      const a3 = lerp(p2, p3, t2, t3);
      const b1 = lerp(a1, a2, 0, t2);
      const b2 = lerp(a2, a3, t1, t3);
      const point = lerp(b1, b2, t1, t2);

      result.push(step === steps ? p2 : [round(point[0]), round(point[1])]);
    }
  }

  return result;
}

export function prepareAddSkeletons(
  skeletons: AddElementSkeleton[],
  currentElements: ExcalidrawElement[],
): PreparedAddElementSkeleton[] {
  const existingIds = new Set(currentElements.map((element) => element.id));
  const tempIdToCanonicalId = new Map<string, string>();
  const duplicateTempIds = findDuplicateIds(
    skeletons
      .map((skeleton) => (typeof skeleton.tempId === "string" ? skeleton.tempId : undefined))
      .filter((tempId): tempId is string => !!tempId),
  );

  if (duplicateTempIds.length > 0) {
    throw new Error(`Duplicate tempId values found in add payload: ${duplicateTempIds.join(", ")}`);
  }

  for (const skeleton of skeletons) {
    if (typeof skeleton.tempId === "string") {
      // The CLI keeps the id a file gave a skeleton (`keepId`), unless the scene has it already
      const keep = (skeleton as { keepId?: boolean }).keepId && !existingIds.has(skeleton.tempId);
      tempIdToCanonicalId.set(skeleton.tempId, keep ? skeleton.tempId : nanoid());
    }
  }

  const resolveReferenceId = (
    referencedId: string | null | undefined,
    path: string,
  ): string | null | undefined => {
    if (!referencedId) {
      return referencedId;
    }

    const remappedId = tempIdToCanonicalId.get(referencedId);
    if (remappedId) {
      return remappedId;
    }

    if (existingIds.has(referencedId)) {
      return referencedId;
    }

    throw new Error(`Unknown tempId reference '${referencedId}' in ${path}`);
  };

  return skeletons.map(({ tempId: _tempId, keepId: _keepId, ...skeleton }: AddElementSkeleton & { keepId?: boolean }) => {
    const nextId = typeof _tempId === "string" ? tempIdToCanonicalId.get(_tempId)! : nanoid();
    const isFrameSkeleton = skeleton.type === "frame" || skeleton.type === "magicframe";
    // Pen strokes with pressures are real pen input, dense already
    const isSparseStroke =
      skeleton.type === "freedraw" && Array.isArray(skeleton.points) && !skeleton.pressures?.length;
    const points =
      "points" in skeleton && isSparseStroke
        ? densifyStrokePoints(skeleton.points)
        : "points" in skeleton
          ? skeleton.points
          : undefined;
    // A linear element's size is its points' extent; models often leave it out.
    const pointsSize =
      Array.isArray(points) &&
      points.length > 1 &&
      (skeleton.width === undefined || skeleton.height === undefined)
        ? {
            width:
              Math.max(...points.map((point) => point[0])) -
              Math.min(...points.map((point) => point[0])),
            height:
              Math.max(...points.map((point) => point[1])) -
              Math.min(...points.map((point) => point[1])),
          }
        : {};

    return {
      ...skeleton,
      ...(isSparseStroke ? { points } : {}),
      ...pointsSize,
      id: nextId,
      ...("frameId" in skeleton
        ? { frameId: resolveReferenceId(skeleton.frameId, "frameId") }
        : {}),
      ...("containerId" in skeleton
        ? { containerId: resolveReferenceId(skeleton.containerId, "containerId") }
        : {}),
      ...(isFrameSkeleton
        ? {
            children: (("children" in skeleton ? skeleton.children : []) ?? []).map(
              (childId, index) => resolveReferenceId(childId, `children[${index}]`)!,
            ),
          }
        : {}),
      ...(skeleton.boundElements
        ? {
            boundElements: skeleton.boundElements.map((boundElement, index) => ({
              ...boundElement,
              id: resolveReferenceId(boundElement.id, `boundElements[${index}].id`)!,
            })),
          }
        : {}),
      // The converter's own references to the shapes an arrow connects (`start: { id }`), which
      // it binds by id: a tempId among them names the id its element got (CLI addition)
      ...(["start", "end"] as const).reduce(
        (references, side) => {
          const reference = (skeleton as Record<string, unknown>)[side] as { id?: unknown } | undefined;
          const id = typeof reference?.id === "string" ? tempIdToCanonicalId.get(reference.id) : undefined;
          return id ? { ...references, [side]: { ...reference, id } } : references;
        },
        {} as Record<string, unknown>,
      ),
      ...(skeleton.startBinding
        ? {
            startBinding: {
              ...sanitizeBinding(skeleton.startBinding),
              elementId: resolveReferenceId(
                skeleton.startBinding.elementId,
                "startBinding.elementId",
              )!,
            },
          }
        : {}),
      ...(skeleton.endBinding
        ? {
            endBinding: {
              ...sanitizeBinding(skeleton.endBinding),
              elementId: resolveReferenceId(skeleton.endBinding.elementId, "endBinding.elementId")!,
            },
          }
        : {}),
    } as PreparedAddElementSkeleton;
  });
}

export function applyPreparedReferences(
  currentElements: ExcalidrawElement[],
  convertedElements: ExcalidrawElement[],
  preparedSkeletons: PreparedAddElementSkeleton[],
): ExcalidrawElement[] {
  const preparedById = new Map(preparedSkeletons.map((skeleton) => [skeleton.id, skeleton]));
  const containerFrameIds = new Map<string, string | null>();

  for (const element of currentElements) {
    if ("frameId" in element) {
      containerFrameIds.set(element.id, element.frameId ?? null);
    }
  }

  for (const element of convertedElements) {
    if ("frameId" in element) {
      containerFrameIds.set(element.id, element.frameId ?? null);
    }
  }

  // A label aligned to an edge is no longer bound to its box (insetEdgeLabels), so it goes in
  // the box's frame by their shared group instead
  const insetLabelFrameIds = new Map<string, string | null>();
  for (const [boxId, label] of getInsetLabelsByBoxId(convertedElements)) {
    const box = preparedById.get(boxId);
    if (box && "frameId" in box) {
      insetLabelFrameIds.set(label.id, box.frameId ?? null);
    }
  }

  return convertedElements.map((element) => {
    const prepared = preparedById.get(element.id);
    const propagatedFrameId =
      "containerId" in element && element.containerId
        ? containerFrameIds.get(element.containerId)
        : !prepared
          ? insetLabelFrameIds.get(element.id)
          : undefined;

    if (!prepared) {
      return propagatedFrameId !== undefined
        ? ({ ...element, frameId: propagatedFrameId } as ExcalidrawElement)
        : element;
    }

    return {
      ...element,
      ...(propagatedFrameId !== undefined
        ? { frameId: propagatedFrameId }
        : "frameId" in prepared
          ? { frameId: prepared.frameId ?? null }
          : {}),
      ...("containerId" in prepared ? { containerId: prepared.containerId ?? null } : {}),
      ...("boundElements" in prepared ? { boundElements: prepared.boundElements ?? null } : {}),
      ...("startBinding" in prepared ? { startBinding: prepared.startBinding ?? null } : {}),
      ...("endBinding" in prepared ? { endBinding: prepared.endBinding ?? null } : {}),
      ...("fixedSegments" in prepared ? { fixedSegments: prepared.fixedSegments ?? null } : {}),
      // The converter reads a frame x or y of 0 as unset, and then moves a
      // frame with children to their bounds.
      ...((prepared.type === "frame" || prepared.type === "magicframe") &&
      typeof prepared.x === "number" &&
      typeof prepared.y === "number"
        ? { x: prepared.x, y: prepared.y }
        : {}),
    } as ExcalidrawElement;
  });
}

/**
 * A changed copy of the element, as the editor's own changes leave one: a
 * higher version, a new nonce and the time of the change. A deletion needs
 * the time: a deleted element stays in the stored scene for
 * DELETED_ELEMENT_RETENTION_MS after it.
 */

/**
 * Numbers the added elements after every element of the scene, in the order the converter gave
 * them. The converter numbers them as if the scene were empty, so they would collide with the
 * scene's bottom elements and sort in below everything; the editor puts a new element on top.
 * (Excalidraw+ generates the keys itself; the editor's syncInvalidIndices does the same here.)
 */
function placeAboveScene(
  currentElements: ExcalidrawElement[],
  addedElements: ExcalidrawElement[],
): ExcalidrawElement[] {
  const added = addedElements.map((element) => ({ ...element, index: null }) as ExcalidrawElement);
  const synced = syncInvalidIndices([...currentElements, ...added] as never) as unknown as ExcalidrawElement[];
  return synced.slice(currentElements.length);
}

/**
 * Standalone text sizes itself to its content, and the converter anchors it
 * by its alignment: x is the center of centered text. A width (and height)
 * that comes with the skeleton is the box the model meant to align the text
 * in, so centered and right-aligned (middle- and bottom-aligned) text is
 * placed inside that box instead, e.g. a placeholder inset in an input.
 */
function alignTextInBox(
  element: ExcalidrawElement,
  skeleton: PreparedAddElementSkeleton | undefined,
): ExcalidrawElement {
  if (element.type !== "text" || element.containerId || skeleton?.type !== "text") {
    return element;
  }

  const alignOffset = (align: unknown, space: number) =>
    align === "center" || align === "middle"
      ? space / 2
      : align === "right" || align === "bottom"
        ? space
        : 0;
  let aligned = element;

  if (typeof skeleton.width === "number") {
    // Fixed-width text (autoResize off) wraps at its width, like a text box
    // the user dragged wider or narrower in the editor; the converter sizes
    // every text to its content instead
    if (skeleton.autoResize === false && skeleton.width > 0) {
      const font = getFontString(element);
      const text = wrapText(normalizeText(element.originalText), font, skeleton.width);
      const { height } = measureText(text, font, element.lineHeight);

      aligned = { ...aligned, text, width: skeleton.width, height, x: skeleton.x };
    } else {
      aligned = {
        ...aligned,
        x: skeleton.x + alignOffset(skeleton.textAlign, skeleton.width - element.width),
      };
    }
  }

  if (typeof skeleton.height === "number") {
    aligned = {
      ...aligned,
      y: skeleton.y + alignOffset(skeleton.verticalAlign, skeleton.height - aligned.height),
    };
  }

  return aligned;
}

/** Growth (px) below which a padded shape isn't reported as resized. */
const RESIZE_WARNING_THRESHOLD = 4;

/**
 * The editor keeps a label only BOUND_TEXT_PADDING (5 px) from its box's
 * edges, which reads as cramped when the box is just big enough. A rectangle
 * whose centered label fills it grows (right and down, as the editor grows
 * boxes) until the label has the room getLabelPadding gives it. Wrapped
 * labels fill the box's width by design, so only their height gets room;
 * labels aligned to an edge became inset labels (insetEdgeLabels) before.
 */
export function padLabelContainers(
  elements: ExcalidrawElement[],
  containerIds?: ReadonlySet<string>,
): { elements: ExcalidrawElement[]; resized: ExcalidrawElement[] } {
  const textByContainerId = new Map(
    elements.flatMap((element) =>
      element.type === "text" && element.containerId ? [[element.containerId, element]] : [],
    ),
  );
  const paddedById = new Map<string, ExcalidrawElement>();

  for (const container of elements) {
    const text = textByContainerId.get(container.id);

    if (
      container.type !== "rectangle" ||
      container.isDeleted ||
      (containerIds && !containerIds.has(container.id)) ||
      !text ||
      text.type !== "text"
    ) {
      continue;
    }

    const padding = getLabelPadding(text.fontSize);
    const isWrapped = text.text !== normalizeText(text.originalText);
    const width =
      text.textAlign === "center" && !isWrapped
        ? Math.max(container.width, Math.ceil(text.width + 2 * padding.x))
        : container.width;
    const height =
      text.verticalAlign === "middle"
        ? Math.max(container.height, Math.ceil(text.height + 2 * padding.y))
        : container.height;

    if (width === container.width && height === container.height) {
      continue;
    }

    paddedById.set(container.id, { ...container, width, height });
    paddedById.set(text.id, {
      ...text,
      x: text.textAlign === "center" ? container.x + (width - text.width) / 2 : text.x,
      y: text.verticalAlign === "middle" ? container.y + (height - text.height) / 2 : text.y,
    });
  }

  return {
    elements: paddedById.size
      ? elements.map((element) => paddedById.get(element.id) ?? element)
      : elements,
    resized: elements.filter((element) => element.type !== "text" && paddedById.has(element.id)),
  };
}

/**
 * Full add pipeline shared by edit_scene_content, create_diagram, and the
 * presentation tools: resolves tempIds, converts skeletons, re-applies
 * binding/frame references, validates ID uniqueness against the scene, and
 * places the added elements on top of it. `tempIds` maps each tempId to the
 * id its element got, for references later in the same call.
 *
 * Throws SceneWriteError with a user-facing message on invalid payloads.
 */

export function addSkeletonsToScene(
  currentElements: ExcalidrawElement[],
  requestedSkeletons: AddElementSkeleton[],
): {
  elements: ExcalidrawElement[];
  addedElements: ExcalidrawElement[];
  tempIds: Map<string, string>;
  warnings: SceneWriteWarning[];
} {
  const skeletons = moveUnboundLabelsToText(requestedSkeletons);
  const providedIds = skeletons
    .map((element) => (typeof element.id === "string" ? element.id : undefined))
    .filter((id): id is string => !!id);

  if (providedIds.length > 0) {
    const duplicateProvidedIds = findDuplicateIds(providedIds);
    throw new SceneWriteError(
      duplicateProvidedIds.length > 0
        ? `Cannot add elements with explicit IDs. Remove the 'id' fields from add payload elements and use 'tempId' for same-request references. Duplicate IDs found: ${duplicateProvidedIds.join(", ")}`
        : "Cannot add elements with explicit IDs. Remove the 'id' fields from add payload elements and use 'tempId' for same-request references.",
    );
  }

  const { skeletons: convertibleSkeletons, labelPositions } = extractArrowLabelPositions(skeletons);
  let preparedSkeletons: PreparedAddElementSkeleton[];

  try {
    preparedSkeletons = prepareAddSkeletons(convertibleSkeletons, currentElements);
  } catch (error) {
    if (error instanceof SceneWriteError) {
      throw error;
    }

    throw new SceneWriteError(
      `Validation error: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const preparedById = new Map(preparedSkeletons.map((skeleton) => [skeleton.id, skeleton]));
  const converted = (convertElements(preparedSkeletons) as ExcalidrawElement[]).map((element) =>
    alignTextInBox(element, preparedById.get(element.id)),
  );
  const unpaddedById = new Map(converted.map((element) => [element.id, element]));
  const inset = insetEdgeLabels(converted, {
    fitWidthIds: new Set(
      preparedSkeletons
        .filter((skeleton) => typeof skeleton.width !== "number")
        .map((skeleton) => skeleton.id),
    ),
  });
  const padded = padLabelContainers(inset.elements);
  const convertedElements = padded.elements;
  const paddedById = new Map(padded.elements.map((element) => [element.id, element]));
  const resizedIds = new Set([...inset.boxIds, ...padded.resized.map((element) => element.id)]);
  // Only shapes the model sized itself; the rest were sized to fit anyway
  const warnings: SceneWriteWarning[] = [...resizedIds].flatMap((id) => {
    const skeleton = preparedById.get(id);
    const before = unpaddedById.get(id)!;
    const after = paddedById.get(id)!;
    // A few pixels don't change the layout; only real growth is worth a word
    const grewBy = Math.max(
      after.width - (skeleton?.width ?? before.width),
      after.height - (skeleton?.height ?? before.height),
    );
    return (typeof skeleton?.width === "number" || typeof skeleton?.height === "number") &&
      grewBy > RESIZE_WARNING_THRESHOLD
      ? [
          {
            type: "shape_resized",
            elementId: id,
            message: `${after.type} ${id} grew from ${Math.round(skeleton.width ?? before.width)}x${Math.round(skeleton.height ?? before.height)} to ${Math.round(after.width)}x${Math.round(after.height)} to give its label room; size it that way, or shorten the label, to keep its size.`,
          },
        ]
      : [];
  });
  const preparedIds = new Set(preparedSkeletons.map((skeleton) => skeleton.id));
  const convertedById = new Map(convertedElements.map((element) => [element.id, element]));
  const orderedPrimaryElements = preparedSkeletons
    .map((skeleton) => convertedById.get(skeleton.id))
    .filter((element): element is ExcalidrawElement => !!element);
  const supplementalElements = convertedElements.filter((element) => !preparedIds.has(element.id));
  const addedElements = applyPreparedReferences(
    currentElements,
    [...orderedPrimaryElements, ...supplementalElements],
    preparedSkeletons,
  );
  const labelPositionByArrowId = new Map<string, number>();

  for (const [index, position] of labelPositions.entries()) {
    if (position !== undefined) {
      labelPositionByArrowId.set(preparedSkeletons[index].id, position);
    }
  }

  // prepareAddSkeletons keeps the skeletons' order
  const tempIds = new Map(
    skeletons.flatMap((skeleton, position) =>
      typeof skeleton.tempId === "string"
        ? [[skeleton.tempId, preparedSkeletons[position].id] as const]
        : [],
    ),
  );

  return {
    ...insertAddedElements(currentElements, addedElements, labelPositionByArrowId),
    tempIds,
    warnings,
  };
}

export type SceneWriteWarning = {
  type: string;
  message: string;
  [key: string]: unknown;
};

/** Element types that hold a bound label; the converter drops it on others. */
const LABEL_CONTAINER_TYPES = new Set(["rectangle", "ellipse", "diamond", "stickynote", "arrow"]);

/**
 * A closed line (a triangle, trapezoid, or other polygon) can't hold a bound
 * label, but it is a shape to the reader, so its label becomes a standalone
 * text centered on it and grouped with it: the two select and move together.
 * A label on any other element that can't hold one is rejected, never
 * dropped.
 */
function moveUnboundLabelsToText(skeletons: AddElementSkeleton[]): AddElementSkeleton[] {
  return skeletons.flatMap((skeleton, index): AddElementSkeleton[] => {
    const label = "label" in skeleton ? skeleton.label : undefined;

    if (!label || LABEL_CONTAINER_TYPES.has(skeleton.type)) {
      return [skeleton];
    }

    const points = "points" in skeleton && Array.isArray(skeleton.points) ? skeleton.points : [];
    const isClosedLine =
      skeleton.type === "line" &&
      points.length > 2 &&
      (("polygon" in skeleton && skeleton.polygon === true) ||
        Math.hypot(
          points[0][0] - points[points.length - 1][0],
          points[0][1] - points[points.length - 1][1],
        ) <= 1);

    if (!isClosedLine) {
      throw new SceneWriteError(
        skeleton.type === "line"
          ? `Validation error: add[${index}] is an open line, which can't have a label. For a labeled connector use an arrow (startArrowhead and endArrowhead null draw no heads); for words next to a line add a text element.`
          : `Validation error: add[${index}] is a ${skeleton.type}, which can't have a label. Only rectangle, ellipse, diamond, stickynote, and arrow elements have labels; add a text element instead.`,
      );
    }

    const { label: _label, ...line } = skeleton as AddElementSkeleton & { label: unknown };
    const labelProps = label as {
      text?: string;
      fontSize?: number;
      fontFamily?: number;
      strokeColor?: string;
    };
    const center = getPolygonCentroid(points as readonly (readonly [number, number])[]);
    const groupIds = [nanoid(), ...((line as { groupIds?: string[] }).groupIds ?? [])];

    return [
      { ...line, groupIds } as AddElementSkeleton,
      {
        type: "text",
        x: skeleton.x + center.x,
        y: skeleton.y + center.y,
        text: labelProps.text ?? "",
        ...(labelProps.fontSize !== undefined ? { fontSize: labelProps.fontSize } : {}),
        ...(labelProps.fontFamily !== undefined ? { fontFamily: labelProps.fontFamily } : {}),
        strokeColor: labelProps.strokeColor ?? skeleton.strokeColor ?? "#1e1e1e",
        textAlign: "center",
        verticalAlign: "middle",
        groupIds,
        ...("frameId" in skeleton ? { frameId: skeleton.frameId } : {}),
      } as AddElementSkeleton,
    ];
  });
}

/** Area centroid of a closed path, or the center of its points' bounds if it has no area. */
function getPolygonCentroid(points: readonly (readonly [number, number])[]) {
  let area = 0;
  let x = 0;
  let y = 0;

  for (let index = 0; index < points.length; index++) {
    const [x1, y1] = points[index];
    const [x2, y2] = points[(index + 1) % points.length];
    const cross = x1 * y2 - x2 * y1;
    area += cross;
    x += (x1 + x2) * cross;
    y += (y1 + y2) * cross;
  }

  if (Math.abs(area) < 1) {
    const xs = points.map((point) => point[0]);
    const ys = points.map((point) => point[1]);
    return {
      x: (Math.min(...xs) + Math.max(...xs)) / 2,
      y: (Math.min(...ys) + Math.max(...ys)) / 2,
    };
  }

  return { x: x / (3 * area), y: y / (3 * area) };
}

/**
 * Second half of the add pipeline, for elements that are already converted:
 * validates their IDs against the scene, places them on top of it, and
 * finishes their arrows (elbow re-routing, label positions).
 */
export function insertAddedElements(
  currentElements: ExcalidrawElement[],
  addedElements: ExcalidrawElement[],
  labelPositionByArrowId = new Map<string, number>(),
): {
  elements: ExcalidrawElement[];
  addedElements: ExcalidrawElement[];
} {
  const duplicateAddIds = findDuplicateIds(addedElements.map((element) => element.id));

  if (duplicateAddIds.length > 0) {
    throw new SceneWriteError(
      `Cannot add elements because the payload contains duplicate IDs: ${duplicateAddIds.join(", ")}`,
    );
  }

  const conflictingIds = extractConflictingIds(currentElements, addedElements);
  if (conflictingIds.length > 0) {
    throw new SceneWriteError(
      `Cannot add elements because these IDs already exist in the scene: ${conflictingIds.join(", ")}`,
    );
  }

  return finalizeAddedArrows(
    currentElements,
    placeAboveScene(currentElements, hideStickyNoteDates(addedElements)),
    labelPositionByArrowId,
  );
}

/**
 * The editor prints a sticky note's `created` date in its corner; generated
 * notes all share one date, which is noise, so null hides it
 * (create_sticky_notes sets it back with showDates).
 */
function hideStickyNoteDates(elements: ExcalidrawElement[]): ExcalidrawElement[] {
  return elements.map((element) =>
    element.type === "stickynote" ? ({ ...element, created: null } as ExcalidrawElement) : element,
  );
}

/**
 * `label.position` places an arrow label anywhere along the arrow: a 0-1
 * fraction of the whole path length (Excalidraw's text `labelPosition`). The
 * skeleton converter always centers arrow labels, so the value is lifted out
 * before conversion and applied once the arrow's final route exists.
 */
function extractArrowLabelPositions(skeletons: AddElementSkeleton[]): {
  skeletons: AddElementSkeleton[];
  labelPositions: (number | undefined)[];
} {
  const labelPositions: (number | undefined)[] = [];
  const convertibleSkeletons = skeletons.map((skeleton, index) => {
    const label = "label" in skeleton ? skeleton.label : undefined;

    if (!label || typeof label !== "object" || !("position" in label)) {
      labelPositions.push(undefined);
      return skeleton;
    }

    const { position, ...restLabel } = label as typeof label & { position: unknown };
    const positionError = getLabelPositionError(position, skeleton.type);

    if (positionError) {
      throw new SceneWriteError(`Validation error: add[${index}].label.position ${positionError}`);
    }

    labelPositions.push(position as number);
    return { ...skeleton, label: restLabel } as AddElementSkeleton;
  });

  return { skeletons: convertibleSkeletons, labelPositions };
}

/** Describes why a label position is invalid for the container type, if it is. */
export function getLabelPositionError(position: unknown, containerType: string) {
  if (containerType !== "arrow") {
    return "is only supported on arrow labels";
  }

  if (typeof position !== "number" || !Number.isFinite(position) || position < 0 || position > 1) {
    return "must be a number from 0 (arrow start) to 1 (arrow end)";
  }

  return undefined;
}

/**
 * Finishes added arrows once every element exists:
 * - Elbow arrows are re-routed with Excalidraw's own router so the stored
 *   route matches exactly what the client computes. Without this, the first
 *   interaction with a bound shape snaps the arrow from the authored route
 *   to the router's route, which reads as the arrow "jumping".
 * - Requested label positions are applied, and bound labels are re-laid out
 *   onto the final route.
 */
function finalizeAddedArrows(
  currentElements: ExcalidrawElement[],
  addedElements: ExcalidrawElement[],
  labelPositionByArrowId: Map<string, number>,
): {
  elements: ExcalidrawElement[];
  addedElements: ExcalidrawElement[];
} {
  const addedArrowIds = addedElements
    .filter(
      (element) =>
        element.type === "arrow" &&
        (("elbowed" in element && element.elbowed === true) ||
          labelPositionByArrowId.has(element.id)),
    )
    .map((element) => element.id);

  if (!addedArrowIds.length) {
    return {
      elements: [...currentElements, ...addedElements],
      addedElements,
    };
  }

  const addedIds = new Set(addedElements.map((element) => element.id));
  const scene = new ExcalidrawScene([...currentElements, ...addedElements], {
    skipValidation: true,
  });

  for (const arrowId of addedArrowIds) {
    const arrow = scene.getElement(arrowId);

    if (!arrow || arrow.type !== "arrow" || arrow.points.length < 2) {
      continue;
    }

    const labelPosition = labelPositionByArrowId.get(arrowId);

    if (!isElbowArrow(arrow)) {
      const label = getBoundTextElement(arrow, scene.getNonDeletedElementsMap());

      if (label && labelPosition !== undefined) {
        withWindowPolyfill(() => {
          scene.mutateElement(label, { labelPosition });
          redrawTextBoundingBox(label, arrow, scene);
        });
      }

      continue;
    }

    try {
      withWindowPolyfill(() => {
        // A valid authored orthogonal route is kept verbatim - the router
        // would flatten offset approaches along the target border. Only
        // routes the router must produce (plain start->end pairs or invalid
        // paths) are re-routed.
        // Tolerance covers the sub-pixel endpoint healing conversion
        // applies. A straight orthogonal pair is already a complete route;
        // only diagonal start->end pairs need the router.
        const hasAuthoredRoute = validateElbowPoints(arrow.points, 1);

        if (!hasAuthoredRoute) {
          const update = updateElbowArrowPoints(
            arrow as Parameters<typeof updateElbowArrowPoints>[0],
            scene.getNonDeletedElementsMap(),
            { points: [arrow.points[0], arrow.points[arrow.points.length - 1]] },
          );
          scene.mutateElement(arrow, update as Parameters<typeof scene.mutateElement>[1]);
        }

        const label = getBoundTextElement(arrow, scene.getNonDeletedElementsMap());

        if (label) {
          if (labelPosition !== undefined) {
            scene.mutateElement(label, { labelPosition });
          }

          redrawTextBoundingBox(label, arrow, scene);
        }

        const fixedSegments = (arrow as ElbowArrowWithFixedSegments).fixedSegments;

        if (fixedSegments?.length) {
          // Conversion and bound-text layout can heal elbow points by a
          // sub-pixel amount. Re-anchor constraints last so endpoint moves
          // preserve a valid route without fixed-segment drift.
          const alignedFixedSegments = fixedSegments
            .filter(({ index }) => index > 1 && index < arrow.points.length - 1)
            .map(({ index }) => ({
              index,
              start: arrow.points[index - 1],
              end: arrow.points[index],
            }));
          scene.mutateElement(arrow, {
            fixedSegments: alignedFixedSegments.length ? alignedFixedSegments : null,
          } as Parameters<typeof scene.mutateElement>[1]);
        }
      });
    } catch {
      // Keep the authored route when the router cannot handle the arrow.
    }
  }

  const elements = scene.getElementsIncludingDeleted() as ExcalidrawElement[];
  const addedById = new Map(
    elements.filter((element) => addedIds.has(element.id)).map((element) => [element.id, element]),
  );

  return {
    elements,
    addedElements: addedElements.map((element) => addedById.get(element.id) ?? element),
  };
}
