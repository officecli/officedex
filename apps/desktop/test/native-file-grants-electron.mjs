import assert from "node:assert/strict";
import { lstat, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron } from "playwright";

const entry = fileURLToPath(new URL("../main.mjs", import.meta.url));
const root = await mkdtemp(join(tmpdir(), "officedex-v2-dev-native-files-"));
let app;
try {
  const parent = await realpath(root);
  const data = join(parent, "data");
  const paths = Object.fromEntries(["cold", "os", "menu", "second", "picker", "drop", "link"].map(name =>
    [name, join(parent, `${name}.docx`)]));
  await mkdir(data);
  for (const file of Object.values(paths)) await writeFile(file, `Test file ${basename(file)}`);
  const env = { ...process.env, OFFICEDEX_DESKTOP_PROBE: "0", OFFICEDEX_TEST_TABS: "0",
    OFFICEDEX_DEV_USER_DATA_DIR: data, OFFICEDEX_DEV_OFFICECLI_HOME: join(parent, "officecli") };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.OFFICEDEX_DEV_HOST_ENTRY;
  app = await electron.launch({ executablePath: env.OFFICEDEX_ELECTRON_BINARY, args: [entry, paths.cold], env, timeout: 15_000 });
  const page = await app.firstWindow();
  page.setDefaultTimeout(8_000);
  await page.waitForFunction(() => typeof window.documents?.connection === "function", undefined, { timeout: 8_000 });
  const runtime = await app.evaluate(() => process.versions.electron);
  const { origin, token } = await page.evaluate(() => window.documents.connection());
  const request = (method, resource, body) => fetch(origin + resource, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body && { "Content-Type": "application/json" }) },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(8_000),
  });
  const importFile = async file => {
    const response = await request("POST", "/v1/files/import-dropped", { path: file });
    assert.equal(response.status, 200);
    return response.json();
  };
  const take = () => page.evaluate(() => window.documents.takeOpenFiles());
  async function openedFiles(expected) {
    // The running Shell may have already drained the queue and submitted its imports.
    const pending = await take();
    assert.ok(pending.every(file => expected.includes(file)));
    for (const file of pending) await importFile(file);
    await page.waitForFunction(async expected => {
      const { origin, token } = await window.documents.connection();
      const response = await fetch(`${origin}/v1/files`, { headers: { Authorization: `Bearer ${token}` } });
      if (!response.ok) return false;
      const paths = new Set((await response.json()).map(file => file.path));
      return expected.every(file => paths.has(file));
    }, expected);
    const response = await request("GET", "/v1/files");
    assert.equal(response.status, 200);
    return response.json();
  }

  assert.equal((await request("POST", "/v1/files/import-dropped", { path: paths.drop })).status, 403);
  const cold = (await openedFiles([paths.cold])).find(file => file.path === paths.cold);
  assert.equal(cold.path, paths.cold);
  assert.deepEqual(await take(), []);

  await app.evaluate(({ app }, path) => app.emit("open-file", { preventDefault() {} }, path), paths.os);
  await openedFiles([paths.os]);

  const openMenu = async files => app.evaluate(({ dialog, Menu }, filePaths) => {
    dialog.showOpenDialog = async (_window, options) => {
      if (!options.properties.includes("multiSelections")) throw new Error("Expected the menu's multi-file picker");
      return { canceled: false, filePaths };
    };
    return Menu.getApplicationMenu().items.find(item => item.label === "File").submenu.items
      .find(item => item.accelerator === "CmdOrCtrl+O").click();
  }, files);
  await openMenu([paths.menu, paths.second]);
  await openedFiles([paths.menu, paths.second]);

  await app.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = async (_window, options) => {
      if (options.properties.includes("multiSelections")) throw new Error("Expected the Host's single-file picker");
      return { canceled: false, filePaths: [file] };
    };
  }, paths.picker);
  const picked = await request("POST", "/v1/files/open-disk");
  assert.equal(picked.status, 200);
  assert.equal((await picked.json()).path, paths.picker);
  await app.evaluate(({ dialog }) => { dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] }); });
  assert.equal(await (await request("POST", "/v1/files/open-disk")).json(), null);

  const pptx = join(parent, "template.pptx");
  const pngFile = join(parent, "reference.png");
  const gifFile = join(parent, "animation.gif");
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aH1sAAAAASUVORK5CYII=", "base64");
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
  await Promise.all([writeFile(pptx, "template"), writeFile(pngFile, png), writeFile(gifFile, gif)]);
  const choose = (files, extension, multiple) => app.evaluate(({ dialog }, selection) => {
    dialog.showOpenDialog = async (_window, options) => {
      if (!options.filters[0].extensions.includes(selection.extension) ||
          options.properties.includes("multiSelections") !== selection.multiple) throw new Error("Unexpected asset filter");
      return { canceled: false, filePaths: selection.files };
    };
  }, { files, extension, multiple });
  const pick = kind => page.evaluate(kind => window.documents.pickAssets(kind), kind);
  const pickTemplate = () => page.evaluate(() => window.documents.pickTemplateSource());
  const grantTemplate = id => page.evaluate(id => window.documents.grantTemplateSource(id), id);
  const importTemplate = source => request("POST", "/v1/pptx-templates", {
    sourcePath: source.path, sourceGrant: source.sourceGrant,
  });
  await assert.rejects(grantTemplate(pptx), /Choose the template source/);
  assert.equal(await pickTemplate(), null);
  await choose([pptx], "pptx", false);
  const first = await pickTemplate();
  assert.equal(first.fileName, "template.pptx");
  const firstGrant = await grantTemplate(first.selectionId);
  assert.equal(firstGrant.path, pptx);
  assert.equal((await request("POST", "/v1/files/import-dropped", { path: pptx })).status, 403);
  const before = await lstat(pptx, { bigint: true });
  await writeFile(pptx, "modified");
  const after = await lstat(pptx, { bigint: true });
  assert.equal(after.ino, before.ino);
  assert.equal(after.size, before.size);
  const second = await pickTemplate();
  assert.notEqual(second.selectionId, first.selectionId);
  await assert.rejects(grantTemplate(first.selectionId), /Choose the changed template source again/);
  assert.equal((await importTemplate(firstGrant)).status, 409);
  assert.equal((await importTemplate(firstGrant)).status, 403);
  const secondGrant = await grantTemplate(second.selectionId);
  assert.equal(secondGrant.path, pptx);
  assert.notEqual((await grantTemplate(second.selectionId)).sourceGrant, secondGrant.sourceGrant);

  await choose([pngFile], "webp", true);
  const [reference] = await pick("references");
  assert.equal(basename(reference), "reference.png");
  const readReference = file => page.evaluate(async file => {
    const { bytes, type } = await window.documents.readImageReference(file);
    return { bytes: Array.from(bytes), type };
  }, file);
  assert.deepEqual(await readReference(reference), { bytes: [...png], type: "image/png" });
  await assert.rejects(readReference(pngFile), /outside Desktop storage/);
  const referenceRoot = dirname(dirname(reference));
  for (const id of ["a".repeat(36), "00000000-0000-0000-0000-000000000000"]) {
    const directory = join(referenceRoot, id);
    const nonReference = join(directory, "reference.png");
    await mkdir(directory);
    await writeFile(nonReference, png);
    await assert.rejects(readReference(nonReference), /outside Desktop storage/);
  }
  const pasted = await page.evaluate(bytes =>
    window.documents.importImageReference(Uint8Array.from(bytes), "png"), [...png]);
  assert.deepEqual(await readReference(pasted), { bytes: [...png], type: "image/png" });
  await assert.rejects(page.evaluate(() => window.documents.importImageReference(Uint8Array.of(1), "png")), /Unsupported image/);

  await choose([gifFile, pngFile], "gif", true);
  assert.deepEqual(await pick("attachments"), [gifFile, pngFile]);
  const animation = await importFile(gifFile);
  assert.equal(animation.type, "image");
  assert.deepEqual(await page.evaluate(async id => {
    const { bytes, type } = await window.documents.readImage(id);
    return { bytes: Array.from(bytes), type };
  }, animation.id), { bytes: [...gif], type: "image/gif" });
  const gifCopy = join(parent, "animation-copy.gif");
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath });
  }, gifCopy);
  assert.equal(await page.evaluate(id => window.documents.copyFile(id), animation.id), gifCopy);
  assert.equal((await importFile(gifCopy)).type, "image");
  assert.deepEqual(await readFile(gifCopy), gif);

  const copied = join(parent, "exported-copy.docx");
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath });
  }, copied);
  assert.equal(await page.evaluate(id => window.documents.copyFile(id), cold.id), copied);
  assert.deepEqual(await readFile(copied), await readFile(paths.cold));
  assert.equal((await importFile(copied)).path, copied);

  const untrusted = await page.evaluate(path => [
    window.documents.droppedPath(path),
    window.documents.droppedPath({ path }),
    window.documents.droppedPath(new File(["fake"], "drop.docx")),
  ], paths.drop);
  assert.deepEqual(untrusted, ["", "", ""]);
  assert.equal((await request("POST", "/v1/files/import-dropped", { path: paths.drop })).status, 403);
  await page.evaluate(() => {
    const input = document.createElement("input");
    input.id = "native-file-grants-test";
    input.type = "file";
    document.body.append(input);
  });
  const input = page.locator("#native-file-grants-test");
  await input.setInputFiles(paths.drop);
  const dropped = await input.evaluate(element => window.documents.droppedPath(element.files[0]));
  assert.equal(dropped, paths.drop);
  assert.equal((await importFile(dropped)).path, paths.drop);
  assert.equal((await request("POST", "/v1/files/import-dropped", { path: paths.drop })).status, 403);

  const openUrl = (file, response) => app.evaluate(({ app, dialog }, { file, response }) => {
    dialog.showMessageBox = async () => ({ response });
    const url = new URL("officedex://open");
    url.searchParams.set("path", file);
    app.emit("open-url", { preventDefault() {} }, url.href);
  }, { file, response });
  await openUrl(paths.link, 0);
  assert.deepEqual(await take(), []);
  assert.equal((await request("POST", "/v1/files/import-dropped", { path: paths.link })).status, 403);
  await openUrl(paths.link, 1);
  await openedFiles([paths.link]);
  console.log(`Electron ${runtime}, production Host and temporary userData: native open, asset pickers, template grant renewal, image references, GIF read/copy and file grants passed.`);
} finally {
  try { await app?.close(); }
  finally { await rm(root, { recursive: true, force: true }); }
}
