// The page runs a fixed set of bundled operations. Scene data only ever crosses as JSON.
import { checkSceneInBrowser, convertMermaidInBrowser, convertSkeletonsInBrowser } from "./layout-page.js";
import { renderInBrowser, waitForEveryFontFace } from "./render-page.js";

const layoutUrl = new URL("./layout.js", import.meta.url).href;
const rendererUrl = new URL("./renderer.js", import.meta.url).href;

type LayoutInput<F extends (input: never) => unknown> = Omit<Parameters<F>[0], "layoutUrl" | "rendererUrl">;

export const operations = {
  render: (input: Omit<Parameters<typeof renderInBrowser>[0], "moduleUrl">) =>
    renderInBrowser({ ...input, moduleUrl: rendererUrl }),
  mermaid: (input: LayoutInput<typeof convertMermaidInBrowser>) =>
    convertMermaidInBrowser({ ...input, layoutUrl, rendererUrl }),
  skeletons: (input: LayoutInput<typeof convertSkeletonsInBrowser>) =>
    convertSkeletonsInBrowser({ ...input, layoutUrl, rendererUrl }),
  check: (input: LayoutInput<typeof checkSceneInBrowser>) => checkSceneInBrowser({ ...input, layoutUrl, rendererUrl }),
};

async function run() {
  waitForEveryFontFace();
  const headers = { "X-Excalidraw-Render": "1" };
  for (;;) {
    const next = await fetch("next", { headers });
    if (!next.ok) return;
    const { id, operation, input } = await next.json();
    let body: BodyInit;
    try {
      const result = await operations[operation as keyof typeof operations](input);
      if ("data" in result && result.data instanceof Blob) {
        // Only the small JSON header is text. Send PNG bytes directly, including for large frames.
        const { data, ...metadata } = result;
        body = new Blob([JSON.stringify({ result: metadata }) + "\n", data]);
      } else {
        body = JSON.stringify({ result });
      }
    } catch (error) {
      body = JSON.stringify({ error: error instanceof Error ? error.message : String(error) });
    }
    const response = await fetch(`result/${id}`, { method: "POST", headers, body });
    if (!response.ok) return;
  }
}

void run();
