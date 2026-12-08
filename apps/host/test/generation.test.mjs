import assert from "node:assert/strict";
import test from "node:test";
import { createGeneration } from "../src/generation.mjs";

const original = "Make exactly eight slides about Alder Bay. Fictional Q3 revenue: $1.08M.";
const revision = text => `\n\nUpdated user requirement: ${text}`;

async function pptRequest(prompt, options = {}) {
  let request;
  const generate = createGeneration({
    library: {
      stageGeneration: () => ({
        directory: "/staged",
        register: () => ({ artifact: { id: "file" } }),
        close() {},
      }),
    },
    publish() {},
    openRunner: async () => ({
      async generatePptx(input) {
        request = input;
        return { documentType: "pptx", filePath: "/staged/deck.pptx" };
      },
    }),
  });
  await generate({
    options: { kind: "pptx", documentType: "pptx", generationMode: "fast", ...options },
    prompt, signal: new AbortController().signal,
  });
  return request;
}

test("a Fast PPT revision replaces both the original prompt count and a configured count", async () => {
  const prompt = original + revision("Adjust this presentation to exactly five slides total, including the cover.");
  for (const options of [{}, { slideCount: 8 }]) {
    const request = await pptRequest(prompt, options);
    assert.equal(request.slideCount, 5);
    assert.equal(request.topic, original);
    assert.match(request.prompt, /^The required slide total takes precedence/);
    assert.ok(request.prompt.endsWith(prompt));
  }
});

test("the latest total wins even when a later revision edits an individual slide", async () => {
  const prompt = original + revision("Condense it to 6 slides.") +
    revision("Actually, make it 5 slides.") + revision("Use a shorter title on slide 2.");
  const request = await pptRequest(prompt, { slideCount: 8 });
  assert.equal(request.slideCount, 5);
  assert.ok(request.prompt.endsWith(prompt));
});

test("a Fast PPT revision accepts a Chinese slide total", async () => {
  const prompt = original + revision("\u8bf7\u628a\u6f14\u793a\u6587\u7a3f\u6539\u4e3a\u4e94\u9875\uff0c\u4fdd\u7559\u539f\u59cb\u6570\u636e\u3002");
  assert.equal((await pptRequest(prompt)).slideCount, 5);
});

test("a revision without a total, an unsteered request, and plan mode retain their counts", async () => {
  for (const [prompt, options] of [
    [original, { slideCount: 8 }],
    [original + revision("Change the heading on slide 5."), { slideCount: 8 }],
    [original + revision("Use exactly five slides."), { slideCount: 8, generationMode: "plan" }],
    [original + revision("Change the heading on slide 5."), {}],
  ]) {
    const request = await pptRequest(prompt, options);
    assert.equal(request.slideCount, options.slideCount);
    assert.equal(request.prompt, prompt);
  }
});
