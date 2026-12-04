import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ClientStreamMsg } from "@officedex/contracts/stream-protocol";
import { subscribeHostEditorTools, type ActiveClientEditor } from "../../services/hostEditorTools";
import { createHostHttp } from "../../services/hostHttp";
import { createHostSessions, reportHostSessionDisconnected, withHostSessions } from "../../services/hostSessions";
import type { AgentTask } from "../../shared/uiPort";
import { createTestCanvasAdapter } from "../editor/testCanvasAdapter";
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

  constructor(readonly url: URL) { sockets.push(this); }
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
  for (const dispose of disposers.splice(0)) dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("uses App conversation scope and its mounted canvas, then switches the Host subscription on navigation", async () => {
  const canvas = createTestCanvasAdapter();
  const executeClientTool = vi.fn(async () => ({ noChanges: true }));
  const shell = await renderShell({ canvas: Object.assign(canvas.adapter, { executeClientTool }), hostConnection: connection });
  expect(sockets).toHaveLength(0);
  await shell.dispatch({ type: "open-local-file", fileId: targetFileId });
  expect(sockets).toHaveLength(0);
  await shell.dispatch({ type: "resume-chat",
    chat: { folderId: "folder-launch", conversationId: sessionId }, fileId: targetFileId });
  const first = await enter();
  expect(first.url.href).toBe("ws://127.0.0.1:50123/v1/stream");
  expect(first.messages).toEqual([{ type: "auth", token: credentials.token }, { type: "session.subscribe", sessionId }]);
  expect(canvas.mount).toHaveBeenCalledWith(shell.canvasHost());
  expect(canvas.show).toHaveBeenCalledWith(expect.objectContaining({ id: targetFileId }), expect.anything());
  await receive(first, command("wrong-scope", { sessionId: "conversation-b" }));
  await receive(first, command("wrong-file", { targetFileId: "file-brief" }));
  await receive(first, command("right-file"));
  expect(executeClientTool.mock.calls).toEqual([[targetFileId, "right-file", {
    tool: "word.replaceSelection", args: { text: "Revised" },
  }]]);
  expect(first.messages.slice(2)).toEqual([
    expect.objectContaining({ callId: "wrong-file", ok: false, error: expect.objectContaining({ code: "editor-unavailable" }) }),
    { type: "client_tool.result", callId: "right-file", ok: true, result: { noChanges: true } },
  ]);

  await shell.dispatch({ type: "resume-chat",
    chat: { folderId: "folder-launch", conversationId: "conversation-b" }, fileId: targetFileId });
  const second = await enter(1);
  expect(first.messages.at(-1)).toEqual({ type: "session.unsubscribe", sessionId });
  expect(first.readyState).toBe(3);
  expect(second.messages.at(-1)).toEqual({ type: "session.subscribe", sessionId: "conversation-b" });
  await receive(first, command("old-socket"));
  expect(executeClientTool).toHaveBeenCalledTimes(1);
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
  const socket = await enter();
  expect(socket.messages.at(-1)).toEqual({ type: "session.subscribe", sessionId });
  await receive(socket, command("local-doc"));
  expect(executeClientTool).toHaveBeenCalledWith(targetFileId, "local-doc", expect.anything());
  await shell.dispatch({ type: "open-local-file", fileId: "file-brief" });
  expect(socket.readyState).toBe(3);
  expect(sockets).toHaveLength(1);
});

it.each(["Apply", "Apply before metadata settles", "Stop", "Stop after dispatch", "Dispatch fails"])(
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
  const stream = await enter();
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
    body: { messageId: expect.any(String), text: "Replace the opening sentence.", mentions: [targetFileId] },
  }));
  const option = await shell.view.findByRole("button", { name: "Apply" });
  const form = option.closest("form")!;
  if (action === "Stop" || action === "Stop after dispatch") {
    await act(async () => { fireEvent.click(form.querySelector('[data-act="task-stop"]')!); });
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
  await receive(await enter(), journal(1));
  await waitFor(() => expect(posts).toEqual([
    ["/v1/files", { path: "/fixture/Product.gif", folderId: workbook.folderId }],
    ["/v1/sessions", { title: workbook.name, folderId: workbook.folderId, documentType: "xlsx" }],
    [`/v1/sessions/${sessionId}/turns`, {
      messageId: expect.any(String), text: "Insert these images: @Logo.png",
      mentions: [workbook.id, image.id], attachments: [{ fileId: imported.id, name: imported.name }],
    }],
  ]));
  expect(droppedPath).toHaveBeenCalledOnce();
  expect(legacySend).not.toHaveBeenCalled();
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
  expect(second.messages).toEqual([
    { type: "auth", token: credentials.token }, { type: "session.subscribe", sessionId, afterSeq: 4 },
  ]);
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
  expect(second.messages).toHaveLength(2);
  expect(first.messages).toHaveLength(2);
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
  expect(socket.messages.slice(2)).toEqual([{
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
  expect(first.messages.slice(2)).toEqual([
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
    expect(socket.messages).toHaveLength(2);
    await receive(socket, command("oversized"));
    expect(socket.messages.at(-1)).toMatchObject({
      type: "client_tool.result", callId: "oversized", ok: false, error: { code: "result-too-large" },
    });
  } finally {
    now.mockRestore();
  }
});
