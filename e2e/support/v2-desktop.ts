import { expect, test as base } from "@playwright/test";
import { _electron, type ElectronApplication } from "playwright";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FileMeta } from "../../apps/shell/src/shared/uiPort";
import { attachLiveStageTrace } from "./live-stage-trace";
import { acceptUsageNotice, desktopLanguageArgs } from "./desktop-locale";

const fixtures = fileURLToPath(new URL("../fixtures/", import.meta.url));
const entry = fileURLToPath(new URL("../../apps/desktop/main.mjs", import.meta.url));
type HostRequest = <T = unknown>(method: string, route: string, body?: unknown) => Promise<T>;

export function launchDesktop(userData: string, extraEnv: Record<string, string> = {}) {
  const packaged = process.env.OFFICEDEX_PACKAGED_EXECUTABLE;
  const executablePath = packaged || process.env.OFFICEDEX_ELECTRON_BINARY;
  if (!executablePath) throw new Error("Set OFFICEDEX_PACKAGED_EXECUTABLE or OFFICEDEX_ELECTRON_BINARY to the local Electron executable.");
  const inherited = ["PATH", "LANG", "TMPDIR", "OFFICEDEX_EDITOR_DIST", "OFFICEDEX_KIT_BINARY",
    "OFFICEDEX_DEV_OFFICECLI_BINARY", "OFFICECLI_MOP_PRESENTATION_ROOT", "OFFICEDEX_P208_PRESENTATION",
    "OFFICEDEX_LIVE_STAGE_GATE_FILE"];
  const env = { ...Object.fromEntries(inherited.flatMap(key => process.env[key] ? [[key, process.env[key]!]] : [])),
    ...(!process.env.OFFICECLI_MOP_PRESENTATION_ROOT && process.env.OFFICEDEX_P208_PRESENTATION
      ? { OFFICECLI_MOP_PRESENTATION_ROOT: process.env.OFFICEDEX_P208_PRESENTATION }
      : {}),
    ...extraEnv,
    OFFICEDEX_DEV_USER_DATA_DIR: userData,
    OFFICEDEX_DEV_OFFICECLI_HOME: path.join(path.dirname(userData), "cli") };
  const args = packaged
    ? (process.platform === "darwin" ? ["--use-mock-keychain"] : [])
    : (process.platform === "darwin" ? ["--use-mock-keychain", entry] : [entry]);
  return _electron.launch({ executablePath, args: [...desktopLanguageArgs(), ...args], env });
}

export function requestDesktopHost(page: Awaited<ReturnType<ElectronApplication["firstWindow"]>>): HostRequest {
  return async (method, route, body) => {
    if (!route.startsWith("/v1/")) throw new Error("Expected a Host API route.");
    const { origin, token } = await page.evaluate(() => window.documents.connection());
    const response = await fetch(origin + route, { method, redirect: "error", signal: AbortSignal.timeout(120_000),
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined && { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    if (!response.ok) throw new Error(`${method} ${route} returned ${response.status}`);
    const text = await response.text();
    return text && response.headers.get("content-type")?.includes("application/json") ? JSON.parse(text) : text;
  };
}

export const test = base.extend<{
  app: ElectronApplication;
  desktopEnv: Record<string, string>;
  userData: string;
  dismissUsageNotice: boolean;
  hostRequest: HostRequest;
  openFixture: (name: string) => Promise<FileMeta>;
}>({
  userData: async ({}, use) => {
    const directory = await mkdtemp(path.join(tmpdir(), "officedex-v2-dev-legacy-"));
    const userData = path.join(directory, "data");
    try {
      await mkdir(userData);
      await use(userData);
    } finally { await rm(directory, { recursive: true, force: true }); }
  },
  desktopEnv: [{}, { option: true }],
  app: async ({ userData, desktopEnv }, use) => {
    const app = await launchDesktop(userData, desktopEnv);
    try { await use(app); } finally { await app.close(); }
  },
  dismissUsageNotice: [true, { option: true }],
  page: async ({ app, dismissUsageNotice }, use, testInfo) => {
    const page = await app.firstWindow();
    await page.waitForURL("https://workspace.officedex.local/");
    await expect(page.locator('#shell[data-loaded="true"] #dx-sidebar')).toBeVisible();
    if (dismissUsageNotice) await acceptUsageNotice(page);
    await use(page);
    if (!page.isClosed()) await attachLiveStageTrace(page, testInfo);
  },
  hostRequest: async ({ page }, use) => { await use(requestDesktopHost(page)); },
  openFixture: async ({ app, hostRequest, userData }, use) => {
    await use(async name => {
      const source = path.resolve(fixtures, name);
      if (!source.startsWith(fixtures.endsWith(path.sep) ? fixtures : fixtures + path.sep)) throw new Error("Invalid fixture path");
      const copy = path.join(path.dirname(userData), `${randomUUID()}-${path.basename(name)}`);
      await copyFile(source, copy);
      await app.evaluate(({ app }, file) => app.emit("open-file", { preventDefault() {} }, file), copy);
      let record: FileMeta | undefined;
      await expect.poll(async () => {
        record = (await hostRequest<FileMeta[]>("GET", "/v1/files")).find(item => item.name === path.basename(copy));
        return record?.id;
      }).toBeTruthy();
      return record!;
    });
  },
});

export { expect };
