import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  closeSessionAndDirectory,
  createLiveStageController,
  createLiveStageSessionHandlers,
  maxLiveStageSessionDrawBytes,
  maxLiveStageDrawsPerSecond,
  maxLiveStageSheetCells,
  maxLiveStageDocBytes,
  maxLiveStageDocBlocks,
  parseLiveStageSeedCommand,
  sheetQuota,
  sweepStaleScratchDirs,
} from "../live-stage-session.mjs";

test("validates placeholder requests and admits them without reserving slide bytes", async () => {
  const cmd = {
    method: "stage.seedPlaceholders", totalSlides: 8, badgeText: " Drawing ",
    slides: [{ slide: 3, title: "x".repeat(121), bullets: ["a", "b", "c", "d"] }],
    theme: { background: "#000000", accent: "url(x)" },
  };
  const parsed = parseLiveStageSeedCommand(cmd);
  assert.equal(parsed.badgeText, "Drawing");
  assert.equal(parsed.slides[0].title.length, 120);
  assert.deepEqual(parsed.slides[0].bullets, ["a", "b", "c"]);
  assert.deepEqual(parsed.theme, { background: "#000000" });
  assert.equal(parseLiveStageSeedCommand({ ...cmd, totalSlides: 2 }), null);
  assert.equal(parseLiveStageSeedCommand({ ...cmd, slides: [...cmd.slides, ...cmd.slides] }), null);
  const controller = createLiveStageController();
  await controller.open(async () => ({ sessionId: "seed" }), async () => {});
  await controller.runDraw("seed", async () => {}, { key: "slide:1", approxBytes: 100 });
  await controller.runDraw("seed", async () => ({ seeded: [3] }));
  assert.equal(controller.liveUsage.slide, 100);
  await controller.runDraw("seed", async () => {}, { reset: true });
  assert.deepEqual(await controller.runDraw("seed", async () => ({ seeded: [3] })), { seeded: [3] });
  assert.equal(controller.liveUsage.slide, 0);
});

test("queued prewarm opens only after the outgoing handoff slot is released", async () => {
  const controller = createLiveStageController();
  const closeGate = Promise.withResolvers();
  await controller.open(async () => ({ sessionId: "outgoing" }), async () => {});
  const closing = controller.close("outgoing", () => closeGate.promise);
  let incomingStarted = false;
  const incoming = controller.open(async () => {
    incomingStarted = true;
    return { sessionId: "incoming" };
  }, async () => {}, { requestId: "prewarm" });
  assert.equal(controller.state, "closing");
  assert.equal(incomingStarted, false);
  closeGate.resolve();
  await closing;
  assert.equal((await incoming).sessionId, "incoming");
  await controller.close("incoming", async () => {});
  assert.equal(controller.state, "idle");
});

test("canceling a queued prewarm does not close another task's handoff", async () => {
  const controller = createLiveStageController();
  const closeGate = Promise.withResolvers();
  await controller.open(async () => ({ sessionId: "outgoing" }), async () => {});
  const closing = controller.close("outgoing", () => closeGate.promise);
  const prewarm = controller.open(async () => assert.fail("Canceled prewarm allocated a session"),
    async () => {}, { requestId: "prewarm" });
  const rejected = assert.rejects(prewarm, { code: "LIVE_STAGE_CANCELLED" });
  assert.equal(await controller.cancelOpen("prewarm"), true);
  await rejected;
  assert.equal(controller.state, "closing");
  closeGate.resolve();
  await closing;
  assert.equal(controller.state, "idle");
});

test("a prewarm deadline includes time queued behind handoff", async () => {
  const controller = createLiveStageController();
  const closeGate = Promise.withResolvers();
  await controller.open(async () => ({ sessionId: "outgoing" }), async () => {});
  const closing = controller.close("outgoing", () => closeGate.promise);
  try {
    await assert.rejects(controller.open(async () => assert.fail("Timed out prewarm allocated a session"),
      async () => {}, { requestId: "prewarm", timeoutMs: 20 }), { code: "LIVE_STAGE_TIMEOUT" });
    assert.equal(controller.state, "closing");
  } finally {
    closeGate.resolve();
    await closing;
  }
  assert.equal(controller.state, "idle");
});

test("createLiveStageController enforces atomic transitions, token-scoped runDraw, and quotas", async () => {
  let now = 0;
  const controller = createLiveStageController({ now: () => now });
  const openGate = Promise.withResolvers();
  const closeGate = Promise.withResolvers();
  let created = 0;

  // Concurrent open before first await is rejected immediately.
  const firstOpen = controller.open(async () => {
    created += 1;
    await openGate.promise;
    return { sessionId: "live-1", directory: "/tmp/live-1" };
  }, async () => {}, { requestId: "req-1" });
  assert.equal(controller.state, "opening");
  await assert.rejects(
    controller.open(async () => ({ sessionId: "live-2" }), async () => {}, { requestId: "req-2" }),
    /LIVE_STAGE_SESSION_CLOSED/,
  );
  assert.equal(created, 1);

  openGate.resolve();
  const opened = await firstOpen;
  assert.equal(opened.sessionId, "live-1");
  assert.equal(controller.state, "open");

  await controller.runDraw("live-1", async () => {
    controller.chargeMedia("live-1", maxLiveStageSessionDrawBytes);
    assert.throws(() => controller.chargeMedia("live-1", 1), { code: "LIVE_STAGE_QUOTA_EXCEEDED", key: "slide:1" });
  }, { key: "slide:1" });
  await assert.rejects(
    controller.runDraw("live-1", async () => "x", { key: "slide:2", approxBytes: 1 }),
    { code: "LIVE_STAGE_QUOTA_EXCEEDED", key: "slide:2" },
  );
  await controller.runDraw("live-1", async () => "replace", { key: "slide:1", approxBytes: 32 });
  assert.equal(controller.liveUsage.slide, 32);

  // Close A while A's draw is STILL pending, open B, start B's draw, then finish A's draw:
  // A's late finally MUST NOT clear B's drawing lock (P1-4 regression test).
  const drawAGate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const drawA = controller.runDraw("live-1", () => {
    started.resolve();
    return drawAGate.promise;
  });
  await started.promise;
  assert.equal(controller.drawing, true);

  const closeA = controller.close("live-1", async id => {
    assert.equal(id, "live-1");
    await closeGate.promise;
  });
  assert.equal(controller.state, "closing");
  // Opening B while A is still `closing` queues cleanly behind A's close instead of failing,
  // while a third concurrent open C is rejected immediately to preserve single-slot atomicity!
  const queuedOpenB = controller.open(
    async () => ({ sessionId: "live-B" }),
    async () => {},
    { requestId: "req-queued-b" },
  );
  await assert.rejects(
    controller.open(async () => ({ sessionId: "live-3" }), async () => {}, { requestId: "req-concurrent-c" }),
    /LIVE_STAGE_SESSION_CLOSED/,
  );
  closeGate.resolve();
  await closeA;
  const sessionB = await queuedOpenB;
  assert.equal(sessionB.sessionId, "live-B");
  assert.equal(controller.state, "open");
  const drawBGate = Promise.withResolvers();
  const drawB = controller.runDraw("live-B", () => drawBGate.promise);
  assert.equal(controller.drawing, true);

  // Now finish A's late draw; B's lock MUST stay held!
  drawAGate.resolve("late-A");
  assert.equal(await drawA, "late-A");
  assert.equal(controller.drawing, true);
  await assert.rejects(
    controller.runDraw("live-B", async () => "second-B"),
    /already in progress/,
  );

  drawBGate.resolve("done-B");
  assert.equal(await drawB, "done-B");
  assert.equal(controller.drawing, false);

  for (let i = 0; i < maxLiveStageDrawsPerSecond; i++) {
    await controller.runDraw("live-B", async () => "ok", { key: "slide:1", approxBytes: 1 });
  }
  await assert.rejects(
    controller.runDraw("live-B", async () => "over-quota", { key: "slide:2" }),
    { code: "LIVE_STAGE_QUOTA_EXCEEDED", key: "slide:2" },
  );
  const clearResult = await controller.runDraw("live-B", async () => "cleared", { remove: "slide:1" });
  assert.equal(clearResult, "cleared");
  assert.equal(controller.liveUsage.slide, 0);
  now += 1000;
  assert.equal(await controller.runDraw("live-B", async () => "resumed", { key: "slide:2" }), "resumed");
});

test("tracks current worksheet cells and Word block replacements without closing the session", async () => {
  let now = 0;
  const controller = createLiveStageController({ now: () => now += 1000 });
  const id = "live";
  await controller.open(async () => ({ sessionId: id }), async () => {});
  const draw = options => controller.runDraw(id, async () => "ok", options);
  const firstRegion = { kind: "rows", index: 0, start: 1, rows: [["a", "b"], ["c", "d"]] };
  await draw(sheetQuota(firstRegion));
  await draw(sheetQuota({ ...firstRegion, start: 2, rows: [["e"], ["f"]] }));
  assert.equal(controller.liveUsage.sheet, 4);
  await assert.rejects(draw({ key: "sheet:1", cells: [["rows:1", maxLiveStageSheetCells]] }),
    { code: "LIVE_STAGE_QUOTA_EXCEEDED", key: "sheet:1" });
  await draw(sheetQuota({ ...firstRegion, index: 2 }));
  assert.equal(controller.liveUsage.sheet, 8);

  await draw({ key: "block:first", approxBytes: maxLiveStageDocBytes - 1 });
  await assert.rejects(draw({ key: "block:over", approxBytes: 2 }), { code: "LIVE_STAGE_QUOTA_EXCEEDED", key: "block:over" });
  await draw({ key: "block:first", approxBytes: 2 });
  for (let i = 1; i < maxLiveStageDocBlocks; i++) await draw({ key: `block:${i}`, approxBytes: 1 });
  assert.equal(controller.liveUsage.block, maxLiveStageDocBlocks + 1);
  await assert.rejects(draw({ key: "block:over", approxBytes: 1 }), { code: "LIVE_STAGE_QUOTA_EXCEEDED", key: "block:over" });
  assert.equal(controller.state, "open");
  await draw({ reset: true });
  assert.deepEqual(controller.liveUsage, { slide: 0, sheet: 0, block: 0, docBlocks: 0 });
});

