import { afterEach, expect, it, vi } from "vitest";
import { waitFor } from "@testing-library/react";
import { Blob as NodeBlob } from "node:buffer";
import type { KitViewEvent, KitViewPort, KitViewSession } from "@officedex/contracts/editor-bridge";
import type { FileMeta, ImagePort } from "../shared/uiPort";
import { createShellCanvas } from "../shell/port/createShellCanvas";

afterEach(() => vi.unstubAllGlobals());

function file(id: string): FileMeta {
  return { id, type: "doc", name: "same.docx", folderId: "folder", pinned: false, dirty: false,
    createdAt: 1, updatedAt: 1, lastOpenedAt: null };
}
function host(images?: ImagePort) {
  const observers = new Set<(event: KitViewEvent) => void>();
  const editor = {
    open: vi.fn<KitViewPort["open"]>(async fileId => ({ fileId, sessionId: `s-${fileId}`, suite: "document" })),
    openDemo: vi.fn<NonNullable<KitViewPort["openDemo"]>>(),
    openLiveStage: vi.fn<NonNullable<KitViewPort["openLiveStage"]>>(),
    cancelLiveStageOpen: vi.fn<NonNullable<KitViewPort["cancelLiveStageOpen"]>>(async () => {}),
    close: vi.fn<KitViewPort["close"]>(async () => {}), discard: vi.fn(async () => {}),
    saveCopy: vi.fn(async () => ({ filePath: "/tmp/copy.docx" })),
    importDisk: vi.fn(async () => {}), timeline: vi.fn(async () => []),
    importTimeline: vi.fn<KitViewPort["importTimeline"]>(async () => ({ fileId: "deck", sessionId: "snap", suite: "presentation" })),
    command: vi.fn<KitViewPort["command"]>(async () => ({ complete: true })),
    onEvent(callback: (event: KitViewEvent) => void) {
      observers.add(callback);
      return () => { observers.delete(callback); };
    },
  } satisfies KitViewPort;
  const activate = vi.fn();
  vi.stubGlobal("documents", { editor, connect: vi.fn(), activate });
  const canvas = createShellCanvas(images)!;
  const container = document.body.appendChild(document.createElement("main"));
  canvas.mount(container);
  return { editor, canvas, container, activate, observers,
    emit: (event: KitViewEvent) => { for (const callback of observers) callback(event); },
    close: () => { canvas.unmount(); container.remove(); } };
}

it("merges contiguous pending sheet batches into one native write", async () => {
  const { canvas, editor, emit, close } = host();
  try {
    editor.openLiveStage.mockResolvedValue({ fileId: "live", sessionId: "live", suite: "sheet" });
    canvas.showLiveWorkbookStage!({ taskId: "batch", statusText: "", regions: [1, 3, 5].map(start => ({
      sequence: start, region: { kind: "rows", sheet: "A", index: 0, start, rows: [[String(start)], [String(start + 1)]] },
    })) });
    await waitFor(() => expect(editor.openLiveStage).toHaveBeenCalled());
    emit({ type: "state", sessionId: "live", dirty: false });
    await waitFor(() => expect(editor.command).toHaveBeenCalledWith("live", expect.objectContaining({
      method: "stage.applySheetRegion", region: expect.objectContaining({ start: 1, rows: ["1","2","3","4","5","6"].map(v => [v]) }),
    })));
    expect(editor.command).toHaveBeenCalledTimes(1);
  } finally { close(); }
});

it("holds later partials outside Word.run until their section has focus", async () => {
  const { canvas, editor, emit, close } = host();
  try {
    editor.openLiveStage.mockResolvedValue({ fileId: "live", sessionId: "live", suite: "document" });
    const entry = (sequence: number, index: number, partial: boolean) => ({ sequence, op: {
      kind: "block" as const, blockId: `s${Math.floor(index / 1000)}-b1`, index, partial,
      block: { type: "paragraph" as const, text: String(sequence) },
    } });
    const base = { taskId: "outline", statusText: "" };
    canvas.showLiveDocumentStage!({ ...base, blocks: [
      { sequence: 1, op: { kind: "meta", title: "Plan", outline: ["A", "B", "C"] } },
      entry(2, 2001, true), entry(3, 2001, true), entry(4, 1, true),
    ] });
    await waitFor(() => expect(editor.openLiveStage).toHaveBeenCalled());
    emit({ type: "state", sessionId: "live", dirty: false });
    await waitFor(() => expect(editor.command).toHaveBeenCalledWith("live", expect.objectContaining({ op: entry(4, 1, true).op })));
    expect(editor.command).toHaveBeenCalledTimes(2);
    canvas.showLiveDocumentStage!({ ...base, blocks: [entry(5, 2001, false)] });
    await waitFor(() => expect(editor.command).toHaveBeenCalledWith("live", expect.objectContaining({ op: entry(5, 2001, false).op })));
  } finally { close(); }
});

function recording(id: string): KitViewSession {
  return { fileId: id, sessionId: id, suite: "presentation" };
}

it("refreshes a changed image without allowing an earlier read to replace it", async () => {
  const older = Promise.withResolvers<Blob>();
  const readFile = vi.fn<ImagePort["readFile"]>().mockResolvedValueOnce(new Blob())
    .mockReturnValueOnce(older.promise).mockResolvedValueOnce(new Blob());
  const create = vi.fn().mockReturnValueOnce("blob:first").mockReturnValueOnce("blob:latest");
  const revoke = vi.fn();
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = create;
    static revokeObjectURL = revoke;
  });
  const { canvas, container, close } = host({ readFile, importReference: vi.fn(), readPath: vi.fn(), saveCopy: vi.fn() });
  try {
    canvas.show({ ...file("picture"), name: "picture.gif", type: "image" });
    await waitFor(() => expect(container.querySelector("img")?.src).toBe("blob:first"));
    canvas.invalidate!("picture");
    canvas.invalidate!("picture");
    await waitFor(() => expect(container.querySelector("img")?.src).toBe("blob:latest"));
    older.resolve(new Blob());
    await older.promise;
    expect(container.querySelectorAll("img")).toHaveLength(1);
    expect(create).toHaveBeenCalledTimes(2);
    expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:first");
  } finally { close(); }
  expect(revoke).toHaveBeenCalledWith("blob:latest");
});

it("checks the on-screen image against disk on save, including same-size replacements", async () => {
  const blob = (text: string) => new NodeBlob([text]) as unknown as Blob;
  const readFile = vi.fn<ImagePort["readFile"]>().mockResolvedValueOnce(blob("first"))
    .mockResolvedValueOnce(blob("first")).mockResolvedValueOnce(blob("other")).mockRejectedValueOnce(new Error("missing"));
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = () => "blob:version";
    static revokeObjectURL = vi.fn();
  });
  const { canvas, container, close } = host({ readFile, importReference: vi.fn(), readPath: vi.fn(), saveCopy: vi.fn() });
  try {
    canvas.show({ ...file("pic"), type: "image", name: "pic.png" });
    await waitFor(() => expect(container.querySelector("img")).not.toBeNull());
    container.querySelector("img")!.dispatchEvent(new Event("load"));
    await expect(canvas.save("pic")).resolves.toBeUndefined();
    await expect(canvas.save("pic")).rejects.toThrow("changed on disk");
    await expect(canvas.save("pic")).rejects.toThrow("missing");
  } finally { close(); }
});

it("reports decode and read failures and ignores a read that returns after unmount", async () => {
  const late = Promise.withResolvers<Blob>();
  const create = vi.fn(() => "blob:invalid");
  const revoke = vi.fn();
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = create;
    static revokeObjectURL = revoke;
  });
  const readFile = vi.fn<ImagePort["readFile"]>().mockResolvedValueOnce(new Blob())
    .mockRejectedValueOnce(new Error("missing")).mockReturnValueOnce(late.promise);
  const { canvas, container, close } = host({ readFile, importReference: vi.fn(), readPath: vi.fn(), saveCopy: vi.fn() });
  const failure = vi.fn();
  canvas.onFileFailure!(failure);
  try {
    canvas.show({ ...file("pic"), type: "image", name: "pic.png" });
    await waitFor(() => expect(container.querySelector("img")).not.toBeNull());
    container.querySelector("img")!.dispatchEvent(new Event("error"));
    expect(failure).toHaveBeenCalledWith("pic", expect.objectContaining({ detail: expect.stringContaining("decoded") }));
    canvas.invalidate!("pic");
    await waitFor(() => expect(failure).toHaveBeenCalledWith("pic", expect.objectContaining({ detail: "missing" })));
    canvas.invalidate!("pic");
  } finally { close(); }
  late.resolve(new Blob());
  await late.promise;
  expect(create).toHaveBeenCalledTimes(1);
  expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:invalid");
});

it("restarts a recording for a new timestamp after disposing its previous session", async () => {
  const { canvas, editor, container, emit, observers, close } = host();
  const releaseFirst = Promise.withResolvers<void>();
  editor.openDemo.mockResolvedValueOnce(recording("demo-first")).mockResolvedValueOnce(recording("demo-second"));
  editor.close.mockReturnValueOnce(releaseFirst.promise);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json([{ op: "slide.begin", slide: 1, seq: 1 }])));
  const start = (demoStartedAt: string) => canvas.showFileless!({ demo: true, demoStartedAt });
  const frame = (id: string) => container.querySelector(`iframe[src*="session=${id}&"]`);
  try {
    start("first");
    await waitFor(() => expect(frame("demo-first")).not.toBeNull());
    emit({ type: "state", sessionId: "demo-first", dirty: false });
    await waitFor(() => expect(container.querySelector("[data-replay-complete=true]")).not.toBeNull());
    start("first");
    expect(editor.openDemo).toHaveBeenCalledOnce();
    expect(frame("demo-first")).not.toBeNull();

    start("second");
    await waitFor(() => expect(editor.close).toHaveBeenCalledExactlyOnceWith("demo-first"));
    expect(frame("demo-first")).toBeNull();
    expect(observers.size).toBe(1);
    expect(editor.openDemo).toHaveBeenCalledOnce();

    releaseFirst.resolve();
    await waitFor(() => expect(frame("demo-second")).not.toBeNull());
    expect(container.querySelectorAll("iframe")).toHaveLength(1);
    emit({ type: "state", sessionId: "demo-second", dirty: false });
    await waitFor(() => expect(container.querySelector("[data-replay-complete=true]")).not.toBeNull());
    expect(editor.command.mock.calls.map(([session, command]) => [session, command.method])).toEqual([
      ["demo-first", "demo.step"], ["demo-second", "demo.step"],
    ]);
  } finally {
    releaseFirst.resolve();
    close();
  }
  await waitFor(() => expect(editor.close.mock.calls).toEqual([["demo-first"], ["demo-second"]]));
  expect(observers.size).toBe(0);
});

it("closes a superseded opening before attaching the latest recording", async () => {
  const { canvas, editor, container, observers, close } = host();
  const opening = Promise.withResolvers<KitViewSession>();
  editor.openDemo.mockReturnValueOnce(opening.promise).mockResolvedValueOnce(recording("demo-latest"));
  const start = (demoStartedAt: string) => canvas.showFileless!({ demo: true, demoStartedAt });
  try {
    start("first");
    await waitFor(() => expect(editor.openDemo).toHaveBeenCalledOnce());
    start("second");
    start("latest");
    expect(container.querySelector("iframe")).toBeNull();
    opening.resolve(recording("demo-stale"));
    await waitFor(() => expect(container.querySelector('iframe[src*="session=demo-latest&"]')).not.toBeNull());
    expect(editor.close).toHaveBeenCalledExactlyOnceWith("demo-stale");
    expect(editor.openDemo).toHaveBeenCalledTimes(2);
    expect(container.querySelectorAll("iframe")).toHaveLength(1);
    expect(observers.size).toBe(2);
  } finally {
    opening.resolve(recording("demo-stale"));
    close();
  }
  await waitFor(() => expect(editor.close.mock.calls).toEqual([["demo-stale"], ["demo-latest"]]));
  expect(observers.size).toBe(0);
});

