import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { attachEditorPort } from "../editor-port.mjs";

test("a document port binds writes to its session and refuses ambiguous retries", async () => {
  const port = new EventEmitter();
  port.start = () => {};
  const doc = { opened: { sessionId: "bound", suite: "sheet" } };
  let attempts = 0;
  attachEditorPort(port, { async change(id, body) {
    assert.equal(id, "bound");
    assert.equal(body, "first");
    attempts++;
    throw new Error("acknowledgement lost");
  } }, doc, () => {}, false);
  const request = data => new Promise(resolve => {
    port.postMessage = resolve;
    port.emit("message", { data: { id: "request", ...data } });
  });
  assert.match((await request({ method: "store", bytes: [] })).error, /ArrayBuffer/);
  assert.match((await request({ method: "apply", seq: 2 })).error, /sequence/);
  assert.match((await request({ method: "apply", seq: 1, body: "first", sessionId: "other" })).error, /lost/);
  assert.match((await request({ method: "apply", seq: 1 })).error, /Reopen/);
  assert.equal(attempts, 1);
  assert.equal((await request({ method: "reportSelection", hasSelection: false })).ok, true);
  assert.equal(doc.selection.summary, "");
  assert.match((await request({ method: "reportStageProgress", drawId: "d1", slide: 2 })).error, /live stage/i);

  const livePort = new EventEmitter();
  livePort.start = () => {};
  const events = [];
  const preparingGate = Promise.withResolvers();
  attachEditorPort(
    livePort,
    {},
    { opened: { sessionId: "live-1", suite: "presentation" }, liveStage: true },
    () => {},
    false,
    async msg => {
      events.push(msg);
      if (msg.type === "stageProgress" && msg.phase === "preparing") {
        if (msg.drawId === "draw-timeout") {
          const err = new Error("LIVE_STAGE_SLIDE_ERROR: Static cover was not acknowledged (timeout)");
          err.code = "LIVE_STAGE_SLIDE_ERROR";
          throw err;
        }
        await preparingGate.promise;
      }
    },
  );
  const liveReq = data => new Promise(resolve => {
    livePort.postMessage = resolve;
    livePort.emit("message", { data: { id: "req", ...data } });
  });
  assert.equal((await liveReq({ method: "reportStageProgress", drawId: "draw-9", slide: 2 })).ok, true);
  assert.equal((await liveReq({ method: "reportStageProgress", drawId: "draw-9", slide: 1, phase: "selected" })).ok, true);
  let preparingResolved = false;
  const preparingReply = liveReq({ method: "reportStageProgress", drawId: "draw-10", slide: 1, phase: "preparing" }).then(res => {
    preparingResolved = true;
    return res;
  });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(preparingResolved, false, "preparing progress MUST await async cover ack before replying to iframe");
  preparingGate.resolve();
  assert.equal((await preparingReply).ok, true);
  // R41 P2-2: Cover ack timeout MUST reply with ok: false + errorCode so iframe aborts BEFORE clearing Kit!
  const timeoutReply = await liveReq({ method: "reportStageProgress", drawId: "draw-timeout", slide: 1, phase: "preparing" });
  assert.equal(timeoutReply.ok, false);
  assert.equal(timeoutReply.errorCode, "LIVE_STAGE_SLIDE_ERROR");
  assert.deepEqual(events, [
    { sessionId: "live-1", type: "stageProgress", drawId: "draw-9", slide: 2, phase: "firstChunk" },
    { sessionId: "live-1", type: "stageProgress", drawId: "draw-9", slide: 1, phase: "selected" },
    { sessionId: "live-1", type: "stageProgress", drawId: "draw-10", slide: 1, phase: "preparing" },
    { sessionId: "live-1", type: "stageProgress", drawId: "draw-timeout", slide: 1, phase: "preparing" },
  ]);
  assert.match((await liveReq({ method: "reportStageProgress", drawId: "", slide: 2 })).error, /Invalid stage progress/);
  assert.match((await liveReq({ method: "reportStageProgress", drawId: "draw-9", slide: 0 })).error, /Invalid stage progress/);
  assert.match((await liveReq({ method: "reportStageProgress", drawId: "draw-9", slide: 1, phase: "bogus" })).error, /Invalid stage progress/);
});
