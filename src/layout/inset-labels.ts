// Labels aligned to a shape's edge, as Excalidraw+'s MCP places them (libs/server/scene-write,
// scene-write.insetLabels.ts).
import { getFontString } from "@excalidraw/common";
import { measureText, normalizeText, wrapText } from "@excalidraw/element";
import { findBrokenWord } from "./scene-check";
import { randomId as nanoid } from "./elements";

import type { ExcalidrawElement } from "./elements";

/**
 * The editor draws a bound label only BOUND_TEXT_PADDING (5 px) from its
 * box's edges, which reads as cramped for left-aligned lists and top-aligned
 * body text. Such a rectangle label is written as an inset label instead: a
 * fixed-width standalone text inset from the box's edges and grouped with it
 * (like a table cell's text), tagged with this key. The write tools keep
 * treating it as the box's label: label patches, moves and resizes refit it,
 * and deletes and stacking moves take it along.
 */
export const INSET_LABEL_KEY = "mcpInsetLabel";

type TextElement = Extract<ExcalidrawElement, { type: "text" }>;

/**
 * Room a centered label gets inside its box: the editor keeps it only 5 px
 * from the edges, which reads as cramped when the box is just big enough.
 */
export function getLabelPadding(fontSize: number) {
  return {
    x: Math.max(10, Math.round(fontSize * 0.6)),
    y: Math.max(8, Math.round(fontSize * 0.4)),
  };
}

/** The least room beside an inset label in a box too narrow for the full inset: more than the editor's 5 px. */
const MIN_INSET_X = 8;

/**
 * Room between an inset label and its box's edges. A vertically centered
 * label (an input's placeholder) needs only a centered label's room above
 * and below.
 */
export function getLabelInset(label: Pick<TextElement, "fontSize" | "verticalAlign">) {
  const x = Math.max(12, Math.round(label.fontSize * 0.75));
  return { x, y: label.verticalAlign === "middle" ? getLabelPadding(label.fontSize).y : x };
}

export const isInsetLabel = (element: ExcalidrawElement): element is TextElement =>
  element.type === "text" &&
  !element.isDeleted &&
  !element.containerId &&
  !!element.groupIds?.length &&
  !!(element.customData as Record<string, unknown> | undefined)?.[INSET_LABEL_KEY];

/** Inset labels by the id of their box, the rectangle sharing their innermost group. */
export function getInsetLabelsByBoxId(elements: readonly ExcalidrawElement[]) {
  const labelByGroupId = new Map(
    elements.filter(isInsetLabel).map((label) => [label.groupIds?.[0], label]),
  );

  return new Map(
    elements.flatMap((element) => {
      const label =
        element.type === "rectangle" && !element.isDeleted && element.groupIds?.length
          ? labelByGroupId.get(element.groupIds?.[0])
          : undefined;
      return label ? [[element.id, label] as const] : [];
    }),
  );
}

export function findInsetLabel(
  elements: readonly ExcalidrawElement[],
  box: ExcalidrawElement,
): TextElement | undefined {
  const groupId = box.groupIds?.[0];
  return box.type === "rectangle" && groupId
    ? elements.find(
        (element): element is TextElement =>
          isInsetLabel(element) && element.groupIds?.[0] === groupId,
      )
    : undefined;
}

/** The box an inset label belongs to. */
export function findInsetLabelBox(
  elements: readonly ExcalidrawElement[],
  label: ExcalidrawElement,
): ExcalidrawElement | undefined {
  return isInsetLabel(label)
    ? elements.find(
        (element) =>
          element.type === "rectangle" &&
          !element.isDeleted &&
          element.groupIds?.[0] === label.groupIds?.[0],
      )
    : undefined;
}

/**
 * Wraps `label` at `box`'s width less the inset on both sides and places it
 * by its alignment. In a box too narrow for a word at the full inset, the
 * inset shrinks (down to MIN_INSET_X) until the word fits. The box grows to
 * hold the label: down, as the editor grows a box for its label, and right as
 * well with `fitWidth`, for a box that was sized to its label.
 */
export function fitInsetLabel<Box extends ExcalidrawElement>(
  box: Box,
  label: TextElement,
  { fitWidth = false } = {},
): { box: Box; label: TextElement } {
  const inset = getLabelInset(label);
  const font = getFontString(label);
  const originalText = normalizeText(label.originalText || label.text);
  const width = fitWidth
    ? Math.max(
        box.width,
        Math.ceil(measureText(originalText, font, label.lineHeight).width + 2 * inset.x),
      )
    : box.width;
  const wrapAt = (insetX: number) => wrapText(originalText, font, Math.max(1, width - 2 * insetX));
  let insetX = inset.x;
  let text = wrapAt(insetX);
  while (insetX > MIN_INSET_X && findBrokenWord({ originalText, text })) {
    insetX--;
    text = wrapAt(insetX);
  }
  const wrapWidth = Math.max(1, width - 2 * insetX);
  const textHeight = measureText(text, font, label.lineHeight).height;
  const height = Math.max(box.height, Math.ceil(textHeight + 2 * inset.y));
  const y =
    label.verticalAlign === "top"
      ? box.y + inset.y
      : label.verticalAlign === "bottom"
        ? box.y + height - inset.y - textHeight
        : box.y + (height - textHeight) / 2;

  return {
    box: { ...box, width, height },
    label: {
      ...label,
      x: box.x + insetX,
      y,
      width: wrapWidth,
      height: textHeight,
      text,
      originalText,
      autoResize: false,
    },
  };
}

/**
 * Turns the bound labels of rectangles that are aligned to an edge (left,
 * right, top or bottom) into inset labels. `boxIds` limits it to those boxes;
 * the boxes in `fitWidthIds` were sized to their label and widen to keep it
 * on its lines. A box too narrow for a word even at MIN_INSET_X keeps the
 * editor's label. Returns the boxes it changed.
 */
export function insetEdgeLabels(
  elements: ExcalidrawElement[],
  {
    boxIds,
    fitWidthIds = new Set(),
  }: { boxIds?: ReadonlySet<string>; fitWidthIds?: ReadonlySet<string> } = {},
): { elements: ExcalidrawElement[]; boxIds: string[] } {
  const byId = new Map(elements.map((element) => [element.id, element]));
  const replaced = new Map<string, ExcalidrawElement>();
  const changedBoxIds: string[] = [];

  for (const text of elements) {
    if (
      text.type !== "text" ||
      text.isDeleted ||
      !text.containerId ||
      (text.textAlign === "center" && text.verticalAlign === "middle")
    ) {
      continue;
    }

    const box = byId.get(text.containerId);

    if (
      !box ||
      box.type !== "rectangle" ||
      box.isDeleted ||
      box.angle !== 0 ||
      (boxIds && !boxIds.has(box.id))
    ) {
      continue;
    }

    const fitted = fitInsetLabel(
      box,
      { ...text, containerId: null },
      { fitWidth: fitWidthIds.has(box.id) },
    );

    if (findBrokenWord(fitted.label)) {
      continue;
    }

    const groupIds = [nanoid(), ...(box.groupIds ?? [])];
    replaced.set(box.id, {
      ...fitted.box,
      groupIds,
      boundElements: (box.boundElements ?? []).filter((bound) => bound.id !== text.id),
    });
    replaced.set(text.id, {
      ...fitted.label,
      groupIds,
      customData: { ...text.customData, [INSET_LABEL_KEY]: true },
    });
    changedBoxIds.push(box.id);
  }

  return {
    elements: replaced.size
      ? elements.map((element) => replaced.get(element.id) ?? element)
      : elements,
    boxIds: changedBoxIds,
  };
}