it("restarts without waiting for an old frame to answer its pending step", async () => {
  const { canvas, editor, container, emit, close } = host();
  const step = Promise.withResolvers<unknown>();
  editor.openDemo.mockResolvedValueOnce(recording("demo-pending")).mockResolvedValueOnce(recording("demo-new"));
  editor.command.mockReturnValueOnce(step.promise);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json([
    { op: "slide.begin", slide: 1, seq: 1 },
    { op: "slide.begin", slide: 2, seq: 2 },
  ])));
  try {
    canvas.showFileless!({ demo: true, demoStartedAt: "pending" });
    await waitFor(() => expect(container.querySelector("iframe")).not.toBeNull());
    emit({ type: "state", sessionId: "demo-pending", dirty: false });
    await waitFor(() => expect(editor.command).toHaveBeenCalledOnce());

    canvas.showFileless!({ demo: true, demoStartedAt: "new" });
    await waitFor(() => expect(container.querySelector('iframe[src*="session=demo-new&"]')).not.toBeNull());
    expect(editor.close).toHaveBeenCalledExactlyOnceWith("demo-pending");
    step.resolve({ complete: true });
    emit({ type: "state", sessionId: "demo-new", dirty: false });
    await waitFor(() => expect(container.querySelector("[data-replay-complete=true]")).not.toBeNull());
    expect(editor.command.mock.calls.map(([id]) => id)).toEqual(["demo-pending", "demo-new", "demo-new"]);
  } finally {
    step.resolve({ complete: true });
    close();
  }
  await waitFor(() => expect(editor.close.mock.calls).toEqual([["demo-pending"], ["demo-new"]]));
});

it("retains same-named documents across tab switches and saves only the requested active session", async () => {
  const { canvas, editor, activate, container, emit, close } = host();
  try {
    const selection = vi.fn();
    canvas.onSelection(selection);
    canvas.show(file("first"));
    await waitFor(() => expect(activate).toHaveBeenLastCalledWith("s-first"));
    emit({ type: "state", sessionId: "s-first", dirty: true });
    canvas.show(file("second"));
    await waitFor(() => expect(activate).toHaveBeenLastCalledWith("s-second"));
    emit({ type: "state", sessionId: "s-second", dirty: false });
    emit({ type: "selection", sessionId: "s-first", hasSelection: true, summary: "first text", revision: 1 });
    expect(selection).toHaveBeenLastCalledWith(null);
    await expect(canvas.save("first")).rejects.toThrow("not ready");
    expect(editor.command).not.toHaveBeenCalled();
    await canvas.save("second");
    expect(editor.command).toHaveBeenCalledExactlyOnceWith("s-second", { id: expect.any(String), method: "saveIntent" });
    canvas.show(file("first"));
    expect(editor.open).toHaveBeenCalledTimes(2);
    expect(container.querySelectorAll("iframe:not([hidden])")).toHaveLength(1);
    expect(selection).toHaveBeenLastCalledWith(expect.objectContaining({ fileId: "first" }));
    editor.command.mockResolvedValueOnce({ complete: false });
    await expect(canvas.save("first")).rejects.toThrow("complete save");
  } finally { close(); }
});

it("closes a late session after unmount without attaching a frame", async () => {
  const { canvas, editor, container, close } = host();
  const opening = Promise.withResolvers<KitViewSession>();
  editor.open.mockReturnValueOnce(opening.promise);
  canvas.show(file("old"));
  close();
  opening.resolve({ fileId: "old", sessionId: "late", suite: "document" });
  await waitFor(() => expect(editor.close).toHaveBeenCalledExactlyOnceWith("late"));
  expect(container.querySelector("iframe")).toBeNull();
});

it("does not import attachment revisions into a dirty or newly dirty editor", async () => {
  const { canvas, editor, container, emit, close } = host();
  try {
    canvas.show(file("doc"));
    await waitFor(() => expect(container.querySelector("iframe")).toBeTruthy());
    canvas.invalidate!("doc", { whenClean: true });
    emit({ type: "state", sessionId: "s-doc", dirty: true });
    canvas.invalidate!("doc", { whenClean: true });
    expect(editor.importDisk).not.toHaveBeenCalled();
    emit({ type: "state", sessionId: "s-doc", dirty: false });
    expect(editor.importDisk).not.toHaveBeenCalled();
    canvas.invalidate!("doc", { whenClean: true });
    expect(editor.importDisk).toHaveBeenCalledExactlyOnceWith("s-doc", { whenClean: true });
  } finally { close(); }
});

it("waits for the reviewed document to reload before locating the edited paragraph", async () => {
  const { canvas, editor, emit, activate, close } = host();
  const loading = Promise.withResolvers<void>();
  editor.importDisk.mockReturnValueOnce(loading.promise);
  try {
    canvas.show(file("doc"));
    await waitFor(() => expect(activate).toHaveBeenLastCalledWith("s-doc"));
    emit({ type: "state", sessionId: "s-doc", dirty: false });
    canvas.invalidate!("doc", { whenClean: true });
    const location = { kind: "word", paragraph: 2 } as const;
    const located = canvas.locateReview!("doc", location, "Updated paragraph");
    await Promise.resolve();
    expect(editor.importDisk).toHaveBeenCalledExactlyOnceWith("s-doc", { whenClean: true });
    expect(editor.command).not.toHaveBeenCalled();
    loading.resolve();
    await located;
    expect(editor.command).toHaveBeenCalledExactlyOnceWith("s-doc",
      expect.objectContaining({ method: "review.locate", location, text: "Updated paragraph" }));
  } finally { loading.resolve(); close(); }
});

it("applies a conversation toolbar requested before the original file frame is ready", async () => {
  const { canvas, editor, activate, emit, close } = host();
  try {
    canvas.show(file("one"), { toolbarProfile: "full" });
    canvas.show(file("one"), { toolbarProfile: "compact" });
    await waitFor(() => expect(activate).toHaveBeenLastCalledWith("s-one"));
    expect(editor.command).not.toHaveBeenCalled();
    emit({ type: "state", sessionId: "s-one", dirty: false });
    await waitFor(() => expect(editor.command).toHaveBeenCalledExactlyOnceWith("s-one",
      expect.objectContaining({ method: "setToolbar", mode: "compact" })));
    canvas.show(file("one"), { toolbarProfile: "full" });
    await waitFor(() => expect(editor.command).toHaveBeenLastCalledWith("s-one",
      expect.objectContaining({ method: "setToolbar", mode: "full" })));
    expect(editor.open).toHaveBeenCalledTimes(1);
  } finally { close(); }
});

it("coalesces disk changes during open and preserves save copy after a refresh conflict", async () => {
  const { canvas, editor, activate, emit, close } = host();
  try {
    canvas.show(file("draft"));
    canvas.invalidate!("draft");
    canvas.invalidate!("draft");
    await waitFor(() => expect(activate).toHaveBeenLastCalledWith("s-draft"));
    expect(editor.importDisk).not.toHaveBeenCalled();
    editor.importDisk.mockRejectedValueOnce(new Error("Unsaved edits conflict with disk"));
    emit({ type: "state", sessionId: "s-draft", dirty: true });
    await waitFor(() => expect(editor.importDisk).toHaveBeenCalledExactlyOnceWith("s-draft"));
    await expect(canvas.saveCopy!("draft")).resolves.toEqual({ filePath: "/tmp/copy.docx" });
  } finally { close(); }
});

it("saves the original Kit session when the active tab changes during a tool edit", async () => {
  const { canvas, editor, activate, emit, close } = host();
  try {
    canvas.show(file("first"));
    await waitFor(() => expect(activate).toHaveBeenLastCalledWith("s-first"));
    emit({ type: "state", sessionId: "s-first", dirty: false });
    let finish!: () => void;
    editor.command.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ noChanges: false }); }));
    const edited = canvas.executeClientTool!("first", "replace", { tool: "word.replaceSelection", args: { text: "new" } });
    canvas.show(file("second"));
    await waitFor(() => expect(activate).toHaveBeenLastCalledWith("s-second"));
    emit({ type: "state", sessionId: "s-second", dirty: false });
    finish();
    await expect(edited).resolves.toMatchObject({ saved: true });
    expect(editor.command.mock.calls.map(([session, command]) => [session, command.method])).toEqual([
      ["s-first", "agent.exec"], ["s-first", "saveIntent"],
    ]);
  } finally { close(); }
});

it("requires a ready editor again after a session failure", async () => {
  const { canvas, editor, activate, emit, close } = host();
  try {
    canvas.onFileFailure!(vi.fn());
    canvas.show(file("first"));
    await waitFor(() => expect(activate).toHaveBeenLastCalledWith("s-first"));
    emit({ type: "state", sessionId: "s-first", dirty: true });
    emit({ type: "failure", sessionId: "s-first", detail: "Editor closed" });
    await expect(canvas.save("first")).rejects.toThrow(/not ready/);
    expect(await canvas.resolveSelection!()).toBeNull();
    expect(editor.command).not.toHaveBeenCalled();
  } finally { close(); }
});

it("keeps unrelated dirty edits unsaved when the tool changes nothing", async () => {
  const { canvas, editor, activate, emit, close } = host();
  try {
    canvas.show(file("first"));
    await waitFor(() => expect(activate).toHaveBeenLastCalledWith("s-first"));
    emit({ type: "state", sessionId: "s-first", dirty: true });
    editor.command.mockResolvedValueOnce({ noChanges: true });
    await expect(canvas.executeClientTool!("first", "replace", {
      tool: "word.replaceSelection", args: { text: "unchanged" },
    })).resolves.toEqual({ applied: 0, noChanges: true });
    expect(editor.command).toHaveBeenCalledTimes(1);
    editor.command.mockResolvedValueOnce({ applied: 0 });
    await expect(canvas.executeClientTool!("first", "unconfirmed", {
      tool: "word.replaceSelection", args: { text: "new" },
    })).rejects.toThrow("did not confirm");
    const uncertain = { uncertain: true, retryable: false, reason: "Inspect before trying again." };
    editor.command.mockResolvedValueOnce(uncertain);
    await expect(canvas.executeClientTool!("first", "timeout", {
      tool: "word.replaceSelection", args: { text: "new" },
    })).resolves.toEqual(uncertain);
    expect(editor.command).toHaveBeenCalledTimes(3);
  } finally { close(); }
});

it("preserves a successful edit when the save fails or is incomplete", async () => {
  const { canvas, editor, activate, emit, close } = host();
  const failure = vi.fn();
  canvas.onFileFailure!(failure);
  try {
    canvas.show(file("first"));
    await waitFor(() => expect(activate).toHaveBeenLastCalledWith("s-first"));
    emit({ type: "state", sessionId: "s-first", dirty: false });
    for (const incomplete of [false, true]) {
      editor.command.mockResolvedValueOnce({ noChanges: false });
      if (incomplete) editor.command.mockResolvedValueOnce({ complete: false });
      else editor.command.mockRejectedValueOnce(new Error("private disk path"));
      const result = await canvas.executeClientTool!("first", crypto.randomUUID(), {
        tool: "word.replaceSelection", args: { text: "new text" },
      });
      expect(result).toMatchObject({ saved: false, editorChanged: true, reason: expect.any(String) });
      expect(JSON.stringify(result)).not.toContain("private disk path");
      expect(failure).toHaveBeenLastCalledWith("first", expect.objectContaining({ kind: "save" }));
    }
  } finally { close(); }
});

