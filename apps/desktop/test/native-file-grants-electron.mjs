import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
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

  assert.equal((await request("POST", "/v1/files/import-dropped", { path: paths.drop })).status, 403);
  assert.deepEqual(await take(), [paths.cold]);
  const cold = await importFile(paths.cold);
  assert.equal(cold.path, paths.cold);
  assert.deepEqual(await take(), []);

  await app.evaluate(({ app }, path) => app.emit("open-file", { preventDefault() {} }, path), paths.os);
  assert.deepEqual(await take(), [paths.os]);
  assert.equal((await importFile(paths.os)).path, paths.os);

  const openMenu = async files => app.evaluate(({ dialog, Menu }, filePaths) => {
    dialog.showOpenDialog = async (_window, options) => {
      if (!options.properties.includes("multiSelections")) throw new Error("Expected the menu's multi-file picker");
      return { canceled: false, filePaths };
    };
    return Menu.getApplicationMenu().items.find(item => item.label === "File").submenu.items
      .find(item => item.accelerator === "CmdOrCtrl+O").click();
  }, files);
  await openMenu([paths.menu, paths.second]);
  assert.deepEqual(await take(), [paths.menu, paths.second]);
  for (const path of [paths.menu, paths.second]) assert.equal((await importFile(path)).path, path);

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
  assert.deepEqual(await take(), [paths.link]);
  assert.equal((await importFile(paths.link)).path, paths.link);
  console.log(`Electron ${runtime}, production Host and temporary userData: cold start, OS open, native menu, picker, copy and File grants, and URL confirmation passed.`);
} finally {
  try { await app?.close(); }
  finally { await rm(root, { recursive: true, force: true }); }
}
