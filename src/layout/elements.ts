// Element helpers the layout code shares, copied from Excalidraw+'s scene writes
// (libs/server/scene-write), where they run in Node; here they run in the browser page.
import { Scene, convertToExcalidrawElements, updateBoundElements } from "@excalidraw/element";

import type { ExcalidrawElementSkeleton } from "@excalidraw/element/transform";
import type { ExcalidrawElement as EditorElement } from "@excalidraw/element/types";

/**
 * An element as the layout code reads and writes it: the editor's types, but writable, since the
 * code builds elements up step by step before anything else sees them.
 */
type Writable<T> = T extends unknown ? { -readonly [Key in keyof T]: T[Key] } : never;

export type ExcalidrawElement = Writable<EditorElement>;

export type AddElementSkeleton = ExcalidrawElementSkeleton & {
  tempId?: string;
  frameId?: string | null;
  containerId?: string | null;
  children?: string[];
  boundElements?: Array<{ id: string; type: string }> | null;
  startBinding?: { elementId: string; fixedPoint: [number, number] } | null;
  endBinding?: { elementId: string; fixedPoint: [number, number] } | null;
};

/** A failure the caller reports as is, such as input that can't be converted. */
export class LayoutError extends Error {}

export const randomVersionNonce = (): number => Math.floor(Math.random() * 2 ** 31);

const ID_ALPHABET = "useandom-26T198340PX75pxJACKVERYMINDBUSHWOLF_GQZbfghjklqvwyzrict";

/** A random id like the editor's (nanoid, 21 characters). */
export function randomId(size = 21): string {
  const bytes = crypto.getRandomValues(new Uint8Array(size));
  return Array.from(bytes, (byte) => ID_ALPHABET[byte & 63]).join("");
}

export function bumpElementVersion<T extends ExcalidrawElement>(element: T): T {
  return {
    ...element,
    version: element.version + 1,
    versionNonce: randomVersionNonce(),
    updated: Date.now(),
  };
}

/** Converts skeletons with the editor's converter, keeping their ids. */
export function convertElements(skeletons: ExcalidrawElementSkeleton[]): ExcalidrawElement[] {
  try {
    return (
      convertToExcalidrawElements(
        skeletons.map((skeleton) => {
          if (!("fixedSegments" in skeleton)) {
            return skeleton;
          }

          // The converter can crash when complex elbow routes combine fixed
          // segments, bindings, and bound labels. Reapply constraints after
          // conversion, once point healing and label creation are complete.
          const { fixedSegments: _fixedSegments, ...rest } = skeleton as Record<string, unknown>;
          return rest as ExcalidrawElementSkeleton;
        }),
        { regenerateIds: false },
      ) as unknown as ExcalidrawElement[]
    ).map(fillElementDefaults);
  } catch (error) {
    throw new LayoutError(
      `Failed to convert elements: ${error instanceof Error ? error.message : String(error)}.`,
    );
  }
}

/**
 * convertToExcalidrawElements passes some skeleton types (e.g. freedraw)
 * through without filling base element fields, leaving version: null and
 * missing seeds that break versioning and validation downstream. Fill the
 * canonical defaults for whatever the converter left out.
 */
export function fillElementDefaults<T extends { version?: number | null }>(element: T): T {
  const partial = element as Record<string, unknown>;
  const filled = {
    ...element,
    version: Number.isFinite(partial.version) ? partial.version : 1,
    versionNonce: Number.isFinite(partial.versionNonce) ? partial.versionNonce : randomVersionNonce(),
    seed: Number.isFinite(partial.seed) ? partial.seed : randomVersionNonce(),
    isDeleted: partial.isDeleted ?? false,
    angle: partial.angle ?? 0,
    opacity: partial.opacity ?? 100,
    strokeColor: partial.strokeColor ?? "#1e1e1e",
    backgroundColor: partial.backgroundColor ?? "transparent",
    fillStyle: partial.fillStyle ?? "solid",
    strokeWidth: partial.strokeWidth ?? 2,
    strokeStyle: partial.strokeStyle ?? "solid",
    roughness: partial.roughness ?? 1,
    groupIds: partial.groupIds ?? [],
    frameId: partial.frameId ?? null,
    roundness: partial.roundness ?? null,
    boundElements: partial.boundElements ?? null,
    updated: Number.isFinite(partial.updated) ? partial.updated : Date.now(),
    link: partial.link ?? null,
    locked: partial.locked ?? false,
  } as Record<string, unknown>;

  if (partial.type === "freedraw") {
    filled.pressures = partial.pressures ?? [];
    filled.simulatePressure = partial.simulatePressure ?? (filled.pressures as unknown[]).length === 0;
    filled.lastCommittedPoint = partial.lastCommittedPoint ?? null;
  }

  return filled as T;
}

