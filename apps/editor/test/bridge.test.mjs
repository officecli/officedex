import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { JSDOM } from "jsdom";
import {
  AgentMutationGuard,
  EditQueue,
  EditorAgentBridge,
  applySingleLineToolbar,
  decideWriterFitWidthAction,
  installWriterAdaptiveFitWidthZoom,
  mediaBuffer,
  sheetCalculationMetadata,
  toolbarOptions,
} from "../mount.mjs";

test("only a standalone Sheet calculation cache update leaves the save indicator unchanged", () => {
  const cache = '1t:1r@1j@T0$1d:3@1#17@13@De:3@3#9@1# 0 1 2["$2ev","$2ef","$2et"] 0 1["$mspread-custom-calc-csr","G:Ldy0t"]';
  assert.equal(sheetCalculationMetadata(cache), true);
  const multiSheet = cache.replace('"G:Ldy0t"', '"G:Ldy0t","$9csr-Ldy0t*1","G:other"');
  assert.equal(sheetCalculationMetadata(multiSheet), true);
  assert.equal(sheetCalculationMetadata(multiSheet.replace('"$2ev"', '"P*20"')), false);
  assert.equal(sheetCalculationMetadata(cache.replace('] 0 1[', ']17@13@De:3@4#9@7# 0 1 2["$2ev","$2ef","$2et"] 0 1[')), true);
  assert.equal(sheetCalculationMetadata(cache + '["P:cell edit"]'), false);
  assert.equal(sheetCalculationMetadata(cache.replace("$2ev", "$2ex")), false);
  const recalculated = '3u:3s@3m@T0$3g:3@1#1y@1u@Ds:3@1#9@1# 0 1 23@1#9@1# 1 2 3["$2ev*12","$2et","$2ef","$2ev*32"]1a@16@De:3@1#9@1# 0 1 2["$2ev*13","$2et","$2ef"] 0["G:KT6rr"]';
  assert.equal(sheetCalculationMetadata(recalculated), true);
  assert.equal(sheetCalculationMetadata(recalculated.replace('"$2ev*32"', '"P:changed cell"')), false);
  assert.equal(sheetCalculationMetadata(recalculated.replace('"$2ev*32"', '"$8eformula"')), false);
});

test("uploads from a remounted sheet accept foreign buffers and isolate subviews", () => {
  const bytes = runInNewContext("Uint8Array.from([1,2,3,4])");
  assert.deepEqual([...new Uint8Array(mediaBuffer(bytes.buffer))], [1, 2, 3, 4]);
  assert.deepEqual([...new Uint8Array(mediaBuffer(bytes.subarray(1, 3)))], [2, 3]);
  assert.equal(bytes.byteLength, 4);
  assert.throws(() => mediaBuffer({ byteLength: 4 }), TypeError);
});

test("remount reads a fresh snapshot when the SDK emits a late changeset", async () => {
  const calls = [];
  const queue = new EditQueue(async method => {
    calls.push(method);
    if (calls.length === 1) void queue.apply("late");
    return calls.length;
  });
  assert.equal(await queue.bootstrap(), 3);
  assert.deepEqual(calls, ["bootstrap", "apply", "bootstrap"]);
});

test("an unacknowledged change requires reopening before further writes", async () => {
  const calls = [];
  const queue = new EditQueue(async method => { calls.push(method); throw new Error("lost ack"); });
  await assert.rejects(queue.apply("first"), /Reopen.*lost ack/);
  await assert.rejects(queue.apply("dependent"), /Reopen/);
  await assert.rejects(queue.save(), /Reopen/);
  assert.deepEqual(calls, ["apply"]);
});

test("the change queue can wait for a delayed Sheet notification before draining it", async () => {
  const ack = Promise.withResolvers();
  const queue = new EditQueue(() => ack.promise);
  const change = queue.waitForChange(queue.revision);
  const applied = queue.apply("delayed");
  await change;
  assert.equal(queue.revision, 1);
  ack.resolve();
  await queue.drain();
  await applied;
  await queue.waitForChange(queue.revision, 1);
  assert.equal(queue.revision, 1);
});

