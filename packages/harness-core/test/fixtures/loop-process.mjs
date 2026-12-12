import * as fs from "node:fs";
import * as spillFs from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AgentLoop } from "../../src/agent-loop.ts";
import { deriveModelMessages } from "../../src/projection.ts";
import { createSessionDisk } from "../../src/session-disk.ts";
import { submitSessionInput } from "../../src/session-input.ts";
import { SessionStore } from "../../src/session-store.ts";
import { createSpillStore } from "../../src/spill.ts";

const [root, sessionId] = process.argv.slice(2);
const gated = sessionId === "approval";
const turnId = "turn";
const store = new SessionStore(createSessionDisk(root, fs, DatabaseSync));
const spill = createSpillStore(join(root, sessionId), spillFs);
const read = { callId: "read", name: "read", args: {} };
const edit = { callId: "edit", name: "edit", args: {} };
let holdEdit = false;

function recordDispatch(entry) {
  fs.appendFileSync(join(root, "dispatch.jsonl"), `${JSON.stringify(entry)}\n`, { flush: true });
}

const loop = new AgentLoop(store, sessionId, {
  prepareContext: async events => deriveModelMessages(events),
  async model(messages, { stepId }) {
    recordDispatch({ model: messages });
    if (gated && stepId === `${turnId}:1`) return { text: "Reading source.", calls: [read] };
    if (stepId === `${turnId}:${gated ? 2 : 1}`) return { text: "Applying edit.", calls: [edit] };
    return { text: "Edit finished." };
  },
  tools: new Map([
    ["read", {
      async execute({ callId }) {
        recordDispatch({ tool: callId });
        return { text: "source\n".repeat(5_000) + "end-of-source" };
      },
    }],
    ["edit", {
      approval: () => gated ? {
        kind: "edit_review",
        approveOption: "approve",
        question: {
          id: "review", text: "Apply this edit?", allowFreeform: false,
          options: [{ id: "approve", label: "Apply" }],
        },
      } : undefined,
      async execute({ callId }) {
        recordDispatch({ tool: callId });
        if (holdEdit) {
          // The mock side effect is on disk, but no tool result can be committed.
          process.send("tool-running");
          await new Promise(() => {});
        }
        return { text: "Edit applied." };
      },
    }],
  ]),
  storeResult: (_sessionId, callId, text) => spill.prepare(callId, text),
});

process.on("message", async command => {
  if (command === "start") {
    holdEdit = !gated;
    submitSessionInput(store, sessionId, { messageId: "prompt", text: "Update the document." });
    process.send(await loop.start(turnId, () => "docx"));
  } else if (command === "resume") {
    process.send(await loop.resume(turnId));
  } else {
    throw new Error(`Unknown process fixture command: ${command}`);
  }
});
process.send("opened");
