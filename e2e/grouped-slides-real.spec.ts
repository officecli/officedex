import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { expect, test } from "./support/v2-desktop";
import { editingModel, editorTool, fixture, journal, realEditor, sendEditorPrompt } from "./support/v2-editing";
import type { PresentationInspection } from "../packages/contracts/src/editor-bridge";

test("reads and replaces grouped text without ungrouping on save and reopen", async ({ page, app, hostRequest, userData }) => {
  const source = process.env.OFFICEDEX_GROUPED_TEST_PPTX;
  const bytes = await readFile(source || fixture("qa26/original.pptx"));
  const parts = unzipSync(bytes);
  const first = "ppt/slides/slide1.xml";
  if (!source) {
    // Wrap the existing title and body in two levels of identity transforms.
    const xml = await page.evaluate(input => {
      const doc = new DOMParser().parseFromString(input, "application/xml");
      const tree = doc.getElementsByTagName("p:spTree")[0];
      const shapes = Array.from(tree.getElementsByTagName("p:sp"));
      let parent = tree;
      for (const id of [801, 802]) {
        const group = doc.createElementNS(tree.namespaceURI, "p:grpSp");
        group.innerHTML = `<p:nvGrpSpPr><p:cNvPr id="${id}" name="Group ${id}"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
          <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="9144000" cy="6858000"/>
          <a:chOff x="0" y="0"/><a:chExt cx="9144000" cy="6858000"/></a:xfrm></p:grpSpPr>`;
        parent.appendChild(group);
        parent = group;
      }
      parent.append(...shapes);
      return new XMLSerializer().serializeToString(doc);
    }, strFromU8(parts[first]));
    parts[first] = strToU8(xml);
  }
  const open = async (name: string, data: Uint8Array) => {
    const file = path.join(path.dirname(userData), name);
    await writeFile(file, data);
    await app.evaluate(({ app }, file) => app.emit("open-file", { preventDefault() {} }, file), file);
    const { id } = await realEditor(page, name, "presentation");
    const inspect = (args = {}) => editorTool<PresentationInspection>(page, id, { tool: "presentation.inspect", args });
    return { file, id, inspect };
  };
  const deck = await open("Grouped.pptx", source ? bytes : zipSync(parts));
  const before = await deck.inspect({ textOnly: true });
  expect(before.truncated).toBe(false);
  expect(Buffer.byteLength(JSON.stringify(before))).toBeLessThan(32 * 1024);
  console.log("Grouped text counts per slide:", before.slides.map(slide => slide.shapes.length));
  const slide = before.slides[0];
  const title = slide.shapes.find(shape => shape.parentId && shape.textEditable && !shape.textTruncated)!;
  expect(title).toBeDefined();
  const target = { slideId: slide.id, shapeId: title.id };
  const unchanged = await readFile(deck.file);
  const model = await editingModel(hostRequest, messages => {
    const results = messages.filter(message => message.role === "tool");
    if (!results.length) return { name: "presentation_inspect", args: { ...target, shapeId: "absent" } };
    expect(results[0].content).toContain("Shape not found");
    if (results.length === 1) return { name: "presentation_inspect", args: { textOnly: true } };
    expect(JSON.parse(String(results[1].content)).slides).toEqual(before.slides);
  });
  try {
    await sendEditorPrompt(page, "\u662f\u4e0d\u662f\u7f3a\u5c11\u4e86\u5177\u4f53\u7684\u66f4\u65b0\u5185\u5bb9");
    await expect.poll(async () => (await journal(userData)).find(e => e.type === "turn.end")?.payload.outcome)
      .toBe("completed");
    expect(model.errors).toEqual([]);
    expect((await journal(userData)).filter(e => e.type === "client_tool.requested").map(e => e.payload.name))
      .toEqual(["presentation.inspect", "presentation.inspect"]);
    expect(await readFile(deck.file)).toEqual(unchanged);
  } finally {
    await model.close();
  }
  const original = (await deck.inspect(target)).slides[0].shapes[0];
  expect(original.text).toBe(title.text);
  const marker = "Reviewed title";
  await editorTool(page, deck.id, { tool: "presentation.runScript", args: { operations: [
    { op: "replaceShapeText", ...target, expectedText: title.text, text: marker },
  ] } });
  await page.evaluate(id => window.documents.editor.command(id, { method: "saveIntent" }), deck.id);
  const saved = await readFile(deck.file);
  const reopened = await open("Reopened.pptx", saved);
  expect(reopened.id).not.toBe(deck.id);
  const after = await reopened.inspect({ textOnly: true });
  title.text = marker;
  expect(after.slides).toEqual(before.slides);
  expect((await reopened.inspect(target)).slides[0].shapes[0]).toEqual({ ...original, text: marker });
});
