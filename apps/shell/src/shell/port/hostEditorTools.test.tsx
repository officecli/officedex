import { act, cleanup, fireEvent, renderHook, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ClientStreamMsg } from "@officedex/contracts/stream-protocol";
import { attachmentEditTimeoutMs } from "@officedex/contracts/editor-bridge";
import { subscribeHostEditorTools, type ActiveClientEditor } from "../../services/hostEditorTools";
import { createHostHttp } from "../../services/hostHttp";
import { clearHostSessionControl, createHostSessions, reportHostSessionDisconnected, withHostSessions } from "../../services/hostSessions";
import type { AgentTask, FileMeta } from "../../shared/uiPort";
import { useHostEditorTools } from "../agent/useHostEditorTools";
import type { CanvasAdapter } from "../editor/canvasContract";
import { createTestCanvasAdapter } from "../editor/testCanvasAdapter";
import { createFakePptxTemplates } from "./fake/fakePptxTemplates";
import { seedFiles } from "./fake/seed";
import { writeLibraryMeta } from "../state/libraryMeta";
import * as shellContext from "../state/ShellContext";
import { renderShell } from "../test/renderShell";

class Socket {
  static OPEN = 1;
  readyState = 0;
  messages: ClientStreamMsg[] = [];
  onmessage?: (event: { data: unknown }) => void;
  onopen?: () => void;
  onclose?: () => void;

  constructor(readonly url: URL, readonly protocols: string[]) { sockets.push(this); }
  send(data: string) { this.messages.push(JSON.parse(data)); }
  open() { this.readyState = Socket.OPEN; this.onopen?.(); }
  close() { this.readyState = 3; this.onclose?.(); }
  receive(data: unknown) { this.onmessage?.({ data: JSON.stringify(data) }); }
}

const sockets: Socket[] = [];
const sessionId = "conversation-a";
const targetFileId = "file-plan";
const credentials = { origin: "http://127.0.0.1:50123", token: "a".repeat(64) };
const connection = async () => credentials;
const command = (callId: string, overrides: Record<string, unknown> = {}) => ({
  type: "client_tool.request", sessionId, callId, targetFileId, timeoutMs: 30_000,
  tool: "word.replaceSelection", args: { text: "Revised" }, ...overrides,
});
const enter = async (index = 0) => {
  await waitFor(() => expect(sockets[index]).toBeDefined());
  const socket = sockets[index];
  socket.open();
  return socket;
};
const receive = (socket: Socket, data: unknown) => act(async () => { socket.receive(data); });
const journal = (seq: number) => ({ type: "session.event", sessionId, event: { schemaVersion: 1, sessionId, seq } });
const slide = (text: string, overrides: Record<string, unknown> = {}) => ({
  type: "pptx.vibe_ops", sessionId, taskId: "deck-turn", slideIndex: 2, phase: "ready",
  liveProtocol: 2, seq: 1, revision: 1, attemptId: "fixture-attempt",
  svg: `<svg xmlns="http://www.w3.org/2000/svg"><text>${text}</text></svg>`, ...overrides,
});
const disposers: Array<() => void> = [];

function subscribe(activeEditor: () => ActiveClientEditor | null, connect = connection) {
  const dispose = subscribeHostEditorTools({ connection: connect, sessionId, activeEditor, seenCalls: new Map() });
  disposers.push(dispose);
  return dispose;
}

beforeEach(() => {
  sockets.length = 0;
  vi.stubGlobal("WebSocket", Socket);
});

afterEach(() => {
  cleanup();
  localStorage.removeItem("officedex.planMode");
  for (const dispose of disposers.splice(0)) dispose();
  clearHostSessionControl(sessionId);
  clearHostSessionControl("img-session");
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("uses App conversation scope and its mounted canvas, then switches the Host subscription on navigation", async () => {
  const canvas = createTestCanvasAdapter();
  const executeClientTool = vi.fn(async () => ({ noChanges: true }));
  const invalidate = vi.fn();
  const shell = await renderShell({ canvas: Object.assign(canvas.adapter, { executeClientTool, invalidate }), hostConnection: connection });
  const idle = await enter();
  expect(idle.messages.at(-1)).toEqual({ type: "session.subscribe", sessionId: "workspace-artifacts" });
  await shell.dispatch({ type: "open-local-file", fileId: targetFileId });
  const artifact = { type: "artifact.changed", fileId: targetFileId, filePath: "/output/deck.pptx",
    sha256: "1".repeat(64), source: "officecli" };
  await receive(idle, { ...artifact, sha256: "malformed" });
  await receive(idle, artifact);
  expect(invalidate).toHaveBeenCalledExactlyOnceWith(targetFileId);
  await shell.dispatch({ type: "resume-chat",
    chat: { folderId: "folder-launch", conversationId: sessionId }, fileId: targetFileId });
  const first = await enter(1);
  expect(idle.readyState).toBe(3);
  expect(first.url.href).toBe("ws://127.0.0.1:50123/v1/stream");
  expect(first.protocols).toEqual(["officedex", credentials.token]);
  expect(first.messages).toEqual([{ type: "session.subscribe", sessionId }]);
  expect(canvas.mount).toHaveBeenCalledWith(shell.canvasHost());
  expect(canvas.show).toHaveBeenCalledWith(expect.objectContaining({ id: targetFileId }), expect.anything());
  await receive(first, command("wrong-scope", { sessionId: "conversation-b" }));
  await receive(first, command("wrong-file", { targetFileId: "file-brief" }));
  await receive(first, command("right-file"));
  expect(executeClientTool.mock.calls).toEqual([[targetFileId, "right-file", {
    tool: "word.replaceSelection", args: { text: "Revised" },
  }]]);
  expect(first.messages.slice(1)).toEqual([
    expect.objectContaining({ callId: "wrong-file", ok: false, error: expect.objectContaining({ code: "editor-unavailable" }) }),
    { type: "client_tool.result", callId: "right-file", ok: true, result: { noChanges: true } },
  ]);

  await shell.dispatch({ type: "resume-chat",
    chat: { folderId: "folder-launch", conversationId: "conversation-b" }, fileId: targetFileId });
  const second = await enter(2);
  expect(first.messages.at(-1)).toEqual({ type: "session.unsubscribe", sessionId });
  expect(first.readyState).toBe(3);
  expect(second.messages.at(-1)).toEqual({ type: "session.subscribe", sessionId: "conversation-b" });
  await receive(first, command("old-socket"));
  await receive(first, artifact);
  expect(executeClientTool).toHaveBeenCalledTimes(1);
  expect(invalidate).toHaveBeenCalledTimes(1);
  shell.view.unmount();
  expect(second.messages.at(-1)).toEqual({ type: "session.unsubscribe", sessionId: "conversation-b" });
  expect(second.readyState).toBe(3);
});

it("selects a Local document's own conversation instead of the folder's conversation", async () => {
  localStorage.clear();
  writeLibraryMeta({ chats: { [sessionId]: { fileId: targetFileId, folderId: "folder-launch" } }, projects: {} });
  const { adapter } = createTestCanvasAdapter();
  const executeClientTool = vi.fn(async () => undefined);
  const shell = await renderShell({ canvas: { ...adapter, executeClientTool }, hostConnection: connection, keepStorage: true });
  await shell.dispatch({ type: "open-local-file", fileId: targetFileId });
  const socket = await enter(1);
  expect(socket.messages.at(-1)).toEqual({ type: "session.subscribe", sessionId });
  await receive(socket, command("local-doc"));
  expect(executeClientTool).toHaveBeenCalledWith(targetFileId, "local-doc", expect.anything());
  await shell.dispatch({ type: "open-local-file", fileId: "file-brief" });
  expect(socket.readyState).toBe(3);
  expect((await enter(2)).messages.at(-1)).toEqual({ type: "session.subscribe", sessionId: "workspace-artifacts" });
});

it.each([
  ["xlsx", "sheet", null],
  ["docx", "doc", null],
  ["pptx", "slides", null],
  ["pptx", "slides", targetFileId],
  ["xlsx", "sheet", "file-forecast"],
] as const)("office_create_document streams %s (%s) with active file %s", async (documentType, type, fileId) => {
  const name = `Report.${documentType}`;
  const task: AgentTask = {
    id: "office-turn", conversationId: sessionId, folderId: "folder-launch", title: "Report",
    status: "working", phase: "", steps: [], messages: [{ id: "u", role: "user", text: "Make a report", createdAt: 1 }],
    question: null, suggestion: null,
  };
  let projection = task;
  const request = createHostHttp(connection, async input => Response.json(
    new URL(String(input)).pathname.endsWith("/projection") ? projection : [],
  ));
  const showLive = vi.fn();
  const invalidate = vi.fn();
  const canvas = createTestCanvasAdapter();
  const shell = await renderShell({
    canvas: { ...canvas.adapter, supportsLiveStage: true, invalidate,
      showLiveStage: showLive, showLiveDocumentStage: showLive, showLiveWorkbookStage: showLive },
    hostConnection: connection, wrapAgent: agent => withHostSessions(request, agent),
  });
  await shell.dispatch({ type: "resume-chat", chat: { folderId: task.folderId, conversationId: sessionId }, fileId });
  const stream = await enter(1);
  expect(shell.state().stage).toBe(false);
  projection = { ...task, documentType, steps: [{ id: "s", label: "Model request", state: "active",
    calls: [{ name: "office_create_document", callId: "create", target: name, status: "running" }] }] };
  await receive(stream, journal(1));
  await waitFor(() => expect(shell.view.container).toHaveTextContent(`Create Office document: ${name}`));
  expect(shell.view.container).not.toHaveTextContent("office_create_document");
  expect(shell.state().stage).toBe(fileId === null);
  const frame = { sessionId, taskId: task.id, attemptId: "fixture-attempt", liveProtocol: 2, seq: 1 };
  await receive(stream, type === "slides" ? slide("Report", frame) : type === "sheet"
    ? { ...frame, type: "xlsx.region", region: { kind: "rows", sheet: "Report", index: 0, start: 0, rows: [["Sales"]] } }
    : { ...frame, type: "docx.doc_block", op: { kind: "block", index: 0, blockId: "a", block: { type: "paragraph", text: "Sales" } } });
  if (!fileId) {
    const key = type === "slides" ? "slides" : type === "sheet" ? "regions" : "blocks";
    await waitFor(() => expect(showLive).toHaveBeenCalledWith(expect.objectContaining({
      taskId: task.id, [key]: [expect.anything()],
    })));
  } else {
    expect(showLive.mock.calls.every(([stage]) => !stage)).toBe(true);
    expect(shell.state().activeFileId).toBe(fileId);
  }
  const append = fileId === "file-forecast";
  const artifact = append ? seedFiles().find(file => file.id === fileId)! :
    { ...seedFiles().find(file => file.type === type)!, id: "generated", name, folderId: task.folderId, artifactTaskId: task.id };
  const open = vi.fn(async () => artifact);
  shell.port.files.open = open;
  shell.port.files.list = async () => append ? seedFiles() : [...seedFiles(), artifact];
  const path = `/project/${artifact.name}`;
  await receive(stream, { type: "artifact.changed", fileId: artifact.id, filePath: path, sha256: "1".repeat(64), source: "officecli" });
  if (append) expect(invalidate).toHaveBeenCalledWith(fileId);
  projection = { ...projection, status: "done", outcome: "completed", finishedAt: Date.now(),
    artifact: { name: artifact.name, path, ...(type === "sheet" && { fileId: artifact.id }) } };
  await receive(stream, { ...journal(2), event: { ...journal(2).event, type: "turn.end",
    payload: { turnId: task.id, outcome: "completed" } } });
  await waitFor(() => expect(shell.view.container.querySelector(".dx-agent-result")).toHaveTextContent(artifact.name));
  if (fileId) {
    if (!append) await waitFor(() => expect(shell.state().unreadFileIds).toContain(artifact.id));
    expect(open).not.toHaveBeenCalled();
    expect(shell.state().activeFileId).toBe(fileId);
  } else {
    await waitFor(() => expect(shell.state().activeFileId).toBe(artifact.id));
  }
});

it("renders a preview received before the projected task is known", async () => {
  const task: AgentTask = {
    id: "deck-turn", conversationId: sessionId, folderId: "folder-launch", title: "Draft deck",
    documentType: "pptx", status: "working", phase: "Drawing", steps: [], messages: [], question: null, suggestion: null,
  };
  const projection = Promise.withResolvers<AgentTask>();
  const { adapter } = createTestCanvasAdapter();
  const shell = await renderShell({
    canvas: adapter, hostConnection: connection,
    wrapAgent: agent => ({ ...agent, openConversation: () => projection.promise }),
  });
  await shell.dispatch({ type: "resume-chat",
    chat: { folderId: task.folderId, conversationId: sessionId }, fileId: null });
  const stream = await enter(1);
  await shell.dispatch({ type: "enter-stage" });
  await receive(stream, slide("matching task"));
  await receive(stream, slide("unrelated task", { taskId: "other-task" }));
  await receive(stream, slide("unrelated conversation", { sessionId: "elsewhere" }));
  await receive(stream, slide("invalid page", { slideIndex: -1 }));
  await receive(stream, slide("invalid phase", { phase: "completed" }));
  await receive(stream, slide("legacy preview", { liveProtocol: undefined, seq: undefined, slideIndex: 3 }));
  expect(shell.canvasHost().querySelector("img.shell-streamed-slide")).toBeNull();
  await act(async () => projection.resolve(task));
  await waitFor(() => expect(decodeURIComponent(shell.canvasHost().querySelector("img.shell-streamed-slide")?.getAttribute("src") ?? ""))
    .toContain("matching task"));
  expect(sockets).toHaveLength(2); // One retired workspace connection and one live conversation.
  await shell.dispatch({ type: "open-file", fileId: targetFileId });
  expect(shell.canvasHost().querySelector("img.shell-streamed-slide")).toBeNull();
});

it("keeps a pending preview and uses the current canvas when the adapter changes", async () => {
  const { result, rerender } = renderHook(
    ({ canvas, taskId }: { canvas: CanvasAdapter | null; taskId?: string }) =>
      useHostEditorTools(connection, sessionId, null, canvas, taskId),
    { initialProps: { canvas: null } },
  );
  const stream = await enter();
  const frame = slide("first frame");
  await receive(stream, frame);
  expect(result.current).toBeUndefined();
  const invalidate = vi.fn();
  rerender({ canvas: { ...createTestCanvasAdapter().adapter, invalidate }, taskId: frame.taskId });
  expect(result.current).toEqual(frame);
  expect(sockets).toHaveLength(1);
  await receive(stream, { type: "artifact.changed", fileId: targetFileId, filePath: "/output/deck.pptx",
    sha256: "1".repeat(64), source: "officecli" });
  expect(invalidate).toHaveBeenCalledExactlyOnceWith(targetFileId);
});

it("shows a warning for oversized previews and recovers on the next renderable slide", async () => {
  const task: AgentTask = {
    id: "deck-turn", conversationId: sessionId, folderId: "folder-launch", title: "Draft deck",
    documentType: "pptx", status: "working", phase: "Drawing", steps: [], messages: [], question: null, suggestion: null,
  };
  const shell = await renderShell({
    canvas: createTestCanvasAdapter().adapter, hostConnection: connection,
    wrapAgent: agent => ({ ...agent, openConversation: async () => task }),
  });
  await shell.dispatch({ type: "resume-chat",
    chat: { folderId: task.folderId, conversationId: sessionId }, fileId: null });
  const stream = await enter(1);
  await shell.dispatch({ type: "enter-stage" });
  const stage = within(shell.canvasHost());
  await receive(stream, slide("first page", { slideIndex: 0 }));
  await stage.findByRole("img", { name: "Slide 1" });

  await receive(stream, slide("x".repeat(1024 * 1024), { slideIndex: 1 }));
  expect(await stage.findByRole("alert")).toHaveTextContent("Slide 2 is too large for live preview.");
  expect(stage.getByRole("img", { name: "Slide 1" })).toBeVisible();

  await receive(stream, slide("\u4e2d".repeat(400_000)));
  expect(stage.getByRole("alert")).toHaveTextContent("Slide 3 is too large for live preview.");

  await receive(stream, slide("renderable", { slideIndex: 3 }));
  await stage.findByRole("img", { name: "Slide 4" });
  expect(stage.getByRole("alert")).toHaveTextContent("Slide 2 is too large for live preview.");

  await receive(stream, slide("", { slideIndex: 4, svg: undefined, reason: "svg-too-large" }));
  expect(stage.getByRole("alert")).toHaveTextContent("Slide 5 is too large for live preview.");
  stream.close();
  const reconnect = await enter(2);
  await receive(reconnect, slide("after reconnect", { slideIndex: 5 }));
  await stage.findByRole("img", { name: "Slide 6" });
  expect(stage.getByRole("alert")).toHaveTextContent("Slide 5 is too large for live preview.");
  for (const slideIndex of [1, 2, 4]) {
    await receive(reconnect, slide("recovered page", { slideIndex }));
  }
  expect(stage.queryByRole("alert")).toBeNull();

  const ended = (seq: number, turnId: string) => ({
    ...journal(seq), event: { ...journal(seq).event, type: "turn.end", payload: { turnId, outcome: "completed" } },
  });
  await receive(reconnect, ended(2, "unrelated-task"));
  expect(stage.getByRole("img", { name: "Slide 5" })).toBeVisible();
  await receive(reconnect, ended(3, task.id));
  expect(stage.queryByRole("img")).toBeNull();
});

it("routes streamed slides to the native Kit live stage, preserves stage on oversize warning, releases on workspace collapse, and falls back on session failure", async () => {
  const task: AgentTask = {
    id: "deck-native", conversationId: sessionId, folderId: "folder-launch", title: "Native deck",
    documentType: "pptx", status: "working", phase: "Drawing", steps: [], messages: [], question: null, suggestion: null,
  };
  const showLiveStage = vi.fn();
  const base = createTestCanvasAdapter();
  const adapter: CanvasAdapter = { ...base.adapter, supportsLiveStage: true, showLiveStage };
  const shell = await renderShell({
    canvas: adapter, hostConnection: connection,
    wrapAgent: agent => ({ ...agent, openConversation: async () => task }),
  });
  await shell.dispatch({ type: "resume-chat",
    chat: { folderId: task.folderId, conversationId: sessionId }, fileId: null });
  const stream = await enter(1);
  await shell.dispatch({ type: "enter-stage" });

  await receive(stream, slide("native slide 1", { taskId: task.id, slideIndex: 0 }));
  await receive(stream, slide("native slide 2", { taskId: task.id, slideIndex: 1 }));
  await waitFor(() => expect(showLiveStage).toHaveBeenLastCalledWith(expect.objectContaining({
    taskId: task.id,
    slides: [
      expect.objectContaining({ slideIndex: 0 }),
      expect.objectContaining({ slideIndex: 1 }),
    ],
  })));
  expect(shell.canvasHost().querySelector("img.shell-streamed-slide")).toBeNull();

  // An oversized slide keeps the native live stage alive with a warningText instead of destroying it.
  await receive(stream, slide("", { taskId: task.id, slideIndex: 2, svg: undefined, reason: "svg-too-large" }));
  await waitFor(() => expect(showLiveStage).toHaveBeenLastCalledWith(expect.objectContaining({
    taskId: task.id,
    warningText: expect.stringContaining("3"),
  })));

  // Collapsing the workspace releases the live stage cleanly.
  await shell.dispatch({ type: "toggle-workspace" });
  await waitFor(() => expect(showLiveStage).toHaveBeenLastCalledWith(null));
  await shell.dispatch({ type: "toggle-workspace" });

  // A session-level fallback switches to StreamingSlide (which renders missing images as placeholders).
  await receive(stream, {
    ...slide('<text>Still visible</text><image x="10" y="20" width="100" height="80" href="missing.png"/>', {
      taskId: task.id, slideIndex: 3,
    }),
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text>Still visible</text><image x="10" y="20" width="100" height="80" href="missing.png"/></svg>',
  });
  await waitFor(() => expect(showLiveStage.mock.calls.at(-1)?.[0]?.taskId).toBe(task.id));
  const lastArg = showLiveStage.mock.calls.at(-1)?.[0];
  await act(async () => { lastArg?.onSessionFallback?.(); });
  await waitFor(() => {
    const src = decodeURIComponent(shell.canvasHost().querySelector("img.shell-streamed-slide")?.getAttribute("src") ?? "");
    expect(src).toContain("Still visible");
    expect(src).toContain('data-missing-asset="true"');
  });
});

it.each(["opened", "open failed", "missing file", "stopped", "unwatched", "closed while opening"] as const)(
  "keeps the final slide only during a successful watched import: %s", async result => {
    const task: AgentTask = {
      id: "deck-turn", conversationId: sessionId, folderId: "folder-launch", title: "Draft deck",
      documentType: "pptx", status: "working", phase: "Drawing", steps: [], messages: [], question: null, suggestion: null,
    };
    let projection = task;
    const request = createHostHttp(connection, async input => Response.json(
      new URL(String(input)).pathname.endsWith("/projection") ? projection : [],
    ));
    const { adapter, show } = createTestCanvasAdapter();
    const shell = await renderShell({
      canvas: adapter, hostConnection: connection, wrapAgent: agent => withHostSessions(request, agent),
    });
    const artifact: FileMeta = {
      ...seedFiles().find(file => file.type === "slides")!, id: "generated-deck",
      folderId: task.folderId, name: "Draft deck.pptx", artifactTaskId: task.id,
    };
    const opening = Promise.withResolvers<FileMeta>();
    const open = vi.fn(() => opening.promise);
    shell.port.files.open = open;
    if (result === "opened" || result === "open failed" || result === "closed while opening") {
      shell.port.files.list = async () => [...seedFiles(), artifact];
    }
    await shell.dispatch({ type: "resume-chat",
      chat: { folderId: task.folderId, conversationId: sessionId }, fileId: null });
    const stream = await enter(1);
    const stage = within(shell.canvasHost());
    if (result !== "unwatched") await shell.dispatch({ type: "enter-stage" });
    await receive(stream, journal(1));
    if (result !== "opened") await receive(stream, slide("final preview"));
    // A reconnect replays the journal before the last cached frame.
    await receive(stream, {
      ...journal(2), event: { ...journal(2).event, type: "artifact.changed",
        payload: { turnId: task.id, fileId: artifact.id, name: artifact.name } },
    });
    if (result === "opened") await receive(stream, slide("final preview"));
    if (result !== "unwatched") await stage.findByRole("img", { name: "Slide 3" });
    const outcome = result === "stopped" ? "stopped" : "completed";
    projection = { ...task, status: "done", outcome };
    await receive(stream, {
      ...journal(3), event: { ...journal(3).event, type: "turn.end", payload: { turnId: task.id, outcome } },
    });
    if (result === "stopped" || result === "unwatched") {
      if (result === "unwatched") await shell.dispatch({ type: "enter-stage" });
      expect(stage.queryByRole("img")).toBeNull();
      expect(open).not.toHaveBeenCalled();
      return;
    }
    if (result === "missing file") {
      expect(stage.getByRole("img", { name: "Slide 3" })).toBeVisible();
      await waitFor(() => expect(stage.queryByRole("img")).toBeNull());
      expect(open).not.toHaveBeenCalled();
      return;
    }
    await waitFor(() => expect(open).toHaveBeenCalledExactlyOnceWith(artifact.id));
    expect(stage.getByRole("img", { name: "Slide 3" })).toBeVisible();
    if (result === "opened") {
      await act(async () => opening.resolve(artifact));
      await waitFor(() => expect(show).toHaveBeenCalledWith(expect.objectContaining({ id: artifact.id }), expect.anything()));
      expect(shell.state()).toMatchObject({ activeFileId: artifact.id, stage: false });
    } else if (result === "closed while opening") {
      await shell.dispatch({ type: "toggle-workspace" });
      await act(async () => opening.resolve(artifact));
      await waitFor(() => expect(shell.state().openFileIds).toContain(artifact.id));
      expect(shell.state().activeFileId).toBeNull();
      await shell.dispatch({ type: "toggle-workspace" });
    } else {
      await act(async () => opening.reject(new Error("Missing generated file")));
    }
    expect(stage.queryByRole("img")).toBeNull();
  },
);

it.each(["Apply", "Apply before metadata settles", "Stop", "Stop after dispatch", "Dispatch fails", "Retry lookup", "Typed decline"])(
  "handles %s on the displayed Local Host turn", async action => {
  const folderId = "folder-launch";
  const task: AgentTask = {
    id: sessionId, conversationId: sessionId, folderId, title: "Edit plan", documentType: "docx",
    status: "idle", phase: "", steps: [], messages: [], question: null, suggestion: null,
  };
  let projection = task;
  const calls: { method?: string; path: string; body: unknown }[] = [];
  const request = createHostHttp(connection, async (input, init) => {
    const url = new URL(String(input));
    expect(init?.headers).toMatchObject({ Authorization: `Bearer ${credentials.token}` });
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method: init?.method, path: url.pathname, body });
    if (url.pathname.endsWith("/projection")) return Response.json(projection);
    if (init?.method === "GET") return Response.json([]);
    if (url.pathname === "/v1/sessions") return Response.json(task, { status: 201 });
    if (url.pathname.endsWith("/turns")) {
      if (action === "Retry lookup") {
        projection = {
          ...task, id: "run-a", status: "done", outcome: "completed", sourceLookup: "empty",
          messages: [{ id: body.messageId, role: "user", text: body.text, createdAt: 1 }],
        };
        return Response.json({ kind: "accepted", seq: 2 }, { status: 202 });
      }
      projection = {
        ...task, id: "run-a", status: "awaiting-review",
        messages: [{ id: body.messageId, role: "user", text: body.text, createdAt: 1 }],
        question: { id: "gate-a", kind: "edit_review", text: "Apply the Host edit?", allowFreeform: false,
          options: [{ id: "approve", label: "Apply" }, { id: "reject", label: "Reject" }] },
      };
      return Response.json({ kind: "accepted", seq: 2 }, { status: 202 });
    }
    if (url.pathname.endsWith("/gates/gate-a/resolve") || url.pathname.endsWith("/turns/run-a/cancel")) {
      if (action === "Stop after dispatch") return Response.json({ kind: "edit-dispatched" });
      if (action === "Dispatch fails") {
        projection = { ...projection, status: "done", outcome: "failed", question: null,
          error: "The editor result is unknown. Inspect the document before retrying." };
        return Response.json({ kind: "accepted", seq: 3 }, { status: 202 });
      }
      projection = { ...projection, status: "done", question: null };
      return url.pathname.endsWith("/cancel") ? Response.json({ kind: "stopped" }) :
        Response.json({ kind: "accepted", seq: 3 }, { status: 202 });
    }
    throw new Error(`Unexpected route ${url.pathname}`);
  });
  const executeClientTool = vi.fn(async () => undefined);
  const legacySend = vi.fn();
  const legacyAnswer = vi.fn();
  const legacyFinish = vi.fn();
  const legacyRetry = vi.fn();
  const { adapter } = createTestCanvasAdapter();
  if (action === "Apply before metadata settles") {
    const useShell = shellContext.useShell;
    const saveLater = vi.fn();
    vi.spyOn(shellContext, "useShell").mockImplementation(() => ({ ...useShell(), setChatMeta: saveLater }));
  }
  const shell = await renderShell({
    canvas: { ...adapter, canEditDocument: () => true, executeClientTool },
    hostConnection: connection,
    wrapAgent: agent => withHostSessions(request, { ...agent, send: legacySend, answer: legacyAnswer, finish: legacyFinish, retry: legacyRetry }),
  });
  await shell.dispatch({ type: "open-local-file", fileId: targetFileId });
  await act(async () => { fireEvent.click(shell.view.container.querySelector("button.dx-dex[data-act=dex]")!); });
  const input = shell.view.getByLabelText("Message Dex about this document");
  await act(async () => {
    fireEvent.change(input, { target: { value: "Replace the opening sentence." } });
    fireEvent.click(shell.view.getByTitle("Send message"));
  });
  // Hold the Local file scope while the transport has already delivered the gate.
  if (action === "Apply before metadata settles") subscribe(() => null);
  const stream = await enter(1);
  expect(stream.messages.at(-1)).toEqual({ type: "session.subscribe", sessionId });
  const posts = () => calls.filter(call => call.method === "POST");
  expect(posts()).toEqual([{
    method: "POST", path: "/v1/sessions",
    body: { title: expect.any(String), folderId, documentType: "docx", titleMode: "auto" },
  }]);
  await receive(stream, { ...journal(1), event: { ...journal(1).event, sessionId: "other" } });
  expect(posts()).toHaveLength(1);
  await receive(stream, journal(1));
  await waitFor(() => expect(posts()[1]).toEqual({
    method: "POST", path: `/v1/sessions/${sessionId}/turns`,
    body: { messageId: expect.any(String), text: "Replace the opening sentence.", mentions: [targetFileId], approvalMode: "auto" },
  }));
  if (action === "Retry lookup") {
    const retry = await shell.view.findByRole("button", { name: "Try again" });
    await act(async () => { fireEvent.click(retry); });
    await waitFor(() => expect(posts()[2]).toEqual({
      method: "POST", path: `/v1/sessions/${sessionId}/turns`,
      body: { messageId: expect.any(String), text: "Retry the source lookup for the previous request.", mentions: [] },
    }));
    expect(legacyRetry).not.toHaveBeenCalled();
    return;
  }
  const option = await shell.view.findByRole("button", { name: "Apply" });
  const form = option.closest("[data-approval]")!;
  if (action === "Stop" || action === "Stop after dispatch") {
    expect(form.querySelector('[data-act="task-stop"]')).toBeNull();
    const stops = shell.view.container.querySelectorAll('.dx-dex-composer-wrap [data-act="task-stop"]');
    expect(stops).toHaveLength(1);
    await act(async () => { fireEvent.click(stops[0]); });
    await waitFor(() => expect(posts()[2]).toEqual({
      method: "POST", path: `/v1/sessions/${sessionId}/turns/run-a/cancel`, body: undefined,
    }));
    if (action === "Stop after dispatch") {
      await shell.view.findByText(/The edit was already sent to the editor/);
      expect(form).toBeInTheDocument();
    }
  } else if (action === "Typed decline") {
    const reason = "不用联网，用我粘贴的内容";
    await act(async () => {
      fireEvent.change(input, { target: { value: reason } });
    });
    await act(async () => { fireEvent.keyDown(input, { key: "Enter" }); });
    await waitFor(() => expect(posts()[2]).toEqual({
      method: "POST", path: `/v1/sessions/${sessionId}/gates/gate-a/resolve`,
      body: { messageId: expect.any(String), optionId: "reject", text: reason },
    }));
    expect(posts()).toHaveLength(3);
  } else {
    expect(form.querySelector('button[type="submit"]')).toBeNull();
    await act(async () => { fireEvent.click(option); });
    await waitFor(() => expect(posts()[2]).toEqual({
      method: "POST", path: `/v1/sessions/${sessionId}/gates/gate-a/resolve`,
      body: { messageId: expect.any(String), optionId: "approve" },
    }));
    if (action === "Dispatch fails") {
      const retry = await waitFor(() => {
        const button = shell.view.container.querySelector('[data-act="task-try-again"][data-id="run-a"]');
        if (!button) throw new Error("The failed Host turn has not rendered");
        return button;
      });
      await act(async () => { fireEvent.click(retry); });
      await waitFor(() => expect(shell.view.container.querySelector(".dx-agent-error-summary")).toHaveTextContent("Couldn't finish this request."));
    }
  }
  expect(legacySend).not.toHaveBeenCalled();
  expect(legacyAnswer).not.toHaveBeenCalled();
  expect(legacyFinish).not.toHaveBeenCalled();
  expect(legacyRetry).not.toHaveBeenCalled();
  expect(posts()).toHaveLength(3);
  });

it("passes mentioned and picked image IDs from the workbook composer to Host", async () => {
  const files = seedFiles();
  const workbook = files.find(file => file.id === "file-forecast")!;
  const image = { ...workbook, id: "mentioned-image", type: "image" as const, name: "Logo.png" };
  const imported = { ...image, id: "imported-image", name: "Product.gif" };
  const task: AgentTask = {
    id: sessionId, conversationId: sessionId, folderId: workbook.folderId, documentType: "xlsx",
    title: workbook.name, status: "idle", phase: "", steps: [], messages: [], question: null, suggestion: null,
  };
  const posts: [string, unknown][] = [];
  const request = createHostHttp(connection, async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (init?.method !== "POST") return Response.json(path.endsWith("/projection") ? task : []);
    posts.push([path, JSON.parse(String(init.body))]);
    return Response.json(path === "/v1/files" ? imported :
      path === "/v1/sessions" ? task : { kind: "accepted", seq: 2 });
  });
  const droppedPath = vi.fn(() => "/fixture/Product.gif");
  vi.stubGlobal("documents", { droppedPath });
  const { adapter } = createTestCanvasAdapter();
  const legacySend = vi.fn();
  const shell = await renderShell({
    files: [...files, image], canvas: { ...adapter, executeClientTool: vi.fn() }, hostConnection: connection,
    wrapAgent: agent => withHostSessions(request, { ...agent, send: legacySend }),
  });
  await shell.dispatch({ type: "open-local-file", fileId: workbook.id });
  await act(async () => { fireEvent.click(shell.view.container.querySelector("button.dx-dex[data-act=dex]")!); });
  const panel = shell.view.container.querySelector(".dx-dex-panel")!;
  const input = shell.view.getByLabelText("Message Dex about this document");
  await act(async () => {
    const text = "Insert these images: @Logo";
    fireEvent.change(input, { target: { value: text, selectionStart: text.length } });
  });
  await act(async () => { fireEvent.click(shell.view.getByRole("option", { name: /Logo\.png/ })); });
  const attachment = new File(["image fixture"], imported.name, { type: "image/gif" });
  await act(async () => {
    fireEvent.change(panel.querySelector('input[type="file"]:not([webkitdirectory])')!, { target: { files: [attachment] } });
    fireEvent.click(shell.view.getByTitle("Send message"));
  });
  await receive(await enter(1), journal(1));
  await waitFor(() => expect(posts).toEqual([
    ["/v1/files", { path: "/fixture/Product.gif", folderId: workbook.folderId }],
    ["/v1/sessions", { title: workbook.name, folderId: workbook.folderId, documentType: "xlsx", titleMode: "auto" }],
    [`/v1/sessions/${sessionId}/turns`, {
      messageId: expect.any(String), text: "Insert these images: @Logo.png", approvalMode: "auto",
      mentions: [workbook.id, image.id], attachments: [{ fileId: imported.id, name: imported.name }],
    }],
  ]));
  expect(droppedPath).toHaveBeenCalledOnce();
  expect(legacySend).not.toHaveBeenCalled();
});

