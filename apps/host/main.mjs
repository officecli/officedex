import { isAbsolute } from "node:path";
import { createFsTools, fsToolDefinitions } from "../../packages/harness-tools/src/fs-tools.mjs";
import { createScriptTools, scriptToolDefinitions } from "../../packages/harness-tools/src/script-tools.mjs";
import { createMcpClient } from "../../packages/harness-tools/src/mcp-client.mjs";
import { migrateLegacy } from "../../packages/legacy-migration/src/migrate.mjs";
import { importArchives } from "../../packages/legacy-migration/src/archives.mjs";
import { createMcpServers, mcpVault } from "./src/mcp-servers.mjs";
import { desktopCredentialClient } from "../../packages/harness-llm/src/byok-runtime.mjs";
import { createAgentMcp } from "./src/agent-mcp.mjs";
import { createAgentFiles } from "./src/agent-files.mjs";
import { createAgentScripts } from "./src/agent-scripts.mjs";
import { createGeneralCapabilities } from "./src/general-capabilities.mjs";
import { startGateway } from "./src/gateway.mjs";
import { createLibrary } from "./src/library.mjs";
import { createSessions } from "./src/sessions.mjs";
import { createAttachmentSource } from "./src/attachment-source.mjs";
import { createTemplates } from "./src/templates.mjs";
import { createFileGrants } from "./src/file-grants.mjs";
import { createHostedServices } from "./src/hosted-model.mjs";
import { createHostAuth } from "./src/auth.mjs";
import { createHostSystem } from "./src/system.mjs";
import { createProviderSettings } from "./src/provider-settings.mjs";
import { createUpdateClient, createUpdates } from "./src/updates.mjs";
import { createOfficeCliUpdateRoutes } from "./src/officecli-updates.mjs";
import { createGeneration, createHostGenerationRunner, createTemplateLearner } from "./src/generation.mjs";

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
    const desktopUpdates = boot.nativeUpdates === true ? createUpdateClient(process) : undefined;
    if (desktopUpdates) resources.push(desktopUpdates);
    const updates = createUpdates(boot.userData, { currentVersion: boot.currentVersion, desktop: desktopUpdates });
    resources.push(updates);
    const grants = createFileGrants(process);
    resources.push(grants);
    const library = createLibrary(boot.userData, grants);
    resources.push(library);
    const hosted = createHostedServices();
    const settings = createProviderSettings(boot.userData, { checkHosted: hosted.check });
    resources.push(settings);
    await migrateLegacy(boot.userData, { importLibrary: library.importLegacy, importSettings: settings.importLegacy, importArchives });
    const openRunner = createHostGenerationRunner({ getProvider: settings.resolveGeneration });
    const templates = createTemplates(boot.userData, {
      authorizeSource: grants.authorizeSource, consumeTemplateSource: grants.consumeTemplateSource,
      learnTemplate: createTemplateLearner({ openRunner }),
    });
    resources.push(templates);
    const officeCliUpdates = createOfficeCliUpdateRoutes(process, { supported: boot.officeCliUpdates === true });
    resources.push(officeCliUpdates);
    const auth = createHostAuth();
    resources.push(auth);
    const system = createHostSystem(process);
    resources.push(system);
    const credentials = desktopCredentialClient(process);
    resources.push(credentials);
    const mcpServers = createMcpServers(boot.userData, { createClient: createMcpClient, vault: mcpVault(credentials),
      workspaceBridge: library.workspaceBridge, openExternal: system.openExternal });
    resources.push(mcpServers);
    const publish = message => gateway.publish(message);
    const generate = createGeneration({ library, templates, openRunner, publish });
    const hostedComplete = async request => {
      try { return await hosted.complete(request); }
      finally { auth.invalidate(); }
    };
    const attachmentSource = createAttachmentSource(process);
    resources.push(attachmentSource);
    const complete = request => settings.complete(request, hostedComplete);
    const sessions = createSessions(boot.userData, {
      withModel: settings.withModel, resolveModelId: settings.resolveModelId,
      onEvent: event => gateway?.publish({ type: "session.event", sessionId: event.sessionId, event }),
      publish, generate, baseImageTaskId: library.baseImageTaskId,
      withCleanAttachmentSource: attachmentSource.withCleanSource,
      agentMcp: createAgentMcp(mcpServers),
      agentFiles: createAgentFiles({ resolveFsGrant: library.resolveFsGrant, fsToolDefinitions, createFsTools }),
      agentScripts: process.platform === "darwin" ? createAgentScripts({
        resolveFsGrant: library.resolveFsGrant, resolveScriptFile: library.resolveScriptFile, scriptToolDefinitions, createScriptTools,
      }) : undefined,
      agentCapabilities: createGeneralCapabilities({
        userData: boot.userData,
        ...(boot.skillsRoot && { skillRoots: [boot.skillsRoot] }),
        complete,
        async hostedSearch(request) {
          try { return await hosted.search(request); }
          finally { auth.invalidate(); }
        },
        resolveFsGrant: library.resolveFsGrant,
        createFsTools,
      }),
      complete,
      async findFile(id) {
        try {
          const response = await library.route({ method: "GET", pathname: `/v1/files/${encodeURIComponent(id)}` });
          return response?.status === 200 ? response.body : undefined;
        } catch (error) {
          if (![400, 404].includes(error.status)) throw error;
        }
      },
    });
    resources.push(sessions);
    if (closing) return;
    gateway = await startGateway({ token: boot.HOST_AUTH_TOKEN,
      routes: [
        // No first-run wizard is installed in this Host. The workspace can still open native files.
        ({ method, pathname }) => method === "GET" && pathname === "/v1/setup" ? { status: 200, body: null } : undefined,
        ...[library, templates, sessions, updates, officeCliUpdates, settings, mcpServers, auth, system].map(service => request => service.route(request)),
      ],
      readEvents: sessions.readEvents, onToolResult: sessions.receiveToolResult });
    if (closing) { await gateway.close(); return; }
    process.send({ type: "host:ready", port: gateway.port });
    void mcpServers.startBackground();
  } catch {
    process.exitCode = 1;
    await close();
  }
});
