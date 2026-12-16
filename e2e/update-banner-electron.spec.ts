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

test("optional updates download silently, show Restart to Update pill when ready, guard live generation tasks, and save before install", async ({}, info) => {
  const profile = await mkdtemp(path.join(tmpdir(), "officedex-update-pill-"));
  const directory = path.join(profile, "workspace");
  await mkdir(directory);
  const target = path.join(directory, "target.docx");
  await copyFile(fixture, target);
  let app: ElectronApplication | undefined;
  const version = "2.0.1";
  let stage: "available" | "downloading" | "error" | "ready" = "available";
  let runningTask = false;
  let downloads = 0;
  let installs = 0;

  async function launch() {
    app = await _electron.launch({
      executablePath: process.env.OFFICEDEX_ELECTRON_BINARY ?? path.join(cache, "electron-44.12.0/Electron.app/Contents/MacOS/Electron"),
      args: [...desktopLanguageArgs(), path.join(root, "apps/desktop/main.mjs")],
      env: {
        ...process.env,
        OFFICEDEX_DEV_USER_DATA_DIR: profile,
        OFFICEDEX_DEV_OFFICECLI_HOME: path.join(profile, "cli"),
        OFFICEDEX_KIT_BINARY: process.env.OFFICEDEX_KIT_BINARY ?? path.join(cache, "kit-0.3.0-rc.22/offline-kit-runtime"),
        OFFICEDEX_EDITOR_DIST: process.env.OFFICEDEX_EDITOR_DIST ?? path.join(cache, "editor-six-locales-dev"),
        OFFICEDEX_DEV_HOST_ENTRY: path.join(root, "e2e/fixtures/v2-kit-editor-host.mjs"),
      },
    });
    const page = await app.firstWindow();
    await page.waitForURL("https://workspace.officedex.local/");
    await page.locator('#shell[data-loaded="true"]').waitFor();
    await page.route("**/v1/update/*", async (route) => {
      const action = new URL(route.request().url()).pathname.split("/").pop();
      if (action === "download" || action === "install") {
        if (action === "download") {
          stage = "downloading";
          downloads++;
        } else {
          installs++;
        }
        await route.fulfill({ status: 204 });
        return;
      }
      await route.fulfill({
        json: {
          currentVersion: "2.0.0",
          latestVersion: version,
          updateAvailable: true,
          mandatory: false,
          updateChannel: "stable",
          release: { version, mandatory: false, notes: "Faster spreadsheet opening.", assets: {} },
          downloading: stage === "downloading",
          downloadedPath: stage === "ready" ? "/fixture/update.zip" : null,
          lastError: stage === "error" ? "Update download timed out" : null,
          bytesDone: 36,
          bytesTotal: 100,
        },
      });
    });
    await page.route("**/v1/sessions*", async (route) => {
      if (runningTask && route.request().method() === "GET" && new URL(route.request().url()).pathname === "/v1/sessions") {
        const now = Date.now();
        await route.fulfill({
          json: [{
            id: "live-stage-mock",
            conversationId: "live-stage-mock",
            folderId: "local",
            title: "Live presentation stage",
            createdAt: now,
            updatedAt: now,
            status: "working",
            turnCount: 1,
          }],
        });
        return;
      }
      await route.continue();
    });
    await page.reload();
    await page.locator('#shell[data-loaded="true"]').waitFor();
    await acceptUsageNotice(page);
    return page;
  }

  try {
    const page = await launch();
    const pill = () => page.locator("[data-act=restart-to-update]");

    // 1. Optional update starts downloading silently in the background with zero workspace UI noise.
    await expect.poll(() => downloads).toBe(1);
    await expect(pill()).toHaveCount(0);
    await expect(page.locator(".dx-update-banner")).toHaveCount(0);
    await expect(page.locator("[data-act=update-app]")).toHaveCount(0);

    // 2. Background download failure stays silent (no error popup or retry loop).
    stage = "error";
    await page.waitForTimeout(700);
    await expect(pill()).toHaveCount(0);
    expect(downloads).toBe(1);

    // 3. Once verified and downloaded, the top-right Restart to Update pill appears.
    stage = "ready";
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(pill()).toBeVisible();
    await expect(pill()).toContainText("Restart to Update");
    await page.screenshot({ path: info.outputPath("01-ready-pill-home.png") });

    // 4. Running live-stage / Agent task guard: clicking pill opens confirmation modal.
    runningTask = true;
    await page.reload();
    await page.locator('#shell[data-loaded="true"]').waitFor();
    await expect(pill()).toBeVisible();
    await pill().click();
    await expect(page.getByText("Restart while generating?")).toBeVisible();
    await page.screenshot({ path: info.outputPath("02-ready-pill-busy-modal.png") });
    await page.getByRole("button", { name: "Wait until done" }).click();
    await expect(page.getByText("Restart while generating?")).toHaveCount(0);
    expect(installs).toBe(0);

    // Explicit override proceeds with install.
    await pill().click();
    await page.getByRole("button", { name: "Restart anyway" }).click();
    await expect.poll(() => installs).toBe(1);

    // 5. Open a local document, edit it, and verify Restart to Update auto-saves before install.
    runningTask = false;
    await page.reload();
    await page.locator('#shell[data-loaded="true"]').waitFor();
    await page.locator("[data-act=local]").click();
    await page.locator("tr[data-act=open-local]").filter({ hasText: "target.docx" }).click();
    const editor = page.frameLocator('iframe[title="target.docx"]').locator('html[data-ready="document"]');
    await editor.waitFor({ state: "attached" });
    await expect(pill()).toBeVisible();
    await page.screenshot({ path: info.outputPath("03-ready-pill-editor.png") });

    const session = await editor.evaluate(() => new URL(location.href).searchParams.get("session")!);
    await page.evaluate((sessionId) => (window as any).documents.editor.command(sessionId, {
      method: "agent.exec", callId: crypto.randomUUID(), tool: "word.replaceSelection", args: { text: "update-save-proof" },
    }), session);

    const original = await readFile(target);
    expect(strFromU8(unzipSync(original)["word/document.xml"])).not.toContain("update-save-proof");
    await pill().click();
    await expect.poll(() => installs).toBe(2);
    expect(strFromU8(unzipSync(await readFile(target))["word/document.xml"])).toContain("update-save-proof");

    // 6. External modification conflict blocks restart, surfaces error toast, and keeps pill enabled.
    await page.reload();
    await page.locator('#shell[data-loaded="true"]').waitFor();
    await page.locator("[data-act=local]").click();
    await page.locator("tr[data-act=open-local]").filter({ hasText: "target.docx" }).click();
    await editor.waitFor({ state: "attached" });
    const newSession = await editor.evaluate(() => new URL(location.href).searchParams.get("session")!);
    await page.evaluate((sessionId) => (window as any).documents.editor.command(sessionId, {
      method: "agent.exec", callId: crypto.randomUUID(), tool: "word.replaceSelection", args: { text: "second-edit" },
    }), newSession);
    await writeFile(target, original);
    await pill().click();
    await expect(page.locator(".od-toast").filter({ hasText: "target.docx" })).toBeVisible();
    await expect(pill()).toBeEnabled();
    expect(installs).toBe(2);
    expect(await readFile(target)).toEqual(original);
  } finally {
    await app?.close();
    await rm(profile, { recursive: true, force: true });
  }
});
import { acceptUsageNotice, desktopLanguageArgs } from "./support/desktop-locale";