async function renderGenerationComposer(pptxTemplates?: ReturnType<typeof createFakePptxTemplates>, files?: FileMeta[]) {
  const posts: { path: string; body: Record<string, unknown> }[] = [];
  const legacySend = vi.fn();
  let projection: AgentTask | undefined;
  const request = createHostHttp(connection, async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (init?.method !== "POST") return Response.json(path.endsWith("/projection") ? projection ?? null : []);
    const body = JSON.parse(String(init.body));
    posts.push({ path, body });
    if (path === "/v1/sessions") {
      const createdId = typeof body.id === "string" ? body.id : sessionId;
      projection = {
        id: createdId, conversationId: createdId, folderId: body.folderId, documentType: body.documentType,
        title: body.title, status: "idle", phase: "", steps: [], messages: [], question: null, suggestion: null,
      };
      return Response.json(projection, { status: 201 });
    }
    return Response.json({ kind: "accepted", seq: 2 }, { status: 202 });
  });
  const shell = await renderShell({
    canvas: createTestCanvasAdapter().adapter,
    hostConnection: connection,
    pptxTemplates,
    files,
    wrapAgent: agent => withHostSessions(request, { ...agent, send: legacySend }),
  });
  return {
    ...shell, posts, legacySend,
    async submit(text: string) {
      const input = shell.view.getByLabelText(shell.state().page === "image" ? "New task instructions" : "Describe your task");
      await act(async () => { fireEvent.change(input, { target: { value: text } }); });
      await act(async () => { fireEvent.click(shell.view.getByTitle("Send message")); });
    },
    async subscribe(expectedSessionId = sessionId) {
      const socket = await enter(1);
      expect(socket.messages.at(-1)).toEqual({ type: "session.subscribe", sessionId: expectedSessionId });
      expect(posts).toHaveLength(1);
      await receive(socket, {
        type: "session.event", sessionId: expectedSessionId,
        event: { schemaVersion: 1, sessionId: expectedSessionId, seq: 1 },
      });
    },
  };
}

it("sends the dedicated image composer's dimensions, style, and count through Host", async () => {
  const shell = await renderGenerationComposer();
  await act(async () => { fireEvent.click(shell.view.getByRole("button", { name: "New AI image" })); });
  await act(async () => { fireEvent.click(shell.view.getByRole("button", { name: "Image settings" })); });
  const settings = within(shell.view.getByRole("dialog", { name: "Image settings" }));
  await act(async () => {
    fireEvent.click(settings.getByRole("radio", { name: "16:9" }));
    fireEvent.click(settings.getByRole("radio", { name: "4K" }));
    fireEvent.click(settings.getByRole("radio", { name: "2 images" }));
  });
  await act(async () => { fireEvent.click(shell.view.getByRole("button", { name: "Image style" })); });
  await act(async () => {
    fireEvent.click(within(shell.view.getByRole("dialog", { name: "Image style" })).getByRole("radio", { name: /Cinematic/ }));
  });
  await shell.submit("A lamp");
  await shell.subscribe();
  await waitFor(() => expect(shell.posts).toHaveLength(3));
  expect(shell.posts[0]).toMatchObject({ path: "/v1/sessions", body: { documentType: "img" } });
  for (const post of shell.posts.slice(1)) {
    expect(post).toEqual({
      path: `/v1/sessions/${sessionId}/turns`,
      body: { messageId: expect.any(String), text: "A lamp",
        generation: { kind: "image", documentType: "img", ratio: "landscape", size: "3840x2160", style: "Cinematic" } },
    });
  }
  expect(shell.posts[1].body.messageId).not.toBe(shell.posts[2].body.messageId);
  expect(shell.legacySend).not.toHaveBeenCalled();
});

it.each([
  ["Make a looping GIF of a desk lamp at 12 fps", "gif", { kind: "gif", documentType: "gif", fps: 12 }],
  ["Generate an image of a desk lamp", "img", { kind: "image", documentType: "img" }],
  ["Generate an image of a PowerPoint deck", "img", { kind: "image", documentType: "img" }],
  ["帮我创建一个销售统计 demo excel", "xlsx", { kind: "document", documentType: "xlsx" }],
  ["请直接制作一份 4 页、16:9 的中文 PPTX，主题是《Dota 2 战队复盘》。", "pptx", {
    kind: "pptx", documentType: "pptx", includeImages: true, enableWebSearch: true,
  }],
  ["Create a new PowerPoint deck without images", "pptx", {
    kind: "pptx", documentType: "pptx", includeImages: false, enableWebSearch: true,
  }],
])("routes %s from Home with the matching Host options", async (text, documentType, generation) => {
  const shell = await renderGenerationComposer();
  const settings = await shell.port.preferences.read();
  vi.spyOn(shell.port.preferences, "read").mockResolvedValue({
    ...settings, defaults: { ...settings.defaults, enableImages: true, enableWebSearch: true },
  });
  await shell.submit(text);
  await shell.subscribe();
  await waitFor(() => expect(shell.posts).toHaveLength(2));
  expect(shell.posts[0]).toMatchObject({ path: "/v1/sessions", body: { documentType } });
  expect(shell.posts[1]).toEqual({
    path: `/v1/sessions/${sessionId}/turns`, body: { messageId: expect.any(String), text, generation,
      ...((documentType === "pptx" || documentType === "xlsx") && { approvalMode: "auto" }) },
  });
  expect(shell.legacySend).not.toHaveBeenCalled();
});

it.each(["-12", "12.5", "60"])("explains the invalid GIF frame rate %s before creating a Host turn", async (fps) => {
  const shell = await renderGenerationComposer();
  await shell.submit(`Make a GIF of a desk lamp at ${fps} fps`);
  await shell.view.findByText("Choose a GIF frame rate from 4 to 24 fps.");
  expect(shell.posts).toEqual([]);
  expect(shell.legacySend).not.toHaveBeenCalled();
});

it("preserves the image draft when Host generation cannot use a reference image", async () => {
  const shell = await renderGenerationComposer();
  vi.spyOn(shell.port.images!, "importReference").mockResolvedValue("/fixture/reference.png");
  await act(async () => { fireEvent.click(shell.view.getByRole("button", { name: "New AI image" })); });
  const field = shell.view.container.querySelector('input[type="file"][accept^="image/png"]')!;
  const image = new File(["fixture"], "reference.png", { type: "image/png" });
  await act(async () => { fireEvent.change(field, { target: { files: [image] } }); });
  await shell.view.findByTitle("reference.png");
  await shell.submit("A lamp");
  await shell.view.findByText(/Remove the attachments and extra references/);
  expect(shell.view.getByLabelText("New task instructions")).toHaveValue("A lamp");
  expect(shell.view.getByTitle("reference.png")).toBeVisible();
  expect(shell.posts).toEqual([]);
  expect(shell.legacySend).not.toHaveBeenCalled();
});

it("sends the open picture's library ID to Host for a new version", async () => {
  const files = seedFiles();
  const image: FileMeta = { ...files[0], id: "chosen-cover", type: "image", name: "cover.png" };
  const shell = await renderGenerationComposer(undefined, [...files, image]);
  await shell.dispatch({ type: "resume-chat", chat: { folderId: image.folderId, conversationId: "original-image" }, fileId: image.id });
  const input = await shell.view.findByPlaceholderText(/version 1/i);
  await act(async () => { fireEvent.change(input, { target: { value: "Warm the light" } }); });
  await act(async () => { fireEvent.click(shell.view.getByTitle("Send message")); });
  await waitFor(() => expect(shell.posts[0]?.path).toBe("/v1/sessions"));
  await waitFor(() => expect(sockets.at(-1)?.url.searchParams).toBeDefined());
  const socket = sockets.at(-1)!;
  socket.open();
  await receive(socket, journal(1));
  await waitFor(() => expect(shell.posts[1]?.body).toMatchObject({
    text: "Warm the light", generation: { kind: "image", baseFileId: image.id },
  }));
});

it("forwards the opt-in plan mode when an Office generation has no explicit mode", async () => {
  const shell = await renderGenerationComposer();
  localStorage.setItem("officedex.planMode", "1");
  await shell.submit("Create a new Word document about lamps");
  await shell.subscribe();
  await waitFor(() => expect(shell.posts).toHaveLength(2));
  expect(shell.posts[1].body.generation).toEqual({ kind: "document", documentType: "docx", generationMode: "plan" });
});

it("sends a template's explicit fast mode even when the plan fallback is enabled", async () => {
  const shell = await renderGenerationComposer(createFakePptxTemplates([{
    id: "tpl-quarterly", name: "Quarterly review", sourceFileName: "Quarterly review.pptx",
    localAssetDir: "/templates/quarterly", status: "ready", version: 1, pageCount: 3,
    supportedPageTypes: [], assetCounts: { logo: 0, icons: 0, images: 0, decorative: 0 },
    warnings: [], createdAt: "", updatedAt: "",
  }]));
  localStorage.setItem("officedex.planMode", "1");
  const input = shell.view.getByLabelText("Describe your task");
  const text = "Make a deck about lamps /quar";
  await act(async () => {
    input.focus();
    fireEvent.change(input, { target: { value: text, selectionStart: text.length, selectionEnd: text.length } });
  });
  const menu = await shell.view.findByRole("listbox", { name: "Skills and PPT templates" });
  await act(async () => { fireEvent.click(within(menu).getByRole("option", { name: /Quarterly review/ })); });
  await act(async () => { fireEvent.click(shell.view.getByTitle("Send message")); });
  await shell.subscribe();
  await waitFor(() => expect(shell.posts).toHaveLength(2));
  expect(shell.posts[1].body).toMatchObject({
    text: "Make a deck about lamps",
    generation: { kind: "pptx", documentType: "pptx", templateId: "tpl-quarterly", generationMode: "fast" },
  });
});

it("does not request a GIF when the format is only the topic of an ordinary prompt", async () => {
  const shell = await renderGenerationComposer();
  await shell.submit("Make a list about GIF encoding");
  await shell.subscribe();
  await waitFor(() => expect(shell.posts).toHaveLength(2));
  expect(shell.posts[1].body).toMatchObject({ text: "Make a list about GIF encoding", mentions: [] });
  expect(shell.posts[1].body).not.toHaveProperty("generation");
  expect(shell.legacySend).not.toHaveBeenCalled();
});

it.each([
  ["Summarize the Q4 roadmap", undefined],
  ["Create a new Word document about Q4 roadmap", "docx"],
  ["Generate an image of a desk lamp", "img"],
])("sends a project's New chat draft from Home (%s) without tripping the conversation-changed guard", async (text, documentType) => {
  const shell = await renderGenerationComposer();
  const project = (await shell.port.folders.list()).find(folder => !folder.isDefault)!;
  fireEvent.click(shell.view.container.querySelector(`#dx-sidebar [data-act=project-menu][data-id="${project.id}"]`)!);
  const newChatItem = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find(item => item.textContent === "New Chat")!;
  await act(async () => { fireEvent.click(newChatItem); });
  const draftId = await waitFor(() => {
    const id = shell.state().homeChat?.conversationId;
    if (!id) throw new Error("Project draft chat did not bind on Home");
    return id;
  });

  await shell.submit(text);
  await shell.subscribe(draftId);
  await waitFor(() => expect(shell.posts).toHaveLength(2));
  expect(shell.posts[0]).toEqual({
    path: "/v1/sessions",
    body: { id: draftId, title: text, titleMode: "auto", folderId: project.id, ...(documentType ? { documentType } : {}) },
  });
  expect(shell.posts[1].path).toBe(`/v1/sessions/${draftId}/turns`);
  expect(shell.posts[1].body).toMatchObject({ text });
  expect(shell.state().chat).toEqual({ folderId: project.id, conversationId: draftId });
  expect(shell.view.queryByText(/The conversation changed/)).toBeNull();
  expect(shell.legacySend).not.toHaveBeenCalled();
});

it("still aborts a project draft send when the user leaves the chat before Host session creation finishes", async () => {
  const created = Promise.withResolvers<Response>();
  const posts: { path: string; body: Record<string, unknown> }[] = [];
  const request = createHostHttp(connection, async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (init?.method !== "POST") return Response.json(path.endsWith("/projection") ? null : []);
    const body = JSON.parse(String(init.body));
    posts.push({ path, body });
    if (path === "/v1/sessions") return created.promise;
    return Response.json({ kind: "accepted", seq: 2 }, { status: 202 });
  });
  const shell = await renderShell({
    canvas: createTestCanvasAdapter().adapter,
    hostConnection: connection,
    wrapAgent: agent => withHostSessions(request, agent),
  });
  const project = (await shell.port.folders.list()).find(folder => !folder.isDefault)!;
  fireEvent.click(shell.view.container.querySelector(`#dx-sidebar [data-act=project-menu][data-id="${project.id}"]`)!);
  const newChatItem = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find(item => item.textContent === "New Chat")!;
  await act(async () => { fireEvent.click(newChatItem); });
  const draftId = await waitFor(() => {
    const id = shell.state().homeChat?.conversationId;
    if (!id) throw new Error("Project draft chat did not bind on Home");
    return id;
  });

  const input = shell.view.getByLabelText("Describe your task");
  await act(async () => { fireEvent.change(input, { target: { value: "Draft a plan" } }); });
  await act(async () => { fireEvent.click(shell.view.getByTitle("Send message")); });
  await waitFor(() => expect(posts).toHaveLength(1));

  // Leave the newly opened conversation before POST /v1/sessions responds.
  await shell.dispatch({ type: "go", page: "local" });
  await act(async () => {
    created.resolve(Response.json({
      id: draftId, conversationId: draftId, folderId: project.id, title: "Draft a plan",
      status: "idle", phase: "", steps: [], messages: [], question: null, suggestion: null,
    }, { status: 201 }));
  });
  await shell.view.findByText("The conversation changed before sending.");
  expect(posts).toHaveLength(1);
});

it("validates every supported tool shape and rejects malformed, unknown and wrong-suite requests", async () => {
  const execute = vi.fn(async () => undefined);
  let active: ActiveClientEditor = { id: targetFileId, type: "doc", execute };
  subscribe(() => active);
  const socket = await enter();
  socket.onmessage?.({ data: "{" });
  socket.onmessage?.({ data: new Uint8Array() });
  for (const message of [
    command("invalid-envelope", { timeoutMs: 0 }),
    command("unknown-tool", { tool: "presentation.unknown" }),
    command("prototype", { tool: "constructor" }),
    command("wrong-suite", { tool: "presentation.snapshot", args: {} }),
    command("invalid-word", { args: { text: 123 } }),
    command("valid-word"),
  ]) await receive(socket, message);

  active = { id: "deck", type: "slides", execute };
  const deck = { targetFileId: "deck" };
  await receive(socket, command("invalid-slide", { ...deck, tool: "presentation.addTextBox", args: { slide: -1, text: "" } }));
  await receive(socket, command("valid-slide", { ...deck, tool: "presentation.addTextBox", args: { slide: 0, text: "Heading" } }));
  await receive(socket, command("valid-snapshot", { ...deck, tool: "presentation.snapshot", args: {} }));

  active = { id: "sheet", type: "sheet", execute };
  const sheet = { targetFileId: "sheet", tool: "sheet.setData" };
  await receive(socket, command("invalid-sheet", { ...sheet, args: { row: 0, column: 0, data: [[{}], [{}, {}]] } }));
  const args = { row: 1, column: 2, data: [[{ value: "value" }]] };
  await receive(socket, command("valid-sheet", { ...sheet, args }));
  expect(execute.mock.calls).toEqual([
    [targetFileId, "valid-word", { tool: "word.replaceSelection", args: { text: "Revised" } }],
    ["deck", "valid-slide", { tool: "presentation.addTextBox", args: { slide: 0, text: "Heading" } }],
    ["deck", "valid-snapshot", { tool: "presentation.snapshot", args: {} }],
    ["sheet", "valid-sheet", { tool: "sheet.setData", args }],
  ]);
  const replies = socket.messages.filter(msg => msg.type === "client_tool.result");
  expect(replies.filter(msg => !msg.ok).map(msg => msg.error?.code)).toEqual([
    "invalid-request", "unknown-tool", "unknown-tool", "editor-unavailable", "invalid-arguments",
    "invalid-arguments", "invalid-arguments",
  ]);
  expect(replies.filter(msg => msg.ok)).toHaveLength(4);
});

it("reconnects with its journal cursor and never re-executes or forwards an interrupted call", async () => {
  let finish!: (value: unknown) => void;
  const execute = vi.fn(() => new Promise(resolve => { finish = resolve; }));
  const getConnection = vi.fn(connection);
  subscribe(() => ({ id: targetFileId, type: "doc", execute }), getConnection);
  const first = await enter();
  await receive(first, journal(5));
  await receive(first, { type: "session.event", sessionId, event: { schemaVersion: 1, sessionId: "other", seq: 22 } });
  await receive(first, command("pending"));
  await receive(first, command("pending"));
  expect(execute).toHaveBeenCalledTimes(1);
  first.close();

  const second = await enter(1);
  expect(getConnection).toHaveBeenCalledTimes(2);
  expect(second.protocols).toEqual(["officedex", credentials.token]);
  expect(second.messages).toEqual([{ type: "session.subscribe", sessionId, afterSeq: 4 }]);
  const send = vi.fn(async () => Response.json({ kind: "accepted", seq: 6 }));
  const { port } = await renderShell();
  const sessions = createHostSessions(createHostHttp(connection, send), port.agent);
  const submitted = sessions.send(sessionId, targetFileId, { text: "Edit", mentions: [], attachments: [] }, () => true);
  await act(async () => {});
  expect(send).not.toHaveBeenCalled();
  await receive(second, journal(5));
  await submitted;
  expect(send).toHaveBeenCalledOnce();
  await receive(second, command("pending"));
  await act(async () => finish({ applied: true }));
  expect(execute).toHaveBeenCalledTimes(1);
  expect(second.messages).toHaveLength(1);
  expect(first.messages).toHaveLength(1);
});

it("refuses attachment requests with invalid UUIDs, mismatched calls or a shorter deadline", async () => {
  const attachmentEditor = vi.fn(async () => ({ saved: true }));
  disposers.push(subscribeHostEditorTools({ connection, sessionId, activeEditor: () => null, seenCalls: new Map(), attachmentEditor }));
  const socket = await enter();
  const options = { tool: "word.replaceExact", args: { find: "old", text: "new" }, timeoutMs: attachmentEditTimeoutMs };
  await receive(socket, command("bad-id", { ...options, attachmentEditId: "bad-id" }));
  await receive(socket, command("mismatch", { ...options, attachmentEditId: crypto.randomUUID() }));
  const short = crypto.randomUUID();
  await receive(socket, command(short, { ...options, attachmentEditId: short, timeoutMs: 100_000 }));
  expect(attachmentEditor).not.toHaveBeenCalled();
  const id = crypto.randomUUID();
  await receive(socket, command(id, { ...options, attachmentEditId: id }));
  expect(attachmentEditor).toHaveBeenCalledExactlyOnceWith(id, id,
    { tool: options.tool, args: options.args }, expect.any(Function));
});

it("routes historical review actions after loading a conversation in a fresh Shell", async () => {
  const { port } = await renderShell();
  const suggestionId = crypto.randomUUID();
  const older = { id: "old-turn", suggestion: { id: suggestionId, applied: false, undoable: true } };
  const current = { id: "new-turn", conversationId: sessionId, folderId: "folder", history: [older] };
  const send = vi.fn(async (url: URL) => Response.json(url.pathname.endsWith("projection") ? current : []));
  const { agent } = createHostSessions(createHostHttp(connection, send as typeof fetch), port.agent);
  await agent.openConversation("folder", sessionId);
  await agent.suggestionChanges!(suggestionId);
  await agent.applySuggestion(suggestionId);
  await agent.undoSuggestion(suggestionId);
  expect(send.mock.calls.map(([url]) => url.pathname)).toEqual([
    `/v1/sessions/${sessionId}/projection`,
    `/v1/sessions/${sessionId}/edits/${suggestionId}`,
    `/v1/sessions/${sessionId}/edits/${suggestionId}/apply`,
    `/v1/sessions/${sessionId}/edits/${suggestionId}/undo`,
  ]);
});

it("routes legacy workbook operations only to the matching sheet editor", async () => {
  const execute = vi.fn(async () => ({ saved: true }));
  let active: ActiveClientEditor = { id: targetFileId, type: "doc", execute };
  subscribe(() => active);
  const socket = await enter();
  const operation = { tool: "workbook.write_cells", args: {
    start_row: 0, start_column: 1, values: [["total"]], sheet_name: "Summary",
  } };
  await receive(socket, command("wrong-suite", operation));
  expect(socket.messages.at(-1)).toMatchObject({ ok: false, error: { code: "editor-unavailable" } });
  active = { ...active, type: "sheet" };
  await receive(socket, command("write", operation));
  expect(execute).toHaveBeenCalledExactlyOnceWith(targetFileId, "write", operation);
  expect(socket.messages.at(-1)).toMatchObject({ callId: "write", ok: true, result: { saved: true } });
});

it("replies exactly once, hides editor errors and releases the stream after teardown", async () => {
  const execute = vi.fn(async () => { throw new Error("private editor diagnostics"); });
  const dispose = subscribe(() => ({ id: targetFileId, type: "doc", execute }));
  const socket = await enter();
  await receive(socket, command("failed-call"));
  await receive(socket, command("failed-call"));
  expect(execute).toHaveBeenCalledTimes(1);
  expect(socket.messages.slice(1)).toEqual([{
    type: "client_tool.result", callId: "failed-call", ok: false,
    error: { code: "editor-tool-failed", message: "The editor could not complete the tool request." },
  }]);
  dispose();
  expect(socket.messages.at(-1)).toEqual({ type: "session.unsubscribe", sessionId });
  expect(socket.readyState).toBe(3);
});

it("returns an existing edit receipt to the original conversation after navigation", async () => {
  let finish!: (value: unknown) => void;
  const execute = vi.fn(() => new Promise(resolve => { finish = resolve; }));
  const dispose = subscribe(() => ({ id: targetFileId, type: "doc", execute }));
  const first = await enter();
  await receive(first, command("in-flight"));
  dispose();
  await receive(first, command("after-switch"));
  expect(execute).toHaveBeenCalledTimes(1);
  await act(async () => finish({ saved: true }));
  expect(first.messages.slice(1)).toEqual([
    { type: "client_tool.result", callId: "in-flight", ok: true, result: { saved: true } },
    { type: "session.unsubscribe", sessionId },
  ]);
  expect(first.readyState).toBe(3);
});

it("waits for a retiring same-session socket before subscribing its replacement", async () => {
  let finish!: (value: unknown) => void;
  const execute = vi.fn(() => new Promise(resolve => { finish = resolve; }));
  const editor = () => ({ id: targetFileId, type: "doc" as const, execute });
  const dispose = subscribe(editor);
  const first = await enter();
  await receive(first, journal(1));
  await receive(first, command("retiring"));
  dispose();
  const reconnect = vi.fn(connection);
  subscribe(editor, reconnect);
  await act(async () => {});
  expect(reconnect).not.toHaveBeenCalled();
  await act(async () => finish({ saved: true }));
  const second = await enter(1);
  await receive(second, journal(1));
  reportHostSessionDisconnected(sessionId, first as unknown as WebSocket);
  const send = vi.fn(async () => Response.json({ kind: "accepted", seq: 2 }));
  const { adapter } = createTestCanvasAdapter();
  const shell = await renderShell({ canvas: adapter });
  const sessions = createHostSessions(createHostHttp(connection, send), shell.port.agent);
  await sessions.send(sessionId, targetFileId, { text: "Edit", mentions: [], attachments: [] }, () => true);
  expect(send).toHaveBeenCalledOnce();
  expect(first.messages.at(-1)).toEqual({ type: "session.unsubscribe", sessionId });
  expect(second.messages.at(-1)).toEqual({ type: "session.subscribe", sessionId });
});

it("drops expired replies and rejects a result larger than the gateway accepts", async () => {
  const now = vi.spyOn(performance, "now");
  try {
    let finish!: (value: unknown) => void;
    const execute = vi.fn()
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce("x".repeat(1024 * 1024));
    subscribe(() => ({ id: targetFileId, type: "doc", execute }));
    const socket = await enter();
    now.mockReturnValue(100);
    await receive(socket, command("expired", { timeoutMs: 10 }));
    now.mockReturnValue(110);
    await act(async () => finish({ applied: true }));
    expect(socket.messages).toHaveLength(1);
    await receive(socket, command("oversized"));
    expect(socket.messages.at(-1)).toMatchObject({
      type: "client_tool.result", callId: "oversized", ok: false, error: { code: "result-too-large" },
    });
  } finally {
    now.mockRestore();
  }
});

it("overlays live assistant.delta reasoning onto the active step without extra projection fetches", async () => {
  const { port } = await renderShell();
  let currentTask: Record<string, unknown> = {
    id: "turn-live",
    conversationId: sessionId,
    title: "Live reasoning",
    folderId: "local",
    status: "working",
    phase: "",
    steps: [{ id: "turn-live:1", label: "Model request", state: "active" }],
    messages: [{ id: "m1", role: "user", text: "Analyze", createdAt: 1 }],
    suggestion: null,
    question: null,
  };
  const fetchMock = vi.fn(async () => Response.json(currentTask));
  const sessions = createHostSessions(createHostHttp(connection, fetchMock), port.agent);
  const events: Array<{ kind: string; task?: { steps: Array<{ reasoning?: string }> } }> = [];
  const off = sessions.agent.subscribe(event => events.push(event as never));
  try {
    await sessions.agent.openConversation("local", sessionId);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    subscribe(() => null);
    const socket = await enter();
    await receive(socket, journal(1));
    await act(async () => {});
    const fetchCountAfterSubscribe = fetchMock.mock.calls.length;

    // Split an emoji surrogate pair across two fragments.
    await receive(socket, {
      type: "assistant.delta",
      sessionId,
      turnId: "turn-live",
      stepId: "turn-live:1",
      attemptId: "att-1",
      delta: "",
      reasoningDelta: "Inspecting data \uD83D",
    });
    await receive(socket, {
      type: "assistant.delta",
      sessionId,
      turnId: "turn-live",
      stepId: "turn-live:1",
      attemptId: "att-1",
      delta: "",
      reasoningDelta: "\uDE80 and verifying totals.",
    });

    await waitFor(() => {
      expect(events.at(-1)?.task?.steps[0]?.reasoning).toBe("Inspecting data \uD83D\uDE80 and verifying totals.");
    });
    expect(fetchMock.mock.calls.length).toBe(fetchCountAfterSubscribe);

    // A new attemptId resets the abandoned buffer instead of appending onto it.
    await receive(socket, {
      type: "assistant.delta",
      sessionId,
      turnId: "turn-live",
      stepId: "turn-live:1",
      attemptId: "att-2",
      delta: "",
      reasoningDelta: "Fresh attempt reasoning.",
    });
    await waitFor(() => {
      expect(events.at(-1)?.task?.steps[0]?.reasoning).toBe("Fresh attempt reasoning.");
    });

    // Cap boundary: a surrogate pair straddling the 16,384 cap is dropped cleanly and later fragments cannot fill the slot.
    await receive(socket, {
      type: "assistant.delta",
      sessionId,
      turnId: "turn-live",
      stepId: "turn-live:1",
      attemptId: "att-cap",
      delta: "",
      reasoningDelta: "a".repeat(16_383) + "\uD83D",
    });
    await receive(socket, {
      type: "assistant.delta",
      sessionId,
      turnId: "turn-live",
      stepId: "turn-live:1",
      attemptId: "att-cap",
      delta: "",
      reasoningDelta: "\uDE80Z",
    });
    await receive(socket, {
      type: "assistant.delta",
      sessionId,
      turnId: "turn-live",
      stepId: "turn-live:1",
      attemptId: "att-cap",
      delta: "",
      reasoningDelta: "LATE",
    });
    await waitFor(() => {
      const cappedText = events.at(-1)?.task?.steps[0]?.reasoning ?? "";
      expect(cappedText.length).toBe(16_383);
      expect(cappedText).toBe("a".repeat(16_383));
    });

    // Durable journal reasoning or completed step always takes precedence over live buffer.
    currentTask = {
      ...currentTask,
      steps: [{ id: "turn-live:1", label: "Model request", state: "done", reasoning: "Short durable" }],
    };
    await receive(socket, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 2, at: 2, type: "step.end", payload: { turnId: "turn-live", stepId: "turn-live:1" } },
    });
    await waitFor(() => {
      expect(events.at(-1)?.task?.steps[0]?.reasoning).toBe("Short durable");
    });

    // Malformed UTF-16 fragments are normalized instead of corrupting text.
    currentTask = {
      ...currentTask,
      status: "working",
      steps: [{ id: "turn-live:2", label: "Model request", state: "active" }],
    };
    await receive(socket, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 3, at: 3, type: "step.start", payload: { turnId: "turn-live", stepId: "turn-live:2", label: "Model request" } },
    });
    await waitFor(() => expect(events.at(-1)?.task?.steps[0]?.reasoning).toBeUndefined());
    await receive(socket, {
      type: "assistant.delta",
      sessionId,
      turnId: "turn-live",
      stepId: "turn-live:2",
      attemptId: "att-bad-utf16",
      delta: "",
      reasoningDelta: "\uD83Dabc\uDE80",
    });
    await waitFor(() => {
      expect(events.at(-1)?.task?.steps[0]?.reasoning).toBe("\uFFFDabc\uFFFD");
    });

    // Pausing blocks subsequent live reasoning deltas from the still-running provider request.
    currentTask = { ...currentTask, status: "paused" };
    await receive(socket, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 4, at: 4, type: "turn.paused", payload: { turnId: "turn-live" } },
    });
    await waitFor(() => expect(events.at(-1)?.task?.steps[0]?.reasoning).toBeUndefined());
    await receive(socket, {
      type: "assistant.delta",
      sessionId,
      turnId: "turn-live",
      stepId: "turn-live:2",
      attemptId: "att-bad-utf16",
      delta: "",
      reasoningDelta: "Should not appear while paused.",
    });
    await new Promise(resolve => setTimeout(resolve, 70));
    expect(events.at(-1)?.task?.steps[0]?.reasoning).toBeUndefined();

    // Resuming re-enables live reasoning, and disconnecting clears overlaid reasoning on screen.
    currentTask = { ...currentTask, status: "working" };
    await receive(socket, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 5, at: 5, type: "turn.resumed", payload: { turnId: "turn-live" } },
    });
    await waitFor(() => expect(events.at(-1)?.task?.steps[0]?.reasoning).toBeUndefined());
    await receive(socket, {
      type: "assistant.delta",
      sessionId,
      turnId: "turn-live",
      stepId: "turn-live:2",
      attemptId: "att-resumed",
      delta: "",
      reasoningDelta: "Streaming before disconnect.",
    });
    await waitFor(() => {
      expect(events.at(-1)?.task?.steps[0]?.reasoning).toBe("Streaming before disconnect.");
    });
    socket.close();
    await waitFor(() => {
      expect(events.at(-1)?.task?.steps[0]?.reasoning).toBeUndefined();
    });
  } finally {
    off();
  }
});

it("clears refresh-delivered overlays on disconnect, clears timer overlays on raw refresh, and keeps stream resume authoritative over stale HTTP paused", async () => {
  const { port } = await renderShell();
  const rawWorking = {
    id: "turn-race",
    conversationId: sessionId,
    title: "Race checks",
    folderId: "local",
    status: "working",
    phase: "",
    steps: [{ id: "turn-race:1", label: "Model request", state: "active" }],
    messages: [{ id: "m1", role: "user", text: "Analyze", createdAt: 1 }],
    suggestion: null,
    question: null,
  };
  let nextResponse: () => Promise<Response> = async () => Response.json(rawWorking);
  const fetchMock = vi.fn(() => nextResponse());
  const sessions = createHostSessions(createHostHttp(connection, fetchMock), port.agent);
  const events: Array<{ kind: string; task?: { status?: string; steps: Array<{ reasoning?: string }> } }> = [];
  const off = sessions.agent.subscribe(event => events.push(event as never));
  try {
    await sessions.agent.openConversation("local", sessionId);
    subscribe(() => null);
    const socket = await enter();
    await receive(socket, journal(1));
    await waitFor(() => expect(events.length).toBeGreaterThanOrEqual(1));

    // Path B: timer emits overlaid reasoning, then turn.intervene clears live buffer and refresh returns identical raw JSON.
    await receive(socket, {
      type: "assistant.delta",
      sessionId,
      turnId: "turn-race",
      stepId: "turn-race:1",
      attemptId: "att-1",
      delta: "",
      reasoningDelta: "Provisional thought",
    });
    await waitFor(() => expect(events.at(-1)?.task?.steps[0]?.reasoning).toBe("Provisional thought"));
    await receive(socket, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 2, at: 2, type: "turn.intervene", payload: { turnId: "turn-race", text: "Change focus" } },
    });
    await waitFor(() => expect(events.at(-1)?.task?.steps[0]?.reasoning).toBeUndefined());

    // Ordering race: delayed HTTP response with status "paused" arrives AFTER WebSocket turn.resumed (seq 4)
    // while the follow-up catch-up HTTP request is STILL pending.
    let releaseStalePaused!: (value: Response) => void;
    let releaseCatchUp!: (value: Response) => void;
    nextResponse = () => new Promise<Response>(resolve => { releaseStalePaused = resolve; });
    await receive(socket, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 3, at: 3, type: "turn.paused", payload: { turnId: "turn-race" } },
    });
    await act(async () => {});
    // WebSocket turn.resumed (seq 4) arrives BEFORE the in-flight HTTP paused projection resolves!
    await receive(socket, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 4, at: 4, type: "turn.resumed", payload: { turnId: "turn-race" } },
    });
    nextResponse = () => new Promise<Response>(resolve => { releaseCatchUp = resolve; });
    releaseStalePaused(Response.json({ ...rawWorking, status: "paused" }));
    // Even before the catch-up HTTP resolves, stale HTTP "paused" is reconciled to "working" and accepts live deltas!
    await receive(socket, {
      type: "assistant.delta",
      sessionId,
      turnId: "turn-race",
      stepId: "turn-race:1",
      attemptId: "att-2",
      delta: "",
      reasoningDelta: "Resumed reasoning",
    });
    await waitFor(() => {
      expect(events.at(-1)?.task?.status).toBe("working");
      expect(events.at(-1)?.task?.steps[0]?.reasoning).toBe("Resumed reasoning");
    });
    nextResponse = async () => Response.json(rawWorking);
    releaseCatchUp(Response.json(rawWorking));
    await act(async () => {});

    // Calling prepare() updates fetched state without erasing delivered overlay tracking;
    // disconnecting afterwards must still emit the clean raw task.
    await sessions.prepare({ key: "k", sessionId, folderId: "local", title: "Race checks" });
    socket.close();
    await waitFor(() => expect(events.at(-1)?.task?.steps[0]?.reasoning).toBeUndefined());
  } finally {
    off();
  }
});