it("uses the workbook save receipt without issuing a second save", async () => {
  const { canvas, editor, activate, emit, close } = host();
  try {
    editor.open.mockResolvedValueOnce({ fileId: "sheet", sessionId: "s-sheet", suite: "sheet" });
    canvas.show({ ...file("sheet"), type: "sheet", name: "Report.xlsx" });
    await waitFor(() => expect(activate).toHaveBeenLastCalledWith("s-sheet"));
    emit({ type: "state", sessionId: "s-sheet", dirty: true });
    const save = () => canvas.executeClientTool!("sheet", crypto.randomUUID(), { tool: "workbook.save", args: {} });
    for (const receipt of [{ saved: true }, { saved: false, editorChanged: true, reason: "Workbook changed" }]) {
      editor.command.mockResolvedValueOnce(receipt);
      await expect(save()).resolves.toEqual(receipt);
    }
    editor.command.mockResolvedValueOnce(null);
    await expect(save()).rejects.toThrow("confirm the save");
    expect(editor.command.mock.calls.map(([, command]) => command.method)).toEqual(Array(3).fill("agent.exec"));
  } finally { close(); }
});

it("imports the requested timeline node only into the active deck and propagates a dirty conflict", async () => {
  const { canvas, editor, activate, emit, close } = host();
  try {
    editor.open.mockResolvedValue({ fileId: "deck", sessionId: "deck-session", suite: "presentation" });
    canvas.show({ ...file("deck"), type: "slides", name: "proposal.pptx" });
    await waitFor(() => expect(activate).toHaveBeenLastCalledWith("deck-session"));
    emit({ type: "state", sessionId: "deck-session", dirty: true });
    await expect(canvas.openTimelineNode!("other-deck", "node-1")).rejects.toThrow();
    editor.importTimeline.mockRejectedValueOnce(new Error("Unsaved edits conflict with disk"));
    await expect(canvas.openTimelineNode!("deck", "node-1")).rejects.toThrow(/Unsaved edits/);
    expect(editor.importTimeline).toHaveBeenCalledExactlyOnceWith("deck-session", "node-1");
    expect(editor.discard).not.toHaveBeenCalled();
  } finally { close(); }
});

it("streams slide.svg frames into a native Kit live stage, handles structured IPC error envelopes, fences stale in-flight receipts, and rebuilds on same-turn retry", async () => {
  const { canvas, editor, container, emit, close } = host();
  const validPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const slowOpen = Promise.withResolvers<KitViewSession>();
  editor.openLiveStage
    .mockResolvedValueOnce(recording("live-1"))
    .mockResolvedValueOnce(recording("live-retry"))
    .mockReturnValueOnce(slowOpen.promise)
    .mockResolvedValueOnce(recording("live-3"));
  const draw1 = Promise.withResolvers<unknown>();
  const staleDraw = Promise.withResolvers<unknown>();
  editor.command
    .mockReturnValueOnce(draw1.promise) // slide 1 rev 1
    // Structured IPC envelope: LIVE_STAGE_SLIDE_ERROR keeps session alive even if message says "closed"!
    .mockResolvedValueOnce({ ok: false, error: { code: "LIVE_STAGE_SLIDE_ERROR", message: "SVG tag was not closed" } })
    .mockResolvedValueOnce({ ok: false, error: { code: "LIVE_STAGE_SLIDE_ERROR", message: "SVG tag was not closed" } })
    .mockResolvedValueOnce({ ok: true, result: { slide: 3, objects: 4, partial: true, missingAssets: ["Missing hero.png"] } })
    .mockResolvedValueOnce({ ok: true, result: { slide: 2, objects: 2 } }) // slide 2 rev 2 succeeds and clears warning!
    .mockReturnValueOnce(staleDraw.promise) // slide 3 rev 2 will be superseded while in flight!
    .mockResolvedValueOnce({ ok: true, result: { slide: 3, objects: 5 } }) // slide 3 rev 3 succeeds cleanly
    .mockResolvedValueOnce({ ok: true, result: { status: "stopped" } }) // stage.cancel on same-turn attempt retry
    .mockResolvedValueOnce({ ok: true, result: { slide: 1, objects: 2 } }) // attempt-2 slide 1
    .mockResolvedValueOnce({ ok: true, result: { status: "stopped" } }) // stage.cancel on task-b switch
    .mockResolvedValueOnce({ ok: true, result: { slide: 1, objects: 2 } }); // task-c slide 1
  const sessionFallback = vi.fn();
  const slideFailure = vi.fn();
  const slideWarning = vi.fn();
  const slideSuccess = vi.fn();
  try {
    expect(canvas.supportsLiveStage).toBe(true);
    canvas.showLiveStage!({
      taskId: "task-a",
      epoch: 1,
      attemptId: "attempt-1",
      statusText: "Being drawn",
      slides: [{ slideIndex: 0, epoch: 1, revision: 1, svg: "<svg><text>One</text></svg>", assets: { "a.png": { data: validPng, mimeType: "image/png" } } }],
      onSessionFallback: sessionFallback,
      onSlideFailure: slideFailure,
      onSlideWarning: slideWarning,
      onSlideSuccess: slideSuccess,
    });
    await waitFor(() => expect(container.querySelector('iframe[src*="session=live-1&"]')).not.toBeNull());
    expect(container.querySelector('[data-testid="shell-live-deck-lock"]')).not.toBeNull();
    emit({ type: "state", sessionId: "live-1", dirty: false });
    await waitFor(() => expect(editor.command).toHaveBeenCalledTimes(1));

    // Slide 2 (page error), Slide 3 (partial), and Slide 4 (evicted before dispatch).
    canvas.showLiveStage!({
      taskId: "task-a",
      epoch: 1,
      attemptId: "attempt-1",
      statusText: "Being drawn",
      warningText: "Slide 2 preview warning",
      slides: [
        { slideIndex: 0, epoch: 1, revision: 1, svg: "<svg><text>One</text></svg>", assets: { "a.png": { data: validPng, mimeType: "image/png" } } },
        { slideIndex: 1, epoch: 1, revision: 2, svg: "<svg>bad</svg>" },
        { slideIndex: 2, epoch: 1, revision: 3, svg: "<svg><text>Three</text></svg>" },
        { slideIndex: 3, epoch: 1, revision: 4, svg: "<svg><text>Evicted</text></svg>" },
      ],
      onSessionFallback: sessionFallback,
      onSlideFailure: slideFailure,
      onSlideWarning: slideWarning,
      onSlideSuccess: slideSuccess,
    });
    // Evict slide 4 before slide 1 finishes so it is dropped from desired and never dispatched.
    canvas.showLiveStage!({
      taskId: "task-a",
      epoch: 1,
      attemptId: "attempt-1",
      statusText: "Being drawn",
      slides: [
        { slideIndex: 0, epoch: 1, revision: 1, svg: "<svg><text>One</text></svg>", assets: { "a.png": { data: validPng, mimeType: "image/png" } } },
        { slideIndex: 1, epoch: 1, revision: 2, svg: "<svg>bad</svg>" },
        { slideIndex: 2, epoch: 1, revision: 3, svg: "<svg><text>Three</text></svg>" },
      ],
      onSessionFallback: sessionFallback,
      onSlideFailure: slideFailure,
      onSlideWarning: slideWarning,
      onSlideSuccess: slideSuccess,
    });
    expect(editor.openLiveStage).toHaveBeenCalledOnce();
    draw1.resolve({ ok: true, result: { slide: 1, objects: 3 } });
    await waitFor(() => expect(slideFailure).toHaveBeenCalledWith(1, "SVG tag was not closed", 2));
    expect(editor.command.mock.calls.filter(([, cmd]) => cmd.method === "stage.drawSlide" && cmd.slide === 2)).toHaveLength(2);
    await waitFor(() => expect(slideWarning).toHaveBeenCalledWith(2, ["Missing hero.png"], 3));
    // Failed slide 2 MUST NOT be counted in data-drawn-slides (only slides 1 & 3 succeeded -> "2").
    await waitFor(() => expect(container.querySelector('[data-live-stage-task="task-a"]')?.getAttribute("data-drawn-slides")).toBe("2"));
    expect(sessionFallback).not.toHaveBeenCalled();
    expect(editor.command.mock.calls.some(([, cmd]) => cmd.method === "stage.drawSlide" && cmd.slide === 4)).toBe(false);

    // Slide 2 newer revision succeeds cleanly -> drawn count reaches "3" AND onSlideSuccess(1) clears warning.
    canvas.showLiveStage!({
      taskId: "task-a",
      epoch: 1,
      attemptId: "attempt-1",
      statusText: "Being drawn",
      slides: [
        { slideIndex: 0, epoch: 1, revision: 1, svg: "<svg><text>One</text></svg>", assets: { "a.png": { data: validPng, mimeType: "image/png" } } },
        { slideIndex: 1, epoch: 1, revision: 5, svg: "<svg><text>Fixed Two</text></svg>" },
        { slideIndex: 2, epoch: 1, revision: 6, svg: "<svg><text>Three Rev2</text></svg>" },
      ],
      onSessionFallback: sessionFallback,
      onSlideFailure: slideFailure,
      onSlideWarning: slideWarning,
      onSlideSuccess: slideSuccess,
    });
    await waitFor(() => expect(slideSuccess).toHaveBeenCalledWith(1, 5));
    // Slide 3 rev 6 replaced rev 3 and is still in flight, so current-revision drawn count is "2" until Slide 3 finishes.
    await waitFor(() => expect(container.querySelector('[data-live-stage-task="task-a"]')?.getAttribute("data-drawn-slides")).toBe("2"));
    // Slide 3 rev 6 is now in flight (staleDraw); replace it with rev 7 BEFORE staleDraw settles!
    await waitFor(() => expect(editor.command).toHaveBeenCalledTimes(6));
    canvas.showLiveStage!({
      taskId: "task-a",
      epoch: 1,
      attemptId: "attempt-1",
      statusText: "Being drawn",
      slides: [
        { slideIndex: 0, epoch: 1, revision: 1, svg: "<svg><text>One</text></svg>", assets: { "a.png": { data: validPng, mimeType: "image/png" } } },
        { slideIndex: 1, epoch: 1, revision: 5, svg: "<svg><text>Fixed Two</text></svg>" },
        { slideIndex: 2, epoch: 1, revision: 7, svg: "<svg><text>Three Rev3</text></svg>" },
      ],
      onSessionFallback: sessionFallback,
      onSlideFailure: slideFailure,
      onSlideWarning: slideWarning,
      onSlideSuccess: slideSuccess,
    });
    const failuresBeforeStale = slideFailure.mock.calls.length;
    staleDraw.resolve({ ok: false, error: { code: "LIVE_STAGE_SLIDE_ERROR", message: "stale failure must be ignored" } });
    await waitFor(() => expect(slideSuccess).toHaveBeenCalledWith(2, 7));
    await waitFor(() => expect(container.querySelector('[data-live-stage-task="task-a"]')?.getAttribute("data-drawn-slides")).toBe("3"));
    // Stale in-flight failure from rev 6 MUST NOT pollute slideFailure!
    expect(slideFailure.mock.calls.length).toBe(failuresBeforeStale);

    // Same taskId ("task-a") with a new attemptId (e.g. steered 8 -> 5 slides) MUST rebuild the scratch PPTX!
    canvas.showLiveStage!({
      taskId: "task-a",
      epoch: 2,
      attemptId: "attempt-2",
      statusText: "Being drawn",
      slides: [{ slideIndex: 0, epoch: 2, revision: 2, svg: "<svg><text>Attempt 2 Slide 1</text></svg>" }],
      onSessionFallback: sessionFallback,
    });
    await waitFor(() => expect(container.querySelector('iframe[src*="session=live-retry&"]')).not.toBeNull());
    emit({ type: "state", sessionId: "live-retry", dirty: false });
    await waitFor(() => expect(container.querySelector('[data-live-stage-attempt="attempt-2"]')?.getAttribute("data-drawn-slides")).toBe("1"));

    // Switching to task-b starts a slow open; switching immediately to task-c cancels task-b via cancelLiveStageOpen.
    canvas.showLiveStage!({
      taskId: "task-b",
      statusText: "Being drawn",
      slides: [{ slideIndex: 0, svg: "<svg><text>Slow</text></svg>" }],
      onSessionFallback: sessionFallback,
    });
    await waitFor(() => expect(editor.openLiveStage).toHaveBeenCalledTimes(3));
    const slowRequestId = editor.openLiveStage.mock.calls[2]?.[0];
    canvas.showLiveStage!({
      taskId: "task-c",
      statusText: "Being drawn",
      slides: [{ slideIndex: 0, svg: "<svg><text>Fast</text></svg>" }],
      onSessionFallback: sessionFallback,
    });
    await waitFor(() => expect(editor.cancelLiveStageOpen).toHaveBeenCalledWith(slowRequestId));
    slowOpen.resolve(recording("live-2-late"));
    await waitFor(() => expect(container.querySelector('iframe[src*="session=live-3&"]')).not.toBeNull());
    emit({ type: "state", sessionId: "live-3", dirty: false });
    await waitFor(() => expect(container.querySelector('[data-live-stage-task="task-c"]')?.getAttribute("data-drawn-slides")).toBe("1"));

    // Idle failure event AFTER drawing finishes must still immediately tear down and trigger session fallback.
    emit({ type: "failure", sessionId: "live-3", detail: "Kit renderer crashed while idle" });
    await waitFor(() => expect(sessionFallback).toHaveBeenCalledOnce());
    expect(container.querySelector('[data-testid="shell-live-deck"]')).toBeNull();
  } finally {
    draw1.resolve({ ok: true, result: { slide: 1, objects: 3 } });
    staleDraw.resolve({ ok: true, result: { slide: 3, objects: 4 } });
    slowOpen.resolve(recording("live-2-late"));
    close();
  }
  await waitFor(() => expect(editor.close).toHaveBeenCalledWith("live-3"));
});

