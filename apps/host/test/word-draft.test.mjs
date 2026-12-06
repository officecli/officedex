import assert from "node:assert/strict";
import { test } from "node:test";
import { checkDraftSource, wordPayload } from "../src/word-draft.mjs";

test("a heading or an unsuccessful lookup cannot open a source-dependent draft", () => {
  const input = { text: "整理官方公告里的最新改动" };
  const args = { title: "更新说明", section: "排位", text: "排位赛时间有调整。", source: "官方公告", evidence: "排位赛推迟一小时" };
  assert.match(checkDraftSource({ ...args, text: args.section }, input, []), /heading/);
  assert.match(checkDraftSource(args, input, [{ role: "tool", content: JSON.stringify({
    code: 0, stdout: "排位赛推迟一小时\nERR SSLCertVerificationError", stderr: "",
  }) }]), /not found/);
  assert.equal(checkDraftSource(args, input, [{ role: "user", content: "公告原文：排位赛推迟一小时。" }]), undefined);
  assert.deepEqual(wordPayload({ title: "已清空", paragraphs: [] }), { title: "已清空", sections: [] });
});