it("immediately clears UI overlay on turn.paused while GET is held, keeps direct reads non-overlaid, and prevents slow prepare() from regressing latestRaw", async () => {
  const { port } = await renderShell();
  const step1 = {
    id: "turn-order",
    conversationId: sessionId,
    title: "Order test",
    folderId: "local",
    status: "working",
    phase: "",
    steps: [{ id: "turn-order:1", label: "Model request", state: "active" }],
    messages: [{ id: "m1", role: "user", text: "Go", createdAt: 1 }],
    suggestion: null,
    question: null,
  };
  const step2 = {
    ...step1,
    steps: [
      { id: "turn-order:1", label: "Model request", state: "done" },
      { id: "turn-order:2", label: "Model request", state: "active" },
    ],
  };
  const queueResponses: Array<() => Promise<Response>> = [];
  let defaultTask = step1;
  const fetchMock = vi.fn(() => {
    const next = queueResponses.shift();
    return next ? next() : Promise.resolve(Response.json(defaultTask));
  });
  const sessions = createHostSessions(createHostHttp(connection, fetchMock), port.agent);
  const events: Array<{ kind: string; task?: { title?: string; status?: string; steps: Array<{ id: string; reasoning?: string }> } }> = [];
  const off = sessions.agent.subscribe(event => events.push(event as never));
  try {
    subscribe(() => null);
    const socket = await enter();
    await receive(socket, journal(1));

    // Seed a live delta before openConversation(): subscribed openConversation returns the tracked
    // overlaid view while keeping the raw baseline clean, so turn.paused immediately clears it.
    await receive(socket, {
      type: "assistant.delta",
      sessionId,
      turnId: "turn-order",
      stepId: "turn-order:1",
      attemptId: "att-0",
      delta: "",
      reasoningDelta: "Early delta",
    });
    const opened = await sessions.agent.openConversation("local", sessionId);
    expect(opened?.steps[0]?.reasoning).toBe("Early delta");

    // Hold GET open during turn.paused: even BEFORE GET resolves, turn.paused immediately pauses UI and clears overlay.
    let releasePauseGet!: (r: Response) => void;
    queueResponses.push(() => new Promise<Response>(resolve => { releasePauseGet = resolve; }));
    await receive(socket, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 2, at: 2, type: "turn.paused", payload: { turnId: "turn-order" } },
    });
    // Even BEFORE the projection GET resolves, turn.paused immediately pauses UI and clears overlay.
    expect(events.at(-1)?.task?.status).toBe("paused");
    expect(events.at(-1)?.task?.steps[0]?.reasoning).toBeUndefined();
    releasePauseGet(Response.json({ ...step1, status: "paused" }));
    await act(async () => {});

    // Resume and advance to step 2 while a slow prepare() read of step 1 is still in flight.
    let releaseSlowPrepare!: (r: Response) => void;
    queueResponses.push(() => new Promise<Response>(resolve => { releaseSlowPrepare = resolve; }));
    const slowPrepare = sessions.prepare({ key: "slow", sessionId, folderId: "local", title: "Order test" });
    defaultTask = step2;
    await receive(socket, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 3, at: 3, type: "turn.resumed", payload: { turnId: "turn-order" } },
    });
    await waitFor(() => expect(events.at(-1)?.task?.steps).toHaveLength(2));

    // Now the stale step-1 prepare() resolves AFTER step 2 was delivered!
    releaseSlowPrepare(Response.json(step1));
    await slowPrepare;

    // Next step-2 delta must still render step 2 (not regress back to step 1).
    await receive(socket, {
      type: "assistant.delta",
      sessionId,
      turnId: "turn-order",
      stepId: "turn-order:2",
      attemptId: "att-2",
      delta: "",
      reasoningDelta: "Step 2 thought",
    });
    await waitFor(() => {
      expect(events.at(-1)?.task?.steps).toHaveLength(2);
      expect(events.at(-1)?.task?.steps[1]?.reasoning).toBe("Step 2 thought");
    });

    // Reopening a subscribed conversation returns the overlaid view directly while keeping
    // the cached baseline clean (no blank flicker while waiting for follow-up refresh).
    const reopened = await sessions.agent.openConversation("local", sessionId);
    expect(reopened?.steps[1]?.reasoning).toBe("Step 2 thought");

    // An unrelated journal event whose GET stalls must NOT cancel the armed reasoning timer.
    let releaseStalledRefresh!: (r: Response) => void;
    queueResponses.push(() => new Promise<Response>(resolve => { releaseStalledRefresh = resolve; }));
    await receive(socket, {
      type: "assistant.delta",
      sessionId,
      turnId: "turn-order",
      stepId: "turn-order:2",
      attemptId: "att-2",
      delta: "",
      reasoningDelta: " + continued",
    });
    await receive(socket, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 4, at: 4, type: "queue.edited", payload: { messageId: "q1", text: "Later", operationId: "op1" } },
    });
    await waitFor(() => expect(events.at(-1)?.task?.steps[1]?.reasoning).toBe("Step 2 thought + continued"));
    releaseStalledRefresh(Response.json(step2));
    await act(async () => {});

    // Cancelling a paused turn (turn.end) immediately emits done/stopped (never flashes working),
    // retains terminal state across disconnect/reconnect, and rejects stale retired-connection GETs.
    let releaseRetiredGet!: (r: Response) => void;
    queueResponses.push(() => new Promise<Response>(resolve => { releaseRetiredGet = resolve; }));
    await receive(socket, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 5, at: 5, type: "turn.paused", payload: { turnId: "turn-order" } },
    });
    expect(events.at(-1)?.task?.status).toBe("paused");
    await receive(socket, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 6, at: 600, type: "turn.end", payload: { turnId: "turn-order", outcome: "stopped" } },
    });
    expect(events.at(-1)?.task?.status).toBe("done");
    expect((events.at(-1)?.task as { outcome?: string })?.outcome).toBe("stopped");
    expect((events.at(-1)?.task as { finishedAt?: number })?.finishedAt).toBe(600);

    // Disconnect while stale paused GET is in flight, reconnect with replay starting at a later non-control event.
    // Give retired and replacement GETs distinct markers to prove the retired response is ignored
    // and the replacement response is delivered (and then deduplicated on identical catch-up reads).
    socket.close();
    const reconnected = await enter(1);
    const beforeReconnectCount = events.length;
    defaultTask = { ...step2, title: "REPLACEMENT_CATCHUP_PAYLOAD", status: "paused" };
    await receive(reconnected, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 7, at: 700, type: "system.message", payload: { text: "after-end" } },
    });
    // Wait for replacement GET to deliver its distinct marker (reconciled to done/stopped via retained terminal state).
    await waitFor(() => {
      expect(events.length).toBeGreaterThan(beforeReconnectCount);
      expect(events.at(-1)?.task?.title).toBe("REPLACEMENT_CATCHUP_PAYLOAD");
      expect(events.at(-1)?.task?.status).toBe("done");
    });
    // Stale retired-connection GET resolves AFTER reconnect with a distinct marker — must NEVER be emitted!
    const afterReplacementCount = events.length;
    releaseRetiredGet(Response.json({ ...step2, title: "RETIRED_STALE_PAYLOAD", status: "paused" }));
    await act(async () => {});
    expect(events.length).toBe(afterReplacementCount);
    expect(events.some(event => event.task?.title === "RETIRED_STALE_PAYLOAD")).toBe(false);
    // Identical catch-up completed reads deduplicate and emit only once.
    const doneCount = events.length;
    await receive(reconnected, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 8, at: 800, type: "system.message", payload: { text: "noop" } },
    });
    await act(async () => {});
    expect(events.length).toBe(doneCount);
  } finally {
    off();
  }
});

it("clears pending question on gate cancellation and keeps parallel image series writing when an older run is still active", async () => {
  const { port } = await renderShell();
  const gatedTask = {
    id: "turn-gate",
    conversationId: sessionId,
    title: "Gate cancel",
    folderId: "local",
    status: "awaiting-review",
    phase: "",
    steps: [{ id: "turn-gate:1", label: "Model request", state: "active" }],
    messages: [{ id: "m1", role: "user", text: "Go", createdAt: 1 }],
    suggestion: null,
    question: { id: "g1", text: "Approve?", options: [{ id: "ok", label: "Allow" }], allowFreeform: false },
  };
  let releaseGateGet!: (r: Response) => void;
  let calls = 0;
  const fetchMock = vi.fn(() => {
    calls += 1;
    if (calls === 1) return Promise.resolve(Response.json(gatedTask));
    return new Promise<Response>(resolve => { releaseGateGet = resolve; });
  });
  const sessions = createHostSessions(createHostHttp(connection, fetchMock), port.agent);
  const events: Array<{ kind: string; task?: { status?: string; outcome?: string; question?: unknown; finishedAt?: number; image?: { runs: Array<{ taskId: string; status: string }> } } }> = [];
  const off = sessions.agent.subscribe(event => events.push(event as never));
  try {
    await sessions.agent.openConversation("local", sessionId);
    subscribe(() => null);
    const socket = await enter();
    await receive(socket, journal(1));
    await receive(socket, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 2, at: 999, type: "turn.end", payload: { turnId: "turn-gate", outcome: "stopped" } },
    });
    expect(events.at(-1)?.task?.status).toBe("done");
    expect(events.at(-1)?.task?.outcome).toBe("stopped");
    expect(events.at(-1)?.task?.question).toBeNull();
    expect(events.at(-1)?.task?.finishedAt).toBe(999);
    releaseGateGet(Response.json({ ...gatedTask, status: "done", outcome: "stopped", question: null, finishedAt: 999 }));
    await act(async () => {});
  } finally {
    off();
  }

  // Parallel image series: newest run (img-2) finishes while older run (img-1) is still running.
  const parallelImg = {
    id: "img-2",
    conversationId: "img-session",
    title: "Image series",
    folderId: "local",
    documentType: "img",
    status: "writing",
    phase: "",
    steps: [],
    messages: [],
    suggestion: null,
    question: null,
    image: {
      runs: [
        { taskId: "img-1", status: "running", prompt: "First" },
        { taskId: "img-2", status: "running", prompt: "Second" },
      ],
    },
  };
  const imgFetch = vi.fn(async () => Response.json(parallelImg));
  const imgSessions = createHostSessions(createHostHttp(connection, imgFetch), port.agent);
  const imgEvents: Array<{ kind: string; task?: { status?: string; image?: { runs: Array<{ taskId: string; status: string }> } } }> = [];
  const offImg = imgSessions.agent.subscribe(event => imgEvents.push(event as never));
  const stopImg = subscribeHostEditorTools({
    connection,
    sessionId: "img-session",
    seenCalls: new Map(),
    activeEditor: () => null,
  });
  try {
    await imgSessions.agent.openConversation("local", "img-session");
    const imgSocket = await enter(1);
    await receive(imgSocket, { type: "session.event", sessionId: "img-session", event: { schemaVersion: 1, sessionId: "img-session", seq: 1 } });
    await waitFor(() => expect(imgEvents.at(-1)?.task?.status).toBe("writing"));
    await receive(imgSocket, {
      type: "session.event",
      sessionId: "img-session",
      event: { schemaVersion: 1, sessionId: "img-session", seq: 2, at: 200, type: "turn.end", payload: { turnId: "img-2", outcome: "completed" } },
    });
    await waitFor(() => {
      expect(imgEvents.at(-1)?.task?.status).toBe("writing");
      expect(imgEvents.at(-1)?.task?.image?.runs).toEqual([
        { taskId: "img-1", status: "running", prompt: "First" },
        { taskId: "img-2", status: "done", prompt: "Second" },
      ]);
    });
  } finally {
    stopImg();
    offImg();
  }
});

it("immediately applies turn.paused from direct-read baseline even before the first subscription delivery", async () => {
  const { port } = await renderShell();
  const workingTask = {
    id: "turn-pre-sub",
    conversationId: sessionId,
    title: "Pre-sub pause",
    folderId: "local",
    status: "working",
    phase: "",
    steps: [{ id: "turn-pre-sub:1", label: "Model request", state: "active" }],
    messages: [{ id: "m1", role: "user", text: "Go", createdAt: 1 }],
    suggestion: null,
    question: null,
  };
  let releaseSubGet!: (r: Response) => void;
  let calls = 0;
  const fetchMock = vi.fn(() => {
    calls += 1;
    if (calls === 1) return Promise.resolve(Response.json(workingTask));
    return new Promise<Response>(resolve => { releaseSubGet = resolve; });
  });
  const sessions = createHostSessions(createHostHttp(connection, fetchMock), port.agent);
  const events: Array<{ kind: string; task?: { status?: string } }> = [];
  const off = sessions.agent.subscribe(event => events.push(event as never));
  try {
    // Direct read completes BEFORE WebSocket subscription confirms; no subscription delivery yet.
    const opened = await sessions.agent.openConversation("local", sessionId);
    expect(opened?.status).toBe("working");
    expect(events).toHaveLength(0);

    subscribe(() => null);
    const socket = await enter();
    await receive(socket, journal(1));
    // Subscription GET is still held open while turn.paused arrives.
    await receive(socket, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 2, at: 2, type: "turn.paused", payload: { turnId: "turn-pre-sub" } },
    });
    expect(events.at(-1)?.task?.status).toBe("paused");
    releaseSubGet(Response.json({ ...workingTask, status: "paused" }));
    await act(async () => {});
  } finally {
    off();
  }
});

it("starts replacement socket catch-up GET independently when retired GET rejects or never settles", async () => {
  const { port } = await renderShell();
  const baseTask = {
    id: "turn-recon-indep",
    conversationId: sessionId,
    title: "Reconnect independence",
    folderId: "local",
    status: "working",
    phase: "",
    steps: [{ id: "turn-recon-indep:1", label: "Model request", state: "active" }],
    messages: [{ id: "m1", role: "user", text: "Go", createdAt: 1 }],
    suggestion: null,
    question: null,
  };
  const approvalTask = {
    ...baseTask,
    status: "awaiting-review",
    question: { id: "g-recon", text: "Approve after reconnect?", options: [{ id: "ok", label: "Allow" }], allowFreeform: false },
  };
  const approvalTask2 = {
    ...baseTask,
    status: "awaiting-review",
    question: { id: "g-recon-2", text: "Approve after hung GET?", options: [{ id: "ok", label: "Allow" }], allowFreeform: false },
  };
  let rejectRetiredGet!: (err: unknown) => void;
  const queued: Array<() => Promise<Response>> = [
    () => Promise.resolve(Response.json(baseTask)), // initial openConversation
    () => Promise.resolve(Response.json(baseTask)), // socket 1 initial subscribe
    () => new Promise<Response>((_, reject) => { rejectRetiredGet = reject; }), // socket 1 event GET (will reject)
    () => Promise.resolve(Response.json(approvalTask)), // socket 2 catch-up GET
    () => new Promise<Response>(() => {}), // socket 2 event GET (never settles!)
    () => Promise.resolve(Response.json(approvalTask2)), // socket 3 catch-up GET
  ];
  const fetchMock = vi.fn(() => {
    const next = queued.shift();
    return next ? next() : Promise.resolve(Response.json(approvalTask2));
  });
  const sessions = createHostSessions(createHostHttp(connection, fetchMock), port.agent);
  const events: Array<{ kind: string; task?: { status?: string; question?: { id: string } | null } }> = [];
  const off = sessions.agent.subscribe(event => events.push(event as never));
  try {
    await sessions.agent.openConversation("local", sessionId);
    subscribe(() => null);
    const socket1 = await enter(0);
    await receive(socket1, journal(1));
    await waitFor(() => expect(events.at(-1)?.task?.status).toBe("working"));

    // Case 1: Retired socket's GET is in flight and rejects after reconnect.
    await receive(socket1, journal(2));
    socket1.close();
    const socket2 = await enter(1);
    await receive(socket2, journal(3));
    rejectRetiredGet(new Error("socket1 HTTP failed"));
    await waitFor(() => {
      expect(events.at(-1)?.task?.status).toBe("awaiting-review");
      expect(events.at(-1)?.task?.question?.id).toBe("g-recon");
    });

    // Case 2: Retired socket's GET NEVER settles; replacement socket's catch-up GET still runs immediately.
    await receive(socket2, journal(4));
    socket2.close();
    const socket3 = await enter(2);
    await receive(socket3, journal(5));
    await waitFor(() => {
      expect(events.at(-1)?.task?.status).toBe("awaiting-review");
      expect(events.at(-1)?.task?.question?.id).toBe("g-recon-2");
    });
  } finally {
    off();
  }
});

it("prevents slow openConversation from regressing newer subscription projection or cancellation card", async () => {
  const { port } = await renderShell();
  const step1 = {
    id: "turn-slow-open",
    conversationId: sessionId,
    title: "Slow open race",
    folderId: "local",
    status: "working",
    phase: "",
    steps: [{ id: "turn-slow-open:1", label: "Model request", state: "active" }],
    messages: [{ id: "m1", role: "user", text: "Go", createdAt: 1 }],
    suggestion: null,
    question: null,
  };
  const step2 = {
    ...step1,
    steps: [
      { id: "turn-slow-open:1", label: "Model request", state: "done" },
      { id: "turn-slow-open:2", label: "Model request", state: "active" },
    ],
  };
  let releaseSlowOpen!: (r: Response) => void;
  let releaseCancelGet!: (r: Response) => void;
  const queued: Array<() => Promise<Response>> = [
    () => Promise.resolve(Response.json(step1)), // initial openConversation
    () => Promise.resolve(Response.json(step1)), // initial subscribe refresh
    () => new Promise<Response>(resolve => { releaseSlowOpen = resolve; }), // slow openConversation (will return stale step 1)
    () => Promise.resolve(Response.json(step2)), // subscription refresh delivering step 2
    () => new Promise<Response>(resolve => { releaseCancelGet = resolve; }), // held cancel GET
  ];
  const fetchMock = vi.fn(() => {
    const next = queued.shift();
    return next ? next() : Promise.resolve(Response.json(step2));
  });
  const sessions = createHostSessions(createHostHttp(connection, fetchMock), port.agent);
  const events: Array<{ kind: string; task?: { status?: string; steps: Array<{ id: string }> } }> = [];
  const off = sessions.agent.subscribe(event => events.push(event as never));
  try {
    await sessions.agent.openConversation("local", sessionId);
    subscribe(() => null);
    const socket = await enter();
    await receive(socket, journal(1));
    await waitFor(() => expect(events.at(-1)?.task?.steps).toHaveLength(1));

    // Start a slow openConversation() while subscription advances to step 2.
    const slowOpenPromise = sessions.agent.openConversation("local", sessionId);
    await receive(socket, journal(2));
    await waitFor(() => expect(events.at(-1)?.task?.steps).toHaveLength(2));

    // Now the slow openConversation resolves with stale step 1: it must return step 2 and NOT regress delivered!
    releaseSlowOpen(Response.json(step1));
    const returned = await slowOpenPromise;
    expect(returned?.steps).toHaveLength(2);

    // Immediate cancellation before any follow-up GET settles must publish terminal card with step 2, NOT step 1!
    await receive(socket, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 3, at: 500, type: "turn.end", payload: { turnId: "turn-slow-open", outcome: "stopped" } },
    });
    expect(events.at(-1)?.task?.status).toBe("done");
    expect(events.at(-1)?.task?.steps).toHaveLength(2);
    releaseCancelGet(Response.json({ ...step2, status: "done", outcome: "stopped", finishedAt: 500 }));
    await act(async () => {});
  } finally {
    off();
  }
});

it("keeps visible reasoning across step.end, successful turn.end, and a pre-completion GET until completion is confirmed", async () => {
  const { port } = await renderShell();
  const activeStep = {
    id: "turn-handoff",
    conversationId: sessionId,
    journalSeq: 7,
    title: "Reasoning handoff",
    folderId: "local",
    status: "working",
    phase: "",
    steps: [{ id: "turn-handoff:1", label: "Model request", state: "active" }],
    messages: [{ id: "m1", role: "user", text: "Go", createdAt: 1 }],
    suggestion: null,
    question: null,
  };
  const preCompletionStep = {
    ...activeStep,
    journalSeq: 8,
  };
  const completedTask = {
    ...activeStep,
    journalSeq: 10,
    status: "done",
    outcome: "completed",
    finishedAt: 300,
    steps: [{ id: "turn-handoff:1", label: "Model request", state: "done", reasoning: "Persisted reasoning." }],
    messages: [
      { id: "m1", role: "user", text: "Go", createdAt: 1 },
      { id: "m2", role: "agent", text: "Final reply.", createdAt: 300 },
    ],
  };
  let releasePreCompletionGet!: (r: Response) => void;
  const queued: Array<() => Promise<Response>> = [
    () => Promise.resolve(Response.json(activeStep)), // openConversation (seq 7)
    () => Promise.resolve(Response.json(activeStep)), // initial subscribe (seq 7)
    () => new Promise<Response>(resolve => { releasePreCompletionGet = resolve; }), // held pre-completion GET (seq 8)
    () => Promise.reject(new Error("transient retry failure")), // queued retry fails transiently
    () => Promise.resolve(Response.json(completedTask)), // later catch-up GET delivers completed projection (seq 10)
  ];
  const fetchMock = vi.fn(() => {
    const next = queued.shift();
    return next ? next() : Promise.resolve(Response.json(completedTask));
  });
  const sessions = createHostSessions(createHostHttp(connection, fetchMock), port.agent);
  const events: Array<{ kind: string; task?: { status?: string; outcome?: string; steps: Array<{ id: string; state: string; reasoning?: string }> } }> = [];
  const off = sessions.agent.subscribe(event => events.push(event as never));
  try {
    await sessions.agent.openConversation("local", sessionId);
    subscribe(() => null);
    const socket = await enter();
    await receive(socket, journal(7));
    await waitFor(() => expect(events.at(-1)?.task?.steps[0]?.state).toBe("active"));

    await receive(socket, {
      type: "assistant.delta",
      sessionId,
      turnId: "turn-handoff",
      stepId: "turn-handoff:1",
      attemptId: "att-h1",
      reasoningOffset: 0,
      delta: "",
      reasoningDelta: "Live reasoning text.",
    });
    await waitFor(() => expect(events.at(-1)?.task?.steps[0]?.reasoning).toBe("Live reasoning text."));

    // Both step.end (seq 9) AND successful turn.end (seq 10) arrive while a pre-completion GET (seq 8) is held open:
    // visible reasoning must NOT vanish prematurely!
    const countBeforeEnd = events.length;
    await receive(socket, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 9, at: 200, type: "step.end", payload: { turnId: "turn-handoff", stepId: "turn-handoff:1" } },
    });
    expect(events.length).toBe(countBeforeEnd);
    expect(events.at(-1)?.task?.steps[0]?.reasoning).toBe("Live reasoning text.");

    await receive(socket, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 10, at: 300, type: "turn.end", payload: { turnId: "turn-handoff", outcome: "completed" } },
    });
    expect(events.length).toBe(countBeforeEnd);
    expect(events.at(-1)?.task?.steps[0]?.reasoning).toBe("Live reasoning text.");

    // Late out-of-order delta after step.end / turn.end is immediately blocked.
    await receive(socket, {
      type: "assistant.delta",
      sessionId,
      turnId: "turn-handoff",
      stepId: "turn-handoff:1",
      attemptId: "att-h1",
      reasoningOffset: 20,
      delta: "",
      reasoningDelta: " LATE",
    });
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(events.at(-1)?.task?.steps[0]?.reasoning).toBe("Live reasoning text.");

    // Pre-completion GET (seq 8) resolves and the queued retry fails transiently:
    // must NOT synthesize an incomplete done card or erase the live thought!
    releasePreCompletionGet(Response.json(preCompletionStep));
    await act(async () => {});
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(events.at(-1)?.task?.status).toBe("working");
    expect(events.at(-1)?.task?.steps[0]?.reasoning).toBe("Live reasoning text.");

    // Once a projection carrying durable completion (seq 10) arrives, it transitions seamlessly.
    await receive(socket, journal(11));
    await waitFor(() => {
      expect(events.at(-1)?.task?.status).toBe("done");
      expect(events.at(-1)?.task?.outcome).toBe("completed");
      expect(events.at(-1)?.task?.steps[0]?.state).toBe("done");
      expect(events.at(-1)?.task?.steps[0]?.reasoning).toBe("Persisted reasoning.");
    });
  } finally {
    off();
  }
});

it("keeps newer openConversation approval gate when a reasoning delta arrives and an older GET resolves before a failed retry", async () => {
  const { port } = await renderShell();
  const step1 = {
    id: "turn-rev",
    conversationId: sessionId,
    journalSeq: 2,
    title: "Approval race",
    folderId: "local",
    status: "working",
    phase: "",
    steps: [{ id: "turn-rev:1", label: "Model request", state: "active" }],
    messages: [{ id: "m1", role: "user", text: "Go", createdAt: 1 }],
    suggestion: null,
    question: null,
  };
  const step2Gate = {
    ...step1,
    journalSeq: 4,
    status: "awaiting-review",
    question: { id: "approval", text: "Approve write?", options: [{ id: "ok", label: "Allow" }], allowFreeform: false },
    steps: [
      { id: "turn-rev:1", label: "Model request", state: "done" },
      { id: "turn-rev:2", label: "Model request", state: "active" },
    ],
  };
  let releaseOldGet!: (r: Response) => void;
  const queued: Array<() => Promise<Response>> = [
    () => Promise.resolve(Response.json(step1)), // initial openConversation
    () => Promise.resolve(Response.json(step1)), // initial subscribe refresh
    () => new Promise<Response>(resolve => { releaseOldGet = resolve; }), // delayed step-1 GET
    () => Promise.resolve(Response.json(step2Gate)), // openConversation returning newer step 2 + approval gate
    () => Promise.reject(new Error("transient GET failure")), // queued rerun GET fails transiently
    () => Promise.resolve(Response.json(step1)), // even a later out-of-order lower journalSeq response must be ignored
  ];
  const fetchMock = vi.fn(() => {
    const next = queued.shift();
    return next ? next() : Promise.resolve(Response.json(step2Gate));
  });
  const sessions = createHostSessions(createHostHttp(connection, fetchMock), port.agent);
  const events: Array<{ kind: string; task?: { status?: string; question?: { id: string } | null; steps: Array<{ id: string; reasoning?: string }> } }> = [];
  const off = sessions.agent.subscribe(event => events.push(event as never));
  try {
    await sessions.agent.openConversation("local", sessionId);
    subscribe(() => null);
    const socket = await enter();
    await receive(socket, journal(1));
    await waitFor(() => expect(events.at(-1)?.task?.status).toBe("working"));

    // Hold the older step-1 subscription GET while openConversation returns step 2 with an approval gate.
    await receive(socket, journal(2));
    const opened = await sessions.agent.openConversation("local", sessionId);
    expect(opened?.status).toBe("awaiting-review");
    expect(opened?.question?.id).toBe("approval");

    // A reasoning delta arriving before the old GET resolves must overlay onto step 2 (keeping the gate), NOT step 1!
    await receive(socket, {
      type: "assistant.delta",
      sessionId,
      turnId: "turn-rev",
      stepId: "turn-rev:2",
      attemptId: "att-rev",
      delta: "",
      reasoningDelta: "Checking approval details",
    });
    await waitFor(() => {
      expect(events.at(-1)?.task?.status).toBe("awaiting-review");
      expect(events.at(-1)?.task?.question?.id).toBe("approval");
      expect(events.at(-1)?.task?.steps[1]?.reasoning).toBe("Checking approval details");
    });

    // Release the delayed step-1 GET while the queued rerun fails transiently: approval gate must stay intact!
    const countBeforeOld = events.length;
    releaseOldGet(Response.json(step1));
    await act(async () => {});
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(events.length).toBe(countBeforeOld);
    expect(events.at(-1)?.task?.status).toBe("awaiting-review");
    expect(events.at(-1)?.task?.question?.id).toBe("approval");

    // Even a subsequent GET returning an older journalSeq (2 < 4) cannot regress the approval gate.
    await receive(socket, journal(3));
    await act(async () => {});
    expect(events.at(-1)?.task?.status).toBe("awaiting-review");
    expect(events.at(-1)?.task?.question?.id).toBe("approval");
  } finally {
    off();
  }
});

it("retains revision guard across disconnect for stale direct reads, ignores older replayed control events, and stops appending on dropped delta offsets", async () => {
  const { port } = await renderShell();
  const seq7 = {
    id: "turn-disc",
    conversationId: sessionId,
    journalSeq: 7,
    title: "Disconnect guard",
    folderId: "local",
    status: "working",
    phase: "",
    steps: [{ id: "turn-disc:1", label: "Model request", state: "active" }],
    messages: [{ id: "m1", role: "user", text: "Go", createdAt: 1 }],
    suggestion: null,
    question: null,
  };
  const seq10Gate = {
    ...seq7,
    journalSeq: 10,
    status: "awaiting-review",
    question: { id: "gate-10", text: "Approve?", options: [{ id: "ok", label: "Allow" }], allowFreeform: false },
  };
  const seq12Gate = {
    ...seq10Gate,
    journalSeq: 12,
    question: { id: "gate-12", text: "Approve seq 12?", options: [{ id: "ok", label: "Allow" }], allowFreeform: false },
  };
  let releaseStaleOpen!: (r: Response) => void;
  const queued: Array<() => Promise<Response>> = [
    () => Promise.resolve(Response.json(seq7)), // initial openConversation (seq 7)
    () => Promise.resolve(Response.json(seq7)), // initial subscribe refresh (seq 7)
    () => new Promise<Response>(resolve => { releaseStaleOpen = resolve; }), // slow openConversation (will return seq 7)
    () => Promise.resolve(Response.json(seq10Gate)), // subscription refresh publishes approval gate (seq 10)
    () => Promise.reject(new Error("reconnect catch-up failed")), // reconnect catch-up GET fails transiently
    () => Promise.resolve(Response.json(seq12Gate)), // HTTP advances to seq 12 approval gate
    () => Promise.resolve(Response.json(seq12Gate)), // subsequent seq 12 GET after replayed seq 9 pause
  ];
  const fetchMock = vi.fn(() => {
    const next = queued.shift();
    return next ? next() : Promise.resolve(Response.json(seq12Gate));
  });
  const sessions = createHostSessions(createHostHttp(connection, fetchMock), port.agent);
  const events: Array<{ kind: string; task?: { status?: string; question?: { id: string } | null; steps: Array<{ id: string; reasoning?: string }> } }> = [];
  const off = sessions.agent.subscribe(event => events.push(event as never));
  try {
    await sessions.agent.openConversation("local", sessionId);
    subscribe(() => null);
    const socket1 = await enter(0);
    await receive(socket1, journal(7));
    await waitFor(() => expect(events.at(-1)?.task?.status).toBe("working"));

    // Start slow openConversation (seq 7), then advance subscription to seq 10 approval gate, then disconnect.
    const slowOpen = sessions.agent.openConversation("local", sessionId);
    await receive(socket1, journal(10));
    await waitFor(() => expect(events.at(-1)?.task?.question?.id).toBe("gate-10"));
    socket1.close();

    // Releasing the stale seq-7 openConversation AFTER disconnect must still return seq-10 with the gate!
    releaseStaleOpen(Response.json(seq7));
    const openedAfterDisconnect = await slowOpen;
    expect(openedAfterDisconnect?.status).toBe("awaiting-review");
    expect(openedAfterDisconnect?.question?.id).toBe("gate-10");

    // Reconnect with a failing catch-up GET: approval gate remains intact.
    const socket2 = await enter(1);
    await receive(socket2, journal(10));
    await act(async () => {});
    expect(events.at(-1)?.task?.question?.id).toBe("gate-10");

    // Replayed older control event (seq 9) while HTTP is already ahead at seq 12:
    // use a fresh subscription cursor (afterSeq=0) so seq 9 genuinely reaches markHostTurnPaused,
    // and verify it neither overrides seq 12 nor clears the live reasoning overlay.
    for (const dispose of disposers.splice(0)) dispose();
    const opened12 = await sessions.agent.openConversation("local", sessionId);
    expect(opened12?.question?.id).toBe("gate-12");
    subscribe(() => null);
    const socket3 = await enter(2);
    await receive(socket3, journal(8));
    await receive(socket3, {
      type: "assistant.delta",
      sessionId,
      turnId: "turn-disc",
      stepId: "turn-disc:1",
      attemptId: "att-gap",
      reasoningOffset: 0,
      delta: "",
      reasoningDelta: "Part A. ",
    });
    await waitFor(() => expect(events.at(-1)?.task?.steps[0]?.reasoning).toBe("Part A. "));

    await receive(socket3, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 9, at: 90, type: "turn.paused", payload: { turnId: "turn-disc" } },
    });
    await act(async () => {});
    expect(events.at(-1)?.task?.status).toBe("awaiting-review");
    expect(events.at(-1)?.task?.question?.id).toBe("gate-12");
    expect(events.at(-1)?.task?.steps[0]?.reasoning).toBe("Part A. ");

    // Dropped middle frame (Part B at offset 8 dropped; Part C arrives at offset 20):
    // must stop appending instead of stitching "Part A. Part C." together!
    await receive(socket3, {
      type: "assistant.delta",
      sessionId,
      turnId: "turn-disc",
      stepId: "turn-disc:1",
      attemptId: "att-gap",
      reasoningOffset: 20,
      delta: "",
      reasoningDelta: "Part C.",
    });
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(events.at(-1)?.task?.steps[0]?.reasoning).toBe("Part A. ");

    // A new attempt resets the gap state and streams cleanly from offset 0.
    await receive(socket3, {
      type: "assistant.delta",
      sessionId,
      turnId: "turn-disc",
      stepId: "turn-disc:1",
      attemptId: "att-fresh",
      reasoningOffset: 0,
      delta: "",
      reasoningDelta: "Fresh attempt.",
    });
    await waitFor(() => expect(events.at(-1)?.task?.steps[0]?.reasoning).toBe("Fresh attempt."));
  } finally {
    off();
  }
});

