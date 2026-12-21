import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PROXY_VARIABLE } from "./http.js";

import type { InstalledBrowser } from "./browser.js";

/** Only the random profile path is visible on the command line. The session URL stays in the private profile. */
export async function launchBrowser(browser: InstalledBrowser, profile: string, url: URL, fail: (error: Error) => void) {
  const start = join(profile, "start.html");
  await writeFile(start, `<!doctype html><meta name="referrer" content="no-referrer"><meta http-equiv="refresh" content="0;url=${url}">`, { mode: 0o600 });

  // The render server rejects proxy requests. Only its loopback origin is needed by the page.
  const firefox = browser.kind === "firefox";
  if (firefox) {
    const preferences = {
      "network.proxy.type": 1,
      "network.proxy.http": url.hostname,
      "network.proxy.http_port": Number(url.port),
      "network.proxy.ssl": url.hostname,
      "network.proxy.ssl_port": Number(url.port),
      "network.proxy.no_proxies_on": url.hostname,
      "browser.shell.checkDefaultBrowser": false,
      "browser.startup.homepage_override.mstone": "ignore",
      "browser.startup.page": 0,
      "browser.aboutwelcome.enabled": false,
      "browser.newtabpage.enabled": false,
      "network.captive-portal-service.enabled": false,
      "network.connectivity-service.enabled": false,
    };
    await writeFile(join(profile, "user.js"), Object.entries(preferences)
      .map(([name, value]) => `user_pref("${name}", ${JSON.stringify(value)});`).join("\n"));
  }

  const args = firefox ? ["-headless", "-no-remote", "-profile", profile] : [
    "--headless", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check",
    "--disable-background-networking", "--disable-extensions", "--disable-sync", "--disable-component-update",
    "--disable-dev-shm-usage", "--disable-gpu", `--proxy-server=${url.origin}`, `--proxy-bypass-list=${url.hostname}`,
  ];
  const env = Object.fromEntries(Object.entries(process.env).filter(
    ([key]) => !/^EXCALIDRAW_/i.test(key) && !PROXY_VARIABLE.test(key),
  ));
  const child = spawn(browser.path, [...args, pathToFileURL(start).href], {
    env, detached: process.platform !== "win32", windowsHide: true, stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  let closing = false;
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-2000);
  });
  const reportFailure = (reason: string) => {
    if (!closing) {
      fail(new Error(
        `Could not start ${firefox ? "Firefox" : "the browser"} at ${browser.path}: ${reason}\nPass --browser-path or set EXCALIDRAW_BROWSER_PATH to use another Chrome, Chromium, Edge, or Firefox.`,
      ));
    }
  };
  child.once("error", (error) => reportFailure(error.message));
  child.once("close", (code, signal) => reportFailure(stderr.trim().replaceAll(url.pathname, "/…/") || `browser exited with ${signal ?? code}`));
  return async () => {
    closing = true;
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    terminate(child, "SIGTERM");
    const force = setTimeout(() => terminate(child, "SIGKILL"), 1500);
    try {
      await exited;
    } finally {
      clearTimeout(force);
    }
  };
}

// A launcher can start a separate browser. Stop the whole process group on POSIX.
function terminate(child: ChildProcess, signal: NodeJS.Signals) {
  if (process.platform !== "win32" && child.pid) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  child.kill(signal);
}