test("a timed-out mutation returns uncertainty and blocks further agent writes after a late change", async () => {
  const queue = new EditQueue(async () => {});
  const guard = new AgentMutationGuard();
  let writes = 0;
  const bridge = { execute(_command, start) { start(); writes++; return { noChanges: false }; }, prepare() {} };
  const wait = { get revision() { return queue.revision; },
    waitForChange: revision => queue.waitForChange(revision, 1), drain: () => queue.drain() };
  const first = await guard.run(bridge, wait, {});
  assert.equal(first.uncertain, true);
  assert.equal(first.retryable, false);
  assert.equal(first.noChanges, undefined);
  await queue.apply("late acknowledgement");
  assert.deepEqual(await guard.run(bridge, wait, {}), first);
  assert.equal(writes, 1);
});

test("a preflight rejection or proven no-op leaves later edits available", async () => {
  const queue = new EditQueue(async () => {});
  const guard = new AgentMutationGuard();
  const bridge = { execute(command, start) {
    if (command === "stale") throw new Error("stale target");
    if (command === "same") return { noChanges: true };
    start();
    void queue.apply("write");
    return { noChanges: false };
  }, prepare() {} };
  await assert.rejects(guard.run(bridge, queue, "stale"), /stale target/);
  assert.deepEqual(await guard.run(bridge, queue, "same"), { noChanges: true });
  assert.deepEqual(await guard.run(bridge, queue, "write"), { noChanges: false });
});

test("a Sheet row edit that applies and then throws blocks replay of the same edit", async () => {
  const queue = new EditQueue(async () => {});
  const guard = new AgentMutationGuard();
  let inserts = 0;
  const sheet = { rowCount: 20, addRows(index, count, direction) {
    assert.deepEqual([index, count, direction], [5, 2, "up"]);
    inserts++;
    this.rowCount += count;
    void queue.apply("rows inserted");
    throw new Error("SDK threw after inserting rows");
  } };
  const bridge = new EditorAgentBridge({ suite: "sheet", api: { sheet: { activeSheet: sheet } } }, assert.fail, assert.fail);
  const command = { method: "agent.exec", tool: "sheet.editRows", args: { action: "insert", index: 5, count: 2 } };
  const failure = await guard.run(bridge, queue, command);
  await queue.drain();
  assert.equal(failure.uncertain, true);
  assert.equal(failure.retryable, false);
  assert.deepEqual(await guard.run(bridge, queue, command), failure);
  assert.equal(inserts, 1);
  assert.equal(sheet.rowCount, 22);
});

test("Sheet layout no-ops require a confirmed setting on the same worksheet revision", async () => {
  const queue = new EditQueue(async () => {});
  const guard = new AgentMutationGuard();
  const calls = [];
  const worksheet = id => ({
    id, rowCount: 40, columnCount: 20,
    setColumnsWidth(widths) { calls.push([id, widths]); return queue.apply("width"); },
    setFrozenRowCount(count) { calls.push([id, count]); return queue.apply("freeze"); },
  });
  const api = { activeSheet: worksheet("one") };
  const mount = () => new EditorAgentBridge({ suite: "sheet", api: { sheet: api }, prepare() {},
    getUndoRedoState: () => ({ canUndo: false, canRedo: false }), getZoom: () => 100,
  }, async () => {}, assert.fail);
  let bridge = mount();
  const execute = (tool, args) => guard.run(bridge, queue, { method: "agent.exec", tool, args });
  const columns = [{ column: 0, width: 150 }, { column: 2, width: 128 }];
  assert.deepEqual(await execute("sheet.setColumnsWidth", { columns }), { noChanges: false });
  assert.deepEqual(await execute("sheet.setColumnsWidth", { columns: [...columns].reverse() }), { noChanges: true });
  await queue.apply("manual layout change");
  assert.deepEqual(await execute("sheet.setColumnsWidth", { columns }), { noChanges: false });
  assert.deepEqual(await execute("sheet.setFrozenRowCount", { count: 0 }), { noChanges: false });
  assert.deepEqual(await execute("sheet.setFrozenRowCount", { count: 0 }), { noChanges: true });
  api.activeSheet = worksheet("two");
  assert.deepEqual(await execute("sheet.setFrozenRowCount", { count: 0 }), { noChanges: false });
  bridge = mount();
  assert.deepEqual(await execute("sheet.setFrozenRowCount", { count: 0 }), { noChanges: false });
  assert.deepEqual(calls, [["one", columns], ["one", columns], ["one", 0], ["two", 0], ["two", 0]]);
});