it("retains paused state across disconnect, rejects retired-Host direct reads after reset, strips overlay from latest baseline, and restores live thought on direct pre-completion open", async () => {
  const { port } = await renderShell();
  const working7 = {
    id: "turn-r11",
    conversationId: sessionId,
    journalSeq: 7,
    title: "Round 11",
    folderId: "local",
    status: "working",
    phase: "",
    steps: [{ id: "turn-r11:1", label: "Model request", state: "active" }],
    messages: [{ id: "m1", role: "user", text: "Go", createdAt: 1 }],
    suggestion: null,
    question: null,
  };
  const gate10 = {
    ...working7,
    journalSeq: 10,
    status: "awaiting-review",
    question: { id: "gate-r11", text: "Approve?", options: [{ id: "ok", label: "Allow" }], allowFreeform: false },
  };
  let releaseHeldSeq7!: (r: Response) => void;
  let releaseRetiredHost100!: (r: Response) => void;
  const hostASeq100 = { ...working7, journalSeq: 100, title: "RETIRED_HOST_A" };
  const hostBSeq2 = { ...working7, journalSeq: 2, title: "NEW_HOST_B_2" };
  const hostBSeq3 = { ...working7, journalSeq: 3, title: "NEW_HOST_B_3" };
  const preCompletion8 = { ...working7, journalSeq: 8, title: "PRE_COMPLETION_8" };

  // Part 1: Sequenced pause survives same-Host disconnect so held seq-7 openConversation returns paused.
  const q1: Array<() => Promise<Response>> = [
    () => Promise.resolve(Response.json(working7)), // initial openConversation
    () => Promise.resolve(Response.json(working7)), // initial subscribe refresh
    () => new Promise<Response>(resolve => { releaseHeldSeq7 = resolve; }), // held seq-7 direct read
    () => Promise.resolve(Response.json(working7)), // pause event refresh (will still be reconciled to paused)
  ];
  const fetch1 = vi.fn(() => (q1.shift() ?? (() => Promise.resolve(Response.json(working7))))());
  const s1 = createHostSessions(createHostHttp(connection, fetch1), port.agent);
  const ev1: Array<{ kind: string; task?: { status?: string } }> = [];
  const off1 = s1.agent.subscribe(e => ev1.push(e as never));
  try {
    await s1.agent.openConversation("local", sessionId);
    subscribe(() => null);
    const sock1 = await enter(0);
    await receive(sock1, journal(7));
    await waitFor(() => expect(ev1.at(-1)?.task?.status).toBe("working"));

    const heldOpen = s1.agent.openConversation("local", sessionId);
    await receive(sock1, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 8, at: 80, type: "turn.paused", payload: { turnId: "turn-r11" } },
    });
    expect(ev1.at(-1)?.task?.status).toBe("paused");
    // Disconnect BEFORE held seq-7 GET resolves: paused state (seq 8) must still reconcile seq-7 to paused!
    sock1.close();
    releaseHeldSeq7(Response.json(working7));
    const afterDisc = await heldOpen;
    expect(afterDisc?.status).toBe("paused");
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
    off1();
    clearHostSessionControl(sessionId);
  }

  // Part 2: Disconnect strips live overlay from latest accepted baseline (seq 10 gate from current()), NOT stale delivered seq 7!
  const q2: Array<() => Promise<Response>> = [
    () => Promise.resolve(Response.json(working7)), // openConversation
    () => Promise.resolve(Response.json(working7)), // subscribe refresh
    () => Promise.resolve(Response.json([{ id: sessionId, conversationId: sessionId, folderId: "local", title: "Round 11", status: "awaiting-review" }])), // current() -> list
    () => Promise.resolve(Response.json(gate10)), // current() -> projection seq 10
  ];
  const fetch2 = vi.fn(() => (q2.shift() ?? (() => Promise.resolve(Response.json(gate10))))());
  const s2 = createHostSessions(createHostHttp(connection, fetch2), port.agent);
  const ev2: Array<{ kind: string; task?: { journalSeq?: number; status?: string; question?: { id: string } | null; steps: Array<{ reasoning?: string }> } }> = [];
  const off2 = s2.agent.subscribe(e => ev2.push(e as never));
  try {
    await s2.agent.openConversation("local", sessionId);
    subscribe(() => null);
    const sock2 = await enter(1);
    await receive(sock2, journal(7));
    await waitFor(() => expect(ev2.at(-1)?.task?.status).toBe("working"));
    await receive(sock2, {
      type: "assistant.delta",
      sessionId,
      turnId: "turn-r11",
      stepId: "turn-r11:1",
      attemptId: "att-disc",
      reasoningOffset: 0,
      delta: "",
      reasoningDelta: "First chunk",
    });
    await waitFor(() => expect(ev2.at(-1)?.task?.steps[0]?.reasoning).toBe("First chunk"));
    // current() returns seq 10 approval gate -> updates baseline to seq 10.
    const cur = await s2.agent.current("local");
    expect(cur?.question?.id).toBe("gate-r11");
    // Disconnect must strip overlay from seq 10 (keeping the approval gate!), NOT republish seq 7!
    sock2.close();
    expect(ev2.at(-1)?.task?.journalSeq).toBe(10);
    expect(ev2.at(-1)?.task?.status).toBe("awaiting-review");
    expect(ev2.at(-1)?.task?.question?.id).toBe("gate-r11");
    expect(ev2.at(-1)?.task?.steps[0]?.reasoning).toBeUndefined();
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
    off2();
    clearHostSessionControl(sessionId);
  }

  // Part 3: Host A -> dispose -> Host B through the REAL subscription path (NO manual clearHostSessionControl):
  // Host B's seq 2 is accepted (not treated as stale against Host A's seq 100), and retired Host A read is discarded.
  let activeHost = credentials;
  const hostB = { origin: "http://127.0.0.1:50999", token: "b".repeat(64) };
  const switchingConnection = async () => activeHost;
  let releaseRetiredHostA!: (r: Response) => void;
  let hostACalls = 0;
  let hostBPayload = hostBSeq2;
  const fetch3 = vi.fn((url: URL) => {
    if (url.origin === hostB.origin) return Promise.resolve(Response.json(hostBPayload));
    hostACalls += 1;
    if (hostACalls <= 2) return Promise.resolve(Response.json(hostASeq100));
    return new Promise<Response>(resolve => { releaseRetiredHostA = resolve; });
  });
  const s3 = createHostSessions(createHostHttp(switchingConnection, fetch3), port.agent);
  const off3 = s3.agent.subscribe(() => {});
  try {
    await s3.agent.openConversation("local", sessionId);
    const disposeA = subscribeHostEditorTools({
      connection: switchingConnection,
      sessionId,
      seenCalls: new Map(),
      activeEditor: () => null,
    });
    const sockA = await enter(2);
    await receive(sockA, journal(100));
    const retiredRead = s3.agent.openConversation("local", sessionId);
    // Dispose Host A subscription and recreate subscription against Host B (NO manual clearHostSessionControl!).
    disposeA();
    activeHost = hostB;
    const disposeB = subscribeHostEditorTools({
      connection: switchingConnection,
      sessionId,
      seenCalls: new Map(),
      activeEditor: () => null,
    });
    disposers.push(disposeB);
    const sockB = await enter(3);
    await receive(sockB, journal(2));
    const b2 = await s3.agent.openConversation("local", sessionId);
    expect(b2?.title).toBe("NEW_HOST_B_2");
    // Now Host A's retired in-flight seq 100 resolves: must be discarded and NOT block Host B's seq 3!
    releaseRetiredHostA(Response.json(hostASeq100));
    const retiredResult = await retiredRead;
    expect(retiredResult?.title).toBe("NEW_HOST_B_2");
    hostBPayload = hostBSeq3;
    const b3 = await s3.agent.openConversation("local", sessionId);
    expect(b3?.title).toBe("NEW_HOST_B_3");
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
    off3();
  }

  // Part 4: Direct pre-completion openConversation() after turn.end(completed) returns the overlaid view
  // directly (so renderer state combining subscription + awaited read keeps the thought even when follow-up GET fails),
  // AND mid-step reconnect recovers contiguous live deltas from a non-zero offset as an explicit partial view.
  const q4: Array<() => Promise<Response>> = [
    () => Promise.resolve(Response.json(working7)), // initial openConversation
    () => Promise.resolve(Response.json(working7)), // subscribe refresh
    () => Promise.resolve(Response.json(working7)), // reconnect catch-up refresh
    () => new Promise<Response>(() => {}), // held turn.end GET
    () => Promise.resolve(Response.json(preCompletion8)), // direct pre-completion openConversation (seq 8)
    () => Promise.reject(new Error("follow-up refresh failed")), // follow-up refresh fails
  ];
  const fetch4 = vi.fn(() => (q4.shift() ?? (() => Promise.reject(new Error("offline"))))());
  const s4 = createHostSessions(createHostHttp(connection, fetch4), port.agent);
  let renderedTask: { title?: string; status?: string; steps: Array<{ reasoning?: string }> } | null = null;
  const off4 = s4.agent.subscribe(e => {
    if (e.kind === "task") renderedTask = e.task as typeof renderedTask;
  });
  try {
    renderedTask = await s4.agent.openConversation("local", sessionId);
    subscribe(() => null);
    const sock4 = await enter(4);
    await receive(sock4, journal(7));
    await waitFor(() => expect(renderedTask?.status).toBe("working"));
    await receive(sock4, {
      type: "assistant.delta",
      sessionId,
      turnId: "turn-r11",
      stepId: "turn-r11:1",
      attemptId: "att-p4",
      reasoningOffset: 0,
      delta: "",
      reasoningDelta: "Initial part. ",
    });
    await waitFor(() => expect(renderedTask?.steps[0]?.reasoning).toBe("Initial part. "));

    // Mid-step reconnect: replacement socket receives contiguous deltas starting at offset 50.
    // Must recover as an explicit partial view ("… ...") and still reject later gaps within that view!
    sock4.close();
    const sock4b = await enter(5);
    await receive(sock4b, journal(7));
    await receive(sock4b, {
      type: "assistant.delta",
      sessionId,
      turnId: "turn-r11",
      stepId: "turn-r11:1",
      attemptId: "att-p4",
      reasoningOffset: 50,
      delta: "",
      reasoningDelta: "Resumed thought. ",
    });
    await receive(sock4b, {
      type: "assistant.delta",
      sessionId,
      turnId: "turn-r11",
      stepId: "turn-r11:1",
      attemptId: "att-p4",
      reasoningOffset: 67,
      delta: "",
      reasoningDelta: "Still contiguous.",
    });
    await waitFor(() => expect(renderedTask?.steps[0]?.reasoning).toBe("… Resumed thought. Still contiguous."));
    // A subsequent gap within the recovered partial view (84 skipped -> 100) must stop appending!
    await receive(sock4b, {
      type: "assistant.delta",
      sessionId,
      turnId: "turn-r11",
      stepId: "turn-r11:1",
      attemptId: "att-p4",
      reasoningOffset: 100,
      delta: "",
      reasoningDelta: " GAP_IGNORED",
    });
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(renderedTask?.steps[0]?.reasoning).toBe("… Resumed thought. Still contiguous.");

    // Now turn.end(completed) arrives, then caller awaits openConversation() returning pre-completion seq 8
    // while follow-up refresh fails: renderer state (set from awaited return value!) MUST keep the visible thought!
    await receive(sock4b, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 10, at: 100, type: "turn.end", payload: { turnId: "turn-r11", outcome: "completed" } },
    });
    renderedTask = await s4.agent.openConversation("local", sessionId);
    await act(async () => {});
    expect(renderedTask?.title).toBe("PRE_COMPLETION_8");
    expect(renderedTask?.steps[0]?.reasoning).toBe("… Resumed thought. Still contiguous.");
  } finally {
    off4();
  }
});

it("retires Host A open socket and rejects its late turn.end when HTTP observes Host B, and retries current() when list comes from a retired Host", async () => {
  const { port } = await renderShell();
  const hostA = credentials;
  const hostB = { origin: "http://127.0.0.1:50998", token: "c".repeat(64) };
  let activeHost = hostA;
  const switchingConnection = async () => activeHost;

  const workingA = {
    id: "turn-cross",
    conversationId: sessionId,
    journalSeq: 5,
    title: "Host A task",
    folderId: "local",
    status: "working",
    phase: "",
    steps: [{ id: "turn-cross:1", label: "Model request", state: "active" }],
    messages: [{ id: "m1", role: "user", text: "Go", createdAt: 1 }],
    suggestion: null,
    question: null,
  };
  const workingB = {
    ...workingA,
    journalSeq: 2,
    title: "Host B working",
    status: "working",
  };
  const fetchOpen = vi.fn(async (url: URL) => {
    if (url.origin === hostB.origin) return Response.json(workingB);
    return Response.json(workingA);
  });
  const sessions = createHostSessions(createHostHttp(switchingConnection, fetchOpen), port.agent);
  const events: Array<{ kind: string; task?: { title?: string; status?: string } }> = [];
  const off = sessions.agent.subscribe(e => events.push(e as never));
  try {
    await sessions.agent.openConversation("local", sessionId);
    const disposeA = subscribeHostEditorTools({
      connection: switchingConnection,
      sessionId,
      seenCalls: new Map(),
      activeEditor: () => null,
    });
    disposers.push(disposeA);
    const sockA = await enter(0);
    await receive(sockA, journal(5));
    await waitFor(() => expect(events.at(-1)?.task?.title).toBe("Host A task"));

    // HTTP observes Host B while Host A's socket is STILL open!
    activeHost = hostB;
    const openedB = await sessions.agent.openConversation("local", sessionId);
    expect(openedB?.title).toBe("Host B working");
    expect(openedB?.status).toBe("working");
    // Host A's socket must be closed on generation change, and any late turn.end(stopped) on sockA must be ignored!
    expect(sockA.readyState).toBe(3);
    await receive(sockA, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 6, at: 600, type: "turn.end", payload: { turnId: "turn-cross", outcome: "stopped" } },
    });
    const reReadB = await sessions.agent.openConversation("local", sessionId);
    expect(reReadB?.title).toBe("Host B working");
    expect(reReadB?.status).toBe("working");
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
    off();
  }

  // Finding 2: current() with a held list from retired Host A (both non-empty A-latest and empty [])
  // must reject the retired list and restart from Host B's list!
  const hostC = { origin: "http://127.0.0.1:50997", token: "d".repeat(64) };
  const hostD = { origin: "http://127.0.0.1:50996", token: "e".repeat(64) };
  let curHost = hostC;
  const curConnection = async () => curHost;
  let releaseHeldListA!: (r: Response) => void;
  let releaseHeldEmptyList!: (r: Response) => void;
  const bLatest = {
    ...workingB,
    id: "turn-b-latest",
    conversationId: "conv-b-latest",
    title: "Host D Latest",
  };
  let listCalls = 0;
  const curFetch = vi.fn((url: URL) => {
    if (url.pathname === "/v1/sessions") {
      listCalls += 1;
      if (listCalls === 1) return new Promise<Response>(resolve => { releaseHeldListA = resolve; });
      if (listCalls === 2) return Promise.resolve(Response.json([{ id: "conv-b-latest", conversationId: "conv-b-latest", folderId: "local", title: "Host D Latest", status: "working" }]));
      if (listCalls === 3) return new Promise<Response>(resolve => { releaseHeldEmptyList = resolve; });
      return Promise.resolve(Response.json([{ id: "conv-b-latest", conversationId: "conv-b-latest", folderId: "local", title: "Host D Latest", status: "working" }]));
    }
    if (url.pathname.includes("conv-a-latest")) {
      return Promise.resolve(Response.json({ ...workingA, id: "turn-a-latest", conversationId: "conv-a-latest", title: "WRONG_A_LATEST" }));
    }
    return Promise.resolve(Response.json(bLatest));
  });
  const curSessions = createHostSessions(createHostHttp(curConnection, curFetch), port.agent);
  // Seed Host C as current generation, then start held current() list on Host C.
  const curPromise1 = curSessions.agent.current("local");
  await new Promise(resolve => setTimeout(resolve, 10));
  // Switch to Host D and observe Host D via an HTTP read before Host C's list resolves.
  curHost = hostD;
  await curSessions.agent.openConversation("local", "conv-b-latest");
  releaseHeldListA(Response.json([{ id: "conv-a-latest", conversationId: "conv-a-latest", folderId: "local", title: "A Latest", status: "working" }]));
  const result1 = await curPromise1;
  expect(result1?.conversationId).toBe("conv-b-latest");
  expect(result1?.title).toBe("Host D Latest");

  // Also test held EMPTY list [] from retired Host D when switching to Host C!
  const curPromise2 = curSessions.agent.current("local");
  await new Promise(resolve => setTimeout(resolve, 10));
  curHost = hostC;
  await curSessions.agent.openConversation("local", "conv-b-latest");
  releaseHeldEmptyList(Response.json([]));
  const result2 = await curPromise2;
  expect(result2?.conversationId).toBe("conv-b-latest");
  expect(result2?.title).toBe("Host D Latest");

  // Finding 2 (Round 14): Host C returns valid list, Host switches to Host D, and Host C's in-flight projection REJECTS:
  // current() must NOT throw — it must restart from Host D's list and return Host D's latest!
  // Meanwhile a rejection from the CURRENT Host must still propagate.
  let rejectRetiredProj!: (err: unknown) => void;
  let projSwitchHost = hostC;
  const projSwitchConn = async () => projSwitchHost;
  let projListCalls = 0;
  const projSwitchFetch = vi.fn((url: URL) => {
    if (url.pathname === "/v1/sessions") {
      projListCalls += 1;
      if (projListCalls === 1) return Promise.resolve(Response.json([{ id: "conv-old-c", conversationId: "conv-old-c", folderId: "local", title: "Old C", status: "working" }]));
      if (projListCalls === 2) return Promise.resolve(Response.json([{ id: "conv-b-latest", conversationId: "conv-b-latest", folderId: "local", title: "Host D Latest", status: "working" }]));
      return Promise.reject(new Error("current host down"));
    }
    if (url.pathname.includes("conv-old-c")) {
      return new Promise<Response>((_, reject) => { rejectRetiredProj = reject; });
    }
    return Promise.resolve(Response.json(bLatest));
  });
  const projSwitchSessions = createHostSessions(createHostHttp(projSwitchConn, projSwitchFetch), port.agent);
  const curPromise3 = projSwitchSessions.agent.current("local");
  await waitFor(() => expect(rejectRetiredProj).toBeTypeOf("function"));
  projSwitchHost = hostD;
  await projSwitchSessions.agent.openConversation("local", "conv-b-latest");
  rejectRetiredProj(new Error("retired host C closed"));
  const result3 = await curPromise3;
  expect(result3?.conversationId).toBe("conv-b-latest");
  expect(result3?.title).toBe("Host D Latest");
  // Rejection on the current Host propagates normally.
  await expect(projSwitchSessions.agent.current("local")).rejects.toThrow("current host down");

  // Finding 1 (Round 14): Host retirement strips already-displayed live reasoning immediately,
  // reloads from the replacement Host, and emits addressed `cleared` when the replacement Host returns null!
  const hostE = { origin: "http://127.0.0.1:50995", token: "f".repeat(64) };
  const hostF = { origin: "http://127.0.0.1:50994", token: "1".repeat(64) };
  let retireHost = hostE;
  const retireConn = async () => retireHost;
  const retireFetch = vi.fn(async (url: URL) => {
    if (url.origin === hostF.origin) return Response.json(null);
    return Response.json(workingA);
  });
  const retireSessions = createHostSessions(createHostHttp(retireConn, retireFetch), port.agent);
  const retireEvents: Array<{ kind: string; folderId?: string; conversationId?: string; task?: { steps: Array<{ reasoning?: string }> } }> = [];
  const offRetire = retireSessions.agent.subscribe(e => retireEvents.push(e as never));
  try {
    await retireSessions.agent.openConversation("local", sessionId);
    const disposeE = subscribeHostEditorTools({
      connection: retireConn,
      sessionId,
      seenCalls: new Map(),
      activeEditor: () => null,
    });
    disposers.push(disposeE);
    const sockE = await enter(1);
    await receive(sockE, journal(5));
    await receive(sockE, {
      type: "assistant.delta",
      sessionId,
      turnId: "turn-cross",
      stepId: "turn-cross:1",
      attemptId: "att-retire",
      reasoningOffset: 0,
      delta: "",
      reasoningDelta: "Old Host E live thought",
    });
    await waitFor(() => expect(retireEvents.at(-1)?.task?.steps[0]?.reasoning).toBe("Old Host E live thought"));

    // Switch to Host F (which lacks this conversation and returns null):
    retireHost = hostF;
    const fResult = await retireSessions.agent.openConversation("local", sessionId);
    expect(fResult).toBeNull();
    // Immediately stripped live reasoning AND emitted addressed cleared event for sessionId!
    expect(retireEvents.some(e => e.kind === "task" && e.task?.steps[0]?.reasoning === undefined)).toBe(true);
    await waitFor(() => {
      expect(retireEvents.at(-1)).toEqual({ kind: "cleared", folderId: "local", conversationId: sessionId });
    });
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
    offRetire();
  }
});