it("awaits Main cancelLiveStageOpen confirmation on IPC-reply race and clears evicted in-flight slides via stage.clearSlide", async () => {
  const { container, emit, editor, canvas, close } = host();
  const openedOrder: string[] = [];
  const cancelGate = Promise.withResolvers<void>();
  const stalledReplyA = Promise.withResolvers<KitViewSession>();
  const drawInFlight = Promise.withResolvers<unknown>();
  const drawSlide2 = Promise.withResolvers<unknown>();
  const commands: Array<{ sessionId: string; method: string; slide?: number }> = [];
  let reqA = "";

  editor.openLiveStage = vi.fn((requestId?: string) => {
    openedOrder.push(`open:${requestId}`);
    if (!reqA) {
      reqA = requestId ?? "";
      return stalledReplyA.promise;
    }
    return Promise.resolve(recording("live-b"));
  });
  editor.cancelLiveStageOpen = vi.fn(async (requestId: string) => {
    openedOrder.push(`cancel-start:${requestId}`);
    await cancelGate.promise;
    openedOrder.push(`cancel-done:${requestId}`);
  });
  editor.command = vi.fn((sessionId: string, command: { method: string; slide?: number }) => {
    commands.push({ sessionId, method: command.method, slide: command.slide });
    if (command.method === "stage.drawSlide" && command.slide === 1) return drawInFlight.promise;
    if (command.method === "stage.drawSlide" && command.slide === 2) return drawSlide2.promise;
    if (command.method === "stage.drawSlide" && command.slide === 3) {
      return Promise.resolve({ ok: true, result: { slide: 3, objects: 2 } });
    }
    if (command.method === "stage.clearSlide") return Promise.resolve({ ok: true, result: { slide: command.slide, objects: 0, cleared: true } });
    return Promise.resolve({ ok: true, result: { status: "stopped" } });
  });

  const sessionFallback = vi.fn();
  try {
    // Stage A opens in Main, but its IPC reply is stalled before reaching Shell.
    canvas.showLiveStage?.({
      taskId: "task-a",
      epoch: 1,
      statusText: "Drawing A",
      slides: [{ slideIndex: 0, revision: 1, svg: "<svg><text>A</text></svg>" }],
      onSessionFallback: sessionFallback,
    });
    await waitFor(() => expect(reqA).not.toBe(""));

    // Switch to Stage B BEFORE A's IPC reply arrives: B MUST wait for cancelLiveStageOpen(reqA) to finish before calling openLiveStage(reqB).
    canvas.showLiveStage?.({
      taskId: "task-b",
      epoch: 2,
      statusText: "Drawing B",
      slides: [
        { slideIndex: 0, revision: 1, svg: "<svg><text>B1</text></svg>" },
        { slideIndex: 1, revision: 2, svg: "<svg><text>B2</text></svg>" },
      ],
      onSessionFallback: sessionFallback,
    });
    await waitFor(() => expect(openedOrder).toContain(`cancel-start:${reqA}`));
    expect(editor.openLiveStage).toHaveBeenCalledTimes(1);

    cancelGate.resolve();
    await waitFor(() => expect(editor.openLiveStage).toHaveBeenCalledTimes(2));
    expect(openedOrder.indexOf(`cancel-done:${reqA}`)).toBeLessThan(openedOrder.findIndex((entry, idx) => idx > 0 && entry.startsWith("open:")));
    expect(sessionFallback).not.toHaveBeenCalled();

    // Late IPC reply for A arrives afterwards and is cleanly closed without disturbing B.
    stalledReplyA.resolve(recording("live-a-late"));
    await waitFor(() => expect(editor.close).toHaveBeenCalledWith("live-a-late"));

    // Stage B becomes ready and starts drawing slide 1 (index 0).
    await waitFor(() => expect(container.querySelector('iframe[src*="session=live-b&"]')).not.toBeNull());
    emit({ type: "state", sessionId: "live-b", dirty: false });
    await waitFor(() => expect(commands.some(c => c.method === "stage.drawSlide" && c.slide === 1)).toBe(true));

    // Evict slide 1 (index 0) while its draw is STILL in-flight, leaving slide 2 (index 1) active.
    canvas.showLiveStage?.({
      taskId: "task-b",
      epoch: 2,
      statusText: "Drawing B",
      slides: [{ slideIndex: 1, revision: 2, svg: "<svg><text>B2</text></svg>" }],
      onSessionFallback: sessionFallback,
    });
    await waitFor(() => expect(commands.some(c => c.method === "stage.cancel")).toBe(true));

    // Settle the evicted in-flight draw; Shell MUST dispatch stage.clearSlide(1) and then draw slide 2!
    drawInFlight.resolve({ ok: true, result: { slide: 1, objects: 2 } });
    drawSlide2.resolve({ ok: true, result: { slide: 2, objects: 2 } });
    await waitFor(() => expect(commands.some(c => c.method === "stage.clearSlide" && c.slide === 1)).toBe(true));
    await waitFor(() => expect(commands.some(c => c.method === "stage.drawSlide" && c.slide === 2)).toBe(true));
    expect(container.querySelector('[data-live-stage-task="task-b"]')?.getAttribute("data-drawn-slides")).toBe("1");

    // Now evict slide 2 AFTER it has already finished drawing (`drawn` set) while slide 3 enters:
    // Shell MUST dispatch stage.clearSlide(2) and decrement data-drawn-slides!
    canvas.showLiveStage?.({
      taskId: "task-b",
      epoch: 2,
      statusText: "Drawing B",
      slides: [{ slideIndex: 2, revision: 3, svg: "<svg><text>B3</text></svg>" }],
      onSessionFallback: sessionFallback,
    });
    await waitFor(() => expect(commands.some(c => c.method === "stage.clearSlide" && c.slide === 2)).toBe(true));
    await waitFor(() => expect(commands.some(c => c.method === "stage.drawSlide" && c.slide === 3)).toBe(true));
    expect(container.querySelector('[data-live-stage-task="task-b"]')?.getAttribute("data-drawn-slides")).toBe("1");
    expect(sessionFallback).not.toHaveBeenCalled();
  } finally {
    cancelGate.resolve();
    stalledReplyA.resolve(recording("live-a-late"));
    drawInFlight.resolve({ ok: true, result: { slide: 1, objects: 2 } });
    drawSlide2.resolve({ ok: true, result: { slide: 2, objects: 2 } });
    close();
  }
});

it("clears half-drawn failed slides on eviction, retries clearSlide on transient error, and falls back if clearSlide fails persistently", async () => {
  const { container, emit, editor, canvas, close } = host();
  const sessionFallback = vi.fn();
  const slideFailure = vi.fn();
  let clearAttemptsSlide2 = 0;
  let clearAttemptsSlide1 = 0;
  editor.openLiveStage.mockResolvedValue(recording("live-clear-test"));
  editor.command.mockImplementation((_sessionId: string, cmd: { method: string; slide?: number }) => {
    if (cmd.method === "stage.drawSlide" && cmd.slide === 1) {
      return Promise.resolve({ ok: true, result: { slide: 1, objects: 2 } });
    }
    if (cmd.method === "stage.drawSlide" && cmd.slide === 2) {
      // Simulate mid-chunk failure: page failed after partial mutation, recorded in `attempted` (not `drawn`).
      return Promise.resolve({ ok: false, error: { code: "LIVE_STAGE_SLIDE_ERROR", message: "chunk 2 failed" } });
    }
    if (cmd.method === "stage.drawSlide" && cmd.slide === 3) {
      return Promise.resolve({ ok: true, result: { slide: 3, objects: 2 } });
    }
    if (cmd.method === "stage.clearSlide" && cmd.slide === 2) {
      clearAttemptsSlide2 += 1;
      // Fail first attempt, succeed on retry — Shell MUST NOT drop clearSlide(2) before confirmation!
      if (clearAttemptsSlide2 === 1) {
        return Promise.resolve({ ok: false, error: { code: "LIVE_STAGE_SLIDE_ERROR", message: "transient clear error" } });
      }
      return Promise.resolve({ ok: true, result: { slide: 2, objects: 0, cleared: true } });
    }
    if (cmd.method === "stage.clearSlide" && cmd.slide === 1) {
      clearAttemptsSlide1 += 1;
      // Persistent responsive slide-level clear failure MUST hit bounded retry cap (3) and escalate to fallback.
      return Promise.resolve({ ok: false, error: { code: "LIVE_STAGE_SLIDE_ERROR", message: "clear failed persistently" } });
    }
    return Promise.resolve({ ok: true, result: { status: "stopped" } });
  });

  try {
    canvas.showLiveStage?.({
      taskId: "task-dirty",
      epoch: 1,
      statusText: "Drawing",
      slides: [
        { slideIndex: 0, revision: 1, svg: "<svg><text>1</text></svg>" },
        { slideIndex: 1, revision: 2, svg: "<svg><text>2-fails-mid-draw</text></svg>" },
      ],
      onSessionFallback: sessionFallback,
      onSlideFailure: slideFailure,
    });
    await waitFor(() => expect(container.querySelector('iframe[src*="session=live-clear-test&"]')).not.toBeNull());
    emit({ type: "state", sessionId: "live-clear-test", dirty: false });
    await waitFor(() => expect(slideFailure).toHaveBeenCalledWith(1, "chunk 2 failed", 2));
    expect(sessionFallback).not.toHaveBeenCalled();

    // Evict half-drawn failed slide 2 (index 1) while keeping slide 1:
    // Shell MUST dispatch stage.clearSlide(2), retry after transient failure, and keep the stage healthy!
    canvas.showLiveStage?.({
      taskId: "task-dirty",
      epoch: 1,
      statusText: "Drawing",
      slides: [
        { slideIndex: 0, revision: 1, svg: "<svg><text>1</text></svg>" },
        { slideIndex: 2, revision: 3, svg: "<svg><text>3</text></svg>" },
      ],
      onSessionFallback: sessionFallback,
      onSlideFailure: slideFailure,
    });
    await waitFor(() => expect(clearAttemptsSlide2).toBe(2));
    await waitFor(() => expect(container.querySelector('[data-live-stage-task="task-dirty"]')?.getAttribute("data-drawn-slides")).toBe("2"));
    expect(sessionFallback).not.toHaveBeenCalled();

    // Now evict slide 1 (index 0) whose clearSlide fails persistently -> MUST hit bounded retry cap (3) and trigger onSessionFallback!
    canvas.showLiveStage?.({
      taskId: "task-dirty",
      epoch: 1,
      statusText: "Drawing",
      slides: [{ slideIndex: 2, revision: 3, svg: "<svg><text>3</text></svg>" }],
      onSessionFallback: sessionFallback,
      onSlideFailure: slideFailure,
    });
    await waitFor(() => expect(clearAttemptsSlide1).toBe(3));
    await waitFor(() => expect(sessionFallback).toHaveBeenCalledOnce());
  } finally {
    close();
  }
});

