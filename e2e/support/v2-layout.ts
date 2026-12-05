import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import type { Page } from "@playwright/test";
import { expect, test as desktop } from "./v2-desktop";

const shell = "https://workspace.officedex.local/";
const shellRoot = fileURLToPath(new URL("../../apps/shell/", import.meta.url));
const fixtureKey = "officedex.e2e.layout";
const bundlePrefix = "/__layout/";

function replace(source: string, previous: string, next: string) {
  if (!source.includes(previous)) throw new Error(`Layout fixture entry no longer has ${previous}`);
  return source.replace(previous, next);
}

export const test = desktop.extend<{}, { layoutBundle: string }>({
  layoutBundle: [async ({}, use) => {
    const output = await mkdtemp(join(tmpdir(), "officedex-v2-layout-"));
    try {
      await build({
        root: shellRoot,
        configFile: join(shellRoot, "vite.config.ts"),
        base: bundlePrefix,
        logLevel: "error",
        plugins: [{
          name: "officedex-test-layout",
          enforce: "pre",
          transform(source, id) {
            const pathname = id.split("?")[0].replaceAll("\\", "/");
            const fixtureSearch = `sessionStorage.getItem(${JSON.stringify(fixtureKey)}) ?? ""`;
            if (pathname.endsWith("/src/shell/main.tsx")) {
              // These tests measure the Shell-drawn controls, including their DOM hit targets.
              source = replace(source, "mountWindowChrome();", `if (!(${fixtureSearch})) mountWindowChrome();`);
              source = replace(source, "readDevFixture(window.location.search)", `readDevFixture(${fixtureSearch}, true)`);
              source = replace(source, "const port = fixture?.port ?? createShellPort();", `
const realPort = createShellPort();
const emptyWorkspace = new URLSearchParams(${fixtureSearch}).get("workspace") === "empty";
const port = fixture?.port && !emptyWorkspace ? {
  ...fixture.port, preferences: realPort.preferences, settings: realPort.settings,
} : realPort;`);
              return source;
            }
            if (pathname.endsWith("/shell/dev/fixture.ts")) {
              return replace(source, "slidesGeneratingPreview(search)", "slidesGeneratingPreview(search, true)");
            }
            if (pathname.endsWith("/shell/editor/EditorCanvasHost.tsx")) {
              return replace(source, "slidesGeneratingPreview()", `slidesGeneratingPreview(${fixtureSearch}, true)`);
            }
          },
        }],
        build: { outDir: output, emptyOutDir: true },
      });
      await use(output);
    } finally {
      await rm(output, { recursive: true, force: true });
    }
  }, { scope: "worker", timeout: 120_000 }],
  page: async ({ app, layoutBundle, viewport }, use) => {
    const page = await app.firstWindow();
    // Let Electron finish its initial load before replacing the shared dist.
    // Layout tests only exercise the renderer after loading their own bundle.
    await page.waitForURL(shell, { waitUntil: "load" });
    if (viewport) await page.setViewportSize(viewport);
    await app.evaluate(({ net, session }, { shell, bundlePrefix, layoutBundle }) => {
      const { join } = process.getBuiltinModule("node:path")!;
      const { pathToFileURL } = process.getBuiltinModule("node:url")!;
      // This desktop is isolated to one layout test. The HTTP gateway remains live.
      const protocol = session.defaultSession.protocol;
      protocol.unhandle("https");
      protocol.handle("https", async request => {
        const url = new URL(request.url);
        if (request.method !== "GET" || url.origin + "/" !== shell) return new Response(null, { status: 404 });
        const file = url.href === shell ? "index.html" : url.pathname.startsWith(bundlePrefix)
          ? url.pathname.slice(bundlePrefix.length) : url.pathname.slice(1);
        if (!/^(?:[\w.-]+\/)*[\w.-]+$/.test(file) || file.split("/").some(part => part === "." || part === "..")) {
          return new Response(null, { status: 404 });
        }
        return await net.fetch(pathToFileURL(join(layoutBundle, file)).href);
      });
    }, { shell, bundlePrefix, layoutBundle });
    // Match the base fixture's acknowledged notice. Tests can remove the key
    // before loading their layout to exercise the first-run state.
    await page.evaluate(() => localStorage.setItem("officedex:usage-notice:v2", new Date().toISOString()));
    await use(page);
  },
});

/** Reload at the trusted preload URL with isolated fixture state. */
export async function openLayout(page: Page, search: string) {
  await page.evaluate(([key, value]) => sessionStorage.setItem(key, value), [fixtureKey, search]);
  if (new URLSearchParams(search).get("workspace") === "empty") {
    const { origin } = await page.evaluate(() => window.documents.connection());
    const files = page.waitForResponse(response => response.url() === `${origin}/v1/files` &&
      response.request().method() === "GET" && response.ok());
    await Promise.all([page.reload({ waitUntil: "domcontentloaded" }), files]);
    return;
  }
  await page.reload({ waitUntil: "domcontentloaded" });
}

export { expect };