it("handles retired-Host null in openConversation/prepare, suppresses delayed reload cleared when current baseline exists, and reloads unaddressed folder via current() without broadcasting background caches", async () => {
  const { port } = await renderShell();
  const host1 = { origin: "http://127.0.0.1:50993", token: "2".repeat(64) };
  const host2 = { origin: "http://127.0.0.1:50992", token: "3".repeat(64) };
  let active = host1;
  const conn = async () => active;

  const taskB = {
    id: "turn-r15",
    conversationId: sessionId,
    journalSeq: 2,
    title: "Host 2 valid task",
    folderId: "local",
    status: "working",
    phase: "",
    steps: [{ id: "turn-r15:1", label: "Model request", state: "active" }],
    messages: [{ id: "m1", role: "user", text: "Go", createdAt: 1 }],
    suggestion: null,
    question: null,
  };

  // Finding 1 (Round 15): Retired Host returning null to openConversation() and prepare() must NOT return null or POST /v1/sessions (409)!
  let releaseRetiredOpenNull!: (r: Response) => void;
  let releaseRetiredPrepNull!: (r: Response) => void;
  let postCalled = false;
  let host1GetCount = 0;
  const fetch1 = vi.fn((url: URL, init?: RequestInit) => {
    if (init?.method === "POST") {
      postCalled = true;
      return Promise.resolve(new Response("conflict", { status: 409 }));
    }
    if (url.origin === host1.origin) {
      host1GetCount += 1;
      if (host1GetCount === 1) return new Promise<Response>(resolve => { releaseRetiredOpenNull = resolve; });
      return new Promise<Response>(resolve => { releaseRetiredPrepNull = resolve; });
    }
    return Promise.resolve(Response.json(taskB));
  });
  const s1 = createHostSessions(createHostHttp(conn, fetch1), port.agent);
  const retiredOpen = s1.agent.openConversation("local", sessionId);
  const retiredPrep = s1.prepare({ key: "k1", sessionId, folderId: "local", title: "Prep" });
  await waitFor(() => expect(releaseRetiredPrepNull).toBeTypeOf("function"));
  // Switch to Host 2 and accept a valid projection before Host 1 returns null!
  active = host2;
  const validB = await s1.agent.openConversation("local", sessionId);
  expect(validB?.title).toBe("Host 2 valid task");
  releaseRetiredOpenNull(Response.json(null));
  releaseRetiredPrepNull(Response.json(null));
  expect((await retiredOpen)?.title).toBe("Host 2 valid task");
  expect((await retiredPrep).title).toBe("Host 2 valid task");
  expect(postCalled).toBe(false);

  // Finding 2 (Round 15): Delayed reloadAfterHostChange returning null AFTER a current-gen baseline is accepted must NOT emit cleared!
  const host3 = { origin: "http://127.0.0.1:50991", token: "4".repeat(64) };
  const host4 = { origin: "http://127.0.0.1:50990", token: "5".repeat(64) };
  let active2 = host3;
  const conn2 = async () => active2;
  let releaseHeldReloadNull!: (r: Response) => void;
  let host4ProjCalls = 0;
  const fetch2 = vi.fn((url: URL) => {
    if (url.origin === host4.origin) {
      host4ProjCalls += 1;
      // 1st Host 4 call is reloadAfterHostChange (deliberately held returning null); 2nd is direct openConversation returning taskB!
      if (host4ProjCalls === 1) return new Promise<Response>(resolve => { releaseHeldReloadNull = resolve; });
      return Promise.resolve(Response.json(taskB));
    }
    return Promise.resolve(Response.json({ ...taskB, title: "Host 3 task" }));
  });
  const s2 = createHostSessions(createHostHttp(conn2, fetch2), port.agent);
  const ev2: Array<{ kind: string; conversationId?: string }> = [];
  const off2 = s2.agent.subscribe(e => ev2.push(e as never));
  try {
    await s2.agent.openConversation("local", sessionId);
    const d3 = subscribeHostEditorTools({ connection: conn2, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(d3);
    const sock3 = await enter(0);
    await receive(sock3, journal(2));

    // Switch to Host 4 via subscription -> triggers held reloadAfterHostChange (call 1).
    active2 = host4;
    const d4 = subscribeHostEditorTools({ connection: conn2, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(d4);
    await waitFor(() => expect(releaseHeldReloadNull).toBeTypeOf("function"));
    // Another read on Host 4 accepts valid taskB BEFORE the held reload resolves with null!
    const validOnHost4 = await s2.agent.openConversation("local", sessionId);
    expect(validOnHost4?.title).toBe("Host 2 valid task");
    releaseHeldReloadNull(Response.json(null));
    await act(async () => {});
    expect(ev2.some(e => e.kind === "cleared")).toBe(false);
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
    off2();
  }

  // Finding 3 (Round 15): Unaddressed folder panel reloads ONCE via current(folder) and NEVER broadcasts background historical caches!
  const host5 = { origin: "http://127.0.0.1:50989", token: "6".repeat(64) };
  const host6 = { origin: "http://127.0.0.1:50988", token: "7".repeat(64) };
  let active3 = host5;
  const conn3 = async () => active3;
  const oldConv = { ...taskB, id: "turn-old", conversationId: "conv-old", title: "OLD_BACKGROUND_CONV" };
  const latestConv = { ...taskB, id: "turn-latest", conversationId: "conv-latest", title: "FOLDER_LATEST_CONV" };
  const fetch3 = vi.fn((url: URL) => {
    if (url.pathname === "/v1/sessions") {
      return Promise.resolve(Response.json([{ id: "conv-latest", conversationId: "conv-latest", folderId: "local", title: "FOLDER_LATEST_CONV", status: "working" }]));
    }
    if (url.pathname.includes("conv-old")) return Promise.resolve(Response.json(oldConv));
    return Promise.resolve(Response.json(latestConv));
  });
  const s3 = createHostSessions(createHostHttp(conn3, fetch3), port.agent);
  const ev3: Array<{ kind: string; task?: { conversationId?: string; title?: string } }> = [];
  const off3 = s3.agent.subscribe(e => ev3.push(e as never));
  try {
    // Cache both an older historical conversation AND the folder's current() conversation (unsubscribed).
    await s3.agent.openConversation("local", "conv-old");
    const cur = await s3.agent.current("local");
    expect(cur?.conversationId).toBe("conv-latest");
    // Switch to Host 6 -> triggers Host reset; only current("local") (conv-latest) may be published, NEVER conv-old!
    active3 = host6;
    await s3.agent.current("local");
    await waitFor(() => expect(ev3.at(-1)?.task?.conversationId).toBe("conv-latest"));
    expect(ev3.some(e => e.task?.conversationId === "conv-old")).toBe(false);
  } finally {
    off3();
  }
});

it("reloads and clears mounted conversation even if Host A socket closed before Host B is observed, recovers from rejected retired reads in openConversation/prepare, and bounds delivered cache together with baselines", async () => {
  const { port } = await renderShell();
  const hostA = { origin: "http://127.0.0.1:50987", token: "8".repeat(64) };
  const hostB = { origin: "http://127.0.0.1:50986", token: "9".repeat(64) };
  let active = hostA;
  const conn = async () => active;
  const taskA = {
    id: "turn-r16",
    conversationId: sessionId,
    journalSeq: 4,
    title: "Host A visible task",
    folderId: "local",
    status: "working",
    phase: "",
    steps: [{ id: "turn-r16:1", label: "Model request", state: "active" }],
    messages: [{ id: "m1", role: "user", text: "Go", createdAt: 1 }],
    suggestion: null,
    question: null,
  };

  // Finding 1 (Round 16): Host A's socket closes BEFORE Host B is observed (and Host B returns null):
  // mountedSubscriptions preserves visibility across disconnect so Host B is queried and addressed `cleared` is emitted!
  let hostBQueries = 0;
  const fetch1 = vi.fn(async (url: URL) => {
    if (url.origin === hostB.origin) {
      hostBQueries += 1;
      return Response.json(null);
    }
    return Response.json(taskA);
  });
  const s1 = createHostSessions(createHostHttp(conn, fetch1), port.agent);
  const ev1: Array<{ kind: string; folderId?: string; conversationId?: string }> = [];
  const off1 = s1.agent.subscribe(e => ev1.push(e as never));
  try {
    await s1.agent.openConversation("local", sessionId);
    const dispose = subscribeHostEditorTools({ connection: conn, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(dispose);
    const sockA = await enter(0);
    await receive(sockA, journal(4));

    // Close Host A's socket FIRST (removing it from activeSessions) BEFORE switching to Host B!
    sockA.close();
    active = hostB;
    // Trigger Host B observation on a different conversation so only onHostReset reloads sessionId.
    await s1.agent.openConversation("local", "other-conv");
    await waitFor(() => {
      expect(hostBQueries).toBeGreaterThanOrEqual(2);
      expect(ev1.some(e => e.kind === "cleared" && e.folderId === "local" && e.conversationId === sessionId)).toBe(true);
    });
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
    off1();
  }

  // Finding 2 (Round 16): Rejected projection GET from retired Host in openConversation() and prepare()
  // recovers using replacement baseline without throwing or calling POST /v1/sessions, while current-Host errors propagate!
  const hostC = { origin: "http://127.0.0.1:50985", token: "a".repeat(64) };
  const hostD = { origin: "http://127.0.0.1:50984", token: "b".repeat(64) };
  let active2 = hostC;
  const conn2 = async () => active2;
  let rejectOpenC!: (err: unknown) => void;
  let rejectPrepC!: (err: unknown) => void;
  let postAttempted = false;
  let cCalls = 0;
  let dCalls = 0;
  const taskD = { ...taskA, journalSeq: 2, title: "Host D valid task" };
  const fetch2 = vi.fn((url: URL, init?: RequestInit) => {
    if (init?.method === "POST") {
      postAttempted = true;
      return Promise.resolve(new Response("conflict", { status: 409 }));
    }
    if (url.origin === hostC.origin) {
      cCalls += 1;
      if (cCalls === 1) return new Promise<Response>((_, reject) => { rejectOpenC = reject; });
      return new Promise<Response>((_, reject) => { rejectPrepC = reject; });
    }
    dCalls += 1;
    if (dCalls <= 1) return Promise.resolve(Response.json(taskD));
    return Promise.reject(new Error("current host D error"));
  });
  const s2 = createHostSessions(createHostHttp(conn2, fetch2), port.agent);
  const openC = s2.agent.openConversation("local", sessionId);
  const prepC = s2.prepare({ key: "prep-r16", sessionId, folderId: "local", title: "Prep" });
  await waitFor(() => expect(rejectPrepC).toBeTypeOf("function"));
  active2 = hostD;
  expect((await s2.agent.openConversation("local", sessionId))?.title).toBe("Host D valid task");
  rejectOpenC(new Error("retired host C refused"));
  rejectPrepC(new Error("retired host C refused"));
  expect((await openC)?.title).toBe("Host D valid task");
  expect((await prepC).title).toBe("Host D valid task");
  expect(postAttempted).toBe(false);
  // Genuine error on current Host D propagates.
  await expect(s2.agent.openConversation("local", sessionId)).rejects.toThrow("current host D error");

  // Finding 3 (Round 16): Visiting 70 conversations evicts inactive c0 from BOTH baselines AND delivered
  // while keeping an active/mounted session's cache intact!
  const hostE = { origin: "http://127.0.0.1:50983", token: "c".repeat(64) };
  const conn3 = async () => hostE;
  let seqForC0 = 3;
  const fetch3 = vi.fn(async (url: URL) => {
    const convId = url.pathname.split("/")[3];
    return Response.json({
      ...taskA,
      id: `turn-${convId}`,
      conversationId: convId,
      journalSeq: convId === "c0" ? seqForC0 : 3,
      title: `Task ${convId}`,
      status: "done",
    });
  });
  const s3 = createHostSessions(createHostHttp(conn3, fetch3), port.agent);
  const emittedC0: number[] = [];
  const off3 = s3.agent.subscribe(e => {
    if (e.kind === "task" && e.task.conversationId === "c0") emittedC0.push(e.task.journalSeq ?? 0);
  });
  try {
    // Visit and disconnect 70 conversations (c0..c69).
    for (let i = 0; i < 70; i += 1) {
      const id = `c${i}`;
      await s3.agent.openConversation("local", id);
      const fakeSock = { readyState: WebSocket.OPEN } as WebSocket;
      // Trigger subscribe + refresh so `delivered` is populated, then disconnect.
      const { reportHostSessionSubscribed } = await import("../../services/hostSessions");
      reportHostSessionSubscribed(id, fakeSock);
      await new Promise(resolve => setTimeout(resolve, 0));
      reportHostSessionDisconnected(id, fakeSock);
    }
    const countAfter70 = emittedC0.length;
    expect(countAfter70).toBeGreaterThanOrEqual(1);
    // Re-subscribing c0 with the SAME seq 3 re-emits (proving c0 was evicted from `delivered`, not stuck in memory!).
    const fakeSockAgain = { readyState: WebSocket.OPEN } as WebSocket;
    const { reportHostSessionSubscribed } = await import("../../services/hostSessions");
    reportHostSessionSubscribed("c0", fakeSockAgain);
    await waitFor(() => expect(emittedC0.length).toBeGreaterThan(countAfter70));
    reportHostSessionDisconnected("c0", fakeSockAgain);
  } finally {
    off3();
  }
});

it("handles A->B->C Host switches while B reload is held, restarts prepare() before POST on Host switch, and retries failed completion GETs with backoff", async () => {
  const { port } = await renderShell();
  const hostA = { origin: "http://127.0.0.1:50982", token: "d".repeat(64) };
  const hostB = { origin: "http://127.0.0.1:50981", token: "e".repeat(64) };
  const hostC = { origin: "http://127.0.0.1:50980", token: "f".repeat(64) };
  let active = hostA;
  const conn = async () => active;
  const taskA = {
    id: "turn-abc",
    conversationId: sessionId,
    journalSeq: 3,
    title: "Host A run",
    folderId: "local",
    status: "working",
    phase: "",
    steps: [{ id: "turn-abc:1", label: "Model request", state: "active" }],
    messages: [{ id: "m1", role: "user", text: "Go", createdAt: 1 }],
    suggestion: null,
    question: null,
  };

  // Finding 1 (Round 17): A -> B (held) -> C (null) queries C and emits addressed cleared!
  let releaseHostBReload!: (r: Response) => void;
  let hostCQueried = false;
  const fetch1 = vi.fn((url: URL) => {
    if (url.origin === hostB.origin) {
      if (url.pathname.includes(sessionId)) {
        return new Promise<Response>(resolve => { releaseHostBReload = resolve; });
      }
      return Promise.resolve(Response.json(null));
    }
    if (url.origin === hostC.origin) {
      if (url.pathname.includes(sessionId)) hostCQueried = true;
      return Promise.resolve(Response.json(null));
    }
    return Promise.resolve(Response.json(taskA));
  });
  const s1 = createHostSessions(createHostHttp(conn, fetch1), port.agent);
  const ev1: Array<{ kind: string; folderId?: string; conversationId?: string; task?: { title?: string } }> = [];
  const off1 = s1.agent.subscribe(e => ev1.push(e as never));
  try {
    await s1.agent.openConversation("local", sessionId);
    const dispose = subscribeHostEditorTools({ connection: conn, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(dispose);
    const sockA = await enter(0);
    await receive(sockA, journal(3));

    // A -> B: B's reload is held open.
    active = hostB;
    await s1.agent.openConversation("local", "trigger-b");
    await waitFor(() => expect(releaseHostBReload).toBeTypeOf("function"));

    // B -> C while B's reload is still pending: C must be queried and emit addressed cleared!
    active = hostC;
    await s1.agent.openConversation("local", "trigger-c");
    await waitFor(() => {
      expect(hostCQueried).toBe(true);
      expect(ev1.some(e => e.kind === "cleared" && e.folderId === "local" && e.conversationId === sessionId)).toBe(true);
    });
    // Late Host B response is ignored and must not resurrect the task.
    const countAfterClear = ev1.length;
    releaseHostBReload(Response.json({ ...taskA, title: "LATE_HOST_B" }));
    await act(async () => {});
    expect(ev1.length).toBe(countAfterClear);
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
    off1();
  }

  // Finding 2 (Round 17): prepare() GET returns null on Host A, then Host switches to Host B during POST credential
  // resolution -> HostGenerationMismatchError aborts BEFORE sending POST and re-reads existing session from Host B!
  const hostD = { origin: "http://127.0.0.1:50979", token: "1".repeat(64) };
  const hostE = { origin: "http://127.0.0.1:50978", token: "2".repeat(64) };
  let prepConnCalls = 0;
  const prepConn = async () => {
    prepConnCalls += 1;
    // Call 1 = GET on Host D (returns null); Call 2 = POST credential check sees Host E!
    return prepConnCalls === 1 ? hostD : hostE;
  };
  let postSentToHostE = false;
  const existingOnE = { ...taskA, journalSeq: 5, title: "Already exists on Host E" };
  const fetch2 = vi.fn((url: URL, init?: RequestInit) => {
    if (init?.method === "POST") {
      postSentToHostE = true;
      return Promise.resolve(new Response("conflict", { status: 409 }));
    }
    if (url.origin === hostD.origin) return Promise.resolve(Response.json(null));
    return Promise.resolve(Response.json(existingOnE));
  });
  const s2 = createHostSessions(createHostHttp(prepConn, fetch2), port.agent);
  const prepared = await s2.prepare({ key: "prep-switch", sessionId, folderId: "local", title: "Prep" });
  expect(prepared.title).toBe("Already exists on Host E");
  expect(postSentToHostE).toBe(false);

  // Finding 3 (Round 17): Transient 503 on the completion GET after turn.end(completed) automatically retries
  // with bounded backoff and delivers the durable completed projection without manual reopen!
  const hostF = { origin: "http://127.0.0.1:50977", token: "3".repeat(64) };
  const conn3 = async () => hostF;
  const liveWorking = { ...taskA, journalSeq: 2, status: "working" };
  const durableDone = {
    ...taskA,
    journalSeq: 4,
    status: "done",
    outcome: "completed",
    finishedAt: 400,
    steps: [{ id: "turn-abc:1", label: "Model request", state: "done", reasoning: "Durable thought" }],
  };
  let completed = false;
  let failedOnce = false;
  const fetch3 = vi.fn(async () => {
    if (!completed) return Response.json(liveWorking);
    if (!failedOnce) {
      failedOnce = true;
      return new Response("busy", { status: 503 });
    }
    return Response.json(durableDone);
  });
  const s3 = createHostSessions(createHostHttp(conn3, fetch3), port.agent);
  const ev3: Array<{ kind: string; task?: { status?: string; steps: Array<{ reasoning?: string }> } }> = [];
  const off3 = s3.agent.subscribe(e => ev3.push(e as never));
  try {
    await s3.agent.openConversation("local", sessionId);
    const dF = subscribeHostEditorTools({ connection: conn3, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(dF);
    const sockF = await enter(1);
    await receive(sockF, journal(2));
    await receive(sockF, {
      type: "assistant.delta",
      sessionId,
      turnId: "turn-abc",
      stepId: "turn-abc:1",
      attemptId: "att-retry",
      reasoningOffset: 0,
      delta: "",
      reasoningDelta: "Live thought",
    });
    await waitFor(() => expect(ev3.at(-1)?.task?.steps[0]?.reasoning).toBe("Live thought"));

    completed = true;
    await receive(sockF, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 4, at: 400, type: "turn.end", payload: { turnId: "turn-abc", outcome: "completed" } },
    });
    // First GET fails with 503; bounded backoff retry automatically recovers to done + durable thought!
    await waitFor(() => {
      expect(ev3.at(-1)?.task?.status).toBe("done");
      expect(ev3.at(-1)?.task?.steps[0]?.reasoning).toBe("Durable thought");
    }, { timeout: 1_500 });
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
    off3();
  }
});

it("retries terminal catch-up after stale 200 or failed-turn 503, retries transient Host reload failures, clears queued canSteer on pause, and prunes historical turn reasoning", async () => {
  const { port } = await renderShell();
  const baseTask = {
    id: "turn-r18",
    conversationId: sessionId,
    journalSeq: 3,
    title: "Round 18 run",
    folderId: "local",
    status: "working",
    phase: "",
    acceptsSteering: true,
    queued: [{ id: "q1", text: "Follow up", canSteer: true }],
    steps: [{ id: "turn-r18:1", label: "Model request", state: "active" }],
    messages: [{ id: "m1", role: "user", text: "Go", createdAt: 1 }],
    suggestion: null,
    question: null,
  };

  // Finding 1a: After turn.end(completed, seq: 4), an older HTTP 200 (journalSeq: 2, rejected as stale
  // against baseline seq 3) MUST still schedule bounded backoff retry and recover to done + final reply!
  const host1 = { origin: "http://127.0.0.1:50976", token: "4".repeat(64) };
  const conn1 = async () => host1;
  let phase1: "initial" | "stale200" | "final" = "initial";
  const fetch1 = vi.fn(async () => {
    if (phase1 === "initial") return Response.json(baseTask);
    if (phase1 === "stale200") {
      phase1 = "final";
      return Response.json({ ...baseTask, journalSeq: 2, status: "working" });
    }
    return Response.json({
      ...baseTask,
      journalSeq: 4,
      status: "done",
      outcome: "completed",
      finishedAt: 400,
      steps: [{ id: "turn-r18:1", label: "Model request", state: "done", reasoning: "Final thought" }],
      messages: [
        { id: "m1", role: "user", text: "Go", createdAt: 1 },
        { id: "m2", role: "assistant", text: "All done!", createdAt: 2 },
      ],
    });
  });
  const s1 = createHostSessions(createHostHttp(conn1, fetch1), port.agent);
  const ev1: Array<{ kind: string; task?: { status?: string; messages?: Array<{ text: string }> } }> = [];
  const off1 = s1.agent.subscribe(e => ev1.push(e as never));
  try {
    await s1.agent.openConversation("local", sessionId);
    const d1 = subscribeHostEditorTools({ connection: conn1, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(d1);
    const sock1 = await enter(0);
    await receive(sock1, journal(3));
    await waitFor(() => expect(ev1.at(-1)?.task?.status).toBe("working"));

    phase1 = "stale200";
    await receive(sock1, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 4, at: 400, type: "turn.end", payload: { turnId: "turn-r18", outcome: "completed" } },
    });
    await waitFor(() => {
      expect(ev1.at(-1)?.task?.status).toBe("done");
      expect(ev1.at(-1)?.task?.messages?.at(-1)?.text).toBe("All done!");
    }, { timeout: 1_500 });
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
    off1();
  }

  // Finding 1b: After turn.end(failed, seq: 4) synthesizes status: "done" locally, a 503 on the completion GET
  // MUST still retry with backoff and deliver the actual HTTP error message (journalSeq: 4)!
  const host2 = { origin: "http://127.0.0.1:50975", token: "5".repeat(64) };
  const conn2 = async () => host2;
  let phase2: "initial" | "fail503" | "final" = "initial";
  const fetch2 = vi.fn(async () => {
    if (phase2 === "initial") return Response.json(baseTask);
    if (phase2 === "fail503") {
      phase2 = "final";
      return new Response("busy", { status: 503 });
    }
    return Response.json({
      ...baseTask,
      journalSeq: 5,
      status: "done",
      outcome: "failed",
      finishedAt: 410,
      error: "Provider rate limited",
    });
  });
  const s2 = createHostSessions(createHostHttp(conn2, fetch2), port.agent);
  const ev2: Array<{ kind: string; task?: { status?: string; error?: string; acceptsSteering?: boolean; queued?: Array<{ canSteer?: boolean }> } }> = [];
  const off2 = s2.agent.subscribe(e => ev2.push(e as never));
  try {
    await s2.agent.openConversation("local", sessionId);
    const d2 = subscribeHostEditorTools({ connection: conn2, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(d2);
    const sock2 = await enter(1);
    await receive(sock2, journal(3));
    await waitFor(() => expect(ev2.at(-1)?.task?.status).toBe("working"));

    // Finding 3: While GET is held/behind, stream turn.paused immediately clears BOTH acceptsSteering AND queued[].canSteer!
    await receive(sock2, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 4, at: 350, type: "turn.paused", payload: { turnId: "turn-r18" } },
    });
    const pausedTask = ev2.find(e => e.task?.status === "paused")?.task;
    expect(pausedTask?.acceptsSteering).toBe(false);
    expect(pausedTask?.queued?.[0]?.canSteer).toBe(false);

    // Now turn.end(failed, seq: 5) fires while the first completion GET returns 503 -> must retry and deliver error!
    phase2 = "fail503";
    await receive(sock2, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 5, at: 410, type: "turn.end", payload: { turnId: "turn-r18", outcome: "failed" } },
    });
    await waitFor(() => {
      expect(ev2.at(-1)?.task?.status).toBe("done");
      expect(ev2.at(-1)?.task?.error).toBe("Provider rate limited");
    }, { timeout: 1_500 });
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
    off2();
  }

  // Finding 2: Host switch A -> B where Host B's first reload GET returns 503 and second returns null
  // retries automatically and emits addressed `cleared`!
  const host3A = { origin: "http://127.0.0.1:50974", token: "6".repeat(64) };
  const host3B = { origin: "http://127.0.0.1:50973", token: "7".repeat(64) };
  let active3 = host3A;
  const conn3 = async () => active3;
  let host3BSessionCalls = 0;
  const fetch3 = vi.fn(async (url: URL) => {
    if (url.origin === host3B.origin) {
      if (url.pathname.includes(sessionId)) {
        host3BSessionCalls += 1;
        if (host3BSessionCalls === 1) return new Response("starting", { status: 503 });
        return Response.json(null);
      }
      return Response.json(null);
    }
    return Response.json(baseTask);
  });
  const s3 = createHostSessions(createHostHttp(conn3, fetch3), port.agent);
  const ev3: Array<{ kind: string; folderId?: string; conversationId?: string }> = [];
  const off3 = s3.agent.subscribe(e => ev3.push(e as never));
  try {
    await s3.agent.openConversation("local", sessionId);
    const d3 = subscribeHostEditorTools({ connection: conn3, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(d3);
    const sock3 = await enter(2);
    await receive(sock3, journal(3));

    active3 = host3B;
    await s3.agent.openConversation("local", "trigger-host-b");
    await waitFor(() => {
      expect(host3BSessionCalls).toBeGreaterThanOrEqual(2);
      expect(ev3.some(e => e.kind === "cleared" && e.folderId === "local" && e.conversationId === sessionId)).toBe(true);
    }, { timeout: 1_500 });
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
    off3();
  }

  // Finding 4: When turn t1 completes and moves into raw.history while queued turn t2 starts,
  // t1's live reasoning buffer is pruned cleanly while t2 streams normally!
  const host4 = { origin: "http://127.0.0.1:50972", token: "8".repeat(64) };
  const conn4 = async () => host4;
  let phase4: "t1" | "t2" | "t1Again" = "t1";
  const t1Working = {
    ...baseTask,
    id: "t1",
    journalSeq: 2,
    steps: [{ id: "t1:1", label: "Model request", state: "active" }],
  };
  const t2WorkingWithHistory = {
    ...baseTask,
    id: "t2",
    journalSeq: 6,
    steps: [{ id: "t2:1", label: "Model request", state: "active" }],
    history: [
      { ...t1Working, status: "done", outcome: "completed", steps: [{ id: "t1:1", label: "Model request", state: "done", reasoning: "Persisted t1" }] },
    ],
  };
  const fetch4 = vi.fn(async () => {
    if (phase4 === "t1") return Response.json(t1Working);
    if (phase4 === "t2") return Response.json(t2WorkingWithHistory);
    // Synthetic check: if t1 were ever active again without durable reasoning, its old live buffer must be gone!
    return Response.json({ ...t1Working, journalSeq: 7, steps: [{ id: "t1:1", label: "Model request", state: "active" }] });
  });
  const s4 = createHostSessions(createHostHttp(conn4, fetch4), port.agent);
  const ev4: Array<{ kind: string; task?: { id?: string; steps: Array<{ reasoning?: string }> } }> = [];
  const off4 = s4.agent.subscribe(e => ev4.push(e as never));
  try {
    await s4.agent.openConversation("local", sessionId);
    const d4 = subscribeHostEditorTools({ connection: conn4, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(d4);
    const sock4 = await enter(3);
    await receive(sock4, journal(2));
    await receive(sock4, {
      type: "assistant.delta",
      sessionId,
      turnId: "t1",
      stepId: "t1:1",
      attemptId: "att-t1",
      reasoningOffset: 0,
      delta: "",
      reasoningDelta: "Live t1 thought",
    });
    await waitFor(() => expect(ev4.at(-1)?.task?.steps[0]?.reasoning).toBe("Live t1 thought"));

    // t1 finishes and queued t2 starts before GET returns -> projection shows head t2 + t1 in history!
    phase4 = "t2";
    await receive(sock4, journal(6));
    await waitFor(() => expect(ev4.at(-1)?.task?.id).toBe("t2"));
    await receive(sock4, {
      type: "assistant.delta",
      sessionId,
      turnId: "t2",
      stepId: "t2:1",
      attemptId: "att-t2",
      reasoningOffset: 0,
      delta: "",
      reasoningDelta: "Live t2 thought",
    });
    await waitFor(() => expect(ev4.at(-1)?.task?.steps[0]?.reasoning).toBe("Live t2 thought"));

    // Confirm t1's ephemeral live reasoning buffer was pruned when t1 moved to history.
    phase4 = "t1Again";
    const checkT1 = await s4.agent.openConversation("local", sessionId);
    expect(checkT1?.steps[0]?.reasoning).toBeUndefined();
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
    off4();
  }
});

it("retries catch-up for a fast follow-up turn.end not yet in baseline and publishes Host B baseline when prepare() races ahead of reset reload", async () => {
  const { port } = await renderShell();

  // Finding 1 (Round 19 P1): turn-1 (journalSeq: 4, done) is cached. Fast follow-up turn-2 starts and finishes
  // (turn.end seq: 8) during a brief 503. Bounded retry MUST run even though baseline still holds turn-1!
  const host1 = { origin: "http://127.0.0.1:50971", token: "9".repeat(64) };
  const conn1 = async () => host1;
  const turn1Done = {
    id: "turn-1",
    conversationId: sessionId,
    journalSeq: 4,
    title: "Turn 1",
    folderId: "local",
    status: "done",
    outcome: "completed",
    phase: "",
    steps: [{ id: "turn-1:1", label: "Model request", state: "done" }],
    messages: [
      { id: "m1", role: "user", text: "First", createdAt: 1 },
      { id: "m2", role: "assistant", text: "First answer", createdAt: 2 },
    ],
    suggestion: null,
    question: null,
  };
  const turn2Done = {
    ...turn1Done,
    id: "turn-2",
    journalSeq: 8,
    title: "Turn 2",
    messages: [
      { id: "m3", role: "user", text: "Follow up", createdAt: 3 },
      { id: "m4", role: "assistant", text: "Follow-up answer", createdAt: 4 },
    ],
  };
  let phase1: "t1" | "outage" | "t2" = "t1";
  const fetch1 = vi.fn(async () => {
    if (phase1 === "t1") return Response.json(turn1Done);
    if (phase1 === "outage") {
      phase1 = "t2";
      return new Response("transient outage", { status: 503 });
    }
    return Response.json(turn2Done);
  });
  const s1 = createHostSessions(createHostHttp(conn1, fetch1), port.agent);
  const ev1: Array<{ kind: string; task?: { id?: string; messages?: Array<{ text: string }> } }> = [];
  const off1 = s1.agent.subscribe(e => ev1.push(e as never));
  try {
    await s1.agent.openConversation("local", sessionId);
    const d1 = subscribeHostEditorTools({ connection: conn1, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(d1);
    const sock1 = await enter(0);
    await receive(sock1, journal(4));
    await waitFor(() => expect(ev1.at(-1)?.task?.id).toBe("turn-1"));

    phase1 = "outage";
    await receive(sock1, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 8, at: 800, type: "turn.end", payload: { turnId: "turn-2", outcome: "completed" } },
    });
    await waitFor(() => {
      expect(ev1.at(-1)?.task?.id).toBe("turn-2");
      expect(ev1.at(-1)?.task?.messages?.at(-1)?.text).toBe("Follow-up answer");
    }, { timeout: 1_500 });
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
    off1();
  }

  // Finding 2 (Round 19 P2): Subscribers display Host A's working card; Host switches to Host B;
  // prepare() caches Host B's done projection BEFORE the reset reload GET resolves ->
  // subscribers MUST receive Host B's done projection instead of staying stuck on Host A's working card!
  const hostA = { origin: "http://127.0.0.1:50970", token: "a".repeat(64) };
  const hostB = { origin: "http://127.0.0.1:50969", token: "b".repeat(64) };
  let active = hostA;
  const conn2 = async () => active;
  const hostAWorking = {
    ...turn1Done,
    id: "turn-a",
    journalSeq: 3,
    title: "Host A working",
    status: "working",
    outcome: undefined,
    steps: [{ id: "turn-a:1", label: "Model request", state: "active" }],
  };
  const hostBDone = {
    ...turn1Done,
    id: "turn-b",
    journalSeq: 5,
    title: "Host B done",
    status: "done",
    outcome: "completed",
  };
  let releaseReloadGet!: (r: Response) => void;
  let hostBGets = 0;
  const fetch2 = vi.fn((url: URL) => {
    if (url.origin === hostB.origin) {
      hostBGets += 1;
      // Call 1 = prepare()'s GET (returns Host B done immediately);
      // Call 2 = reloadAfterHostChange()'s GET (held open until after prepare() finishes!).
      if (hostBGets === 1) return Promise.resolve(Response.json(hostBDone));
      return new Promise<Response>(resolve => { releaseReloadGet = resolve; });
    }
    return Promise.resolve(Response.json(hostAWorking));
  });
  const s2 = createHostSessions(createHostHttp(conn2, fetch2), port.agent);
  const ev2: Array<{ kind: string; task?: { title?: string; status?: string } }> = [];
  const off2 = s2.agent.subscribe(e => ev2.push(e as never));
  try {
    await s2.agent.openConversation("local", sessionId);
    const d2 = subscribeHostEditorTools({ connection: conn2, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(d2);
    const sockA = await enter(1);
    await receive(sockA, journal(3));
    await waitFor(() => {
      expect(ev2.at(-1)?.task?.title).toBe("Host A working");
      expect(ev2.at(-1)?.task?.status).toBe("working");
    });

    // Switch to Host B and invoke prepare(), which triggers Host reset + reloadAfterHostChange
    // AND resolves its own GET first, caching Host B's done projection before reload returns!
    active = hostB;
    const prepResult = await s2.prepare({ key: "prep-r19", sessionId, folderId: "local", title: "Prep" });
    expect(prepResult.title).toBe("Host B done");
    expect(prepResult.status).toBe("done");
    // Subscribers must ALREADY have received Host B's done card (not stuck on Host A's working card)!
    await waitFor(() => {
      expect(ev2.at(-1)?.task?.title).toBe("Host B done");
      expect(ev2.at(-1)?.task?.status).toBe("done");
    });
    // Settling the slower reload GET afterward must be a clean no-op without duplicating or clearing.
    if (releaseReloadGet) {
      releaseReloadGet(Response.json(hostBDone));
      await act(async () => {});
    }
    expect(ev2.at(-1)?.task?.title).toBe("Host B done");
    expect(ev2.some(e => e.kind === "cleared")).toBe(false);
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
    off2();
  }
});

it("retries projection catch-up after gate.requested 503, blocks unsubscribed Host B POST on Host switch, and preserves binding on transient Host reload exhaustion", async () => {
  const { port } = await renderShell();

  // Finding 1 (Round 20 P1): gate.requested (seq: 5) triggers GET -> 503 -> automatic bounded retry delivers approval gate!
  const host1 = { origin: "http://127.0.0.1:50968", token: "c".repeat(64) };
  const conn1 = async () => host1;
  const workingTask = {
    id: "turn-gate",
    conversationId: sessionId,
    journalSeq: 3,
    title: "Needs approval",
    folderId: "local",
    status: "working",
    phase: "",
    steps: [{ id: "turn-gate:1", label: "Model request", state: "active" }],
    messages: [{ id: "m1", role: "user", text: "Edit file", createdAt: 1 }],
    suggestion: null,
    question: null,
  };
  const gateTask = {
    ...workingTask,
    journalSeq: 5,
    status: "awaiting-review",
    question: { id: "gate-1", kind: "approval", title: "Approve edit?", options: [{ id: "approve", label: "Approve" }] },
  };
  let phase1: "working" | "fail503" | "gate" = "working";
  const fetch1 = vi.fn(async () => {
    if (phase1 === "working") return Response.json(workingTask);
    if (phase1 === "fail503") {
      phase1 = "gate";
      return new Response("busy", { status: 503 });
    }
    return Response.json(gateTask);
  });
  const s1 = createHostSessions(createHostHttp(conn1, fetch1), port.agent);
  const ev1: Array<{ kind: string; task?: { status?: string; question?: { id: string } | null } }> = [];
  const off1 = s1.agent.subscribe(e => ev1.push(e as never));
  try {
    await s1.agent.openConversation("local", sessionId);
    const d1 = subscribeHostEditorTools({ connection: conn1, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(d1);
    const sock1 = await enter(0);
    await receive(sock1, journal(3));
    await waitFor(() => expect(ev1.at(-1)?.task?.status).toBe("working"));

    phase1 = "fail503";
    await receive(sock1, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 5, at: 500, type: "gate.requested", payload: { turnId: "turn-gate", gateId: "gate-1" } },
    });
    await waitFor(() => {
      expect(ev1.at(-1)?.task?.status).toBe("awaiting-review");
      expect(ev1.at(-1)?.task?.question?.id).toBe("gate-1");
    }, { timeout: 1_500 });
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
    off1();
  }

  // Finding 2 (Round 20 P1): Host A is subscribed; before post() dispatches HTTP POST, credentials switch to Host B ->
  // Host B MUST NOT receive POST until Host B's WebSocket subscription is confirmed!
  const hostA = { origin: "http://127.0.0.1:50967", token: "d".repeat(64) };
  const hostB = { origin: "http://127.0.0.1:50966", token: "e".repeat(64) };
  let active2 = hostA;
  const conn2 = async () => active2;
  let hostBSubscribed = false;
  let postReachedHostBBeforeSubscribe = false;
  let hostBPostCount = 0;
  const fetch2 = vi.fn(async (url: URL, init?: RequestInit) => {
    if (init?.method === "POST") {
      if (url.origin === hostB.origin) {
        hostBPostCount += 1;
        if (!hostBSubscribed) postReachedHostBBeforeSubscribe = true;
      }
      return Response.json({ kind: "accepted" });
    }
    return Response.json(workingTask);
  });
  const s2 = createHostSessions(createHostHttp(conn2, fetch2), port.agent);
  try {
    await s2.agent.openConversation("local", sessionId);
    const d2 = subscribeHostEditorTools({ connection: conn2, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(d2);
    const sockA = await enter(1);
    await receive(sockA, journal(3));

    // Switch credentials to Host B right before calling send() (Host A's socket is still open!).
    active2 = hostB;
    const sendPromise = s2.send(sessionId, undefined, {
      text: "Hello Host B",
      mentions: [],
      attachments: [],
      folderId: "local",
      modelId: "default",
      permission: "ask",
      activeFileId: null,
    }, () => true);

    // Wait a tick: Host B must NOT have received any unsubscribed POST, and Host A's socket must be closed.
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(hostBPostCount).toBe(0);
    expect(postReachedHostBBeforeSubscribe).toBe(false);
    expect(sockA.readyState).toBe(3);

    // Now simulate Host B's WebSocket reconnecting and confirming subscription -> send() completes cleanly!
    const d2b = subscribeHostEditorTools({ connection: conn2, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(d2b);
    const sockB = await enter(2);
    hostBSubscribed = true;
    await receive(sockB, journal(3));
    await sendPromise;
    expect(hostBPostCount).toBe(1);
    expect(postReachedHostBBeforeSubscribe).toBe(false);
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
  }

  // Finding 3 (Round 20 P2): Exhausting transient 503s during Host-switch reload clears the retired Host card
  // with `keepBinding: true` (preserving local file session binding so it can recover when Host B comes back)!
  const host3A = { origin: "http://127.0.0.1:50965", token: "f".repeat(64) };
  const host3B = { origin: "http://127.0.0.1:50964", token: "1".repeat(64) };
  let active3 = host3A;
  const conn3 = async () => active3;
  const fetch3 = vi.fn(async (url: URL) => {
    if (url.origin === host3B.origin) {
      if (url.pathname.includes(sessionId)) return new Response("temporarily down", { status: 503 });
      return Response.json(null);
    }
    return Response.json(workingTask);
  });
  const s3 = createHostSessions(createHostHttp(conn3, fetch3), port.agent);
  const ev3: Array<{ kind: string; folderId?: string; conversationId?: string; keepBinding?: boolean }> = [];
  const off3 = s3.agent.subscribe(e => ev3.push(e as never));
  try {
    await s3.agent.openConversation("local", sessionId);
    const d3 = subscribeHostEditorTools({ connection: conn3, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(d3);
    const sock3 = await enter(3);
    await receive(sock3, journal(3));

    active3 = host3B;
    await s3.agent.openConversation("local", "trigger-503-exhaust");
    await waitFor(() => {
      expect(ev3.some(e => e.kind === "cleared" && e.folderId === "local" && e.conversationId === sessionId && e.keepBinding === true)).toBe(true);
    }, { timeout: 3_000 });
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
    off3();
  }
});

it("recovers approval gate after initial openConversation 503 and automatically restores panel via recovery probe when Host B HTTP recovers without new WebSocket events", async () => {
  const { port } = await renderShell();

  // Finding 1 (Round 21 P1): Initial openConversation() fails with 503 before `folders` is ever populated;
  // HTTP then recovers, WebSocket subscribes and receives gate.requested -> panel recovers approval card!
  const host1 = { origin: "http://127.0.0.1:50963", token: "2".repeat(64) };
  const conn1 = async () => host1;
  const gateTask = {
    id: "turn-first-open",
    conversationId: sessionId,
    journalSeq: 5,
    title: "First open approval",
    folderId: "local",
    status: "awaiting-review",
    phase: "",
    steps: [{ id: "turn-first-open:1", label: "Model request", state: "active" }],
    messages: [{ id: "m1", role: "user", text: "Go", createdAt: 1 }],
    suggestion: null,
    question: { id: "gate-first", kind: "approval", title: "Approve?", options: [{ id: "approve", label: "Approve" }] },
  };
  let initialFail = true;
  const fetch1 = vi.fn(async () => {
    if (initialFail) {
      initialFail = false;
      return new Response("cold start", { status: 503 });
    }
    return Response.json(gateTask);
  });
  const s1 = createHostSessions(createHostHttp(conn1, fetch1), port.agent);
  const ev1: Array<{ kind: string; task?: { status?: string; question?: { id: string } | null } }> = [];
  const off1 = s1.agent.subscribe(e => ev1.push(e as never));
  try {
    await expect(s1.agent.openConversation("local", sessionId)).rejects.toThrow("HTTP 503");
    const d1 = subscribeHostEditorTools({ connection: conn1, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(d1);
    const sock1 = await enter(0);
    await receive(sock1, journal(3));
    await receive(sock1, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 5, at: 500, type: "gate.requested", payload: { turnId: "turn-first-open", gateId: "gate-first" } },
    });
    await waitFor(() => {
      expect(ev1.at(-1)?.task?.status).toBe("awaiting-review");
      expect(ev1.at(-1)?.task?.question?.id).toBe("gate-first");
    }, { timeout: 1_500 });
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
    off1();
  }

  // Finding 2 (Round 21 P2): Host switches A -> B; Host B returns 503 until fast retries exhaust and
  // `cleared(keepBinding: true)` is emitted. Host B's WebSocket stays open with NO new journal events;
  // once Host B's HTTP recovers, the low-frequency recovery probe restores the panel automatically!
  const hostA = { origin: "http://127.0.0.1:50962", token: "3".repeat(64) };
  const hostB = { origin: "http://127.0.0.1:50961", token: "4".repeat(64) };
  let active = hostA;
  const conn2 = async () => active;
  let hostBHttpHealthy = false;
  const hostAWorking = { ...gateTask, id: "turn-a", journalSeq: 2, title: "Host A task", status: "working", question: null };
  const hostBRecovered = { ...gateTask, id: "turn-b", journalSeq: 6, title: "Host B recovered", status: "done", outcome: "completed", question: null };
  const fetch2 = vi.fn(async (url: URL) => {
    if (url.origin === hostB.origin) {
      if (url.pathname.includes(sessionId)) {
        if (!hostBHttpHealthy) return new Response("booting", { status: 503 });
        return Response.json(hostBRecovered);
      }
      return Response.json(null);
    }
    return Response.json(hostAWorking);
  });
  const s2 = createHostSessions(createHostHttp(conn2, fetch2), port.agent);
  const ev2: Array<{ kind: string; folderId?: string; conversationId?: string; keepBinding?: boolean; task?: { title?: string; status?: string } }> = [];
  const off2 = s2.agent.subscribe(e => ev2.push(e as never));
  try {
    await s2.agent.openConversation("local", sessionId);
    const dA = subscribeHostEditorTools({ connection: conn2, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(dA);
    const sockA = await enter(1);
    await receive(sockA, journal(2));
    await waitFor(() => expect(ev2.at(-1)?.task?.title).toBe("Host A task"));

    // Switch to Host B while Host B HTTP is returning 503; Host B WebSocket confirms subscription and stays quiet.
    active = hostB;
    await s2.agent.openConversation("local", "trigger-probe");
    const dB = subscribeHostEditorTools({ connection: conn2, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(dB);
    const sockB = await enter(2);
    await receive(sockB, journal(6));

    // Wait for initial fast retries to exhaust and emit `cleared(keepBinding: true)`.
    await waitFor(() => {
      expect(ev2.some(e => e.kind === "cleared" && e.folderId === "local" && e.conversationId === sessionId && e.keepBinding === true)).toBe(true);
    }, { timeout: 3_000 });

    // Now Host B HTTP becomes healthy with ZERO new WebSocket events -> recovery probe restores panel!
    hostBHttpHealthy = true;
    await waitFor(() => {
      expect(ev2.at(-1)?.kind).toBe("task");
      expect(ev2.at(-1)?.task?.title).toBe("Host B recovered");
      expect(ev2.at(-1)?.task?.status).toBe("done");
    }, { timeout: 3_000 });
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
    off2();
  }
});

it("does not mistake a historical openConversation baseline for current folder during Host recovery and retries initial current() 503 automatically", async () => {
  const { port } = await renderShell();
  const baseTask = {
    id: "turn-r22",
    conversationId: "conv-latest",
    journalSeq: 4,
    title: "Latest folder task",
    folderId: "local",
    status: "awaiting-review",
    phase: "",
    steps: [{ id: "turn-r22:1", label: "Model request", state: "active" }],
    messages: [{ id: "m1", role: "user", text: "Go", createdAt: 1 }],
    suggestion: null,
    question: { id: "pending-r22", kind: "approval", title: "Approve?", options: [{ id: "approve", label: "Approve" }] },
  };
  const historicalTask = {
    ...baseTask,
    id: "turn-old",
    conversationId: "conv-old",
    title: "HISTORICAL_OLD",
    status: "done",
    question: null,
  };

  // Finding 1 (Round 22 P1): During Host switch A -> B, folder list returns 503 while a historical
  // openConversation("local", "conv-old") finishes loading on Host B. Folder recovery MUST NOT publish
  // conv-old or stop retrying; once list recovers, it publishes conv-latest!
  const hostA = { origin: "http://127.0.0.1:50960", token: "5".repeat(64) };
  const hostB = { origin: "http://127.0.0.1:50959", token: "6".repeat(64) };
  let active = hostA;
  const conn1 = async () => active;
  let listHealthyOnB = false;
  let hostBListCalls = 0;
  const fetch1 = vi.fn(async (url: URL) => {
    if (url.pathname === "/v1/sessions") {
      if (url.origin === hostB.origin) {
        hostBListCalls += 1;
        if (!listHealthyOnB) return new Response("list unavailable", { status: 503 });
      }
      return Response.json([{ id: "conv-latest", conversationId: "conv-latest", folderId: "local", title: "Latest folder task", status: "awaiting-review" }]);
    }
    if (url.pathname.includes("conv-old")) return Response.json(historicalTask);
    return Response.json(baseTask);
  });
  const s1 = createHostSessions(createHostHttp(conn1, fetch1), port.agent);
  const ev1: Array<{ kind: string; task?: { conversationId?: string; title?: string } }> = [];
  const off1 = s1.agent.subscribe(e => ev1.push(e as never));
  try {
    const initial = await s1.agent.current("local");
    expect(initial?.conversationId).toBe("conv-latest");

    // Switch to Host B by opening a historical conversation while /v1/sessions on Host B returns 503!
    active = hostB;
    const oldOpened = await s1.agent.openConversation("local", "conv-old");
    expect(oldOpened?.conversationId).toBe("conv-old");

    // Wait for first Host B list 503 attempt to fail; conv-old MUST NEVER be published to folder subscribers!
    await waitFor(() => expect(hostBListCalls).toBeGreaterThanOrEqual(1));
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(ev1.some(e => e.task?.conversationId === "conv-old")).toBe(false);

    // Now Host B /v1/sessions recovers -> retry automatically publishes conv-latest!
    listHealthyOnB = true;
    await waitFor(() => {
      expect(ev1.at(-1)?.task?.conversationId).toBe("conv-latest");
      expect(ev1.at(-1)?.task?.title).toBe("Latest folder task");
    }, { timeout: 1_500 });
    expect(ev1.some(e => e.task?.conversationId === "conv-old")).toBe(false);
  } finally {
    off1();
  }

  // Finding 2 (Round 22 P2): Initial agent.current("local") returns 503 while subscribed ->
  // once HTTP recovers, scope-bound retry publishes the pending approval card automatically!
  const hostC = { origin: "http://127.0.0.1:50958", token: "7".repeat(64) };
  const conn2 = async () => hostC;
  let healthyC = false;
  const fetch2 = vi.fn(async (url: URL) => {
    if (!healthyC) return new Response("booting", { status: 503 });
    if (url.pathname === "/v1/sessions") {
      return Response.json([{ id: "conv-latest", conversationId: "conv-latest", folderId: "local", title: "Latest folder task", status: "awaiting-review" }]);
    }
    return Response.json(baseTask);
  });
  const s2 = createHostSessions(createHostHttp(conn2, fetch2), port.agent);
  const ev2: Array<{ kind: string; task?: { question?: { id: string } | null } }> = [];
  const off2 = s2.agent.subscribe(e => ev2.push(e as never));
  try {
    await expect(s2.agent.current("local")).rejects.toThrow("HTTP 503");
    healthyC = true;
    await waitFor(() => {
      expect(ev2.at(-1)?.kind).toBe("task");
      expect(ev2.at(-1)?.task?.question?.id).toBe("pending-r22");
    }, { timeout: 1_500 });
  } finally {
    off2();
  }
});

it("invalidates in-flight folder recovery across newer current()/startConversation() and publishes recovered approval even when already subscribed", async () => {
  const { port } = await renderShell();
  const convA = {
    id: "turn-a",
    conversationId: "conv-a",
    journalSeq: 2,
    title: "Conversation A",
    folderId: "local",
    status: "done",
    outcome: "completed",
    phase: "",
    steps: [{ id: "turn-a:1", label: "Model request", state: "done" }],
    messages: [{ id: "m1", role: "user", text: "A", createdAt: 1 }],
    suggestion: null,
    question: null,
  };
  const convB = {
    ...convA,
    id: "turn-b",
    conversationId: "conv-b",
    journalSeq: 3,
    title: "Conversation B",
  };

  // Finding 2a & 2b (Round 23 P1): Stale in-flight folder recovery for conv-a must NOT overwrite
  // a newer current() returning conv-b OR republish after startConversation() cleared the panel!
  const host1 = { origin: "http://127.0.0.1:50957", token: "8".repeat(64) };
  const conn1 = async () => host1;
  let releaseHeldRecovery1!: (r: Response) => void;
  let releaseHeldRecovery2!: (r: Response) => void;
  let listCalls = 0;
  const fetch1 = vi.fn((url: URL) => {
    if (url.pathname === "/v1/sessions") {
      listCalls += 1;
      // 1st call: initial current() -> 503 (starts recovery timer)
      if (listCalls === 1) return Promise.resolve(new Response("down", { status: 503 }));
      // 2nd call: recovery attempt 1 -> HELD open returning conv-a!
      if (listCalls === 2) return new Promise<Response>(resolve => { releaseHeldRecovery1 = resolve; });
      // 3rd call: newer explicit current() -> immediately returns conv-b!
      if (listCalls === 3) return Promise.resolve(Response.json([{ id: "conv-b", conversationId: "conv-b", folderId: "local", title: "Conversation B", status: "done" }]));
      // 4th call: 2nd initial current() -> 503 (starts recovery timer)
      if (listCalls === 4) return Promise.resolve(new Response("down", { status: 503 }));
      // 5th call: recovery attempt 1 -> HELD open returning conv-a while startConversation() clears panel!
      if (listCalls === 5) return new Promise<Response>(resolve => { releaseHeldRecovery2 = resolve; });
      return Promise.resolve(Response.json([]));
    }
    if (url.pathname.includes("conv-b")) return Promise.resolve(Response.json(convB));
    return Promise.resolve(Response.json(convA));
  });
  const s1 = createHostSessions(createHostHttp(conn1, fetch1), port.agent);
  const ev1: Array<{ kind: string; task?: { conversationId?: string } }> = [];
  const off1 = s1.agent.subscribe(e => ev1.push(e as never));
  try {
    await expect(s1.agent.current("local")).rejects.toThrow("HTTP 503");
    await waitFor(() => expect(releaseHeldRecovery1).toBeTypeOf("function"), { timeout: 1_500 });

    // Newer explicit current() resolves to conv-b BEFORE held recovery for conv-a returns!
    const newer = await s1.agent.current("local");
    expect(newer?.conversationId).toBe("conv-b");

    // Release stale recovery for conv-a -> MUST NOT publish conv-a!
    releaseHeldRecovery1(Response.json([{ id: "conv-a", conversationId: "conv-a", folderId: "local", title: "Conversation A", status: "done" }]));
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(ev1.some(e => e.task?.conversationId === "conv-a")).toBe(false);

    // Now test startConversation("local") invalidating an in-flight recovery for conv-a!
    await expect(s1.agent.current("local")).rejects.toThrow("HTTP 503");
    await waitFor(() => expect(releaseHeldRecovery2).toBeTypeOf("function"), { timeout: 1_500 });
    await s1.agent.startConversation("local");
    const countAfterClear = ev1.length;
    releaseHeldRecovery2(Response.json([{ id: "conv-a", conversationId: "conv-a", folderId: "local", title: "Conversation A", status: "done" }]));
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(ev1.length).toBe(countAfterClear);
    expect(ev1.some(e => e.task?.conversationId === "conv-a")).toBe(false);
  } finally {
    off1();
  }

  // Finding 3 (Round 23 P1): Initial current() fails 503 AND WebSocket replay refresh fails 503 while
  // WebSocket stays subscribed -> background folder recovery fetches pending approval and MUST notify
  // subscribers (not silently deduplicate by marking delivered before emit)!
  const host2 = { origin: "http://127.0.0.1:50956", token: "9".repeat(64) };
  const conn2 = async () => host2;
  const pendingApproval = {
    ...convA,
    id: "turn-gate-r23",
    conversationId: sessionId,
    journalSeq: 5,
    status: "awaiting-review",
    outcome: undefined,
    question: { id: "gate-r23", kind: "approval", title: "Approve?", options: [{ id: "approve", label: "Approve" }] },
  };
  let healthy2 = false;
  const fetch2 = vi.fn(async (url: URL) => {
    if (!healthy2) return new Response("booting", { status: 503 });
    if (url.pathname === "/v1/sessions") {
      return Response.json([{ id: sessionId, conversationId: sessionId, folderId: "local", title: "Gate", status: "awaiting-review" }]);
    }
    return Response.json(pendingApproval);
  });
  const s2 = createHostSessions(createHostHttp(conn2, fetch2), port.agent);
  const ev2: Array<{ kind: string; task?: { status?: string; question?: { id: string } | null } }> = [];
  const off2 = s2.agent.subscribe(e => ev2.push(e as never));
  try {
    await expect(s2.agent.current("local")).rejects.toThrow("HTTP 503");
    await expect(s2.agent.openConversation("local", sessionId)).rejects.toThrow("HTTP 503");
    const d2 = subscribeHostEditorTools({ connection: conn2, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(d2);
    const sock2 = await enter(0);
    // WebSocket confirms subscription while HTTP is still 503 -> isSubscribed(sessionId) is TRUE!
    await receive(sock2, journal(5));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(ev2.length).toBe(0);

    // HTTP recovers -> folder recovery fetches pending approval and MUST deliver it to subscribers!
    healthy2 = true;
    await waitFor(() => {
      expect(ev2.at(-1)?.kind).toBe("task");
      expect(ev2.at(-1)?.task?.status).toBe("awaiting-review");
      expect(ev2.at(-1)?.task?.question?.id).toBe("gate-r23");
    }, { timeout: 1_500 });
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
    off2();
  }
});

it("orders current() against Host-switch recovery by readSeq, awaits superseding concurrent current() calls, and keeps retrying when a newer current() fails with 503 after an older cache", async () => {
  const { port } = await renderShell();
  const convOld = {
    id: "turn-old-r24",
    conversationId: "conv-old-r24",
    journalSeq: 2,
    title: "Older conversation",
    folderId: "local",
    status: "done",
    outcome: "completed",
    phase: "",
    steps: [{ id: "turn-old-r24:1", label: "Model request", state: "done" }],
    messages: [{ id: "m1", role: "user", text: "Old", createdAt: 1 }],
    suggestion: null,
    question: null,
  };
  const convNew = {
    ...convOld,
    id: "turn-new-r24",
    conversationId: "conv-new-r24",
    journalSeq: 5,
    title: "Newer conversation",
  };

  // Finding 1 (Round 24 P1): current() discovers Host B, its list response (conv-old) is held open while
  // onHostReset's recovery finishes FIRST with conv-new -> current() returns conv-new (never overwrites with conv-old)!
  const hostA = { origin: "http://127.0.0.1:50955", token: "a".repeat(64) };
  const hostB = { origin: "http://127.0.0.1:50954", token: "b".repeat(64) };
  let active1 = hostA;
  const conn1 = async () => active1;
  let releaseHeldCurrentB!: (r: Response) => void;
  let hostBListCalls = 0;
  const fetch1 = vi.fn((url: URL) => {
    if (url.pathname === "/v1/sessions") {
      if (url.origin === hostB.origin) {
        hostBListCalls += 1;
        // 1st Host B list = current() (held open returning older conv-old);
        // 2nd Host B list = onHostReset recovery (resolves first with newer conv-new)!
        if (hostBListCalls === 1) return new Promise<Response>(resolve => { releaseHeldCurrentB = resolve; });
        return Promise.resolve(Response.json([{ id: "conv-new-r24", conversationId: "conv-new-r24", folderId: "local", title: "Newer conversation", status: "done" }]));
      }
      return Promise.resolve(Response.json([{ id: "conv-old-r24", conversationId: "conv-old-r24", folderId: "local", title: "Older conversation", status: "done" }]));
    }
    if (url.pathname.includes("conv-new-r24")) return Promise.resolve(Response.json(convNew));
    return Promise.resolve(Response.json(convOld));
  });
  const s1 = createHostSessions(createHostHttp(conn1, fetch1), port.agent);
  const ev1: Array<{ kind: string; task?: { conversationId?: string } }> = [];
  const off1 = s1.agent.subscribe(e => ev1.push(e as never));
  try {
    expect((await s1.agent.current("local"))?.conversationId).toBe("conv-old-r24");

    // Switch to Host B and invoke current() (which discovers Host B & triggers recovery).
    active1 = hostB;
    const heldCurrentPromise = s1.agent.current("local");
    await waitFor(() => expect(releaseHeldCurrentB).toBeTypeOf("function"));
    // Recovery finishes first and publishes conv-new!
    await waitFor(() => expect(ev1.at(-1)?.task?.conversationId).toBe("conv-new-r24"));
    // Now release the slower held current() response carrying older conv-old -> MUST return conv-new!
    releaseHeldCurrentB(Response.json([{ id: "conv-old-r24", conversationId: "conv-old-r24", folderId: "local", title: "Older conversation", status: "done" }]));
    const currentResult = await heldCurrentPromise;
    expect(currentResult?.conversationId).toBe("conv-new-r24");
  } finally {
    off1();
  }

  // Finding 2 (Round 24 P1): Concurrent current() calls on an uncached folder where the 1st resolves BEFORE
  // the 2nd -> 1st awaits the winning 2nd call so BOTH callers receive conv-new (neither gets null)!
  const hostC = { origin: "http://127.0.0.1:50953", token: "c".repeat(64) };
  const conn2 = async () => hostC;
  let releaseFirst!: (r: Response) => void;
  let releaseSecond!: (r: Response) => void;
  let concurrentCalls = 0;
  const fetch2 = vi.fn((url: URL) => {
    if (url.pathname === "/v1/sessions") {
      concurrentCalls += 1;
      if (concurrentCalls === 1) return new Promise<Response>(resolve => { releaseFirst = resolve; });
      return new Promise<Response>(resolve => { releaseSecond = resolve; });
    }
    return Promise.resolve(Response.json(convNew));
  });
  const s2 = createHostSessions(createHostHttp(conn2, fetch2), port.agent);
  const p1 = s2.agent.current("local");
  await waitFor(() => expect(releaseFirst).toBeTypeOf("function"));
  const p2 = s2.agent.current("local");
  await waitFor(() => expect(releaseSecond).toBeTypeOf("function"));
  // 1st call resolves first (while 2nd is still in flight!).
  releaseFirst(Response.json([{ id: "conv-new-r24", conversationId: "conv-new-r24", folderId: "local", title: "Newer conversation", status: "done" }]));
  await new Promise(resolve => setTimeout(resolve, 20));
  releaseSecond(Response.json([{ id: "conv-new-r24", conversationId: "conv-new-r24", folderId: "local", title: "Newer conversation", status: "done" }]));
  const [r1, r2] = await Promise.all([p1, p2]);
  expect(r1?.conversationId).toBe("conv-new-r24");
  expect(r2?.conversationId).toBe("conv-new-r24");

  // Finding 3 (Round 24 P2): After caching conv-old on epoch 1, a newer current() (epoch 2) AND its 1st retry
  // both return 503, then Host returns conv-new on retry 2 -> recovery MUST NOT stop on cached conv-old!
  const hostD = { origin: "http://127.0.0.1:50952", token: "d".repeat(64) };
  const conn3 = async () => hostD;
  let dListCalls = 0;
  const fetch3 = vi.fn(async (url: URL) => {
    if (url.pathname === "/v1/sessions") {
      dListCalls += 1;
      if (dListCalls === 1) {
        return Response.json([{ id: "conv-old-r24", conversationId: "conv-old-r24", folderId: "local", title: "Older conversation", status: "done" }]);
      }
      if (dListCalls <= 3) return new Response("still unhealthy", { status: 503 });
      return Response.json([{ id: "conv-new-r24", conversationId: "conv-new-r24", folderId: "local", title: "Newer conversation", status: "done" }]);
    }
    if (url.pathname.includes("conv-new-r24")) return Response.json(convNew);
    return Response.json(convOld);
  });
  const s3 = createHostSessions(createHostHttp(conn3, fetch3), port.agent);
  const ev3: Array<{ kind: string; task?: { conversationId?: string } }> = [];
  const off3 = s3.agent.subscribe(e => ev3.push(e as never));
  try {
    expect((await s3.agent.current("local"))?.conversationId).toBe("conv-old-r24");
    await expect(s3.agent.current("local")).rejects.toThrow("HTTP 503");
    await waitFor(() => {
      expect(ev3.at(-1)?.task?.conversationId).toBe("conv-new-r24");
    }, { timeout: 2_000 });
  } finally {
    off3();
  }
});

it("pins background folder recovery to its starting Host generation across A->B->C switches and unblocks slow superseded current() calls immediately", async () => {
  const { port } = await renderShell();
  const taskA = {
    id: "turn-a-r25",
    conversationId: "conv-a-r25",
    journalSeq: 2,
    title: "Host A task",
    folderId: "local",
    status: "done",
    outcome: "completed",
    phase: "",
    steps: [{ id: "turn-a-r25:1", label: "Model request", state: "done" }],
    messages: [{ id: "m1", role: "user", text: "A", createdAt: 1 }],
    suggestion: null,
    question: null,
  };
  const taskC = {
    ...taskA,
    id: "turn-c-r25",
    conversationId: "conv-c-r25",
    journalSeq: 4,
    title: "Host C task",
  };

  // Finding 1 (Round 25 P1): A -> B (B recovery held) -> C (C recovery held until AFTER B's held response releases):
  // B's recovery MUST NOT retry against Host C or poison Host C's readSeq; Host C's recovery MUST publish taskC!
  const hostA = { origin: "http://127.0.0.1:50951", token: "e".repeat(64) };
  const hostB = { origin: "http://127.0.0.1:50950", token: "f".repeat(64) };
  const hostC = { origin: "http://127.0.0.1:50949", token: "1".repeat(64) };
  let active = hostA;
  const conn1 = async () => active;
  let releaseBRecovery!: (r: Response) => void;
  let releaseCRecovery!: (r: Response) => void;
  let hostCListCalls = 0;
  const fetch1 = vi.fn((url: URL) => {
    if (url.pathname === "/v1/sessions") {
      if (url.origin === hostB.origin) return new Promise<Response>(resolve => { releaseBRecovery = resolve; });
      if (url.origin === hostC.origin) {
        hostCListCalls += 1;
        return new Promise<Response>(resolve => { releaseCRecovery = resolve; });
      }
      return Promise.resolve(Response.json([{ id: "conv-a-r25", conversationId: "conv-a-r25", folderId: "local", title: "Host A task", status: "done" }]));
    }
    if (url.pathname.includes("conv-c-r25")) return Promise.resolve(Response.json(taskC));
    if (url.pathname.includes("conv-a-r25")) return Promise.resolve(Response.json(taskA));
    return Promise.resolve(Response.json(null));
  });
  const s1 = createHostSessions(createHostHttp(conn1, fetch1), port.agent);
  const ev1: Array<{ kind: string; task?: { conversationId?: string; title?: string } }> = [];
  const off1 = s1.agent.subscribe(e => ev1.push(e as never));
  try {
    expect((await s1.agent.current("local"))?.conversationId).toBe("conv-a-r25");

    // A -> B: trigger Host B via unrelated conversation so B's folder recovery starts and is held.
    active = hostB;
    await s1.agent.openConversation("local", "trigger-b-r25");
    await waitFor(() => expect(releaseBRecovery).toBeTypeOf("function"));

    // B -> C while B's recovery is held: C's folder recovery starts and is held.
    active = hostC;
    await s1.agent.openConversation("local", "trigger-c-r25");
    await waitFor(() => expect(releaseCRecovery).toBeTypeOf("function"));

    // Release B's held response FIRST (while C's recovery is still in flight!).
    // B's recovery MUST exit as stale without issuing a retry against Host C!
    releaseBRecovery(Response.json([{ id: "conv-b-stale", conversationId: "conv-b-stale", folderId: "local", title: "Stale B", status: "done" }]));
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(hostCListCalls).toBe(1);

    // Now release C's recovery -> Host C's task MUST be published to subscribers!
    releaseCRecovery(Response.json([{ id: "conv-c-r25", conversationId: "conv-c-r25", folderId: "local", title: "Host C task", status: "done" }]));
    await waitFor(() => {
      expect(ev1.at(-1)?.task?.conversationId).toBe("conv-c-r25");
      expect(ev1.at(-1)?.task?.title).toBe("Host C task");
    });
  } finally {
    off1();
  }

  // Finding 2 (Round 25 P2): Concurrent current() calls where the 1st call's HTTP stays blocked FOREVER
  // while the 2nd call resolves immediately -> BOTH callers resolve immediately without waiting for the 1st!
  const hostD = { origin: "http://127.0.0.1:50948", token: "2".repeat(64) };
  const conn2 = async () => hostD;
  let dCalls = 0;
  const fetch2 = vi.fn((url: URL) => {
    if (url.pathname === "/v1/sessions") {
      dCalls += 1;
      // 1st call hangs forever (never resolves)!
      if (dCalls === 1) return new Promise<Response>(() => {});
      return Promise.resolve(Response.json([{ id: "conv-c-r25", conversationId: "conv-c-r25", folderId: "local", title: "Host C task", status: "done" }]));
    }
    return Promise.resolve(Response.json(taskC));
  });
  const s2 = createHostSessions(createHostHttp(conn2, fetch2), port.agent);
  const hungFirst = s2.agent.current("local");
  await waitFor(() => expect(dCalls).toBe(1));
  const fastSecond = s2.agent.current("local");
  const [r1, r2] = await Promise.all([hungFirst, fastSecond]);
  expect(r1?.conversationId).toBe("conv-c-r25");
  expect(r2?.conversationId).toBe("conv-c-r25");

  // Finding 1 (Round 26 P1): Foreground current() starts on Host A (retired), retries on Host B (held open),
  // meanwhile Host C's background recovery publishes Host C's task; when Host B's foreground response arrives
  // and exhausts both attempts, current() MUST return Host C's confirmed task (NOT null)!
  const hostE = { origin: "http://127.0.0.1:50947", token: "3".repeat(64) };
  const hostF = { origin: "http://127.0.0.1:50946", token: "4".repeat(64) };
  const hostG = { origin: "http://127.0.0.1:50945", token: "5".repeat(64) };
  let active3 = hostE;
  const conn3 = async () => active3;
  let releaseForegroundA!: (r: Response) => void;
  const hostFResolvers: Array<(r: Response) => void> = [];
  const fetch3 = vi.fn((url: URL) => {
    if (url.pathname === "/v1/sessions") {
      if (url.origin === hostE.origin) return new Promise<Response>(resolve => { releaseForegroundA = resolve; });
      if (url.origin === hostF.origin) return new Promise<Response>(resolve => { hostFResolvers.push(resolve); });
      return Promise.resolve(Response.json([{ id: "conv-c-r25", conversationId: "conv-c-r25", folderId: "local", title: "Host C task", status: "done" }]));
    }
    if (url.pathname.includes("conv-c-r25")) return Promise.resolve(Response.json(taskC));
    return Promise.resolve(Response.json(null));
  });
  const s3 = createHostSessions(createHostHttp(conn3, fetch3), port.agent);
  // Establish Host E as the active Host before subscribing so fgCurrent is the sole Host E list request.
  await s3.agent.openConversation("local", "seed-e-r26");
  const ev3: Array<{ kind: string; task?: { conversationId?: string } }> = [];
  const off3 = s3.agent.subscribe(e => ev3.push(e as never));
  try {
    // Attempt 0 of foreground current() starts on Host E (held).
    const fgCurrent = s3.agent.current("local");
    await waitFor(() => expect(releaseForegroundA).toBeTypeOf("function"));

    // Switch to Host F and release Host E -> both background recovery and foreground attempt 1 hit Host F (held).
    active3 = hostF;
    await s3.agent.openConversation("local", "trigger-f-r26");
    releaseForegroundA(Response.json([]));
    await waitFor(() => expect(hostFResolvers.length).toBe(2));

    // Switch to Host G -> Host G's background recovery publishes taskC!
    active3 = hostG;
    await s3.agent.openConversation("local", "trigger-g-r26");
    await waitFor(() => expect(ev3.at(-1)?.task?.conversationId).toBe("conv-c-r25"));

    // Now release Host F's held responses (including foreground attempt 1) -> exhausts attempts,
    // MUST return Host G's confirmed taskC (not null)!
    for (const resolve of hostFResolvers) resolve(Response.json([]));
    const fgResult = await fgCurrent;
    expect(fgResult?.conversationId).toBe("conv-c-r25");
  } finally {
    off3();
  }

  // Finding 1 (Round 27 P2): Parallel image generation where newer run (img-2) is already done and
  // older last-running run (img-1) fails while projection GET is held -> MUST transition overall
  // status from "writing" to "done" with runs ["failed", "done"] while preserving img-2's "completed" outcome!
  const hostImg = { origin: "http://127.0.0.1:50944", token: "6".repeat(64) };
  const connImg = async () => hostImg;
  const parallelImgWriting = {
    id: "img-2",
    conversationId: sessionId,
    journalSeq: 4,
    title: "Parallel images",
    folderId: "local",
    documentType: "img",
    status: "writing",
    phase: "",
    steps: [{ id: "img-2:1", label: "Generate", state: "done" }],
    messages: [{ id: "m1", role: "user", text: "Draw", createdAt: 1 }],
    suggestion: null,
    question: null,
    image: {
      runs: [
        { taskId: "img-1", prompt: "v1", status: "running" },
        { taskId: "img-2", prompt: "v2", status: "done" },
      ],
    },
  };
  let holdImgGet = false;
  const fetchImg = vi.fn(() => {
    if (holdImgGet) return new Promise<Response>(() => {});
    return Promise.resolve(Response.json(parallelImgWriting));
  });
  const sImg = createHostSessions(createHostHttp(connImg, fetchImg), port.agent);
  const evImg: Array<{ kind: string; task?: { status?: string; outcome?: string; image?: { runs: Array<{ status: string }> } } }> = [];
  const offImg = sImg.agent.subscribe(e => evImg.push(e as never));
  try {
    await sImg.agent.openConversation("local", sessionId);
    const dImg = subscribeHostEditorTools({ connection: connImg, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(dImg);
    const sockImg = await enter(0);
    await receive(sockImg, journal(4));
    await waitFor(() => expect(evImg.at(-1)?.task?.status).toBe("writing"));

    // Hold follow-up GET and emit turn.end(failed) for the older last-running image (img-1)!
    holdImgGet = true;
    await receive(sockImg, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 5, at: 500, type: "turn.end", payload: { turnId: "img-1", outcome: "failed" } },
    });
    await waitFor(() => {
      const latest = evImg.at(-1)?.task;
      expect(latest?.status).toBe("done");
      expect(latest?.outcome).toBe("completed");
      expect(latest?.image?.runs.map(r => r.status)).toEqual(["failed", "done"]);
    });
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
    offImg();
  }

  // Finding 1 (Round 28 P1): Direct openConversation() winning a race against gate.requested's refresh()
  // MUST NOT mark `delivered` without notifying subscribers — existing subscribers MUST still receive
  // the approval prompt when refresh() completes (both on HTTP 200 and on transient 503)!
  const hostGate = { origin: "http://127.0.0.1:50943", token: "7".repeat(64) };
  const connGate = async () => hostGate;
  const workingGate = {
    id: "turn-r28",
    conversationId: sessionId,
    journalSeq: 3,
    title: "Working",
    folderId: "local",
    status: "working",
    phase: "",
    steps: [{ id: "turn-r28:1", label: "Model request", state: "active" }],
    messages: [{ id: "m1", role: "user", text: "Edit", createdAt: 1 }],
    suggestion: null,
    question: null,
  };
  const approvalGate = {
    ...workingGate,
    journalSeq: 5,
    status: "awaiting-review",
    question: { id: "gate-r28", kind: "approval", title: "Approve?", options: [{ id: "approve", label: "Approve" }] },
  };
  let releaseRefreshGate!: (r: Response) => void;
  let gatePhase: "working" | "holdRefresh" | "gate200" = "working";
  const fetchGate = vi.fn(() => {
    if (gatePhase === "working") return Promise.resolve(Response.json(workingGate));
    if (gatePhase === "holdRefresh") {
      gatePhase = "gate200";
      return new Promise<Response>(resolve => { releaseRefreshGate = resolve; });
    }
    return Promise.resolve(Response.json(approvalGate));
  });
  const sGate = createHostSessions(createHostHttp(connGate, fetchGate), port.agent);
  const evGate: Array<{ kind: string; task?: { status?: string; question?: { id: string } | null } }> = [];
  const offGate = sGate.agent.subscribe(e => evGate.push(e as never));
  try {
    await sGate.agent.openConversation("local", sessionId);
    const dGate = subscribeHostEditorTools({ connection: connGate, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(dGate);
    const sockGate = await enter(1);
    await receive(sockGate, journal(3));
    await waitFor(() => expect(evGate.at(-1)?.task?.status).toBe("working"));

    // WebSocket delivers gate.requested (seq 5) -> refresh GET is held open while direct openConversation wins!
    gatePhase = "holdRefresh";
    await receive(sockGate, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 5, at: 500, type: "gate.requested", payload: { turnId: "turn-r28", gateId: "gate-r28" } },
    });
    await waitFor(() => expect(releaseRefreshGate).toBeTypeOf("function"));

    // Direct caller wins the race and receives the approval prompt first.
    const directOpened = await sGate.agent.openConversation("local", sessionId);
    expect(directOpened?.status).toBe("awaiting-review");
    expect(directOpened?.question?.id).toBe("gate-r28");

    // Finding 1 (Round 29 P1): Subscribers MUST ALREADY have received the approval prompt immediately
    // even while the older refresh GET is STILL stalled/unreleased!
    expect(evGate.at(-1)?.task?.status).toBe("awaiting-review");
    expect(evGate.at(-1)?.task?.question?.id).toBe("gate-r28");

    // Releasing the held refresh GET afterward is a clean no-op without regressing.
    releaseRefreshGate(Response.json(approvalGate));
    await act(async () => {});
    expect(evGate.at(-1)?.task?.status).toBe("awaiting-review");
    expect(evGate.at(-1)?.task?.question?.id).toBe("gate-r28");
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
    offGate();
  }

  // Finding 2 (Round 29 P1): A 503 response from a disconnected socket's in-flight refresh GET
  // MUST NOT re-emit the old cached task after startConversation() cleared the panel!
  const hostDisc = { origin: "http://127.0.0.1:50942", token: "8".repeat(64) };
  const connDisc = async () => hostDisc;
  let releaseDiscRefresh!: (r: Response) => void;
  let discCalls = 0;
  const fetchDisc = vi.fn(() => {
    discCalls += 1;
    if (discCalls === 1) return Promise.resolve(Response.json(workingGate));
    return new Promise<Response>(resolve => { releaseDiscRefresh = resolve; });
  });
  const sDisc = createHostSessions(createHostHttp(connDisc, fetchDisc), port.agent);
  const evDisc: Array<{ kind: string; task?: { status?: string } }> = [];
  const offDisc = sDisc.agent.subscribe(e => evDisc.push(e as never));
  try {
    await sDisc.agent.openConversation("local", sessionId);
    const dDisc = subscribeHostEditorTools({ connection: connDisc, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(dDisc);
    const sockDisc = await enter(2);
    await receive(sockDisc, journal(3));
    await waitFor(() => expect(releaseDiscRefresh).toBeTypeOf("function"));

    // Disconnect socket and clear the folder panel via startConversation().
    sockDisc.close();
    await sDisc.agent.startConversation("local");
    expect(evDisc.at(-1)?.kind).toBe("cleared");
    const countAfterClear = evDisc.length;

    // Now the old disconnected socket's refresh GET fails with 503 -> MUST NOT re-broadcast workingGate!
    releaseDiscRefresh(new Response("stale 503", { status: 503 }));
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(evDisc.length).toBe(countAfterClear);
    expect(evDisc.at(-1)?.kind).toBe("cleared");
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
    offDisc();
  }

  // Finding 3 (Round 29 P2): Retired Host A openConversation() returning Host B's live reasoning overlay
  // registers `directOverlaid` so disconnecting Host B BEFORE the 40ms flush still emits clean cleanup!
  const hostOld = { origin: "http://127.0.0.1:50941", token: "9".repeat(64) };
  const hostNew = { origin: "http://127.0.0.1:50940", token: "a".repeat(64) };
  let activeOv = hostOld;
  const connOv = async () => activeOv;
  let releaseOldOpen!: (r: Response) => void;
  const fetchOv = vi.fn((url: URL) => {
    if (url.origin === hostOld.origin) return new Promise<Response>(resolve => { releaseOldOpen = resolve; });
    return Promise.resolve(Response.json(workingGate));
  });
  const sOv = createHostSessions(createHostHttp(connOv, fetchOv), port.agent);
  const evOv: Array<{ kind: string; task?: { steps: Array<{ reasoning?: string }> } }> = [];
  const offOv = sOv.agent.subscribe(e => evOv.push(e as never));
  try {
    const retiredOpen = sOv.agent.openConversation("local", sessionId);
    await waitFor(() => expect(releaseOldOpen).toBeTypeOf("function"));

    activeOv = hostNew;
    const dOv = subscribeHostEditorTools({ connection: connOv, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(dOv);
    const sockNew = await enter(3);
    await receive(sockNew, journal(3));
    await waitFor(() => expect(evOv.length).toBeGreaterThanOrEqual(1));

    // Send live reasoning delta and immediately resolve retired Host A open BEFORE the 40ms timer fires!
    await receive(sockNew, {
      type: "assistant.delta",
      sessionId,
      turnId: "turn-r28",
      stepId: "turn-r28:1",
      attemptId: "att-ov",
      reasoningOffset: 0,
      delta: "",
      reasoningDelta: "Ephemeral B thought",
    });
    releaseOldOpen(Response.json(null));
    const directFallback = await retiredOpen;
    expect(directFallback?.steps[0]?.reasoning).toBe("Ephemeral B thought");

    // Disconnect Host B BEFORE the 40ms flush -> must emit clean cleanup stripping ephemeral thought!
    const countBeforeDisconnect = evOv.length;
    sockNew.close();
    await waitFor(() => {
      expect(evOv.length).toBeGreaterThan(countBeforeDisconnect);
      expect(evOv.at(-1)?.task?.steps[0]?.reasoning).toBeUndefined();
    });
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
    offOv();
  }
});

it("supersedes a stalled refresh GET when a newer gate.requested arrives and forces clean emit on turn.intervene after direct-only overlay", async () => {
  const { port } = await renderShell();
  const workingTask = {
    id: "turn-r30",
    conversationId: sessionId,
    journalSeq: 3,
    title: "Working",
    folderId: "local",
    status: "working",
    phase: "",
    steps: [{ id: "turn-r30:1", label: "Model request", state: "active" }],
    messages: [{ id: "m1", role: "user", text: "Go", createdAt: 1 }],
    suggestion: null,
    question: null,
  };
  const approvalTask = {
    ...workingTask,
    journalSeq: 5,
    status: "awaiting-review",
    question: { id: "gate-r30", kind: "approval", title: "Approve?", options: [{ id: "approve", label: "Approve" }] },
  };

  // Finding 1 (Round 30 P1): Older refresh GET hangs forever; later gate.requested sets rerun ->
  // supersede timer fires and issues a fresh GET that delivers the approval prompt automatically!
  const host1 = { origin: "http://127.0.0.1:50939", token: "b".repeat(64) };
  const conn1 = async () => host1;
  let calls1 = 0;
  const fetch1 = vi.fn(() => {
    calls1 += 1;
    if (calls1 <= 2) return Promise.resolve(Response.json(workingTask)); // openConversation + initial subscribe
    if (calls1 === 3) return new Promise<Response>(() => {}); // older event's GET hangs forever!
    return Promise.resolve(Response.json(approvalTask)); // superseded fresh GET returns approval!
  });
  const s1 = createHostSessions(createHostHttp(conn1, fetch1), port.agent);
  const ev1: Array<{ kind: string; task?: { status?: string; question?: { id: string } | null } }> = [];
  const off1 = s1.agent.subscribe(e => ev1.push(e as never));
  try {
    await s1.agent.openConversation("local", sessionId);
    const d1 = subscribeHostEditorTools({ connection: conn1, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(d1);
    const sock1 = await enter(0);
    await receive(sock1, journal(3));
    await waitFor(() => expect(ev1.at(-1)?.task?.status).toBe("working"));

    // Event seq 4 starts a stalled GET; then seq 5 (gate.requested) arrives -> supersede timer recovers automatically!
    await receive(sock1, journal(4));
    await receive(sock1, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 5, at: 500, type: "gate.requested", payload: { turnId: "turn-r30", gateId: "gate-r30" } },
    });
    await waitFor(() => {
      expect(ev1.at(-1)?.task?.status).toBe("awaiting-review");
      expect(ev1.at(-1)?.task?.question?.id).toBe("gate-r30");
    }, { timeout: 1_500 });
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
    off1();
  }

  // Finding 2 (Round 30 P2): Direct-read fallback returns live reasoning BEFORE 40ms flush ->
  // turn.intervene clears buffer and MUST force one clean broadcast (bypassing dedup) to strip pre-steer thought!
  const hostA = { origin: "http://127.0.0.1:50938", token: "c".repeat(64) };
  const hostB = { origin: "http://127.0.0.1:50937", token: "d".repeat(64) };
  let active2 = hostA;
  const conn2 = async () => active2;
  let releaseOldOpen!: (r: Response) => void;
  const fetch2 = vi.fn((url: URL) => {
    if (url.origin === hostA.origin) return new Promise<Response>(resolve => { releaseOldOpen = resolve; });
    return Promise.resolve(Response.json(workingTask));
  });
  const s2 = createHostSessions(createHostHttp(conn2, fetch2), port.agent);
  const ev2: Array<{ kind: string; task?: { steps: Array<{ reasoning?: string }> } }> = [];
  const off2 = s2.agent.subscribe(e => ev2.push(e as never));
  try {
    const retiredOpen = s2.agent.openConversation("local", sessionId);
    await waitFor(() => expect(releaseOldOpen).toBeTypeOf("function"));

    active2 = hostB;
    const d2 = subscribeHostEditorTools({ connection: conn2, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(d2);
    const sockB = await enter(1);
    await receive(sockB, journal(3));
    await waitFor(() => expect(ev2.length).toBeGreaterThanOrEqual(1));

    await receive(sockB, {
      type: "assistant.delta",
      sessionId,
      turnId: "turn-r30",
      stepId: "turn-r30:1",
      attemptId: "att-steer",
      reasoningOffset: 0,
      delta: "",
      reasoningDelta: "Pre-steer thought",
    });
    releaseOldOpen(Response.json(null));
    const direct = await retiredOpen;
    expect(direct?.steps[0]?.reasoning).toBe("Pre-steer thought");

    // turn.intervene arrives BEFORE 40ms flush -> MUST emit a clean event stripping pre-steer thought!
    const countBeforeIntervene = ev2.length;
    await receive(sockB, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 4, at: 400, type: "turn.intervene", payload: { turnId: "turn-r30" } },
    });
    await waitFor(() => {
      expect(ev2.length).toBeGreaterThan(countBeforeIntervene);
      expect(ev2.at(-1)?.task?.steps[0]?.reasoning).toBeUndefined();
    });
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
    off2();
  }

  // Finding 1 (Round 31 P1): gate.requested ITSELF starts a stalled GET (no subsequent events!) ->
  // per-request deadline triggers catch-up retry and delivers the approval prompt automatically!
  const host3 = { origin: "http://127.0.0.1:50936", token: "e".repeat(64) };
  const conn3 = async () => host3;
  let calls3 = 0;
  const fetch3 = vi.fn(() => {
    calls3 += 1;
    if (calls3 <= 2) return Promise.resolve(Response.json(workingTask)); // openConversation + initial subscribe
    if (calls3 === 3) return new Promise<Response>(() => {}); // gate.requested's OWN GET hangs forever!
    return Promise.resolve(Response.json(approvalTask)); // retry after deadline succeeds!
  });
  const s3 = createHostSessions(createHostHttp(conn3, fetch3), port.agent);
  const ev3: Array<{ kind: string; task?: { status?: string; question?: { id: string } | null } }> = [];
  const off3 = s3.agent.subscribe(e => ev3.push(e as never));
  try {
    await s3.agent.openConversation("local", sessionId);
    const d3 = subscribeHostEditorTools({ connection: conn3, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(d3);
    const sock3 = await enter(2);
    await receive(sock3, journal(3));
    await waitFor(() => expect(ev3.at(-1)?.task?.status).toBe("working"));

    // Only gate.requested arrives (no further events) and its own GET hangs -> deadline + retry delivers approval!
    await receive(sock3, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 5, at: 500, type: "gate.requested", payload: { turnId: "turn-r30", gateId: "gate-r30" } },
    });
    await waitFor(() => {
      expect(ev3.at(-1)?.task?.status).toBe("awaiting-review");
      expect(ev3.at(-1)?.task?.question?.id).toBe("gate-r30");
    }, { timeout: 2_500 });
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
    off3();
  }

  // Finding 2 (Round 31 P2): Bursty journal events every 90ms while projection GETs take 380ms each ->
  // responses are NOT discarded by premature supersession; UI advances smoothly to the latest revision!
  const host4 = { origin: "http://127.0.0.1:50935", token: "f".repeat(64) };
  const conn4 = async () => host4;
  let currentServerSeq = 3;
  let calls4 = 0;
  const fetch4 = vi.fn(() => {
    calls4 += 1;
    const seqSnapshot = currentServerSeq;
    if (calls4 <= 2) return Promise.resolve(Response.json({ ...workingTask, journalSeq: seqSnapshot }));
    return new Promise<Response>(resolve => {
      setTimeout(() => resolve(Response.json({ ...workingTask, journalSeq: seqSnapshot })), 380);
    });
  });
  const s4 = createHostSessions(createHostHttp(conn4, fetch4), port.agent);
  const ev4: Array<{ kind: string; task?: { journalSeq?: number } }> = [];
  const off4 = s4.agent.subscribe(e => ev4.push(e as never));
  try {
    await s4.agent.openConversation("local", sessionId);
    const d4 = subscribeHostEditorTools({ connection: conn4, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(d4);
    const sock4 = await enter(3);
    await receive(sock4, journal(3));
    await waitFor(() => expect(ev4.at(-1)?.task?.journalSeq).toBe(3));

    // Send 6 journal events 90ms apart (seq 4..9) while GETs take 380ms each.
    for (let seq = 4; seq <= 9; seq += 1) {
      currentServerSeq = seq;
      await receive(sock4, journal(seq));
      await new Promise(resolve => setTimeout(resolve, 90));
    }
    await waitFor(() => {
      expect(ev4.at(-1)?.task?.journalSeq).toBe(9);
    }, { timeout: 2_000 });
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
    off4();
  }
});

it("keeps per-request deadlines isolated when an earlier GET settles late, bounds outstanding unaborted GETs, and recovers from a hung Host-switch reload", async () => {
  const { port } = await renderShell();
  const baseTask = {
    id: "turn-r32",
    conversationId: sessionId,
    journalSeq: 3,
    title: "Working",
    folderId: "local",
    status: "working",
    phase: "",
    steps: [{ id: "turn-r32:1", label: "Model request", state: "active" }],
    messages: [{ id: "m1", role: "user", text: "Go", createdAt: 1 }],
    suggestion: null,
    question: null,
  };
  const rev4Task = { ...baseTask, journalSeq: 4, title: "Rev 4" };
  const rev5Gate = {
    ...baseTask,
    journalSeq: 5,
    status: "awaiting-review",
    question: { id: "gate-r32", kind: "approval", title: "Approve?", options: [{ id: "approve", label: "Approve" }] },
  };

  // Finding 1 & 3 (Round 32 P1 + P2): GET A times out and triggers GET B; GET A then settles late with rev 4
  // while GET B hangs -> GET A MUST NOT cancel GET B's deadline, GET B MUST time out & abort its signal,
  // and GET C delivers the approval at rev 5!
  const host1 = { origin: "http://127.0.0.1:50934", token: "1".repeat(64) };
  const conn1 = async () => host1;
  let releaseGetA!: (r: Response) => void;
  let getBStarted = false;
  let getBSignal: AbortSignal | undefined;
  let calls1 = 0;
  const fetch1 = vi.fn((_url: URL, init?: RequestInit) => {
    calls1 += 1;
    if (calls1 <= 2) return Promise.resolve(Response.json(baseTask)); // openConversation + subscribe
    if (calls1 === 3) {
      return new Promise<Response>(resolve => { releaseGetA = resolve; }); // GET A: hangs past 800ms, then settles late!
    }
    if (calls1 === 4) {
      getBStarted = true;
      getBSignal = init?.signal;
      return new Promise<Response>(() => {}); // GET B: hangs forever!
    }
    return Promise.resolve(Response.json(rev5Gate)); // GET C: delivers approval!
  });
  const s1 = createHostSessions(createHostHttp(conn1, fetch1), port.agent);
  const ev1: Array<{ kind: string; task?: { journalSeq?: number; status?: string; question?: { id: string } | null } }> = [];
  const off1 = s1.agent.subscribe(e => ev1.push(e as never));
  try {
    await s1.agent.openConversation("local", sessionId);
    const d1 = subscribeHostEditorTools({ connection: conn1, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(d1);
    const sock1 = await enter(0);
    await receive(sock1, journal(3));
    await waitFor(() => expect(ev1.at(-1)?.task?.journalSeq).toBe(3));

    // seq 4 starts GET A; seq 5 (gate.requested) sets rerun.
    await receive(sock1, journal(4));
    await receive(sock1, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 5, at: 500, type: "gate.requested", payload: { turnId: "turn-r32", gateId: "gate-r32" } },
    });
    // Wait until GET A times out at 800ms and GET B starts!
    await waitFor(() => expect(getBStarted).toBe(true), { timeout: 1_500 });
    expect(getBSignal).toBeDefined();

    // Now release GET A late with rev 4 while GET B is running -> MUST NOT cancel GET B's deadline!
    releaseGetA(Response.json(rev4Task));
    await waitFor(() => expect(ev1.at(-1)?.task?.journalSeq).toBe(4));

    // GET B must still hit its own 800ms deadline, trigger retry GET C, and deliver rev 5 approval!
    await waitFor(() => {
      expect(ev1.at(-1)?.task?.status).toBe("awaiting-review");
      expect(ev1.at(-1)?.task?.question?.id).toBe("gate-r32");
    }, { timeout: 2_500 });
    // GET B's AbortSignal must also be aborted once its grace window ends or on teardown.
    await waitFor(() => expect(getBSignal?.aborted).toBe(true), { timeout: 1_500 });
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
    off1();
  }

  // Finding 2 (Round 32 P1): Hung first reload GET after Host switch A -> B times out at deadline,
  // aborts its signal, retries, and clears the retired Host A approval card when the 2nd GET returns null!
  const hostA = { origin: "http://127.0.0.1:50933", token: "2".repeat(64) };
  const hostB = { origin: "http://127.0.0.1:50932", token: "3".repeat(64) };
  let active2 = hostA;
  const conn2 = async () => active2;
  let hostBReloadCalls = 0;
  let firstReloadSignal: AbortSignal | undefined;
  const fetch2 = vi.fn((url: URL, init?: RequestInit) => {
    if (url.origin === hostB.origin) {
      if (url.pathname.includes(sessionId)) {
        hostBReloadCalls += 1;
        if (hostBReloadCalls === 1) {
          firstReloadSignal = init?.signal;
          return new Promise<Response>(() => {}); // First Host B reload GET hangs forever!
        }
        return Promise.resolve(Response.json(null)); // Second Host B reload GET confirms missing!
      }
      return Promise.resolve(Response.json(null));
    }
    return Promise.resolve(Response.json(rev5Gate));
  });
  const s2 = createHostSessions(createHostHttp(conn2, fetch2), port.agent);
  const ev2: Array<{ kind: string; folderId?: string; conversationId?: string; task?: { question?: { id: string } | null } }> = [];
  const off2 = s2.agent.subscribe(e => ev2.push(e as never));
  try {
    await s2.agent.openConversation("local", sessionId);
    const d2 = subscribeHostEditorTools({ connection: conn2, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(d2);
    const sockA = await enter(1);
    await receive(sockA, journal(5));
    await waitFor(() => expect(ev2.at(-1)?.task?.question?.id).toBe("gate-r32"));

    // Switch to Host B -> first reload GET hangs -> deadline aborts it, retries, and emits addressed cleared!
    active2 = hostB;
    await s2.agent.openConversation("local", "trigger-hung-reload");
    await waitFor(() => {
      expect(firstReloadSignal?.aborted).toBe(true);
      expect(hostBReloadCalls).toBeGreaterThanOrEqual(2);
      expect(ev2.some(e => e.kind === "cleared" && e.folderId === "local" && e.conversationId === sessionId)).toBe(true);
    }, { timeout: 2_500 });
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
    off2();
  }

  // Finding 1 (Round 33 P1): Unaddressed folder Host-switch recovery gives list & projection EACH
  // their own 800ms deadline so two sequential 500ms GETs (1000ms combined) succeed cleanly!
  const hostC = { origin: "http://127.0.0.1:50931", token: "4".repeat(64) };
  const hostD = { origin: "http://127.0.0.1:50930", token: "5".repeat(64) };
  let active3 = hostC;
  const conn3 = async () => active3;
  const fetch3 = vi.fn((url: URL, init?: RequestInit) => {
    if (url.origin === hostD.origin) {
      if (url.pathname.includes("trigger-slow-folder")) return Promise.resolve(Response.json(null));
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (url.pathname === "/v1/sessions") {
            resolve(Response.json([{ id: sessionId, conversationId: sessionId, folderId: "local", title: "Slow B", status: "awaiting-review" }]));
          } else {
            resolve(Response.json(rev5Gate));
          }
        }, 500);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new DOMException("Aborted", "AbortError"));
        }, { once: true });
      });
    }
    if (url.pathname === "/v1/sessions") {
      return Promise.resolve(Response.json([{ id: sessionId, conversationId: sessionId, folderId: "local", title: "Old C", status: "working" }]));
    }
    return Promise.resolve(Response.json(baseTask));
  });
  const s3 = createHostSessions(createHostHttp(conn3, fetch3), port.agent);
  const ev3: Array<{ kind: string; task?: { question?: { id: string } | null } }> = [];
  const off3 = s3.agent.subscribe(e => ev3.push(e as never));
  try {
    await s3.agent.current("local");
    active3 = hostD;
    await s3.agent.openConversation("local", "trigger-slow-folder");
    await waitFor(() => {
      expect(ev3.at(-1)?.kind).toBe("task");
      expect(ev3.at(-1)?.task?.question?.id).toBe("gate-r32");
    }, { timeout: 2_000 });
    expect(ev3.some(e => e.kind === "cleared")).toBe(false);
  } finally {
    off3();
  }

  // Finding 2 (Round 33 P2): Starting a same-socket catch-up retry at ~950ms MUST NOT abort
  // the previous parked GET's grace window so a response arriving at ~1025ms delivers the approval!
  const hostE = { origin: "http://127.0.0.1:50929", token: "6".repeat(64) };
  const conn4 = async () => hostE;
  let calls4 = 0;
  let get1Aborted = false;
  const fetch4 = vi.fn((_url: URL, init?: RequestInit) => {
    calls4 += 1;
    if (calls4 <= 2) return Promise.resolve(Response.json(baseTask));
    if (calls4 === 3) {
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => resolve(Response.json(rev5Gate)), 1_025);
        init?.signal?.addEventListener("abort", () => {
          get1Aborted = true;
          clearTimeout(timer);
          reject(new DOMException("Aborted", "AbortError"));
        }, { once: true });
      });
    }
    return new Promise<Response>(() => {}); // retry GET #2 hangs while GET #1 finishes at 1025ms!
  });
  const s4 = createHostSessions(createHostHttp(conn4, fetch4), port.agent);
  const ev4: Array<{ kind: string; task?: { question?: { id: string } | null } }> = [];
  const off4 = s4.agent.subscribe(e => ev4.push(e as never));
  try {
    await s4.agent.openConversation("local", sessionId);
    const sock4Idx = sockets.length;
    const d4 = subscribeHostEditorTools({ connection: conn4, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(d4);
    const sock4 = await enter(sock4Idx);
    await receive(sock4, journal(3));
    await waitFor(() => expect(ev4.at(-1)?.task?.question).toBeNull());

    await receive(sock4, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 5, at: 500, type: "gate.requested", payload: { turnId: "turn-r32", gateId: "gate-r32" } },
    });
    await waitFor(() => {
      expect(ev4.at(-1)?.task?.question?.id).toBe("gate-r32");
    }, { timeout: 1_500 });
    expect(get1Aborted).toBe(false);
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
    off4();
  }
});

it("bounds direct current() reopen GETs so Host-switch recovery retries, and prevents stale slow-GET cleanup from untracking a reconnected socket's parked GET", async () => {
  const { port } = await renderShell();
  const baseTask = {
    id: "turn-r34",
    conversationId: sessionId,
    journalSeq: 3,
    title: "Round 34 run",
    folderId: "local",
    status: "working",
    phase: "",
    steps: [{ id: "turn-r34:1", label: "Model request", state: "active" }],
    messages: [{ id: "m1", role: "user", text: "Go", createdAt: 1 }],
    suggestion: null,
    question: null,
  };
  const hostBTask = {
    ...baseTask,
    journalSeq: 5,
    title: "Host B restored",
    status: "awaiting-review",
    question: { id: "gate-r34", kind: "approve", prompt: "Approve?" },
  };

  // Finding 1 (Round 34 P1): Reopening a folder during Host-switch recovery aborts background reload;
  // if the direct current() GET hangs, its per-GET deadline aborts it, rejects current(), and
  // automatically resumes folder recovery so the next GET restores Host B's task.
  const hostA = { origin: "http://127.0.0.1:50928", token: "a".repeat(64) };
  const hostB = { origin: "http://127.0.0.1:50927", token: "b".repeat(64) };
  let active1 = hostA;
  const conn1 = async () => active1;
  let hostBListCalls = 0;
  let reopenSignal: AbortSignal | undefined;
  const fetch1 = vi.fn((url: URL, init?: RequestInit) => {
    if (url.origin === hostB.origin) {
      if (url.pathname.includes("trigger-r34")) return Promise.resolve(Response.json(null));
      if (url.pathname === "/v1/sessions") {
        hostBListCalls += 1;
        if (hostBListCalls === 1) {
          // Background recovery GET hangs until aborted by reopen current().
          return new Promise<Response>(() => {});
        }
        if (hostBListCalls === 2) {
          // Direct reopen current() GET also hangs -> must time out at deadline and abort!
          reopenSignal = init?.signal;
          return new Promise<Response>(() => {});
        }
        // Recovery retry GET succeeds!
        return Promise.resolve(Response.json([{ id: sessionId, conversationId: sessionId, folderId: "local", title: "Host B restored", status: "awaiting-review" }]));
      }
      return Promise.resolve(Response.json(hostBTask));
    }
    if (url.pathname === "/v1/sessions") {
      return Promise.resolve(Response.json([{ id: sessionId, conversationId: sessionId, folderId: "local", title: "Host A", status: "working" }]));
    }
    return Promise.resolve(Response.json(baseTask));
  });
  const s1 = createHostSessions(createHostHttp(conn1, fetch1), port.agent);
  const ev1: Array<{ kind: string; task?: { title?: string; question?: { id: string } | null } }> = [];
  const off1 = s1.agent.subscribe(e => ev1.push(e as never));
  try {
    await s1.agent.current("local");
    active1 = hostB;
    await s1.agent.openConversation("local", "trigger-r34");
    await waitFor(() => expect(hostBListCalls).toBe(1));

    // Reopen folder: cancels background recovery, runs hung direct GET, times out & rejects, then recovery restores Host B!
    await expect(s1.agent.current("local")).rejects.toThrow(/timed out/i);
    expect(reopenSignal?.aborted).toBe(true);

    await waitFor(() => {
      expect(ev1.at(-1)?.kind).toBe("task");
      expect(ev1.at(-1)?.task?.title).toBe("Host B restored");
      expect(ev1.at(-1)?.task?.question?.id).toBe("gate-r34");
    }, { timeout: 2_000 });
  } finally {
    off1();
  }

  // Finding 2 (Round 34 P2): An old socket's slow refresh waiting on connection() settling AFTER
  // reconnect parked a new socket's slow GET must NOT untrack the new socket's slow GET from disconnect abort.
  const hostC = { origin: "http://127.0.0.1:50926", token: "c".repeat(64) };
  let holdNextHttpConn = false;
  let releaseOldHttpConn!: (c: { origin: string; token: string }) => void;
  const wsConn2 = async () => hostC;
  const httpConn2 = () => {
    if (holdNextHttpConn) {
      holdNextHttpConn = false;
      return new Promise<{ origin: string; token: string }>(resolve => {
        releaseOldHttpConn = resolve;
      });
    }
    return Promise.resolve(hostC);
  };
  let fetchCalls2 = 0;
  let sock2SlowSignal: AbortSignal | undefined;
  let sock2SlowStarted = false;
  const fetch2 = vi.fn((_url: URL, init?: RequestInit) => {
    fetchCalls2 += 1;
    if (fetchCalls2 <= 2) return Promise.resolve(Response.json(baseTask)); // openConversation + sock1 subscribe
    if (fetchCalls2 === 3) {
      // sock2 subscribe refresh GET hangs past 800ms -> parked as the new socket's slow GET!
      sock2SlowStarted = true;
      sock2SlowSignal = init?.signal;
      return new Promise<Response>(() => {});
    }
    return Promise.resolve(Response.json(baseTask));
  });
  const s2 = createHostSessions(createHostHttp(httpConn2, fetch2), port.agent);
  const off2 = s2.agent.subscribe(() => {});
  try {
    await s2.agent.openConversation("local", sessionId);
    const sock1Idx = sockets.length;
    const d1 = subscribeHostEditorTools({ connection: wsConn2, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(d1);
    const sock1 = await enter(sock1Idx);
    await receive(sock1, journal(3));
    await waitFor(() => expect(fetchCalls2).toBe(2));

    // Trigger a refresh on sock1 whose connection() promise stays pending across the 800ms deadline -> parked in set1.
    holdNextHttpConn = true;
    await receive(sock1, journal(4));
    await waitFor(() => expect(releaseOldHttpConn).toBeTypeOf("function"));
    // Wait for sock1's refresh to pass the 800ms deadline and park its AbortController.
    await new Promise(resolve => setTimeout(resolve, 860));

    // Disconnect sock1 while its old connection() is STILL unresolved!
    d1();
    disposers.pop();

    // Reconnect sock2; its subscribe refresh hangs past 800ms -> parked in set2.
    const sock2Idx = sockets.length;
    const d2 = subscribeHostEditorTools({ connection: wsConn2, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(d2);
    const sock2 = await enter(sock2Idx);
    await receive(sock2, journal(4));
    await waitFor(() => expect(sock2SlowStarted).toBe(true));
    await new Promise(resolve => setTimeout(resolve, 860));
    expect(sock2SlowSignal?.aborted).toBe(false);

    // Now resolve sock1's stale connection() -> old cleanup runs, MUST NOT delete sock2's set2!
    releaseOldHttpConn(hostC);
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 20));
    });
    expect(sock2SlowSignal?.aborted).toBe(false);

    // Disconnect sock2 -> its parked slow GET MUST be aborted immediately (not left untracked until grace expiry)!
    d2();
    disposers.pop();
    expect(sock2SlowSignal?.aborted).toBe(true);
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
    off2();
  }
});

it("ignores late credential lookups from a retired Host, does not reload folders the user left, and recovers from consistently slow replacement Host projections", async () => {
  const { port } = await renderShell();
  const baseTask = {
    id: "turn-r35",
    conversationId: sessionId,
    journalSeq: 3,
    title: "Host A task",
    folderId: "folder-a",
    status: "working",
    phase: "",
    steps: [{ id: "turn-r35:1", label: "Model request", state: "active" }],
    messages: [{ id: "m1", role: "user", text: "Go", createdAt: 1 }],
    suggestion: null,
    question: null,
  };
  const hostBTask = {
    ...baseTask,
    journalSeq: 5,
    title: "Host B healthy",
    status: "awaiting-review",
    question: { id: "gate-r35", kind: "approve", prompt: "Approve on B?" },
  };

  // Finding 1 (Round 35 P2): A late credential lookup resolving with retired Host A AFTER Host B
  // is already active MUST NOT roll back Host generation, close Host B's socket, or return Host A's task!
  const hostA = { origin: "http://127.0.0.1:50925", token: "d".repeat(64) };
  const hostB = { origin: "http://127.0.0.1:50924", token: "e".repeat(64) };
  let holdFirstLookup = true;
  let releaseOldLookup!: (c: { origin: string; token: string }) => void;
  let activeHost1 = hostA;
  const conn1 = () => {
    if (holdFirstLookup) {
      holdFirstLookup = false;
      return new Promise<{ origin: string; token: string }>(resolve => { releaseOldLookup = resolve; });
    }
    return Promise.resolve(activeHost1);
  };
  let hostAFetchedAfterSwitch = false;
  const fetch1 = vi.fn((url: URL) => {
    if (url.origin === hostA.origin) {
      if (activeHost1 === hostB) hostAFetchedAfterSwitch = true;
      return Promise.resolve(Response.json(baseTask));
    }
    return Promise.resolve(Response.json(hostBTask));
  });
  const s1 = createHostSessions(createHostHttp(conn1, fetch1), port.agent);
  const off1 = s1.agent.subscribe(() => {});
  try {
    // Start delayed openConversation whose connection() lookup is held for Host A.
    const delayedOpen = s1.agent.openConversation("folder-a", sessionId);
    await waitFor(() => expect(releaseOldLookup).toBeTypeOf("function"));

    // Switch to Host B, load Host B's projection, and open Host B's WebSocket.
    activeHost1 = hostB;
    const loadedB = await s1.agent.openConversation("folder-a", sessionId);
    expect(loadedB?.title).toBe("Host B healthy");
    const sockBIdx = sockets.length;
    const dB = subscribeHostEditorTools({ connection: async () => hostB, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(dB);
    const sockB = await enter(sockBIdx);
    await receive(sockB, journal(5));

    // Now release the older Host A credential lookup -> MUST NOT retire Host B or return Host A!
    releaseOldLookup(hostA);
    const delayedResult = await delayedOpen;
    expect(delayedResult?.title).toBe("Host B healthy");
    expect(hostAFetchedAfterSwitch).toBe(false);
    expect(sockB.readyState).toBe(WebSocket.OPEN);
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
    off1();
  }

  // Finding 2 (Round 35 P2): Open folder-a (with an applied suggestion), navigate to folder-b while
  // subscriber stays mounted, then switch Hosts -> recovery ONLY reloads folder-b, NEVER folder-a!
  const hostC = { origin: "http://127.0.0.1:50923", token: "f".repeat(64) };
  const hostD = { origin: "http://127.0.0.1:50922", token: "1".repeat(64) };
  let activeHost2 = hostC;
  const conn2 = async () => activeHost2;
  const folderATask = {
    ...baseTask,
    id: "turn-fa",
    conversationId: "conv-fa",
    folderId: "folder-a",
    title: "Folder A applied",
    status: "done",
    suggestion: { id: "sug-a", targetFileId: "file-a", applied: true, undoable: true },
  };
  const folderBTask = {
    ...baseTask,
    id: "turn-fb",
    conversationId: "conv-fb",
    folderId: "folder-b",
    title: "Folder B current",
  };
  const hostDFolderLists: string[] = [];
  const fetch2 = vi.fn((url: URL) => {
    if (url.pathname === "/v1/sessions") {
      const fid = url.searchParams.get("folderId") ?? "";
      if (url.origin === hostD.origin) hostDFolderLists.push(fid);
      if (fid === "folder-a") {
        return Promise.resolve(Response.json([{ id: "conv-fa", conversationId: "conv-fa", folderId: "folder-a", title: "Folder A applied", status: "done" }]));
      }
      return Promise.resolve(Response.json([{ id: "conv-fb", conversationId: "conv-fb", folderId: "folder-b", title: "Folder B current", status: "working" }]));
    }
    if (url.pathname.includes("conv-fa")) return Promise.resolve(Response.json(folderATask));
    if (url.pathname.includes("conv-fb")) return Promise.resolve(Response.json(folderBTask));
    return Promise.resolve(Response.json(null));
  });
  const s2 = createHostSessions(createHostHttp(conn2, fetch2), port.agent);
  const ev2: Array<{ kind: string; task?: { folderId?: string; title?: string } }> = [];
  const off2 = s2.agent.subscribe(e => ev2.push(e as never));
  try {
    expect((await s2.agent.current("folder-a"))?.title).toBe("Folder A applied");
    // Navigate to folder-b while global subscriber stays mounted.
    expect((await s2.agent.current("folder-b"))?.title).toBe("Folder B current");
    ev2.length = 0;

    // Switch to Host D -> MUST ONLY reload folder-b, NEVER folder-a!
    activeHost2 = hostD;
    await s2.agent.openConversation("folder-b", "trigger-r35-b");
    await waitFor(() => {
      expect(ev2.some(e => e.kind === "task" && e.task?.folderId === "folder-b")).toBe(true);
    });
    expect(hostDFolderLists).toEqual(["folder-b"]);
    expect(ev2.some(e => e.kind === "task" && e.task?.folderId === "folder-a")).toBe(false);
  } finally {
    off2();
  }

  // Finding 1 (Round 39 P2): While folder-b is mounted, a failed openConversation() in another
  // folder (HTTP 503) MUST NOT disable Host-switch recovery for folder-b; recovery only stops
  // once folder-b's mounted scope actually unmounts!
  const { registerHostFolderScope } = await import("../../services/hostSessions");
  const hostD2 = { origin: "http://127.0.0.1:50916", token: "7".repeat(64) };
  const hostD3 = { origin: "http://127.0.0.1:50915", token: "8".repeat(64) };
  let activeHost2b = hostD;
  const conn2b = async () => activeHost2b;
  const recoveryFolderLists: string[] = [];
  const fetch2b = vi.fn((url: URL) => {
    if (url.pathname.includes("failed-open")) return Promise.resolve(new Response("busy", { status: 503 }));
    if (url.pathname.includes("trigger-r39")) return Promise.resolve(Response.json(null));
    if (url.pathname === "/v1/sessions") {
      const fid = url.searchParams.get("folderId") ?? "";
      if (url.origin === hostD2.origin || url.origin === hostD3.origin) recoveryFolderLists.push(`${url.origin}:${fid}`);
      return Promise.resolve(Response.json([{ id: "conv-fb", conversationId: "conv-fb", folderId: "folder-b", title: "Folder B", status: "awaiting-review" }]));
    }
    if (url.origin === hostD2.origin) {
      return Promise.resolve(Response.json({
        ...folderBTask,
        journalSeq: 6,
        title: "Folder B recovered after failed open",
        status: "awaiting-review",
        question: { id: "gate-r39", kind: "approve", prompt: "Approve?" },
      }));
    }
    return Promise.resolve(Response.json(folderBTask));
  });
  const s2b = createHostSessions(createHostHttp(conn2b, fetch2b), port.agent);
  const ev2b: Array<{ kind: string; task?: { title?: string; question?: { id: string } | null } }> = [];
  const off2b = s2b.agent.subscribe(e => ev2b.push(e as never));
  const releaseScope = registerHostFolderScope("folder-b");
  try {
    expect((await s2b.agent.current("folder-b"))?.title).toBe("Folder B current");
    // Failed chat open in another folder must NOT disable recovery for visible folder-b!
    await expect(s2b.agent.openConversation("folder-other", "failed-open")).rejects.toThrow("HTTP 503");

    activeHost2b = hostD2;
    await s2b.agent.openConversation("folder-b", "trigger-r39-1");
    await waitFor(() => {
      expect(ev2b.at(-1)?.task?.title).toBe("Folder B recovered after failed open");
      expect(ev2b.at(-1)?.task?.question?.id).toBe("gate-r39");
    });
    expect(recoveryFolderLists).toContain(`${hostD2.origin}:folder-b`);

    // Once folder-b actually unmounts, a subsequent Host switch MUST NOT reload folder-b!
    releaseScope();
    activeHost2b = hostD3;
    await s2b.agent.openConversation("folder-other", "trigger-r39-2");
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(recoveryFolderLists.some(entry => entry.startsWith(hostD3.origin))).toBe(false);
  } finally {
    releaseScope();
    off2b();
  }

  // Finding 1 (Round 40 P2): A slow successful openConversation("folder-b", id) started BEFORE
  // a newer current("folder-c") MUST NOT cancel current("folder-c") or disable its recovery!
  const hostD4 = { origin: "http://127.0.0.1:50914", token: "9".repeat(64) };
  const conn2c = async () => hostD4;
  let releaseSlowOpenB!: (r: Response) => void;
  let releaseCurrentCList!: (r: Response) => void;
  const folderCTask = {
    ...folderBTask,
    id: "turn-fc",
    conversationId: "conv-fc",
    folderId: "folder-c",
    title: "Folder C current",
  };
  const fetch2c = vi.fn((url: URL) => {
    if (url.pathname.includes("slow-open-b")) {
      return new Promise<Response>(resolve => { releaseSlowOpenB = resolve; });
    }
    if (url.pathname === "/v1/sessions") {
      return new Promise<Response>(resolve => { releaseCurrentCList = resolve; });
    }
    return Promise.resolve(Response.json(folderCTask));
  });
  const s2c = createHostSessions(createHostHttp(conn2c, fetch2c), port.agent);
  const slowOpenB = s2c.agent.openConversation("folder-b", "slow-open-b");
  await waitFor(() => expect(releaseSlowOpenB).toBeTypeOf("function"));
  const newerCurrentC = s2c.agent.current("folder-c");
  await waitFor(() => expect(releaseCurrentCList).toBeTypeOf("function"));
  // Resolve older openConversation("folder-b") FIRST -> MUST NOT supersede newerCurrentC!
  releaseSlowOpenB(Response.json({ ...folderBTask, conversationId: "slow-open-b", id: "turn-slow-b" }));
  expect((await slowOpenB)?.conversationId).toBe("slow-open-b");
  releaseCurrentCList(Response.json([{ id: "conv-fc", conversationId: "conv-fc", folderId: "folder-c", title: "Folder C current", status: "working" }]));
  expect((await newerCurrentC)?.title).toBe("Folder C current");

  // Finding 3 (Round 35 P2): Replacement Host lists sessions promptly but consistently takes 850ms
  // to return /projection -> bounded folder recovery escalates deadline and restores Host F's approval
  // without emitting `cleared`!
  const hostE = { origin: "http://127.0.0.1:50921", token: "2".repeat(64) };
  const hostF = { origin: "http://127.0.0.1:50920", token: "3".repeat(64) };
  let activeHost3 = hostE;
  const conn3 = async () => activeHost3;
  const hostFApproval = {
    ...baseTask,
    folderId: "local",
    journalSeq: 6,
    title: "Slow B approval",
    status: "awaiting-review",
    question: { id: "gate-slow-r35", kind: "approve", prompt: "Approve slow projection?" },
  };
  const fetch3 = vi.fn((url: URL, init?: RequestInit) => {
    if (url.origin === hostF.origin) {
      if (url.pathname.includes("trigger-slow-r35")) return Promise.resolve(Response.json(null));
      if (url.pathname === "/v1/sessions") {
        return Promise.resolve(Response.json([{ id: sessionId, conversationId: sessionId, folderId: "local", title: "Slow B approval", status: "awaiting-review" }]));
      }
      // Consistently takes 850ms (> 800ms initial deadline, < 1600ms retry-1 deadline).
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => resolve(Response.json(hostFApproval)), 850);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new DOMException("Aborted", "AbortError"));
        }, { once: true });
      });
    }
    if (url.pathname === "/v1/sessions") {
      return Promise.resolve(Response.json([{ id: sessionId, conversationId: sessionId, folderId: "local", title: "Host E", status: "working" }]));
    }
    return Promise.resolve(Response.json({ ...baseTask, folderId: "local" }));
  });
  const s3 = createHostSessions(createHostHttp(conn3, fetch3), port.agent);
  const ev3: Array<{ kind: string; task?: { title?: string; question?: { id: string } | null } }> = [];
  const off3 = s3.agent.subscribe(e => ev3.push(e as never));
  try {
    await s3.agent.current("local");
    activeHost3 = hostF;
    await s3.agent.openConversation("local", "trigger-slow-r35");
    await waitFor(() => {
      expect(ev3.at(-1)?.kind).toBe("task");
      expect(ev3.at(-1)?.task?.title).toBe("Slow B approval");
      expect(ev3.at(-1)?.task?.question?.id).toBe("gate-slow-r35");
    }, { timeout: 3_000 });
    expect(ev3.some(e => e.kind === "cleared")).toBe(false);
  } finally {
    off3();
  }

  // Finding 1 (Round 36 P2): On an already-open healthy socket, a /projection GET that consistently
  // takes 2.05s after turn.end(completed) MUST succeed via escalating bounded catch-up deadlines
  // instead of aborting on every retry and leaving the completed turn stuck on "working"!
  const hostG = { origin: "http://127.0.0.1:50919", token: "4".repeat(64) };
  const conn4 = async () => hostG;
  const completedTask = {
    ...baseTask,
    folderId: "local",
    journalSeq: 5,
    status: "done",
    outcome: "completed",
    finishedAt: 500,
    steps: [{ id: "turn-r35:1", label: "Model request", state: "done", reasoning: "Finished thought" }],
    messages: [
      { id: "m1", role: "user", text: "Go", createdAt: 1 },
      { id: "m2", role: "assistant", text: "Final slow reply", createdAt: 2 },
    ],
  };
  let turnEnded = false;
  const fetch4 = vi.fn((_url: URL, init?: RequestInit) => {
    if (!turnEnded) return Promise.resolve(Response.json({ ...baseTask, folderId: "local" }));
    return new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(Response.json(completedTask)), 2_050);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new DOMException("Aborted", "AbortError"));
      }, { once: true });
    });
  });
  const s4 = createHostSessions(createHostHttp(conn4, fetch4), port.agent);
  const ev4: Array<{ kind: string; task?: { status?: string; messages?: Array<{ text: string }> } }> = [];
  const off4 = s4.agent.subscribe(e => ev4.push(e as never));
  try {
    await s4.agent.openConversation("local", sessionId);
    const sock4Idx = sockets.length;
    const d4 = subscribeHostEditorTools({ connection: conn4, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(d4);
    const sock4 = await enter(sock4Idx);
    await receive(sock4, journal(3));
    await waitFor(() => expect(ev4.at(-1)?.task?.status).toBe("working"));

    turnEnded = true;
    await receive(sock4, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 5, at: 500, type: "turn.end", payload: { turnId: "turn-r35", outcome: "completed" } },
    });
    await waitFor(() => {
      expect(ev4.at(-1)?.task?.status).toBe("done");
      expect(ev4.at(-1)?.task?.messages?.at(-1)?.text).toBe("Final slow reply");
    }, { timeout: 5_000 });
  } finally {
    for (const dispose of disposers.splice(0)) dispose();
    off4();
  }

  // Finding 1 (Round 37 P2): Frequent journal events (every 500ms) while /projection consistently
  // takes 2.05s MUST preserve deadline escalation across timed-out reruns so live updates are
  // delivered WHILE events continue flowing (never starved on 800ms reruns)!
  const hostH = { origin: "http://127.0.0.1:50918", token: "5".repeat(64) };
  const conn5 = async () => hostH;
  let seqNow5 = 3;
  let slowMode5 = false;
  const fetch5 = vi.fn((_url: URL, init?: RequestInit) => {
    const snapSeq = seqNow5;
    if (!slowMode5) return Promise.resolve(Response.json({ ...baseTask, folderId: "local", journalSeq: snapSeq }));
    return new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => {
        resolve(Response.json({
          ...baseTask,
          folderId: "local",
          journalSeq: snapSeq,
          title: `Updated at seq ${snapSeq}`,
          status: "writing",
        }));
      }, 2_050);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new DOMException("Aborted", "AbortError"));
      }, { once: true });
    });
  });
  const s5 = createHostSessions(createHostHttp(conn5, fetch5), port.agent);
  const ev5: Array<{ kind: string; task?: { status?: string; journalSeq?: number } }> = [];
  const off5 = s5.agent.subscribe(e => ev5.push(e as never));
  let eventPump: ReturnType<typeof setInterval> | undefined;
  try {
    await s5.agent.openConversation("local", sessionId);
    const sock5Idx = sockets.length;
    const d5 = subscribeHostEditorTools({ connection: conn5, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(d5);
    const sock5 = await enter(sock5Idx);
    await receive(sock5, journal(3));
    await waitFor(() => expect(ev5.at(-1)?.task?.status).toBe("working"));

    slowMode5 = true;
    seqNow5 = 4;
    await receive(sock5, journal(4));
    eventPump = setInterval(() => {
      seqNow5 += 1;
      sock5.receive(journal(seqNow5));
    }, 500);

    await waitFor(() => {
      expect(ev5.at(-1)?.task?.status).toBe("writing");
      expect((ev5.at(-1)?.task?.journalSeq ?? 0)).toBeGreaterThanOrEqual(4);
    }, { timeout: 4_500 });
  } finally {
    if (eventPump !== undefined) clearInterval(eventPump);
    for (const dispose of disposers.splice(0)) dispose();
    off5();
  }

  // Finding 1 (Round 38 P2): Events arriving in the gap between a timed-out refresh (800ms) and its
  // scheduled retry (950ms) MUST inherit the escalated timeout floor across refresh() calls so
  // 3.0s projections still complete instead of resetting to 800ms and starving!
  const hostI = { origin: "http://127.0.0.1:50917", token: "6".repeat(64) };
  const conn6 = async () => hostI;
  let seqNow6 = 3;
  let slowMode6 = false;
  const fetch6 = vi.fn((_url: URL, init?: RequestInit) => {
    const snapSeq = seqNow6;
    if (!slowMode6) return Promise.resolve(Response.json({ ...baseTask, folderId: "local", journalSeq: snapSeq }));
    return new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => {
        resolve(Response.json({
          ...baseTask,
          folderId: "local",
          journalSeq: snapSeq,
          title: `Slow 3s seq ${snapSeq}`,
          status: "writing",
        }));
      }, 3_000);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new DOMException("Aborted", "AbortError"));
      }, { once: true });
    });
  });
  const s6 = createHostSessions(createHostHttp(conn6, fetch6), port.agent);
  const ev6: Array<{ kind: string; task?: { status?: string; journalSeq?: number } }> = [];
  const off6 = s6.agent.subscribe(e => ev6.push(e as never));
  let gapTimer: ReturnType<typeof setTimeout> | undefined;
  let gapPump: ReturnType<typeof setInterval> | undefined;
  try {
    await s6.agent.openConversation("local", sessionId);
    const sock6Idx = sockets.length;
    const d6 = subscribeHostEditorTools({ connection: conn6, sessionId, seenCalls: new Map(), activeEditor: () => null });
    disposers.push(d6);
    const sock6 = await enter(sock6Idx);
    await receive(sock6, journal(3));
    await waitFor(() => expect(ev6.at(-1)?.task?.status).toBe("working"));

    slowMode6 = true;
    seqNow6 = 4;
    await receive(sock6, journal(4));
    // Send an event at 900ms (after 800ms timeout, before 950ms scheduled retry), then every 2.5s!
    gapTimer = setTimeout(() => {
      seqNow6 += 1;
      sock6.receive(journal(seqNow6));
      gapPump = setInterval(() => {
        seqNow6 += 1;
        sock6.receive(journal(seqNow6));
      }, 2_500);
    }, 900);

    await waitFor(() => {
      expect(ev6.at(-1)?.task?.status).toBe("writing");
      expect((ev6.at(-1)?.task?.journalSeq ?? 0)).toBeGreaterThanOrEqual(4);
    }, { timeout: 8_000 });
  } finally {
    if (gapTimer !== undefined) clearTimeout(gapTimer);
    if (gapPump !== undefined) clearInterval(gapPump);
    for (const dispose of disposers.splice(0)) dispose();
    off6();
  }
});

it("recovers from a >6.4s replacement Host projection via the single bounded patient recovery read", { timeout: 25_000 }, async () => {
  const { createFakePort } = await import("./fake/createFakePort");
  const port = createFakePort();
  const hostA = { origin: "http://127.0.0.1:50913", token: "a".repeat(64) };
  const hostB = { origin: "http://127.0.0.1:50912", token: "b".repeat(64) };
  let active = hostA;
  const conn = async () => active;
  const taskA = {
    id: "turn-r41-a",
    conversationId: sessionId,
    journalSeq: 2,
    title: "Host A task",
    folderId: "local",
    status: "working",
    phase: "",
    steps: [{ id: "turn-r41-a:1", label: "Model request", state: "active" }],
    messages: [{ id: "m1", role: "user", text: "Go", createdAt: 1 }],
    suggestion: null,
    question: null,
  };
  const taskB = {
    ...taskA,
    journalSeq: 5,
    title: "Host B 7s approval",
    status: "awaiting-review",
    question: { id: "gate-r41-7s", kind: "approve", prompt: "Approve after 7s?" },
  };
  let inflightProj = 0;
  let maxConcurrentProj = 0;
  const fetchFn = vi.fn((url: URL, init?: RequestInit) => {
    if (url.origin === hostB.origin) {
      if (url.pathname.includes("trigger-r41")) return Promise.resolve(Response.json(null));
      if (url.pathname === "/v1/sessions") {
        return Promise.resolve(Response.json([{ id: sessionId, conversationId: sessionId, folderId: "local", title: "Host B 7s approval", status: "awaiting-review" }]));
      }
      inflightProj += 1;
      maxConcurrentProj = Math.max(maxConcurrentProj, inflightProj);
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => {
          inflightProj -= 1;
          resolve(Response.json(taskB));
        }, 7_000);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          inflightProj -= 1;
          reject(new DOMException("Aborted", "AbortError"));
        }, { once: true });
      });
    }
    if (url.pathname === "/v1/sessions") {
      return Promise.resolve(Response.json([{ id: sessionId, conversationId: sessionId, folderId: "local", title: "Host A task", status: "working" }]));
    }
    return Promise.resolve(Response.json(taskA));
  });
  const s = createHostSessions(createHostHttp(conn, fetchFn), port.agent);
  const events: Array<{ kind: string; task?: { title?: string; question?: { id: string } | null } }> = [];
  const off = s.agent.subscribe(e => events.push(e as never));
  try {
    expect((await s.agent.current("local"))?.title).toBe("Host A task");
    active = hostB;
    await s.agent.openConversation("local", "trigger-r41");

    await waitFor(() => {
      expect(events.at(-1)?.kind).toBe("task");
      expect(events.at(-1)?.task?.title).toBe("Host B 7s approval");
      expect(events.at(-1)?.task?.question?.id).toBe("gate-r41-7s");
    }, { timeout: 18_000 });
    // Strictly bounded concurrency: at most 1 patient read + 1 active bounded probe!
    expect(maxConcurrentProj).toBeLessThanOrEqual(2);
  } finally {
    off();
  }
});

