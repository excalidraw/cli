import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { findBrowser } from "./browser.js";
import { createFontLoader } from "./fonts.js";
import { launchBrowser } from "./render-browser.js";

import type { operations } from "./render-driver.js";
import type { ImageOptions } from "./schemas.js";

type Operations = typeof operations;
type WireResult<T> = T extends { data: Blob } ? Omit<T, "data"> & { data: Buffer } : T;
type Result<K extends keyof Operations> = WireResult<Awaited<ReturnType<Operations[K]>>>;
export type Page = {
  evaluate<K extends keyof Operations>(
    operation: K, input: Parameters<Operations[K]>[0],
  ): Promise<Result<K>>;
};
export type BrowserOptions = Pick<ImageOptions, "browserPath" | "timeout" | "fontsUrl">;

// Each page processes one operation at a time. Either side can arrive first between frames.
function createChannel() {
  let sequence = 0;
  let reader: ServerResponse | undefined;
  let job: { id: number; body?: string; complete: (result: unknown) => void } | undefined;

  function dispatch() {
    if (!reader || !job?.body) return;
    reader.writeHead(200, { "Content-Type": "application/json" }).end(job.body);
    reader = undefined;
    job.body = undefined;
  }

  const page: Page = {
    evaluate<K extends keyof Operations>(operation: K, input: Parameters<Operations[K]>[0]) {
      if (job) throw new Error("A render is already in progress.");
      const id = ++sequence;
      return new Promise<Result<K>>((resolve) => {
        job = {
          id,
          body: JSON.stringify({ id, operation, input }),
          complete: (value) => resolve(value as Result<K>),
        };
        dispatch();
      });
    },
  };
  return {
    page,
    next(response: ServerResponse) {
      if (reader) return response.writeHead(409).end();
      reader = response;
      dispatch();
    },
    async result(name: string, request: IncomingMessage, response: ServerResponse) {
      if (!job || job.body || name !== `result/${job.id}`) return response.writeHead(409).end();
      const current = job;
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        // A 64 megapixel RGBA canvas can take 256 MB before PNG framing.
        if (size > 300 * 1024 * 1024) throw new Error("The browser result exceeds 300 MiB.");
        chunks.push(chunk);
      }
      if (current !== job) return response.writeHead(409).end();
      const body = Buffer.concat(chunks, size);
      const newline = body.indexOf(10);
      const message = JSON.parse(body.toString("utf8", 0, newline < 0 ? body.length : newline));
      if ("error" in message) throw new Error(message.error);
      job = undefined;
      response.writeHead(204).end();
      current.complete(newline < 0 ? message.result : { ...message.result, data: body.subarray(newline + 1) });
    },
  };
}

function contentPolicy(svg: boolean) {
  // The SVG font subsetter's Emscripten bindings construct JS functions at runtime.
  // Never allow inline scripts, external scripts or connections outside the session origin.
  return [
    "default-src 'none'", `script-src 'self'${svg ? " 'unsafe-eval'" : ""}`, "style-src 'unsafe-inline'",
    "font-src 'self' data:", "connect-src 'self' data: blob:", "img-src data: blob:",
    "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'", "worker-src 'none'",
  ].join("; ");
}

async function serveAsset(name: string, response: ServerResponse, fonts: ReturnType<typeof createFontLoader>, svg: boolean) {
  if (!name) {
    return response.writeHead(200, { "Content-Type": "text/html", "Content-Security-Policy": contentPolicy(svg) })
      .end('<!doctype html><meta charset="utf-8"><title>Excalidraw</title><script type="module" src="driver.js"></script><body>');
  }
  const font = /^fonts\/([0-9a-f]{64})\.woff2$/.exec(name);
  if (font) {
    const data = await fonts.load(font[1]);
    return data ? response.writeHead(200, { "Content-Type": "font/woff2" }).end(data) : response.writeHead(404).end();
  }
  const wasm = /^wasm\/[01]$/.test(name);
  if (!wasm && !["driver.js", "renderer.js", "layout.js"].includes(name)) return response.writeHead(404).end();
  const url = new URL(`../dist/${name}${wasm ? ".txt" : ""}`, import.meta.url);
  const bytes = await readFile(url).catch((error: NodeJS.ErrnoException) => {
    throw new Error(`Could not read ${fileURLToPath(url)} (${error.code ?? error.message}). Reinstall the CLI to restore it.`);
  });
  response.writeHead(200, { "Content-Type": wasm ? "text/plain" : "text/javascript" }).end(bytes);
}

/** One private profile and one page per invocation. Every frame gets a fresh deadline. */
export async function withRenderPage<T>(
  options: BrowserOptions,
  run: (session: { page: Page; restartDeadline: () => void }) => Promise<T>,
  svg = false,
) {
  const browser = await findBrowser(options.browserPath);
  const profile = await mkdtemp(join(tmpdir(), "excalidraw-render-"));
  const prefix = `/${randomBytes(24).toString("hex")}/`;
  const channel = createChannel();
  const fonts = createFontLoader({ mirrors: options.fontsUrl, deadline: Date.now() + Math.floor(options.timeout / 2) });
  let fail!: (error: Error) => void;
  const failed = new Promise<never>((_, reject) => { fail = reject; });
  let started = false;
  let timer: NodeJS.Timeout | undefined;
  const restartDeadline = () => {
    clearTimeout(timer);
    timer = setTimeout(() => fail(new Error(started
      ? `Rendering timed out after ${options.timeout} ms. Try a smaller scene or increase --timeout.`
      : `Timeout ${options.timeout}ms exceeded starting the browser.`)), options.timeout);
  };

  let url: URL | undefined;
  const server = createServer((request, response) => {
    const { headers, method } = request;
    if (!url || headers.host !== url.host || !request.url?.startsWith(prefix) ||
        (headers.origin && headers.origin !== url.origin)) {
      response.writeHead(404).end();
      return;
    }
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    response.setHeader("X-DNS-Prefetch-Control", "off");
    const name = request.url.slice(prefix.length);
    const driver = headers["x-excalidraw-render"] === "1";
    const onError = (error: Error) => {
      fail(error);
      response.destroy();
    };
    if (method === "GET" && name === "next" && driver) {
      started = true;
      channel.next(response);
    } else if (method === "POST" && headers.origin === url.origin && driver) {
      channel.result(name, request, response).catch(onError);
    } else if (method === "GET") {
      serveAsset(name, response, fonts, svg).catch(onError);
    } else {
      response.writeHead(404).end();
    }
  });

  const interrupt = () => fail(new Error("Rendering interrupted."));
  let closeBrowser: (() => Promise<void>) | undefined;
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Could not start the local renderer.");
    url = new URL(`http://127.0.0.1:${address.port}${prefix}`);
    closeBrowser = await launchBrowser(browser, profile, url, fail);
    process.once("SIGINT", interrupt);
    process.once("SIGTERM", interrupt);
    restartDeadline();
    const result = await Promise.race([failed, run({ page: channel.page, restartDeadline })]);
    return { result, warning: fonts.warning() };
  } finally {
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
    try {
      await closeBrowser?.();
    } finally {
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", interrupt);
      await rm(profile, { recursive: true, force: true, maxRetries: 5 });
    }
  }
}
