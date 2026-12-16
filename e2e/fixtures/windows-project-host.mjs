import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { createAgentFiles } from "../../apps/host/src/agent-files.mjs";
import { createAgentScripts } from "../../apps/host/src/agent-scripts.mjs";
import { startGateway } from "../../apps/host/src/gateway.mjs";
import { createGeneration, createHostGenerationRunner } from "../../apps/host/src/generation.mjs";
import { createLibrary } from "../../apps/host/src/library.mjs";
import { createProviderSettings } from "../../apps/host/src/provider-settings.mjs";
import { createSessions } from "../../apps/host/src/sessions.mjs";
import { fsToolDefinitions } from "../../packages/harness-tools/src/fs-tools.mjs";
import { scriptToolDefinitions } from "../../packages/harness-tools/src/script-tools.mjs";
import { lookupTools, recoveryTools } from "./windows-project-tools.mjs";

process.once("message", async ({ userData, HOST_AUTH_TOKEN }) => {
  const library = createLibrary(userData);
  const settings = createProviderSettings(userData);
  const publish = message => gateway.publish(message);
  const openRunner = createHostGenerationRunner({ getProvider: settings.resolveGeneration });
  const sessions = createSessions(userData, {
    withModel: settings.withModel, resolveModelId: settings.resolveModelId,
    complete: request => settings.complete(request, () => { throw new Error("Expected the local fixture model"); }),
    publish, onEvent: event => publish({ type: "session.event", sessionId: event.sessionId, event }),
    generate: createGeneration({ library, openRunner, publish }),
    agentFiles: createAgentFiles({ resolveFsGrant: library.resolveFsGrant, fsToolDefinitions,
      createFsTools: recoveryTools(await realpath(join(userData, "workspace"))) }),
    agentScripts: createAgentScripts({ resolveFsGrant: library.resolveFsGrant, scriptToolDefinitions,
      createScriptTools: lookupTools }),
  });
  const gateway = await startGateway({
    token: HOST_AUTH_TOKEN, readEvents: sessions.readEvents, onToolResult: sessions.receiveToolResult,
    routes: [
      ({ pathname }) => pathname === "/v1/setup" ? { status: 200, body: null } : undefined,
      ...[library, sessions, settings].map(service => request => service.route(request)),
    ],
  });
  process.once("disconnect", async () => {
    for (const resource of [gateway, sessions, settings, library]) await resource.close?.();
  });
  process.send({ type: "host:ready", port: gateway.port });
});
