import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { modelConversationTitle } from "../src/conversation-title.mjs";
import { generationLanguage } from "../src/generation-language.mjs";

test("auto-title requests low reasoning effort", async () => {
  const complete = mock.fn(async () => ({ text: "Budget review" }));
  assert.equal(await modelConversationTitle("Review the budget", complete), "Budget review");
  assert.equal(complete.mock.calls[0].arguments[0].reasoningEffort, "low");
});

test("language detection requests low reasoning effort for the language step", async () => {
  const complete = mock.fn(async () => ({ text: "en de" }));
  const result = await generationLanguage(complete, [{ role: "user", content: "Write a report in German" }],
    "step", new AbortController().signal);
  assert.equal(result.document, "German");
  const [request] = complete.mock.calls[0].arguments;
  assert.equal(request.requestId, "step:language");
  assert.equal(request.reasoningEffort, "low");
});