/** Lists each arrow on the shapes it binds to (`boundElements`), as the editor keeps them. */
export function syncArrowBoundElements(elements: ExcalidrawElement[]): {
  elements: ExcalidrawElement[];
  changedElementIds: Set<string>;
} {
  const elementsById = new Map(elements.map((element) => [element.id, element]));
  const arrowIdsByTargetId = new Map<string, Set<string>>();

  for (const element of elements) {
    if (element.isDeleted || element.type !== "arrow") {
      continue;
    }

    const targetIds = [element.startBinding?.elementId, element.endBinding?.elementId].filter(
      (targetId): targetId is string => {
        if (!targetId) {
          return false;
        }

        const target = elementsById.get(targetId);
        return !!target && !target.isDeleted;
      },
    );

    for (const targetId of targetIds) {
      const arrowIds = arrowIdsByTargetId.get(targetId) ?? new Set<string>();
      arrowIds.add(element.id);
      arrowIdsByTargetId.set(targetId, arrowIds);
    }
  }

  const changedElementIds = new Set<string>();
  const syncedElements = elements.map((element) => {
    if (element.isDeleted || element.type === "arrow") {
      return element;
    }

    const currentBoundElements: readonly { id: string; type: string }[] = element.boundElements ?? [];
    const nonArrowBoundElements = currentBoundElements.filter((boundElement) => boundElement.type !== "arrow");
    const currentArrowIds = currentBoundElements
      .filter((boundElement) => boundElement.type === "arrow")
      .map((boundElement) => boundElement.id)
      .sort();
    const nextArrowIds = [...(arrowIdsByTargetId.get(element.id) ?? [])].sort();
    const hasChanged =
      currentArrowIds.length !== nextArrowIds.length ||
      currentArrowIds.some((arrowId, index) => arrowId !== nextArrowIds[index]);

    if (!hasChanged) {
      return element;
    }

    changedElementIds.add(element.id);
    const nextBoundElements = [
      ...nonArrowBoundElements,
      ...nextArrowIds.map((arrowId) => ({ id: arrowId, type: "arrow" })),
    ];

    return bumpElementVersion({
      ...element,
      boundElements: nextBoundElements.length ? nextBoundElements : null,
    } as ExcalidrawElement);
  });

  return { elements: syncedElements, changedElementIds };
}

const BINDABLE_SHAPE_TYPES = new Set([
  "rectangle",
  "diamond",
  "ellipse",
  "stickynote",
  "image",
  "frame",
  "magicframe",
  "embeddable",
  "iframe",
  "text",
]);

export type ArrowReroutedWarning = { type: "arrow_rerouted"; elementId: string; message: string };

/**
 * Re-attaches the arrows bound to `shapeIds` to those shapes' current
 * geometry, as the editor does after a move or resize: endpoints move to the
 * bound fixed points and elbow arrows are re-routed. Needed whenever a shape's
 * position or size changes, including the converter growing a new container to
 * fit its label; otherwise arrows keep pointing at the old outline (inside the
 * shape, or short of it) until a user drags something. Expects `boundElements`
 * to be in sync (see `syncArrowBoundElements`).
 */
export function refreshBoundArrows(
  elements: ExcalidrawElement[],
  shapeIds: Iterable<string>,
): {
  elements: ExcalidrawElement[];
  changedElementIds: Set<string>;
  /** Arrows the editor couldn't re-attach, re-routed plainly or unbound instead. */
  warnings: ArrowReroutedWarning[];
} {
  const scene = new Scene(elements as never, { skipValidation: true });
  const versions = new Map(elements.map((element) => [element.id, element.version]));
  const warnings: ArrowReroutedWarning[] = [];
  let refreshed = false;

  for (const id of new Set(shapeIds)) {
    const shape = scene.getNonDeletedElement(id);

    if (
      shape &&
      BINDABLE_SHAPE_TYPES.has(shape.type) &&
      shape.boundElements?.some((boundElement) => boundElement.type === "arrow")
    ) {
      try {
        updateBoundElements(shape, scene);
      } catch {
        // One arrow the editor's code can't update (a stored state it
        // never produces) must not fail the write: each is updated alone
        warnings.push(...refreshArrowsOneByOne(scene, shape));
      }
      refreshed = true;
    }
  }

  if (!refreshed) {
    return { elements, changedElementIds: new Set(), warnings };
  }

  const nextElements = scene.getElementsIncludingDeleted() as unknown as ExcalidrawElement[];
  return {
    elements: nextElements,
    changedElementIds: new Set(
      nextElements.filter((element) => versions.get(element.id) !== element.version).map((element) => element.id),
    ),
    warnings,
  };
}