test("save waits for pending edits and reports clean only for the acknowledged revision", async () => {
  const saving = Promise.withResolvers();
  const acknowledged = Promise.withResolvers();
  const calls = [];
  const queue = new EditQueue(async (method, fields) => {
    calls.push([method, fields?.seq]);
    if (method === "save") {
      saving.resolve();
      await acknowledged.promise;
    }
  });
  const first = queue.apply("one");
  const saved = queue.save();
  await saving.promise;
  await queue.apply("two");
  acknowledged.resolve();
  assert.equal(await saved, false);
  await first;
  assert.deepEqual(calls, [["apply", 1], ["save", undefined], ["apply", 2]]);
  assert.equal(await queue.save(), true);
});

test("a slower Word read never replaces the current selection", async () => {
  const events = new Map();
  const reads = [];
  const reports = [];
  const editor = {
    suite: "document",
    getUndoRedoState() { return { canUndo: false, canRedo: false }; },
    on(name, fn) { events.set(name, fn); return () => events.delete(name); },
    api: { writer: { Word: { run(fn) {
      const pending = Promise.withResolvers();
      reads.push(pending);
      const range = { load() {}, text: "" };
      return fn({ document: { getSelection: () => range }, async sync() { range.text = await pending.promise; } });
    } } } },
  };
  const bridge = new EditorAgentBridge(editor, async (method, fields) => reports.push({ method, ...fields }), assert.fail);
  bridge.observe();
  events.get("selectionChange")();
  events.get("selectionChange")();
  reads[1].resolve("current");
  reads[0].resolve("old");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(reports, [{ method: "reportState", dirty: false, undoable: false, redoable: false },
    { method: "reportSelection", summary: "current", hasSelection: true, revision: 2 }]);
  bridge.dispose();
  assert.equal(events.size, 0);
});

test("a change emitted during sheet prepare reports dirty after the editor unlocks", async () => {
  let locked = false;
  const states = [];
  const editor = {
    suite: "sheet",
    async prepare() {
      locked = true;
      bridge.reportState(true);
      locked = false;
    },
    getUndoRedoState() { assert.equal(locked, false); return { canUndo: true, canRedo: false }; },
    getZoom() { assert.equal(locked, false); return 125; },
  };
  const bridge = new EditorAgentBridge(editor, async (_, state) => states.push(state), assert.fail);
  await bridge.prepare();
  assert.deepEqual(states, [{ dirty: true, undoable: true, redoable: false, zoom: 125 }]);
});

test("sheet tools use the active worksheet and reject mixed-width data", async () => {
  let output;
  const editor = { suite: "sheet", api: { sheet: { activeSheet: {
    rowCount: 100, columnCount: 20,
    getRange(range) { return {
      getData: () => output?.data.map(row => row.map(({ value }) => ({ value: { type: "primitive", value } }))) ?? [],
      setData(data) { output = { range, data }; },
    }; },
  } } } };
  const bridge = new EditorAgentBridge(editor, assert.fail, assert.fail);
  const data = [[{ value: "Item" }, { value: 12 }]];
  const args = { row: 3, column: 1, data };
  assert.deepEqual(await bridge.execute({ method: "agent.exec", tool: "sheet.setData", args }), { noChanges: false });
  assert.deepEqual(output, { range: { type: "cells", row: 3, column: 1, rowCount: 1, columnCount: 2 }, data });
  assert.deepEqual(await bridge.execute({ method: "agent.exec", tool: "sheet.setData", args }), { noChanges: true });
  await assert.rejects(bridge.execute({ method: "agent.exec", tool: "sheet.setData", args: { ...args, data: [...data, []] } }));
  await assert.rejects(bridge.execute({ method: "agent.exec", tool: "word.replaceSelection", args: { text: "wrong suite" } }));
  await assert.rejects(bridge.execute({ method: "agent.exec", tool: "sheet.setData",
    args: { ...args, column: 19 } }), /out of bounds/);
});

