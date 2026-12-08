import { act, cleanup, fireEvent, renderHook, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ClientStreamMsg } from "@officedex/contracts/stream-protocol";
import { attachmentEditTimeoutMs } from "@officedex/contracts/editor-bridge";
import { subscribeHostEditorTools, type ActiveClientEditor } from "../../services/hostEditorTools";
import { createHostHttp } from "../../services/hostHttp";
import { createHostSessions, reportHostSessionDisconnected, withHostSessions } from "../../services/hostSessions";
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
  expect(stage.queryByRole("img")).toBeNull();

  await receive(stream, slide("\u4e2d".repeat(400_000)));
  expect(stage.getByRole("alert")).toHaveTextContent("Slide 3 is too large for live preview.");

  await receive(stream, slide("renderable", { slideIndex: 3 }));
  await stage.findByRole("img", { name: "Slide 4" });
  expect(stage.queryByRole("alert")).toBeNull();

  await receive(stream, slide("", { slideIndex: 4, svg: undefined, reason: "svg-too-large" }));
  expect(stage.getByRole("alert")).toHaveTextContent("Slide 5 is too large for live preview.");
  stream.close();
  const reconnect = await enter(2);
  await receive(reconnect, slide("after reconnect", { slideIndex: 5 }));
  await stage.findByRole("img", { name: "Slide 6" });
  expect(stage.queryByRole("alert")).toBeNull();

  const ended = (seq: number, turnId: string) => ({
    ...journal(seq), event: { ...journal(seq).event, type: "turn.end", payload: { turnId, outcome: "completed" } },
  });
  await receive(reconnect, ended(2, "unrelated-task"));
  expect(stage.getByRole("img", { name: "Slide 6" })).toBeVisible();
  await receive(reconnect, ended(3, task.id));
  expect(stage.queryByRole("img")).toBeNull();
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

it.each(["Apply", "Apply before metadata settles", "Stop", "Stop after dispatch", "Dispatch fails", "Retry lookup"])(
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
    body: { title: expect.any(String), folderId, documentType: "docx" },
  }]);
  await receive(stream, { ...journal(1), event: { ...journal(1).event, sessionId: "other" } });
  expect(posts()).toHaveLength(1);
  await receive(stream, journal(1));
  await waitFor(() => expect(posts()[1]).toEqual({
    method: "POST", path: `/v1/sessions/${sessionId}/turns`,
    body: { messageId: expect.any(String), text: "Replace the opening sentence.", mentions: [targetFileId], approvalMode: "auto" },
  }));
  if (action === "Retry lookup") {
    const retry = await shell.view.findByRole("button", { name: "Retry lookup" });
    await act(async () => { fireEvent.click(retry); });
    await waitFor(() => expect(posts()[2]).toEqual({
      method: "POST", path: `/v1/sessions/${sessionId}/turns`,
      body: { messageId: expect.any(String), text: "Retry the source lookup for the previous request.", mentions: [] },
    }));
    expect(legacyRetry).not.toHaveBeenCalled();
    return;
  }
  const option = await shell.view.findByRole("button", { name: "Apply" });
  const form = option.closest("form")!;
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
  } else {
    await act(async () => { fireEvent.click(option); });
    await act(async () => { fireEvent.click(form.querySelector('button[type="submit"]')!); });
    await waitFor(() => expect(posts()[2]).toEqual({
      method: "POST", path: `/v1/sessions/${sessionId}/gates/gate-a/resolve`,
      body: { messageId: expect.any(String), optionId: "approve" },
    }));
    if (action === "Dispatch fails") {
      const retry = await waitFor(() => {
        const button = shell.view.container.querySelector('[data-act="task-retry"][data-id="run-a"]');
        if (!button) throw new Error("The failed Host turn has not rendered");
        return button;
      });
      await act(async () => { fireEvent.click(retry); });
      await waitFor(() => expect(shell.view.getAllByText(/Inspect the document before retrying/).length).toBeGreaterThan(1));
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
    ["/v1/sessions", { title: workbook.name, folderId: workbook.folderId, documentType: "xlsx" }],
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
      ...(documentType === "pptx" && { approvalMode: "auto" }) },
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
  const menu = await shell.view.findByRole("listbox", { name: "Template Skills" });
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
    body: { id: draftId, title: text, folderId: project.id, ...(documentType ? { documentType } : {}) },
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