it("rejects empty clearSlide receipts, bounds repeated canceled clearSlide, and falls back immediately on LIVE_STAGE_TIMEOUT / LIVE_STAGE_SESSION_CLOSED without retrying", async () => {
  for (const mode of ["empty-receipt", "repeated-cancel", "timeout", "session-closed"] as const) {
    const { container, emit, editor, canvas, close } = host();
    const sessionFallback = vi.fn();
    let clearCalls = 0;
    editor.openLiveStage.mockResolvedValue(recording(`live-${mode}`));
    editor.command.mockImplementation((_sessionId: string, cmd: { method: string; slide?: number }) => {
      if (cmd.method === "stage.drawSlide") {
        return Promise.resolve({ ok: true, result: { slide: cmd.slide, objects: 1 } });
      }
      if (cmd.method === "stage.clearSlide") {
        clearCalls += 1;
        if (mode === "empty-receipt") return Promise.resolve({ ok: true });
        if (mode === "repeated-cancel") return Promise.resolve({ ok: true, result: { slide: cmd.slide, objects: 0, canceled: true } });
        if (mode === "timeout") return Promise.resolve({ ok: false, error: { code: "LIVE_STAGE_TIMEOUT", message: "Editor command timed out" } });
        return Promise.resolve({ ok: false, error: { code: "LIVE_STAGE_SESSION_CLOSED", message: "Session closed" } });
      }
      return Promise.resolve({ ok: true, result: { status: "stopped" } });
    });
    try {
      canvas.showLiveStage?.({
        taskId: `task-${mode}`,
        epoch: 1,
        statusText: "Drawing",
        slides: [
          { slideIndex: 0, revision: 1, svg: "<svg><text>1</text></svg>" },
          { slideIndex: 1, revision: 2, svg: "<svg><text>2</text></svg>" },
        ],
        onSessionFallback: sessionFallback,
      });
      await waitFor(() => expect(container.querySelector(`iframe[src*="session=live-${mode}&"]`)).not.toBeNull());
      emit({ type: "state", sessionId: `live-${mode}`, dirty: false });
      await waitFor(() => expect(container.querySelector(`[data-live-stage-task="task-${mode}"]`)?.getAttribute("data-drawn-slides")).toBe("2"));

      // Evict slide 1: session faults (timeout / session-closed) fall back IMMEDIATELY on attempt 1 (zero retries!),
      // while responsive faults (empty receipt / repeated cancel) cap at 3 attempts then fall back.
      canvas.showLiveStage?.({
        taskId: `task-${mode}`,
        epoch: 1,
        statusText: "Drawing",
        slides: [
          { slideIndex: 1, revision: 2, svg: "<svg><text>2</text></svg>" },
          { slideIndex: 2, revision: 3, svg: "<svg><text>3</text></svg>" },
        ],
        onSessionFallback: sessionFallback,
      });
      const expectedCalls = mode === "timeout" || mode === "session-closed" ? 1 : 3;
      await waitFor(() => expect(sessionFallback).toHaveBeenCalledOnce());
      expect(clearCalls).toBe(expectedCalls);
    } finally {
      close();
    }
  }
});

it("triggers static fallback immediately on session error even while editor.close() is stalled, escalates LIVE_STAGE_QUOTA_EXCEEDED once, and rejects empty/wrong-slide draw receipts", async () => {
  // 1. Stalled editor.close() MUST NOT block immediate static fallback on clearSlide timeout or quota exhaustion!
  for (const mode of ["clear-timeout", "media-quota"] as const) {
    const { container, emit, editor, canvas, close } = host();
    const closeGate = Promise.withResolvers<void>();
    const sessionFallback = vi.fn();
    const slideFailure = vi.fn();
    let clearCalls = 0;
    editor.openLiveStage.mockResolvedValue(recording(`live-imm-${mode}`));
    editor.close.mockImplementation(() => closeGate.promise);
    editor.command.mockImplementation((_sessionId: string, cmd: { method: string; slide?: number }) => {
      if (cmd.method === "stage.drawSlide") {
        if (mode === "media-quota" && cmd.slide === 2) {
          return Promise.resolve({ ok: false, error: { code: "LIVE_STAGE_QUOTA_EXCEEDED", message: "Live stage media quota exceeded" } });
        }
        return Promise.resolve({ ok: true, result: { slide: cmd.slide, objects: 2 } });
      }
      if (cmd.method === "stage.clearSlide") {
        clearCalls += 1;
        return Promise.resolve({ ok: false, error: { code: "LIVE_STAGE_TIMEOUT", message: "clear timed out" } });
      }
      return Promise.resolve({ ok: true, result: { status: "stopped" } });
    });
    try {
      canvas.showLiveStage?.({
        taskId: `task-imm-${mode}`,
        epoch: 1,
        statusText: "Drawing",
        slides: [
          { slideIndex: 0, revision: 1, svg: "<svg><text>1</text></svg>" },
          { slideIndex: 1, revision: 2, svg: "<svg><text>2</text></svg>" },
        ],
        onSessionFallback: sessionFallback,
        onSlideFailure: slideFailure,
      });
      await waitFor(() => expect(container.querySelector(`iframe[src*="session=live-imm-${mode}&"]`)).not.toBeNull());
      emit({ type: "state", sessionId: `live-imm-${mode}`, dirty: false });

      if (mode === "clear-timeout") {
        await waitFor(() => expect(container.querySelector(`[data-live-stage-task="task-imm-${mode}"]`)?.getAttribute("data-drawn-slides")).toBe("2"));
        canvas.showLiveStage?.({
          taskId: `task-imm-${mode}`,
          epoch: 1,
          statusText: "Drawing",
          slides: [{ slideIndex: 1, revision: 2, svg: "<svg><text>2</text></svg>" }],
          onSessionFallback: sessionFallback,
          onSlideFailure: slideFailure,
        });
      }

      // Assert fallback fired IMMEDIATELY while editor.close() is STILL unresolved!
      await waitFor(() => expect(sessionFallback).toHaveBeenCalledOnce());
      expect(slideFailure).not.toHaveBeenCalled();
      if (mode === "clear-timeout") expect(clearCalls).toBe(1);
      expect(container.querySelector('[data-testid="shell-live-deck"]')).toBeNull();
    } finally {
      closeGate.resolve();
      close();
    }
  }

  // 2. Empty `{ ok: true }` and wrong-slide `{ ok: true, result: { slide: 99, objects: 1 } }` draw receipts
  //    MUST NOT count as drawn or call onSlideSuccess (so prior warnings are never cleared erroneously).
  const { container, emit, editor, canvas, close } = host();
  const slideSuccess = vi.fn();
  const slideFailure = vi.fn();
  editor.openLiveStage.mockResolvedValue(recording("live-bad-receipt"));
  editor.command.mockImplementation((_sessionId: string, cmd: { method: string; slide?: number }) => {
    if (cmd.method === "stage.drawSlide" && cmd.slide === 1) {
      return Promise.resolve({ ok: true });
    }
    if (cmd.method === "stage.drawSlide" && cmd.slide === 2) {
      return Promise.resolve({ ok: true, result: { slide: 99, objects: 1 } });
    }
    return Promise.resolve({ ok: true, result: { status: "stopped" } });
  });
  try {
    canvas.showLiveStage?.({
      taskId: "task-bad-receipt",
      epoch: 1,
      statusText: "Drawing",
      slides: [
        { slideIndex: 0, revision: 1, svg: "<svg><text>1</text></svg>" },
        { slideIndex: 1, revision: 2, svg: "<svg><text>2</text></svg>" },
      ],
      onSlideSuccess: slideSuccess,
      onSlideFailure: slideFailure,
    });
    await waitFor(() => expect(container.querySelector('iframe[src*="session=live-bad-receipt&"]')).not.toBeNull());
    emit({ type: "state", sessionId: "live-bad-receipt", dirty: false });
    await waitFor(() => expect(slideFailure).toHaveBeenCalledTimes(2));
    expect(slideSuccess).not.toHaveBeenCalled();
    expect(container.querySelector('[data-live-stage-task="task-bad-receipt"]')?.getAttribute("data-drawn-slides")).toBe("0");
  } finally {
    close();
  }
});

