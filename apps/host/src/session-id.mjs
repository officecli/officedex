import { checkSessionId } from "../../../packages/harness-core/src/session-store.ts";

export const workspaceArtifactsSubscription = "workspace-artifacts";

export function checkConversationId(id) {
  if (typeof id !== "string" || id.toLowerCase() === workspaceArtifactsSubscription) {
    throw new Error("Invalid session id");
  }
  checkSessionId(id);
}
