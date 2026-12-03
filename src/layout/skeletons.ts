// Element skeletons, as Excalidraw+'s MCP takes them in edit_scene_content: an element with its
// type, position and what it means (a label, the shapes an arrow connects, tempIds to refer to
// each other), without the fields only the editor needs. The input checks and corrections are
// copied from libs/server/scene-write (scene-edit.ts); scene-write.ts does the conversion.
import { FONT_FAMILY } from "@excalidraw/common";
import { LayoutError as SceneWriteError, refreshBoundArrows, syncArrowBoundElements } from "./elements";
import { addSkeletonsToScene } from "./scene-write";
import { isSkeletonElement as isSkeleton } from "./api";

import type { AddElementSkeleton, ExcalidrawElement } from "./elements";

const SHAPE_GEOMETRY_KEYS = ["x", "y", "width", "height", "angle"];



/**
 * Why an add or update's geometry can't be saved: each of SHAPE_GEOMETRY_KEYS
 * it sets, and each `required` one, must be a finite number. Anything else
 * would be saved as is, or as NaN once laid out, and break the scene.
 */
function getGeometryError(
  element: Record<string, unknown>,
  path: string,
  required: readonly string[] = [],
): string | undefined {
  for (const key of SHAPE_GEOMETRY_KEYS) {
    const value = element[key];
    if (value === undefined && !required.includes(key)) {
      continue;
    }
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return `Validation error: ${path}.${key} must be a number${value === undefined ? "" : `, not ${JSON.stringify(value)}`}.`;
    }
  }
  return undefined;
}

/**
 * Why `points` can't be drawn, if it can't: a line or arrow needs two
 * [x, y] pairs or more, freehand one. Malformed points (a flat [0, 0], an
 * empty list) used to crash the write or save a line with infinite bounds.
 */
function getPointsError(
  element: Record<string, unknown>,
  type: string | undefined,
  path: string,
): string | undefined {
  if (!("points" in element) || !["line", "arrow", "freedraw"].includes(type ?? "")) {
    return undefined;
  }
  const { points } = element;
  const min = type === "freedraw" ? 1 : 2;
  const isPair = (point: unknown) =>
    Array.isArray(point) &&
    point.length === 2 &&
    point.every((value) => typeof value === "number" && Number.isFinite(value));

  if (Array.isArray(points) && points.length >= min && points.every(isPair)) {
    return undefined;
  }
  return `Validation error: ${path}.points must be a list of ${min === 1 ? "one" : "two"} or more [x, y] number pairs relative to the element's x/y, like [[0, 0], [120, 40]]${points === undefined ? "" : `, not ${JSON.stringify(points).slice(0, 80)}`}.`;
}

/** Element types a skeleton can have. */
const ADD_ELEMENT_TYPES = [
  "rectangle",
  "ellipse",
  "diamond",
  "stickynote",
  "text",
  "arrow",
  "line",
  "freedraw",
  "frame",
  "embeddable",
  "image",
];

/** Unambiguous names models use for element types. */
const ELEMENT_TYPE_ALIASES: Record<string, string> = {
  circle: "ellipse",
  oval: "ellipse",
  rect: "rectangle",
  box: "rectangle",
  square: "rectangle",
  sticky: "stickynote",
  note: "stickynote",
  sticky_note: "stickynote",
  stickyNote: "stickynote",
};

const fontFamilyByName = new Map(
  Object.entries(FONT_FAMILY).map(([name, value]) => [
    name.toLowerCase().replace(/\s+/g, ""),
    value,
  ]),
);
const FONT_FAMILY_VALUES = new Set<number>(Object.values(FONT_FAMILY));

/**
 * A font family given by name ("Excalifont", "Lilita One") or as a numeric
 * string, as its number; undefined for anything that names no font.
 */
