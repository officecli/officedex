import assert from "node:assert/strict";
import test from "node:test";
import { generationProgressCopy } from "../src/generation-progress-copy.mjs";

const examples = [
  ["Planning the DOCX structure", "规划文档结构"],
  ["DOCX structure planned: 3 sections", "已规划 3 节"],
  ["Writing the DOCX sections", "正在撰写各节"],
  ["Wrote DOCX section 1/3: Intro", "已完成第 1/3 节：Intro"],
  ["Planning the XLSX structure", "规划工作簿结构"],
  ["Writing 3 XLSX sheets in parallel", "正在并行写入 3 张工作表"],
  ["Grounded the deck in 42 web facts from 7 sources", "已从 7 个来源收集 42 条事实"],
  ["Outlined 12 slides", "已规划 12 页大纲"],
  ["Restored approved outline (12 slides)", "已规划 12 页大纲"],
  ["Design system: preset dusk (modern)", "已选定视觉风格：dusk"],
  ["Writing 9 slides", "正在撰写 9 页内容"],
  ["Streaming 9 slides", "正在绘制 9 页幻灯片"],
  ["Slide 3 content ready", "第 3 页内容已就绪"],
  ["Repairing slide 3", "正在修复第 3 页"],
  ["Repairing slide 3 (attempt 2 of 4)", "正在修复第 3 页 (2/4)"],
  ["Generating image asset (2/5)", "正在生成配图 (2/5)"],
  ["Collecting prefetched image asset (2/5)", "正在准备配图 (2/5)"],
  ["Still waiting on image provider (asset 2/5, elapsed 90s)", "等待配图生成 (2/5 · 已耗时 90s)"],
  ["Image asset 2/5 ready", "配图 2/5 已就绪"],
  ["Image asset 2/5 failed", "配图 2/5 生成失败"],
  ["Staged 8 resolved images", "已准备 8 张配图"],
  ["Authored 34 editable MOP objects (3 image(s) placed)", "已绘制 34 个可编辑元素（含 3 张配图）"],
  ["Deck passed review; 2 layout finding(s), 3 content-completeness finding(s)", "排版检查完成（2 项版式提示，3 项内容提示）"],
  ["XLSX structure planned: 6 sheets", "已规划 6 个工作表"],
  ["Wrote sheet Gross $1 (3/6)", "已写入工作表「Gross $1」(3/6)"],
  ["Packaging the PPTX file", "正在打包演示文稿"],
  ["Finalizing PPTX layout", "正在打包演示文稿"],
];
const scopeLabels = {
  en: ["Slide 2", "Sheet: Costs"], zh: ["第 2 页", "工作表：Costs"],
  ja: ["スライド 2", "シート：Costs"], de: ["Folie 2", "Blatt: Costs"],
  es: ["Diapositiva 2", "Hoja: Costs"], fr: ["Diapositive 2", "Feuille : Costs"],
};
test("missing and unsupported chat locales use English labels and formatted details", () => {
  for (const options of [undefined, {}, { chat: "unsupported" }]) {
    const copy = generationProgressCopy(options);
    assert.equal(copy.label("brief"), "Analyzing requirements");
    assert.equal(copy.label("unknown"), "Creating the file…");
    assert.equal(copy.detail({ content: "Outlined 8 slides" }), "Outlined 8 slides");
  }
});

const failureMarkers = { en: "Failed", zh: "失败", ja: "失敗", de: "Fehlgeschlagen", es: "Error", fr: "Échec" };
for (const [chat, scopes] of Object.entries(scopeLabels)) {
  test(`${chat}: preserves repair attempts with an error class and marks only failed final rows`, () => {
    const copy = generationProgressCopy({ chat });
    const label = copy.label("expand");
    const repair = copy.detail({ content: "Repairing slide 4" });
    const detail = copy.detail({ content: "Repairing slide 4 (attempt 2 of 2; timeout)" });
    assert.ok(repair);
    assert.equal(detail, `${repair} (2/2)`);
    assert.equal(copy.final(label, false), label);
    assert.equal(copy.final(label, false, detail), `${label} · ${detail}`);
    assert.equal(copy.final(label, true), `${failureMarkers[chat]} · ${label}`);
    assert.equal(copy.final(label, true, detail), `${failureMarkers[chat]} · ${label} · ${detail}`);
  });

  test(`${chat}: localizes every supported detail from either text field and both scope types`, () => {
    const copy = generationProgressCopy({ chat, activity: "fallback" });
    const english = generationProgressCopy({ chat: "en" });
    for (const [engine, expected] of examples) {
      const detail = copy.detail({ content: engine });
      assert.ok(detail, engine);
      assert.equal(copy.detail({ activeContent: engine, content: "Unknown status" }), detail);
      if (chat === "zh") assert.equal(detail, expected);
      if (chat !== "en") assert.notEqual(detail, english.detail({ content: engine }));
    }
    assert.equal(copy.detail({ content: "Unknown status", activeContent: "Unknown detail" }), "");
    assert.equal(copy.scope("Slide 2"), scopes[0]);
    assert.equal(copy.scope("Sheet: Costs"), scopes[1]);
    assert.equal(copy.scope("internal.step"), "");
    assert.equal(copy.detail({ slideState: { slide: 3, state: "ready" } }), copy.detail({ content: "Slide 3 content ready" }));
    assert.equal(copy.detail({ sheetState: [{ name: "Costs", state: "written" }] }), copy.detail({ content: "Wrote sheet Costs (1/1)" }));
    for (const step of `plan_prepare brief question plan_confirm plan.outline.gate plan.research research plan.outline outline plan.outline.repair
      plan.style skill.design design plan.expand expand skill.retrieve skill.plan skill.images skill.author skill.execute generate_llm assemble
      skill.review review_lint review_pdf review_visual write_file modify_docx modify_pptx modify_xlsx`.split(/\s+/)) {
      const label = copy.label(step);
      assert.notEqual(label, "fallback", step);
      assert.notEqual(copy.final(label, false), copy.final(label, true));
      if (chat !== "en") assert.notEqual(label, english.label(step));
    }
  });
}