test("Word exact replacement rejects ambiguity and returns noChanges for a miss or stale selection", async () => {
  const writes = [];
  const range = text => ({ text, load() {}, insertText(...args) { writes.push(args); } });
  const body = { text: "", load() {}, getSubrange(start, length) {
    assert.equal(start, 2);
    return range([...this.text].slice(start, start + length).join(""));
  } };
  const document = {
    getSelection: () => range("current"),
    body: { getRange: () => body },
  };
  const editor = { suite: "document", api: { writer: { Word: { run: fn => fn({ document, async sync() {} }) } } } };
  const bridge = new EditorAgentBridge(editor, assert.fail, assert.fail);
  const exact = { method: "agent.exec", tool: "word.replaceExact", args: { find: "Original", text: "New" } };
  body.text = "original";
  assert.deepEqual(await bridge.execute(exact), { noChanges: true });
  body.text = "Original and Original";
  await assert.rejects(bridge.execute(exact), /ambiguous/);
  assert.deepEqual(await bridge.execute({ method: "agent.exec", tool: "word.replaceSelection",
    args: { text: "New", expectedText: "stale" } }), { noChanges: true });
  assert.deepEqual(writes, []);
  body.text = "\u{1F680} Original";
  assert.deepEqual(await bridge.execute(exact), { noChanges: false });
  assert.deepEqual(writes, [["New", "Replace"]]);
});

test("PPT script validates every operation and slide before sending any writes", async () => {
  const writes = [];
  const slides = { items: [{ id: "1" }], load() {},
    getItemAt: index => ({ shapes: { addTextBox: text => writes.push([index, text]) } }) };
  const editor = { suite: "presentation", api: { presentation: {
    getJsApi: () => ({ PowerPoint: { run: fn => fn({ presentation: { slides }, async sync() {} }) } }),
  } } };
  const bridge = new EditorAgentBridge(editor, assert.fail, assert.fail);
  const exec = second => bridge.execute({ method: "agent.exec", tool: "presentation.runScript",
    args: { operations: [{ op: "addTextBox", slide: 0, text: "First" }, second] } });
  await assert.rejects(exec({ op: "eval", slide: 0, text: "payload" }), /Invalid Presentation operations/);
  await assert.rejects(exec({ op: "addTextBox", slide: 1, text: "missing slide" }), /out of bounds/);
  assert.deepEqual(writes, []);
  assert.deepEqual(await exec({ op: "addTextBox", slide: 0, text: "Second" }), { noChanges: false });
  assert.deepEqual(writes, [[0, "First"], [0, "Second"]]);
});

test("PPT inspection reports truncation relative to the requested slides or shapes", async () => {
  const collection = items => ({ items, load() {} });
  const shapes = Array.from({ length: 33 }, (_, index) => ({
    id: `shape-${index}`, name: "Shape", type: "Picture", left: 1, top: 2, width: 3, height: 4,
  }));
  const slides = Array.from({ length: 9 }, (_, index) => ({
    id: `slide-${index}`, index, shapes: collection(index === 1 ? shapes : shapes.slice(0, 1)),
  }));
  const presentation = {
    slides: collection(slides), getSelectedSlides: () => collection([]), getSelectedShapes: () => collection([]),
  };
  const editor = { suite: "presentation", api: { presentation: {
    getJsApi: () => ({ PowerPoint: { run: fn => fn({ presentation, async sync() {} }) } }),
  } } };
  const bridge = new EditorAgentBridge(editor, assert.fail, assert.fail);
  const inspect = args => bridge.execute({ method: "agent.exec", tool: "presentation.inspect", args });
  assert.equal((await inspect({})).truncated, true);
  assert.equal((await inspect({ slideOffset: 8 })).truncated, false);
  const single = await inspect({ slideId: "slide-0" });
  assert.equal(single.slideCount, 9);
  assert.equal(single.truncated, false);
  assert.equal((await inspect({ slideId: "slide-1" })).truncated, true);
  assert.equal((await inspect({ slideId: "slide-1", shapeOffset: 32 })).truncated, false);
  const shape = await inspect({ slideId: "slide-1", shapeId: "shape-32" });
  assert.equal(shape.truncated, false);
  assert.equal(shape.slides[0].shapes[0].id, "shape-32");
});