function resolveFontFamily(value: unknown): number | undefined {
  if (typeof value === "number") {
    return FONT_FAMILY_VALUES.has(value) ? value : undefined;
  }
  if (typeof value !== "string") {
    return undefined;
  }
  const numeric = Number(value);
  if (Number.isInteger(numeric) && FONT_FAMILY_VALUES.has(numeric)) {
    return numeric;
  }
  return fontFamilyByName.get(value.toLowerCase().replace(/\s+/g, ""));
}

/**
 * The guesses models make most often in add payloads would otherwise save
 * silently broken elements: a string label is dropped, an unknown type is
 * invisible, and a font name renders in a fallback font. Unambiguous ones are
 * corrected with a warning; anything else is rejected with the valid values.
 */
function normalizeAddSkeleton(
  skeleton: Record<string, unknown>,
  position: number,
  warnings: Array<Record<string, unknown>>,
): Record<string, unknown> {
  const corrections: string[] = [];
  let next = skeleton;
  const type = typeof skeleton.type === "string" ? skeleton.type : undefined;

  if (!type || !ADD_ELEMENT_TYPES.includes(type)) {
    const alias = type ? ELEMENT_TYPE_ALIASES[type] : undefined;

    if (!alias) {
      throw new SceneWriteError(
        `Validation error: elements[${position}] has type ${JSON.stringify(skeleton.type)}. Use one of: ${ADD_ELEMENT_TYPES.join(", ")}. Triangles and other polygons are closed lines.`,
      );
    }

    next = { ...next, type: alias };
    corrections.push(`type "${type}" is "${alias}"`);
  }

  const geometryError =
    getGeometryError(next, `elements[${position}]`, ["x", "y"]) ??
    getPointsError(next, next.type as string, `elements[${position}]`);
  if (geometryError) {
    throw new SceneWriteError(geometryError);
  }

  if (typeof next.label === "string") {
    next = { ...next, label: { text: next.label } };
    corrections.push(`label must be an object, so it became {"text": ...}`);
  }

  const fontOwners: Array<[string, Record<string, unknown>]> = [["", next]];
  if (next.label && typeof next.label === "object") {
    fontOwners.push(["label.", next.label as Record<string, unknown>]);
  }

  for (const [path, owner] of fontOwners) {
    if (owner.fontFamily === undefined || typeof owner.fontFamily === "number") {
      if (typeof owner.fontFamily === "number" && !FONT_FAMILY_VALUES.has(owner.fontFamily)) {
        throw new SceneWriteError(
          `Validation error: elements[${position}].${path}fontFamily ${owner.fontFamily} is not a font. Use 5 (Excalifont), 6 (Nunito), 7 (Lilita One), or 8 (Comic Shanns).`,
        );
      }
      continue;
    }

    const fontFamily = resolveFontFamily(owner.fontFamily);
    if (fontFamily === undefined) {
      throw new SceneWriteError(
        `Validation error: elements[${position}].${path}fontFamily ${JSON.stringify(owner.fontFamily)} is not a font. Use 5 (Excalifont), 6 (Nunito), 7 (Lilita One), or 8 (Comic Shanns).`,
      );
    }

    corrections.push(`${path}fontFamily ${JSON.stringify(owner.fontFamily)} is ${fontFamily}`);
    if (path) {
      next = { ...next, label: { ...owner, fontFamily } };
    } else {
      next = { ...next, fontFamily };
    }
  }

  if (corrections.length) {
    warnings.push({
      type: "input_corrected",
      ...(typeof next.tempId === "string" ? { tempId: next.tempId } : {}),
      message: `elements[${position}] was corrected: ${corrections.join("; ")}. Send it that way next time.`,
    });
  }

  return next;
}


export { isSkeletonElement as isSkeleton } from "./api";

export type SkeletonWarning = { type: string; message: string; [key: string]: unknown };

/**
 * Converts the skeletons among `elements` into finished elements on top of the complete ones, as
 * edit_scene_content adds them. Complete elements are kept as they are, except shapes an added arrow
 * binds to, which list it. Element ids of skeletons are kept when they're unique, so other elements
 * (and tempId-less references) can use them; `tempId` works as in the MCP.
 */