type SceneShape = NonNullable<ReturnType<Scene["getNonDeletedElement"]>>;

/**
 * Re-attaches a shape's arrows one at a time. An arrow that fails is
 * re-routed plainly (its fixed segments and special points dropped, a
 * straight start-to-end route) and tried again; one that still fails is
 * unbound from the shape where it is.
 */
function refreshArrowsOneByOne(scene: Scene, shape: SceneShape) {
  const warnings: ArrowReroutedWarning[] = [];
  const arrows = (shape.boundElements ?? [])
    .filter((bound) => bound.type === "arrow")
    .map((bound) => scene.getNonDeletedElement(bound.id))
    .filter((arrow) => arrow?.type === "arrow");
  const updateOnly = (arrow: (typeof arrows)[number]) =>
    updateBoundElements(shape as Parameters<typeof updateBoundElements>[0], scene, {
      simultaneouslyUpdated: arrows.filter((other) => other?.id !== arrow?.id) as never,
    });

  for (const arrow of arrows) {
    if (arrow?.type !== "arrow") {
      continue;
    }
    try {
      updateOnly(arrow);
      continue;
    } catch {
      // re-routed plainly below
    }

    const points = arrow.points.filter(
      (point) => Array.isArray(point) && point.length === 2 && point.every(Number.isFinite),
    );
    const isBound = (binding: { elementId: string } | null) =>
      !!binding && !!scene.getNonDeletedElement(binding.elementId);
    // Replaced, not mutated: mutating an elbow arrow runs the routing that failed
    const rerouted = {
      ...arrow,
      ...(isBound(arrow.startBinding) ? {} : { startBinding: null }),
      ...(isBound(arrow.endBinding) ? {} : { endBinding: null }),
      fixedSegments: null,
      startIsSpecial: null,
      endIsSpecial: null,
      points:
        points.length >= 2
          ? [points[0], points[points.length - 1]]
          : [
              [0, 0],
              [arrow.width || 0, arrow.height || 0],
            ],
      version: arrow.version + 1,
      versionNonce: randomVersionNonce(),
    } as unknown as typeof arrow;
    scene.replaceAllElements(
      scene.getElementsIncludingDeleted().map((element) => (element.id === arrow.id ? rerouted : element)),
    );

    try {
      updateOnly(rerouted);
      warnings.push({
        type: "arrow_rerouted",
        elementId: arrow.id,
        message: `Arrow '${arrow.id}' couldn't follow '${shape.id}' along its stored route, so it was re-routed straight between its ends. Check it, and bind or route it again if needed.`,
      });
    } catch {
      scene.mutateElement(rerouted, {
        ...(rerouted.startBinding?.elementId === shape.id ? { startBinding: null } : {}),
        ...(rerouted.endBinding?.elementId === shape.id ? { endBinding: null } : {}),
      } as unknown as Parameters<typeof scene.mutateElement>[1]);
      scene.mutateElement(shape, {
        boundElements: (shape.boundElements ?? []).filter((bound) => bound.id !== arrow.id),
      } as unknown as Parameters<typeof scene.mutateElement>[1]);
      warnings.push({
        type: "arrow_rerouted",
        elementId: arrow.id,
        message: `Arrow '${arrow.id}' couldn't be re-attached to '${shape.id}', so it was unbound from it and left where it was. Bind it again (startBinding/endBinding) if it should follow the shape.`,
      });
    }
  }
  return warnings;
}

/** The box around elements, from their stored geometry (arrows and lines by their points). */
export function getElementsBounds(elements: readonly ExcalidrawElement[]) {
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  for (const element of elements) {
    if (element.isDeleted) {
      continue;
    }
    const points: readonly (readonly number[])[] | undefined = "points" in element ? element.points : undefined;
    const xs = points?.length ? points.map(([x]) => element.x + x) : [element.x, element.x + element.width];
    const ys = points?.length ? points.map(([, y]) => element.y + y) : [element.y, element.y + element.height];
    x1 = Math.min(x1, ...xs);
    y1 = Math.min(y1, ...ys);
    x2 = Math.max(x2, ...xs);
    y2 = Math.max(y2, ...ys);
  }
  return Number.isFinite(x1) ? { x1, y1, x2, y2 } : null;
}
