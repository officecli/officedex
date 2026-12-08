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
