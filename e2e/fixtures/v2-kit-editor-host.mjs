import * as fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startGateway } from "../../apps/host/src/gateway.mjs";
import { createLibrary } from "../../apps/host/src/library.mjs";
import { createSessions } from "../../apps/host/src/sessions.mjs";
import { createSessionDisk } from "../../packages/harness-core/src/session-disk.ts";
import { SessionStore } from "../../packages/harness-core/src/session-store.ts";
import { EditorRequests } from "../../packages/harness-tools/src/editor-requests.ts";

// The direct tool probe and deterministic model both use the production journal and gateway.
let close = async () => {};
process.once("disconnect", () => void close());
process.once("SIGTERM", () => void close());
process.once("message", async ({ userData, HOST_AUTH_TOKEN }) => {
  const library = createLibrary(userData);
  const sessions = createSessions(userData, {
    onEvent: event => gateway.publish({ type: "session.event", sessionId: event.sessionId, event }),
    publish: request => gateway.publish(request),
    async findFile(id) {
      return (await library.route({ method: "GET", pathname: `/v1/files/${encodeURIComponent(id)}` }))?.body;
    },
    async complete({ messages, tools }) {
      const prompts = {
        "Replace the opening sentence.": {
          name: "word_replaceExact", args: { find: "P207 original text", text: "P207 persisted edit" },
        },
        "Add a slide annotation.": {
          name: "presentation_runScript",
          args: { operations: [{ op: "addTextBox", slide: 0, text: "P207 persisted edit" }] },
        },
        "Undo the slide annotation.": { name: "presentation_undo", args: {} },
        "Update the existing slide title.": { name: "presentation_inspect", args: {} },
      };
      const turn = messages.findLastIndex(message => message.role === "user" && Object.hasOwn(prompts, message.content));
      if (turn < 0) throw new Error("Unexpected deterministic model prompt");
      const receipts = messages.slice(turn + 1).filter(message => message.role === "tool");
      let call = prompts[messages[turn].content];
      if (call.name === "presentation_inspect" && receipts.length === 1) {
        const { slides } = JSON.parse(receipts[0].content);
        const [slide] = slides;
        const title = slide.shapes.find(shape => shape.text === "After shortcut" && shape.textEditable);
        if (!title) throw new Error("Inspection did not locate the existing title");
        call = { name: "presentation_runScript", args: { operations: [{
          op: "replaceShapeText", slideId: slide.id, shapeId: title.id,
          expectedText: title.text, text: "P207 updated existing title",
        }] } };
      } else if (receipts.length) {
        return { text: "Finished the test edit." };
      }
      if (!tools.some(tool => tool.name === call.name)) throw new Error(`Fixture tool unavailable: ${call.name}`);
      return { text: "Proposed test edit.", calls: [{ callId: crypto.randomUUID(), ...call }] };
    },
  });
  const store = new SessionStore(createSessionDisk(path.join(userData, "v2", "sessions"), fs, DatabaseSync));
  const fixtures = {};
  const sessionId = "e2e-editing";
  const { body: [folder] } = await library.route({ method: "GET", pathname: "/v1/folders" });
  store.append(sessionId, { type: "session.created", payload: { title: "Kit editing", folderId: folder.id } });
  for (const name of fs.readdirSync(path.join(userData, "workspace"))) {
    const { body: file } = await library.route({
      method: "POST", pathname: "/v1/files", body: { path: path.join(userData, "workspace", name) },
    });
    fixtures[name] = file.id;
  }

  const dispatcher = new EditorRequests(message => gateway.publish(message), (sessionId, input) => {
    const event = store.append(sessionId, input);
    gateway.publish({ type: "session.event", sessionId, event });
    return event;
  });
  const gateway = await startGateway({
    token: HOST_AUTH_TOKEN,
    routes: [
      async ({ method, pathname, body }) => {
        // Permit normal Shell startup without an updater or network access.
        if ((method === "GET" && pathname === "/v1/update/status") ||
            (method === "POST" && pathname === "/v1/update/check")) {
          return { status: 200, body: { currentVersion: "2.0.0", mandatory: false, updateAvailable: false } };
        }
        if (method === "GET" && pathname === "/__e2e/editor-fixtures") {
          return { status: 200, body: { sessionId, fixtures } };
        }
        if (method !== "POST" || pathname !== "/__e2e/editor-tool") return;
        const { name, operation: { tool, args } } = body;
        const targetFileId = fixtures[name];
        if (typeof targetFileId !== "string") return { status: 404 };
        const turnId = crypto.randomUUID();
        store.append(sessionId, { type: "turn.start", payload: { turnId, messageId: turnId } });
        try {
          const result = await dispatcher.dispatch({
            turnId, sessionId, targetFileId, timeoutMs: 20_000, tool, args,
          });
          return { status: 200, body: { result } };
        } catch (error) {
          return { status: 409, body: { error: error.message } };
        }
      },
      request => library.route(request),
      request => sessions.route(request),
    ],
    readEvents: id => sessions.readEvents(id),
    onToolResult: (result, id) => {
      if (id === sessionId) dispatcher.receive(result, id);
      else sessions.receiveToolResult(result, id);
    },
  });
  close = async () => {
    dispatcher.close();
    await sessions.close();
    await gateway.close();
    library.close();
    if (process.connected) process.disconnect();
  };
  process.send({ type: "host:ready", port: gateway.port });
});
