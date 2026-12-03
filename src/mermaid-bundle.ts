// Entry point of dist/mermaid.js, the browser bundle `excalidraw mermaid` loads next to the renderer
// (see scripts/build-mermaid.mjs). mermaid-to-excalidraw needs DOM APIs such as DOMParser, and
// turning its skeletons into elements measures text with the canvas, so both run in the browser.
// @ts-expect-error The package's index declarations re-export modules without file extensions,
// which NodeNext resolution doesn't follow, so TypeScript sees no exports. The runtime has them.
import { convertToExcalidrawElements as convert, getBindingGap } from "@excalidraw/element";

import type { convertToExcalidrawElements as Convert } from "@excalidraw/element/transform";

export { parseMermaidToExcalidraw } from "@excalidraw/mermaid-to-excalidraw";

type Element = ReturnType<typeof Convert>[number];
type Binding = { elementId: string; mode?: string; gap?: number };

/**
 * Converts skeletons as the editor does. Straight and curved arrows bind in "orbit" mode, which keeps
 * them clear of their shapes by a gap that current editors work out themselves. Excalidraw 0.18.1,
 * the stable SDK, reads that gap from the binding instead, and without one drops it to zero as soon
 * as a bound shape moves, so the binding gets it too. Elbow arrows keep their fixed-point bindings.
 */
export const convertToExcalidrawElements: typeof Convert = (skeletons, options) => {
  const elements: Element[] = convert(skeletons, options);
  const byId = new Map(elements.map((element) => [element.id, element]));
  for (const element of elements) {
    if (element.type !== "arrow" || ("elbowed" in element && element.elbowed)) {
      continue;
    }
    for (const binding of [element.startBinding, element.endBinding] as (Binding | null)[]) {
      const target = binding && byId.get(binding.elementId);
      if (binding?.mode === "orbit" && binding.gap === undefined && target) {
        binding.gap = getBindingGap(target as Parameters<typeof getBindingGap>[0]);
      }
    }
  }
  return elements;
};
