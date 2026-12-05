import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { analyzeTemplateWithModel, requireTemplateAssets } from "../src/template-learning.mjs";

const facts = {
  pageCount: 1,
  canvas: { widthPt: 720, heightPt: 540 },
  theme: { colors: { accent1: "#123abc", accent2: "invalid" }, majorFont: "Calibri" },
  palette: ["#123abc", "invented"],
  fonts: ["Calibri"],
  slides: [{ index: 1, layoutRef: "slide-layout-2", texts: [
    { slotId: "s1-t0", replaceable: true, maxChars: 12, maxLines: 1, text: "Original headline", left: 10, top: 20, width: 500, height: 60 },
    { slotId: "s1-t1", replaceable: false, text: "Fixed label" },
  ] }],
};
const modelSlot = { slotId: "s1-t0", role: "title", fillWith: "A concise headline", dataKind: "text" };
const page = { index: 1, pageKind: "cover", purpose: "Introduce the presentation", slots: [modelSlot] };

test("learns from evidence and preserves real slot limits and samples", async () => {
  const signal = new AbortController().signal;
  const result = await analyzeTemplateWithModel(facts, {
    async complete(request) {
      assert.equal(request.stream, false);
      const modelInput = JSON.parse(request.messages[1].content);
      assert.deepEqual(modelInput.slides[0].slots, [facts.slides[0].texts[0]]);
      const response = { visualProfile: { primary: "#ABCDEF" }, layouts: [{ sourceSlides: [99] }],
        handbook: { pages: [{ ...page, slots: [{ ...modelSlot, maxChars: 1000, sample: "Wrong" }] }] } };
      return { text: "```json\n" + JSON.stringify(response) + "\n```" };
    },
  }, signal);
  assert.deepEqual(result.handbook.pages, [{ ...page, pageKind: "content", slots: [{
    ...modelSlot, maxChars: 12, maxLines: 1, sample: "Original headline",
  }] }]);
  assert.deepEqual(result.visualProfile.canvas, facts.canvas);
  assert.deepEqual(result.visualProfile.palette, ["#123ABC"]);
  assert.equal(result.visualProfile.primary, "#123ABC");
  assert.deepEqual(result.visualProfile.fontFamilies, ["Calibri"]);
  assert.deepEqual(result.layouts, [{
    layoutId: "slide-1", pageKind: "cover", sourceSlides: [1], source: "kit-facts", layoutRef: "slide-layout-2",
    roles: ["title"], slots: [{ slotId: "s1-t0", left: 10, top: 20, width: 500, height: 60 }], pictures: [],
  }]);
});

test("rejects a handbook with unknown, fixed, missing, or duplicated slots", async () => {
  for (const slots of [[], [modelSlot, modelSlot], [{ ...modelSlot, slotId: "s1-t1" }],
    [{ ...modelSlot, slotId: "s2-t0" }]]) {
    await assert.rejects(analyzeTemplateWithModel(facts, {
      async complete() { return { text: JSON.stringify({ handbook: { pages: [{ ...page, slots }] } }) }; },
    }, new AbortController().signal), /does not match the source slides/);
  }
});

test("a ready record without its learned package cannot silently generate an untemplated deck", async t => {
  const dir = await mkdtemp(join(tmpdir(), "officedex-template-assets-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "skill"));
  await writeFile(join(dir, "skill", "SKILL.md"), "Use the template layouts.");
  await writeFile(join(dir, "skill", "handbook.json"), '{"pages":[]}');
  await assert.rejects(requireTemplateAssets(dir), /Import it again/);
  await mkdir(join(dir, "source.mop"));
  await writeFile(join(dir, "source.mop", "content.json"), '{"blocks":[]}');
  await requireTemplateAssets(dir);
});