it("frees the patient slot when direct openConversation catches up, enforces <=2 concurrent catch-up GETs across reruns, and ignores cancelled probe aborts after patient null clear", async () => {
  vi.useFakeTimers();
  const { createFakePort } = await import("./fake/createFakePort");
  const {
    registerHostSessionScope,
    reportHostSessionSubscribed,
    reportHostSessionEvent,
  } = await import("../../services/hostSessions");
  const port = createFakePort();
  const id = "r42-session";
  const baseTask = {
    id: "turn-r42",
    conversationId: id,
    journalSeq: 2,
    title: "Working",
    folderId: "local",
    status: "working",
    phase: "",
    steps: [{ id: "turn-r42:1", label: "Model request", state: "active" }],
    messages: [{ id: "m1", role: "user", text: "Go", createdAt: 1 }],
    suggestion: null,
    question: null,
  };

  // Findings 1 & 2 (Round 42 P2):
  // - Rerun right before escalated timeout MUST keep concurrent projection GETs <= 2 (never 3).
  // - Direct openConversation() catching up to seq 3 MUST abort the hung patient GET so a later
  //   7.5s approval at seq 4 spawns a fresh patient GET and delivers `next`!
  const host1 = { origin: "http://127.0.0.1:50911", token: "c".repeat(64) };
  let mode: "initial" | "hung" | "next7500" = "initial";
  let activeCount = 0;
  let maxConcurrent = 0;
  const fetch1 = vi.fn((_url: URL, init?: RequestInit) => {
    if (mode === "initial") return Promise.resolve(Response.json(baseTask));
    if (!init?.signal) {
      return Promise.resolve(Response.json({
        ...baseTask,
        journalSeq: 3,
        status: "awaiting-review",
        question: { id: "first", kind: "approve", prompt: "First?" },
      }));
    }
    activeCount += 1;
    maxConcurrent = Math.max(maxConcurrent, activeCount);
    return new Promise<Response>((resolve, reject) => {
      const timer = mode === "next7500"
        ? setTimeout(() => {
          activeCount -= 1;
          resolve(Response.json({
            ...baseTask,
            journalSeq: 4,
            status: "awaiting-review",
            question: { id: "next", kind: "approve", prompt: "Next?" },
          }));
        }, 7_500)
        : undefined;
      init.signal?.addEventListener("abort", () => {
        if (timer !== undefined) clearTimeout(timer);
        activeCount -= 1;
        reject(new DOMException("Aborted", "AbortError"));
      }, { once: true });
    });
  });
  const s1 = createHostSessions(createHostHttp(async () => host1, fetch1), port.agent);
  const ev1: Array<{ kind: string; task?: { question?: { id: string } | null } }> = [];
  const off1 = s1.agent.subscribe(e => ev1.push(e as never));
  const release1 = registerHostSessionScope(id);
  const sock1 = { readyState: WebSocket.OPEN } as WebSocket;
  try {
    await s1.agent.openConversation("local", id);
    reportHostSessionSubscribed(id, sock1, undefined, 2);
    await vi.advanceTimersByTimeAsync(10);

    mode = "hung";
    reportHostSessionEvent(id, sock1, 3);
    // Advance through 800ms + 150ms + 1600ms + 400ms, then inject a rerun event right before the 3200ms timeout!
    await vi.advanceTimersByTimeAsync(6_000);
    reportHostSessionEvent(id, sock1, 3);
    await vi.advanceTimersByTimeAsync(300);
    // Must NEVER exceed 2 concurrent projection GETs even across rerun + patient escalation!
    expect(maxConcurrent).toBeLessThanOrEqual(2);

    // Direct openConversation() catches up to seq 3 -> MUST abort hung patient GET!
    const direct = await s1.agent.openConversation("local", id);
    expect(direct?.question?.id).toBe("first");
    await vi.advanceTimersByTimeAsync(10);
    expect(activeCount).toBe(0);

    // Now seq 4 arrives with 7.5s projection latency -> MUST spawn fresh patient GET and deliver "next"!
    mode = "next7500";
    reportHostSessionEvent(id, sock1, 4);
    await vi.advanceTimersByTimeAsync(16_000);
    expect(ev1.at(-1)?.task?.question?.id).toBe("next");
    expect(maxConcurrent).toBeLessThanOrEqual(2);
  } finally {
    reportHostSessionDisconnected(id, sock1);
    release1();
    off1();
  }

  // Finding 3 (Round 42 P2): On replacement Host B, when the patient reload returns 200 null while
  // a bounded probe is in flight, it MUST emit exactly one `cleared` event (without `keepBinding`)
  // and MUST NOT restart recovery when the cancelled probe rejects with AbortError!
  const hostA = { origin: "http://127.0.0.1:50910", token: "d".repeat(64) };
  const hostB = { origin: "http://127.0.0.1:50909", token: "e".repeat(64) };
  let activeHost = hostA;
  let hostBProjCalls = 0;
  let resolvePatientNull!: (r: Response) => void;
  let boundedProbe4Started = false;
  const fetch2 = vi.fn((url: URL, init?: RequestInit) => {
    if (url.origin === hostB.origin) {
      if (url.pathname.includes("trigger-r42")) return Promise.resolve(Response.json(null));
      hostBProjCalls += 1;
      // Calls 1..3 = attempts 0..2 (all hang until timed out & aborted).
      // Call 4 = patient reload (held until call 5 starts, then returns 200 null!).
      // Call 5 = attempt 3 bounded probe (in flight when call 4 resolves null!).
      if (hostBProjCalls === 4) {
        return new Promise<Response>((resolve, reject) => {
          resolvePatientNull = resolve;
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        });
      }
      if (hostBProjCalls === 5) boundedProbe4Started = true;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });
    }
    return Promise.resolve(Response.json(baseTask));
  });
  const s2 = createHostSessions(createHostHttp(async () => activeHost, fetch2), port.agent);
  const ev2: Array<{ kind: string; conversationId?: string; keepBinding?: boolean }> = [];
  const off2 = s2.agent.subscribe(e => ev2.push(e as never));
  const release2 = registerHostSessionScope(id);
  const sock2 = { readyState: WebSocket.OPEN } as WebSocket;
  try {
    await s2.agent.openConversation("local", id);
    reportHostSessionSubscribed(id, sock2, undefined, 2);
    await vi.advanceTimersByTimeAsync(10);

    activeHost = hostB;
    await s2.agent.openConversation("local", "trigger-r42");
    // Advance past attempts 0 (800ms + 150ms), 1 (1600ms + 400ms), 2 (3200ms) -> patient (call 4) spawns at 6150ms,
    // and attempt 3 bounded probe (call 5) starts at 6150ms + 1000ms = 7150ms!
    await vi.advanceTimersByTimeAsync(7_200);
    expect(resolvePatientNull).toBeTypeOf("function");
    expect(boundedProbe4Started).toBe(true);
    expect(hostBProjCalls).toBe(5);

    // Patient reload confirms missing (200 null) while bounded probe #5 is in flight!
    resolvePatientNull(Response.json(null));
    await vi.advanceTimersByTimeAsync(20_000);

    const clears = ev2.filter(e => e.kind === "cleared" && e.conversationId === id);
    expect(clears).toHaveLength(1);
    expect(clears[0]?.keepBinding).toBeUndefined();
    expect(hostBProjCalls).toBe(5);
  } finally {
    reportHostSessionDisconnected(id, sock2);
    release2();
    off2();
  }

  // Finding 1 (Round 43 P2): prepare() catching up to gate.requested while refresh() is held
  // MUST publish the approval projection to subscribers even when it cancels refresh()!
  const host3 = { origin: "http://127.0.0.1:50908", token: "f".repeat(64) };
  const id3 = "r43-prepare-gate";
  const task3Working = { ...baseTask, conversationId: id3, journalSeq: 2, status: "working" };
  const task3Gate = {
    ...task3Working,
    journalSeq: 4,
    status: "awaiting-review",
    question: { id: "gate-r43", kind: "approve", prompt: "Approve from prepare?" },
  };
  let phase3: "init" | "gate" = "init";
  const fetch3 = vi.fn((_url: URL, init?: RequestInit) => {
    if (phase3 === "init") return Promise.resolve(Response.json(task3Working));
    // Refresh GET (signaled) stays pending; prepare() GET (unsignaled) returns the approval gate!
    if (init?.signal) {
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });
    }
    return Promise.resolve(Response.json(task3Gate));
  });
  const s3 = createHostSessions(createHostHttp(async () => host3, fetch3), port.agent);
  const ev3: Array<{ kind: string; task?: { status?: string; question?: { id: string } | null } }> = [];
  const off3 = s3.agent.subscribe(e => ev3.push(e as never));
  const sock3 = { readyState: WebSocket.OPEN } as WebSocket;
  try {
    await s3.agent.openConversation("local", id3);
    reportHostSessionSubscribed(id3, sock3, undefined, 2);
    await vi.advanceTimersByTimeAsync(10);
    expect(ev3.at(-1)?.task?.status).toBe("working");

    phase3 = "gate";
    reportHostSessionEvent(id3, sock3, 4);
    await vi.advanceTimersByTimeAsync(10);
    // prepare() fetches seq 4, cancels the held refresh, and MUST immediately publish gate-r43 to subscribers!
    const prepared = await s3.prepare({ key: "k-r43", sessionId: id3, folderId: "local", title: "Prep" });
    expect(prepared.question?.id).toBe("gate-r43");
    expect(ev3.at(-1)?.task?.status).toBe("awaiting-review");
    expect(ev3.at(-1)?.task?.question?.id).toBe("gate-r43");
  } finally {
    reportHostSessionDisconnected(id3, sock3);
    off3();
  }

  // Finding 2 (Round 43 P2): Host-switch recovery and replacement-socket catch-up MUST share
  // a single <=2 per-session projection GET budget (never 4 concurrent GETs), then hand off to
  // refresh() for any newer streamed seq once recovery settles!
  const host4A = { origin: "http://127.0.0.1:50907", token: "1".repeat(64) };
  const host4B = { origin: "http://127.0.0.1:50906", token: "2".repeat(64) };
  let activeHost4 = host4A;
  const id4 = "r43-shared-budget";
  const task4A = { ...baseTask, conversationId: id4, journalSeq: 2, title: "Host 4A" };
  const task4BSeq3 = { ...baseTask, conversationId: id4, journalSeq: 3, title: "Host 4B seq 3" };
  const task4BSeq5 = {
    ...baseTask,
    conversationId: id4,
    journalSeq: 5,
    title: "Host 4B seq 5",
    status: "awaiting-review",
    question: { id: "gate-r43-handoff", kind: "approve", prompt: "Handoff?" },
  };
  let active4B = 0;
  let maxConcurrent4B = 0;
  let releasePatient4B!: (r: Response) => void;
  let calls4B = 0;
  const fetch4 = vi.fn((url: URL, init?: RequestInit) => {
    if (url.origin === host4B.origin) {
      if (url.pathname.includes("trigger-r43")) return Promise.resolve(Response.json(null));
      calls4B += 1;
      if (calls4B >= 6) return Promise.resolve(Response.json(task4BSeq5));
      active4B += 1;
      maxConcurrent4B = Math.max(maxConcurrent4B, active4B);
      return new Promise<Response>((resolve, reject) => {
        if (calls4B === 4) {
          releasePatient4B = res => {
            active4B -= 1;
            resolve(res);
          };
        }
        init?.signal?.addEventListener("abort", () => {
          active4B -= 1;
          reject(new DOMException("Aborted", "AbortError"));
        }, { once: true });
      });
    }
    return Promise.resolve(Response.json(task4A));
  });
  const s4 = createHostSessions(createHostHttp(async () => activeHost4, fetch4), port.agent);
  const ev4: Array<{ kind: string; task?: { journalSeq?: number; question?: { id: string } | null } }> = [];
  const off4 = s4.agent.subscribe(e => ev4.push(e as never));
  const release4 = registerHostSessionScope(id4);
  const sock4A = { readyState: WebSocket.OPEN } as WebSocket;
  const sock4B = { readyState: WebSocket.OPEN } as WebSocket;
  try {
    await s4.agent.openConversation("local", id4);
    reportHostSessionSubscribed(id4, sock4A, undefined, 2);
    await vi.advanceTimersByTimeAsync(10);

    // Switch to Host 4B -> starts reloadAfterHostChange. Replacement socket ALSO confirms seq 5!
    activeHost4 = host4B;
    await s4.agent.openConversation("local", "trigger-r43");
    reportHostSessionSubscribed(id4, sock4B, undefined, 5);
    await vi.advanceTimersByTimeAsync(8_000);

    // Concurrent GETs on Host 4B MUST stay <= 2 (NOT 4)!
    expect(maxConcurrent4B).toBeLessThanOrEqual(2);
    expect(releasePatient4B).toBeTypeOf("function");

    // Patient Host-switch reload settles with seq 3 -> publishes seq 3 AND hands off to refresh()
    // which immediately fetches seq 5 approval!
    releasePatient4B(Response.json(task4BSeq3));
    await vi.advanceTimersByTimeAsync(50);
    expect(ev4.at(-1)?.task?.journalSeq).toBe(5);
    expect(ev4.at(-1)?.task?.question?.id).toBe("gate-r43-handoff");
    expect(maxConcurrent4B).toBeLessThanOrEqual(2);
  } finally {
    reportHostSessionDisconnected(id4, sock4B);
    release4();
    off4();
  }

  // Finding 1 (Round 44 P2): When prepare() returns seq 3 during Host-switch recovery while
  // the replacement socket already reported seq 5, cancelling recovery MUST hand off to refresh()
  // so seq 5 approval is delivered even without a follow-up POST!
  const host5A = { origin: "http://127.0.0.1:50905", token: "3".repeat(64) };
  const host5B = { origin: "http://127.0.0.1:50904", token: "4".repeat(64) };
  let activeHost5 = host5A;
  const id5 = "r44-prepare-handoff";
  const task5A = { ...baseTask, conversationId: id5, journalSeq: 2, title: "Host 5A" };
  const task5BSeq3 = { ...baseTask, conversationId: id5, journalSeq: 3, title: "Host 5B seq 3" };
  const task5BSeq5 = {
    ...baseTask,
    conversationId: id5,
    journalSeq: 5,
    title: "Host 5B seq 5",
    status: "awaiting-review",
    question: { id: "gate-r44-prep", kind: "approve", prompt: "Approve?" },
  };
  let host5BRefreshReady = false;
  const fetch5 = vi.fn((url: URL, init?: RequestInit) => {
    if (url.origin === host5B.origin) {
      if (url.pathname.includes("trigger-r44-1")) return Promise.resolve(Response.json(null));
      if (!init?.signal) return Promise.resolve(Response.json(task5BSeq3)); // prepare() GET returns seq 3
      if (host5BRefreshReady) return Promise.resolve(Response.json(task5BSeq5)); // refresh() GET returns seq 5
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });
    }
    return Promise.resolve(Response.json(task5A));
  });
  const s5 = createHostSessions(createHostHttp(async () => activeHost5, fetch5), port.agent);
  const ev5: Array<{ kind: string; task?: { journalSeq?: number; question?: { id: string } | null } }> = [];
  const off5 = s5.agent.subscribe(e => ev5.push(e as never));
  const release5 = registerHostSessionScope(id5);
  const sock5A = { readyState: WebSocket.OPEN } as WebSocket;
  const sock5B = { readyState: WebSocket.OPEN } as WebSocket;
  try {
    await s5.agent.openConversation("local", id5);
    reportHostSessionSubscribed(id5, sock5A, undefined, 2);
    await vi.advanceTimersByTimeAsync(10);

    activeHost5 = host5B;
    await s5.agent.openConversation("local", "trigger-r44-1");
    reportHostSessionSubscribed(id5, sock5B, undefined, 5);
    await vi.advanceTimersByTimeAsync(10);

    host5BRefreshReady = true;
    const prepared5 = await s5.prepare({ key: "k-r44", sessionId: id5, folderId: "local", title: "Prep" });
    expect(prepared5.journalSeq).toBe(3);
    await vi.advanceTimersByTimeAsync(50);
    expect(ev5.at(-1)?.task?.journalSeq).toBe(5);
    expect(ev5.at(-1)?.task?.question?.id).toBe("gate-r44-prep");
  } finally {
    reportHostSessionDisconnected(id5, sock5B);
    release5();
    off5();
  }

  // Finding 2 (Round 44 P2): A delayed 200 null Host-switch recovery response arriving AFTER
  // the replacement socket already confirmed journal events (seq 5) MUST NOT emit `cleared`;
  // it must hand off to refresh() and deliver the now-existing conversation!
  const host6A = { origin: "http://127.0.0.1:50903", token: "5".repeat(64) };
  const host6B = { origin: "http://127.0.0.1:50902", token: "6".repeat(64) };
  let activeHost6 = host6A;
  const id6 = "r44-stale-null";
  const task6A = { ...baseTask, conversationId: id6, journalSeq: 2, title: "Host 6A" };
  const task6BSeq5 = {
    ...baseTask,
    conversationId: id6,
    journalSeq: 5,
    title: "Host 6B created",
    status: "awaiting-review",
    question: { id: "gate-r44-null", kind: "approve", prompt: "Approve on 6B?" },
  };
  let calls6B = 0;
  let releaseOldNull6!: (r: Response) => void;
  const fetch6 = vi.fn((url: URL) => {
    if (url.origin === host6B.origin) {
      if (url.pathname.includes("trigger-r44-2")) return Promise.resolve(Response.json(null));
      calls6B += 1;
      if (calls6B === 1) return new Promise<Response>(resolve => { releaseOldNull6 = resolve; });
      return Promise.resolve(Response.json(task6BSeq5));
    }
    return Promise.resolve(Response.json(task6A));
  });
  const s6 = createHostSessions(createHostHttp(async () => activeHost6, fetch6), port.agent);
  const ev6: Array<{ kind: string; task?: { journalSeq?: number; question?: { id: string } | null } }> = [];
  const off6 = s6.agent.subscribe(e => ev6.push(e as never));
  const release6 = registerHostSessionScope(id6);
  const sock6A = { readyState: WebSocket.OPEN } as WebSocket;
  const sock6B = { readyState: WebSocket.OPEN } as WebSocket;
  try {
    await s6.agent.openConversation("local", id6);
    reportHostSessionSubscribed(id6, sock6A, undefined, 2);
    await vi.advanceTimersByTimeAsync(10);

    activeHost6 = host6B;
    await s6.agent.openConversation("local", "trigger-r44-2");
    await vi.advanceTimersByTimeAsync(10);
    expect(releaseOldNull6).toBeTypeOf("function");

    // Replacement socket confirms seq 5 BEFORE the older 200 null resolves!
    reportHostSessionSubscribed(id6, sock6B, undefined, 5);
    releaseOldNull6(Response.json(null));
    await vi.advanceTimersByTimeAsync(50);

    expect(ev6.some(e => e.kind === "cleared")).toBe(false);
    expect(ev6.at(-1)?.task?.journalSeq).toBe(5);
    expect(ev6.at(-1)?.task?.question?.id).toBe("gate-r44-null");
  } finally {
    reportHostSessionDisconnected(id6, sock6B);
    release6();
    off6();
  }

  // Finding 1 (Round 45 P2): When prepare() for an addressed conversation receives a retired
  // Host A 201 AFTER switching to Host B (with no cached Host B baseline yet), it MUST recheck
  // Host B and return Host B's existing conversation (or create on Host B) instead of throwing!
  const host7A = { origin: "http://127.0.0.1:50901", token: "7".repeat(64) };
  const host7B = { origin: "http://127.0.0.1:50900", token: "8".repeat(64) };
  let activeHost7 = host7A;
  const id7 = "r45-retired-201";
  const task7B = { ...baseTask, conversationId: id7, id: id7, journalSeq: 4, title: "Existing on Host 7B" };
  let releasePost7A!: (r: Response) => void;
  const fetch7 = vi.fn((url: URL, init?: RequestInit) => {
    if (url.origin === host7A.origin && init?.method === "POST") {
      return new Promise<Response>(resolve => { releasePost7A = resolve; });
    }
    if (url.origin === host7B.origin && url.pathname.includes(id7)) {
      return Promise.resolve(Response.json(task7B));
    }
    return Promise.resolve(Response.json(null));
  });
  const s7 = createHostSessions(createHostHttp(async () => activeHost7, fetch7), port.agent);
  const prep7 = s7.prepare({ key: id7, sessionId: id7, folderId: "local", title: "Created" });
  await vi.advanceTimersByTimeAsync(10);
  expect(releasePost7A).toBeTypeOf("function");

  activeHost7 = host7B;
  await s7.agent.openConversation("local", "trigger-r45");
  releasePost7A(Response.json({ ...baseTask, conversationId: id7, id: id7, title: "Retired A 201" }, { status: 201 }));
  const resolved7 = await prep7;
  expect(resolved7.title).toBe("Existing on Host 7B");

  // Finding 2 (Round 46 P2): prepare() WITHOUT sessionId (brand-new conversation) receiving a
  // retired Host A 201 after switching to Host B MUST retry empty-session creation on Host B!
  const host8A = { origin: "http://127.0.0.1:50899", token: "9".repeat(64) };
  const host8B = { origin: "http://127.0.0.1:50898", token: "a".repeat(64) };
  let activeHost8 = host8A;
  let releasePost8A!: (r: Response) => void;
  let host8BPosts = 0;
  const fetch8 = vi.fn((url: URL, init?: RequestInit) => {
    if (url.origin === host8A.origin && init?.method === "POST") {
      return new Promise<Response>(resolve => { releasePost8A = resolve; });
    }
    if (url.origin === host8B.origin && init?.method === "POST") {
      host8BPosts += 1;
      return Promise.resolve(Response.json({ ...baseTask, id: "new-on-8b", conversationId: "new-on-8b", title: "Created on Host 8B" }, { status: 201 }));
    }
    return Promise.resolve(Response.json(null));
  });
  const s8 = createHostSessions(createHostHttp(async () => activeHost8, fetch8), port.agent);
  const prep8 = s8.prepare({ key: "brand-new-r46", folderId: "local", title: "Brand New" });
  await vi.advanceTimersByTimeAsync(10);
  expect(releasePost8A).toBeTypeOf("function");

  activeHost8 = host8B;
  await s8.agent.openConversation("local", "trigger-r46-new");
  releasePost8A(Response.json({ ...baseTask, id: "stale-on-8a", conversationId: "stale-on-8a", title: "Stale 8A" }, { status: 201 }));
  const resolved8 = await prep8;
  expect(resolved8.conversationId).toBe("new-on-8b");
  expect(resolved8.title).toBe("Created on Host 8B");
  expect(host8BPosts).toBe(1);

  // Finding 1 (Round 46 P2): A retired Host A acknowledging POST /turns (202 accepted) AFTER
  // switching to Host B MUST throw instead of reporting false success (preserving the user's draft)
  // and MUST NOT blindly resend the turn to Host B!
  const host9A = { origin: "http://127.0.0.1:50897", token: "b".repeat(64) };
  const host9B = { origin: "http://127.0.0.1:50896", token: "c".repeat(64) };
  let activeHost9 = host9A;
  const id9 = "r46-retired-post";
  let releaseTurn9A!: (r: Response) => void;
  let host9BTurnPosts = 0;
  const fetch9 = vi.fn((url: URL, init?: RequestInit) => {
    if (url.origin === host9A.origin && init?.method === "POST") {
      return new Promise<Response>(resolve => { releaseTurn9A = resolve; });
    }
    if (url.origin === host9B.origin && init?.method === "POST") {
      host9BTurnPosts += 1;
      return Promise.resolve(Response.json({ kind: "accepted" }, { status: 202 }));
    }
    return Promise.resolve(Response.json(null));
  });
  const s9 = createHostSessions(createHostHttp(async () => activeHost9, fetch9), port.agent);
  const sock9A = { readyState: WebSocket.OPEN } as WebSocket;
  try {
    await s9.agent.openConversation("local", "seed-9a");
    reportHostSessionSubscribed(id9, sock9A, undefined, 2);
    const sendPromise = s9.send(id9, undefined, { text: "Important prompt", mentions: [], attachments: [] }, () => true);
    await vi.advanceTimersByTimeAsync(10);
    expect(releaseTurn9A).toBeTypeOf("function");

    // Switch to Host 9B while Host 9A's POST /turns is in flight, then release Host 9A's 202 accepted!
    activeHost9 = host9B;
    await s9.agent.openConversation("local", "trigger-r46-post");
    releaseTurn9A(Response.json({ kind: "accepted" }, { status: 202 }));

    await expect(sendPromise).rejects.toThrow(/Host connection changed/i);
    expect(host9BTurnPosts).toBe(0);
  } finally {
    reportHostSessionDisconnected(id9, sock9A);
  }
});

