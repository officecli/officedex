import { expect, test, type Page, type FrameLocator } from "@playwright/test";
import { _electron, type ElectronApplication } from "playwright";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import type { EditorClientTool } from "../packages/contracts/src/editor-bridge";
import type { WorkbookToolName } from "../packages/contracts/src/sheet-workbook-tools";
import { expectStageEdge } from "./support/stage-edge";
import { selectApprovalMode } from "./support/v2-editing";

const root = fileURLToPath(new URL("../", import.meta.url));
const kinds = { docx: "document", pptx: "presentation", xlsx: "sheet" } as const;
type Kind = keyof typeof kinds;
type Editor = { frame: FrameLocator; session: string };
const shellOrigin = "https://workspace.officedex.local";
const marker = "P207 persisted edit";
const originalText = "P207 original text";
const independentParagraph = "Independent second paragraph.";

function ooxml(bytes: Buffer, kind: Kind) {
  return Object.entries(unzipSync(bytes)).filter(([name]) =>
    kind === "docx" ? name === "word/document.xml" :
      kind === "pptx" ? /^ppt\/slides\/slide\d+\.xml$/.test(name) :
        /^xl\/(?:sharedStrings|worksheets\/sheet\d+)\.xml$/.test(name))
    .map(([, xml]) => strFromU8(xml)).join("\n");
}

async function selectWord(page: Page, { frame }: Editor) {
  const canvas = frame.locator("#canvas");
  await canvas.click({ position: { x: 240, y: 260 } });
  await page.keyboard.press("ControlOrMeta+a");
}

async function withKit(
  kind: Kind,
  run: (workspace: Awaited<ReturnType<typeof prepare>>) => Promise<void>,
  entry: "assets" | "local" | "delivery" = "assets",
  fixtureName = `original.${kind}`,
) {
  for (const key of ["OFFICEDEX_ELECTRON_BINARY", "OFFICEDEX_KIT_BINARY", "OFFICEDEX_EDITOR_DIST"]) {
    expect(path.isAbsolute(process.env[key] ?? ""), `Set ${key} to an absolute local artifact path`).toBe(true);
  }
  const temp = await mkdtemp(path.join(tmpdir(), "officedex-v2-dev-client-tools-"));
  let app: ElectronApplication | undefined;
  try {
    const isolated = await realpath(temp);
    const userData = path.join(isolated, "data");
    const directory = path.join(userData, "workspace");
    const names = { target: `target.${kind}`, control: `control.${kind}` };
    const fixture = await readFile(path.resolve(root, "e2e/fixtures/qa26", fixtureName));
    const original = kind === "docx" ? unzipSync(fixture) : undefined;
    if (original) {
      const document = "word/document.xml";
      original[document] = strToU8(strFromU8(original[document]).replace("<w:t></w:t>", `<w:t>${originalText}</w:t>`)
        .replace("</w:p>", `</w:p><w:p><w:r><w:t>${independentParagraph}</w:t></w:r></w:p>`));
    }
    await mkdir(directory, { recursive: true });
    const input = original ? zipSync(original) : fixture;
    await Promise.all(Object.values(names).map(name => writeFile(path.join(directory, name), input)));
    const inherited = Object.fromEntries(Object.entries(process.env)
      .filter((entry): entry is [string, string] => entry[1] !== undefined && entry[0] !== "ELECTRON_RUN_AS_NODE"));
    const env: Record<string, string> = { ...inherited, OFFICEDEX_DESKTOP_PROBE: "0", OFFICEDEX_TEST_TABS: "0",
      OFFICEDEX_E2E_STAGE_DELIVERY: entry === "delivery" ? "1" : "0",
      OFFICEDEX_DEV_USER_DATA_DIR: userData, OFFICEDEX_DEV_OFFICECLI_HOME: path.join(isolated, "officecli"),
      OFFICEDEX_DEV_HOST_ENTRY: path.join(root, "e2e/fixtures/v2-kit-editor-host.mjs") };
    app = await _electron.launch({
      executablePath: env.OFFICEDEX_ELECTRON_BINARY,
      args: [path.join(root, "apps/desktop/main.mjs"), ...(process.platform === "darwin" ? [] : ["--lang=en-US"])],
      env,
      timeout: 30_000,
    });
    const workspace = await prepare(app, kind, directory, names, entry);
    try { await run(workspace); }
    catch (error) {
      for (const name of Object.values(names)) {
        await test.info().attach(name, { body: await readFile(path.join(directory, name)), contentType: "application/zip" });
      }
      throw error;
    }
  } finally {
    try { await app?.close(); }
    finally { await rm(temp, { recursive: true, force: true }); }
  }
}