export function convertSkeletons(elements: readonly Record<string, unknown>[]): {
  elements: ExcalidrawElement[];
  addedIds: string[];
  changedIds: string[];
  warnings: SkeletonWarning[];
} {
  const complete = elements.filter((element) => !isSkeleton(element)) as unknown as ExcalidrawElement[];
  const warnings: SkeletonWarning[] = [];
  const skeletons = elements
    .map((element, position) => ({ element, position }))
    .filter(({ element }) => isSkeleton(element))
    .map(({ element, position }) => {
      // An id names the element for references, like a tempId, unless a complete element has it
      const { id, ...rest } = element as { id?: unknown } & Record<string, unknown>;
      const named = typeof id === "string" && rest.tempId === undefined ? { ...rest, tempId: id, keepId: true } : rest;
      return normalizeAddSkeleton(named, position, warnings) as unknown as AddElementSkeleton;
    });
  if (skeletons.length === 0) {
    return { elements: complete, addedIds: [], changedIds: [], warnings };
  }

  const { skeletons: bindable, targetIds } = bindToExisting(skeletons, complete);
  const added = addSkeletonsToScene(complete, bindable);
  warnings.push(...added.warnings);
  const synced = syncArrowBoundElements(added.elements);
  if (targetIds.size) {
    // Ends bound to existing shapes are moved onto their outlines, as the editor would
    const refreshed = refreshBoundArrows(synced.elements, targetIds);
    synced.elements = refreshed.elements;
    refreshed.changedElementIds.forEach((id) => synced.changedElementIds.add(id));
    warnings.push(...refreshed.warnings);
  }
  const addedIds = added.addedElements.map((element) => element.id);
  const addedSet = new Set(addedIds);
  return {
    elements: synced.elements,
    addedIds,
    changedIds: [...synced.changedElementIds].filter((id) => !addedSet.has(id)),
    warnings,
  };
}

/**
 * The converter binds an arrow's `start` and `end` only to elements converted with it. An end that
 * names an element the scene already has (a patch adding an arrow to a shape in the scene) becomes
 * a binding to it instead, at the point the arrow ends at, as the MCP's startBinding/endBinding.
 */
function bindToExisting(skeletons: AddElementSkeleton[], existing: readonly ExcalidrawElement[]) {
  const existingById = new Map(existing.map((element) => [element.id, element]));
  const ownIds = new Set(skeletons.flatMap((skeleton) => (typeof skeleton.tempId === "string" ? [skeleton.tempId] : [])));
  const clamp = (value: number) => Math.min(1, Math.max(0, Number(value.toFixed(4))));
  const targetIds = new Set<string>();

  const bound = skeletons.map((skeleton) => {
    if (skeleton.type !== "arrow") {
      return skeleton;
    }
    let next = skeleton as AddElementSkeleton & Record<string, any>;
    const points: readonly (readonly number[])[] =
      Array.isArray(next.points) && next.points.length >= 2 ? next.points : [[0, 0], [next.width ?? 0, next.height ?? 0]];
    for (const side of ["start", "end"] as const) {
      const id: unknown = next[side]?.id;
      const target = typeof id === "string" && !ownIds.has(id) ? existingById.get(id) : undefined;
      if (!target || next[`${side}Binding`]) {
        continue;
      }
      const [px, py] = side === "start" ? points[0]! : points[points.length - 1]!;
      const { [side]: _reference, ...rest } = next;
      next = {
        ...rest,
        [`${side}Binding`]: {
          elementId: target.id,
          fixedPoint: [
            clamp(((next.x ?? 0) + px - target.x) / (target.width || 1)),
            clamp(((next.y ?? 0) + py - target.y) / (target.height || 1)),
          ],
          mode: "orbit",
        },
      } as AddElementSkeleton & Record<string, any>;
      targetIds.add(target.id);
    }
    return next as AddElementSkeleton;
  });

  return { skeletons: bound, targetIds };
}
