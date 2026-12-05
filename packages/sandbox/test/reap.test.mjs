import assert from "node:assert/strict";
import test from "node:test";
import { reapGroup } from "../src/run.mjs";

const denied = Object.assign(new Error("not permitted"), { code: "EPERM" });
const gone = Object.assign(new Error("no such process"), { code: "ESRCH" });

test("a rejected group kill is accepted only after the group disappears", async () => {
  const calls = [];
  await reapGroup(123, (pid, signal) => {
    assert.equal(pid, -123);
    calls.push(signal);
    if (signal === "SIGKILL") throw denied;
    if (calls.length === 3) throw gone;
  });
  assert.deepEqual(calls, ["SIGKILL", 0, 0]);
});

test("a group that remains inaccessible fails cleanup", async () => {
  await assert.rejects(reapGroup(123, () => { throw denied; }), error => error === denied);
});
