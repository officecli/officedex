import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { expect } from "@playwright/test";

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
  const send = fields => page.evaluate(fields => window.sendCommand(fields), fields);
  const tool = {
    document: { tool: "word.replaceSelection", args: { text: marker } },
    sheet: { tool: "sheet.setData", args: { row: 0, column: 0, data: [[{ value: marker }]] } },
    presentation: { tool: "presentation.addTextBox", args: { slide: 0, text: marker } },
  }[suite];
  await send({ method: "agent.exec", callId: "smoke", ...tool });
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
  console.log(suite, "editable port save verified in OOXML");
}
