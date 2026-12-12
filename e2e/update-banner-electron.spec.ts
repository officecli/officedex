import { expect, test } from "@playwright/test";
import { _electron, type ElectronApplication } from "playwright";
import { mkdtemp, mkdir, copyFile, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { strFromU8, unzipSync } from "fflate";

const root = fileURLToPath(new URL("../", import.meta.url));
const cache = path.join(root, "build/cache/desktop-dev");
const fixture = path.join(root, "e2e/fixtures/qa26/original.docx");

test("optional updates survive restart, respect snooze, retry and save before install", async ({}, info) => {
  const profile = await mkdtemp(path.join(tmpdir(), "officedex-update-banner-"));
  const directory = path.join(profile, "workspace");
  await mkdir(directory);
  const target = path.join(directory, "target.docx");
  await copyFile(fixture, target);
  let app: ElectronApplication | undefined;
  let version = "2.0.1";
  let stage = "available";
  let downloads = 0, installs = 0;
  async function launch() {
    app = await _electron.launch({
      executablePath: process.env.OFFICEDEX_ELECTRON_BINARY ?? path.join(cache, "electron-44.12.0/Electron.app/Contents/MacOS/Electron"),
      args: [path.join(root, "apps/desktop/main.mjs")],
      env: { ...process.env, OFFICEDEX_DEV_USER_DATA_DIR: profile, OFFICEDEX_DEV_OFFICECLI_HOME: path.join(profile, "cli"),
        OFFICEDEX_KIT_BINARY: process.env.OFFICEDEX_KIT_BINARY ?? path.join(cache, "kit-0.3.0-rc.22/offline-kit-runtime"),
        OFFICEDEX_EDITOR_DIST: process.env.OFFICEDEX_EDITOR_DIST ?? path.join(cache, "editor-six-locales-dev"),
        OFFICEDEX_DEV_HOST_ENTRY: path.join(root, "e2e/fixtures/v2-kit-editor-host.mjs") },
    });
    const page = await app.firstWindow();
    await page.waitForURL("https://workspace.officedex.local/");
    await page.locator('#shell[data-loaded="true"]').waitFor();
    await page.route("**/v1/update/*", async route => {
      const action = new URL(route.request().url()).pathname.split("/").pop();
      if (action === "download" || action === "install") {
        if (action === "download") { stage = "downloading"; downloads++; }
        else installs++;
        await route.fulfill({ status: 204 }); return;
      }
      await route.fulfill({ json: { currentVersion: "2.0.0", latestVersion: version,
        updateAvailable: true, mandatory: false, updateChannel: "stable",
        release: { version, mandatory: false, notes: "Faster spreadsheet opening.", assets: {} },
        downloading: stage === "downloading", downloadedPath: stage === "ready" ? "/fixture/update.zip" : null,
        lastError: stage === "timeout" ? "Update download timed out" : null, bytesDone: 36, bytesTotal: 100 } });
    });
    await page.reload();
    await page.locator('#shell[data-loaded="true"]').waitFor();
    const gotIt = page.getByRole("button", { name: "Got it" });
    if (await gotIt.isVisible()) await gotIt.click();
    return page;
  }
  try {
    let page = await launch();
    const banner = () => page.locator(".dx-update-banner");
    await expect(banner()).toContainText(version);
    await expect(banner()).toContainText("Faster spreadsheet opening.");
    await app!.close();
    page = await launch();
    await expect(banner()).toContainText(version);
    await banner().getByRole("button", { name: "Remind me tomorrow" }).click();
    await expect(banner()).toHaveCount(0);
    await app!.close();
    page = await launch();
    await expect(page.locator("[data-act=update-app]")).toBeVisible();
    await expect(banner()).toHaveCount(0);
    const until = await page.evaluate(() => Number(localStorage.getItem("officedex.update.remind:stable:2.0.1")));
    expect(until - Date.now()).toBeGreaterThan(23.9 * 3600000);
    await page.clock.install({ time: new Date(until - 10000) });
    await page.reload();
    const focus = page.locator("[data-act=local]");
    await focus.focus();
    await expect(banner()).toHaveCount(0);
    await page.clock.fastForward(10001);
    await expect(banner()).toBeVisible();
    await expect(focus).toBeFocused();
    await banner().getByRole("button", { name: "Remind me tomorrow" }).click();
    version = "2.0.2";
    await page.reload();
    await expect(banner()).toContainText(version);
    for (const close of await page.locator(".od-toast__close").all()) await close.click().catch(() => {});
    await page.clock.fastForward(8000);
    await page.screenshot({ path: info.outputPath("available.png") });
    await page.locator("[data-act=local]").click();
    await page.locator("tr[data-act=open-local]").filter({ hasText: "target.docx" }).click();
    const editor = page.frameLocator('iframe[title="target.docx"]').locator('html[data-ready="document"]');
    await editor.waitFor({ state: "attached" });
    const session = await editor.evaluate(() => new URL(location.href).searchParams.get("session")!);
    await page.evaluate(sessionId => (window as any).documents.editor.command(sessionId, {
      method: "agent.exec", callId: crypto.randomUUID(), tool: "word.replaceSelection", args: { text: "update-save-proof" },
    }), session);
    await banner().locator("[data-act=banner-update]").click();
    await expect(banner()).toContainText("36%");
    stage = "timeout";
    await expect(banner()).toContainText("Update download timed out");
    expect(downloads).toBe(1);
    await banner().getByRole("button", { name: "Retry download" }).click();
    await expect(banner()).toContainText("36%");
    stage = "ready";
    const save = banner().getByRole("button", { name: "Save and restart to update" });
    await expect(save).toBeVisible();
    const original = await readFile(target);
    expect(strFromU8(unzipSync(original)["word/document.xml"])).not.toContain("update-save-proof");
    await save.click();
    await expect.poll(() => installs).toBe(1);
    expect(strFromU8(unzipSync(await readFile(target))["word/document.xml"])).toContain("update-save-proof");
    expect(downloads).toBe(2);
    // A second pending edit against an externally changed document must block restart.
    await page.reload();
    await page.locator("[data-act=local]").click();
    await page.locator("tr[data-act=open-local]").filter({ hasText: "target.docx" }).click();
    await editor.waitFor({ state: "attached" });
    const newSession = await editor.evaluate(() => new URL(location.href).searchParams.get("session")!);
    await page.evaluate(sessionId => (window as any).documents.editor.command(sessionId, {
      method: "agent.exec", callId: crypto.randomUUID(), tool: "word.replaceSelection", args: { text: "second-edit" },
    }), newSession);
    await writeFile(target, original);
    await save.click();
    await expect(banner().getByRole("alert")).toContainText("target.docx");
    expect(installs).toBe(1);
    expect(await readFile(target)).toEqual(original);
  } finally {
    await app?.close();
    await rm(profile, { recursive: true, force: true });
  }
});