async function prepare(
  app: ElectronApplication, kind: Kind, directory: string,
  names: Record<"target" | "control", string>, entry: "assets" | "local" | "delivery",
) {
  const page = await app.firstWindow();
  page.setDefaultTimeout(15_000);
  await page.waitForURL(`${shellOrigin}/`);
  const { origin, token } = await page.evaluate(() => {
    const preload = (window as Window & { documents?: { connection(): Promise<{ origin: string; token: string }> } }).documents;
    if (!preload) throw new Error("Desktop preload did not initialize");
    return preload.connection();
  });
  const request = (resource: string, body?: object) => fetch(origin + resource, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${token}`, ...(body && { "Content-Type": "application/json" }) },
    body: body && JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(25_000),
  });
  const response = await request("/__e2e/editor-fixtures");
  expect(response.status).toBe(200);
  const { fixtures, sessionId }: { fixtures: Record<string, string>; sessionId: string } = await response.json();

  await page.locator(".shell-usage-notice").getByRole("button", { name: "Got it" }).click();

  const subscribed = new Set<string>();
  page.on("websocket", socket => {
    if (socket.url() !== `${origin.replace("http:", "ws:")}/v1/stream`) return;
    socket.on("framereceived", ({ payload }) => {
      const message = JSON.parse(payload.toString());
      if (message.type === "session.event" && message.event.type === "session.created") {
        subscribed.add(message.sessionId);
      }
    });
  });
  const assets = page.locator('[data-act="toggle-assets"]');
  const showAssets = async () => {
    if (await assets.getAttribute("aria-pressed") !== "true") await assets.click();
  };
  if (entry === "assets") {
    await page.locator(`[data-act="open-chat"][data-id="${sessionId}"]`).click();
    await expect.poll(() => subscribed.has(sessionId), { timeout: 10_000 }).toBe(true);
    await showAssets();
    await page.locator('[data-act="add-assets"]').click();
    const addAssets = page.getByRole("dialog");
    for (const name of Object.values(names)) await addAssets.getByRole("checkbox", { name, exact: true }).check();
    await addAssets.locator('[data-act="confirm-add-assets"]').click();
    await expect(addAssets).toBeHidden();
  }

  const owner = (name: string) => page.locator(`iframe[title="${name}"]`);
  const open = async (name: string): Promise<Editor> => {
    const item = page.locator(`.dx-compact-assets [data-act="open-file"][data-id="${fixtures[name]}"]`);
    // The Sheet editor's initial selection can switch to Chat for its reference chip.
    await expect(async () => {
      const reference = page.getByRole("button", { name: "Remove selected reference", exact: true });
      if (await reference.isVisible()) await reference.click({ timeout: 1_000 });
      await showAssets();
      await item.click({ timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
    await expect(owner(name)).toBeVisible({ timeout: 15_000 });
    const frame = owner(name).contentFrame();
    const ready = frame.locator(`html[data-ready="${kinds[kind]}"]`);
    await ready.waitFor({ state: "attached", timeout: 30_000 });
    const session = await ready.evaluate(() => new URL(location.href).searchParams.get("session"));
    expect(session).toBeTruthy();
    return { frame, session: session! };
  };
  const deliveryTask = async () => {
    const reply = await request("/v1/sessions/e2e-delivery/projection");
    expect(reply.status).toBe(200);
    return await reply.json() as { id: string; status: string };
  };
  return {
    app,
    page,
    names,
    open,
    async openLocal(name: string): Promise<Editor> {
      await page.locator('[data-act="local"]').click();
      await page.locator(`tr[data-act="open-local"][data-id="${fixtures[name]}"]`).click();
      const frame = owner(name).contentFrame();
      const ready = frame.locator(`html[data-ready="${kinds[kind]}"]`);
      try {
        await ready.waitFor({ state: "attached", timeout: 10_000 });
      } catch (error) {
        const message = await page.locator('[data-failed="open"] .dx-tab-title').first().getAttribute("title").catch(() => null);
        throw new Error(message ?? `Could not open ${name}`, { cause: error });
      }
      const session = await ready.evaluate(() => new URL(location.href).searchParams.get("session"));
      expect(session).toBeTruthy();
      return { frame, session: session! };
    },
    async close(name: string) {
      await page.locator(`[data-act="close-file"][data-id="${fixtures[name]}"]`).click();
      await expect(owner(name)).toHaveCount(0);
    },
    bytes: (name: string) => readFile(path.join(directory, name)),
    async delivery(action: "preview" | "complete" | "changed") {
      const reply = await request("/__e2e/stage-delivery", { action });
      expect(reply.status).toBe(204);
    },
    async deliveredFile() {
      const reply = await request("/v1/files");
      expect(reply.status).toBe(200);
      const files: Array<{ id: string; name: string; path: string; artifactTaskId?: string }> = await reply.json();
      return files.find(file => file.name === "generated.pptx");
    },
    deliveryTask,
    async openDelivery() {
      await page.locator('[data-act="open-chat"][data-id="e2e-delivery"]').click();
      await expect.poll(() => subscribed.has("e2e-delivery"), { timeout: 10_000 }).toBe(true);
      await page.locator("#dx-conversation [data-draft]:visible").fill("Create a new PowerPoint presentation about quarterly results without images.");
      const sent = page.waitForResponse(r => r.url() === `${origin}/v1/sessions/e2e-delivery/turns` &&
        r.request().method() === "POST");
      await page.getByTitle("Send message").click();
      const response = await sent;
      expect(response.status()).toBe(202);
      expect(response.request().postDataJSON().generation).toEqual({
        kind: "pptx", documentType: "pptx", includeImages: false, enableWebSearch: true,
      });
      await expect.poll(async () => (await deliveryTask()).status, { timeout: 10_000 }).toBe("working");
    },
    async tool(name: string, operation: EditorClientTool) {
      const reply = await request("/__e2e/editor-tool", { name, operation });
      const body = await reply.json();
      expect(reply.status, JSON.stringify(body)).toBe(200);
      return body.result;
    },
    async editorCommand(name: string, operation: EditorClientTool, save = false) {
      const url = await owner(name).getAttribute("src");
      const session = new URL(url!).searchParams.get("session")!;
      return page.evaluate(async ({ session, operation, save }) => {
        const api = (window as Window & { documents?: {
          editor: { command(id: string, command: object): Promise<unknown> };
        } }).documents!.editor;
        const result = await api.command(session, { id: crypto.randomUUID(), method: "agent.exec",
          callId: crypto.randomUUID(), ...operation });
        if (save) {
          const receipt = await api.command(session, { id: crypto.randomUUID(), method: "saveIntent" }) as { complete: boolean };
          return { saved: receipt.complete };
        }
        return result;
      }, { session, operation, save });
    },
  };
}

test("P2-08 delivers a live slide, opens the registered deck and protects unsaved edits during import", async () => {
  await withKit("pptx", async ({ page, names, bytes, openDelivery, delivery, deliveredFile, deliveryTask }) => {
    const control = await bytes(names.control);
    await openDelivery();
    await delivery("preview");
    const preview = page.locator("img.shell-streamed-slide");
    await expect(preview).toBeVisible({ timeout: 10_000 });
    expect(await preview.evaluate(async element => {
      const image = element as HTMLImageElement;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext("2d")!;
      context.drawImage(image, 0, 0);
      return [canvas.width, canvas.height, ...context.getImageData(1, 1, 1, 1).data];
    })).toEqual([32, 18, 35, 120, 79, 255]);

    const { id: taskId } = await deliveryTask();
    await delivery("complete");
    await expect.poll(deliveredFile).toMatchObject({ artifactTaskId: taskId });
    const artifact = (await deliveredFile())!;
    const owner = page.locator(`iframe[title="${artifact.name}"]`);
    const ready = owner.contentFrame().locator('html[data-ready="presentation"]');
    await expect(preview).toHaveCount(0);
    await ready.waitFor({ state: "attached", timeout: 30_000 });
    await expect(page.locator(`[data-tab="${artifact.id}"] button[role="tab"]`)).toHaveAttribute("aria-selected", "true");
    const chat = page.locator("#dx-conversation");
    const composer = chat.locator("[data-draft]");
    await composer.fill("Unsent follow-up to the generated deck.");
    await page.locator(`[data-tab="${artifact.id}"] [data-act="close-file"]`).click();
    await chat.locator(`.dx-agent-results [data-act="open-file"][data-id="${artifact.id}"]`).click();
    await expect(owner).toBeVisible();
    await expect(chat).toContainText("Create a new PowerPoint presentation about quarterly results without images.");
    await expect(composer).toHaveText("Unsent follow-up to the generated deck.");
    const session = await ready.evaluate(() => new URL(location.href).searchParams.get("session"));
    const editorCommand = (operation: EditorClientTool) => page.evaluate(({ session, operation }) => {
      const preload = (window as Window & { documents?: {
        editor: { command(id: string, value: object): Promise<unknown> };
      } }).documents;
      return preload!.editor.command(session!, { method: "agent.exec", callId: crypto.randomUUID(), ...operation });
    }, { session, operation });
    const snapshot = () => editorCommand({ tool: "presentation.snapshot", args: {} });
    expect(await snapshot()).toContain("After shortcut");

    const replaceOnDisk = async (before: string, after: string) => {
      const archive = unzipSync(await readFile(artifact.path));
      const part = "ppt/slides/slide1.xml";
      const slide = strFromU8(archive[part]);
      expect(slide).toContain(before);
      archive[part] = strToU8(slide.replace(before, after));
      const external = Buffer.from(zipSync(archive));
      await writeFile(artifact.path, external);
      await delivery("changed");
      return external;
    };
    await replaceOnDisk("After shortcut", "P208 external update");
    await expect.poll(snapshot, { timeout: 15_000 }).toContain("P208 external update");
    expect(await ready.evaluate(() => new URL(location.href).searchParams.get("session"))).toBe(session);

    await editorCommand({ tool: "presentation.addTextBox", args: { slide: 0, text: "P208 unsaved edit" } });
    expect(await snapshot()).toContain("P208 unsaved edit");
    const external = await replaceOnDisk("P208 external update", "P208 dirty conflict");
    await expect(page.getByText(/Unsaved edits conflict with disk/)).toBeVisible({ timeout: 10_000 });
    expect(await snapshot()).toContain("P208 unsaved edit");
    expect(await snapshot()).not.toContain("P208 dirty conflict");
    expect((await readFile(artifact.path)).equals(external)).toBe(true);
    expect((await bytes(names.control)).equals(control)).toBe(true);
    const recovered = await page.evaluate(async () => {
      const preload = (window as Window & { documents?: {
        listDrafts(): Promise<{ id: string; name: string }[]>;
        restoreDraft(id: string): Promise<string>;
      } }).documents!;
      const [draft] = await preload.listDrafts();
      if (!draft) throw new Error("Kit did not preserve a recovery draft");
      return { path: await preload.restoreDraft(draft.id), name: draft.name };
    });
    expect(recovered.name).toBe(artifact.name);
    expect(ooxml(await readFile(recovered.path), "pptx")).toContain("P208 unsaved edit");
  }, "delivery");
});

const edits = {
  docx: { tool: "word.replaceExact", args: { find: originalText, text: marker } },
  pptx: { tool: "presentation.addTextBox", args: { slide: 0, text: marker } },
  xlsx: { tool: "sheet.setData", args: { row: 0, column: 0, data: [[{ value: marker }]] } },
} satisfies Record<Kind, EditorClientTool>;

for (const kind of Object.keys(kinds) as Kind[]) {
  test(`${kind} editor client tool saves in place and reopens into a fresh Kit session`, async () => {
    await withKit(kind, async ({ page, names, open, close, bytes, tool }) => {
      const before = await bytes(names.target);
      const control = await bytes(names.control);
      expect(ooxml(before, kind)).not.toContain(marker);

      const second = await open(names.control);
      const first = await open(names.target);
      expect(first.session).not.toBe(second.session);
      await expect(second.frame.owner()).toBeAttached();
      expect(await tool(names.target, edits[kind])).toMatchObject({ saved: true });
      const saved = await bytes(names.target);
      expect(ooxml(saved, kind)).toContain(marker);
      expect(saved.equals(before)).toBe(false);
      expect((await bytes(names.control)).equals(control)).toBe(true);

      await close(names.target);
      const reopened = await open(names.target);
      expect(reopened.session).not.toBe(first.session);
      if (kind === "pptx") {
        expect(await tool(names.target, { tool: "presentation.snapshot", args: {} })).toContain(marker);
      } else if (kind === "xlsx") {
        expect(await tool(names.target, { tool: "sheet.snapshot", args: { range: {
          row: 0, column: 0, rowCount: 1, columnCount: 1,
        } } })).toMatchObject({ data: [[{ value: { value: marker } }]] });
      } else {
        await selectWord(page, reopened);
        expect(await tool(names.target, { tool: "word.readSelection", args: {} }))
          .toMatchObject({ text: expect.stringContaining(marker) });
      }
      expect((await bytes(names.control)).equals(control)).toBe(true);
    });
  });
}

test("replacing Word text with itself reports noChanges without saving", async () => {
  await withKit("docx", async ({ page, names, open, bytes, tool }) => {
    const editor = await open(names.target);
    await selectWord(page, editor);
    expect(await tool(names.target, { tool: "word.readSelection", args: {} }))
      .toMatchObject({ text: `${originalText}\r${independentParagraph}` });
    await editor.frame.locator("html").evaluate(root => {
      document.addEventListener("officedex:save-intent", () => { root.dataset.observedSaveIntent = "true"; });
    });
    const before = await bytes(names.target);
    expect(await tool(names.target, { tool: "word.replaceExact", args: { find: originalText, text: originalText } }))
      .toEqual({ applied: 0, noChanges: true });
    expect((await bytes(names.target)).equals(before)).toBe(true);
    expect(await editor.frame.locator("html").getAttribute("data-observed-save-intent")).toBeNull();
  });
});

test("Sheet persists formatted cells, a formula, a chart and an image", async () => {
  await withKit("xlsx", async ({ names, open, close, bytes, tool }) => {
    const control = await bytes(names.control);
    const first = await open(names.target);
    const args = { row: 5, column: 0, data: [[
      { text: "P207 formatted cell", background: "#00ff00" },
      { formula: "=B2+1" },
    ]] };
    expect(await tool(names.target, { tool: "sheet.setData", args })).toMatchObject({ saved: true });
    const chartTitle = "P207 sales chart";
    expect(await tool(names.target, { tool: "sheet.addChart", args: {
      title: chartTitle, range: { row: 0, column: 0, rowCount: 3, columnCount: 2 },
    } })).toMatchObject({ saved: true, result: { chartId: expect.any(String) } });
    const png = await readFile(path.join(root, "apps/shell/src/shell/agent/assets/od-mark/agent-dot.png"));
    expect(await tool(names.target, { tool: "sheet.insertImage", args: {
      row: 8, column: 0, mime: "image/png", dataBase64: png.toString("base64"),
    } })).toMatchObject({ saved: true, result: { reference: expect.any(String) } });

    const archive = unzipSync(await bytes(names.target));
    const worksheet = strFromU8(archive["xl/worksheets/sheet1.xml"]);
    expect(worksheet).toMatch(/<c\b(?=[^>]*\br="A6")[^>]*\bs="\d+"/);
    expect(worksheet).toMatch(/<f(?:\s[^>]*)?>B2\+1<\/f>/);
    expect(strFromU8(archive["xl/styles.xml"])).toMatch(/rgb="(?:FF)?00FF00"/i);
    const entries = Object.entries(archive);
    expect(entries.some(([name, data]) => /^xl\/charts\/chart\d+\.xml$/.test(name) &&
      strFromU8(data).includes(chartTitle))).toBe(true);
    expect(entries.some(([name, data]) => name.startsWith("xl/media/") && Buffer.from(data).equals(png))).toBe(true);

    await close(names.target);
    const reopened = await open(names.target);
    expect(reopened.session).not.toBe(first.session);
    expect(await tool(names.target, { tool: "sheet.snapshot", args: {
      range: { row: 5, column: 0, rowCount: 1, columnCount: 2 },
    } })).toMatchObject({ data: [[
      { value: { value: "P207 formatted cell" }, background: "#00ff00" },
      { formula: expect.stringContaining("B2+1") },
    ]] });
    expect((await bytes(names.control)).equals(control)).toBe(true);
  });
});

type Workspace = Awaited<ReturnType<typeof prepare>>;
type WorkbookSnapshot = {
  activeSheetId: string;
  sheets: { id: string; name: string; rows: string[][]; truncated: boolean }[];
};

function workbook({ tool, names }: Workspace) {
  return (name: WorkbookToolName, args: Record<string, unknown> = {}) =>
    tool(names.target, { tool: name, args });
}

const noWorkbookChanges = { applied: 0, noChanges: true };

// original.xlsx has no cached value for B4. Wait for the actual SUM(B2:B3)
// instead of comparing two snapshots taken at different calculation stages.
async function calculatedNumbers(call: ReturnType<typeof workbook>, limits: { max_rows: number; max_columns: number }) {
  let snapshot: WorkbookSnapshot;
  await expect.poll(async () => {
    snapshot = await call("workbook.snapshot", limits);
    return snapshot.sheets[0]?.rows[3]?.[1];
  }, { timeout: 10_000 }).toBe("35");
  return snapshot!;
}

test("the visible grid survives multi-sheet inspection and a reviewed G10 edit", async () => {
  const fixture = process.env.OFFICEDEX_TEST_GRID_WORKBOOK;
  await withKit("xlsx", async workspace => {
    const { names, open, page } = workspace;
    const call = workbook(workspace);
    const { frame } = await open(names.target);
    if (!fixture) {
      for (const sheet_name of ["Monthly", "Targets"]) await call("workbook.write_managed_sheet", {
        sheet_name, key_column: "Key", headers: ["Key", "Amount"], rows: [[sheet_name, "12"]],
      });
      await frame.getByText("Numbers", { exact: true }).click();
    }
    const gridInk = async () => {
      const box = await frame.locator("canvas").evaluateAll(elements => elements
        .map(canvas => canvas.getBoundingClientRect()).filter(rect => rect.width > 250 && rect.height > 120)
        .sort((a, b) => b.width * b.height - a.width * a.height)[0]?.toJSON());
      if (!box) return 0;
      const origin = await page.locator(`iframe[title="${names.target}"]`).boundingBox();
      const image = await page.screenshot({ clip: { x: origin!.x + box.x + 30, y: origin!.y + box.y + 20,
        width: 220, height: 90 } });
      return page.evaluate(async png => {
        const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob());
        const canvas = document.createElement("canvas");
        canvas.width = bitmap.width; canvas.height = bitmap.height;
        const ctx = canvas.getContext("2d")!;
        ctx.drawImage(bitmap, 0, 0);
        const pixels = ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
        let ink = 0;
        for (let i = 0; i < pixels.length; i += 4) if (Math.min(pixels[i], pixels[i + 1], pixels[i + 2]) < 150) ink++;
        return ink;
      }, image.toString("base64"));
    };
    await expect.poll(gridInk, { message: "grid before snapshot" }).toBeGreaterThan(30);
    const snap: WorkbookSnapshot = await call("workbook.snapshot", { max_rows: 20, max_columns: 12 });
    expect(snap.sheets.map(sheet => sheet.rows[0]?.[0])).toEqual(fixture ?
      ["销售明细", "月度业绩", "人员目标"] : ["Item", "Key", "Key"]);
    await expect.poll(gridInk, { message: "grid after snapshot" }).toBeGreaterThan(30);
    const args = { sheet_id: snap.activeSheetId, start_row: 9, start_column: 6, values: [[200]], review_id: "grid-edit" };
    await call("workbook.review_write", args);
    expect(await call("workbook.write_cells", args)).toMatchObject({ saved: true });
    await expect.poll(gridInk, { message: "grid after save" }).toBeGreaterThan(30);
    await workspace.close(names.target);
    await open(names.target);
    expect(await workspace.tool(names.target, { tool: "sheet.snapshot", args: {
      range: { row: 9, column: 6, rowCount: 1, columnCount: 1 },
    } })).toMatchObject({ data: [[{ value: { value: 200 } }]] });
  }, "assets", fixture);
});

test("a typed workbook edit recalculates the total after closing and reopening", async () => {
  const salesFixture = process.env.OFFICEDEX_TEST_SALES_WORKBOOK;
  await withKit("xlsx", async workspace => {
    const { names, open, close, tool, page } = workspace;
    const call = workbook(workspace);
    const row = salesFixture ? 8 : 1;
    const column = salesFixture ? 6 : 1;
    await open(names.target);
    const { activeSheetId: sheet_id } = await call("workbook.snapshot", { max_rows: 1, max_columns: 1 });
    await expect(page.locator('[data-act="save"]')).toHaveAttribute("data-status", "saved");
    const args = { sheet_id, start_row: row, start_column: column, values: [[20]], review_id: "sales-edit" };
    expect(await call("workbook.review_write", args)).toMatchObject({ cells: 1, target: salesFixture ? "销售明细!G9" : "Numbers!B2" });
    expect(await call("workbook.write_cells", args))
      .toMatchObject({ saved: true, result: { written: 1 } });
    await close(names.target);
    await open(names.target);
    const read = (r: number) => tool(names.target, { tool: "sheet.snapshot", args: {
      range: { row: r, column, rowCount: 1, columnCount: 1 },
    } });
    expect(await read(row)).toMatchObject({ data: [[{ value: { type: "primitive", value: 20 } }]] });
    await expect.poll(() => read(salesFixture ? 23 : 3)).toMatchObject({
      data: [[{ value: { value: salesFixture ? 330 : 40 } }]],
    });
  }, "assets", salesFixture);
});
const imageComplete = "\u5df2\u5b8c\u6210";
const workbookRange = (start_row: number, start_column: number, row_count: number, column_count: number) =>
  ({ start_row, start_column, row_count, column_count });

async function attachWorkbook(name: string, bytes: Buffer) {
  const file = test.info().outputPath(`${name}.xlsx`);
  await writeFile(file, bytes);
  await test.info().attach(name, {
    path: file, contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
}

test("workbook tools target worksheets by name and ID and preserve managed rows by key", async () => {
  await withKit("xlsx", async workspace => {
    const { names, open, close, bytes } = workspace;
    const call = workbook(workspace);
    const control = await bytes(names.control);
    const first = await open(names.target);
    const limits = { max_rows: 4, max_columns: 3 };
    const initial = await calculatedNumbers(call, limits);
    expect(initial.sheets).toHaveLength(1);
    const numbers = initial.sheets[0];
    expect(numbers).toMatchObject({ name: "Numbers", truncated: true, rows: [
      ["Item", "Value", ""], ["One", "15", ""], ["Two", "20", ""], ["Total", "35", ""],
    ] });
    expect(initial.activeSheetId).toBe(numbers.id);
    expect(await call("workbook.read_selection")).toMatchObject({
      sheetId: numbers.id, sheetName: "Numbers", values: [["Item"]],
      range: { row: 0, column: 0, rowCount: 1, columnCount: 1 },
    });
    expect((await bytes(names.target)).equals(control)).toBe(true);

    const managed = { sheet_name: "P207 Managed", key_column: "Key", preserve_columns: ["Notes"] };
    const created = await call("workbook.write_managed_sheet", {
      ...managed, headers: ["Title", "Key", "Notes"],
      rows: [["Old title", "K1", "Initial note"], ["Stale title", "K2", "Stale note"]],
    });
    expect(created).toMatchObject({ saved: true, result: { sheetName: managed.sheet_name, rows: 2 } });
    const sheetId: string = created.result.sheetId;
    expect(sheetId).toBeTruthy();
    expect(sheetId).not.toBe(numbers.id);

    await first.frame.getByText("Numbers", { exact: true }).click();
    expect(await call("workbook.snapshot", { ...limits, sheet_id: sheetId })).toMatchObject({
      activeSheetId: numbers.id, sheets: [{ id: sheetId, name: managed.sheet_name }],
    });
    expect(await call("workbook.read_selection")).toMatchObject({ sheetId: numbers.id });
    const writeById = { sheet_id: sheetId, start_row: 1, start_column: 2, values: [["Local note"]] };
    expect(await call("workbook.write_cells", writeById)).toMatchObject({ saved: true, result: { sheetId, written: 1 } });
    expect(await call("workbook.write_cells", writeById)).toEqual(noWorkbookChanges);
    const refresh = { ...managed, headers: ["Key", "Notes", "Title"],
      rows: [["K1", "Incoming note", "Updated title"]] };
    expect(await call("workbook.write_managed_sheet", refresh)).toMatchObject({
      saved: true, result: { sheetId, rows: 1 },
    });
    expect(await call("workbook.write_managed_sheet", refresh)).toEqual(noWorkbookChanges);
    expect(await call("workbook.write_cells", {
      sheet_name: managed.sheet_name, start_row: 3, start_column: 0, values: [[0, false, null]],
    })).toMatchObject({ saved: true, result: { sheetId, sheetName: managed.sheet_name, written: 2 } });
    await attachWorkbook("managed-sheet-saved", await bytes(names.target));
    const expectedRows = [
      ["Key", "Notes", "Title"], ["K1", "Local note", "Updated title"], ["", "", ""], ["0", "FALSE", ""],
    ];
    const beforeClose: WorkbookSnapshot = await call("workbook.snapshot", { ...limits, sheet_id: sheetId });
    expect(beforeClose.sheets[0].rows).toEqual(expectedRows);

    await close(names.target);
    const reopenedView = await open(names.target);
    expect(reopenedView.session).not.toBe(first.session);
    const reopened: WorkbookSnapshot = await call("workbook.snapshot", limits);
    expect(reopened.sheets).toHaveLength(2);
    await expect.poll(async () => (await call("workbook.snapshot", { ...limits, sheet_id: numbers.id })).sheets[0].rows)
      .toEqual(numbers.rows);
    const reopenedManaged = reopened.sheets.find(sheet => sheet.name === managed.sheet_name);
    expect(reopenedManaged).toBeDefined();
    expect.soft(reopenedManaged?.rows, "Snapshot must read the inactive worksheet after reopening").toEqual(expectedRows);
    await reopenedView.frame.getByText(managed.sheet_name, { exact: true }).click();
    await expect.poll(async () => {
      const selected: WorkbookSnapshot = await call("workbook.snapshot", { ...limits, sheet_id: reopenedManaged!.id });
      return selected.sheets[0].rows;
    }, { timeout: 5_000, message: "Read the persisted worksheet after explicit UI activation" }).toEqual(expectedRows);
    expect((await bytes(names.control)).equals(control)).toBe(true);
  });
});

test("workbook format_cells preserves text, numbers and formulas after reopening", async () => {
  await withKit("xlsx", async workspace => {
    const { names, open, close, bytes, tool } = workspace;
    const call = workbook(workspace);
    const first = await open(names.target);
    const control = await bytes(names.control);
    const limits = { max_rows: 4, max_columns: 2 };
    const original = await calculatedNumbers(call, limits);
    const args = { sheet_name: "Numbers", ranges: [workbookRange(0, 0, 1, 1), workbookRange(1, 1, 3, 1)],
      style: { background: "#00ff00" } };
    expect(await call("workbook.format_cells", args)).toMatchObject({
      saved: true, result: { sheetName: "Numbers", formatted: 4 },
    });
    const formatted = unzipSync(await bytes(names.target));
    expect(strFromU8(formatted["xl/styles.xml"])).toMatch(/rgb="(?:FF)?00FF00"/i);
    expect(strFromU8(formatted["xl/worksheets/sheet1.xml"])).toContain("SUM(B2:B3)");
    await close(names.target);
    expect((await open(names.target)).session).not.toBe(first.session);
    const reopened = await calculatedNumbers(call, limits);
    expect(reopened.sheets[0].rows).toEqual(original.sheets[0].rows);
    expect(await tool(names.target, { tool: "sheet.snapshot", args: {
      range: { row: 0, column: 0, rowCount: 4, columnCount: 2 },
    } })).toMatchObject({ data: [
      [{ background: "#00ff00", value: { value: "Item" } }, {}],
      [{}, { background: "#00ff00", value: { value: 15 } }],
      [{}, { background: "#00ff00", value: { value: 20 } }],
      [{}, { background: "#00ff00", formula: expect.stringContaining("SUM(B2:B3)") }],
    ] });
    expect((await bytes(names.control)).equals(control)).toBe(true);
  });
});

test("workbook catalog cleanup and verified status preserve source columns and sparse rows", async () => {
  await withKit("xlsx", async workspace => {
    const { names, open, close, bytes } = workspace;
    const call = workbook(workspace);
    const first = await open(names.target);
    const control = await bytes(names.control);
    const limits = { max_rows: 4, max_columns: 10 };
    const initial = await calculatedNumbers(call, limits);
    const { id, name } = initial.sheets[0];
    expect(await call("workbook.write_cells", {
      sheet_id: id, start_row: 1, start_column: 3, values: [["Keep this cell"]],
    })).toMatchObject({ saved: true });
    const batch = { sheetId: id, sheetName: name, headerRowIndex: 0, existingColumnCount: 2,
      resultColumns: { status: 2, issues: 4, cleanup: 5, handle: 6, sku: 7, title: 8, price: 9 },
      rows: [{ rowIndex: 1, status: "Ready",
        findings: [{ severity: "warn", message: "Missing image" }],
        cleanupActions: [{ safety: "safe", message: "Trim title", before: " Item ", after: "Item" }],
        values: { handle: "item-one", sku: "001", title: "Item", price: "20.00" } }],
    };
    expect(await call("workbook.catalog_cleanup.apply", { batch })).toMatchObject({
      saved: true, result: { sheetId: id, applied: true },
    });
    expect(await call("workbook.catalog_cleanup.apply", { batch })).toEqual(noWorkbookChanges);
    const status = { batch: { sheetId: id, sheetName: name, statusColumn: 2 }, row_index: 1, status: "Reviewed" };
    expect(await call("workbook.set_status", status)).toMatchObject({
      saved: true, result: { sheetId: id, updated: true, status: "Reviewed" },
    });
    expect(await call("workbook.set_status", status)).toEqual(noWorkbookChanges);
    await attachWorkbook("catalog-saved", await bytes(names.target));
    await close(names.target);
    expect((await open(names.target)).session).not.toBe(first.session);
    const reopened = await calculatedNumbers(call, limits);
    expect(reopened.sheets[0].rows).toEqual([
      ["Item", "Value", "OfficeDex Status", "", "OfficeDex Findings", "OfficeDex Cleanup",
        "Shopify URL Handle", "Clean SKU", "Clean Title", "Clean Price"],
      ["One", "15", "Reviewed", "Keep this cell", "[WARN] Missing image",
        "[SAFE] Trim title: \u201c Item \u201d \u2192 \u201cItem\u201d", "item-one", "001", "Item", "20.00"],
      initial.sheets[0].rows[2], initial.sheets[0].rows[3],
    ]);
    expect((await bytes(names.control)).equals(control)).toBe(true);
  });
});

test("workbook stage_media and insert_image save separate cell images and their statuses", async () => {
  await withKit("xlsx", async workspace => {
    const { names, open, close, bytes } = workspace;
    const call = workbook(workspace);
    const first = await open(names.target);
    const control = await bytes(names.control);
    const limits = { max_rows: 4, max_columns: 4 };
    const initial: WorkbookSnapshot = await call("workbook.snapshot", limits);
    const { id, name } = initial.sheets[0];
    const staged = await readFile(path.join(root, "apps/shell/src/shell/agent/assets/od-mark/agent-dot.png"));
    const inserted = await readFile(path.join(root, "apps/shell/public/officedex-logo.png"));
    expect(await call("workbook.stage_media", {
      sheet_name: name, row: 1, column: 2, status_column: 3, mime: "image/png", data_base64: staged.toString("base64"),
    })).toMatchObject({ saved: true, result: { sheetId: id, row: 1, column: 2, inserted: true, reference: expect.any(String) } });
    expect(await call("workbook.insert_image", {
      batch: { sheetId: id, sheetName: name, outputColumn: 2, statusColumn: 3 },
      row_index: 2, mime: "image/png", data_base64: inserted.toString("base64"),
    })).toMatchObject({ saved: true, result: { sheetId: id, row: 2, column: 2, inserted: true, reference: expect.any(String) } });
    const media = Object.entries(unzipSync(await bytes(names.target)))
      .filter(([part]) => part.startsWith("xl/media/")).map(([, data]) => Buffer.from(data));
    expect(media.some(data => data.equals(staged))).toBe(true);
    expect(media.some(data => data.equals(inserted))).toBe(true);
    await close(names.target);
    expect((await open(names.target)).session).not.toBe(first.session);
    const reopened: WorkbookSnapshot = await call("workbook.snapshot", limits);
    expect(reopened.sheets[0].rows[1].slice(0, 2)).toEqual(["One", "15"]);
    expect(reopened.sheets[0].rows[2].slice(0, 2)).toEqual(["Two", "20"]);
    expect(reopened.sheets[0].rows[1][3]).toBe(imageComplete);
    expect(reopened.sheets[0].rows[2][3]).toBe(imageComplete);
    expect((await bytes(names.control)).equals(control)).toBe(true);
  });
});

test("workbook add_chart saves the requested type and workbook.save persists a pending editor edit", async () => {
  await withKit("xlsx", async workspace => {
    const { page, names, open, close, bytes } = workspace;
    const call = workbook(workspace);
    const first = await open(names.target);
    const control = await bytes(names.control);
    const title = "P207 line chart";
    expect(await call("workbook.add_chart", {
      sheet_name: "Numbers", range: workbookRange(0, 0, 3, 2), chart_type: "line",
      title, width: 400, height: 240, first_as: "categoryLabel", orientation: "vertical", legend_visible: false,
    })).toMatchObject({ saved: true, result: { sheetName: "Numbers", chartType: "line", chartId: expect.any(String) } });
    const savedChart = await bytes(names.target);
    const parts = Object.entries(unzipSync(savedChart));
    const chart = parts.find(([part]) => /^xl\/charts\/chart\d+\.xml$/.test(part));
    expect(chart && strFromU8(chart[1])).toContain(title);
    expect(chart && strFromU8(chart[1])).toMatch(/<(?:\w+:)?lineChart\b/);

    // Reopen before staging a pending edit through the real editor port.
    await close(names.target);
    const editView = await open(names.target);
    expect(editView.session).not.toBe(first.session);
    const manualEdit = "P207 manual cell";
    const pendingEdit = await page.evaluate(({ session, text }) => {
      const desktop = (window as Window & { documents?: {
        editor: { command(id: string, command: object): Promise<unknown> };
      } }).documents;
      if (!desktop) throw new Error("Desktop preload did not initialize");
      return desktop.editor.command(session, {
        id: crypto.randomUUID(), method: "agent.exec", callId: crypto.randomUUID(),
        tool: "sheet.setData", args: { row: 0, column: 2, data: [[{ text }]] },
      });
    }, { session: editView.session, text: manualEdit });
    expect(pendingEdit).toMatchObject({ noChanges: false });
    const limits = { max_rows: 4, max_columns: 3 };
    await expect.poll(async () => {
      const pending: WorkbookSnapshot = await call("workbook.snapshot", limits);
      return pending.sheets[0].rows.flat();
    }, { timeout: 8_000 }).toContain(manualEdit);
    expect((await bytes(names.target)).equals(savedChart)).toBe(true);
    expect(await call("workbook.save")).toEqual({ saved: true });
    expect(ooxml(await bytes(names.target), "xlsx")).toContain(manualEdit);
    await close(names.target);
    expect((await open(names.target)).session).not.toBe(editView.session);
    const reopened: WorkbookSnapshot = await call("workbook.snapshot", limits);
    expect(reopened.sheets[0].rows.flat()).toContain(manualEdit);
    expect(Object.entries(unzipSync(await bytes(names.target))).some(([part, data]) =>
      part.startsWith("xl/charts/") && strFromU8(data).includes(title))).toBe(true);
    expect((await bytes(names.control)).equals(control)).toBe(true);
  });
});

async function approveLocalEdit(page: Page, file: string, prompt: string, assertBeforeApproval: () => Promise<void>) {
  const composer = page.getByLabel("Message Dex about this document");
  if (!await composer.isVisible()) await page.locator('button.dx-dex[data-act="dex"]').click();
  await selectApprovalMode(page, "Ask for approval");
  await composer.fill(prompt);
  await page.getByTitle("Send message").click();
  const gate = page.locator('.dx-dex-composer-wrap [data-approval="editApproval"]');
  await expect(gate).toContainText(`Apply this edit to ${file}?`, { timeout: 15_000 });
  await assertBeforeApproval();
  await gate.getByRole("button", { name: "Apply", exact: true }).click();
}

async function openLocalReview(page: Page) {
  const review = page.locator("[data-act=document-review-toggle]");
  if (!await page.locator(".dx-dex-panel").isVisible()) await page.locator('button.dx-dex[data-act="dex"]').click();
  await expect(review).toBeAttached({ timeout: 10_000 });
  if (!await review.isVisible()) await page.locator('button.dx-dex[data-act="dex"]').click();
  await review.click();
}

test("the Local Word composer approves and saves a normal Host turn with a deterministic model", async () => {
  await withKit("docx", async ({ page, names, openLocal, bytes }) => {
    const before = await bytes(names.target);
    const control = await bytes(names.control);
    await openLocal(names.target);
    await page.locator('button.dx-dex[data-act="dex"]').click();
    await approveLocalEdit(page, names.target, "Replace the opening sentence.", async () => {
      expect((await bytes(names.target)).equals(before)).toBe(true);
    });
    await expect.poll(async () => ooxml(await bytes(names.target), "docx"), { timeout: 20_000 }).toContain(marker);
    await expect(page.locator(".dx-dex-log")).toContainText("Finished the test edit.", { timeout: 15_000 });
    expect((await bytes(names.control)).equals(control)).toBe(true);
  }, "local");
});

test("the Local PowerPoint composer approves a script and undo with a deterministic model", async () => {
  await withKit("pptx", async ({ page, names, openLocal, bytes }) => {
    const before = await bytes(names.target);
    const control = await bytes(names.control);
    expect(ooxml(before, "pptx")).toContain("After shortcut");
    expect(ooxml(before, "pptx")).not.toContain(marker);
    await openLocal(names.target);
    await page.locator('button.dx-dex[data-act="dex"]').click();
    await approveLocalEdit(page, names.target, "Add a slide annotation.", async () => {
      expect((await bytes(names.target)).equals(before)).toBe(true);
    });
    await expect.poll(async () => ooxml(await bytes(names.target), "pptx"), { timeout: 20_000 }).toContain(marker);
    const log = page.locator(".dx-dex-log");
    await expect(log.getByText("Finished the test edit.", { exact: true })).toHaveCount(1, { timeout: 15_000 });

    const edited = await bytes(names.target);
    await approveLocalEdit(page, names.target, "Undo the slide annotation.", async () => {
      expect((await bytes(names.target)).equals(edited)).toBe(true);
    });
    await expect.poll(async () => ooxml(await bytes(names.target), "pptx"), { timeout: 20_000 }).not.toContain(marker);
    await expect(log.getByText("Finished the test edit.", { exact: true })).toHaveCount(2, { timeout: 15_000 });
    const restored = ooxml(await bytes(names.target), "pptx");
    expect(restored).toContain("After shortcut");
    expect(restored).toContain("Shortcut save body.");
    expect((await bytes(names.control)).equals(control)).toBe(true);
  }, "local");
});

test("the Local PowerPoint composer inspects and updates an existing title by ID after approval", async () => {
  await withKit("pptx", async ({ page, names, openLocal, bytes, close, editorCommand }) => {
    const before = await bytes(names.target);
    const control = await bytes(names.control);
    const originalXml = ooxml(before, "pptx");
    const originalTitleId = originalXml.match(/<p:cNvPr id="(\d+)" name="Title 1"/)?.[1];
    expect(originalTitleId).toBeTruthy();
    await openLocal(names.target);
    await page.locator('button.dx-dex[data-act="dex"]').click();
    await approveLocalEdit(page, names.target, "Update the existing slide title.", async () => {
      const gate = page.locator('.dx-dex-composer-wrap [data-approval="editApproval"]');
      await expect(gate).toContainText("After shortcut");
      await expect(gate).toContainText("P207 updated existing title");
      expect((await bytes(names.target)).equals(before)).toBe(true);
    });
    await expect.poll(async () => ooxml(await bytes(names.target), "pptx"), { timeout: 20_000 })
      .toContain("P207 updated existing title");
    const xml = ooxml(await bytes(names.target), "pptx");
    expect(xml).toContain(`<p:cNvPr id="${originalTitleId}" name="Title 1"`);
    expect(xml).toContain("Shortcut save body.");
    expect(xml).not.toContain("After shortcut");
    expect(xml.match(/<p:sp>/g)).toHaveLength(originalXml.match(/<p:sp>/g)?.length ?? 0);
    await expect(page.locator(".dx-dex-log")).toContainText("Finished the test edit.", { timeout: 15_000 });
    await openLocalReview(page);
    const item = page.getByRole("region", { name: "Slide 4 · Title 1" });
    await expect(item).toContainText("P207 updated existing title");
    // A saved ZIP can precede the refreshed Kit view. Check the live fourth
    // slide as well, then wait for the asynchronous locate action to settle.
    const inspect = () => editorCommand(names.target, { tool: "presentation.inspect", args: {} }) as Promise<{
      slides: Array<{ id: string; shapes: Array<{ id: string; text: string }> }>;
      selectedSlideIds: string[];
      selectedShapes: Array<{ id: string }>;
    }>;
    await expect.poll(async () => (await inspect()).slides[3]?.shapes.map(shape => shape.text))
      .toContain("P207 updated existing title");
    const locate = item.getByRole("button", { name: "Locate in document" });
    await locate.click();
    await expect(locate).toBeEnabled();
    await expect(item.getByRole("alert")).toHaveCount(0);
    await expect.poll(async () => {
      const { slides, selectedSlideIds, selectedShapes } = await inspect();
      const title = slides[3].shapes.find(shape => shape.text === "P207 updated existing title");
      return selectedSlideIds.includes(slides[3].id) && selectedShapes.some(shape => shape.id === title?.id);
    }).toBe(true);
    await item.getByRole("button", { name: "Revert" }).click();
    await expect(item).toContainText("Reverted", { timeout: 8000 });
    const restored = await bytes(names.target);
    expect(ooxml(restored, "pptx")).toContain("After shortcut");
    expect(ooxml(restored, "pptx")).toContain("Shortcut save body.");
    const editedParts = unzipSync(await bytes(names.target));
    const chartParts = Object.keys(editedParts).filter(name => /^ppt\/charts\/chart\d+\.xml$/.test(name));
    expect(chartParts).toHaveLength(1);
    expect(strFromU8(editedParts[chartParts[0]])).toContain("Revenue");
    await item.getByRole("button", { name: "Undo decision" }).click();
    await expect(item.getByRole("button", { name: "Accept" })).toBeEnabled();
    expect(ooxml(await bytes(names.target), "pptx")).toContain("P207 updated existing title");
    await item.getByRole("button", { name: "Revert" }).click();
    await expect(item).toContainText("Reverted", { timeout: 8000 });
    await close(names.target);
    await openLocal(names.target);
    const reopened = await editorCommand(names.target, { tool: "presentation.inspect", args: {} }) as {
      slides: Array<{ shapes: Array<{ text: string; type: string }> }>;
    };
    expect(reopened.slides[3].shapes).toEqual(expect.arrayContaining([
      expect.objectContaining({ text: "After shortcut" }),
      expect.objectContaining({ type: expect.stringMatching(/chart/i) }),
    ]));
    expect((await bytes(names.control)).equals(control)).toBe(true);
  }, "local", "review-chart.pptx");
});

test("Word review restores one paragraph and preserves a separately saved paragraph", async () => {
  await withKit("docx", async ({ page, names, openLocal, bytes, editorCommand, close }) => {
    const old = await openLocal(names.target);
    await page.locator('button.dx-dex[data-act="dex"]').click();
    await approveLocalEdit(page, names.target, "Replace the opening sentence.", async () => {});
    const panel = page.locator(".dx-dex-panel");
    await expect(panel.locator(".dx-dex-log")).toContainText("Finished the test edit.");
    const review = panel.locator("[data-act=document-review-toggle]");
    await expect(review).toBeVisible();
    await review.click();
    const item = panel.getByRole("region", { name: "Paragraph 1" });
    await expect(item).toContainText(marker);
    await item.getByRole("button", { name: "Locate in document" }).click();
    await expect.poll(() => editorCommand(names.target, { tool: "word.readSelection", args: {} }))
      .toMatchObject({ text: marker });
    await item.getByRole("button", { name: "Comment", exact: true }).click();
    await item.getByRole("textbox", { name: "Comment" }).fill("Keep the author's wording.");
    await item.getByRole("button", { name: "Post comment" }).click();
    await expect(item).toContainText("Keep the author's wording.");

    await expect(editorCommand(names.target, { tool: "word.replaceExact", args: {
      find: independentParagraph, text: "Manually saved second paragraph.",
    } }, true)).resolves.toMatchObject({ saved: true });
    await item.getByRole("button", { name: "Revert" }).click();
    await expect(item).toContainText("Reverted");
    const xml = ooxml(await bytes(names.target), "docx");
    expect(xml).toContain(originalText);
    expect(xml).toContain("Manually saved second paragraph.");
    await expect.poll(() => editorCommand(names.target, { tool: "word.readSelection", args: {} }).catch(() => null))
      .toMatchObject({ text: expect.any(String) });
    await close(names.target);
    const reopened = await openLocal(names.target);
    expect(reopened.session).not.toBe(old.session);
    const context = await editorCommand(names.target, { tool: "word.readContext", args: {} }) as { text: string };
    expect(context.text).toContain(originalText);
    expect(context.text).toContain("Manually saved second paragraph.");
  }, "local");
});

test("a saved document opens in a read-only preview window without moving the conversation", async () => {
  await withKit("docx", async ({ app, page, names, open }) => {
    const source = await open(names.target);
    const assets = page.locator('[data-act="toggle-assets"]');
    if (await assets.getAttribute("aria-pressed") === "true") await assets.click();
    const composer = page.locator("#dx-conversation [data-draft]");
    await composer.fill("Unsent follow-up while I preview this document.");
    const previewPromise = app.waitForEvent("window");
    await page.getByRole("button", { name: "Open saved preview in new window" }).click();
    const preview = await previewPromise;
    await preview.waitForURL(`${shellOrigin}/document-preview`);
    await expect(preview.getByRole("tab", { name: names.target })).toHaveCount(1);
    await expect(preview.frameLocator(`iframe[title="${names.target}"]`).locator('html[data-ready="document"]')).toBeAttached();
    expect(await preview.evaluate(() => {
      const api = (window as Window & { documents?: { connection?: unknown; editor?: unknown } }).documents;
      return [typeof api?.connection, typeof api?.editor];
    })).toEqual(["undefined", "undefined"]);
    await preview.close();
    await expect(source.frame.owner()).toBeVisible();
    await expect(page.locator("#dx-conversation")).toBeVisible();
    await expect(composer).toHaveText("Unsent follow-up while I preview this document.");
  });
});

test("the local Sheet assistant persists a formatted regional average row", async () => {
  await withKit("xlsx", async ({ page, names, openLocal, close, bytes, editorCommand }) => {
    const control = await bytes(names.control);
    await openLocal(names.target);
    await editorCommand(names.target, { tool: "sheet.setData", args: {
      row: 4, column: 1, data: Array.from({ length: 7 }, (_, i) =>
        [{ value: (i + 1) * 100 }, { value: (i + 1) / 16 }, { value: i + 1 }]),
    } }, true);
    const composer = page.getByLabel("Message Dex about this document");
    if (!await composer.isVisible()) await page.locator('button.dx-dex[data-act="dex"]').click();
    await expect(page.getByRole("button", { name: "Approve for me" })).toBeVisible();
    await composer.fill("Add a regional average row.");
    await page.getByTitle("Send message").click();
    await expectStageEdge(page);
    await page.screenshot({ path: test.info().outputPath("sheet-editor-edge.png") });
    await expect(page.locator(".dx-dex-log")).toContainText("Finished the test edit.");
    await expect.poll(async () => ooxml(await bytes(names.target), "xlsx")).toContain("AVERAGE(D5:D11)");
    await close(names.target);
    await openLocal(names.target);
    await expect.poll(() => editorCommand(names.target, { tool: "sheet.snapshot", args: { range: {
      row: 12, column: 0, rowCount: 1, columnCount: 4,
    } } }), { timeout: 10_000 }).toMatchObject({ data: [[
      { text: "Average", borderTop: ["#DCE4F2", 1] },
      { formula: expect.stringContaining("AVERAGE(B5:B11)"), text: "$400.00" },
      { formula: expect.stringContaining("AVERAGE(C5:C11)"), text: "25.0%" },
      { formula: expect.stringContaining("AVERAGE(D5:D11)"), text: "4.0" },
    ]] });
    expect(await bytes(names.control)).toEqual(control);
  }, "local");
});

test("Excel review reverts one formula, preserves adjacent cells, and resolves a conflicting edit", async () => {
  await withKit("xlsx", async ({ app, page, names, openLocal, bytes, editorCommand, close }) => {
    await openLocal(names.target);
    await editorCommand(names.target, { tool: "sheet.setData", args: {
      row: 1, column: 0, data: [[{ value: 6 }, { formula: "=A2*2" }, { formula: "=B2+1" }, { value: "Keep me" }]],
    } }, true);
    expect(ooxml(await bytes(names.target), "xlsx")).toContain("A2*2");
    await approveLocalEdit(page, names.target, "Update the formulas in B2 and C2.", async () => {});
    await expect.poll(async () => ooxml(await bytes(names.target), "xlsx"), { timeout: 15_000 }).toContain("A2*3");
    await expect(page.locator(".dx-dex-log")).toContainText("Finished the test edit.");
    await page.locator("#dx-sidebar").getByRole("button", { name: /^target\.xlsx(?:\s|$)/ }).click();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(800, 680));
    await expect.poll(() => page.evaluate(() => innerWidth)).toBeLessThanOrEqual(800);
    const conversation = page.locator("#dx-conversation");
    if (!(await page.locator("#dx-workspace").evaluate(el => el.classList.contains("dx-workspace-closed")))) {
      const focusButton = page.locator('[data-act="toggle-focus"]').first();
      await focusButton.click();
      await focusButton.click();
    }
    await expect(conversation).toBeVisible();
    const review = conversation.locator("[data-act=document-review-toggle]");
    await review.focus();
    await expect(review).toBeFocused({ timeout: 5000 });
    await page.keyboard.press("Enter");
    const b2 = conversation.getByRole("region", { name: /!B2$/ });
    const c2 = conversation.getByRole("region", { name: /!C2$/ });
    await expect(b2).toContainText("=A2*3");
    expect(await b2.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1060, 760));
    await b2.getByRole("button", { name: "Locate in document" }).click();
    await expect(b2.getByRole("alert")).toHaveCount(0);
    await b2.getByRole("button", { name: "Revert" }).click();
    await expect(b2).toContainText("Reverted", { timeout: 8000 });
    let xml = ooxml(await bytes(names.target), "xlsx");
    expect(xml).toContain("A2*2");
    expect(xml).toContain("B2+5");
    expect(xml).toContain("Keep me");
    await editorCommand(names.target, { tool: "sheet.setData", args: {
      row: 1, column: 2, data: [[{ formula: "=B2+99" }]],
    } }, true);
    await c2.getByRole("button", { name: "Revert" }).click();
    await expect(c2.getByRole("alert")).toContainText("This location has changed");
    await expect(c2).toContainText("=B2+99");
    await c2.getByRole("button", { name: "Apply suggestion" }).click();
    await expect(c2).toContainText("Accepted", { timeout: 8000 });
    expect(ooxml(await bytes(names.target), "xlsx")).toContain("B2+5");
    await c2.getByRole("button", { name: "Undo decision" }).click();
    await expect(c2.getByRole("button", { name: "Accept", exact: true })).toBeEnabled();
    expect(ooxml(await bytes(names.target), "xlsx")).toContain("B2+99");
    await c2.getByRole("button", { name: "Revert" }).click();
    await expect(c2.getByRole("alert")).toContainText("This location has changed");
    await c2.getByRole("button", { name: "Keep current version" }).click();
    await expect(c2).toContainText("Current version kept");
    await close(names.target);
    await openLocal(names.target);
    const reopened = await editorCommand(names.target, { tool: "sheet.snapshot", args: { range: {
      row: 1, column: 1, rowCount: 1, columnCount: 3,
    } } });
    expect(JSON.stringify(reopened)).toContain("Keep me");
    xml = ooxml(await bytes(names.target), "xlsx");
    expect(xml).toContain("A2*2");
    expect(xml).toContain("B2+99");
  }, "local");
});
