import type { AgentEvent, AgentPort, AgentTask, AgentTaskSummary, FileMeta, SendInput } from "../shared/uiPort";
import { hostResult, type HostRequest } from "./hostHttp";
import type { DocumentReview, DocumentReviewDecision } from "@officedex/contracts/document-review";

const activeSessions = new Map<string, WebSocket>();
const listeners = new Set<(sessionId: string) => void>();

export function reportHostSessionEvent(sessionId: string, stream: WebSocket) {
  if (activeSessions.get(sessionId) !== stream) return;
  for (const listener of listeners) listener(sessionId);
}

/** A validated replay frame confirms the Host registered the subscription. */
export function reportHostSessionSubscribed(sessionId: string, stream: WebSocket) {
  activeSessions.set(sessionId, stream);
  reportHostSessionEvent(sessionId, stream);
}

export function reportHostSessionDisconnected(sessionId: string, stream: WebSocket) {
  if (activeSessions.get(sessionId) === stream) activeSessions.delete(sessionId);
}

function isSubscribed(sessionId: string) {
  return activeSessions.get(sessionId)?.readyState === WebSocket.OPEN;
}

function waitForSession(sessionId: string) {
  if (isSubscribed(sessionId)) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      listeners.delete(ready);
      reject(new Error("The document is waiting for its Host connection. Try sending again."));
    }, 10_000);
    function ready(id: string) {
      if (id !== sessionId) return;
      clearTimeout(timeout);
      listeners.delete(ready);
      resolve();
    }
    listeners.add(ready);
  });
}

function routeId(id: string) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error("Invalid Host session or turn ID");
  return encodeURIComponent(id);
}

function sessionPath(id: string) {
  return `/v1/sessions/${routeId(id)}`;
}

export function createHostSessionReader(request: HostRequest): Pick<AgentPort, "list" | "current" | "openConversation"> {
  function list(query: URLSearchParams) {
    const suffix = query.size ? `?${query}` : "";
    return hostResult(request<AgentTaskSummary[]>("GET", `/v1/sessions${suffix}`));
  }
  async function openConversation(folderId: string, sessionId: string) {
    const task = await hostResult(request<AgentTask | null>("GET", `${sessionPath(sessionId)}/projection`));
    if (task && (task.folderId !== folderId || (task.conversationId ?? task.id) !== sessionId)) {
      throw new Error("Host returned a task from another conversation");
    }
    return task;
  }
  return {
    openConversation,
    list(options) {
      const query = new URLSearchParams();
      if (options?.limit !== undefined) query.set("limit", String(options.limit));
      if (options?.individualRuns) query.set("individualRuns", "true");
      return list(query);
    },
    async current(folderId) {
      const [latest] = await list(new URLSearchParams({ folderId, limit: "1" }));
      return latest ? openConversation(folderId, latest.conversationId ?? latest.id) : null;
    },
  };
}

type EditorDocument = "docx" | "xlsx" | "pptx";
type MediaDocument = "img" | "gif";
type GenerationMode = Pick<SendInput, "generationMode">;
type OfficeGeneration =
  | (GenerationMode & { kind: "pptx"; documentType: "pptx"; templateId?: string; includeImages: boolean; enableWebSearch?: true })
  | (GenerationMode & { kind: "document"; documentType: "docx" | "xlsx" })
  | { kind: "image"; documentType: "img"; ratio?: "square" | "landscape" | "portrait"; size?: string; style?: string; baseFileId?: string }
  | { kind: "gif"; documentType: "gif"; fps?: number };
type SubmissionIdentity = Pick<SendInput, "messageId" | "inputIntent" | "approvalMode">;
type Turn = Pick<SendInput, "text" | "mentions" | "attachments" | "reference"> & SubmissionIdentity;
type Answer = Parameters<AgentPort["answer"]>[0];
type ProjectionListener = (event: AgentEvent) => void;