const collection = items => ({ items, load() {} });
const group = (id, ...items) => ({ id, name: id, type: "Group", group: { shapes: collection(items) } });
const box = (id, text) => ({ id, name: id, type: "TextBox", textFrame: { textRange: { text, load() {} } } });

function groupedDeck(items) {
  const slides = collection([{ id: "slide", index: 0, shapes: collection(items) }]);
  const presentation = { slides, getSelectedSlides: () => collection([]), getSelectedShapes: () => collection([]) };
  const editor = { suite: "presentation", api: { presentation: {
    getJsApi: () => ({ PowerPoint: { run: fn => fn({ presentation, async sync() {} }) } }),
  } } };
  const bridge = new EditorAgentBridge(editor, assert.fail, assert.fail);
  return {
    inspect: args => bridge.execute({ method: "agent.exec", tool: "presentation.inspect", args: { slideId: "slide", ...args } }),
    replace: (...ops) => bridge.execute({ method: "agent.exec", tool: "presentation.runScript", args: {
      operations: ops.map(([shapeId, expectedText]) => ({ op: "replaceShapeText", slideId: "slide", shapeId, expectedText, text: "new" })),
    } }),
  };
}

test("nested shapes retain their parent and all expected texts are verified before writing", async () => {
  const title = box("title", "before");
  const { inspect, replace } = groupedDeck([group("outer", group("inner", title), box("empty", "")), box("body", "body")]);
  const { slides } = await inspect({});
  assert.deepEqual(slides[0].shapes.map(s => s.id), ["outer", "inner", "title", "empty", "body"]);
  const compact = await inspect({ textOnly: true });
  assert.deepEqual(compact.slides[0].shapes.map(s => s.text), ["before", "body"]);
  assert.equal(compact.slides[0].shapes[0].parentId, "inner");
  assert.equal((await inspect({ shapeId: "empty", textOnly: true })).slides[0].shapes[0].text, "");
  assert.deepEqual(await inspect({ shapeId: "bad" }), { inspectionError: "shape_not_found" });
  await assert.rejects(replace(["title", "before"], ["body", "stale"]), /changed since review/);
  assert.equal(title.textFrame.textRange.text, "before");
  await replace(["title", "before"]);
  assert.equal(title.textFrame.textRange.text, "new");
});

test("unsafe group trees cannot be partially edited", async () => {
  let deep = box("leaf", "hidden");
  for (let i = 0; i < 33; i++) deep = group(`group-${i}`, deep);
  for (const item of [group("other", box("title", "duplicate")), box("", "empty ID"), deep]) {
    const title = box("title", "before");
    const { inspect, replace } = groupedDeck([group("root", title), item]);
    assert.equal((await inspect({})).inspectionError, item === deep ? "traversal_limit" : "ambiguous_shape_id");
    await assert.rejects(replace(["title", "before"]), /safely resolve/);
    assert.equal(title.textFrame.textRange.text, "before");
  }
});

test("compact group inspection pages by UTF-8 bytes and resumes long text without splitting surrogate pairs", async () => {
  const text = "\u4e2d".repeat(2999) + "\u{20000}" + "\u6587".repeat(10_000);
  const items = Array.from({ length: 40 }, (_, i) => box(`id-${i}`, text));
  const { inspect } = groupedDeck([group("group", ...items)]);
  const ids = [];
  let shapeOffset = 0;
  do {
    const result = await inspect({ textOnly: true, shapeOffset });
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 32 * 1024);
    const slide = result.slides[0];
    assert.ok(slide.shapes.length);
    assert.equal(slide.shapeCount, items.length);
    ids.push(...slide.shapes.map(s => s.id));
    shapeOffset = slide.nextShapeOffset;
    assert.equal(result.truncated, shapeOffset !== undefined);
  } while (shapeOffset !== undefined);
  assert.deepEqual(ids, items.map(item => item.id));
  let textOffset = 0;
  let full = "";
  do {
    const result = await inspect({ shapeId: ids[0], textOffset });
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 32 * 1024);
    const shape = result.slides[0].shapes[0];
    assert.ok(shape.text.isWellFormed());
    full += shape.text;
    textOffset = shape.nextTextOffset;
  } while (textOffset !== undefined);
  assert.equal(full, text);
});

