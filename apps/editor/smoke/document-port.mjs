import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { expect } from "@playwright/test";
import { editorToolAccess } from "../../../packages/contracts/src/editor-bridge.ts";

// The P0 desktop host predates editable bootstrap. Exercise the editable wire
// contract with a test host and the same Kit process used by the SDK smoke.
export async function verifyDocumentPort({ page, origin, kit, documentId, suite, target }) {
  const workspace = "https://workspace.officedex.local";
  const marker = `PortSave-${suite}`;
  const calls = [];
  page.on("pageerror", error => console.error("editor frame:", error.message));
  page.on("console", msg => { if (msg.type() === "error") console.error("editor console:", msg.text().slice(0, 300)); });
  await page.exposeFunction("dispatchKit", async ({ method, body, seq, bytes, extension, kind }) => {
    calls.push(method);
    switch (method) {
      case "bootstrap": return { ...await kit.request("content", { documentId }), suite, mode: "edit" };
      case "fontCatalog": return kit.request("font-catalog");
      case "apply":
        assert.equal(seq, calls.filter(m => m === "apply").length);
        return kit.request("change", { documentId, body });
      case "save": return kit.request("save", { documentId });
      case "store": return kit.store({ documentId, extension, kind }, Uint8Array.from(bytes));
      case "reportSelection":
      case "reportState": return {};
      default: throw new Error(`Unexpected port request ${method}`);
    }
  });
  await page.route(`${origin}/host/font?**`, async route => {
    const resourceId = new URL(route.request().url()).searchParams.get("id");
    const font = await kit.request("font-read", { resourceId });
    await route.fulfill({ body: font.bytes, contentType: font.contentType });
  });
  await page.route(`${origin}/host/media?**`, async route => {
    const reference = new URL(route.request().url()).searchParams.get("reference");
    const media = await kit.request("open-media-read", { documentId, reference, purpose: "display" });
    await route.fulfill({ body: media.bytes, contentType: media.contentType });
  });
  await page.route(`${workspace}/`, route => route.fulfill({ contentType: "text/html", body: "<!doctype html><body></body>" }));
  await page.goto(workspace);
  await page.evaluate(origin => {
    const frame = document.createElement("iframe");
    const sessionId = crypto.randomUUID();
    const pending = new Map();
    const channel = new MessageChannel();
    channel.port1.onmessage = async ({ data }) => {
      if (!data.method) {
        const reply = pending.get(data.id);
        pending.delete(data.id);
        if (data.ok) reply.resolve(data.result);
        else reply.reject(new Error(data.error));
        return;
      }
      try {
        if (data.method === "store") {
          if (!(data.bytes instanceof ArrayBuffer)) throw new Error("Expected a cloned ArrayBuffer");
          data.bytes = Array.from(new Uint8Array(data.bytes));
        }
        const result = await window.dispatchKit(data);
        channel.port1.postMessage({ id: data.id, ok: true, result });
      } catch (error) {
        channel.port1.postMessage({ id: data.id, ok: false, error: error.message });
      }
    };
    window.sendCommand = async fields => {
      const id = crypto.randomUUID();
      const reply = Promise.withResolvers();
      pending.set(id, reply);
      const timer = setTimeout(() => reply.reject(new Error(`Command timed out: ${fields.method}`)), 15000);
      channel.port1.postMessage({ ...fields, id });
      try { return await reply.promise; } finally { clearTimeout(timer); }
    };
    window.addEventListener("message", event => {
      if (event.origin === origin && event.source === frame.contentWindow && event.data?.id === sessionId) {
        frame.contentWindow.postMessage({ type: "kit:port", sessionId }, origin, [channel.port2]);
      }
    });
    frame.src = `${origin}/frame?session=${sessionId}`;
    frame.style.cssText = "width:100%;height:720px";
    document.body.append(frame);
  }, origin);
  const frame = page.frameLocator("iframe");
  await frame.locator("html[data-ready], html[data-error]").waitFor({ state: "attached" });
  assert.equal(await frame.locator("html").getAttribute("data-error"), null);
  const send = fields => page.evaluate(fields => window.sendCommand(fields),
    fields.method === "agent.exec" ? { ...fields, toolAccess: editorToolAccess(fields.tool) } : fields);
  const exec = (tool, args = {}) => send({ method: "agent.exec", callId: "smoke", tool, args });
  if (suite === "document") {
    assert.deepEqual(await exec("word.replaceExact", { find: "Absent-P207-probe", text: marker }), { noChanges: true });
    assert.equal(calls.includes("apply"), false);
    assert.equal(calls.includes("save"), false);
  }
  const tool = {
    document: { tool: "word.replaceSelection", args: { text: marker } },
    sheet: { tool: "sheet.setData", args: { row: 0, column: 0, data: [[{ value: marker }]] } },
    presentation: { tool: "presentation.runScript", args: { operations: [{ op: "addTextBox", slide: 0, text: marker }] } },
  }[suite];
  assert.deepEqual(await exec(tool.tool, tool.args), { noChanges: false });
  if (suite === "sheet") {
    const revision = calls.filter(method => method === "apply").length;
    const snapshot = await exec("sheet.snapshot", { range: { row: 0, column: 0, rowCount: 1, columnCount: 1 } });
    assert.equal(snapshot.data[0][0].value.value, marker);
    assert.deepEqual(await exec(tool.tool, tool.args), { noChanges: true });
    assert.equal(calls.filter(method => method === "apply").length, revision);
    for (const [name, args] of [
      ["sheet.setColumnsWidth", { columns: [{ column: 1, width: 184 }] }],
      ["sheet.setFrozenRowCount", { count: 1 }],
    ]) {
      assert.deepEqual(await exec(name, args), { noChanges: false }, name);
      const applied = calls.filter(method => method === "apply").length;
      assert.deepEqual(await exec(name, args), { noChanges: true }, name);
      assert.equal(calls.filter(method => method === "apply").length, applied);
    }
  }
  if (suite === "presentation") {
    const before = await exec("presentation.inspect");
    const slide = before.slides[0];
    const title = slide.shapes.find(shape => shape.text === "After shortcut");
    assert.ok(title?.id && title.textEditable, JSON.stringify(slide));
    assert.ok([title.left, title.top, title.width, title.height].every(Number.isFinite), JSON.stringify(title));
    assert.ok(Array.isArray(before.selectedSlideIds) && Array.isArray(before.selectedShapes));
    const args = { operations: [{ op: "replaceShapeText", slideId: slide.id, shapeId: title.id,
      expectedText: title.text, text: "P207 existing title updated" }] };
    assert.deepEqual(await exec("presentation.runScript", args), { noChanges: false });
    const after = (await exec("presentation.inspect", { slideId: slide.id })).slides[0];
    assert.equal(after.shapeCount, slide.shapeCount);
    assert.deepEqual(after.shapes, slide.shapes.map(shape => shape.id === title.id ?
      { ...shape, text: args.operations[0].text } : shape));
    await assert.rejects(exec("presentation.runScript", args), /changed since review/);
    args.operations[0].expectedText = args.operations[0].text;
    assert.deepEqual(await exec("presentation.runScript", args), { noChanges: true });
    assert.deepEqual(await exec("presentation.undo"), { noChanges: false });
    assert.deepEqual((await exec("presentation.inspect", { slideId: slide.id, shapeId: title.id })).slides[0].shapes, [title]);
    args.operations[0].expectedText = title.text;
    assert.deepEqual(await exec("presentation.runScript", args), { noChanges: false });
    await exec("presentation.undo");
    assert.ok((await exec("presentation.snapshot")).includes(marker));
    assert.deepEqual(await exec("presentation.undo"), { noChanges: false });
    assert.ok(!(await exec("presentation.snapshot")).includes(marker));
    assert.deepEqual(await exec(tool.tool, tool.args), { noChanges: false });
    assert.deepEqual(await exec("presentation.runScript", args), { noChanges: false });
  }
  async function checkHistoryButtons(expected) {
    for (const name of [/^(?:undo\b|撤销)/i, /^(?:redo\b|重做)/i]) {
      const button = frame.locator("#canvas").getByRole("button", { name }).first();
      if (expected) await expect(button).toBeVisible();
      else await expect(button).toBeHidden();
    }
  }
  const checkCompact = suite === "presentation" && process.argv.includes("--probe-compact");
  if (checkCompact) await checkHistoryButtons(true);
  if (suite === "presentation" && !process.argv.includes("--probe-compact")) {
    await assert.rejects(send({ method: "setToolbar", mode: "compact" }), /Compact toolbar unavailable/);
    const snapshot = await send({ method: "agent.exec", callId: "after-error", tool: "presentation.snapshot", args: {} });
    assert.ok(snapshot.includes(marker));
  } else {
    await send({ method: "setToolbar", mode: "compact" });
    if (suite === "presentation") {
      await checkHistoryButtons(false);
      const snapshot = await send({ method: "agent.exec", callId: "compact", tool: "presentation.snapshot", args: {} });
      assert.ok(snapshot.includes(marker), "PPT edit missing after switching to compact toolbar");
    }
    if (suite === "sheet") {
      const dataBase64 = await frame.locator("#canvas > iframe").evaluate(element => {
        const canvas = element.contentDocument.createElement("canvas");
        canvas.width = 3;
        canvas.height = 4;
        return canvas.toDataURL().split(",")[1];
      });
      const start = calls.length;
      const image = await exec("sheet.insertImage", { row: 1, column: 1, mime: "image/png", dataBase64 }).catch(cause => {
        throw new Error(`${cause.message} (Kit calls: ${calls.slice(start).join(", ")})`, { cause });
      });
      assert.equal(image.noChanges, false);
      const inserted = await kit.request("open-media-read", { documentId, reference: image.reference, purpose: "display" });
      assert.equal(inserted.bytes.readUInt32BE(16), 3);
      assert.equal(inserted.bytes.readUInt32BE(20), 4);
      const { reference, expected } = await frame.locator("#canvas > iframe").evaluate(async element => {
        const canvas = element.contentDocument.createElement("canvas");
        canvas.width = 3;
        canvas.height = 4;
        const image = await new Promise(resolve => canvas.toBlob(resolve));
        const bytes = await image.arrayBuffer();
        const { storeMedia } = await import("/bridge.mjs");
        const { reference } = await storeMedia({ bytes, extension: "png" });
        return { reference, expected: Array.from(new Uint8Array(bytes)) };
      });
      const stored = await kit.request("open-media-read", { documentId, reference, purpose: "display" });
      assert.deepEqual(stored.bytes, Buffer.from(expected));
      await page.route("**/frame?sheetSurface=1", route => route.fulfill({
        contentType: "text/html", body: "<!doctype html><title>Unavailable</title>",
      }), { times: 1 });
      await assert.rejects(send({ method: "setToolbar", mode: "full" }), /not a function/);
      await send({ method: "agent.exec", callId: "after-error", ...tool });
    }
    await send({ method: "setToolbar", mode: "full" });
    if (checkCompact) await checkHistoryButtons(true);
  }
  await send({ method: "saveIntent" });
  assert.ok(calls.includes("apply") && calls.indexOf("apply") < calls.indexOf("save"));
  const entries = { document: "word/document.xml", sheet: "xl/*.xml", presentation: "ppt/slides/slide*.xml" };
  assert.ok(execFileSync("unzip", ["-p", target, entries[suite]], { encoding: "utf8" }).includes(marker),
    `Saved ${suite} file lacks the port edit`);
  if (suite === "presentation") {
    const xml = execFileSync("unzip", ["-p", target, "ppt/slides/slide1.xml"], { encoding: "utf8" });
    assert.match(xml, /name="Title 1"[\s\S]+?<a:t>P207 existing title updated<\/a:t>/);
    assert.match(xml, /Shortcut save body\./);
    assert.doesNotMatch(xml, /After shortcut/);
  }
  console.log(suite, "editable port save verified in OOXML");
}
