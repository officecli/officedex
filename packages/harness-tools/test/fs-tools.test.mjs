import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createFsTools, fsToolDefinitions } from "../src/fs-tools.mjs";

test("project tools advertise only user arguments and return results through the agent contract", async t => {
  const tmp = await mkdtemp(join(await realpath(tmpdir()), "officedex-v2-dev-fs-tools-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const root = join(tmp, "project");
  await mkdir(root);
  const tools = await createFsTools({ root });
  const run = async (name, args) => JSON.parse((await tools.get(name).execute({ args }, {})).text);
  assert.deepEqual(new Set(fsToolDefinitions.map(tool => tool.name)), new Set(tools.keys()));
  for (const { name, parameters } of fsToolDefinitions) {
    assert.equal(parameters.additionalProperties, false);
    assert.equal(Object.hasOwn(parameters.properties, "rootId"), false);
    await assert.rejects(run(name, { path: "note.txt", rootId: "different-project" }), /Invalid arguments/);
  }
  const content = "Sprint review\nAssigned: Jasmine\n";
  await run("fs_write", { path: "note.txt", content });
  assert.equal(await readFile(join(root, "note.txt"), "utf8"), content);
  assert.equal((await run("fs_read", { path: "note.txt" })).content, content);
  assert.ok((await run("fs_list", {})).entries.some(entry => entry.name === "note.txt"));
  assert.deepEqual((await run("fs_search", { query: "Jasmine" })).matches,
    [{ path: "note.txt", line: 2, text: "Assigned: Jasmine" }]);
});