it("falls back to static preview for a new task when the previous live stage close() is hung without violating single-slot open", async () => {
  vi.useFakeTimers();
  const { container, emit, editor, canvas, close } = host();
  const closeGate = Promise.withResolvers<void>();
  let openCalls = 0;
  editor.openLiveStage.mockImplementation(() => {
    openCalls += 1;
    return Promise.resolve(recording(`live-hung-${openCalls}`));
  });
  editor.close.mockImplementation(() => closeGate.promise);
  editor.command.mockImplementation((_sessionId: string, cmd: { method: string; slide?: number }) => {
    if (cmd.method === "stage.drawSlide" && cmd.slide === 1) {
      return Promise.resolve({ ok: false, error: { code: "LIVE_STAGE_QUOTA_EXCEEDED", message: "quota exceeded" } });
    }
    return Promise.resolve({ ok: true, result: { slide: cmd.slide, objects: 1 } });
  });

  const fallbackA = vi.fn();
  const fallbackB = vi.fn();
  const fallbackC = vi.fn();
  const fallbackD = vi.fn();
  try {
    // Task A opens, fails with session-level error -> falls back immediately, but editor.close() hangs.
    canvas.showLiveStage?.({
      taskId: "task-hung-a",
      epoch: 1,
      statusText: "Drawing A",
      slides: [{ slideIndex: 0, revision: 1, svg: "<svg><text>A</text></svg>" }],
      onSessionFallback: fallbackA,
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(container.querySelector('iframe[src*="session=live-hung-1&"]')).not.toBeNull();
    emit({ type: "state", sessionId: "live-hung-1", dirty: false });
    await vi.advanceTimersByTimeAsync(10);
    expect(fallbackA).toHaveBeenCalledOnce();
    expect(openCalls).toBe(1);

    // Task B arrives while A's editor.close() is STILL hung:
    // MUST NOT call openLiveStage concurrently, and MUST time out cleanup wait and trigger static fallback!
    canvas.showLiveStage?.({
      taskId: "task-hung-b",
      epoch: 1,
      statusText: "Drawing B",
      slides: [{ slideIndex: 0, revision: 1, svg: "<svg><text>B</text></svg>" }],
      onSessionFallback: fallbackB,
    });
    await vi.advanceTimersByTimeAsync(2_100);
    expect(fallbackB).toHaveBeenCalledOnce();
    expect(openCalls).toBe(1);
    expect(container.querySelector('[data-testid="shell-live-deck"]')).toBeNull();

    // Task C arrives while A's editor.close() is STILL hung:
    // falls back immediately without flashing an empty stage or calling openLiveStage!
    canvas.showLiveStage?.({
      taskId: "task-hung-c",
      epoch: 1,
      statusText: "Drawing C",
      slides: [{ slideIndex: 0, revision: 1, svg: "<svg><text>C</text></svg>" }],
      onSessionFallback: fallbackC,
    });
    expect(fallbackC).toHaveBeenCalledOnce();
    expect(openCalls).toBe(1);
    expect(container.querySelector('[data-testid="shell-live-deck"]')).toBeNull();

    // Once A's hung close() finally settles, Task D recovers and opens a fresh native live stage cleanly!
    closeGate.resolve();
    await vi.advanceTimersByTimeAsync(10);
    editor.command.mockImplementation((_sessionId: string, cmd: { method: string; slide?: number }) =>
      Promise.resolve({ ok: true, result: { slide: cmd.slide, objects: 1 } }),
    );
    canvas.showLiveStage?.({
      taskId: "task-hung-d",
      epoch: 1,
      statusText: "Drawing D",
      slides: [{ slideIndex: 0, revision: 1, svg: "<svg><text>D</text></svg>" }],
      onSessionFallback: fallbackD,
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(openCalls).toBe(2);
    expect(fallbackD).not.toHaveBeenCalled();
    expect(container.querySelector('iframe[src*="session=live-hung-2&"]')).not.toBeNull();
  } finally {
    closeGate.resolve();
    close();
    vi.useRealTimers();
  }
});

it("does not bypass the 2s static fallback when switching tasks before openLiveStage reply arrives while Main cancel/close is still pending", async () => {
  vi.useFakeTimers();
  const { container, editor, canvas, close } = host();
  const openGateA = Promise.withResolvers<ReturnType<typeof recording>>();
  const cancelGateA = Promise.withResolvers<void>();
  let openCalls = 0;
  editor.openLiveStage.mockImplementation(() => {
    openCalls += 1;
    return openGateA.promise;
  });
  editor.cancelLiveStageOpen.mockImplementation(() => cancelGateA.promise);

  const fallbackB = vi.fn();
  try {
    // Task A starts opening; Main has NOT replied yet (delayed IPC open reply).
    canvas.showLiveStage?.({
      taskId: "task-delayed-a",
      epoch: 1,
      statusText: "Drawing A",
      slides: [{ slideIndex: 0, revision: 1, svg: "<svg><text>A</text></svg>" }],
      onSessionFallback: vi.fn(),
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(openCalls).toBe(1);

    // Switch to Task B before A's open reply returns; Main's cancelLiveStageOpen hangs while closing A.
    canvas.showLiveStage?.({
      taskId: "task-delayed-b",
      epoch: 1,
      statusText: "Drawing B",
      slides: [{ slideIndex: 0, revision: 1, svg: "<svg><text>B</text></svg>" }],
      onSessionFallback: fallbackB,
    });
    // Advance past the old 1.5s cancel cutoff and past the 2s cleanup wait timeout:
    // B MUST fall back to static preview at 2s and MUST NOT call openLiveStage a second time!
    await vi.advanceTimersByTimeAsync(2_150);
    expect(openCalls).toBe(1);
    expect(fallbackB).toHaveBeenCalledOnce();
    expect(container.querySelector('[data-testid="shell-live-deck"]')).toBeNull();
  } finally {
    cancelGateA.resolve();
    openGateA.reject(new Error("cancelled"));
    close();
    vi.useRealTimers();
  }
});

it.each([false, true])("waits for a fade only when a native stage is leaving (native: %s)", async native => {
  const { container, emit, editor, canvas, close } = host();
  const taskId = "handoff";
  const onReady = vi.fn();
  const onFirstFrame = vi.fn();
  editor.openLiveStage.mockResolvedValue(recording("live-handoff"));
  editor.open.mockResolvedValue(recording("final-deck"));
  editor.command.mockImplementation(async (_id, cmd) => {
    if (cmd.method === "stage.drawSlide") return { ok: true, result: { slide: cmd.slide, objects: 1 } };
    if (cmd.method === "stage.captureCamera") return null;
    return { ok: true };
  });
  try {
    if (native) {
      canvas.showLiveStage?.({
        taskId, statusText: "Drawing", onFirstFrame,
        slides: [{ slideIndex: 0, revision: 1, svg: "<svg><text>Hi</text></svg>" }],
      });
      await waitFor(() => expect(container.querySelector('iframe[src*="session=live-handoff&"]')).not.toBeNull());
      emit({ type: "state", sessionId: "live-handoff", dirty: false });
      await waitFor(() => expect(onFirstFrame).toHaveBeenCalledOnce());
    }
    vi.useFakeTimers();
    canvas.show({ ...file("final-deck"), type: "slides", name: "Report.pptx", artifactTaskId: taskId }, {
      liveStageHandoff: { taskId, openingText: "Opening", stillOpeningText: "Still opening", onReady },
    });
    await vi.advanceTimersByTimeAsync(0);
    const frame = container.querySelector('iframe[data-live-stage-incoming="true"]');
    expect(frame).not.toBeNull();
    expect(onReady).not.toHaveBeenCalled();
    emit({ type: "firstPaint", sessionId: "final-deck" });
    await vi.advanceTimersByTimeAsync(0);
    expect(frame?.hasAttribute("data-live-stage-incoming")).toBe(false);
    if (native) {
      expect(container.querySelector('[data-live-stage-handoff="leaving"]')).not.toBeNull();
      await vi.advanceTimersByTimeAsync(199);
      expect(onReady).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(onReady).toHaveBeenCalledOnce();
    expect(container.querySelector("[data-live-stage-handoff]")).toBeNull();
  } finally {
    vi.useRealTimers();
    close();
  }
});

it("seeds missing pages once and replaces the placeholders when ready SVG arrives", async () => {
  const { container, emit, editor, canvas, close } = host();
  editor.openLiveStage.mockResolvedValue(recording("live-seed"));
  editor.command.mockImplementation(async (_id, cmd) => {
    if (cmd.method === "stage.seedPlaceholders") return { ok: true, result: { totalSlides: 8, seeded: [2, 3, 4, 5, 6, 7, 8] } };
    if (cmd.method === "stage.drawSlide") return { ok: true, result: { slide: cmd.slide, objects: 1 } };
    if (cmd.method === "stage.camera") return { ok: true, result: { positioned: true } };
    return { ok: true };
  });
  const row = (slideIndex: number) => ({ slideIndex, revision: 1, svg: `<svg><text>${slideIndex}</text></svg>` });
  const stage = {
    taskId: "task-seed", statusText: "Drawing",
    outlinePlaceholders: { totalSlides: 8, badgeText: "Drawing", slides: [{ slide: 2, title: "Second page" }] },
    slides: [row(0), row(7)],
  };
  try {
    canvas.showLiveStage?.(stage);
    await waitFor(() => expect(container.querySelector('iframe[src*="session=live-seed&"]')).not.toBeNull());
    emit({ type: "state", sessionId: "live-seed", dirty: false });
    const commands = () => editor.command.mock.calls.map(([, cmd]) => cmd);
    await waitFor(() => expect(commands()).toContainEqual(expect.objectContaining({ method: "stage.seedPlaceholders", totalSlides: 8 })));
    canvas.showLiveStage?.({ ...stage, slides: [...stage.slides, row(1)] });
    await waitFor(() => expect(commands()).toContainEqual(expect.objectContaining({ method: "stage.drawSlide", slide: 2, cover: true })));
    expect(commands().filter(cmd => cmd.method === "stage.seedPlaceholders")).toHaveLength(1);
    expect(commands().filter(cmd => cmd.method === "stage.clearSlide")).toHaveLength(0);
  } finally { close(); }
});

it("positions the camera on a ready slide and a placeholder, then returns to the live focus", async () => {
  const { container, emit, editor, canvas, close } = host();
  editor.openLiveStage.mockResolvedValue(recording("live-camera-ppt"));
  editor.command.mockImplementation(async (_id, cmd) => {
    if (cmd.method === "stage.seedPlaceholders") return { ok: true, result: { seeded: [2, 3, 4, 5, 6, 7, 8] } };
    if (cmd.method === "stage.drawSlide") return { ok: true, result: { slide: cmd.slide, objects: 1 } };
    if (cmd.method === "stage.camera") return { ok: true, result: { positioned: true } };
    return { ok: true };
  });
  const onDisplayChange = vi.fn();
  const following = { mode: "following" as const, activity: new Map(), visited: new Set<number>(), switchedAt: 0 };
  const stage = {
    taskId: "camera-ppt", statusText: "Drawing", camera: following, onDisplayChange,
    outlinePlaceholders: { totalSlides: 8, badgeText: "Drawing", slides: [] },
    orderedCamera: true,
    slides: [0, 7].map(slideIndex => ({ slideIndex, revision: 1, svg: `<svg><text>${slideIndex}</text></svg>` })),
  };
  const positions = () => editor.command.mock.calls.flatMap(([, cmd]) => cmd.method === "stage.camera" ? [cmd.slide] : []);
  try {
    canvas.showLiveStage?.(stage);
    await waitFor(() => expect(container.querySelector('iframe[src*="session=live-camera-ppt&"]')).not.toBeNull());
    emit({ type: "state", sessionId: "live-camera-ppt", dirty: false });
    await waitFor(() => expect(container.querySelector('[data-drawn-slides="2"]')).not.toBeNull());
    canvas.showLiveStage?.({ ...stage, camera: { ...following, mode: "paused", inspectingSlide: 7 } });
    await waitFor(() => expect(positions()).toEqual([8]));
    canvas.showLiveStage?.({ ...stage, camera: { ...following, mode: "paused", inspectingSlide: 2 } });
    await waitFor(() => expect(positions()).toEqual([8, 3]));
    expect(onDisplayChange).toHaveBeenLastCalledWith({ selectedSlideIndex: 2, blank: false });
    canvas.showLiveStage?.(stage);
    await waitFor(() => expect(positions()).toEqual([8, 3, 1]));
  } finally { close(); }
});

it("clears an evicted half-drawn slide BEFORE dispatching queued draws for subsequent slides", async () => {
  const { container, emit, editor, canvas, close } = host();
  const slide1Gate = Promise.withResolvers<{ ok: true; result: { slide: number; objects: number; canceled?: boolean } }>();
  const commandOrder: string[] = [];
  editor.openLiveStage.mockResolvedValue(recording("live-clear-first"));
  editor.command.mockImplementation((_sessionId: string, cmd: { method: string; slide?: number }) => {
    if (cmd.method === "stage.drawSlide") {
      commandOrder.push(`draw:${cmd.slide}`);
      if (cmd.slide === 1) return slide1Gate.promise;
      return Promise.resolve({ ok: true, result: { slide: cmd.slide, objects: 1 } });
    }
    if (cmd.method === "stage.clearSlide") {
      commandOrder.push(`clear:${cmd.slide}`);
      return Promise.resolve({ ok: true, result: { slide: cmd.slide, cleared: true } });
    }
    if (cmd.method === "stage.cancel") {
      commandOrder.push("cancel");
      return Promise.resolve({ ok: true, result: { status: "stopped" } });
    }
    return Promise.resolve({ ok: true });
  });
  try {
    canvas.showLiveStage?.({
      taskId: "task-clear-first",
      epoch: 1,
      statusText: "Drawing",
      slides: [
        { slideIndex: 0, revision: 1, svg: "<svg><text>1</text></svg>" },
        { slideIndex: 1, revision: 2, svg: "<svg><text>2</text></svg>" },
        { slideIndex: 2, revision: 3, svg: "<svg><text>3</text></svg>" },
      ],
    });
    await waitFor(() => expect(container.querySelector('iframe[src*="session=live-clear-first&"]')).not.toBeNull());
    emit({ type: "state", sessionId: "live-clear-first", dirty: false });
    await waitFor(() => expect(commandOrder).toContain("draw:1"));

    // Evict Slide 1 while its draw is in-flight and Slides 2 & 3 are queued in the same batch:
    canvas.showLiveStage?.({
      taskId: "task-clear-first",
      epoch: 1,
      statusText: "Drawing",
      slides: [
        { slideIndex: 1, revision: 2, svg: "<svg><text>2</text></svg>" },
        { slideIndex: 2, revision: 3, svg: "<svg><text>3</text></svg>" },
      ],
    });
    slide1Gate.resolve({ ok: true, result: { slide: 1, objects: 0, canceled: true } });

    await waitFor(() => expect(commandOrder).toContain("draw:3"));
    expect(commandOrder).toEqual(["draw:1", "cancel", "clear:1", "draw:2", "draw:3"]);
  } finally {
    close();
  }
});

it("forwards Kit-reported selectedSlide, selectedSlideBlank, and untouched metadata on slide failures", async () => {
  const { container, emit, editor, canvas, close } = host();
  const slideFailure = vi.fn();
  const slideSuccess = vi.fn();
  editor.openLiveStage.mockResolvedValue(recording("live-selected-meta"));
  editor.command.mockImplementation((_sessionId: string, cmd: { method: string; slide?: number }) => {
    if (cmd.method === "stage.drawSlide") {
      if (cmd.slide === 1) {
        return Promise.resolve({
          ok: false,
          error: { code: "LIVE_STAGE_SLIDE_ERROR", message: "Mid-apply failure", selectedSlide: 1, selectedSlideBlank: true },
        });
      }
      if (cmd.slide === 2) {
        return Promise.resolve({
          ok: false,
          error: { code: "LIVE_STAGE_SLIDE_ERROR", message: "Too many shapes", selectedSlide: 1, selectedSlideBlank: true },
        });
      }
      if (cmd.slide === 3) {
        return Promise.resolve({
          ok: false,
          error: { code: "LIVE_STAGE_SLIDE_ERROR", message: "Invalid live stage command", untouched: true },
        });
      }
      return Promise.resolve({ ok: true, result: { slide: cmd.slide, selectedSlide: cmd.slide, selectedSlideBlank: false, objects: 1 } });
    }
    return Promise.resolve({ ok: true, result: { status: "stopped" } });
  });
  try {
    canvas.showLiveStage?.({
      taskId: "task-meta",
      epoch: 1,
      statusText: "Drawing",
      slides: [
        { slideIndex: 0, revision: 1, svg: "<svg><text>1</text></svg>" },
        { slideIndex: 1, revision: 2, svg: "<svg><text>2</text></svg>" },
        { slideIndex: 2, revision: 3, svg: "<svg><text>3</text></svg>" },
        { slideIndex: 3, revision: 4, svg: "<svg><text>4</text></svg>" },
      ],
      onSlideFailure: slideFailure,
      onSlideSuccess: slideSuccess,
    });
    await waitFor(() => expect(container.querySelector('iframe[src*="session=live-selected-meta&"]')).not.toBeNull());
    emit({ type: "state", sessionId: "live-selected-meta", dirty: false });

    await waitFor(() => expect(slideSuccess).toHaveBeenCalledWith(3, 4));
    expect(slideFailure).toHaveBeenNthCalledWith(1, 0, "Mid-apply failure", 1, { selectedSlideIndex: 0, selectedSlideBlank: true });
    expect(slideFailure).toHaveBeenNthCalledWith(2, 1, "Too many shapes", 2, { selectedSlideIndex: 0, selectedSlideBlank: true });
    expect(slideFailure).toHaveBeenNthCalledWith(3, 2, "Invalid live stage command", 3, { untouched: true });
  } finally {
    close();
  }
});

it("syncs Kit display state on clearSlide (switching to fallbackSlide or reporting blank) and on superseded draw receipts before revision fencing", async () => {
  const { container, emit, editor, canvas, close } = host();
  const displayEvents: Array<{ selectedSlideIndex: number; blank: boolean }> = [];
  const slideFailure = vi.fn();
  const slideSuccess = vi.fn();
  const rev2FailGate = Promise.withResolvers<unknown>();
  const rev3HoldGate = Promise.withResolvers<unknown>();
  const clearCommands: Array<{ slide?: number; fallbackSlide?: number }> = [];
  let slide2Calls = 0;

  editor.openLiveStage.mockResolvedValue(recording("live-r31"));
  editor.command.mockImplementation((_sessionId: string, cmd: { method: string; slide?: number; fallbackSlide?: number }) => {
    if (cmd.method === "stage.drawSlide") {
      if (cmd.slide === 1) {
        return Promise.resolve({ ok: true, result: { slide: 1, selectedSlide: 1, selectedSlideBlank: false, objects: 1 } });
      }
      if (cmd.slide === 2) {
        slide2Calls += 1;
        if (slide2Calls === 1) return rev2FailGate.promise;
        return rev3HoldGate.promise;
      }
    }
    if (cmd.method === "stage.clearSlide") {
      clearCommands.push({ slide: cmd.slide, fallbackSlide: cmd.fallbackSlide });
      if (cmd.fallbackSlide) {
        return Promise.resolve({
          ok: true,
          result: { slide: cmd.slide, objects: 0, cleared: true, selectedSlide: cmd.fallbackSlide, selectedSlideBlank: false },
        });
      }
      return Promise.resolve({
        ok: true,
        result: { slide: cmd.slide, objects: 0, cleared: true, selectedSlide: cmd.slide, selectedSlideBlank: true },
      });
    }
    return Promise.resolve({ ok: true, result: { status: "stopped" } });
  });

  try {
    canvas.showLiveStage?.({
      taskId: "task-r31",
      epoch: 1,
      statusText: "Drawing",
      slides: [
        { slideIndex: 0, revision: 1, svg: "<svg><text>1</text></svg>" },
        { slideIndex: 1, revision: 2, svg: "<svg><text>2-old</text></svg>" },
      ],
      onDisplayChange: d => displayEvents.push(d),
      onSlideFailure: slideFailure,
      onSlideSuccess: slideSuccess,
    });
    await waitFor(() => expect(container.querySelector('iframe[src*="session=live-r31&"]')).not.toBeNull());
    emit({ type: "state", sessionId: "live-r31", dirty: false });
    await waitFor(() => expect(slide2Calls).toBe(1));

    // R31 P2-2: Supersede Slide 2 (rev 2 -> rev 3) BEFORE rev 2's mid-apply failure returns.
    canvas.showLiveStage?.({
      taskId: "task-r31",
      epoch: 1,
      statusText: "Drawing",
      slides: [
        { slideIndex: 0, revision: 1, svg: "<svg><text>1</text></svg>" },
        { slideIndex: 1, revision: 3, svg: "<svg><text>2-new</text></svg>" },
      ],
      onDisplayChange: d => displayEvents.push(d),
      onSlideFailure: slideFailure,
      onSlideSuccess: slideSuccess,
    });
    rev2FailGate.resolve({
      ok: false,
      error: { code: "LIVE_STAGE_SLIDE_ERROR", message: "stale rev 2 fail", selectedSlide: 2, selectedSlideBlank: true },
    });

    // While rev 3 is still pending, stale rev 2 failure MUST be fenced from warnings/counts,
    // yet Kit's real selectedSlide=2 & blank=true MUST sync immediately via onDisplayChange!
    await waitFor(() => expect(slide2Calls).toBe(2));
    expect(slideFailure).not.toHaveBeenCalled();
    expect(displayEvents.at(-1)).toEqual({ selectedSlideIndex: 1, blank: true });

    // Now rev 3 completes cleanly -> display syncs to Slide 2 (blank: false).
    rev3HoldGate.resolve({ ok: true, result: { slide: 2, selectedSlide: 2, selectedSlideBlank: false, objects: 2 } });
    await waitFor(() => expect(slideSuccess).toHaveBeenCalledWith(1, 3));
    expect(displayEvents.at(-1)).toEqual({ selectedSlideIndex: 1, blank: false });

    // R31 P2-1: Evict currently selected Slide 2 while Slide 1 is still valid & drawn ->
    // stage.clearSlide MUST send fallbackSlide: 1 and sync display back to Slide 1 (blank: false)!
    canvas.showLiveStage?.({
      taskId: "task-r31",
      epoch: 1,
      statusText: "Drawing",
      slides: [{ slideIndex: 0, revision: 1, svg: "<svg><text>1</text></svg>" }],
      onDisplayChange: d => displayEvents.push(d),
      onSlideFailure: slideFailure,
      onSlideSuccess: slideSuccess,
    });
    await waitFor(() => expect(clearCommands).toHaveLength(1));
    expect(clearCommands[0]).toEqual({ slide: 2, fallbackSlide: 1 });
    await waitFor(() => expect(displayEvents.at(-1)).toEqual({ selectedSlideIndex: 0, blank: false }));
  } finally {
    close();
  }
});

it("invalidates prior drawn slide on post-clear redraw failure (never picking it as clearSlide fallback) while preserving drawn slide on pre-check redraw failure", async () => {
  for (const mode of ["cleared-redraw-fail", "precheck-redraw-fail"] as const) {
    const { container, emit, editor, canvas, close } = host();
    const displayEvents: Array<{ selectedSlideIndex: number; blank: boolean }> = [];
    const clearCommands: Array<{ slide?: number; fallbackSlide?: number }> = [];
    const slideFailure = vi.fn();
    let slide1Calls = 0;

    editor.openLiveStage.mockResolvedValue(recording(`live-r32-${mode}`));
    editor.command.mockImplementation((_sessionId: string, cmd: { method: string; slide?: number; fallbackSlide?: number }) => {
      if (cmd.method === "stage.drawSlide") {
        if (cmd.slide === 1) {
          slide1Calls += 1;
          if (slide1Calls === 1) {
            return Promise.resolve({ ok: true, result: { slide: 1, selectedSlide: 1, selectedSlideBlank: false, objects: 2 } });
          }
          if (mode === "cleared-redraw-fail") {
            return Promise.resolve({
              ok: false,
              error: {
                code: "LIVE_STAGE_SLIDE_ERROR",
                message: "redraw cleared old slide 1 then failed",
                selectedSlide: 1,
                selectedSlideBlank: true,
                slideCleared: true,
              },
            });
          }
          return Promise.resolve({
            ok: false,
            error: {
              code: "LIVE_STAGE_SLIDE_ERROR",
              message: "redraw precheck failed before touching slide 1",
              selectedSlide: 1,
              selectedSlideBlank: false,
            },
          });
        }
        return Promise.resolve({ ok: true, result: { slide: cmd.slide, selectedSlide: cmd.slide, selectedSlideBlank: false, objects: 1 } });
      }
      if (cmd.method === "stage.clearSlide") {
        clearCommands.push({ slide: cmd.slide, fallbackSlide: cmd.fallbackSlide });
        if (cmd.fallbackSlide) {
          return Promise.resolve({
            ok: true,
            result: { slide: cmd.slide, objects: 0, cleared: true, selectedSlide: cmd.fallbackSlide, selectedSlideBlank: false },
          });
        }
        return Promise.resolve({
          ok: true,
          result: { slide: cmd.slide, objects: 0, cleared: true, selectedSlide: cmd.slide, selectedSlideBlank: true },
        });
      }
      return Promise.resolve({ ok: true, result: { status: "stopped" } });
    });

    try {
      canvas.showLiveStage?.({
        taskId: `task-r32-${mode}`,
        epoch: 1,
        statusText: "Drawing",
        slides: [{ slideIndex: 0, revision: 1, svg: "<svg><text>S1 v1</text></svg>" }],
        onDisplayChange: d => displayEvents.push(d),
        onSlideFailure: slideFailure,
      });
      await waitFor(() => expect(container.querySelector(`iframe[src*="session=live-r32-${mode}&"]`)).not.toBeNull());
      emit({ type: "state", sessionId: `live-r32-${mode}`, dirty: false });
      await waitFor(() => expect(container.querySelector(`[data-live-stage-task="task-r32-${mode}"]`)?.getAttribute("data-drawn-slides")).toBe("1"));

      // Redraw Slide 1 (rev 2) -> fails either post-clear OR pre-check.
      // In BOTH modes, current-revision drawn count MUST drop to "0" as soon as rev 2 replaces rev 1,
      // while `kitDrawnSlides` preserves Slide 1 ONLY in precheck-redraw-fail so clearSlide can still fall back to it!
      canvas.showLiveStage?.({
        taskId: `task-r32-${mode}`,
        epoch: 1,
        statusText: "Drawing",
        slides: [{ slideIndex: 0, revision: 2, svg: "<svg><text>S1 v2</text></svg>" }],
        onDisplayChange: d => displayEvents.push(d),
        onSlideFailure: slideFailure,
      });
      await waitFor(() => expect(slideFailure).toHaveBeenCalledTimes(1));
      expect(container.querySelector(`[data-live-stage-task="task-r32-${mode}"]`)?.getAttribute("data-drawn-slides")).toBe("0");

      // Draw Slide 2 (rev 3), then evict Slide 2:
      canvas.showLiveStage?.({
        taskId: `task-r32-${mode}`,
        epoch: 1,
        statusText: "Drawing",
        slides: [
          { slideIndex: 0, revision: 2, svg: "<svg><text>S1 v2</text></svg>" },
          { slideIndex: 1, revision: 3, svg: "<svg><text>S2 v3</text></svg>" },
        ],
        onDisplayChange: d => displayEvents.push(d),
        onSlideFailure: slideFailure,
      });
      await waitFor(() => expect(displayEvents.at(-1)).toEqual({ selectedSlideIndex: 1, blank: false }));

      canvas.showLiveStage?.({
        taskId: `task-r32-${mode}`,
        epoch: 1,
        statusText: "Drawing",
        slides: [{ slideIndex: 0, revision: 2, svg: "<svg><text>S1 v2</text></svg>" }],
        onDisplayChange: d => displayEvents.push(d),
        onSlideFailure: slideFailure,
      });
      await waitFor(() => expect(clearCommands).toHaveLength(1));
      if (mode === "cleared-redraw-fail") {
        expect(clearCommands[0]).toEqual({ slide: 2, fallbackSlide: undefined });
        expect(displayEvents.at(-1)).toEqual({ selectedSlideIndex: 1, blank: true });
      } else {
        // Kit still switches back to intact physical Slide 1 (fallbackSlide: 1), while Shell keeps
        // blank: true + staleOnly: true because Kit physically holds intact stale rev 1 rather than
        // current snapshot rev 2 (R60 P2).
        expect(clearCommands[0]).toEqual({ slide: 2, fallbackSlide: 1 });
        expect(displayEvents.at(-1)).toEqual({ selectedSlideIndex: 0, blank: true, staleOnly: true });
      }
    } finally {
      close();
    }
  }
});

it("tracks physical Kit draw from late superseded success receipt so subsequent clearSlide can fall back to intact slide after rev 2 precheck fails", async () => {
  const { container, emit, editor, canvas, close } = host();
  const displayEvents: Array<{ selectedSlideIndex: number; blank: boolean }> = [];
  const clearCommands: Array<{ slide?: number; fallbackSlide?: number }> = [];
  const slideFailure = vi.fn();
  const slideSuccess = vi.fn();
  const rev1Gate = Promise.withResolvers<unknown>();
  let slide1Calls = 0;

  editor.openLiveStage.mockResolvedValue(recording("live-r33-fallback"));
  editor.command.mockImplementation((_sessionId: string, cmd: { method: string; slide?: number; fallbackSlide?: number }) => {
    if (cmd.method === "stage.drawSlide") {
      if (cmd.slide === 1) {
        slide1Calls += 1;
        if (slide1Calls === 1) return rev1Gate.promise;
        // rev 2 fails PRE-CHECK before touching intact Slide 1 in Kit.
        return Promise.resolve({
          ok: false,
          error: {
            code: "LIVE_STAGE_SLIDE_ERROR",
            message: "rev 2 precheck failed",
            selectedSlide: 1,
            selectedSlideBlank: false,
          },
        });
      }
      return Promise.resolve({ ok: true, result: { slide: cmd.slide, selectedSlide: cmd.slide, selectedSlideBlank: false, objects: 1 } });
    }
    if (cmd.method === "stage.clearSlide") {
      clearCommands.push({ slide: cmd.slide, fallbackSlide: cmd.fallbackSlide });
      return Promise.resolve({
        ok: true,
        result: {
          slide: cmd.slide,
          objects: 0,
          cleared: true,
          selectedSlide: cmd.fallbackSlide ?? cmd.slide,
          selectedSlideBlank: !cmd.fallbackSlide,
        },
      });
    }
    return Promise.resolve({ ok: true, result: { status: "stopped" } });
  });

  try {
    canvas.showLiveStage?.({
      taskId: "task-r33",
      epoch: 1,
      statusText: "Drawing",
      slides: [{ slideIndex: 0, revision: 1, svg: "<svg><text>S1 rev1</text></svg>" }],
      onDisplayChange: d => displayEvents.push(d),
      onSlideFailure: slideFailure,
      onSlideSuccess: slideSuccess,
    });
    await waitFor(() => expect(container.querySelector('iframe[src*="session=live-r33-fallback&"]')).not.toBeNull());
    emit({ type: "state", sessionId: "live-r33-fallback", dirty: false });
    await waitFor(() => expect(slide1Calls).toBe(1));

    // Supersede Slide 1 (rev 1 -> rev 2) BEFORE rev 1's success receipt arrives.
    canvas.showLiveStage?.({
      taskId: "task-r33",
      epoch: 1,
      statusText: "Drawing",
      slides: [{ slideIndex: 0, revision: 2, svg: "<svg><text>S1 rev2</text></svg>" }],
      onDisplayChange: d => displayEvents.push(d),
      onSlideFailure: slideFailure,
      onSlideSuccess: slideSuccess,
    });
    rev1Gate.resolve({ ok: true, result: { slide: 1, selectedSlide: 1, selectedSlideBlank: false, objects: 2 } });

    // Late rev 1 receipt is fenced from onSlideSuccess / drawnSlides, while rev 2 precheck fails cleanly
    // (selectedSlideBlank is normalized to true because Kit physically holds stale rev 1, not current rev 2):
    await waitFor(() => expect(slideFailure).toHaveBeenCalledWith(0, "rev 2 precheck failed", 2, { selectedSlideIndex: 0, selectedSlideBlank: true }));
    expect(slideSuccess).not.toHaveBeenCalled();
    expect(container.querySelector('[data-live-stage-task="task-r33"]')?.getAttribute("data-drawn-slides")).toBe("0");

    // Draw Slide 2 (rev 3), then evict Slide 2 -> MUST STILL pick intact Slide 1 as fallbackSlide
    // while keeping blank: true so Shell covers stale physical rev 1 with rev 2's static preview!
    canvas.showLiveStage?.({
      taskId: "task-r33",
      epoch: 1,
      statusText: "Drawing",
      slides: [
        { slideIndex: 0, revision: 2, svg: "<svg><text>S1 rev2</text></svg>" },
        { slideIndex: 1, revision: 3, svg: "<svg><text>S2 rev3</text></svg>" },
      ],
      onDisplayChange: d => displayEvents.push(d),
      onSlideFailure: slideFailure,
      onSlideSuccess: slideSuccess,
    });
    await waitFor(() => expect(slideSuccess).toHaveBeenCalledWith(1, 3));

    canvas.showLiveStage?.({
      taskId: "task-r33",
      epoch: 1,
      statusText: "Drawing",
      slides: [{ slideIndex: 0, revision: 2, svg: "<svg><text>S1 rev2</text></svg>" }],
      onDisplayChange: d => displayEvents.push(d),
      onSlideFailure: slideFailure,
      onSlideSuccess: slideSuccess,
    });
    await waitFor(() => expect(clearCommands).toHaveLength(1));
    expect(clearCommands[0]).toEqual({ slide: 2, fallbackSlide: 1 });
    await waitFor(() => expect(displayEvents.at(-1)).toEqual({ selectedSlideIndex: 0, blank: true, staleOnly: true }));
  } finally {
    close();
  }
});

it("immediately cancels a stale preparing draw when a newer revision arrived first, and rejects clearSlide receipts with non-zero objects (R44)", async () => {
  const { container, emit, editor, canvas, close } = host();
  const displayEvents: Array<{ selectedSlideIndex: number | null; blank: boolean; ackId?: string }> = [];
  const cancelCalls: number[] = [];
  let slide1Calls = 0;
  let clearCalls = 0;
  let slide1V1DrawId = "";
  const v1Gate = Promise.withResolvers<unknown>();

  editor.openLiveStage.mockResolvedValue(recording("live-r44"));
  editor.command.mockImplementation((_sessionId: string, cmd: { method: string; slide?: number; drawId?: string }) => {
    if (cmd.method === "stage.cancel") {
      cancelCalls.push(Date.now());
      return Promise.resolve({ ok: true, result: { status: "stopped" } });
    }
    if (cmd.method === "stage.drawSlide") {
      if (cmd.slide === 1) {
        slide1Calls += 1;
        if (slide1Calls === 1) {
          slide1V1DrawId = cmd.drawId ?? "";
          return v1Gate.promise;
        }
        return Promise.resolve({ ok: true, result: { slide: 1, selectedSlide: 1, selectedSlideBlank: false, objects: 2 } });
      }
      return Promise.resolve({ ok: true, result: { slide: cmd.slide, selectedSlide: cmd.slide, selectedSlideBlank: false, objects: 2 } });
    }
    if (cmd.method === "stage.clearSlide") {
      clearCalls += 1;
      if (clearCalls === 1) {
        // R44 P3: Contradictory clear receipt with objects: 7 MUST be rejected and NOT update display!
        return Promise.resolve({
          ok: true,
          result: { slide: cmd.slide, objects: 7, cleared: true, selectedSlide: 1, selectedSlideBlank: false },
        });
      }
      return Promise.resolve({
        ok: true,
        result: { slide: cmd.slide, objects: 0, cleared: true, selectedSlide: 1, selectedSlideBlank: false },
      });
    }
    return Promise.resolve({ ok: true, result: { acked: true } });
  });

  try {
    canvas.showLiveStage?.({
      taskId: "task-r44",
      epoch: 1,
      statusText: "Drawing",
      deferCoverAck: true,
      slides: [{ slideIndex: 0, revision: 1, svg: "<svg><text>S1 v1</text></svg>" }],
      onDisplayChange: d => displayEvents.push(d),
    });
    await waitFor(() => expect(container.querySelector('iframe[src*="session=live-r44&"]')).not.toBeNull());
    emit({ type: "state", sessionId: "live-r44", dirty: false });
    await waitFor(() => expect(slide1Calls).toBe(1));

    // R44 P2-1: New revision v2 arrives BEFORE v1 emits phase: "preparing"!
    canvas.showLiveStage?.({
      taskId: "task-r44",
      epoch: 1,
      statusText: "Drawing",
      deferCoverAck: true,
      slides: [
        { slideIndex: 0, revision: 2, svg: "<svg><text>S1 v2</text></svg>" },
        { slideIndex: 1, revision: 3, svg: "<svg><text>S2 v3</text></svg>" },
      ],
      onDisplayChange: d => displayEvents.push(d),
    });
    expect(cancelCalls).toHaveLength(0);

    // Now stale v1 emits phase: "preparing": createKitCanvas MUST immediately send stage.cancel
    // (and MUST NOT emit an ackId display event for stale v1)!
    emit({ type: "stageProgress", sessionId: "live-r44", drawId: slide1V1DrawId, slide: 1, phase: "preparing" });
    await waitFor(() => expect(cancelCalls).toHaveLength(1));
    expect(displayEvents.some(d => d.ackId === slide1V1DrawId)).toBe(false);

    // Settle cancelled v1 so v2 & S2 draw cleanly.
    v1Gate.resolve({ ok: true, result: { slide: 1, objects: 0, canceled: true } });
    await waitFor(() => expect(container.querySelector('[data-live-stage-task="task-r44"]')?.getAttribute("data-drawn-slides")).toBe("2"));

    // Evict Slide 2: first clearSlide receipt has contradictory `objects: 7` -> MUST be rejected (not update display)
    // and retried cleanly until valid `objects: 0` receipt arrives!
    displayEvents.length = 0;
    canvas.showLiveStage?.({
      taskId: "task-r44",
      epoch: 1,
      statusText: "Drawing",
      deferCoverAck: true,
      slides: [{ slideIndex: 0, revision: 2, svg: "<svg><text>S1 v2</text></svg>" }],
      onDisplayChange: d => displayEvents.push(d),
    });
    await waitFor(() => expect(clearCalls).toBe(2));
    // Eviction covers Slide 2 immediately, the invalid objects: 7 receipt emits NOTHING,
    // and only the second valid objects: 0 clear receipt switches display to Slide 1!
    expect(displayEvents).toEqual([
      { selectedSlideIndex: 1, blank: true },
      { selectedSlideIndex: 0, blank: false },
    ]);
  } finally {
    close();
  }
});