test("toolbar modes use the documented SDK feature options", () => {
  assert.deepEqual(toolbarOptions("compact"), { features: { undo: { hidden: true }, redo: { hidden: true } } });
  assert.equal(toolbarOptions("full"), undefined);
  assert.equal(toolbarOptions("full", "presentation"), undefined);
  assert.deepEqual(toolbarOptions("compact", "presentation", { files: {} }), toolbarOptions("compact"));
  const rc22 = { files: { "ppt/ppt-sdk/code/sdk-66561b0e.js": "sha256-MV9bcn61N8VgVKldelHEK2iMMr4tEtF5HNKqy8EI7H4=" } };
  assert.throws(() => toolbarOptions("compact", "presentation", rc22), /Presentation SDK/);
  assert.throws(() => toolbarOptions("unknown"));
});

test("Writer adaptive fit-page-width decision caps at 100% on wide viewports and yields on manual zoom", () => {
  assert.deepEqual(
    decideWriterFitWidthAction({ mode: "init", containerWidth: 700, currentPercent: 65, thresholdWidth: null }),
    { action: "fit-page-width", nextMode: "fit-width", nextThresholdWidth: null },
  );
  // Narrow split pane (<= 100%): stay in native fit-page-width and learn the 100% width threshold.
  assert.deepEqual(
    decideWriterFitWidthAction({ mode: "fit-width", containerWidth: 700, currentPercent: 86, thresholdWidth: null }),
    { action: "none", nextMode: "fit-width", nextThresholdWidth: 814 },
  );
  // Wide viewport (> 100%): cap at 100% and record threshold width.
  assert.deepEqual(
    decideWriterFitWidthAction({ mode: "fit-width", containerWidth: 1150, currentPercent: 141, thresholdWidth: 814 }),
    { action: "cap-percent", nextMode: "capped-100", nextThresholdWidth: 816 },
  );
  // Resizing wider or inside hysteresis keeps 100% without redundant menu clicks.
  assert.deepEqual(
    decideWriterFitWidthAction({ mode: "capped-100", containerWidth: 1400, currentPercent: 100, thresholdWidth: 816 }),
    { action: "none", nextMode: "capped-100", nextThresholdWidth: 816 },
  );
  assert.deepEqual(
    decideWriterFitWidthAction({ mode: "capped-100", containerWidth: 814, currentPercent: 100, thresholdWidth: 816 }),
    { action: "none", nextMode: "capped-100", nextThresholdWidth: 816 },
  );
  // Shrinking past hysteresis returns to native fit-page-width.
  assert.deepEqual(
    decideWriterFitWidthAction({ mode: "capped-100", containerWidth: 700, currentPercent: 100, thresholdWidth: 816 }),
    { action: "fit-page-width", nextMode: "fit-width", nextThresholdWidth: 816 },
  );
  // Manual user zoom permanently disables automatic overrides.
  assert.deepEqual(
    decideWriterFitWidthAction({ mode: "user-manual", containerWidth: 700, currentPercent: 125, thresholdWidth: 816 }),
    { action: "none", nextMode: "user-manual", nextThresholdWidth: 816 },
  );
});

