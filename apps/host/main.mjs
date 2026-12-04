import { isAbsolute } from "node:path";
import { startGateway } from "./src/gateway.mjs";
import { createLibrary } from "./src/library.mjs";
import { createSessions } from "./src/sessions.mjs";
import { createTemplates } from "./src/templates.mjs";
import { createFileGrants } from "./src/file-grants.mjs";

let gateway;
const resources = [];
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  try {
    await gateway?.close();
    for (const resource of resources.reverse()) await resource.close?.();
  } finally {
    if (process.connected) process.disconnect();
  }
}
process.once("disconnect", close);
process.once("SIGTERM", close);
if (!process.send) throw new Error("Host requires Desktop IPC");
process.once("message", async boot => {
  try {
    if (boot?.type !== "host:bootstrap" || !/^[\da-f]{64}$/.test(boot.HOST_AUTH_TOKEN) ||
        typeof boot.userData !== "string" || !isAbsolute(boot.userData)) throw new Error("Invalid bootstrap");
    const grants = createFileGrants(process);
    resources.push(grants);
    const library = createLibrary(boot.userData, grants);
    resources.push(library);
    const templates = createTemplates(boot.userData, grants);
    resources.push(templates);
    const sessions = createSessions(boot.userData, { onEvent: event =>
      gateway?.publish({ type: "session.event", sessionId: event.sessionId, event }) });
    resources.push(sessions);
    if (closing) return;
    gateway = await startGateway({ token: boot.HOST_AUTH_TOKEN,
      routes: [library, templates, sessions].map(service => request => service.route(request)),
      readEvents: id => sessions.readEvents(id) });
    if (closing) { await gateway.close(); return; }
    process.send({ type: "host:ready", port: gateway.port });
  } catch {
    process.exitCode = 1;
    await close();
  }
});