test("createLiveStageController supports cancelOpen(requestId), open timeout, and beginShutdown drain", async () => {
  const controller = createLiveStageController();
  const cleaned = [];

  // 1. Pre-session cancellation via requestId cleans up late creation and returns slot to idle.
  const openGate = Promise.withResolvers();
  const pendingOpen = controller.open(
    async () => {
      await openGate.promise;
      return { sessionId: "late-1", directory: "/tmp/late-1" };
    },
    async late => { cleaned.push(late.sessionId); },
    { requestId: "req-cancel" },
  );
  const cancelPromise = controller.cancelOpen("req-cancel");
  openGate.resolve();
  await assert.rejects(pendingOpen, /LIVE_STAGE_CANCELLED/);
  assert.equal(await cancelPromise, true);
  assert.deepEqual(cleaned, ["late-1"]);
  assert.equal(controller.state, "idle");

  // 1b. IPC-reply race: A has already opened in Main (state === "open", sessionId === "live-ipc-race"),
  //     then renderer switches to B before receiving A's open reply and calls cancelOpen(reqA, performClose).
  //     cancelOpen(reqA) MUST close "live-ipc-race" so B opens cleanly without LIVE_STAGE_SESSION_CLOSED!
  const openedRaceA = await controller.open(
    async () => ({ sessionId: "live-ipc-race", directory: "/tmp/live-ipc-race" }),
    async () => {},
    { requestId: "req-ipc-race-a" },
  );
  assert.equal(openedRaceA.sessionId, "live-ipc-race");
  assert.equal(controller.state, "open");
  const closedRaceIds = [];
  const cancelledRace = await controller.cancelOpen("req-ipc-race-a", async id => {
    closedRaceIds.push(id);
  });
  assert.equal(cancelledRace, true);
  assert.deepEqual(closedRaceIds, ["live-ipc-race"]);
  assert.equal(controller.state, "idle");
  const openedRaceB = await controller.open(
    async () => ({ sessionId: "live-ipc-race-b", directory: "/tmp/live-ipc-race-b" }),
    async () => {},
    { requestId: "req-ipc-race-b" },
  );
  assert.equal(openedRaceB.sessionId, "live-ipc-race-b");
  await controller.close("live-ipc-race-b", async () => {});
  assert.equal(controller.state, "idle");

  // 2. Main-side open timeout rejects on time (25ms, before 60ms arrival), frees slot, and cleans up late arrival via drain.
  const slowGate = Promise.withResolvers();
  const timedOpen = controller.open(
    async () => {
      await slowGate.promise;
      return { sessionId: "late-timeout", directory: "/tmp/late-timeout" };
    },
    async late => { cleaned.push(late.sessionId); },
    { requestId: "req-timeout", timeoutMs: 25 },
  );
  setTimeout(() => slowGate.resolve(), 60);
  await assert.rejects(timedOpen, /LIVE_STAGE_TIMEOUT/);
  assert.equal(controller.state, "idle");
  assert.deepEqual(cleaned, ["late-1"]);
  await controller.closeAndDrain(async () => {});
  assert.deepEqual(cleaned, ["late-1", "late-timeout"]);

  // 3. Open timeout returns ON TIME while old createSession is still pending,
  //    immediately frees the slot for a new open, and isolates late cleanup.
  const hungOpen = Promise.withResolvers();
  let hungSignal;
  const lateCleanups = [];
  const lateCleanupGate = Promise.withResolvers();
  const t0 = performance.now();
  await assert.rejects(
    controller.open(
      async signal => {
        hungSignal = signal;
        return hungOpen.promise;
      },
      async opened => {
        lateCleanups.push(opened.sessionId);
        await lateCleanupGate.promise;
      },
      { requestId: "req-hung", timeoutMs: 25 },
    ),
    /LIVE_STAGE_TIMEOUT/,
  );
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 200, `open timeout should settle promptly, took ${elapsed}ms`);
  assert.equal(hungSignal?.aborted, true);
  assert.equal(controller.state, "idle");

  // While the old open is STILL unresolved, a brand-new live stage opens cleanly!
  const fresh = await controller.open(async () => ({ sessionId: "live-fresh-after-timeout" }), async () => {});
  assert.equal(fresh.sessionId, "live-fresh-after-timeout");
  assert.equal(controller.state, "open");
  assert.equal(controller.sessionId, "live-fresh-after-timeout");

  // Resolving the old timed-out open late triggers its cleanup WITHOUT disturbing the active fresh session.
  hungOpen.resolve({ sessionId: "live-hung-late" });
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.deepEqual(lateCleanups, ["live-hung-late"]);
  assert.equal(controller.state, "open");
  assert.equal(controller.sessionId, "live-fresh-after-timeout");

  // 4. beginShutdown awaits BOTH active close AND any pending late-open cleanup,
  //    even if the active session close itself throws an error!
  let activeClosed = false;
  let shutdownFinished = false;
  const shutdownPromise = controller.beginShutdown(async id => {
    assert.equal(id, "live-fresh-after-timeout");
    activeClosed = true;
    throw new Error("simulated close failure");
  }).catch(error => {
    shutdownFinished = true;
    return error;
  });
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(activeClosed, true);
  assert.equal(shutdownFinished, false, "beginShutdown must not return while late-open cleanup is still pending even when close fails");
  lateCleanupGate.resolve();
  const shutdownErr = await shutdownPromise;
  assert.match(shutdownErr.message, /simulated close failure/);
  assert.equal(shutdownFinished, true);
  assert.equal(controller.state, "idle");
  await assert.rejects(
    controller.open(async () => ({ sessionId: "after-quit" }), async () => {}),
    /shutting down/,
  );

  // 5. beginShutdown() MUST propagate cleanup failures from the PRODUCTION Main handlers
  //    (both closeSession failure after aborted service.open AND scratch rm failure inside createSession catch).
  const prodController = createLiveStageController();
  const prodDocs = new Map();
  const prodOpenGate = Promise.withResolvers();
  const prodHandlers = createLiveStageSessionHandlers({
    dataDir: "/tmp",
    blankPptxUrl: new URL("../../host/assets/blank.pptx", import.meta.url),
    docs: prodDocs,
    liveStageController: prodController,
    mkdtempFn: async () => "/tmp/deck-live-stage-prod-test",
    readFileFn: async () => Buffer.from("pptx"),
    writeFileFn: async () => {},
    rmFn: async () => { throw new Error("scratch rm failed"); },
    service: {
      async open() {
        await prodOpenGate.promise;
        return { sessionId: "late-prod-session", suite: "presentation" };
      },
      async closeSession() {
        throw new Error("late closeSession failed");
      },
    },
  });
  const prodOpen = prodController.open(
    prodHandlers.createSession,
    prodHandlers.cleanupLateSession,
    { requestId: "req-prod-cleanup" },
  );
  prodOpen.catch(() => {});
  await new Promise(resolve => setTimeout(resolve, 10));
  const prodShutdown = prodController.beginShutdown(async () => {});
  prodOpenGate.resolve();
  await assert.rejects(prodShutdown, err => {
    const msgs = err instanceof AggregateError ? err.errors.map(e => e.message) : [err.message];
    return msgs.some(m => /late closeSession failed/.test(m)) && msgs.some(m => /scratch rm failed/.test(m));
  });

  // 6. Active open stage dual-failure (BOTH closeSession AND scratch rm throw) MUST report BOTH errors
  //    in beginShutdown() across ALL three paths: direct shutdown, iframe disconnect before quit, AND
  //    render-process-gone crash cleanup (`closeAndDrain({ retainErrorsForShutdown: true })`) before quit!
  for (const preQuitMode of ["direct", "disconnect", "crash"]) {
    const activeCtl = createLiveStageController();
    const activeDocs = new Map();
    const activeHandlers = createLiveStageSessionHandlers({
      dataDir: "/tmp",
      blankPptxUrl: new URL("../../host/assets/blank.pptx", import.meta.url),
      docs: activeDocs,
      liveStageController: activeCtl,
      mkdtempFn: async () => "/tmp/deck-live-stage-active-dual",
      readFileFn: async () => Buffer.from("pptx"),
      writeFileFn: async () => {},
      rmFn: async () => { throw new Error("active scratch rm failed"); },
      service: {
        async open() { return { sessionId: "active-dual-session", suite: "presentation" }; },
        async closeSession() { throw new Error("active closeSession failed"); },
      },
    });
    const opened = await activeCtl.open(
      activeHandlers.createSession,
      activeHandlers.cleanupLateSession,
      { requestId: "req-active-dual" },
    );
    assert.equal(opened.sessionId, "active-dual-session");
    if (preQuitMode === "disconnect") {
      await activeCtl.close(opened.sessionId, id => activeHandlers.teardownActiveSession(id)).catch(() => {});
      assert.equal(activeCtl.state, "idle");
    } else if (preQuitMode === "crash") {
      // Simulate Main's `render-process-gone` handler running closeAndDrain with retainErrorsForShutdown: true
      // and catching/logging the rejection before app quits later.
      await activeCtl.closeAndDrain(id => activeHandlers.teardownActiveSession(id), { retainErrorsForShutdown: true }).catch(() => {});
      assert.equal(activeCtl.state, "idle");
    }
    const shutdownResult = activeCtl.beginShutdown(id => activeHandlers.teardownActiveSession(id));
    await assert.rejects(shutdownResult, err => {
      const flatten = e => (e instanceof AggregateError ? e.errors.flatMap(flatten) : [e?.message ?? String(e)]);
      const msgs = flatten(err);
      return msgs.some(m => /active closeSession failed/.test(m)) && msgs.some(m => /active scratch rm failed/.test(m));
    });
  }
});

