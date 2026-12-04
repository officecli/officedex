import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { OpenAIAdapter } from "../src/openai.ts";

const apiKey = process.env.OFFICEDEX_TEST_OPENAI_API_KEY;
const baseUrl = process.env.OFFICEDEX_TEST_OPENAI_BASE_URL;
const model = process.env.OFFICEDEX_TEST_OPENAI_MODEL;
if (!apiKey || !baseUrl || !model) throw new Error("Expected test endpoint, model and API key");
const tool = { name: "read_cell", description: "Read the test workbook cell.",
  parameters: { type: "object", properties: { address: { type: "string" } }, required: ["address"], additionalProperties: false } };

for (const protocol of ["chat", "responses"]) {
  const adapter = new OpenAIAdapter({ apiKey, baseUrl, model, protocol });
  const messages = [{ role: "user", content: "Use the read_cell tool to read A1. Reply with its value only." }];
  const send = options => adapter.complete({ requestId: randomUUID(), stream: true,
    signal: AbortSignal.timeout(90_000), messages, ...options });
  const first = await send({ tools: [tool] });
  assert.equal(first.calls?.length, 1);
  const [call] = first.calls;
  assert.equal(call.name, tool.name);
  assert.equal(call.args.address, "A1");
  const marker = randomUUID();
  messages.push({ role: "assistant", content: first.text, calls: first.calls },
    { role: "tool", callId: call.callId, content: marker });
  let observed = "";
  const reply = await send({ onDelta: delta => { observed += delta.text ?? ""; } });
  assert.equal(reply.text.trim(), marker);
  assert.equal(observed, reply.text);
  console.log(`${protocol}: verified streamed tool call, matching result and text deltas`);
}