it("overlays live step.progress statusText and outline onto the active generation step and clears on completion", async () => {
  const { port } = await renderShell();
  let taskState: Record<string, unknown> = {
    id: "turn-gen-1",
    conversationId: sessionId,
    journalSeq: 4,
    title: "Dota 2 PPT",
    folderId: "local",
    documentType: "pptx",
    status: "working",
    phase: "Expanding slides",
    steps: [
      { id: "turn-gen-1:1", label: "Model request", state: "done" },
      { id: "turn-gen-1:1:gen:1", label: "Expanding slides", state: "active" },
    ],
    messages: [{ id: "m1", role: "user", text: "Dota 2 PPT", createdAt: 1 }],
    suggestion: null,
    question: null,
  };
  const fetchMock = vi.fn(async () => Response.json(taskState));
  const sessions = createHostSessions(createHostHttp(connection, fetchMock), port.agent);
  const events: Array<{ kind: string; task?: { status?: string; steps?: Array<{ id: string; detail?: string }>; outline?: Array<{ slide: number; title: string; state: string | null }> } }> = [];
  const off = sessions.agent.subscribe(e => events.push(e as never));
  try {
    await sessions.agent.openConversation("local", sessionId);
    subscribe(() => null);
    const sock = await enter();
    await receive(sock, journal(4));
    await act(async () => {});

    await receive(sock, {
      type: "step.progress",
      sessionId,
      turnId: "turn-gen-1",
      stepId: "turn-gen-1:1:gen:1",
      statusText: "Still waiting on image provider (asset 1/2, elapsed 25s)",
      outline: [
        { slide: 1, title: "Patch 7.39 Overview", state: "ready" },
        { slide: 2, title: "Hero Balance Shifts", state: "generating" },
      ],
    });
    await waitFor(() => {
      const latest = events.at(-1)?.task;
      expect(latest?.steps?.[1]?.detail).toBe("Still waiting on image provider (asset 1/2, elapsed 25s)");
      expect(latest?.outline).toEqual([
        { slide: 1, title: "Patch 7.39 Overview", state: "ready" },
        { slide: 2, title: "Hero Balance Shifts", state: "generating" },
      ]);
    });

    // Completion clears ephemeral overlays and relies on durable projection.
    taskState = {
      ...taskState,
      journalSeq: 5,
      status: "done",
      outcome: "completed",
      steps: [
        { id: "turn-gen-1:1", label: "Model request", state: "done" },
        { id: "turn-gen-1:1:gen:1", label: "Wrote 2 validated slides", state: "done" },
      ],
      outline: [
        { slide: 1, title: "Patch 7.39 Overview", state: "ready" },
        { slide: 2, title: "Hero Balance Shifts", state: "ready" },
      ],
    };
    await receive(sock, {
      type: "session.event",
      sessionId,
      event: { schemaVersion: 1, sessionId, seq: 5, at: 5, type: "turn.end", payload: { turnId: "turn-gen-1", outcome: "completed" } },
    });
    await waitFor(() => {
      const latest = events.at(-1)?.task;
      expect(latest?.status).toBe("done");
      expect(latest?.steps?.[1]?.detail).toBeUndefined();
      expect(latest?.outline?.[1]?.state).toBe("ready");
    });
  } finally {
    off();
  }
});