test("OfflineService.open(file, { signal }) recycles a wedged KitClient so subsequent font and document calls proceed immediately", async t => {
  const { OfflineService } = await import("../../../packages/kit-host/src/offline-service.mjs");
  const root = await mkdtemp(path.join(tmpdir(), "officedex-kit-abort-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file1 = path.join(root, "LiveStage.pptx");
  const file2 = path.join(root, "Final.pptx");
  await writeFile(file1, "pptx-1");
  await writeFile(file2, "pptx-2");

  let launchCount = 0;
  let closedFirst = false;
  const service = new OfflineService({
    binary: "/unused",
    userData: root,
    launch() {
      launchCount += 1;
      const idx = launchCount;
      let failed = false;
      let rejectPending;
      return {
        ready: Promise.resolve(),
        get failed() { return failed; },
        async close() {
          failed = true;
          if (idx === 1) closedFirst = true;
          rejectPending?.(new Error("kit closed"));
        },
        request(op, fields) {
          if (idx === 1 && op === "open") {
            // Simulate a wedged KitClient open request that only unblocks on close().
            return new Promise((_resolve, reject) => { rejectPending = reject; });
          }
          if (op === "font-read") {
            return Promise.resolve({ bytes: new Uint8Array([1, 2, 3]), contentType: "font/ttf" });
          }
          if (op === "open") {
            return Promise.resolve({ documentId: `doc-${idx}`, suite: "presentation", path: fields.path });
          }
          return Promise.resolve({});
        },
      };
    },
  });

  const controller = new AbortController();
  const wedged = service.open(file1, { signal: controller.signal });
  await new Promise(resolve => setTimeout(resolve, 15));
  const timeoutErr = new Error("LIVE_STAGE_TIMEOUT: Opening live stage timed out");
  timeoutErr.code = "LIVE_STAGE_TIMEOUT";
  controller.abort(timeoutErr);
  await assert.rejects(wedged, err => err?.code === "LIVE_STAGE_TIMEOUT");
  assert.equal(closedFirst, true, "timeout on an actively wedged open must recycle the stuck KitClient");

  // Subsequent font read AND final PPTX open must succeed immediately on a fresh KitClient.
  const fontRes = await service.font("font-1");
  assert.equal(fontRes.status, 200);
  const finalOpened = await service.open(file2);
  assert.equal(finalOpened.documentId, "doc-2");
  assert.equal(launchCount, 2);

  // A NORMAL user cancel (`LIVE_STAGE_CANCELLED`) while a draft open is in `#bind` MUST NOT
  // restart or close the shared healthy KitClient used by an already-open normal document;
  // instead, the late-bound draft document is closed via `client.request("close")` on the same KitClient!
  const bindGate = Promise.withResolvers();
  let sharedLaunches = 0;
  let sharedCloses = 0;
  const closedDocIds = [];
  const sharedService = new OfflineService({
    binary: "/unused",
    userData: root,
    launch() {
      sharedLaunches += 1;
      const clientId = sharedLaunches;
      return {
        ready: Promise.resolve({ capabilities: ["documentClose"] }),
        failed: false,
        async close() { sharedCloses += 1; },
        async request(op, fields) {
          if (op === "close") {
            closedDocIds.push(fields.documentId);
            return {};
          }
          if (op === "font-read") {
            return { bytes: new Uint8Array([3]), contentType: "font/ttf" };
          }
          if (op === "open" && fields.path.endsWith("LiveStage.pptx")) {
            await bindGate.promise;
            return { documentId: "draft-cancelled", suite: "presentation", path: fields.path };
          }
          return { documentId: `normal-${clientId}`, suite: "presentation", path: fields.path };
        },
      };
    },
  });
  const normalDoc = await sharedService.open(file2);
  assert.equal(normalDoc.documentId, "normal-1");
  assert.equal(sharedLaunches, 1);

  const cancelController = new AbortController();
  const cancelledDraft = sharedService.open(file1, { signal: cancelController.signal });
  await new Promise(resolve => setTimeout(resolve, 15));
  const cancelErr = new Error("LIVE_STAGE_CANCELLED: Live stage open cancelled");
  cancelErr.code = "LIVE_STAGE_CANCELLED";
  cancelController.abort(cancelErr);
  // Healthy shared KitClient MUST NOT be closed on normal user cancel!
  assert.equal(sharedCloses, 0);
  bindGate.resolve();
  await assert.rejects(cancelledDraft, err => err?.code === "LIVE_STAGE_CANCELLED");
  assert.equal(sharedCloses, 0, "normal cancel must not close healthy shared KitClient");
  assert.equal(sharedLaunches, 1, "normal cancel must not relaunch shared KitClient");
  assert.deepEqual(closedDocIds, ["draft-cancelled"], "late-bound cancelled draft must be closed on the same KitClient");
  assert.equal((await sharedService.font("f-shared")).status, 200);
  assert.equal(sharedLaunches, 1);

  // Conversely, when a NORMAL user cancel (`cancelOpen`) hits a GENUINELY WEDGED draft open in `#bind`,
  // the in-flight deadline (`deadlineAt`) MUST still recycle the stuck KitClient so the final PPTX
  // is NOT blocked for Kit's 60s RPC timeout!
  let wedgedCancelLaunches = 0;
  let wedgedCancelClosedFirst = false;
  const wedgedCancelService = new OfflineService({
    binary: "/unused",
    userData: root,
    launch() {
      wedgedCancelLaunches += 1;
      const idx = wedgedCancelLaunches;
      let failed = false;
      let rejectWedged;
      return {
        ready: Promise.resolve({ capabilities: ["documentClose"] }),
        get failed() { return failed; },
        async close() {
          failed = true;
          if (idx === 1) wedgedCancelClosedFirst = true;
          rejectWedged?.(new Error("wedged kit recycled"));
        },
        request(op, fields) {
          if (idx === 1 && op === "open") {
            return new Promise((_resolve, reject) => { rejectWedged = reject; });
          }
          if (op === "open") {
            return Promise.resolve({ documentId: `recovered-${idx}`, suite: "presentation", path: fields.path });
          }
          return Promise.resolve({});
        },
      };
    },
  });
  const liveCtrl = createLiveStageController();
  const docsMap = new Map();
  const handlers = createLiveStageSessionHandlers({
    dataDir: root,
    blankPptxUrl: new URL("../../host/assets/blank.pptx", import.meta.url),
    service: wedgedCancelService,
    docs: docsMap,
    liveStageController: liveCtrl,
  });
  const openingWedged = liveCtrl.open(handlers.createSession, handlers.cleanupLateSession, {
    requestId: "req-wedged-cancel",
    timeoutMs: 120,
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(await liveCtrl.cancelOpen("req-wedged-cancel"), true);
  await assert.rejects(openingWedged, err => err?.code === "LIVE_STAGE_CANCELLED");
  // Queue the final PPTX open right after normal cancel: once the original 120ms deadline expires,
  // OfflineService MUST recycle the wedged KitClient and open the final PPTX immediately!
  const finalAfterWedgedCancel = await wedgedCancelService.open(file2);
  assert.equal(wedgedCancelClosedFirst, true, "normal cancel on a genuinely wedged open must recycle KitClient after deadline");
  assert.equal(finalAfterWedgedCancel.documentId, "recovered-2");
  assert.equal(wedgedCancelLaunches, 2);

  // R14 P3: Time spent waiting for a previous stage's `closingPromise` MUST count toward the
  // absolute `deadlineAt` passed to `OfflineService.open` (never reset to `Date.now() + timeoutMs`
  // after `closingPromise` resolves!).
  let delayedCloseLaunches = 0;
  let delayedCloseRecycledAt = 0;
  const delayedCloseService = new OfflineService({
    binary: "/unused",
    userData: root,
    launch() {
      delayedCloseLaunches += 1;
      const idx = delayedCloseLaunches;
      let failed = false;
      let rejectWedged;
      return {
        ready: Promise.resolve({ capabilities: ["documentClose"] }),
        get failed() { return failed; },
        async close() {
          failed = true;
          if (idx === 1) delayedCloseRecycledAt = Date.now();
          rejectWedged?.(new Error("wedged kit recycled after absolute deadline"));
        },
        request(op, fields) {
          if (idx === 1 && op === "open") {
            return new Promise((_resolve, reject) => { rejectWedged = reject; });
          }
          if (op === "open") {
            return Promise.resolve({ documentId: `abs-deadline-${idx}`, suite: "presentation", path: fields.path });
          }
          return Promise.resolve({});
        },
      };
    },
  });
  const absCtrl = createLiveStageController();
  const absDocs = new Map();
  const absHandlers = createLiveStageSessionHandlers({
    dataDir: root,
    blankPptxUrl: new URL("../../host/assets/blank.pptx", import.meta.url),
    service: delayedCloseService,
    docs: absDocs,
    liveStageController: absCtrl,
  });
  const priorOpened = await absCtrl.open(
    async () => ({ sessionId: "prior-stage-1", directory: null }),
    async () => {},
  );
  const priorClose = absCtrl.close(priorOpened.sessionId, async () => {
    await new Promise(resolve => setTimeout(resolve, 90));
  });
  const t0 = Date.now();
  const queuedOpen = absCtrl.open(absHandlers.createSession, absHandlers.cleanupLateSession, {
    requestId: "req-abs-deadline",
    timeoutMs: 160,
  });
  await priorClose;
  // Let stage 2 enter the wedged `#bind`, then issue a normal user cancel.
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(await absCtrl.cancelOpen("req-abs-deadline"), true);
  await assert.rejects(queuedOpen, err => err?.code === "LIVE_STAGE_CANCELLED");
  const finalAfterAbs = await delayedCloseService.open(file2);
  const elapsedToRecycle = delayedCloseRecycledAt - t0;
  assert.equal(finalAfterAbs.documentId, "abs-deadline-2");
  assert.ok(
    elapsedToRecycle >= 145 && elapsedToRecycle < 225,
    `expected recycle near original 160ms absolute deadline (got ${elapsedToRecycle}ms)`,
  );

  // R14 P2: An already-open live stage whose Kit `close` hangs MUST recycle the stuck KitClient
  // after its bounded `closeTimeoutMs` so the final PPTX opens immediately and the scratch dir is removed,
  // while a healthy Kit `close` reuses the shared KitClient untouched!
  let stuckCloseLaunches = 0;
  let stuckCloseRecycled = false;
  const stuckCloseService = new OfflineService({
    binary: "/unused",
    userData: root,
    exclusive: true,
    launch() {
      stuckCloseLaunches += 1;
      const idx = stuckCloseLaunches;
      let failed = false;
      let rejectClose;
      return {
        ready: Promise.resolve({ capabilities: ["documentClose"] }),
        get failed() { return failed; },
        async close() {
          failed = true;
          if (idx === 1) stuckCloseRecycled = true;
          rejectClose?.(new Error("stuck close kit recycled"));
        },
        request(op, fields) {
          if (idx === 1 && op === "close") {
            return new Promise((_resolve, reject) => { rejectClose = reject; });
          }
          if (op === "open") {
            return Promise.resolve({ documentId: `close-test-${idx}-${path.basename(fields.path)}`, suite: "presentation", path: fields.path });
          }
          return Promise.resolve({});
        },
      };
    },
  });
  const stuckCloseCtrl = createLiveStageController();
  const stuckCloseDocs = new Map();
  const stuckCloseHandlers = createLiveStageSessionHandlers({
    dataDir: root,
    blankPptxUrl: new URL("../../host/assets/blank.pptx", import.meta.url),
    service: stuckCloseService,
    docs: stuckCloseDocs,
    liveStageController: stuckCloseCtrl,
    closeTimeoutMs: 80,
  });
  const openedForStuckClose = await stuckCloseCtrl.open(
    stuckCloseHandlers.createSession,
    stuckCloseHandlers.cleanupLateSession,
    { requestId: "req-stuck-close", timeoutMs: 2_000 },
  );
  const closeStart = Date.now();
  const closingStuck = stuckCloseCtrl.close(openedForStuckClose.sessionId, id => stuckCloseHandlers.teardownActiveSession(id));
  const openingFinalDuringStuckClose = stuckCloseService.open(file2);
  await assert.rejects(closingStuck, err => err?.code === "LIVE_STAGE_TIMEOUT");
  const finalAfterStuckClose = await openingFinalDuringStuckClose;
  assert.equal(stuckCloseRecycled, true, "wedged live stage Kit close must recycle the stuck KitClient");
  assert.equal(stuckCloseLaunches, 2);
  assert.equal(finalAfterStuckClose.documentId, "close-test-2-Final.pptx");
  assert.ok(Date.now() - closeStart < 500, "final PPTX must open promptly after close timeout");
  await assert.rejects(stat(openedForStuckClose.directory), { code: "ENOENT" });

  // Healthy Kit `close` on a live stage MUST NOT close or restart the shared KitClient used by normal documents!
  let healthyCloseLaunches = 0;
  let healthyClientCloses = 0;
  const healthyCloseService = new OfflineService({
    binary: "/unused",
    userData: root,
    exclusive: true,
    launch() {
      healthyCloseLaunches += 1;
      return {
        ready: Promise.resolve({ capabilities: ["documentClose"] }),
        failed: false,
        async close() { healthyClientCloses += 1; },
        async request(op, fields) {
          if (op === "close") return {};
          if (op === "open") return { documentId: `healthy-${path.basename(fields.path)}`, suite: "presentation", path: fields.path };
          return {};
        },
      };
    },
  });
  const healthyCtrl = createLiveStageController();
  const healthyDocs = new Map();
  const healthyHandlers = createLiveStageSessionHandlers({
    dataDir: root,
    blankPptxUrl: new URL("../../host/assets/blank.pptx", import.meta.url),
    service: healthyCloseService,
    docs: healthyDocs,
    liveStageController: healthyCtrl,
    closeTimeoutMs: 200,
  });
  const healthyStage = await healthyCtrl.open(healthyHandlers.createSession, healthyHandlers.cleanupLateSession);
  await healthyCtrl.close(healthyStage.sessionId, id => healthyHandlers.teardownActiveSession(id));
  const reopenedOnHealthy = await healthyCloseService.open(file2);
  assert.equal(reopenedOnHealthy.documentId, "healthy-Final.pptx");
  assert.equal(healthyClientCloses, 0, "healthy live stage close must NOT close KitClient");
  assert.equal(healthyCloseLaunches, 1, "healthy live stage close must reuse healthy KitClient");
  await assert.rejects(stat(healthyStage.directory), { code: "ENOENT" });

  // R15 P2-2: A wedged live stage `service.store()` occupying `#queue` BEFORE `closeSession()` runs
  // MUST be bounded by `closeTimeoutMs` and recycle Kit so the final PPTX opens promptly,
  // WITHOUT ever interrupting an unrelated normal document's slow operation on the shared queue!
  let storeHangLaunches = 0;
  let storeHangRecycled = false;
  const storeHangService = new OfflineService({
    binary: "/unused",
    userData: root,
    exclusive: true,
    launch() {
      storeHangLaunches += 1;
      const idx = storeHangLaunches;
      let failed = false;
      let rejectStore;
      return {
        ready: Promise.resolve({ capabilities: ["documentClose"] }),
        get failed() { return failed; },
        async close() {
          failed = true;
          if (idx === 1) storeHangRecycled = true;
          rejectStore?.(new Error("wedged store kit recycled"));
        },
        store() {
          if (idx === 1) {
            return new Promise((_resolve, reject) => { rejectStore = reject; });
          }
          return Promise.resolve({ reference: "ok-ref" });
        },
        request(op, fields) {
          if (op === "open") {
            return Promise.resolve({ documentId: `store-hang-${idx}-${path.basename(fields.path)}`, suite: "presentation", path: fields.path });
          }
          return Promise.resolve({});
        },
      };
    },
  });
  const storeHangCtrl = createLiveStageController();
  const storeHangDocs = new Map();
  const storeHangHandlers = createLiveStageSessionHandlers({
    dataDir: root,
    blankPptxUrl: new URL("../../host/assets/blank.pptx", import.meta.url),
    service: storeHangService,
    docs: storeHangDocs,
    liveStageController: storeHangCtrl,
    closeTimeoutMs: 80,
  });
  const openedForStoreHang = await storeHangCtrl.open(
    storeHangHandlers.createSession,
    storeHangHandlers.cleanupLateSession,
  );
  const wedgedStore = storeHangService.store(
    openedForStoreHang.sessionId,
    { extension: "png", kind: "image" },
    new Uint8Array([1, 2, 3, 4]),
  );
  await new Promise(resolve => setTimeout(resolve, 15));
  const storeCloseStart = Date.now();
  const closingAfterWedgedStore = storeHangCtrl.close(
    openedForStoreHang.sessionId,
    id => storeHangHandlers.teardownActiveSession(id),
  );
  const finalAfterWedgedStore = storeHangService.open(file2);
  await Promise.all([
    assert.rejects(wedgedStore, err => err?.code === "LIVE_STAGE_TIMEOUT"),
    assert.rejects(closingAfterWedgedStore, err => err?.code === "LIVE_STAGE_TIMEOUT"),
  ]);
  const openedFinalAfterStore = await finalAfterWedgedStore;
  assert.equal(storeHangRecycled, true, "wedged live stage store() must recycle KitClient on closeTimeoutMs");
  assert.equal(storeHangLaunches, 2);
  assert.equal(openedFinalAfterStore.documentId, "store-hang-2-Final.pptx");
  assert.ok(Date.now() - storeCloseStart < 500, "final PPTX must open promptly after wedged store()");
  await assert.rejects(stat(openedForStoreHang.directory), { code: "ENOENT" });

  // R15 P2-3: Normal documents closing via `closeSessionAndDirectory(service, id, temporary)` (no closeTimeoutMs)
  // MUST NOT receive the live stage close timeout or recycle a healthy shared KitClient!
  let normalCloseLaunches = 0;
  let normalClientCloses = 0;
  let receivedNormalCloseOpts;
  const normalCloseService = new OfflineService({
    binary: "/unused",
    userData: root,
    launch() {
      normalCloseLaunches += 1;
      return {
        ready: Promise.resolve({ capabilities: ["documentClose"] }),
        failed: false,
        async close() { normalClientCloses += 1; },
        async request(op, fields) {
          if (op === "close") {
            await new Promise(resolve => setTimeout(resolve, 150));
            return {};
          }
          if (op === "open") {
            return { documentId: `normal-slow-${path.basename(fields.path)}`, suite: "presentation", path: fields.path };
          }
          return {};
        },
      };
    },
  });
  const origCloseSession = normalCloseService.closeSession.bind(normalCloseService);
  normalCloseService.closeSession = (id, opts) => {
    receivedNormalCloseOpts = opts;
    return origCloseSession(id, opts);
  };
  const slowNormal = await normalCloseService.open(file2);
  await closeSessionAndDirectory(normalCloseService, slowNormal.sessionId, null);
  assert.equal(receivedNormalCloseOpts, undefined, "normal closeSessionAndDirectory must not inject live stage closeTimeoutMs");
  assert.equal(normalClientCloses, 0, "slow normal document close must not recycle healthy shared KitClient");
  assert.equal(normalCloseLaunches, 1);

  // R15 P2-1 & R16 P3: REAL KitClient + REAL child process that ignores SIGTERM AND stays alive
  // after stdin closes (`setInterval` keepalive) MUST escalate to SIGKILL after `forceKillMs`,
  // and the replacement REAL KitClient MUST launch strictly AFTER child #1 exits!
  const { spawn } = await import("node:child_process");
  const { KitClient } = await import("../../../packages/kit-host/src/client.mjs");
  let realChildLaunches = 0;
  let sigtermIgnoredChild;
  let secondRealChild;
  let firstClosedAt = 0;
  let secondLaunchedAt = 0;
  t.after(() => {
    try { sigtermIgnoredChild?.kill("SIGKILL"); } catch {}
    try { secondRealChild?.kill("SIGKILL"); } catch {}
  });
  const realChildService = new OfflineService({
    binary: "/unused",
    userData: root,
    exclusive: true,
    launch() {
      realChildLaunches += 1;
      if (realChildLaunches === 1) {
        const script = `
          process.on("SIGTERM", () => {});
          setInterval(() => {}, 1000);
          const send = obj => {
            const payload = Buffer.from(JSON.stringify(obj), "utf8");
            const header = Buffer.alloc(4);
            header.writeUInt32BE(payload.length, 0);
            process.stdout.write(Buffer.concat([header, payload]));
          };
          send({ ready: true, protocolVersion: "5", capabilities: ["documentClose"] });
          let buf = Buffer.alloc(0);
          process.stdin.on("data", chunk => {
            buf = Buffer.concat([buf, chunk]);
            while (buf.length >= 4) {
              const len = buf.readUInt32BE(0);
              if (buf.length < 4 + len) break;
              const msg = JSON.parse(buf.subarray(4, 4 + len).toString("utf8"));
              buf = buf.subarray(4 + len);
              if (msg.op === "open") send({ id: msg.id, ok: true, documentId: "sigterm-doc-1", suite: "presentation", path: msg.path });
              // Deliberately hang on "close" while ignoring SIGTERM and keeping the event loop alive!
            }
          });
        `;
        sigtermIgnoredChild = spawn(process.execPath, ["-e", script], {
          stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
        });
        sigtermIgnoredChild.once("close", () => { firstClosedAt = Date.now(); });
        return new KitClient(sigtermIgnoredChild, { timeoutMs: 60_000, forceKillMs: 80 });
      }
      secondLaunchedAt = Date.now();
      const healthyScript = `
        const send = obj => {
          const payload = Buffer.from(JSON.stringify(obj), "utf8");
          const header = Buffer.alloc(4);
          header.writeUInt32BE(payload.length, 0);
          process.stdout.write(Buffer.concat([header, payload]));
        };
        send({ ready: true, protocolVersion: "5", capabilities: ["documentClose"] });
        let buf = Buffer.alloc(0);
        process.stdin.on("data", chunk => {
          buf = Buffer.concat([buf, chunk]);
          while (buf.length >= 4) {
            const len = buf.readUInt32BE(0);
            if (buf.length < 4 + len) break;
            const msg = JSON.parse(buf.subarray(4, 4 + len).toString("utf8"));
            buf = buf.subarray(4 + len);
            if (msg.op === "open") send({ id: msg.id, ok: true, documentId: "post-sigkill-" + require("node:path").basename(msg.path), suite: "presentation", path: msg.path });
            else send({ id: msg.id, ok: true });
          }
        });
      `;
      secondRealChild = spawn(process.execPath, ["-e", healthyScript], {
        stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
      });
      return new KitClient(secondRealChild, { timeoutMs: 60_000, forceKillMs: 80 });
    },
  });
  const sigCtrl = createLiveStageController();
  const sigDocs = new Map();
  const sigHandlers = createLiveStageSessionHandlers({
    dataDir: root,
    blankPptxUrl: new URL("../../host/assets/blank.pptx", import.meta.url),
    service: realChildService,
    docs: sigDocs,
    liveStageController: sigCtrl,
    closeTimeoutMs: 60,
  });
  try {
    const sigStage = await sigCtrl.open(sigHandlers.createSession, sigHandlers.cleanupLateSession);
    const sigStart = Date.now();
    const closingSigStage = sigCtrl.close(sigStage.sessionId, id => sigHandlers.teardownActiveSession(id));
    const finalAfterSigkill = realChildService.open(file2);
    await assert.rejects(closingSigStage, err => err?.code === "LIVE_STAGE_TIMEOUT");
    const openedFinalAfterSigkill = await finalAfterSigkill;
    assert.equal(realChildLaunches, 2);
    assert.equal(openedFinalAfterSigkill.documentId, "post-sigkill-Final.pptx");
    if (process.platform !== "win32") {
      assert.equal(sigtermIgnoredChild.signalCode, "SIGKILL", "SIGTERM-ignoring child with active keepalive must exit via SIGKILL");
    } else {
      assert.ok(sigtermIgnoredChild.exitCode !== null || sigtermIgnoredChild.signalCode !== null);
    }
    assert.ok(firstClosedAt > 0 && secondLaunchedAt >= firstClosedAt, "second real KitClient must launch only after first child exits");
    assert.ok(Date.now() - sigStart < 1_000, `expected SIGKILL escalation + final PPTX open < 1s (got ${Date.now() - sigStart}ms)`);
    await assert.rejects(stat(sigStage.directory), { code: "ENOENT" });
  } finally {
    await realChildService.close();
  }

  // R16 P1: Stage `closeSession(id, { timeoutMs })` firing while stage `store()` is inside `#connect()`
  // MUST cleanly recycle/abort BOTH (a) waiting for replacement Kit `ready` handshake AND (b) waiting for
  // old failed Kit `close()` exit — with ZERO uncaught TypeError and ZERO stage RPCs sent after timeout!
  {
    let hsLaunches = 0;
    let hsClosedSecond = false;
    let hsStageRpcsOnSecond = 0;
    let firstClient;
    const hsService = new OfflineService({
      binary: "/unused",
      userData: root,
      exclusive: true,
      launch() {
        hsLaunches += 1;
        const idx = hsLaunches;
        if (idx === 1) {
          firstClient = {
            ready: Promise.resolve({ capabilities: ["documentClose"] }),
            failed: false,
            async close() { firstClient.failed = true; },
            async request(op, fields) {
              if (op === "open") return { documentId: "hs-doc-1", suite: "presentation", path: fields.path };
              return {};
            },
          };
          return firstClient;
        }
        if (idx === 2) {
          let failed = false;
          let rejectReady;
          const ready = new Promise((_resolve, reject) => { rejectReady = reject; });
          ready.catch(() => {});
          return {
            ready,
            get failed() { return failed; },
            async close() {
              failed = true;
              hsClosedSecond = true;
              rejectReady?.(new Error("handshake kit recycled"));
            },
            store() { hsStageRpcsOnSecond += 1; return Promise.resolve({ reference: "bad" }); },
            request() { hsStageRpcsOnSecond += 1; return Promise.resolve({}); },
          };
        }
        return {
          ready: Promise.resolve({ capabilities: ["documentClose"] }),
          failed: false,
          async close() {},
          async request(op, fields) {
            if (op === "open") return { documentId: `hs-final-${path.basename(fields.path)}`, suite: "presentation", path: fields.path };
            return {};
          },
        };
      },
    });
    const hsStage = await hsService.open(file1);
    // Crash Kit #1 so the next stage `store()` enters `#connect()` and hangs on Kit #2's `ready` handshake.
    firstClient.failed = true;
    const hungHandshakeStore = hsService.store(hsStage.sessionId, { extension: "png", kind: "image" }, new Uint8Array([1]));
    await new Promise(resolve => setTimeout(resolve, 15));
    const closingDuringHandshake = hsService.closeSession(hsStage.sessionId, { timeoutMs: 40 });
    const finalAfterHandshake = hsService.open(file2);
    await Promise.all([
      assert.rejects(hungHandshakeStore, err => err?.code === "LIVE_STAGE_TIMEOUT"),
      assert.rejects(closingDuringHandshake, err => err?.code === "LIVE_STAGE_TIMEOUT"),
    ]);
    assert.equal(hsClosedSecond, true, "timeout during replacement Kit handshake must recycle the wedged KitClient");
    assert.equal(hsStageRpcsOnSecond, 0, "no stage RPCs may be sent to timed-out handshake KitClient");
    assert.equal((await finalAfterHandshake).documentId, "hs-final-Final.pptx");
    assert.equal(hsLaunches, 3);
  }
  {
    // Stage (b): waiting for old failed Kit `close()` inside `#connect()` when `closeSession` times out
    // MUST NOT launch a wasted Kit or send any stage RPC after old Kit finishes exiting!
    let oldCloseLaunches = 0;
    let oldCloseStageRpcs = 0;
    let firstClient;
    const oldCloseService = new OfflineService({
      binary: "/unused",
      userData: root,
      exclusive: true,
      launch() {
        oldCloseLaunches += 1;
        const idx = oldCloseLaunches;
        if (idx === 1) {
          firstClient = {
            ready: Promise.resolve({ capabilities: ["documentClose"] }),
            failed: false,
            async close() {
              await new Promise(resolve => setTimeout(resolve, 80));
            },
            async request(op, fields) {
              if (op === "open") return { documentId: "old-close-1", suite: "presentation", path: fields.path };
              return {};
            },
          };
          return firstClient;
        }
        return {
          ready: Promise.resolve({ capabilities: ["documentClose"] }),
          failed: false,
          async close() {},
          store() { oldCloseStageRpcs += 1; return Promise.resolve({ reference: "bad" }); },
          async request(op, fields) {
            if (op === "open" && fields.path.endsWith("LiveStage.pptx")) {
              oldCloseStageRpcs += 1;
            }
            if (op === "open") return { documentId: `old-close-final-${path.basename(fields.path)}`, suite: "presentation", path: fields.path };
            return {};
          },
        };
      },
    });
    const oldCloseStage = await oldCloseService.open(file1);
    firstClient.failed = true;
    const storeWaitingOldClose = oldCloseService.store(oldCloseStage.sessionId, { extension: "png", kind: "image" }, new Uint8Array([2]));
    await new Promise(resolve => setTimeout(resolve, 10));
    const closingDuringOldClose = oldCloseService.closeSession(oldCloseStage.sessionId, { timeoutMs: 30 });
    const finalAfterOldClose = oldCloseService.open(file2);
    await Promise.all([
      assert.rejects(storeWaitingOldClose, err => err?.code === "LIVE_STAGE_TIMEOUT"),
      assert.rejects(closingDuringOldClose, err => err?.code === "LIVE_STAGE_TIMEOUT"),
    ]);
    assert.equal((await finalAfterOldClose).documentId, "old-close-final-Final.pptx");
    assert.equal(oldCloseStageRpcs, 0, "no stage RPC may be sent after timeout while waiting for old Kit close");
    assert.equal(oldCloseLaunches, 2);
  }

  // R16 P2: Live stage `service.font(id, { sessionId })` MUST be bound to the stage's close deadline
  // so a wedged stage `font-read` recycles Kit and unblocks final PPTX instead of blocking 60s!
  {
    let fontLaunches = 0;
    let fontRecycled = false;
    const fontHangService = new OfflineService({
      binary: "/unused",
      userData: root,
      exclusive: true,
      launch() {
        fontLaunches += 1;
        const idx = fontLaunches;
        let failed = false;
        let rejectFont;
        return {
          ready: Promise.resolve({ capabilities: ["documentClose"] }),
          get failed() { return failed; },
          async close() {
            failed = true;
            if (idx === 1) fontRecycled = true;
            rejectFont?.(new Error("font-read kit recycled"));
          },
          request(op, fields) {
            if (idx === 1 && op === "font-read") {
              return new Promise((_resolve, reject) => { rejectFont = reject; });
            }
            if (op === "font-read") {
              return Promise.resolve({ bytes: new Uint8Array([42]), contentType: "font/ttf" });
            }
            if (op === "open") {
              return Promise.resolve({ documentId: `font-hang-${idx}-${path.basename(fields.path)}`, suite: "presentation", path: fields.path });
            }
            return Promise.resolve({});
          },
        };
      },
    });
    const fontCtrl = createLiveStageController();
    const fontDocs = new Map();
    const fontHandlers = createLiveStageSessionHandlers({
      dataDir: root,
      blankPptxUrl: new URL("../../host/assets/blank.pptx", import.meta.url),
      service: fontHangService,
      docs: fontDocs,
      liveStageController: fontCtrl,
      closeTimeoutMs: 50,
    });
    const fontStage = await fontCtrl.open(fontHandlers.createSession, fontHandlers.cleanupLateSession);
    const wedgedStageFont = fontHangService.font("stage-font-1", { sessionId: fontStage.sessionId });
    await new Promise(resolve => setTimeout(resolve, 15));
    const fontCloseStart = Date.now();
    const closingAfterStageFont = fontCtrl.close(fontStage.sessionId, id => fontHandlers.teardownActiveSession(id));
    const finalAfterStageFont = fontHangService.open(file2);
    await Promise.all([
      assert.rejects(wedgedStageFont, err => err?.code === "LIVE_STAGE_TIMEOUT"),
      assert.rejects(closingAfterStageFont, err => err?.code === "LIVE_STAGE_TIMEOUT"),
    ]);
    assert.equal(fontRecycled, true, "wedged live stage font-read must recycle KitClient on closeTimeoutMs");
    assert.equal((await finalAfterStageFont).documentId, "font-hang-2-Final.pptx");
    assert.equal((await fontHangService.font("normal-font")).status, 200);
    assert.equal(fontLaunches, 2);
    assert.ok(Date.now() - fontCloseStart < 500, "final PPTX must open promptly after wedged stage font-read");
    await assert.rejects(stat(fontStage.directory), { code: "ENOENT" });
  }

  // R17 P1-2 & R18 P2-2: Live stage `service.fontCatalog({ sessionId })` MUST be bound to the stage's
  // close deadline even when final PPTX `service.open(file2)` is PROVABLY enqueued on `#queue` BEFORE
  // `closeSession()` (verified with explicit `font-catalog` active signal + post-`statFile` enqueue signal)!
  {
    const { lstat: realLstat } = await import("node:fs/promises");
    let fcLaunches = 0;
    let fcChild1;
    let fcChild2;
    const fcEntered = Promise.withResolvers();
    const finalStatDone = Promise.withResolvers();
    t.after(() => {
      try { fcChild1?.kill("SIGKILL"); } catch {}
      try { fcChild2?.kill("SIGKILL"); } catch {}
    });
    const fcService = new OfflineService({
      binary: "/unused",
      userData: root,
      exclusive: true,
      async statFile(p, opts) {
        const res = await realLstat(p, opts);
        if (p.endsWith("Final.pptx")) finalStatDone.resolve();
        return res;
      },
      launch() {
        fcLaunches += 1;
        if (fcLaunches === 1) {
          const hangFontCatalogScript = `
            const send = obj => {
              const payload = Buffer.from(JSON.stringify(obj), "utf8");
              const header = Buffer.alloc(4);
              header.writeUInt32BE(payload.length, 0);
              process.stdout.write(Buffer.concat([header, payload]));
            };
            send({ ready: true, protocolVersion: "5", capabilities: ["documentClose"] });
            let buf = Buffer.alloc(0);
            process.stdin.on("data", chunk => {
              buf = Buffer.concat([buf, chunk]);
              while (buf.length >= 4) {
                const len = buf.readUInt32BE(0);
                if (buf.length < 4 + len) break;
                const msg = JSON.parse(buf.subarray(4, 4 + len).toString("utf8"));
                buf = buf.subarray(4 + len);
                if (msg.op === "open") send({ id: msg.id, ok: true, documentId: "fc-stage-1", suite: "presentation", path: msg.path });
                else if (msg.op === "font-catalog") process.stderr.write("FC_ENTERED\\n");
              }
            });
          `;
          fcChild1 = spawn(process.execPath, ["-e", hangFontCatalogScript], {
            stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
          });
          fcChild1.stderr.on("data", chunk => {
            if (chunk.toString("utf8").includes("FC_ENTERED")) fcEntered.resolve();
          });
          return new KitClient(fcChild1, { timeoutMs: 500, forceKillMs: 60 });
        }
        const okScript = `
          const send = obj => {
            const payload = Buffer.from(JSON.stringify(obj), "utf8");
            const header = Buffer.alloc(4);
            header.writeUInt32BE(payload.length, 0);
            process.stdout.write(Buffer.concat([header, payload]));
          };
          send({ ready: true, protocolVersion: "5", capabilities: ["documentClose"] });
          let buf = Buffer.alloc(0);
          process.stdin.on("data", chunk => {
            buf = Buffer.concat([buf, chunk]);
            while (buf.length >= 4) {
              const len = buf.readUInt32BE(0);
              if (buf.length < 4 + len) break;
              const msg = JSON.parse(buf.subarray(4, 4 + len).toString("utf8"));
              buf = buf.subarray(4 + len);
              if (msg.op === "open") send({ id: msg.id, ok: true, documentId: "fc-final-" + require("node:path").basename(msg.path), suite: "presentation", path: msg.path });
              else send({ id: msg.id, ok: true });
            }
          });
        `;
        fcChild2 = spawn(process.execPath, ["-e", okScript], {
          stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
        });
        return new KitClient(fcChild2, { timeoutMs: 5_000, forceKillMs: 60 });
      },
    });
    const fcCtrl = createLiveStageController();
    const fcDocs = new Map();
    const fcHandlers = createLiveStageSessionHandlers({
      dataDir: root,
      blankPptxUrl: new URL("../../host/assets/blank.pptx", import.meta.url),
      service: fcService,
      docs: fcDocs,
      liveStageController: fcCtrl,
      closeTimeoutMs: 40,
    });
    try {
      const fcStage = await fcCtrl.open(fcHandlers.createSession, fcHandlers.cleanupLateSession);
      const wedgedCatalog = fcService.fontCatalog({ sessionId: fcStage.sessionId });
      await fcEntered.promise;
      const fcStart = Date.now();
      const closingAfterCatalog = fcCtrl.close(fcStage.sessionId, id => fcHandlers.teardownActiveSession(id));
      await Promise.all([
        assert.rejects(wedgedCatalog, err => err?.code === "LIVE_STAGE_TIMEOUT"),
        assert.rejects(closingAfterCatalog, err => err?.code === "LIVE_STAGE_TIMEOUT"),
      ]);
      // Next session on the exclusive service immediately launches a replacement real KitClient!
      const nextAfterClose = await fcService.open(file2);
      await finalStatDone.promise;
      assert.equal(nextAfterClose.documentId, "fc-final-Final.pptx");
      assert.equal(fcLaunches, 2);
      assert.ok(Date.now() - fcStart < 350, `expected bounded font-catalog recycle < 350ms (got ${Date.now() - fcStart}ms)`);
      await assert.rejects(stat(fcStage.directory), { code: "ENOENT" });
    } finally {
      await fcService.close();
    }
  }

  // R17 P2: When `#bind()` on a replacement Kit completes AFTER `closeSession()` was requested
  // (within timeoutMs), `#run()` MUST abort BEFORE dispatching `store` (exact RPC order: open -> close, zero store)!
  {
    let bindCloseLaunches = 0;
    let firstClient;
    const rpcLog = [];
    const bindGate = Promise.withResolvers();
    const enteredBind = Promise.withResolvers();
    const bindCloseService = new OfflineService({
      binary: "/unused",
      userData: root,
      exclusive: true,
      launch() {
        bindCloseLaunches += 1;
        const idx = bindCloseLaunches;
        if (idx === 1) {
          firstClient = {
            ready: Promise.resolve({ capabilities: ["documentClose"] }),
            failed: false,
            async close() { firstClient.failed = true; },
            async request(op, fields) {
              if (op === "open") return { documentId: "bc-1", suite: "presentation", path: fields.path };
              return {};
            },
          };
          return firstClient;
        }
        return {
          ready: Promise.resolve({ capabilities: ["documentClose"] }),
          failed: false,
          async close() {},
          store() {
            rpcLog.push("store");
            return Promise.resolve({ reference: "unexpected" });
          },
          async request(op, fields) {
            rpcLog.push(op);
            if (op === "open") {
              enteredBind.resolve();
              await bindGate.promise;
              return { documentId: "bc-rebound", suite: "presentation", path: fields.path };
            }
            return {};
          },
        };
      },
    });
    const bcStage = await bindCloseService.open(file1);
    firstClient.failed = true;
    const storeDuringRebind = bindCloseService.store(bcStage.sessionId, { extension: "png", kind: "image" }, new Uint8Array([9]));
    await enteredBind.promise;
    const closingDuringRebind = bindCloseService.closeSession(bcStage.sessionId, { timeoutMs: 250 });
    bindGate.resolve();
    await assert.rejects(storeDuringRebind, /Document session is closing/);
    await closingDuringRebind;
    assert.deepEqual(rpcLog, ["open", "close"], "must NOT send store RPC after #bind returns while session is closing");
  }

  // Aborting during realpath OR during fileIdentity (lstat) MUST NOT launch a new KitClient OR close an already-connected healthy shared KitClient!
  const { lstat: realLstat, realpath: realRealpath } = await import("node:fs/promises");
  const realpathGate = Promise.withResolvers();
  const lstatGate = Promise.withResolvers();
  let pauseRealpath = false;
  let pauseLstat = false;
  let preConnectLaunches = 0;
  let healthyCloses = 0;
  const controlledService = new OfflineService({
    binary: "/unused",
    userData: root,
    async resolvePath(p) {
      if (pauseRealpath) await realpathGate.promise;
      return realRealpath(p);
    },
    async statFile(p, opts) {
      if (pauseLstat) await lstatGate.promise;
      return realLstat(p, opts);
    },
    launch() {
      preConnectLaunches += 1;
      return {
        ready: Promise.resolve(),
        failed: false,
        async close() { healthyCloses += 1; },
        request: async (op, fields) => op === "font-read"
          ? { bytes: new Uint8Array([9]), contentType: "font/ttf" }
          : { documentId: `doc-ok-${preConnectLaunches}`, suite: "presentation", path: fields.path },
      };
    },
  });
  // (a) Abort during a PERMANENTLY HUNG realpath BEFORE KitClient has ever been launched:
  //     launchCount must remain 0 AND subsequent font() / open(file2) must succeed WITHOUT releasing realpathGate!
  pauseRealpath = true;
  const rpController = new AbortController();
  const rpOpen = controlledService.open(file1, { signal: rpController.signal });
  await new Promise(resolve => setTimeout(resolve, 10));
  rpController.abort(new DOMException("Cancelled in realpath", "AbortError"));
  await assert.rejects(rpOpen, { name: "AbortError" });
  assert.equal(preConnectLaunches, 0, "abort during realpath must not launch KitClient");
  pauseRealpath = false;

  // (b) Establish a healthy shared KitClient via font(), then abort during a PERMANENTLY HUNG fileIdentity (lstat):
  //     the healthy shared KitClient MUST NOT be closed AND subsequent font() / open(file2) must proceed immediately
  //     WITHOUT ever resolving lstatGate!
  assert.equal((await controlledService.font("f-1")).status, 200);
  assert.equal(preConnectLaunches, 1);
  pauseLstat = true;
  const statController = new AbortController();
  const statOpen = controlledService.open(file1, { signal: statController.signal });
  await new Promise(resolve => setTimeout(resolve, 10));
  statController.abort(new DOMException("Cancelled in fileIdentity", "AbortError"));
  await assert.rejects(statOpen, { name: "AbortError" });
  assert.equal(healthyCloses, 0, "abort during fileIdentity must NOT close healthy shared KitClient");
  pauseLstat = false;
  // Subsequent font() AND open(file2) complete immediately even though BOTH realpathGate and lstatGate are STILL unresolved!
  assert.equal((await controlledService.font("f-2")).status, 200);
  const openAfterHung = await controlledService.open(file2);
  assert.equal(openAfterHung.documentId, "doc-ok-1");
  assert.equal(healthyCloses, 0);
  assert.equal(preConnectLaunches, 1);

  // (c) Same-path closeSession() + reopen race WITHOUT signal: `open(file2)` while `closeSession` is
  //     removing the last view MUST still run `statFile` outside `#queue`, so subsequent `font()` is NEVER blocked!
  const raceStatGate = Promise.withResolvers();
  let pauseRaceStat = false;
  const raceService = new OfflineService({
    binary: "/unused",
    userData: root,
    async statFile(p, opts) {
      if (pauseRaceStat) await raceStatGate.promise;
      return realLstat(p, opts);
    },
    launch() {
      return {
        ready: Promise.resolve({ capabilities: ["documentClose"] }),
        failed: false,
        async close() {},
        request: async (op, fields) => op === "font-read"
          ? { bytes: new Uint8Array([7]), contentType: "font/ttf" }
          : op === "close"
            ? {}
            : { documentId: "doc-race", suite: "presentation", path: fields.path },
      };
    },
  });
  const firstView = await raceService.open(file2);
  pauseRaceStat = true;
  const closingLastView = raceService.closeSession(firstView.sessionId);
  const reopeningSamePath = raceService.open(file2); // NO signal!
  await closingLastView;
  // Even while reopeningSamePath is stuck on statFile, font() MUST complete immediately without being blocked on #queue!
  const fontDuringRace = await raceService.font("f-race");
  assert.equal(fontDuringRace.status, 200);
  pauseRaceStat = false;
  raceStatGate.resolve();
  assert.equal((await reopeningSamePath).documentId, "doc-race");

  realpathGate.resolve();
  lstatGate.resolve();
});

test("sweepStaleScratchDirs removes deck scratch directories and refuses symlinks", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "officedex-sweep-test-"));
  const outside = await mkdtemp(path.join(tmpdir(), "officedex-sweep-outside-"));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  await mkdir(path.join(root, "deck-live-stage-abc"));
  await writeFile(path.join(root, "deck-live-stage-abc", "LiveStage.pptx"), "x");
  await mkdir(path.join(root, "deck-demo-xyz"));
  await mkdir(path.join(root, "keep-user-data"));
  await symlink(outside, path.join(root, "deck-live-stage-link"));

  const removed = await sweepStaleScratchDirs(root);
  assert.equal(removed, 2);
  await assert.rejects(stat(path.join(root, "deck-live-stage-abc")), { code: "ENOENT" });
  await assert.rejects(stat(path.join(root, "deck-demo-xyz")), { code: "ENOENT" });
  assert.ok((await stat(path.join(root, "keep-user-data"))).isDirectory());
  assert.ok((await stat(outside)).isDirectory());
});

test("editor-port + production mount.mjs documentPort.onmessage/pendingCalls preserve unprefixed LIVE_STAGE_QUOTA_EXCEEDED through drawLivePresentationSlide", async t => {
  const { EventEmitter } = await import("node:events");
  const { attachEditorPort } = await import("../editor-port.mjs");
  const { drawLivePresentationSlide } = await import("../../editor/svg-slide-host.mjs");

  const prevWindow = globalThis.window;
  const prevParent = globalThis.parent;
  const prevLocation = globalThis.location;
  const prevDocument = globalThis.document;
  const windowBus = new EventEmitter();
  const fakeParent = { postMessage() {} };
  const sessionToken = "quota-mount-wiring-1";
  globalThis.location = { origin: "https://offline.shimo-office.local", search: `?session=${sessionToken}` };
  globalThis.parent = fakeParent;
  globalThis.document = { documentElement: { dataset: {} }, querySelector: () => ({ textContent: "" }) };
  globalThis.window = {
    addEventListener: (type, fn) => windowBus.on(type, fn),
    removeEventListener: (type, fn) => windowBus.off(type, fn),
  };
  t.after(() => {
    if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
    if (prevParent === undefined) delete globalThis.parent; else globalThis.parent = prevParent;
    if (prevLocation === undefined) delete globalThis.location; else globalThis.location = prevLocation;
    if (prevDocument === undefined) delete globalThis.document; else globalThis.document = prevDocument;
  });

  // Import a fresh instance of production mount.mjs so its real `connect` listener attaches to `window`.
  const mountMod = await import(`../../editor/mount.mjs?quotaWiringTest=${Date.now()}`);

  // Electron MessagePortMain delivers `{ data }` payloads on `"message"` events;
  // browser MessagePort inside mount.mjs receives `{ data }` on `onmessage`.
  const port1 = new EventEmitter();
  const port2 = {
    onmessage: null,
    postMessage(data) { queueMicrotask(() => port1.emit("message", { data })); },
    start() {},
    close() {},
  };
  port1.start = () => {};
  port1.close = () => port1.emit("close");
  port1.postMessage = data => queueMicrotask(() => port2.onmessage?.({ data }));

  // Trigger an UNPREFIXED quota error from `chargeLiveStageMedia` so ONLY structured `errorCode`
  // propagation across `editor-port.mjs` -> `mount.mjs` `documentPort.onmessage` -> `pendingCalls`
  // can preserve `LIVE_STAGE_QUOTA_EXCEEDED` (text prefix fallback cannot mask a broken wiring!).
  const doc = {
    opened: { sessionId: sessionToken, suite: "presentation", content: "" },
    liveStage: "/tmp/quota-port-1",
    chargeLiveStageMedia() {
      const err = new Error("media budget exhausted");
      err.code = "LIVE_STAGE_QUOTA_EXCEEDED";
      throw err;
    },
  };
  const bootstrapRejected = Promise.withResolvers();
  const prevConsoleError = console.error;
  console.error = (...args) => {
    if (String(args[0]?.message ?? args[0]) === "test-bootstrap-stop") return;
    prevConsoleError(...args);
  };
  t.after(() => {
    console.error = prevConsoleError;
  });
  const service = {
    content: () => {
      bootstrapRejected.resolve();
      return Promise.reject(new Error("test-bootstrap-stop"));
    },
    store: async () => ({ reference: "ref-should-not-run" }),
  };
  attachEditorPort(port1, service, doc, async () => ({}), false, async msg => {
    if (msg?.type === "stageProgress" && msg?.phase === "preparing") {
      // Mirror Main's real async cover-ACK timer expiring before Shell responds.
      await new Promise(resolve => setTimeout(resolve, 15));
      const err = new Error("LIVE_STAGE_SLIDE_ERROR: Static cover was not acknowledged (timeout)");
      err.code = "LIVE_STAGE_SLIDE_ERROR";
      err.untouched = true;
      throw err;
    }
  });
  try {
    // Hand port2 to production mount.mjs via the exact `kit:port` window message handshake.
    windowBus.emit("message", {
      origin: "https://workspace.officedex.local",
      source: fakeParent,
      data: { type: "kit:port", sessionId: sessionToken },
      ports: [port2],
    });
    assert.equal(typeof port2.onmessage, "function", "production mount.mjs must attach documentPort.onmessage");

    // R56 P2-1 & R57 P3-2: Real end-to-end `mount.mjs` `reportLiveStageProgress` -> `pendingCalls` ->
    // `MessagePort` -> `editor-port.mjs` -> async ACK timeout -> `documentPort.onmessage` -> `pendingCalls`
    // rejection round-trip MUST preserve BOTH `code: "LIVE_STAGE_SLIDE_ERROR"` AND `untouched: true`!
    let progressErr;
    try {
      await mountMod.reportLiveStageProgress({
        drawId: "draw-timeout-1",
        slide: 2,
        phase: "preparing",
      });
    } catch (error) {
      progressErr = error;
    }
    assert.ok(progressErr instanceof Error);
    assert.equal(progressErr.code, "LIVE_STAGE_SLIDE_ERROR");
    assert.equal(progressErr.untouched, true);

    // Invoke production `mount.mjs` `storeMedia()` -> sends `store` over `documentPort` ->
    // `editor-port.mjs` rejects with `{ ok: false, error: "media budget exhausted", errorCode: "LIVE_STAGE_QUOTA_EXCEEDED" }` ->
    // production `mount.mjs` `pendingCalls` MUST reject with `err.code === "LIVE_STAGE_QUOTA_EXCEEDED"`!
    let storeErr;
    try {
      await mountMod.storeMedia({ bytes: new Uint8Array([1, 2, 3, 4]), extension: "png", kind: "image" });
    } catch (error) {
      storeErr = error;
    }
    assert.ok(storeErr instanceof Error);
    assert.equal(storeErr.message, "media budget exhausted");
    assert.equal(storeErr.code, "LIVE_STAGE_QUOTA_EXCEEDED");

    // R43 P3-3: `editorCommand` (`workspace-editor.mjs`) preserves `untouched: true` on error replies from the editor.
    const { editorCommand } = await import("../workspace-editor.mjs");
    const untouchedPort = new EventEmitter();
    untouchedPort.postMessage = msg => {
      queueMicrotask(() => {
        untouchedPort.emit("message", {
          data: {
            id: msg.id,
            ok: false,
            error: "LIVE_STAGE_SLIDE_ERROR: Missing required drawId for stage.drawSlide",
            errorCode: "LIVE_STAGE_SLIDE_ERROR",
            untouched: true,
          },
        });
      });
    };
    await assert.rejects(
      () => editorCommand(untouchedPort, { method: "stage.drawSlide", slide: 1, svg: "<svg/>" }, 500),
      err => err?.code === "LIVE_STAGE_SLIDE_ERROR" && err?.untouched === true,
    );

    const shapes = { items: [], load() {} };
    const slide = { id: "s1", load() {}, shapes, background: { fill: { clear() {} } } };
    const ctx = { presentation: { slides: { getCount: () => ({ value: 1 }), getItemAt: () => slide } }, sync: async () => {} };
    await assert.rejects(
      drawLivePresentationSlide(
        { getJsApi: () => ({ PowerPoint: { run: cb => cb(ctx) } }) },
        { slide: 1, svg: "<svg><rect width='10' height='10'/></svg>" },
        {
          host: {
            compile: async () => ({ ir: { nodes: [{ kind: "shape", id: "r1" }] }, diagnostics: [] }),
            apply: async () => { throw storeErr; },
          },
          beatMs: 0,
        },
      ),
      err => err?.code === "LIVE_STAGE_QUOTA_EXCEEDED",
    );
  } finally {
    await bootstrapRejected.promise;
    await new Promise(resolve => setTimeout(resolve, 10));
    port1.close();
  }
});

test("OfflineService enforces exclusive isolation for bounded closeSession with real KitClient and beginShutdown honors bounded drain timeout", async t => {
  const { spawn } = await import("node:child_process");
  const { KitClient } = await import("../../../packages/kit-host/src/client.mjs");
  const { OfflineService } = await import("../../../packages/kit-host/src/offline-service.mjs");
  const dir = await mkdtemp(path.join(tmpdir(), "officedex-r27-exclusive-"));
  const normalFile = path.join(dir, "normal.docx");
  const stageFile = path.join(dir, "stage.pptx");
  const stageFile2 = path.join(dir, "stage2.pptx");
  await writeFile(normalFile, "docx");
  await writeFile(stageFile, "pptx");
  await writeFile(stageFile2, "pptx2");

  const spawned = [];
  t.after(() => {
    for (const child of spawned) {
      try { child.kill("SIGKILL"); } catch {}
    }
  });

  const spawnMockKit = ({ hangClose = false } = {}) => {
    const script = `
      const send = obj => {
        const payload = Buffer.from(JSON.stringify(obj), "utf8");
        const header = Buffer.alloc(4);
        header.writeUInt32BE(payload.length, 0);
        process.stdout.write(Buffer.concat([header, payload]));
      };
      send({ ready: true, protocolVersion: "5", capabilities: ["documentClose"] });
      let buf = Buffer.alloc(0);
      process.stdin.on("data", chunk => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 4) {
          const len = buf.readUInt32BE(0);
          if (buf.length < 4 + len) break;
          const msg = JSON.parse(buf.subarray(4, 4 + len).toString("utf8"));
          buf = buf.subarray(4 + len);
          if (msg.op === "open") send({ id: msg.id, ok: true, documentId: "doc-" + require("node:path").basename(msg.path), suite: msg.path.endsWith(".pptx") ? "presentation" : "word", path: msg.path });
          else if (msg.op === "close" && ${hangClose}) { /* deliberately hang close RPC */ }
          else send({ id: msg.id, ok: true, content: { ok: true } });
        }
      });
    `;
    const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"] });
    spawned.push(child);
    return new KitClient(child, { timeoutMs: 60_000, forceKillMs: 80 });
  };

  // 1. Shared (non-exclusive) OfflineService MUST refuse bounded closeSession({ timeoutMs }) upfront,
  //    preventing a hung stage RPC from ever wedging a shared real KitClient queue.
  const normalService = new OfflineService({
    binary: "/unused",
    userData: path.join(dir, "shared"),
    launch: () => spawnMockKit({ hangClose: false }),
  });
  let stageLaunches = 0;
  const stageService = new OfflineService({
    binary: "/unused",
    userData: path.join(dir, "stage"),
    exclusive: true,
    launch: () => {
      stageLaunches += 1;
      return spawnMockKit({ hangClose: stageLaunches === 1 });
    },
  });
  try {
    const normal = await normalService.open(normalFile);
    await assert.rejects(
      normalService.closeSession(normal.sessionId, { timeoutMs: 40 }),
      /exclusive OfflineService/i,
    );

    // 2. Exclusive stageService rejects a 2nd concurrent open while 1 session is active.
    const stage = await stageService.open(stageFile);
    await assert.rejects(
      stageService.open(stageFile2),
      /Exclusive OfflineService already has an active session/i,
    );

    // 3. When stageService's real KitClient hangs on `close`, bounded closeSession times out at ~60ms
    //    and kills stageService's wedged real KitClient, while normalService's real KitClient continues
    //    serving normal document RPCs immediately with ZERO blocking!
    const t0 = performance.now();
    await assert.rejects(
      stageService.closeSession(stage.sessionId, { timeoutMs: 60 }),
      err => err?.code === "LIVE_STAGE_TIMEOUT",
    );
    assert.ok(performance.now() - t0 < 250, "exclusive bounded closeSession must settle promptly");
    const normalContent = await normalService.content(normal.sessionId);
    assert.equal(normalContent.ok, true);
    // And stageService automatically launches a healthy replacement real KitClient on next open!
    const reopened = await stageService.open(stageFile2);
    assert.equal(stageLaunches, 2);
    await stageService.closeSession(reopened.sessionId, { timeoutMs: 500 });
  } finally {
    await Promise.allSettled([normalService.close(), stageService.close()]);
    await rm(dir, { recursive: true, force: true });
  }

  // 4. R27 P2-3: When a timed-out `open()` left a permanently hung `mkdtemp` in `pendingCleanups`,
  //    `beginShutdown()` MUST still complete within its bounded drain timeout (reporting `LIVE_STAGE_TIMEOUT`)
  //    so Electron `before-quit` can proceed to close Kit & Host cleanly (residual dirs swept on next launch).
  const hungCtrl = createLiveStageController();
  const hungDocs = new Map();
  const hungHandlers = createLiveStageSessionHandlers({
    dataDir: dir,
    blankPptxUrl: new URL("../../host/assets/blank.pptx", import.meta.url),
    docs: hungDocs,
    liveStageController: hungCtrl,
    service: { open: async () => ({ sessionId: "unused", suite: "presentation" }), closeSession: async () => {} },
    mkdtempFn: () => new Promise(() => {}),
  });
  await assert.rejects(
    hungCtrl.open(hungHandlers.createSession, hungHandlers.cleanupLateSession, {
      requestId: "req-hung-mkdtemp",
      timeoutMs: 30,
    }),
    err => err?.code === "LIVE_STAGE_TIMEOUT",
  );
  assert.equal(hungCtrl.state, "idle");
  const shutdownStart = performance.now();
  await assert.rejects(
    hungCtrl.beginShutdown(async () => {}, { timeoutMs: 60 }),
    err => err?.code === "LIVE_STAGE_TIMEOUT" && /pending cleanup/i.test(err.message),
  );
  assert.ok(
    performance.now() - shutdownStart < 250,
    `beginShutdown must not hang forever on a wedged mkdtemp, took ${Math.round(performance.now() - shutdownStart)}ms`,
  );

  // 5. R28 P2-2: A permanently hung `rmFn` MUST NOT lock the live-stage slot in `closing` for the rest
  //    of the app lifetime; once Kit closes and `rmTimeoutMs` elapses, the slot releases to `idle`,
  //    subsequent `open()` calls succeed natively, and `beginShutdown()` still completes bounded!
  const rmCtrl = createLiveStageController();
  const rmDocs = new Map();
  let rmSessionSeq = 0;
  let kitCloses = 0;
  const rmHandlers = createLiveStageSessionHandlers({
    dataDir: dir,
    blankPptxUrl: new URL("../../host/assets/blank.pptx", import.meta.url),
    docs: rmDocs,
    liveStageController: rmCtrl,
    closeTimeoutMs: 40,
    rmTimeoutMs: 40,
    mkdtempFn: async prefix => `${prefix}hung-rm-${++rmSessionSeq}`,
    readFileFn: async () => Buffer.from("pptx"),
    writeFileFn: async () => {},
    rmFn: () => new Promise(() => {}),
    service: {
      open: async () => ({ sessionId: `rm-stage-${rmSessionSeq}`, suite: "presentation" }),
      closeSession: async () => { kitCloses += 1; },
    },
  });
  const firstRmStage = await rmCtrl.open(rmHandlers.createSession, rmHandlers.cleanupLateSession, { requestId: "rm-1" });
  const closeRmStart = performance.now();
  await assert.rejects(
    rmCtrl.close(firstRmStage.sessionId, id => rmHandlers.teardownActiveSession(id)),
    err => err?.code === "LIVE_STAGE_TIMEOUT",
  );
  assert.ok(performance.now() - closeRmStart < 200, "hung rmFn must detach after rmTimeoutMs");
  assert.equal(kitCloses, 1, "Kit session must have closed before slot release");
  assert.equal(rmCtrl.state, "idle", "live-stage slot must return to idle despite hung rmFn");
  // Next two live-stage opens MUST succeed natively instead of timing out!
  const secondRmStage = await rmCtrl.open(rmHandlers.createSession, rmHandlers.cleanupLateSession, { requestId: "rm-2", timeoutMs: 200 });
  assert.equal(secondRmStage.sessionId, "rm-stage-2");
  await assert.rejects(
    rmCtrl.close(secondRmStage.sessionId, id => rmHandlers.teardownActiveSession(id)),
    err => err?.code === "LIVE_STAGE_TIMEOUT",
  );
  const thirdRmStage = await rmCtrl.open(rmHandlers.createSession, rmHandlers.cleanupLateSession, { requestId: "rm-3", timeoutMs: 200 });
  assert.equal(thirdRmStage.sessionId, "rm-stage-3");
  const rmShutdownStart = performance.now();
  await assert.rejects(
    rmCtrl.beginShutdown(id => rmHandlers.teardownActiveSession(id), { timeoutMs: 80 }),
    err => err?.code === "LIVE_STAGE_TIMEOUT" || (err instanceof AggregateError && err.errors.some(e => e?.code === "LIVE_STAGE_TIMEOUT")),
  );
  assert.ok(performance.now() - rmShutdownStart < 300, "beginShutdown must remain bounded with detached hung rmFn");
});