test("applySingleLineToolbar silently switches a multi-line ribbon to single-line", async () => {
  const dom = new JSDOM(`<!doctype html><html><body><div id="canvas">
    <div class="toolbar-root">
      <div class="toolbar-ribbon-body" data-toolbar-variant="multi-line"></div>
      <button data-role="toolbar-extra-menu"></button>
    </div>
  </div></body></html>`);
  try {
    const doc = dom.window.document;
    const container = doc.querySelector("#canvas");
    const body = doc.querySelector(".toolbar-ribbon-body");
    const trigger = doc.querySelector('[data-role="toolbar-extra-menu"]');
    let sawSilentFlag = false;
    trigger.addEventListener("click", () => {
      sawSilentFlag = doc.documentElement.dataset.officedexSilentUi === "true";
      const panel = doc.createElement("div");
      panel.setAttribute("data-role", "toolbar-extra-menu-panel");
      const option = doc.createElement("button");
      option.setAttribute("data-role", "toolbar-ribbon-layout-switch-menu-layout-option");
      option.setAttribute("data-layout", "single-line");
      option.addEventListener("click", () => {
        body.setAttribute("data-toolbar-variant", "single-line");
        panel.remove();
      });
      panel.append(option);
      doc.body.append(panel);
    });
    assert.equal(await applySingleLineToolbar(container), true);
    assert.equal(sawSilentFlag, true);
    assert.equal(body.getAttribute("data-toolbar-variant"), "single-line");
    assert.equal(doc.documentElement.dataset.officedexSilentUi, undefined);
    // Already single-line is a no-op.
    assert.equal(await applySingleLineToolbar(container), true);
  } finally {
    dom.window.close();
  }
});

test("installWriterAdaptiveFitWidthZoom caps wide viewports at 100% and yields on manual zoom", async () => {
  const dom = new JSDOM(`<!doctype html><html><body><div id="canvas">
    <button data-testid="statusbar.zoom.value">65%</button>
  </div></body></html>`);
  try {
    const doc = dom.window.document;
    const win = dom.window;
    const container = doc.querySelector("#canvas");
    const zoomBtn = doc.querySelector('[data-testid="statusbar.zoom.value"]');
    let width = 1200;
    Object.defineProperty(container, "clientWidth", { get: () => width, configurable: true });
    let resizeCallback;
    win.ResizeObserver = class {
      constructor(cb) { resizeCallback = cb; }
      observe() {}
      disconnect() { resizeCallback = undefined; }
    };
    const selections = [];
    zoomBtn.addEventListener("click", () => {
      const existing = doc.querySelector('[data-role="zoom-dropdown-panel"]');
      if (existing) { existing.remove(); return; }
      const panel = doc.createElement("div");
      panel.setAttribute("data-role", "zoom-dropdown-panel");
      const entries = [
        ["200%", () => { zoomBtn.textContent = "200%"; selections.push("200%"); }],
        ["100%", () => { zoomBtn.textContent = "100%"; selections.push("100%"); }],
        ["Page Width", () => {
          zoomBtn.textContent = `${Math.round((width / 800) * 100)}%`;
          selections.push("fit-page-width");
        }],
        ["Whole Page", () => { zoomBtn.textContent = "65%"; selections.push("fit-whole-page"); }],
      ];
      for (const [label, handler] of entries) {
        const item = doc.createElement("button");
        item.setAttribute("data-testid", "statusbar.zoom.menu.item");
        item.textContent = label;
        item.addEventListener("click", () => { handler(); panel.remove(); });
        panel.append(item);
      }
      doc.body.append(panel);
    });

    const cleanup = await installWriterAdaptiveFitWidthZoom(container);
    // 1200px wide -> fit-page-width (150%) -> immediately capped to 100%.
    assert.deepEqual(selections, ["fit-page-width", "100%"]);
    assert.equal(zoomBtn.textContent, "100%");

    // Narrow to 700px -> automatically returns to fit-page-width (88%).
    width = 700;
    resizeCallback?.();
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.deepEqual(selections, ["fit-page-width", "100%", "fit-page-width"]);
    assert.equal(zoomBtn.textContent, "88%");

    // User presses Cmd+0 -> auto-zoom yields permanently even if resized back to 1200px.
    doc.dispatchEvent(new win.KeyboardEvent("keydown", { key: "0", metaKey: true, bubbles: true }));
    width = 1200;
    resizeCallback?.();
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.deepEqual(selections, ["fit-page-width", "100%", "fit-page-width"]);
    cleanup();
  } finally {
    dom.window.close();
  }
});