export const hostMediaTextOnly = "Remove the attachments and extra references to continue. To edit a picture, open a PNG, JPEG or WebP in the project.";
export function canUseImageBase(name: string | undefined) {
  return /\.(?:png|jpe?g|webp)$/i.test(name ?? "");
}

export function isWorkbookImageName(name: string) {
  return /\.(png|jpe?g|gif)$/i.test(name);
}

export function createHostSessions(request: HostRequest, legacy: AgentPort) {
  const reader = createHostSessionReader(request);
  const folders = new Map<string, string>();
  const reviewedEdits = new Map<string, string>();
  const creating = new Map<string, Promise<AgentTask>>();
  const projectionListeners = new Set<ProjectionListener>();
  const pending = new Map<string, { rerun: boolean }>();
  const cached = new Map<string, string>();

  function remember(task: AgentTask | null) {
    if (task) {
      const sessionId = task.conversationId ?? task.id;
      folders.set(sessionId, task.folderId);
      for (const run of [task, ...(task.history ?? [])]) {
        if (run.suggestion?.undoable && !run.suggestion.granularReview) reviewedEdits.set(run.suggestion.id, sessionId);
      }
    }
    return task;
  }

  async function refresh(id: string) {
    const folder = folders.get(id);
    if (!folder || !projectionListeners.size) return;
    const inflight = pending.get(id);
    if (inflight) {
      inflight.rerun = true;
      return;
    }
    const state = { rerun: false };
    pending.set(id, state);
    try {
      do {
        state.rerun = false;
        const task = remember(await reader.openConversation(folder, id));
        if (!task || !isSubscribed(id) || !projectionListeners.size) continue;
        const snapshot = JSON.stringify(task);
        if (cached.get(id) === snapshot) continue;
        cached.set(id, snapshot);
        for (const listener of projectionListeners) listener({ kind: "task", task });
      } while (state.rerun);
    } catch {
      // The next stream event or explicit projection read can recover the view.
    } finally {
      pending.delete(id);
    }
  }

  const onEvent = (id: string) => { void refresh(id); };

  async function prepare({ key, sessionId, folderId, title, documentType }: {
    key: string; sessionId?: string; folderId: string; title: string; documentType?: EditorDocument | MediaDocument;
  }) {
    if (sessionId) {
      const existing = await reader.openConversation(folderId, sessionId);
      if (existing) {
        remember(existing);
        return existing;
      }
    }
    let draft = creating.get(key);
    if (!draft) {
      draft = (async () => {
        const created = await hostResult(request<AgentTask>("POST", "/v1/sessions", {
          ...(sessionId ? { id: sessionId } : {}), title, folderId, documentType,
        }));
        const id = created.conversationId ?? created.id;
        sessionPath(id);
        if (sessionId && id !== sessionId) throw new Error("Host created a different conversation");
        if (created.folderId !== folderId) throw new Error("Host created a session in another folder");
        remember(created);
        return created;
      })();
      creating.set(key, draft);
      const clear = () => creating.delete(key);
      void draft.then(clear, clear);
    }
    return draft;
  }

  async function post(id: string, route: string, input: Record<string, unknown>, isVisible: () => boolean) {
    const assertVisible = () => {
      if (!isVisible()) throw new Error("The document or conversation changed. Reopen it and try again.");
    };
    try {
      await waitForSession(id);
    } catch (error) {
      assertVisible();
      throw error;
    }
    assertVisible();
    if (!isSubscribed(id)) throw new Error("The document's Host session disconnected.");
    const result = await hostResult(request<{ kind: string }>("POST", `${sessionPath(id)}/${route}`, {
      messageId: crypto.randomUUID(), ...input,
    }));
    void refresh(id);
    if (result.kind !== "accepted") throw new Error("The Host needs a valid answer to the pending question.");
  }

  async function send(id: string, fileId: string | undefined, turn: Turn, isVisible: () => boolean) {
    const mentions = [...new Set([...(fileId ? [fileId] : []), ...turn.mentions.filter(item => item.kind === "file").map(item => item.id)])];
    await post(id, "turns", {
      text: turn.text, mentions, ...inputFields(turn),
      ...(turn.attachments.length ? { attachments: turn.attachments.map(({ id, name }) => ({ fileId: id, name })) } : {}),
      ...(turn.reference ? { reference: turn.reference } : {}),
    }, isVisible);
  }

  function inputFields(turn: SubmissionIdentity) {
    return {
      ...(turn.messageId && { messageId: turn.messageId }),
      ...(turn.inputIntent === "queue" && { intent: turn.inputIntent }),
      ...(turn.approvalMode && { approvalMode: turn.approvalMode }),
    };
  }

  async function answer(task: AgentTask, input: Answer, isVisible: () => boolean) {
    const id = task.conversationId ?? task.id;
    const gate = task.question?.id;
    if (!gate || gate === "." || gate === ".." || /[/\\\x00-\x1f\x7f]/.test(gate)) throw new Error("No valid Host question is pending.");
    await post(id, `gates/${encodeURIComponent(gate)}/resolve`, {
      ...input,
      ...(input.outline && { outline: input.outline.map(({ slide, title }) => ({ slide, title })) }),
    }, isVisible);
  }

  async function importWorkbookImage(path: string, folderId: string) {
    const file = await hostResult(request<FileMeta>("POST", "/v1/files", { path, folderId }));
    if (file.type !== "image" || file.folderId !== folderId || !isWorkbookImageName(file.name)) {
      throw new Error("Choose a PNG, JPEG or GIF from this workbook's project.");
    }
    return file;
  }

  async function importAttachment(path: string, folderId: string) {
    const file = await hostResult(request<FileMeta>("POST", "/v1/files", { path, folderId }));
    if (file.folderId !== folderId) throw new Error("The attachment belongs to another project.");
    return file;
  }

  async function cancel(task: AgentTask) {
    const id = task.conversationId ?? task.id;
    const result = await hostResult(request<{ kind: string }>("POST", `${sessionPath(id)}/turns/${routeId(task.id)}/cancel`));
    if (result.kind === "edit-dispatched") {
      throw new Error("The edit was already sent to the editor. Wait for its result and inspect the document before trying again.");
    }
    if (result.kind !== "stopped") throw new Error("The Host did not confirm the turn stopped.");
    void refresh(id);
  }

  async function control(task: AgentTask, action: "pause" | "resume") {
    const id = task.conversationId ?? task.id;
    await hostResult(request("POST", `${sessionPath(id)}/turns/${routeId(task.id)}/${action}`));
    void refresh(id);
  }

  async function intervene(task: AgentTask, text: string, messageId: string | undefined, isVisible: () => boolean) {
    const id = task.conversationId ?? task.id;
    await post(id, `turns/${routeId(task.id)}/intervene`, { text, ...(messageId && { messageId }) }, isVisible);
  }

  async function reviewParagraph(task: AgentTask, action: "edit" | "keep" | "accept", body: { id: string; revision: number; text?: string }) {
    const id = task.conversationId ?? task.id;
    await hostResult(request("POST", `${sessionPath(id)}/turns/${routeId(task.id)}/draft/${action}`, body));
    await refresh(id);
  }

  async function exportWordDraft(task: AgentTask) {
    const id = task.conversationId ?? task.id;
    return hostResult(request<{ id: string; name: string }>("POST", `${sessionPath(id)}/turns/${routeId(task.id)}/draft/export`));
  }

  function documentReviewPath(task: AgentTask) {
    const id = task.conversationId ?? task.id;
    return `${sessionPath(id)}/turns/${routeId(task.id)}/review`;
  }

  function documentReview(task: AgentTask) {
    return hostResult(request<DocumentReview | null>("GET", documentReviewPath(task)));
  }

  function decideDocumentReview(task: AgentTask, item: string, decision: DocumentReviewDecision) {
    return hostResult(request<DocumentReview>("POST", `${documentReviewPath(task)}/${routeId(item)}`, decision));
  }

  async function reviewEdit(id: string, action: "apply" | "undo" | "reject") {
    const sessionId = reviewedEdits.get(id);
    if (!sessionId) {
      if (action === "apply") return legacy.applySuggestion(id);
      if (action === "undo") return legacy.undoSuggestion(id);
      if (!legacy.rejectSuggestion) throw new Error("Review is unavailable.");
      return legacy.rejectSuggestion(id);
    }
    await hostResult(request("POST", `${sessionPath(sessionId)}/edits/${routeId(id)}/${action}`));
    void refresh(sessionId);
  }

  const agent: AgentPort = {
    ...legacy, ...reader,
    applySuggestion: id => reviewEdit(id, "apply"),
    undoSuggestion: id => reviewEdit(id, "undo"),
    rejectSuggestion: id => reviewEdit(id, "reject"),
    async suggestionChanges(id) {
      const sessionId = reviewedEdits.get(id);
      if (!sessionId) {
        if (!legacy.suggestionChanges) throw new Error("Review is unavailable.");
        return legacy.suggestionChanges(id);
      }
      return hostResult(request<Array<{ part: string; before: string; after: string }>>(
        "GET", `${sessionPath(sessionId)}/edits/${routeId(id)}`,
      ));
    },
    async openConversation(folder, id) {
      const task = remember(await reader.openConversation(folder, id));
      if (task && isSubscribed(id)) void refresh(id);
      return task;
    },
    async current(folder) { return remember(await reader.current(folder)); },
    subscribe(listener) {
      projectionListeners.add(listener);
      listeners.add(onEvent);
      return () => {
        projectionListeners.delete(listener);
        if (!projectionListeners.size) listeners.delete(onEvent);
      };
    },
    async startConversation(folderId) {
      for (const listener of projectionListeners) listener({ kind: "cleared", folderId });
    },
  };
  async function queue(task: AgentTask, messageId?: string) {
    const id = task.conversationId ?? task.id;
    const base = `${sessionPath(id)}/queue`;
    if (messageId) await hostResult(request("DELETE", `${base}/messages/${routeId(messageId)}`));
    else await hostResult(request("POST", `${base}/continue`));
    await refresh(id);
  }
  async function changeQueued(task: AgentTask, messageId: string,
    command: { text: string; operationId: string } | { beforeId: string | null; operationId: string } | { send: true; turnId?: string }) {
    const id = task.conversationId ?? task.id;
    const base = `${sessionPath(id)}/queue/messages/${routeId(messageId)}`;
    if ("send" in command) await hostResult(request("POST", `${base}/send`, { turnId: command.turnId }));
    else await hostResult(request("PATCH", base, command));
    await refresh(id);
  }
  const generate = (id: string, text: string, generation: OfficeGeneration, isVisible: () => boolean, identity: SubmissionIdentity = {}) =>
    post(id, "turns", { text, generation, ...inputFields(identity) }, isVisible);
  return { agent, prepare, send, generate, answer, cancel, control, intervene, reviewParagraph, exportWordDraft, documentReview, decideDocumentReview, queue, changeQueued, importAttachment, importWorkbookImage,
    owns: (task: AgentTask) => folders.get(task.conversationId ?? task.id) === task.folderId };
}

const nativeSessions = new WeakMap<AgentPort, ReturnType<typeof createHostSessions>>();

export function withHostSessions(request: HostRequest, legacy: AgentPort): AgentPort {
  const sessions = createHostSessions(request, legacy);
  nativeSessions.set(sessions.agent, sessions);
  return sessions.agent;
}

export function hostEditorSessions(agent: AgentPort) {
  return nativeSessions.get(agent);
}
