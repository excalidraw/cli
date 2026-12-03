// Text widths, measured with the browser's canvas in the fonts Excalidraw draws text with.
// Excalidraw+ measures with the fonts' own metrics on the server; the page has the real fonts.
import { FONT_FAMILY, getFontString } from "@excalidraw/common";

export type MeasureFamily = "Excalifont" | "Nunito";

let context: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null | undefined;

function getContext() {
  if (context === undefined) {
    context =
      typeof OffscreenCanvas !== "undefined"
        ? new OffscreenCanvas(1, 1).getContext("2d")
        : document.createElement("canvas").getContext("2d");
  }
  return context;
}

/** The CSS font Excalidraw draws text in `family` at `fontSize` with, fallbacks included. */
export function fontString(fontSize: number, family: MeasureFamily | number = "Excalifont") {
  const fontFamily = typeof family === "number" ? family : FONT_FAMILY[family];
  return getFontString({ fontSize, fontFamily } as Parameters<typeof getFontString>[0]);
}

/** Width of one line of text, in px. */
export function measureTextLineWidth(text: string, fontSize: number, family: MeasureFamily | number = "Excalifont") {
  const canvas = getContext();
  if (!canvas) {
    return text.length * fontSize * 0.6;
  }
  canvas.font = fontString(fontSize, family);
  return canvas.measureText(text).width;
}
