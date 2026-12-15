import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocaleProvider } from "@officedex/ui-shared/i18n";

import { SEED_ACTIVE_FILE_ID, SEED_FOLDER_ID, SEED_OPEN_FILE_IDS } from "../port/fake/seed";
import { renderShell } from "../test/renderShell";
import { CHAT_DEFAULT_WIDTH, CHAT_MAX_WIDTH, CHAT_MIN_WIDTH } from "../state/shellReducer";
import { EditorCanvasHost, type EditorCanvasHostProps } from "./EditorCanvasHost";
import type { CanvasAdapter, CanvasLivePresentationStage } from "./canvasContract";
import { createTestCanvasAdapter } from "./testCanvasAdapter";

// `globals: false` in vite.config means Testing Library never registers its own
// afterEach, so every suite in this repo unmounts explicitly.
afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.liveStageTrace;
});

it.each(["content", "failed", "completed"] as const)(
  "does not mark the skeleton hidden on navigation, but marks it when the same task reaches %s",
  end => {
    const running: NonNullable<EditorCanvasHostProps["stageTask"]> = {
      id: `skeleton-exit-${end}`, title: "Report", folderId: "folder-1",
      documentType: "docx", status: "working", phase: "Planning",
      steps: [], messages: [], question: null, suggestion: null,
    };
    const view = (stageTask: EditorCanvasHostProps["stageTask"], hostDocumentStage?: EditorCanvasHostProps["hostDocumentStage"]) => (
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost file={null} visible stage stageTask={stageTask} hostDocumentStage={hostDocumentStage} />
      </LocaleProvider>
    );
    const marks = () => (JSON.parse(document.documentElement.dataset.liveStageTrace ?? "[]") as Array<{
      taskId: string; marks: Array<{ name: string }>;
    }>).find(item => item.taskId === running.id)?.marks.map(mark => mark.name);
    const { rerender } = render(view(running));
    expect(document.querySelector("[data-generating-stage]")).not.toBeNull();
    rerender(view(null));
    rerender(view({ ...running, id: "another-conversation-task" }));
    expect(marks()).toEqual(["task.start"]);
    if (end === "content") {
      rerender(view(running, {
        taskId: running.id,
        blocks: [{ sequence: 1, op: { kind: "meta", title: "Actual report" } }],
      }));
      expect(marks()).toEqual(["task.start", "first_real_content", "skeleton.hidden"]);
    } else {
      rerender(view({ ...running, status: "done", outcome: end }));
      expect(marks()).toEqual(["task.start", "task.completed", "skeleton.hidden"]);
    }
    expect(document.querySelector("[data-generating-stage]")).toBeNull();
  },
);

describe("EditorCanvasHost final file handoff", () => {
  function taskFiles(id: string, type: "slides" | "sheet" | "doc", replacesWorkbook = false) {
    const documentType = { slides: "pptx", sheet: "xlsx", doc: "docx" } as const;
    const running: NonNullable<EditorCanvasHostProps["stageTask"]> = {
      id, title: "Report", folderId: "folder", documentType: documentType[type],
      status: "working", phase: "保存文件", steps: [], messages: [], question: null, suggestion: null,
      outline: [{ slide: 1, title: "Sales", state: "ready" }],
    };
    const file: NonNullable<EditorCanvasHostProps["file"]> = {
      id: `file-${id}`, type, name: `Report.${documentType[type]}`, folderId: "folder",
      artifactTaskId: replacesWorkbook ? "original" : id, pinned: false, dirty: false,
      createdAt: 1, updatedAt: 1, lastOpenedAt: null,
    };
    const completed: typeof running = {
      ...running, status: "done", outcome: "completed", artifact: { path: file.name, fileId: file.id },
    };
    const live = { visible: true, stage: true, file: null, stageTask: running };
    const final = { visible: true, stage: false, file, stageTask: completed };
    const stream: Partial<EditorCanvasHostProps> = type === "slides" ? {
      hostStage: { taskId: id, slide: {
        type: "pptx.vibe_ops", taskId: id, sessionId: id, slideIndex: 0, phase: "ready",
        svg: '<svg xmlns="http://www.w3.org/2000/svg"/>',
      } },
    } : type === "sheet" ? {
      hostWorkbookStage: { taskId: id, statusText: "Writing", regions: [
        { sequence: 1, region: { kind: "workbook_meta", title: "Report", sheetNames: ["Sales"] } },
      ] },
    } : {
      hostDocumentStage: { taskId: id, statusText: "Writing", blocks: [
        { sequence: 1, op: { kind: "meta", title: "Report" } },
      ] },
    };
    return { live, final, stream };
  }

  function mount(initial: EditorCanvasHostProps) {
    const draft = () => document.querySelector("[data-live-stage-draft]");
    const draftsAtShow: Array<Element | null> = [];
    const show = vi.fn<CanvasAdapter["show"]>(() => { draftsAtShow.push(draft()); });
    const adapter = {
      supportsLiveStage: true, mount: vi.fn(), show, hide: vi.fn(), unmount: vi.fn(),
      showLiveStage: vi.fn<NonNullable<CanvasAdapter["showLiveStage"]>>(),
      showLiveWorkbookStage: vi.fn<NonNullable<CanvasAdapter["showLiveWorkbookStage"]>>(),
      showLiveDocumentStage: vi.fn<NonNullable<CanvasAdapter["showLiveDocumentStage"]>>(),
    };
    const view = (props: EditorCanvasHostProps) => (
      <LocaleProvider initialLocale="en"><EditorCanvasHost {...props} adapter={adapter} /></LocaleProvider>
    );
    const { rerender } = render(view(initial));
    return {
      draft, show, draftsAtShow, switchTo: (props: EditorCanvasHostProps) => rerender(view(props)),
      handoff: () => show.mock.lastCall?.[1]?.liveStageHandoff,
      native: () => adapter.showLiveStage.mock.lastCall?.[0] ?? adapter.showLiveWorkbookStage.mock.lastCall?.[0] ??
        adapter.showLiveDocumentStage.mock.lastCall?.[0],
    };
  }

  it.each([
    ["slides", false], ["sheet", false], ["sheet", true], ["doc", false],
  ] as const)("opens completed %s directly (replacement: %s), even with persisted content", (type, replace) => {
    const { final, stream } = taskFiles(`history-${type}-${replace}`, type, replace);
    const host = mount(type === "doc" ? { ...final, ...stream } : final);
    expect(host.draft()).toBeNull();
    host.switchTo(taskFiles("other-file", "doc").final);
    host.switchTo({ ...final, ...stream, stage: true });
    expect(host.draft()).toBeNull();
    expect(host.show.mock.lastCall?.[0]).toBe(final.file);
    expect(host.draftsAtShow.every(node => !node)).toBe(true);
    for (const [, options] of host.show.mock.calls) expect(options).not.toHaveProperty("liveStageHandoff");
  });

  it("does not start a handoff for a task seen only while hidden or in demo mode", () => {
    const { live, final } = taskFiles("unwatched", "slides");
    const host = mount({ ...live, visible: false });
    host.switchTo({ ...live, fileless: true });
    host.switchTo(final);
    expect(host.draftsAtShow).toEqual([null]);
    expect(host.handoff()).toBeUndefined();
  });

  it("preserves native ownership across Home but discards it on visible demo navigation", () => {
    const { live, final, stream } = taskFiles("native-home", "slides");
    const host = mount({ ...live, ...stream });
    act(() => host.native()!.onFirstFrame!());
    host.switchTo({ visible: false, file: null });
    host.switchTo(final);
    expect(host.handoff()?.taskId).toBe(live.stageTask.id);
    expect(host.draftsAtShow).toEqual([null]);
    host.switchTo({ ...live, fileless: true });
    host.switchTo(final);
    expect(host.handoff()).toBeUndefined();
    expect(host.draft()).toBeNull();
  });

  it("forgets a watched stage on a conversation switch and does not trace a historical completion", () => {
    const a = taskFiles("watched-a", "slides");
    const b = taskFiles("completed-b", "sheet");
    const host = mount(a.live);
    expect(host.draft()).not.toBeNull();
    host.switchTo(b.final);
    expect(host.draft()).toBeNull();
    host.switchTo(a.final);
    expect(host.draft()).toBeNull();
    expect(host.draftsAtShow).toEqual([null, null]);
    for (const [, options] of host.show.mock.calls) expect(options).not.toHaveProperty("liveStageHandoff");
    const traces = JSON.parse(document.documentElement.dataset.liveStageTrace ?? "[]");
    expect(traces.find((trace: { taskId: string }) => trace.taskId === a.live.stageTask.id).marks)
      .toEqual([{ name: "task.start", ms: expect.any(Number) }, { name: "first_real_content", ms: expect.any(Number) }]);
  });

  it("retains the slide draft across Home, replaces the phase once, and never repeats a finished handoff", () => {
    const { live, final } = taskFiles("home", "slides");
    const host = mount(live);
    const status = () => host.draft()?.querySelector(".dx-draft-status-text")?.textContent;
    expect(status()).toBe("保存文件");
    host.switchTo({ visible: false, file: null });
    host.switchTo(final);
    expect(host.handoff()?.taskId).toBe(live.stageTask.id);
    expect(status()).toBe("Opening final file");
    expect(document.querySelector(".dx-live-stage-notice")).toBeNull();
    expect(document.documentElement.dataset.liveStageTrace).toContain("task.completed");
    act(() => host.handoff()!.onReady());
    expect(host.draft()).toBeNull();
    host.switchTo({ ...final, visible: false });
    host.switchTo(final);
    expect(host.draft()).toBeNull();
    expect(host.show.mock.calls.filter(([, options]) => options?.liveStageHandoff)).toHaveLength(1);
  });

  it("uses just the slide status bar while awaiting the artifact and until first paint", () => {
    const { live, final } = taskFiles("fast", "slides");
    const host = mount(live);
    host.switchTo({ ...live, stageTask: final.stageTask });
    expect(host.draft()?.querySelector(".dx-draft-status-text")?.textContent).toBe("Opening final file");
    expect(document.querySelector(".dx-live-stage-notice")).toBeNull();
    host.switchTo({ ...final, stageTask: null });
    expect(host.draft()?.querySelector(".dx-draft-status-text")?.textContent).toBe("Opening final file");
    act(() => host.handoff()!.onReady());
    expect(host.draft()).toBeNull();
  });

  it("hands off an existing workbook only after watching its append task", () => {
    const { live, final } = taskFiles("append", "sheet", true);
    const host = mount(live);
    host.switchTo({ ...live, stageTask: final.stageTask });
    expect(document.querySelector(".dx-live-stage-notice")?.textContent).toBe("Opening final file");
    host.switchTo(final);
    expect(host.handoff()).toMatchObject({ taskId: "append", replacesWorkbook: true });
    expect(host.draft()).not.toBeNull();
    act(() => host.handoff()!.onReady());
    expect(host.draft()).toBeNull();
    expect(host.handoff()).toBeUndefined();
  });

  describe.each(["slides", "sheet", "doc"] as const)("%s", type => {
    it.each([false, true])("keeps only the actual handoff cover (session lost: %s)", lost => {
      const { live, final, stream } = taskFiles(`native-${type}-${lost}`, type);
      const host = mount({ ...live, ...stream });
      act(() => host.native()!.onFirstFrame!());
      expect(host.draft()?.getAttribute("data-draft-concealed")).toBe("true");
      if (lost) act(() => host.native()!.onSessionFallback!());
      host.switchTo({ ...live, ...stream, stageTask: final.stageTask });
      if (!lost) expect(document.querySelector(".dx-live-stage-notice")?.textContent).toBe("Opening final file");
      host.switchTo({ ...final, ...stream });
      expect(host.handoff()?.taskId).toBe(live.stageTask.id);
      if (lost) {
        expect(host.draft()?.getAttribute("data-draft-concealed")).toBeNull();
        expect(host.draftsAtShow[0]).toBe(host.draft());
        const selector = type === "slides" ? ".dx-draft-status-text" : ".dx-live-stage-notice";
        expect(document.querySelector(selector)?.textContent).toBe("Opening final file");
      } else {
        expect(host.draftsAtShow).toEqual([null]);
        expect(host.draft()).toBeNull();
      }
      act(() => host.handoff()!.onReady());
      expect(host.draft()).toBeNull();
      expect(document.querySelector(".dx-live-stage-notice")).toBeNull();
    });
  });
});

/**
 * The guard for decision 4.
 *
 * The prototype animated a fake continuity across its layout changes because
 * its render path rebuilt the editor every time. This suite asserts the real
 * thing instead: the canvas host is the same DOM node before and after every
 * layout change the shell can make. If someone reintroduces a conditional
 * render around the document region, these fail immediately.
 */
describe("EditorCanvasHost document zoom (UI-14)", () => {
  afterEach(() => localStorage.removeItem("officedex.shell.documentView.v1"));

  it("opens a file the user never zoomed at 80% and brings each file back at its own zoom", async () => {
    const [first, second] = SEED_OPEN_FILE_IDS;
    const canvas = createTestCanvasAdapter();
    const shell = await renderShell({ canvas: canvas.adapter });
    await shell.dispatch({ type: "open-file", fileId: first! });
    expect(canvas.show.mock.calls.at(-1)?.[1]).toMatchObject({ zoom: 80 });

    canvas.zoom(first!, 125);
    await shell.dispatch({ type: "open-file", fileId: second! });
    expect(canvas.show.mock.calls.at(-1)?.[0].id).toBe(second);
    expect(canvas.show.mock.calls.at(-1)?.[1]).toMatchObject({ zoom: 80 });
    canvas.zoom(second!, "fit-page");

    // Back on the first tab, and again after a trip Home: each keeps its own.
    await shell.dispatch({ type: "activate-file", fileId: first! });
    expect(canvas.show.mock.calls.at(-1)?.[1]).toMatchObject({ zoom: 125 });
    await shell.dispatch({ type: "go", page: "home" });
    await shell.dispatch({ type: "activate-file", fileId: second! });
    expect(canvas.show.mock.calls.at(-1)?.[1]).toMatchObject({ zoom: "fit-page" });
  });

  it("remembers the zoom across a fresh shell, as on reopening the app", async () => {
    const canvas = createTestCanvasAdapter();
    const shell = await renderShell({ canvas: canvas.adapter });
    await shell.dispatch({ type: "open-file", fileId: SEED_ACTIVE_FILE_ID });
    canvas.zoom(SEED_ACTIVE_FILE_ID, 150);
    cleanup();

    const next = createTestCanvasAdapter();
    const reopened = await renderShell({ canvas: next.adapter, keepStorage: true });
    await reopened.dispatch({ type: "open-file", fileId: SEED_ACTIVE_FILE_ID });
    expect(next.show.mock.calls.at(-1)?.[1]).toMatchObject({ zoom: 150 });
  });
});

describe("EditorCanvasHost persistence", () => {
  it("selects the live stage explicitly and returns to a Local document", async () => {
    const canvas = createTestCanvasAdapter();
    const showFileless = vi.fn();
    canvas.adapter.showFileless = showFileless;
    const shell = await renderShell({ canvas: canvas.adapter });
    await shell.dispatch({ type: "open-local-file", fileId: SEED_ACTIVE_FILE_ID });
    await shell.dispatch({ type: "enter-stage" });
    expect(showFileless).toHaveBeenLastCalledWith({ demo: false });
    showFileless.mockClear();
    await shell.dispatch({ type: "open-local-file", fileId: SEED_ACTIVE_FILE_ID });
    expect(canvas.show.mock.calls.at(-1)?.[0].id).toBe(SEED_ACTIVE_FILE_ID);
    expect(showFileless).not.toHaveBeenCalled();
  });

  it("keeps the same host node across every page the shell can show", async () => {
    const shell = await renderShell();
    await shell.dispatch({ type: "open-file", fileId: SEED_ACTIVE_FILE_ID });

    const before = shell.canvasHost();
    for (const page of ["home", "local", "settings"] as const) {
      await shell.dispatch({ type: "go", page });
      const during = shell.canvasHost();
      // Still in the document while the page shows, just not visible.
      expect(Object.is(before, during)).toBe(true);
      expect(during.closest("[hidden]")).not.toBeNull();
    }

    // And a project's Assets list, which is the page a conversation opens onto.
    await shell.dispatch({ type: "open-chat", chat: { folderId: SEED_FOLDER_ID, conversationId: null } });
    expect(Object.is(before, shell.canvasHost())).toBe(true);

    await shell.dispatch({ type: "activate-file", fileId: SEED_ACTIVE_FILE_ID });
    const after = shell.canvasHost();
    expect(Object.is(before, after)).toBe(true);
    expect(after.closest("[hidden]")).toBeNull();
  });

  it("keeps the same host node across a tab switch and reflects the new file type", async () => {
    const shell = await renderShell();
    for (const fileId of SEED_OPEN_FILE_IDS) {
      await shell.dispatch({ type: "open-file", fileId });
    }

    const before = shell.canvasHost();
    expect(before.dataset.fileType).toBe("slides");

    await shell.dispatch({ type: "activate-file", fileId: "file-forecast" });
    const after = shell.canvasHost();

    expect(Object.is(before, after)).toBe(true);
    expect(after.dataset.fileType).toBe("sheet");
  });

  /*
   * What the stable node buys: the adapter is mounted once, into that node, and
   * is told which file to show. A layout change is a `show`/`hide`, never a
   * teardown — an editor that were rebuilt per navigation would lose the
   * document's undo stack and whatever the user had typed into it.
   */
  it("mounts the adapter once and tells it which file to show", async () => {
    const canvas = createTestCanvasAdapter();
    const shell = await renderShell({ canvas: canvas.adapter });
    await shell.dispatch({ type: "open-file", fileId: SEED_ACTIVE_FILE_ID });

    expect(canvas.mount).toHaveBeenCalledOnce();
    expect(canvas.mount.mock.calls[0]?.[0]).toBe(shell.canvasHost());
    expect(canvas.show.mock.calls.at(-1)?.[0].id).toBe(SEED_ACTIVE_FILE_ID);

    await shell.dispatch({ type: "open-file", fileId: "file-forecast" });
    expect(canvas.show.mock.calls.at(-1)?.[0].id).toBe("file-forecast");

    await shell.dispatch({ type: "go", page: "home" });
    expect(canvas.hide).toHaveBeenCalled();

    await shell.dispatch({ type: "activate-file", fileId: SEED_ACTIVE_FILE_ID });
    expect(canvas.show.mock.calls.at(-1)?.[0].id).toBe(SEED_ACTIVE_FILE_ID);
    expect(canvas.mount).toHaveBeenCalledOnce();
    expect(canvas.unmount).not.toHaveBeenCalled();
  });

  /*
   * Which toolbar a document gets follows how its tab was opened: beside a
   * conversation the editor shares the window and gets the single-line
   * toolbar; from Local it keeps the full ribbon. The tab remembers which.
   */
  it("asks for a compact toolbar for a document opened from a conversation and a full one from Local", async () => {
    const canvas = createTestCanvasAdapter();
    const shell = await renderShell({ canvas: canvas.adapter });

    await shell.dispatch({ type: "open-local-file", fileId: SEED_ACTIVE_FILE_ID });
    expect(canvas.show.mock.calls.at(-1)).toEqual([
      expect.objectContaining({ id: SEED_ACTIVE_FILE_ID }),
      { toolbarProfile: "full", zoom: 80 },
    ]);

    await shell.dispatch({ type: "open-chat", chat: { folderId: SEED_FOLDER_ID, conversationId: null } });
    await shell.dispatch({ type: "open-file", fileId: "file-forecast" });
    expect(canvas.show.mock.calls.at(-1)).toEqual([
      expect.objectContaining({ id: "file-forecast" }),
      { toolbarProfile: "compact", zoom: 80 },
    ]);

    // Back to the Local tab: its context, and so its profile, come with it.
    await shell.dispatch({ type: "activate-file", fileId: SEED_ACTIVE_FILE_ID });
    expect(canvas.show.mock.calls.at(-1)).toEqual([
      expect.objectContaining({ id: SEED_ACTIVE_FILE_ID }),
      { toolbarProfile: "full", zoom: 80 },
    ]);
  });

  /*
   * A conversation opening beside the document, and the divider being dragged,
   * are the layout changes that used to be a mode switch. Both move one number
   * — the conversation column's width, clamped to 320–520 (§03) — and neither
   * touches the sidebar or the host.
   */
  it("changes only the conversation column when one opens beside the document", async () => {
    const shell = await renderShell();
    await shell.dispatch({ type: "open-file", fileId: SEED_ACTIVE_FILE_ID });

    const root = shell.view.container.querySelector<HTMLElement>("#shell");
    const workspace = shell.view.container.querySelector<HTMLElement>("#dx-workspace");
    if (!root || !workspace) throw new Error("shell root missing");
    const before = shell.canvasHost();

    expect(root.style.getPropertyValue("--dx-chat")).toBe(`${CHAT_DEFAULT_WIDTH}px`);

    await shell.dispatch({ type: "open-chat", chat: { folderId: SEED_FOLDER_ID, conversationId: null } });
    // Opened from the conversation, so the tab belongs to it (§18) and the
    // document is drawn beside it.
    await shell.dispatch({ type: "open-file", fileId: SEED_ACTIVE_FILE_ID });
    expect(workspace.classList.contains("dx-with-chat")).toBe(true);

    await shell.dispatch({ type: "set-chat-width", width: 480 });
    expect(root.style.getPropertyValue("--dx-chat")).toBe("480px");

    // Out of range it clamps, rather than squeezing the document out.
    await shell.dispatch({ type: "set-chat-width", width: 900 });
    expect(root.style.getPropertyValue("--dx-chat")).toBe(`${CHAT_MAX_WIDTH}px`);
    await shell.dispatch({ type: "set-chat-width", width: 100 });
    expect(root.style.getPropertyValue("--dx-chat")).toBe(`${CHAT_MIN_WIDTH}px`);

    // The sidebar only moves when the user moves it, and the host never moves.
    expect(workspace.classList.contains("dx-compact")).toBe(false);
    expect(Object.is(before, shell.canvasHost())).toBe(true);
  });
});

describe("EditorCanvasHost live stage slide warnings", () => {
  it("surfaces earlier slide warnings with slide numbers even after a newer slide arrives, and clears them on redraw or eviction", () => {
    const calls: Array<CanvasLivePresentationStage | null> = [];
    const adapter: CanvasAdapter = {
      supportsLiveStage: true,
      mount: vi.fn(),
      unmount: vi.fn(),
      show: vi.fn(),
      hide: vi.fn(),
      showLiveStage: vi.fn((next: CanvasLivePresentationStage | null) => {
        calls.push(next);
      }),
      onSelectionChange: () => () => {},
      onDirtyChange: () => () => {},
      save: async () => true,
      undo: () => {},
      redo: () => {},
      print: () => {},
    };
    const slide1 = { type: "pptx.vibe_ops" as const, sessionId: "s1", taskId: "t1", epoch: 1, revision: 1, slideIndex: 0, phase: "ready" as const, svg: "<svg><text>1</text></svg>" };
    const slide2 = { type: "pptx.vibe_ops" as const, sessionId: "s1", taskId: "t1", epoch: 1, revision: 2, slideIndex: 1, phase: "ready" as const, svg: "<svg><text>2</text></svg>" };
    const { rerender } = render(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t1", epoch: 1, slide: slide2, slides: [slide1, slide2] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    const latestStage = () => calls.at(-1);
    expect(latestStage()?.warningText).toBeUndefined();

    // Slide 1 reports a missing image AFTER Slide 2 is already the latest frame -> warning MUST still display with Slide 1 label!
    act(() => {
      latestStage()?.onSlideWarning?.(0, ["Missing hero.png"]);
    });
    expect(latestStage()?.warningText).toContain("Slide 1");
    expect(latestStage()?.warningText).toContain("Missing hero.png");

    // Redrawing Slide 1 cleanly clears its warning.
    act(() => {
      latestStage()?.onSlideSuccess?.(0);
    });
    expect(latestStage()?.warningText).toBeUndefined();

    // Reporting a Slide 1 failure and then evicting Slide 1 drops its warning cleanly.
    act(() => {
      latestStage()?.onSlideFailure?.(0, "Invalid path");
    });
    expect(latestStage()?.warningText).toContain("Slide 1");
    expect(latestStage()?.warningText).toContain("Invalid path");

    rerender(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t1", epoch: 1, slide: slide2, slides: [slide2] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    expect(latestStage()?.warningText).toBeUndefined();

    // Evicted/unavailable Slide 1 (`reason`) followed immediately by ready Slide 5 as the latest frame:
    // Slide 1's unavailable warning MUST remain visible instead of disappearing when Slide 5 arrives!
    const evictedSlide1 = {
      type: "pptx.vibe_ops" as const,
      sessionId: "s1",
      taskId: "t1",
      epoch: 1,
      revision: 3,
      slideIndex: 0,
      phase: "ready" as const,
      reason: "preview-budget-exceeded" as const,
    };
    const slide5 = {
      type: "pptx.vibe_ops" as const,
      sessionId: "s1",
      taskId: "t1",
      epoch: 1,
      revision: 4,
      slideIndex: 4,
      phase: "ready" as const,
      svg: "<svg><text>5</text></svg>",
    };
    rerender(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t1", epoch: 1, slide: slide5, slides: [evictedSlide1, slide2, slide5] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    expect(latestStage()?.warningText).toContain("1");

    // When native live stage falls back to static PresentationStage (or adapter lacks live stage),
    // Slide 1's unavailable warning MUST remain visible while rendering Slide 5, AND if latest frame
    // itself becomes unavailable, static fallback retains the last drawable slide alongside the warning!
    act(() => {
      latestStage()?.onSessionFallback?.();
    });
    const staticAlert = document.querySelector('[data-testid="shell-static-deck-warning"]');
    expect(staticAlert?.textContent).toContain("1");

    const unavailableSlide6 = {
      type: "pptx.vibe_ops" as const,
      sessionId: "s1",
      taskId: "t1",
      epoch: 1,
      revision: 5,
      slideIndex: 5,
      phase: "ready" as const,
      reason: "svg-too-large" as const,
    };
    const invalidAssetsSlide3 = {
      type: "pptx.vibe_ops" as const,
      sessionId: "s1",
      taskId: "t1",
      epoch: 1,
      revision: 6,
      slideIndex: 2,
      phase: "ready" as const,
      reason: "invalid-assets" as const,
    };
    rerender(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t1", epoch: 1, slide: unavailableSlide6, slides: [evictedSlide1, slide2, invalidAssetsSlide3, slide5, unavailableSlide6] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    const updatedAlert = document.querySelector('[data-testid="shell-static-deck-warning"]');
    expect(updatedAlert?.textContent).toContain("1");
    expect(updatedAlert?.textContent).toContain("3");
    expect(updatedAlert?.textContent).toContain("Slide 3: Some images can't be previewed");
    expect(updatedAlert?.textContent).toContain("6");
  });

  it("renders static PresentationStage for a new task B when previous task A's live stage close() is hung", async () => {
    vi.useFakeTimers();
    const { createKitCanvas } = await import("../../canvas/createKitCanvas");
    const closeGate = Promise.withResolvers<void>();
    let listener: ((event: { sessionId: string; type: "state"; dirty: boolean }) => void) | undefined;
    let openCalls = 0;
    const editor = {
      openLiveStage: vi.fn(() => {
        openCalls += 1;
        return Promise.resolve({ fileId: "live", sessionId: `live-host-${openCalls}`, suite: "presentation" as const });
      }),
      cancelLiveStageOpen: vi.fn().mockResolvedValue(undefined),
      open: vi.fn(),
      close: vi.fn(() => closeGate.promise),
      discard: vi.fn().mockResolvedValue(undefined),
      saveCopy: vi.fn().mockResolvedValue(null),
      importDisk: vi.fn().mockResolvedValue(undefined),
      timeline: vi.fn().mockResolvedValue([]),
      importTimeline: vi.fn(),
      command: vi.fn((_sid: string, cmd: { method: string }) => {
        if (cmd.method === "stage.drawSlide") {
          return Promise.resolve({ ok: false, error: { code: "LIVE_STAGE_QUOTA_EXCEEDED", message: "quota" } });
        }
        return Promise.resolve({ ok: true, result: { status: "stopped" } });
      }),
      onEvent: vi.fn((cb: (event: { sessionId: string; type: "state"; dirty: boolean }) => void) => {
        listener = cb;
        return () => { listener = undefined; };
      }),
    };
    const adapter = createKitCanvas({
      editor,
      connect: vi.fn(),
      activate: vi.fn(),
      onError: vi.fn(),
    });
    const slideA = {
      type: "pptx.vibe_ops" as const,
      sessionId: "sA",
      taskId: "taskA",
      epoch: 1,
      revision: 1,
      slideIndex: 0,
      phase: "ready" as const,
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 90"><text x="10" y="40">Task A</text></svg>',
    };
    const slideB = {
      type: "pptx.vibe_ops" as const,
      sessionId: "sB",
      taskId: "taskB",
      epoch: 1,
      revision: 1,
      slideIndex: 0,
      phase: "ready" as const,
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 90"><text x="10" y="40">Task B Static</text></svg>',
    };
    try {
      const { rerender } = render(
        <LocaleProvider initialLocale="en">
          <EditorCanvasHost
            file={null}
            visible
            adapter={adapter}
            fileless={false}
            stage
            hostStage={{ taskId: "taskA", epoch: 1, slide: slideA, slides: [slideA] }}
            demoStartedAt={null}
          />
        </LocaleProvider>,
      );
      await act(async () => { await vi.advanceTimersByTimeAsync(10); });
      await act(async () => {
        listener?.({ sessionId: "live-host-1", type: "state", dirty: false });
        await vi.advanceTimersByTimeAsync(10);
      });
      // Task A fell back to static preview while editor.close() is still hung.
      expect(document.querySelector("img.shell-streamed-slide")).not.toBeNull();
      expect(openCalls).toBe(1);

      // Now submit Task B while Task A's editor.close() is STILL hung:
      rerender(
        <LocaleProvider initialLocale="en">
          <EditorCanvasHost
            file={null}
            visible
            adapter={adapter}
            fileless={false}
            stage
            hostStage={{ taskId: "taskB", epoch: 1, slide: slideB, slides: [slideB] }}
            demoStartedAt={null}
          />
        </LocaleProvider>,
      );
      await act(async () => { await vi.advanceTimersByTimeAsync(2_100); });
      expect(openCalls).toBe(1);
      expect(document.querySelector('[data-testid="shell-live-deck"]')).toBeNull();
      const imgB = document.querySelector("img.shell-streamed-slide");
      expect(imgB).not.toBeNull();
      expect(decodeURIComponent(imgB?.getAttribute("src") ?? "")).toContain("Task B Static");

      // R29 P2-2: Once Task A's cleanup finally settles, Task B MUST automatically recover into
      // the native live stage instead of staying permanently locked in static fallback!
      await act(async () => {
        closeGate.resolve();
        await vi.advanceTimersByTimeAsync(20);
      });
      expect(openCalls).toBe(2);
      expect(document.querySelector('[data-testid="shell-live-deck"]')).not.toBeNull();
      expect(document.querySelector("img.shell-streamed-slide")).toBeNull();
    } finally {
      closeGate.resolve();
      vi.useRealTimers();
    }
  });

  it("shows a static SVG preview overlay while zero slides succeeded natively (e.g. >250 objects) without destroying the healthy native session, and switches back once a slide succeeds natively", async () => {
    const calls: Array<LiveStageProps | null> = [];
    const adapter: CanvasAdapter = {
      mount: async () => {},
      show: () => {},
      hide: () => {},
      unmount: () => {},
      supportsLiveStage: true,
      showLiveStage: props => { calls.push(props); },
    };
    const complexSlide1 = {
      type: "pptx.vibe_ops" as const,
      sessionId: "s1",
      taskId: "t-complex",
      epoch: 1,
      revision: 1,
      slideIndex: 0,
      phase: "ready" as const,
      svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><text x="20" y="40">Complex Slide 1</text></svg>`,
    };
    const normalSlide2 = {
      type: "pptx.vibe_ops" as const,
      sessionId: "s1",
      taskId: "t-complex",
      epoch: 1,
      revision: 2,
      slideIndex: 1,
      phase: "ready" as const,
      svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><text x="20" y="40">Normal Slide 2</text></svg>`,
    };
    const { rerender } = render(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-complex", epoch: 1, slide: complexSlide1, slides: [complexSlide1] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    expect(document.querySelector('[data-live-stage-static-cover="true"]')).toBeNull();
    // Slide 1 exceeds native object limit (e.g. 251 shapes) -> native stage reports per-slide failure while 0 slides drawn natively.
    await act(async () => {
      calls.at(-1)?.onSlideFailure?.(0, "SVG slide exceeds object limit (251 > 250)");
    });
    // Healthy native session MUST remain alive (showLiveStage(null) NEVER called),
    // while static cover renders Complex Slide 1 + page warning instead of a blank screen!
    expect(calls.some(entry => entry === null)).toBe(false);
    const cover = document.querySelector('[data-live-stage-static-cover="true"]');
    expect(cover).not.toBeNull();
    const coverImg = cover?.querySelector("img.shell-streamed-slide");
    expect(coverImg).not.toBeNull();
    expect(decodeURIComponent(coverImg?.getAttribute("src") ?? "")).toContain("Complex Slide 1");
    expect(cover?.querySelector('[data-testid="shell-static-deck-warning"]')?.textContent).toContain("251 > 250");

    // Slide 2 arrives and draws cleanly on the SAME live native session -> static cover disappears immediately!
    rerender(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-complex", epoch: 1, slide: normalSlide2, slides: [complexSlide1, normalSlide2] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    await act(async () => {
      calls.at(-1)?.onSlideSuccess?.(1, 2);
    });
    expect(calls.some(entry => entry === null)).toBe(false);
    expect(document.querySelector('[data-live-stage-static-cover="true"]')).toBeNull();

    // R29 P2-3: Even AFTER Slide 2 succeeded earlier, if Slide 3 arrives (selected blank in Kit)
    // and fails native drawing for its current revision, the static cover MUST show Slide 3's SVG
    // rather than leaving a blank native slide behind, while keeping the healthy native session alive!
    const failedSlide3 = {
      type: "pptx.vibe_ops" as const,
      sessionId: "s1",
      taskId: "t-complex",
      epoch: 1,
      revision: 3,
      slideIndex: 2,
      phase: "ready" as const,
      svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><text x="20" y="40">Slide 3 Static Cover</text></svg>`,
    };
    rerender(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-complex", epoch: 1, slide: failedSlide3, slides: [complexSlide1, normalSlide2, failedSlide3] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    await act(async () => {
      calls.at(-1)?.onSlideFailure?.(2, "Mid-apply failure after blank slide selection", 3);
    });
    expect(calls.some(entry => entry === null)).toBe(false);
    const cover3 = document.querySelector('[data-live-stage-static-cover="true"]');
    expect(cover3).not.toBeNull();
    expect(decodeURIComponent(cover3?.querySelector("img.shell-streamed-slide")?.getAttribute("src") ?? "")).toContain("Slide 3 Static Cover");

    // Once Slide 3 is repaired with revision 4 and draws natively, the static cover clears immediately!
    const repairedSlide3 = { ...failedSlide3, revision: 4, svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><text x="20" y="40">Slide 3 Repaired</text></svg>` };
    rerender(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-complex", epoch: 1, slide: repairedSlide3, slides: [complexSlide1, normalSlide2, repairedSlide3] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    await act(async () => {
      calls.at(-1)?.onSlideSuccess?.(2, 4);
    });
    expect(document.querySelector('[data-live-stage-static-cover="true"]')).toBeNull();
  });

  it("keeps static cover anchored to Kit's actual selected failed slide while next slide is queued or fails pre-check, and avoids covering healthy Kit slides on pre-check failures", async () => {
    const calls: Array<CanvasLivePresentationStage | null> = [];
    const adapter: CanvasAdapter = {
      mount: async () => {},
      show: () => {},
      hide: () => {},
      unmount: () => {},
      supportsLiveStage: true,
      showLiveStage: props => { calls.push(props); },
    };
    const mkSlide = (slideIndex: number, revision: number, label: string) => ({
      type: "pptx.vibe_ops" as const,
      sessionId: "s1",
      taskId: "t-kit-selected",
      epoch: 1,
      revision,
      slideIndex,
      phase: "ready" as const,
      svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><text x="20" y="40">${label}</text></svg>`,
    });
    const slide1 = mkSlide(0, 1, "Slide 1 Native");
    const slide2 = mkSlide(1, 2, "Slide 2 Native");
    const slide3 = mkSlide(2, 3, "Slide 3 Failed In Kit");
    const slide4 = mkSlide(3, 4, "Slide 4 Queued");
    const slide5 = mkSlide(4, 6, "Slide 5 Precheck Failure");

    const { rerender } = render(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-kit-selected", epoch: 1, slide: slide3, slides: [slide1, slide2, slide3] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );

    // Slides 1 & 2 succeed natively; Slide 3 is selected in Kit and fails mid-apply -> cover shows Slide 3.
    await act(async () => {
      calls.at(-1)?.onSlideSuccess?.(0, 1);
      calls.at(-1)?.onSlideSuccess?.(1, 2);
      calls.at(-1)?.onSlideFailure?.(2, "Mid-apply error on slide 3", 3, {
        selectedSlideIndex: 2,
        selectedSlideBlank: true,
      });
    });
    const coverAfterS3 = document.querySelector('[data-live-stage-static-cover="true"]');
    expect(coverAfterS3).not.toBeNull();
    expect(coverAfterS3?.getAttribute("data-live-stage-cover-slide")).toBe("2");
    expect(decodeURIComponent(coverAfterS3?.querySelector("img.shell-streamed-slide")?.getAttribute("src") ?? "")).toContain("Slide 3 Failed In Kit");

    // R30 P2-2: Slide 4 merely ARRIVES on the stream (queued, NOT yet drawn in Kit!) ->
    // static cover MUST remain up showing Slide 3 instead of exposing blank/half-drawn Slide 3 in Kit!
    rerender(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-kit-selected", epoch: 1, slide: slide4, slides: [slide1, slide2, slide3, slide4] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    await act(async () => {});
    const coverWhileS4Queued = document.querySelector('[data-live-stage-static-cover="true"]');
    expect(coverWhileS4Queued).not.toBeNull();
    expect(coverWhileS4Queued?.getAttribute("data-live-stage-cover-slide")).toBe("2");
    expect(decodeURIComponent(coverWhileS4Queued?.querySelector("img.shell-streamed-slide")?.getAttribute("src") ?? "")).toContain("Slide 3 Failed In Kit");

    // Slide 4 fails PRE-CHECK before Kit switches slides (Kit still reports selectedSlideIndex: 2, blank: true) ->
    // static cover MUST STAY UP showing Slide 3 while warning banner reports both Slide 3 and Slide 4!
    await act(async () => {
      calls.at(-1)?.onSlideFailure?.(3, "SVG slide exceeds object limit (251 > 250)", 4, {
        selectedSlideIndex: 2,
        selectedSlideBlank: true,
      });
    });
    const coverAfterS4Precheck = document.querySelector('[data-live-stage-static-cover="true"]');
    expect(coverAfterS4Precheck).not.toBeNull();
    expect(coverAfterS4Precheck?.getAttribute("data-live-stage-cover-slide")).toBe("2");
    expect(decodeURIComponent(coverAfterS4Precheck?.querySelector("img.shell-streamed-slide")?.getAttribute("src") ?? "")).toContain("Slide 3 Failed In Kit");
    const warningText = coverAfterS4Precheck?.querySelector('[data-testid="shell-static-deck-warning"]')?.textContent ?? "";
    expect(warningText).toContain("Slide 3");
    expect(warningText).toContain("Slide 4");

    // Once repaired Slide 4 (rev 5) ACTUALLY switches and draws natively in Kit -> static cover clears immediately!
    const slide4Repaired = mkSlide(3, 5, "Slide 4 Repaired");
    rerender(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-kit-selected", epoch: 1, slide: slide4Repaired, slides: [slide1, slide2, slide3, slide4Repaired] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    // R32 P3: While Slide 4 rev 5 is queued (replacing failed rev 4), Slide 3's static cover stays up
    // AND Slide 3's warning stays up, whereas stale Slide 4 rev 4's warning is cleared immediately!
    const coverWhileS4Rev5Queued = document.querySelector('[data-live-stage-static-cover="true"]');
    expect(coverWhileS4Rev5Queued).not.toBeNull();
    const warningWhileS4Rev5Queued = coverWhileS4Rev5Queued?.querySelector('[data-testid="shell-static-deck-warning"]')?.textContent ?? "";
    expect(warningWhileS4Rev5Queued).toContain("Slide 3");
    expect(warningWhileS4Rev5Queued).not.toContain("Slide 4");

    // Also test same-slide replacement: Slide 3 (rev 3) failed -> Slide 3 (rev 7) arrives while still queued ->
    // static cover stays up showing Slide 3 (rev 7) WITHOUT displaying stale rev 3's error!
    const slide3Rev7 = mkSlide(2, 7, "Slide 3 Queued Rev 7");
    rerender(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-kit-selected", epoch: 1, slide: slide3Rev7, slides: [slide1, slide2, slide3Rev7, slide4Repaired] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    await act(async () => {});
    const coverWhileS3Rev7Queued = document.querySelector('[data-live-stage-static-cover="true"]');
    expect(coverWhileS3Rev7Queued).not.toBeNull();
    expect(decodeURIComponent(coverWhileS3Rev7Queued?.querySelector("img.shell-streamed-slide")?.getAttribute("src") ?? "")).toContain("Slide 3 Queued Rev 7");
    expect(coverWhileS3Rev7Queued?.querySelector('[data-testid="shell-static-deck-warning"]')).toBeNull();

    await act(async () => {
      calls.at(-1)?.onSlideSuccess?.(3, 5);
    });
    expect(document.querySelector('[data-live-stage-static-cover="true"]')).toBeNull();

    // Now Kit is displaying healthy native Slide 4 (index 3, blank: false).
    // Slide 5 arrives and fails PRE-CHECK before switching slides (Kit reports selectedSlideIndex: 3, blank: false) ->
    // healthy native Slide 4 MUST stay visible (NO blank-slide cover), while Slide 5 warning is surfaced!
    rerender(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-kit-selected", epoch: 1, slide: slide5, slides: [slide1, slide2, slide3, slide4Repaired, slide5] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    await act(async () => {
      calls.at(-1)?.onSlideFailure?.(4, "SVG slide exceeds object limit (260 > 250)", 6, {
        selectedSlideIndex: 3,
        selectedSlideBlank: false,
      });
    });
    expect(document.querySelector('[data-live-stage-static-cover="true"]')).toBeNull();
    expect(calls.at(-1)?.warningText).toContain("Slide 5");
    expect(calls.at(-1)?.warningText).toContain("260 > 250");
  });

  it("integrates with createKitCanvas to cover blank Slide 2 when superseded rev 2 fails mid-draw and when evicted selected Slide 2 has no drawn fallback", async () => {
    const { createKitCanvas } = await import("../../canvas/createKitCanvas");
    let listener: ((event: { sessionId: string; type: "state"; dirty: boolean }) => void) | undefined;
    const rev2Gate = Promise.withResolvers<unknown>();
    const rev3Gate = Promise.withResolvers<unknown>();
    let slide2Draws = 0;
    const clearCalls: Array<{ slide?: number; fallbackSlide?: number }> = [];
    const editor = {
      openLiveStage: vi.fn(() => Promise.resolve({ fileId: "live", sessionId: "live-r31-host", suite: "presentation" as const })),
      cancelLiveStageOpen: vi.fn().mockResolvedValue(undefined),
      open: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
      discard: vi.fn().mockResolvedValue(undefined),
      saveCopy: vi.fn().mockResolvedValue(null),
      importDisk: vi.fn().mockResolvedValue(undefined),
      timeline: vi.fn().mockResolvedValue([]),
      importTimeline: vi.fn(),
      command: vi.fn((_sid: string, cmd: { method: string; slide?: number; fallbackSlide?: number }) => {
        if (cmd.method === "stage.drawSlide") {
          if (cmd.slide === 1) {
            return Promise.resolve({
              ok: false,
              error: { code: "LIVE_STAGE_SLIDE_ERROR", message: "Slide 1 >250 objects", selectedSlide: 1, selectedSlideBlank: true },
            });
          }
          if (cmd.slide === 2) {
            slide2Draws += 1;
            if (slide2Draws === 1) return rev2Gate.promise;
            return rev3Gate.promise;
          }
        }
        if (cmd.method === "stage.clearSlide") {
          clearCalls.push({ slide: cmd.slide, fallbackSlide: cmd.fallbackSlide });
          return Promise.resolve({
            ok: true,
            result: { slide: cmd.slide, objects: 0, cleared: true, selectedSlide: cmd.slide, selectedSlideBlank: true },
          });
        }
        return Promise.resolve({ ok: true, result: { status: "stopped" } });
      }),
      onEvent: vi.fn((cb: (event: { sessionId: string; type: "state"; dirty: boolean }) => void) => {
        listener = cb;
        return () => { listener = undefined; };
      }),
    };
    const adapter = createKitCanvas({
      editor,
      connect: vi.fn(),
      activate: vi.fn(),
      onError: vi.fn(),
    });
    const slide1 = {
      type: "pptx.vibe_ops" as const,
      sessionId: "s-r31",
      taskId: "t-r31",
      epoch: 1,
      revision: 1,
      slideIndex: 0,
      phase: "ready" as const,
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><text x="20" y="40">Slide 1 Fallback SVG</text></svg>',
    };
    const slide2Old = {
      type: "pptx.vibe_ops" as const,
      sessionId: "s-r31",
      taskId: "t-r31",
      epoch: 1,
      revision: 2,
      slideIndex: 1,
      phase: "ready" as const,
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><text x="20" y="40">Slide 2 Old</text></svg>',
    };
    const slide2New = {
      type: "pptx.vibe_ops" as const,
      sessionId: "s-r31",
      taskId: "t-r31",
      epoch: 1,
      revision: 3,
      slideIndex: 1,
      phase: "ready" as const,
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><text x="20" y="40">Slide 2 New Pending</text></svg>',
    };

    const { rerender } = render(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-r31", epoch: 1, slide: slide2Old, slides: [slide1, slide2Old] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    await waitFor(() => expect(editor.openLiveStage).toHaveBeenCalledTimes(1));
    await act(async () => {
      listener?.({ sessionId: "live-r31-host", type: "state", dirty: false });
    });
    await waitFor(() => expect(slide2Draws).toBe(1));

    // Supersede Slide 2 (rev 2 -> rev 3) BEFORE rev 2's mid-draw failure settles; rev 3 stays pending.
    rerender(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-r31", epoch: 1, slide: slide2New, slides: [slide1, slide2New] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    await act(async () => {
      rev2Gate.resolve({
        ok: false,
        error: { code: "LIVE_STAGE_SLIDE_ERROR", message: "stale rev 2 crash", selectedSlide: 2, selectedSlideBlank: true },
      });
    });
    await waitFor(() => expect(slide2Draws).toBe(2));

    // R31 P2-2: While rev 3 is still pending, static cover MUST cover blank Slide 2 (without showing stale rev 2 warning)!
    await waitFor(() => {
      const cover = document.querySelector('[data-live-stage-static-cover="true"]');
      expect(cover?.getAttribute("data-live-stage-cover-slide")).toBe("1");
      expect(decodeURIComponent(cover?.querySelector("img.shell-streamed-slide")?.getAttribute("src") ?? "")).toContain("Slide 2 New Pending");
    });
    expect(document.querySelector('[data-testid="shell-static-deck-warning"]')?.textContent ?? "").not.toContain("stale rev 2 crash");

    // Once rev 3 draws cleanly, cover clears!
    await act(async () => {
      rev3Gate.resolve({ ok: true, result: { slide: 2, selectedSlide: 2, selectedSlideBlank: false, objects: 2 } });
    });
    await waitFor(() => expect(document.querySelector('[data-live-stage-static-cover="true"]')).toBeNull());

    // R31 P2-1: Now evict currently selected Slide 2 while Slide 1 was never drawn natively (failed pre-check) ->
    // clearSlide runs WITHOUT fallbackSlide, Kit reports blank=true, and static cover IMMEDIATELY renders Slide 1!
    const evictedSlide2 = {
      type: "pptx.vibe_ops" as const,
      sessionId: "s-r31",
      taskId: "t-r31",
      epoch: 1,
      revision: 4,
      slideIndex: 1,
      phase: "ready" as const,
      reason: "preview-budget-exceeded" as const,
    };
    rerender(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-r31", epoch: 1, slide: evictedSlide2, slides: [slide1, evictedSlide2] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    await waitFor(() => expect(clearCalls).toEqual([{ slide: 2, fallbackSlide: undefined }]));
    await waitFor(() => {
      const cover = document.querySelector('[data-live-stage-static-cover="true"]');
      expect(cover).not.toBeNull();
      expect(decodeURIComponent(cover?.querySelector("img.shell-streamed-slide")?.getAttribute("src") ?? "")).toContain("Slide 1 Fallback SVG");
    });
  });

  it("clears stale warnings strictly across undefined-revision and numeric-revision or differing-content frames", async () => {
    const calls: Array<CanvasLivePresentationStage | null> = [];
    const adapter: CanvasAdapter = {
      mount: async () => {},
      show: () => {},
      hide: () => {},
      unmount: () => {},
      supportsLiveStage: true,
      showLiveStage: props => { calls.push(props); },
    };
    const revlessA = {
      type: "pptx.vibe_ops" as const,
      sessionId: "s-revless",
      taskId: "t-revless",
      epoch: 1,
      slideIndex: 0,
      phase: "ready" as const,
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><text x="20" y="40">Revless A</text></svg>',
    };
    const revlessB = {
      ...revlessA,
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><text x="20" y="40">Revless B</text></svg>',
    };
    const numericRev2 = {
      ...revlessA,
      revision: 2,
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><text x="20" y="40">Numeric Rev 2</text></svg>',
    };

    const { rerender } = render(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-revless", epoch: 1, slide: revlessA, slides: [revlessA] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );

    // 1. Revisionless frame A fails -> cover + warning displayed.
    await act(async () => {
      calls.at(-1)?.onSlideFailure?.(0, "Revless A failed", undefined, { selectedSlideIndex: 0, selectedSlideBlank: true });
    });
    expect(document.querySelector('[data-testid="shell-static-deck-warning"]')?.textContent).toContain("Revless A failed");

    // 2. Replaced by another revisionless frame B (different SVG content) -> cover stays up for B, old A warning disappears!
    rerender(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-revless", epoch: 1, slide: revlessB, slides: [revlessB] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    await act(async () => {});
    expect(decodeURIComponent(document.querySelector("img.shell-streamed-slide")?.getAttribute("src") ?? "")).toContain("Revless B");
    expect(document.querySelector('[data-testid="shell-static-deck-warning"]')).toBeNull();

    // 3. Revisionless frame B fails -> replaced by numeric revision 2 -> cover shows Numeric Rev 2, old B warning disappears!
    await act(async () => {
      calls.at(-1)?.onSlideFailure?.(0, "Revless B failed", undefined, { selectedSlideIndex: 0, selectedSlideBlank: true });
    });
    expect(document.querySelector('[data-testid="shell-static-deck-warning"]')?.textContent).toContain("Revless B failed");

    rerender(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-revless", epoch: 1, slide: numericRev2, slides: [numericRev2] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    await act(async () => {});
    expect(decodeURIComponent(document.querySelector("img.shell-streamed-slide")?.getAttribute("src") ?? "")).toContain("Numeric Rev 2");
    expect(document.querySelector('[data-testid="shell-static-deck-warning"]')).toBeNull();
  });

  it("advances static cover to latest frame across consecutive pre-check failures before Kit ever selects a slide, then anchors once Kit selects a slide", async () => {
    const { createKitCanvas } = await import("../../canvas/createKitCanvas");
    let listener: ((event: { sessionId: string; type: "state"; dirty: boolean }) => void) | undefined;
    const editor = {
      openLiveStage: vi.fn(() => Promise.resolve({ fileId: "live", sessionId: "live-r34-precheck", suite: "presentation" as const })),
      cancelLiveStageOpen: vi.fn().mockResolvedValue(undefined),
      open: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
      discard: vi.fn().mockResolvedValue(undefined),
      saveCopy: vi.fn().mockResolvedValue(null),
      importDisk: vi.fn().mockResolvedValue(undefined),
      timeline: vi.fn().mockResolvedValue([]),
      importTimeline: vi.fn(),
      command: vi.fn((_sid: string, cmd: { method: string; slide?: number }) => {
        if (cmd.method === "stage.drawSlide") {
          // Slides 1 and 2 both fail pre-check (>250 objects) BEFORE Kit ever selects any slide:
          // Kit reports `{ selectedSlideBlank: true }` without `selectedSlide`.
          if (cmd.slide === 1 || cmd.slide === 2) {
            return Promise.resolve({
              ok: false,
              error: { code: "LIVE_STAGE_SLIDE_ERROR", message: `Slide ${cmd.slide} >250 objects`, selectedSlideBlank: true },
            });
          }
          // Slide 3 is actually selected by Kit, then fails mid-apply -> Kit anchors to selectedSlide: 3.
          if (cmd.slide === 3) {
            return Promise.resolve({
              ok: false,
              error: { code: "LIVE_STAGE_SLIDE_ERROR", message: "Slide 3 mid-apply fail", selectedSlide: 3, selectedSlideBlank: true, slideCleared: true },
            });
          }
          // Slide 4 fails pre-check AFTER Kit selected Slide 3 -> Kit still reports selectedSlide: 3, blank: true.
          return Promise.resolve({
            ok: false,
            error: { code: "LIVE_STAGE_SLIDE_ERROR", message: "Slide 4 >250 objects", selectedSlide: 3, selectedSlideBlank: true },
          });
        }
        return Promise.resolve({ ok: true, result: { status: "stopped" } });
      }),
      onEvent: vi.fn((cb: (event: { sessionId: string; type: "state"; dirty: boolean }) => void) => {
        listener = cb;
        return () => { listener = undefined; };
      }),
    };
    const adapter = createKitCanvas({
      editor,
      connect: vi.fn(),
      activate: vi.fn(),
      onError: vi.fn(),
    });
    const mk = (slideIndex: number, revision: number, text: string) => ({
      type: "pptx.vibe_ops" as const,
      sessionId: "s-r34",
      taskId: "t-r34",
      epoch: 1,
      revision,
      slideIndex,
      phase: "ready" as const,
      svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><text x="20" y="40">${text}</text></svg>`,
    });
    const s1 = mk(0, 1, "Precheck Slide 1");
    const s2 = mk(1, 2, "Precheck Slide 2");
    const s3 = mk(2, 3, "Selected Fail Slide 3");
    const s4 = mk(3, 4, "Precheck Slide 4");

    const { rerender } = render(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-r34", epoch: 1, slide: s1, slides: [s1] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    await waitFor(() => expect(editor.openLiveStage).toHaveBeenCalledTimes(1));
    await act(async () => {
      listener?.({ sessionId: "live-r34-precheck", type: "state", dirty: false });
    });
    await waitFor(() => {
      const cover = document.querySelector('[data-live-stage-static-cover="true"]');
      expect(decodeURIComponent(cover?.querySelector("img.shell-streamed-slide")?.getAttribute("src") ?? "")).toContain("Precheck Slide 1");
    });

    // R34 P2: Slide 2 also fails pre-check (Kit still has never selected a slide) ->
    // static cover MUST advance to Slide 2 instead of getting stuck on Slide 1!
    rerender(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-r34", epoch: 1, slide: s2, slides: [s1, s2] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    await waitFor(() => {
      const cover = document.querySelector('[data-live-stage-static-cover="true"]');
      expect(cover?.getAttribute("data-live-stage-cover-slide")).toBe("1");
      expect(decodeURIComponent(cover?.querySelector("img.shell-streamed-slide")?.getAttribute("src") ?? "")).toContain("Precheck Slide 2");
    });

    // Once Slide 3 is actually selected by Kit and fails mid-apply, then Slide 4 fails pre-check ->
    // cover stays anchored on Kit's actual failed Slide 3!
    rerender(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-r34", epoch: 1, slide: s4, slides: [s1, s2, s3, s4] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    await waitFor(() => {
      const warning = document.querySelector('[data-testid="shell-static-deck-warning"]')?.textContent ?? "";
      expect(warning).toContain("Slide 4 >250 objects");
      const coverAnchored = document.querySelector('[data-live-stage-static-cover="true"]');
      expect(coverAnchored?.getAttribute("data-live-stage-cover-slide")).toBe("2");
      expect(decodeURIComponent(coverAnchored?.querySelector("img.shell-streamed-slide")?.getAttribute("src") ?? "")).toContain("Selected Fail Slide 3");
    }, { timeout: 2_000 });
  });

  it("lifts static cover immediately on first-chunk stageProgress while paused mid-draw, restores cover on chunk-2 failure, and increments drawnSlides only on full completion", async () => {
    const { createKitCanvas } = await import("../../canvas/createKitCanvas");
    const listeners = new Set<(event: { sessionId: string; type: "state"; dirty: boolean } | { sessionId: string; type: "stageProgress"; drawId: string; slide: number }) => void>();
    const emit = (event: { sessionId: string; type: "state"; dirty: boolean } | { sessionId: string; type: "stageProgress"; drawId: string; slide: number }) => {
      for (const cb of [...listeners]) cb(event);
    };
    const slide2Rev2Gate = Promise.withResolvers<unknown>();
    const slide2Rev3Gate = Promise.withResolvers<unknown>();
    const drawIds: Record<string, string> = {};
    let slide2Calls = 0;

    const editor = {
      openLiveStage: vi.fn(() => Promise.resolve({ fileId: "live", sessionId: "live-r35-progress", suite: "presentation" as const })),
      cancelLiveStageOpen: vi.fn().mockResolvedValue(undefined),
      open: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
      discard: vi.fn().mockResolvedValue(undefined),
      saveCopy: vi.fn().mockResolvedValue(null),
      importDisk: vi.fn().mockResolvedValue(undefined),
      timeline: vi.fn().mockResolvedValue([]),
      importTimeline: vi.fn(),
      command: vi.fn((_sid: string, cmd: { method: string; slide?: number; drawId?: string }) => {
        if (cmd.method === "stage.drawSlide") {
          if (cmd.slide === 1) {
            return Promise.resolve({
              ok: false,
              error: { code: "LIVE_STAGE_SLIDE_ERROR", message: "Slide 1 >250 objects", selectedSlideBlank: true },
            });
          }
          if (cmd.slide === 2) {
            slide2Calls += 1;
            drawIds[`s2-${slide2Calls}`] = cmd.drawId ?? "";
            return slide2Calls === 1 ? slide2Rev2Gate.promise : slide2Rev3Gate.promise;
          }
        }
        return Promise.resolve({ ok: true, result: { status: "stopped" } });
      }),
      onEvent: vi.fn((cb: (event: { sessionId: string; type: "state"; dirty: boolean } | { sessionId: string; type: "stageProgress"; drawId: string; slide: number }) => void) => {
        listeners.add(cb);
        return () => { listeners.delete(cb); };
      }),
    };
    const adapter = createKitCanvas({
      editor,
      connect: vi.fn(),
      activate: vi.fn(),
      onError: vi.fn(),
    });
    const mk = (slideIndex: number, revision: number, text: string) => ({
      type: "pptx.vibe_ops" as const,
      sessionId: "s-r35",
      taskId: "t-r35",
      epoch: 1,
      revision,
      slideIndex,
      phase: "ready" as const,
      svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><text x="20" y="40">${text}</text></svg>`,
    });
    const s1 = mk(0, 1, "Precheck Slide 1");
    const s2Rev2 = mk(1, 2, "Progressive Slide 2 Rev 2");
    const s2Rev3 = mk(1, 3, "Progressive Slide 2 Rev 3");

    const { rerender } = render(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-r35", epoch: 1, slide: s2Rev2, slides: [s1, s2Rev2] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    await waitFor(() => expect(editor.openLiveStage).toHaveBeenCalledTimes(1));
    await act(async () => {
      emit({ sessionId: "live-r35-progress", type: "state", dirty: false });
    });
    await waitFor(() => expect(slide2Calls).toBe(1));
    expect(drawIds["s2-1"]).toBeTruthy();

    // Slide 1 failed pre-check -> cover is currently up while Slide 2 rev 2 hasn't committed chunk 1 yet.
    await waitFor(() => expect(document.querySelector('[data-live-stage-static-cover="true"]')).not.toBeNull());
    expect(document.querySelector('[data-live-stage-task="t-r35"]')?.getAttribute("data-drawn-slides")).toBe("0");

    // Stale/mismatched drawId or sessionId stageProgress MUST be ignored (cover stays up).
    await act(async () => {
      emit({ sessionId: "live-r35-progress", type: "stageProgress", drawId: "wrong-draw-id", slide: 2 });
      emit({ sessionId: "other-session", type: "stageProgress", drawId: drawIds["s2-1"], slide: 2 });
    });
    expect(document.querySelector('[data-live-stage-static-cover="true"]')).not.toBeNull();

    // Matching first-chunk stageProgress arrives while Slide 2 rev 2 is PAUSED before chunk 2 ->
    // static cover IMMEDIATELY disappears so the user sees progressive native drawing, while drawnSlides stays "0"!
    await act(async () => {
      emit({ sessionId: "live-r35-progress", type: "stageProgress", drawId: drawIds["s2-1"], slide: 2 });
    });
    await waitFor(() => expect(document.querySelector('[data-live-stage-static-cover="true"]')).toBeNull());
    expect(document.querySelector('[data-live-stage-task="t-r35"]')?.getAttribute("data-drawn-slides")).toBe("0");

    // Chunk 2 then fails mid-apply -> static cover IMMEDIATELY returns for Slide 2 and drawnSlides remains "0"!
    await act(async () => {
      slide2Rev2Gate.resolve({
        ok: false,
        error: { code: "LIVE_STAGE_SLIDE_ERROR", message: "chunk 2 failed", selectedSlide: 2, selectedSlideBlank: true, slideCleared: true },
      });
    });
    await waitFor(() => {
      const cover = document.querySelector('[data-live-stage-static-cover="true"]');
      expect(cover?.getAttribute("data-live-stage-cover-slide")).toBe("1");
      expect(decodeURIComponent(cover?.querySelector("img.shell-streamed-slide")?.getAttribute("src") ?? "")).toContain("Progressive Slide 2 Rev 2");
    });
    expect(document.querySelector('[data-live-stage-task="t-r35"]')?.getAttribute("data-drawn-slides")).toBe("0");

    // Now Slide 2 rev 3 arrives: chunk 1 progress lifts cover (drawnSlides still "0"), full completion sets drawnSlides = "1"!
    rerender(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-r35", epoch: 1, slide: s2Rev3, slides: [s1, s2Rev3] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    await waitFor(() => expect(slide2Calls).toBe(2));
    await act(async () => {
      emit({ sessionId: "live-r35-progress", type: "stageProgress", drawId: drawIds["s2-2"], slide: 2 });
    });
    await waitFor(() => expect(document.querySelector('[data-live-stage-static-cover="true"]')).toBeNull());
    expect(document.querySelector('[data-live-stage-task="t-r35"]')?.getAttribute("data-drawn-slides")).toBe("0");

    await act(async () => {
      slide2Rev3Gate.resolve({ ok: true, result: { slide: 2, selectedSlide: 2, selectedSlideBlank: false, objects: 6 } });
    });
    await waitFor(() => expect(document.querySelector('[data-live-stage-task="t-r35"]')?.getAttribute("data-drawn-slides")).toBe("1"));
    expect(document.querySelector('[data-live-stage-static-cover="true"]')).toBeNull();
  });

  it("does not lift static cover when a superseded rev 2 success receipt arrives while rev 3 is still pending first chunk", async () => {
    const { createKitCanvas } = await import("../../canvas/createKitCanvas");
    const listeners = new Set<(event: { sessionId: string; type: "state"; dirty: boolean } | { sessionId: string; type: "stageProgress"; drawId: string; slide: number }) => void>();
    const emit = (event: { sessionId: string; type: "state"; dirty: boolean } | { sessionId: string; type: "stageProgress"; drawId: string; slide: number }) => {
      for (const cb of [...listeners]) cb(event);
    };
    const rev2Gate = Promise.withResolvers<unknown>();
    const rev3Gate = Promise.withResolvers<unknown>();
    const drawIds: Record<number, string> = {};
    let slide1Calls = 0;

    const editor = {
      openLiveStage: vi.fn(() => Promise.resolve({ fileId: "live", sessionId: "live-r36-stale-ok", suite: "presentation" as const })),
      cancelLiveStageOpen: vi.fn().mockResolvedValue(undefined),
      open: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
      discard: vi.fn().mockResolvedValue(undefined),
      saveCopy: vi.fn().mockResolvedValue(null),
      importDisk: vi.fn().mockResolvedValue(undefined),
      timeline: vi.fn().mockResolvedValue([]),
      importTimeline: vi.fn(),
      command: vi.fn((_sid: string, cmd: { method: string; slide?: number; drawId?: string }) => {
        if (cmd.method === "stage.drawSlide" && cmd.slide === 1) {
          slide1Calls += 1;
          drawIds[slide1Calls] = cmd.drawId ?? "";
          if (slide1Calls === 1) {
            return Promise.resolve({
              ok: false,
              error: { code: "LIVE_STAGE_SLIDE_ERROR", message: "rev 1 failed", selectedSlide: 1, selectedSlideBlank: true, slideCleared: true },
            });
          }
          if (slide1Calls === 2) return rev2Gate.promise;
          return rev3Gate.promise;
        }
        return Promise.resolve({ ok: true, result: { status: "stopped" } });
      }),
      onEvent: vi.fn((cb: (event: { sessionId: string; type: "state"; dirty: boolean } | { sessionId: string; type: "stageProgress"; drawId: string; slide: number }) => void) => {
        listeners.add(cb);
        return () => { listeners.delete(cb); };
      }),
    };
    const adapter = createKitCanvas({
      editor,
      connect: vi.fn(),
      activate: vi.fn(),
      onError: vi.fn(),
    });
    const mk = (revision: number, text: string) => ({
      type: "pptx.vibe_ops" as const,
      sessionId: "s-r36",
      taskId: "t-r36",
      epoch: 1,
      revision,
      slideIndex: 0,
      phase: "ready" as const,
      svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><text x="20" y="40">${text}</text></svg>`,
    });
    const r1 = mk(1, "Slide 1 Rev 1");
    const r2 = mk(2, "Slide 1 Rev 2");
    const r3 = mk(3, "Slide 1 Rev 3");

    const { rerender } = render(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-r36", epoch: 1, slide: r1, slides: [r1] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    await waitFor(() => expect(editor.openLiveStage).toHaveBeenCalledTimes(1));
    await act(async () => {
      emit({ sessionId: "live-r36-stale-ok", type: "state", dirty: false });
    });
    await waitFor(() => {
      const cover = document.querySelector('[data-live-stage-static-cover="true"]');
      expect(decodeURIComponent(cover?.querySelector("img.shell-streamed-slide")?.getAttribute("src") ?? "")).toContain("Slide 1 Rev 1");
    });

    // Send rev 2 (starts drawing), then supersede with rev 3 BEFORE rev 2 finishes!
    rerender(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-r36", epoch: 1, slide: r2, slides: [r2] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    await waitFor(() => expect(slide1Calls).toBe(2));

    rerender(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-r36", epoch: 1, slide: r3, slides: [r3] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );

    // Stale rev 2 stageProgress AND stale rev 2 full success receipt BOTH arrive while rev 3 hasn't committed chunk 1:
    await act(async () => {
      emit({ sessionId: "live-r36-stale-ok", type: "stageProgress", drawId: drawIds[2], slide: 1 });
      rev2Gate.resolve({ ok: true, result: { slide: 1, selectedSlide: 1, selectedSlideBlank: false, objects: 4 } });
    });
    await waitFor(() => expect(slide1Calls).toBe(3));

    // R36 P2: Static cover MUST remain up showing rev 3 (NEVER lifted by superseded rev 2), and drawnSlides is still "0"!
    const coverStillUp = document.querySelector('[data-live-stage-static-cover="true"]');
    expect(coverStillUp).not.toBeNull();
    expect(decodeURIComponent(coverStillUp?.querySelector("img.shell-streamed-slide")?.getAttribute("src") ?? "")).toContain("Slide 1 Rev 3");
    expect(document.querySelector('[data-live-stage-task="t-r36"]')?.getAttribute("data-drawn-slides")).toBe("0");

    // Once rev 3 commits chunk 1 -> cover lifts immediately, and full completion sets drawnSlides = "1"!
    await act(async () => {
      emit({ sessionId: "live-r36-stale-ok", type: "stageProgress", drawId: drawIds[3], slide: 1 });
    });
    await waitFor(() => expect(document.querySelector('[data-live-stage-static-cover="true"]')).toBeNull());
    expect(document.querySelector('[data-live-stage-task="t-r36"]')?.getAttribute("data-drawn-slides")).toBe("0");

    await act(async () => {
      rev3Gate.resolve({ ok: true, result: { slide: 1, selectedSlide: 1, selectedSlideBlank: false, objects: 5 } });
    });
    await waitFor(() => expect(document.querySelector('[data-live-stage-task="t-r36"]')?.getAttribute("data-drawn-slides")).toBe("1"));
  });

  it("keeps static cover up when rev 3 fails precheck OR another slide clears while Kit physically holds stale rev 2", async () => {
    const { createKitCanvas } = await import("../../canvas/createKitCanvas");
    const listeners = new Set<(event: { sessionId: string; type: "state"; dirty: boolean } | { sessionId: string; type: "stageProgress"; drawId: string; slide: number }) => void>();
    const emit = (event: { sessionId: string; type: "state"; dirty: boolean } | { sessionId: string; type: "stageProgress"; drawId: string; slide: number }) => {
      for (const cb of [...listeners]) cb(event);
    };
    const rev2Gate = Promise.withResolvers<unknown>();
    const clearSlide2Gate = Promise.withResolvers<unknown>();
    const rev3Gate = Promise.withResolvers<unknown>();
    const rev4Gate = Promise.withResolvers<unknown>();
    const drawIds: Record<number, string> = {};
    let slide1Calls = 0;

    const editor = {
      openLiveStage: vi.fn(() => Promise.resolve({ fileId: "live", sessionId: "live-r37-receipt", suite: "presentation" as const })),
      cancelLiveStageOpen: vi.fn().mockResolvedValue(undefined),
      open: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
      discard: vi.fn().mockResolvedValue(undefined),
      saveCopy: vi.fn().mockResolvedValue(null),
      importDisk: vi.fn().mockResolvedValue(undefined),
      timeline: vi.fn().mockResolvedValue([]),
      importTimeline: vi.fn(),
      command: vi.fn((_sid: string, cmd: { method: string; slide?: number; drawId?: string }) => {
        if (cmd.method === "stage.drawSlide") {
          if (cmd.slide === 2) {
            return Promise.resolve({ ok: true, result: { slide: 2, selectedSlide: 2, selectedSlideBlank: false, objects: 1 } });
          }
          slide1Calls += 1;
          drawIds[slide1Calls] = cmd.drawId ?? "";
          if (slide1Calls <= 2) {
            return Promise.resolve({
              ok: false,
              error: { code: "LIVE_STAGE_SLIDE_ERROR", message: "rev 1 failed", selectedSlide: 1, selectedSlideBlank: true, slideCleared: true },
            });
          }
          if (slide1Calls === 3) return rev2Gate.promise;
          if (slide1Calls <= 5) return rev3Gate.promise;
          return rev4Gate.promise;
        }
        if (cmd.method === "stage.clearSlide") {
          return clearSlide2Gate.promise;
        }
        return Promise.resolve({ ok: true, result: { status: "stopped" } });
      }),
      onEvent: vi.fn((cb: (event: { sessionId: string; type: "state"; dirty: boolean } | { sessionId: string; type: "stageProgress"; drawId: string; slide: number }) => void) => {
        listeners.add(cb);
        return () => { listeners.delete(cb); };
      }),
    };
    const adapter = createKitCanvas({
      editor,
      connect: vi.fn(),
      activate: vi.fn(),
      onError: vi.fn(),
    });
    const mk = (slideIndex: number, revision: number, text: string) => ({
      type: "pptx.vibe_ops" as const,
      sessionId: "s-r37",
      taskId: "t-r37",
      epoch: 1,
      revision,
      slideIndex,
      phase: "ready" as const,
      svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><text x="20" y="40">${text}</text></svg>`,
    });
    const p2 = mk(1, 1, "Side Page 2");
    const r1 = mk(0, 1, "Page 1 Rev 1");
    const r2 = mk(0, 2, "Page 1 Rev 2");
    const r3 = mk(0, 3, "Page 1 Rev 3");
    const r4 = mk(0, 4, "Page 1 Rev 4");

    // 1. Page 2 draws cleanly first, then Page 1 rev 1 fails -> static cover appears for Page 1.
    const { rerender } = render(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-r37", epoch: 1, slide: p2, slides: [p2] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    await waitFor(() => expect(editor.openLiveStage).toHaveBeenCalledTimes(1));
    await act(async () => {
      emit({ sessionId: "live-r37-receipt", type: "state", dirty: false });
    });
    await waitFor(() => expect(document.querySelector('[data-live-stage-task="t-r37"]')?.getAttribute("data-drawn-slides")).toBe("1"));

    rerender(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-r37", epoch: 1, slide: r1, slides: [r1, p2] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    await waitFor(() => {
      expect(slide1Calls).toBe(2);
      expect(document.querySelector('[data-live-stage-static-cover="true"]')).not.toBeNull();
    });

    // 2. Page 1 rev 2 starts drawing; BEFORE rev 2 settles, supersede with rev 3 AND evict Page 2!
    rerender(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-r37", epoch: 1, slide: r2, slides: [r2, p2] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    await waitFor(() => expect(slide1Calls).toBe(3));

    rerender(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-r37", epoch: 1, slide: r3, slides: [r3] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    await act(async () => {
      rev2Gate.resolve({ ok: true, result: { slide: 1, selectedSlide: 1, selectedSlideBlank: false, objects: 2 } });
    });

    // Path A (R37): stage.clearSlide for evicted Page 2 returns { selectedSlide: 1, selectedSlideBlank: false }
    // while Kit physically holds stale Page 1 rev 2 and rev 3 is still pending -> cover MUST stay up showing rev 3!
    await act(async () => {
      clearSlide2Gate.resolve({ ok: true, result: { slide: 2, objects: 0, cleared: true, selectedSlide: 1, selectedSlideBlank: false } });
    });
    await waitFor(() => expect(slide1Calls).toBe(4));
    const coverAfterClear = document.querySelector('[data-live-stage-static-cover="true"]');
    expect(coverAfterClear).not.toBeNull();
    expect(decodeURIComponent(coverAfterClear?.querySelector("img.shell-streamed-slide")?.getAttribute("src") ?? "")).toContain("Page 1 Rev 3");

    // Path B (R37): Page 1 rev 3 now fails PRE-CHECK and Kit returns { selectedSlide: 1, selectedSlideBlank: false }
    // (because Kit still has stale rev 2!) -> cover MUST STAY UP showing rev 3 + rev 3 warning, drawnSlides === "0"!
    await act(async () => {
      rev3Gate.resolve({
        ok: false,
        error: { code: "LIVE_STAGE_SLIDE_ERROR", message: "rev 3 precheck >250", selectedSlide: 1, selectedSlideBlank: false },
      });
    });
    await waitFor(() => {
      expect(slide1Calls).toBe(5);
      const cover = document.querySelector('[data-live-stage-static-cover="true"]');
      expect(cover).not.toBeNull();
      expect(decodeURIComponent(cover?.querySelector("img.shell-streamed-slide")?.getAttribute("src") ?? "")).toContain("Page 1 Rev 3");
      expect(cover?.querySelector('[data-testid="shell-static-deck-warning"]')?.textContent).toContain("rev 3 precheck >250");
    });
    expect(document.querySelector('[data-live-stage-task="t-r37"]')?.getAttribute("data-drawn-slides")).toBe("0");

    // Once rev 4 arrives and commits chunk 1 -> cover lifts immediately, and full completion sets drawnSlides = "1"!
    rerender(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-r37", epoch: 1, slide: r4, slides: [r4] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    await waitFor(() => expect(slide1Calls).toBe(6));
    await act(async () => {
      emit({ sessionId: "live-r37-receipt", type: "stageProgress", drawId: drawIds[6], slide: 1 });
    });
    await waitFor(() => expect(document.querySelector('[data-live-stage-static-cover="true"]')).toBeNull());
    await act(async () => {
      rev4Gate.resolve({ ok: true, result: { slide: 1, selectedSlide: 1, selectedSlideBlank: false, objects: 3 } });
    });
    await waitFor(() => expect(document.querySelector('[data-live-stage-task="t-r37"]')?.getAttribute("data-drawn-slides")).toBe("1"));

    // R38 P2: After Page 1 rev 4 succeeded and lifted the cover, pushing rev 5 while paused before
    // chunk 1 MUST immediately restore the static cover showing rev 5 (never exposing stale rev 4)!
    const r5 = mk(0, 5, "Page 1 Rev 5 Updating");
    const rev5Gate = Promise.withResolvers<unknown>();
    editor.command.mockImplementationOnce((_sid: string, cmd: { method: string; drawId?: string }) => {
      if (cmd.method === "stage.drawSlide") drawIds[7] = cmd.drawId ?? "";
      return rev5Gate.promise;
    });
    rerender(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-r37", epoch: 1, slide: r5, slides: [r5] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    await waitFor(() => {
      const cover = document.querySelector('[data-live-stage-static-cover="true"]');
      expect(cover).not.toBeNull();
      expect(cover?.getAttribute("data-live-stage-cover-slide")).toBe("0");
      expect(decodeURIComponent(cover?.querySelector("img.shell-streamed-slide")?.getAttribute("src") ?? "")).toContain("Page 1 Rev 5 Updating");
    });
    expect(document.querySelector('[data-live-stage-task="t-r37"]')?.getAttribute("data-drawn-slides")).toBe("0");

    // Once rev 5 commits chunk 1 -> cover lifts again, and completion sets drawnSlides = "1"!
    await waitFor(() => expect(drawIds[7]).toBeTruthy());
    await act(async () => {
      emit({ sessionId: "live-r37-receipt", type: "stageProgress", drawId: drawIds[7], slide: 1 });
    });
    await waitFor(() => expect(document.querySelector('[data-live-stage-static-cover="true"]')).toBeNull());
    await act(async () => {
      rev5Gate.resolve({ ok: true, result: { slide: 1, selectedSlide: 1, selectedSlideBlank: false, objects: 4 } });
    });
    await waitFor(() => expect(document.querySelector('[data-live-stage-task="t-r37"]')?.getAttribute("data-drawn-slides")).toBe("1"));
  });

  it("restores static cover on cross-slide redraw when Kit selects target slide before first chunk commits, then lifts only on current-revision firstChunk", async () => {
    const { createKitCanvas } = await import("../../canvas/createKitCanvas");
    type TestEvent =
      | { sessionId: string; type: "state"; dirty: boolean }
      | { sessionId: string; type: "stageProgress"; drawId: string; slide: number; phase?: "selected" | "firstChunk" };
    const listeners = new Set<(event: TestEvent) => void>();
    const emit = (event: TestEvent) => {
      for (const cb of [...listeners]) cb(event);
    };
    const slide1RedrawGate = Promise.withResolvers<unknown>();
    const drawIds: Record<string, string> = {};
    let slide1Calls = 0;

    const editor = {
      openLiveStage: vi.fn(() => Promise.resolve({ fileId: "live", sessionId: "live-r39-cross", suite: "presentation" as const })),
      cancelLiveStageOpen: vi.fn().mockResolvedValue(undefined),
      open: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
      discard: vi.fn().mockResolvedValue(undefined),
      saveCopy: vi.fn().mockResolvedValue(null),
      importDisk: vi.fn().mockResolvedValue(undefined),
      timeline: vi.fn().mockResolvedValue([]),
      importTimeline: vi.fn(),
      command: vi.fn((_sid: string, cmd: { method: string; slide?: number; drawId?: string }) => {
        if (cmd.method === "stage.drawSlide") {
          if (cmd.slide === 1) {
            slide1Calls += 1;
            drawIds[`s1-${slide1Calls}`] = cmd.drawId ?? "";
            if (slide1Calls === 1) {
              return Promise.resolve({ ok: true, result: { slide: 1, selectedSlide: 1, selectedSlideBlank: false, objects: 2 } });
            }
            return slide1RedrawGate.promise;
          }
          if (cmd.slide === 2) {
            return Promise.resolve({ ok: true, result: { slide: 2, selectedSlide: 2, selectedSlideBlank: false, objects: 2 } });
          }
        }
        return Promise.resolve({ ok: true, result: { status: "stopped" } });
      }),
      onEvent: vi.fn((cb: (event: TestEvent) => void) => {
        listeners.add(cb);
        return () => { listeners.delete(cb); };
      }),
    };
    const adapter = createKitCanvas({
      editor,
      connect: vi.fn(),
      activate: vi.fn(),
      onError: vi.fn(),
    });
    const mk = (slideIndex: number, revision: number, text: string) => ({
      type: "pptx.vibe_ops" as const,
      sessionId: "s-r39",
      taskId: "t-r39",
      epoch: 1,
      revision,
      slideIndex,
      phase: "ready" as const,
      svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><text x="20" y="40">${text}</text></svg>`,
    });
    const s1v1 = mk(0, 1, "Slide 1 V1");
    const s2v2 = mk(1, 2, "Slide 2 V2");
    const s1v3 = mk(0, 3, "Slide 1 V3 Redraw");

    // 1. Both Slide 1 and Slide 2 draw cleanly; Kit is parked on healthy Slide 2 (no cover).
    const { rerender } = render(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-r39", epoch: 1, slide: s2v2, slides: [s1v1, s2v2] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    await waitFor(() => expect(editor.openLiveStage).toHaveBeenCalledTimes(1));
    await act(async () => {
      emit({ sessionId: "live-r39-cross", type: "state", dirty: false });
    });
    await waitFor(() => expect(document.querySelector('[data-live-stage-task="t-r39"]')?.getAttribute("data-drawn-slides")).toBe("2"));
    expect(document.querySelector('[data-live-stage-static-cover="true"]')).toBeNull();

    // 2. Push updated Slide 1 (v3) while Kit is still displaying healthy Slide 2:
    rerender(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-r39", epoch: 1, slide: s1v3, slides: [s1v3, s2v2] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    await waitFor(() => expect(slide1Calls).toBe(2));
    // Before Kit switches off healthy Slide 2, no cover is needed yet:
    expect(document.querySelector('[data-live-stage-static-cover="true"]')).toBeNull();

    // 3. R39 P2: Kit selects & clears Slide 1 (phase: "selected") and pauses before chunk 1 ->
    // static cover MUST IMMEDIATELY appear showing Slide 1 V3 (never exposing cleared/old-bg Slide 1)!
    await act(async () => {
      emit({ sessionId: "live-r39-cross", type: "stageProgress", drawId: drawIds["s1-2"], slide: 1, phase: "selected" });
    });
    await waitFor(() => {
      const cover = document.querySelector('[data-live-stage-static-cover="true"]');
      expect(cover).not.toBeNull();
      expect(cover?.getAttribute("data-live-stage-cover-slide")).toBe("0");
      expect(decodeURIComponent(cover?.querySelector("img.shell-streamed-slide")?.getAttribute("src") ?? "")).toContain("Slide 1 V3 Redraw");
    });

    // 4. Once chunk 1 commits (phase: "firstChunk") -> cover lifts immediately, and completion sets drawnSlides = "2"!
    await act(async () => {
      emit({ sessionId: "live-r39-cross", type: "stageProgress", drawId: drawIds["s1-2"], slide: 1, phase: "firstChunk" });
    });
    await waitFor(() => expect(document.querySelector('[data-live-stage-static-cover="true"]')).toBeNull());
    await act(async () => {
      slide1RedrawGate.resolve({ ok: true, result: { slide: 1, selectedSlide: 1, selectedSlideBlank: false, objects: 3 } });
    });
    await waitFor(() => expect(document.querySelector('[data-live-stage-task="t-r39"]')?.getAttribute("data-drawn-slides")).toBe("2"));
  });

  it("mounts cover and sends stage.ackCover on preparing phase BEFORE Kit clears/selects slide, and rejects contradictory blank completion receipts", async () => {
    const { createKitCanvas } = await import("../../canvas/createKitCanvas");
    type TestEvent =
      | { sessionId: string; type: "state"; dirty: boolean }
      | { sessionId: string; type: "stageProgress"; drawId: string; slide: number; phase?: "preparing" | "selected" | "firstChunk" };
    const listeners = new Set<(event: TestEvent) => void>();
    const emit = (event: TestEvent) => {
      for (const cb of [...listeners]) cb(event);
    };
    const slide1RedrawGate = Promise.withResolvers<unknown>();
    const slide3ContradictoryGate = Promise.withResolvers<unknown>();
    const drawIds: Record<string, string> = {};
    const ackedDrawIds: string[] = [];
    const coverImgSrcAtAck: string[] = [];
    const coverReadyAtAck: Array<string | null> = [];
    let slide1Calls = 0;

    const editor = {
      openLiveStage: vi.fn(() => Promise.resolve({ fileId: "live", sessionId: "live-r40-ack", suite: "presentation" as const })),
      cancelLiveStageOpen: vi.fn().mockResolvedValue(undefined),
      open: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
      discard: vi.fn().mockResolvedValue(undefined),
      saveCopy: vi.fn().mockResolvedValue(null),
      importDisk: vi.fn().mockResolvedValue(undefined),
      timeline: vi.fn().mockResolvedValue([]),
      importTimeline: vi.fn(),
      command: vi.fn((_sid: string, cmd: { method: string; slide?: number; drawId?: string }) => {
        if (cmd.method === "stage.ackCover") {
          ackedDrawIds.push(cmd.drawId ?? "");
          const cover = document.querySelector('[data-live-stage-static-cover="true"]');
          coverReadyAtAck.push(cover?.getAttribute("data-live-stage-cover-ready") ?? null);
          coverImgSrcAtAck.push(decodeURIComponent(cover?.querySelector("img.shell-streamed-slide")?.getAttribute("src") ?? ""));
          return Promise.resolve({ ok: true, result: { acked: true } });
        }
        if (cmd.method === "stage.drawSlide") {
          if (cmd.slide === 1) {
            slide1Calls += 1;
            drawIds[`s1-${slide1Calls}`] = cmd.drawId ?? "";
            if (slide1Calls === 1) {
              return Promise.resolve({ ok: true, result: { slide: 1, selectedSlide: 1, selectedSlideBlank: false, objects: 2 } });
            }
            return slide1RedrawGate.promise;
          }
          if (cmd.slide === 2) {
            return Promise.resolve({ ok: true, result: { slide: 2, selectedSlide: 2, selectedSlideBlank: false, objects: 2 } });
          }
          if (cmd.slide === 3) {
            drawIds["s3"] = cmd.drawId ?? "";
            return slide3ContradictoryGate.promise;
          }
        }
        return Promise.resolve({ ok: true, result: { status: "stopped" } });
      }),
      onEvent: vi.fn((cb: (event: TestEvent) => void) => {
        listeners.add(cb);
        return () => { listeners.delete(cb); };
      }),
    };
    const adapter = createKitCanvas({
      editor,
      connect: vi.fn(),
      activate: vi.fn(),
      onError: vi.fn(),
    });
    const mk = (slideIndex: number, revision: number, text: string) => ({
      type: "pptx.vibe_ops" as const,
      sessionId: "s-r40",
      taskId: "t-r40",
      epoch: 1,
      revision,
      slideIndex,
      phase: "ready" as const,
      svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><text x="20" y="40">${text}</text></svg>`,
    });
    const s1v1 = mk(0, 1, "S1 V1");
    const s2v2 = mk(1, 2, "S2 V2");
    const s1v3 = mk(0, 3, "S1 V3 Pre-Clear Cover");
    const s3v4 = mk(2, 4, "S3 Contradictory Receipt");

    const { rerender } = render(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-r40", epoch: 1, slide: s2v2, slides: [s1v1, s2v2] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    await waitFor(() => expect(editor.openLiveStage).toHaveBeenCalledTimes(1));
    await act(async () => {
      emit({ sessionId: "live-r40-ack", type: "state", dirty: false });
    });
    await waitFor(() => expect(document.querySelector('[data-live-stage-task="t-r40"]')?.getAttribute("data-drawn-slides")).toBe("2"));

    // R40 P2: Cross-slide redraw of Slide 1 (v3) emits phase: "preparing" BEFORE Kit clears/selects Slide 1 ->
    // Shell MUST commit the cover DOM node BEFORE invoking stage.ackCover!
    rerender(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-r40", epoch: 1, slide: s1v3, slides: [s1v3, s2v2] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    await waitFor(() => expect(slide1Calls).toBe(2));
    await act(async () => {
      emit({ sessionId: "live-r40-ack", type: "stageProgress", drawId: drawIds["s1-2"], slide: 1, phase: "preparing" });
    });
    await waitFor(() => expect(ackedDrawIds).toEqual([drawIds["s1-2"]]));
    // R41 P2-1: At the EXACT moment stage.ackCover is dispatched, the cover is ALREADY visible AND
    // StreamingSlide's `<img>` for S1 V3 is ALREADY committed in the DOM (not just an empty container)!
    expect(coverReadyAtAck).toEqual(["true"]);
    expect(coverImgSrcAtAck[0]).toContain("S1 V3 Pre-Clear Cover");

    await act(async () => {
      slide1RedrawGate.resolve({ ok: true, result: { slide: 1, selectedSlide: 1, selectedSlideBlank: false, objects: 2 } });
    });
    await waitFor(() => expect(document.querySelector('[data-live-stage-static-cover="true"]')).toBeNull());

    // R40 P3 + R41 P3: After firstChunk lifts the cover on Slide 3, an invalid/contradictory completion
    // receipt (`objects: -1`, `selectedSlideBlank: false`) MUST purge temporary firstChunk state,
    // RESTORE the static cover, show the warning, and NOT increment drawnSlides!
    rerender(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-r40", epoch: 1, slide: s3v4, slides: [s1v3, s2v2, s3v4] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    await waitFor(() => expect(drawIds["s3"]).toBeTruthy());
    await act(async () => {
      emit({ sessionId: "live-r40-ack", type: "stageProgress", drawId: drawIds["s3"], slide: 3, phase: "firstChunk" });
    });
    await waitFor(() => expect(document.querySelector('[data-live-stage-static-cover="true"]')).toBeNull());
    await act(async () => {
      slide3ContradictoryGate.resolve({
        ok: true,
        result: { slide: 3, selectedSlide: 3, selectedSlideBlank: false, objects: -1 },
      });
    });
    await waitFor(() => {
      const cover = document.querySelector('[data-live-stage-static-cover="true"]');
      expect(cover).not.toBeNull();
      expect(cover?.getAttribute("data-live-stage-cover-slide")).toBe("2");
      expect(cover?.querySelector('[data-testid="shell-static-deck-warning"]')?.textContent).toContain("Invalid slide draw receipt");
    });
    expect(document.querySelector('[data-live-stage-task="t-r40"]')?.getAttribute("data-drawn-slides")).toBe("2");
  });

  it("preserves pending cover ACK across unrelated slide updates, blocks ACK on decode failure, handles omitted xmlns, and rejects contradictory draw receipts (R42)", async () => {
    const { createKitCanvas } = await import("../../canvas/createKitCanvas");
    type TestEvent =
      | { sessionId: string; type: "state"; dirty: boolean }
      | { sessionId: string; type: "stageProgress"; drawId: string; slide: number; phase: "preparing" | "selected" | "firstChunk" };
    const listeners = new Set<(event: TestEvent) => void>();
    const emit = (event: TestEvent) => {
      for (const listener of listeners) listener(event);
    };
    const ackedDrawIds: string[] = [];
    const drawIds: Record<string, string> = {};
    const slide2Gate = Promise.withResolvers<unknown>();
    const slide3Gate = Promise.withResolvers<unknown>();
    const slide4Gate = Promise.withResolvers<unknown>();
    const slide5Gate = Promise.withResolvers<unknown>();
    let slide1Calls = 0;
    let slide2Calls = 0;
    let slide3Calls = 0;

    const editor = {
      open: vi.fn(),
      openDemo: vi.fn(),
      openLiveStage: vi.fn().mockResolvedValue({ fileId: "live", sessionId: "live-r42", suite: "presentation" as const }),
      cancelLiveStageOpen: vi.fn().mockResolvedValue(true),
      close: vi.fn().mockResolvedValue(undefined),
      discard: vi.fn().mockResolvedValue(undefined),
      save: vi.fn().mockResolvedValue(undefined),
      saveCopy: vi.fn().mockResolvedValue(null),
      importDisk: vi.fn().mockResolvedValue(undefined),
      timeline: vi.fn().mockResolvedValue([]),
      importTimeline: vi.fn(),
      command: vi.fn((_sid: string, cmd: { method: string; slide?: number; drawId?: string }) => {
        if (cmd.method === "stage.ackCover") {
          ackedDrawIds.push(cmd.drawId ?? "");
          return Promise.resolve({ ok: true, result: { acked: true } });
        }
        if (cmd.method === "stage.drawSlide") {
          if (cmd.slide === 1) {
            slide1Calls += 1;
            drawIds[`s1-${slide1Calls}`] = cmd.drawId ?? "";
            return Promise.resolve({ ok: true, result: { slide: 1, selectedSlide: 1, selectedSlideBlank: false, objects: 2 } });
          }
          if (cmd.slide === 2) {
            slide2Calls += 1;
            if (slide2Calls === 1) {
              return Promise.resolve({ ok: true, result: { slide: 2, selectedSlide: 2, selectedSlideBlank: false, objects: 2 } });
            }
            drawIds["s2"] = cmd.drawId ?? "";
            return slide2Gate.promise;
          }
          if (cmd.slide === 3) {
            slide3Calls += 1;
            if (slide3Calls === 1) {
              return Promise.resolve({ ok: true, result: { slide: 3, selectedSlide: 3, selectedSlideBlank: false, objects: 2 } });
            }
            drawIds["s3"] = cmd.drawId ?? "";
            return slide3Gate.promise;
          }
          if (cmd.slide === 4) {
            drawIds["s4"] = cmd.drawId ?? "";
            return slide4Gate.promise;
          }
          if (cmd.slide === 5) {
            drawIds["s5"] = cmd.drawId ?? "";
            return slide5Gate.promise;
          }
        }
        return Promise.resolve({ ok: true, result: { status: "stopped" } });
      }),
      onEvent: vi.fn((cb: (event: TestEvent) => void) => {
        listeners.add(cb);
        return () => { listeners.delete(cb); };
      }),
    };

    const adapter = createKitCanvas({
      editor: editor as never,
      connect: vi.fn(),
      activate: vi.fn(),
      onError: vi.fn(),
    });
    const mk = (slideIndex: number, revision: number, text: string, omitXmlns = false) => ({
      type: "pptx.vibe_ops" as const,
      sessionId: "s-r42",
      taskId: "t-r42",
      epoch: 1,
      revision,
      slideIndex,
      phase: "ready" as const,
      svg: omitXmlns
        ? `<svg viewBox="0 0 960 540"><text x="20" y="40">${text}</text></svg>`
        : `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><text x="20" y="40">${text}</text></svg>`,
    });

    const origDecode = HTMLImageElement.prototype.decode;
    let decodeImpl: () => Promise<void> = () => Promise.resolve();
    Object.defineProperty(HTMLImageElement.prototype, "decode", {
      configurable: true,
      writable: true,
      value: function mockDecode() {
        return decodeImpl();
      },
    });

    try {
      const s1v1 = mk(0, 1, "S1 V1");
      const s2v0 = mk(1, 1, "S2 Initial");
      const s3v0 = mk(2, 1, "S3 Initial");
      const s2v2NoNs = mk(1, 2, "S2 V2 No Xmlns", true);
      const s1v3 = mk(0, 3, "S1 V3 Updated While S2 Preparing");
      const s3v4BadDecode = mk(2, 4, "S3 Decode Reject");
      const s4v5BadBlank = mk(3, 5, "S4 String Blank");
      const s5v6Cleared = mk(4, 6, "S5 Cleared True");

      const { rerender } = render(
        <LocaleProvider initialLocale="en">
          <EditorCanvasHost
            file={null}
            visible
            adapter={adapter}
            fileless={false}
            stage
            hostStage={{ taskId: "t-r42", epoch: 1, slide: s3v0, slides: [s1v1, s2v0, s3v0] }}
            demoStartedAt={null}
          />
        </LocaleProvider>,
      );
      await waitFor(() => expect(editor.openLiveStage).toHaveBeenCalledTimes(1));
      await act(async () => {
        emit({ sessionId: "live-r42", type: "state", dirty: false });
      });
      await waitFor(() => expect(document.querySelector('[data-live-stage-task="t-r42"]')?.getAttribute("data-drawn-slides")).toBe("3"));

      // Hold Slide 2's redraw decode while Slide 1 receives a newer stream update (R42 P2-2 + P2-4).
      const slide2DecodeGate = Promise.withResolvers<void>();
      decodeImpl = () => slide2DecodeGate.promise;
      rerender(
        <LocaleProvider initialLocale="en">
          <EditorCanvasHost
            file={null}
            visible
            adapter={adapter}
            fileless={false}
            stage
            hostStage={{ taskId: "t-r42", epoch: 1, slide: s2v2NoNs, slides: [s1v1, s2v2NoNs, s3v0] }}
            demoStartedAt={null}
          />
        </LocaleProvider>,
      );
      await waitFor(() => expect(drawIds["s2"]).toBeTruthy());

      // Emit preparing for Slide 2 redraw (omitted xmlns); decode is still pending!
      await act(async () => {
        emit({ sessionId: "live-r42", type: "stageProgress", drawId: drawIds["s2"], slide: 2, phase: "preparing" });
      });
      expect(ackedDrawIds).toEqual([]);

      // While Slide 2's cover decode is STILL pending, Slide 1 updates to v3.
      decodeImpl = () => Promise.resolve();
      rerender(
        <LocaleProvider initialLocale="en">
          <EditorCanvasHost
            file={null}
            visible
            adapter={adapter}
            fileless={false}
            stage
            hostStage={{ taskId: "t-r42", epoch: 1, slide: s1v3, slides: [s1v3, s2v2NoNs, s3v0] }}
            demoStartedAt={null}
          />
        </LocaleProvider>,
      );

      // Slide 2's pending ACK MUST NOT be dropped: once decode resolves, Slide 2 sends stage.ackCover!
      slide2DecodeGate.resolve();
      await waitFor(() => expect(ackedDrawIds).toEqual([drawIds["s2"]]));

      // Complete Slide 2 redraw and let Slide 1 v3 redraw cleanly.
      await act(async () => {
        slide2Gate.resolve({ ok: true, result: { slide: 2, selectedSlide: 2, selectedSlideBlank: false, objects: 2 } });
      });
      await waitFor(() => expect(slide1Calls).toBe(2));
      await waitFor(() => expect(document.querySelector('[data-live-stage-task="t-r42"]')?.getAttribute("data-drawn-slides")).toBe("3"));

      // R42 P2-1: On Slide 3 redraw, make img.decode() REJECT during phase: "preparing".
      // Cover MUST stay hidden (opacity 0 / ready=false) and stage.ackCover MUST NOT be sent!
      decodeImpl = () => Promise.reject(new Error("Corrupt slide bitmap"));
      rerender(
        <LocaleProvider initialLocale="en">
          <EditorCanvasHost
            file={null}
            visible
            adapter={adapter}
            fileless={false}
            stage
            hostStage={{ taskId: "t-r42", epoch: 1, slide: s3v4BadDecode, slides: [s1v3, s2v2NoNs, s3v4BadDecode] }}
            demoStartedAt={null}
          />
        </LocaleProvider>,
      );
      await waitFor(() => expect(drawIds["s3"]).toBeTruthy());
      await act(async () => {
        emit({ sessionId: "live-r42", type: "stageProgress", drawId: drawIds["s3"], slide: 3, phase: "preparing" });
      });
      await waitFor(() => {
        const alert = document.querySelector('[data-live-stage-static-cover="true"] [role="alert"]');
        expect(alert?.textContent).toContain("Corrupt slide bitmap");
      });
      const failedPrepareCover = document.querySelector('[data-live-stage-static-cover="true"]');
      expect(failedPrepareCover?.getAttribute("data-live-stage-cover-ready")).toBe("false");
      expect(ackedDrawIds).toEqual([drawIds["s2"]]);

      // Reject Slide 3 as Main cover-ACK timeout; Kit still displays Slide 1 intact.
      await act(async () => {
        slide3Gate.resolve({
          ok: false,
          error: { code: "LIVE_STAGE_SLIDE_ERROR", message: "Cover ACK timed out", selectedSlide: 1, selectedSlideBlank: false, untouched: true },
        });
      });
      await waitFor(() => expect(document.querySelector('[data-live-stage-static-cover="true"]')).toBeNull());

      // R42 P3: Contradictory receipts after firstChunk (`selectedSlideBlank: "true"` and `cleared: true`)
      // MUST both be rejected, restore cover, and NOT increment drawnSlides!
      decodeImpl = () => Promise.resolve();
      rerender(
        <LocaleProvider initialLocale="en">
          <EditorCanvasHost
            file={null}
            visible
            adapter={adapter}
            fileless={false}
            stage
            hostStage={{ taskId: "t-r42", epoch: 1, slide: s4v5BadBlank, slides: [s1v3, s2v2NoNs, s3v4BadDecode, s4v5BadBlank] }}
            demoStartedAt={null}
          />
        </LocaleProvider>,
      );
      await waitFor(() => expect(drawIds["s4"]).toBeTruthy());
      await act(async () => {
        emit({ sessionId: "live-r42", type: "stageProgress", drawId: drawIds["s4"], slide: 4, phase: "firstChunk" });
      });
      await act(async () => {
        slide4Gate.resolve({
          ok: true,
          result: { slide: 4, objects: 2, selectedSlide: 4, selectedSlideBlank: "true" },
        });
      });
      await waitFor(() => {
        const cover = document.querySelector('[data-live-stage-static-cover="true"]');
        expect(cover?.getAttribute("data-live-stage-cover-slide")).toBe("3");
      });
      expect(document.querySelector('[data-live-stage-task="t-r42"]')?.getAttribute("data-drawn-slides")).toBe("2");

      rerender(
        <LocaleProvider initialLocale="en">
          <EditorCanvasHost
            file={null}
            visible
            adapter={adapter}
            fileless={false}
            stage
            hostStage={{
              taskId: "t-r42",
              epoch: 1,
              slide: s5v6Cleared,
              slides: [s1v3, s2v2NoNs, s3v4BadDecode, s4v5BadBlank, s5v6Cleared],
            }}
            demoStartedAt={null}
          />
        </LocaleProvider>,
      );
      await waitFor(() => expect(drawIds["s5"]).toBeTruthy());
      await act(async () => {
        emit({ sessionId: "live-r42", type: "stageProgress", drawId: drawIds["s5"], slide: 5, phase: "firstChunk" });
      });
      await act(async () => {
        slide5Gate.resolve({
          ok: true,
          result: { slide: 5, objects: 2, cleared: true, selectedSlide: 5, selectedSlideBlank: false },
        });
      });
      await waitFor(() => {
        const cover = document.querySelector('[data-live-stage-static-cover="true"]');
        expect(cover?.getAttribute("data-live-stage-cover-slide")).toBe("4");
      });
      expect(document.querySelector('[data-live-stage-task="t-r42"]')?.getAttribute("data-drawn-slides")).toBe("2");
    } finally {
      if (origDecode) {
        Object.defineProperty(HTMLImageElement.prototype, "decode", { configurable: true, writable: true, value: origDecode });
      } else {
        delete (HTMLImageElement.prototype as { decode?: unknown }).decode;
      }
    }
  });

  it("binds ACK to initiating frame, preserves decoded <img> DOM node across dual-cover promotion, and rejects malformed cancel/clear receipts (R43)", async () => {
    const { createKitCanvas } = await import("../../canvas/createKitCanvas");
    type TestEvent =
      | { sessionId: string; type: "state"; dirty: boolean }
      | { sessionId: string; type: "stageProgress"; drawId: string; slide: number; phase: "preparing" | "selected" | "firstChunk" };
    const listeners = new Set<(event: TestEvent) => void>();
    const emit = (event: TestEvent) => {
      for (const listener of listeners) listener(event);
    };
    const ackedDrawIds: string[] = [];
    const cancelledCommands: number[] = [];
    const drawIds: Record<string, string> = {};
    const imgAtAckByDrawId = new Map<string, HTMLImageElement | null>();
    const s2v1Gate = Promise.withResolvers<unknown>();
    const s2v2Gate = Promise.withResolvers<unknown>();
    const s3MalformedCancelGate = Promise.withResolvers<unknown>();
    let s1Calls = 0;
    let s2Calls = 0;
    let clearCalls = 0;

    const editor = {
      open: vi.fn(),
      openDemo: vi.fn(),
      openLiveStage: vi.fn().mockResolvedValue({ fileId: "live", sessionId: "live-r43", suite: "presentation" as const }),
      cancelLiveStageOpen: vi.fn().mockResolvedValue(true),
      close: vi.fn().mockResolvedValue(undefined),
      discard: vi.fn().mockResolvedValue(undefined),
      save: vi.fn().mockResolvedValue(undefined),
      saveCopy: vi.fn().mockResolvedValue(null),
      importDisk: vi.fn().mockResolvedValue(undefined),
      timeline: vi.fn().mockResolvedValue([]),
      importTimeline: vi.fn(),
      command: vi.fn((_sid: string, cmd: { method: string; slide?: number; drawId?: string }) => {
        if (cmd.method === "stage.ackCover") {
          ackedDrawIds.push(cmd.drawId ?? "");
          const prepareImg = document.querySelector('[data-live-stage-prepare-cover="true"] img.shell-streamed-slide') as HTMLImageElement | null;
          const staticImg = document.querySelector('[data-live-stage-static-cover="true"] img.shell-streamed-slide') as HTMLImageElement | null;
          imgAtAckByDrawId.set(cmd.drawId ?? "", prepareImg ?? staticImg);
          return Promise.resolve({ ok: true, result: { acked: true } });
        }
        if (cmd.method === "stage.cancel") {
          cancelledCommands.push(Date.now());
          return Promise.resolve({ ok: true, result: { status: "stopped" } });
        }
        if (cmd.method === "stage.clearSlide") {
          clearCalls += 1;
          if (clearCalls === 1) {
            // R43 P3-1: Malformed/wrong-slide clear receipt claiming selectedSlideBlank: false MUST NOT lift cover!
            return Promise.resolve({ ok: true, result: { cleared: false, slide: 99, selectedSlide: 1, selectedSlideBlank: false } });
          }
          return Promise.resolve({ ok: true, result: { cleared: true, slide: cmd.slide, selectedSlide: 1, selectedSlideBlank: false } });
        }
        if (cmd.method === "stage.drawSlide") {
          if (cmd.slide === 1) {
            s1Calls += 1;
            drawIds[`s1-${s1Calls}`] = cmd.drawId ?? "";
            return Promise.resolve({ ok: true, result: { slide: 1, selectedSlide: 1, selectedSlideBlank: false, objects: 2 } });
          }
          if (cmd.slide === 2) {
            s2Calls += 1;
            if (s2Calls === 1) {
              return Promise.resolve({ ok: true, result: { slide: 2, selectedSlide: 2, selectedSlideBlank: false, objects: 2 } });
            }
            drawIds[`s2-${s2Calls - 1}`] = cmd.drawId ?? "";
            return s2Calls === 2 ? s2v1Gate.promise : s2v2Gate.promise;
          }
          if (cmd.slide === 3) {
            drawIds["s3"] = cmd.drawId ?? "";
            return s3MalformedCancelGate.promise;
          }
        }
        return Promise.resolve({ ok: true, result: { status: "stopped" } });
      }),
      onEvent: vi.fn((cb: (event: TestEvent) => void) => {
        listeners.add(cb);
        return () => { listeners.delete(cb); };
      }),
    };

    const adapter = createKitCanvas({
      editor: editor as never,
      connect: vi.fn(),
      activate: vi.fn(),
      onError: vi.fn(),
    });
    const mk = (slideIndex: number, revision: number, text: string) => ({
      type: "pptx.vibe_ops" as const,
      sessionId: "s-r43",
      taskId: "t-r43",
      epoch: 1,
      revision,
      slideIndex,
      phase: "ready" as const,
      svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><text x="20" y="40">${text}</text></svg>`,
    });

    const origDecode = HTMLImageElement.prototype.decode;
    let decodeCountForS2V2 = 0;
    let pendingDecodeGate: ReturnType<typeof Promise.withResolvers<void>> | null = null;
    Object.defineProperty(HTMLImageElement.prototype, "decode", {
      configurable: true,
      writable: true,
      value: function mockDecode(this: HTMLImageElement) {
        const src = decodeURIComponent(this.getAttribute("src") ?? "");
        if (src.includes("S2 V2")) {
          decodeCountForS2V2 += 1;
          return pendingDecodeGate ? pendingDecodeGate.promise : Promise.resolve();
        }
        if (src.includes("S2 V1") && pendingDecodeGate) {
          return pendingDecodeGate.promise;
        }
        return Promise.resolve();
      },
    });

    try {
      const s1v1 = mk(0, 1, "S1 V1");
      const s2v0 = mk(1, 1, "S2 Initial");
      const s1v1b = mk(0, 2, "S1 V1 Selected");
      const s2v1 = mk(1, 3, "S2 V1");
      const s2v2 = mk(1, 4, "S2 V2");
      const s1v4 = mk(0, 5, "S1 V4 Updated");
      const s3v5 = mk(2, 6, "S3 Malformed Cancel");

      const { rerender } = render(
        <LocaleProvider initialLocale="en">
          <EditorCanvasHost
            file={null}
            visible
            adapter={adapter}
            fileless={false}
            stage
            hostStage={{ taskId: "t-r43", epoch: 1, slide: s2v0, slides: [s1v1, s2v0] }}
            demoStartedAt={null}
          />
        </LocaleProvider>,
      );
      await waitFor(() => expect(editor.openLiveStage).toHaveBeenCalledTimes(1));
      await act(async () => {
        emit({ sessionId: "live-r43", type: "state", dirty: false });
      });
      await waitFor(() => expect(document.querySelector('[data-live-stage-task="t-r43"]')?.getAttribute("data-drawn-slides")).toBe("2"));

      // Redraw Slide 1 so Kit's active selected slide is Slide 1 while Slide 2 is already drawn.
      rerender(
        <LocaleProvider initialLocale="en">
          <EditorCanvasHost
            file={null}
            visible
            adapter={adapter}
            fileless={false}
            stage
            hostStage={{ taskId: "t-r43", epoch: 1, slide: s1v1b, slides: [s1v1b, s2v0] }}
            demoStartedAt={null}
          />
        </LocaleProvider>,
      );
      await waitFor(() => expect(s1Calls).toBe(2));

      // Hold S2 V1's redraw decode while replacing it with S2 V2 (R43 P2-1).
      pendingDecodeGate = Promise.withResolvers<void>();
      rerender(
        <LocaleProvider initialLocale="en">
          <EditorCanvasHost
            file={null}
            visible
            adapter={adapter}
            fileless={false}
            stage
            hostStage={{ taskId: "t-r43", epoch: 1, slide: s2v1, slides: [s1v1b, s2v1] }}
            demoStartedAt={null}
          />
        </LocaleProvider>,
      );
      await waitFor(() => expect(drawIds["s2-1"]).toBeTruthy());
      await act(async () => {
        emit({ sessionId: "live-r43", type: "stageProgress", drawId: drawIds["s2-1"], slide: 2, phase: "preparing" });
      });
      expect(ackedDrawIds).toEqual([]);

      // Replace B v1 with B v2 BEFORE B v1's decode resolves, AND let S2 V2 decode resolve immediately:
      // B v2 MUST NOT ACK B v1's drawId, AND createKitCanvas MUST immediately send stage.cancel for superseded B v1!
      pendingDecodeGate = null;
      rerender(
        <LocaleProvider initialLocale="en">
          <EditorCanvasHost
            file={null}
            visible
            adapter={adapter}
            fileless={false}
            stage
            hostStage={{ taskId: "t-r43", epoch: 1, slide: s2v2, slides: [s1v1b, s2v2] }}
            demoStartedAt={null}
          />
        </LocaleProvider>,
      );
      await waitFor(() => expect(cancelledCommands.length).toBeGreaterThanOrEqual(1));
      expect(ackedDrawIds).toEqual([]);

      // Cancel settles B v1 -> Kit dispatches B v2 with a fresh drawId!
      await act(async () => {
        s2v1Gate.resolve({ ok: true, result: { slide: 2, objects: 0, canceled: true } });
      });
      await waitFor(() => expect(drawIds["s2-2"]).toBeTruthy());

      // R43 P2-2: Now exercise dual-cover promotion for B v2 while A updates to v4!
      // Verify the EXACT decoded <img> DOM element stays mounted (===) with decodeCountForS2V2 === 1!
      decodeCountForS2V2 = 0;
      const dualGate = Promise.withResolvers<void>();
      pendingDecodeGate = dualGate;
      await act(async () => {
        emit({ sessionId: "live-r43", type: "stageProgress", drawId: drawIds["s2-2"], slide: 2, phase: "preparing" });
      });
      rerender(
        <LocaleProvider initialLocale="en">
          <EditorCanvasHost
            file={null}
            visible
            adapter={adapter}
            fileless={false}
            stage
            hostStage={{ taskId: "t-r43", epoch: 1, slide: s1v4, slides: [s1v4, s2v2] }}
            demoStartedAt={null}
          />
        </LocaleProvider>,
      );
      await waitFor(() => expect(document.querySelector('[data-live-stage-prepare-cover="true"] img.shell-streamed-slide')).not.toBeNull());
      const imgBeforeResolve = document.querySelector('[data-live-stage-prepare-cover="true"] img.shell-streamed-slide') as HTMLImageElement;
      expect(decodeCountForS2V2).toBe(1);

      dualGate.resolve();
      await waitFor(() => expect(ackedDrawIds).toEqual([drawIds["s2-2"]]));
      expect(imgAtAckByDrawId.get(drawIds["s2-2"])).toBe(imgBeforeResolve);
      // After promotion (before Kit commits firstChunk), the EXACT SAME decoded <img> DOM node MUST remain in DOM!
      const promotedImg = document.querySelector('[data-live-stage-static-cover="true"] img.shell-streamed-slide') as HTMLImageElement;
      expect(promotedImg).toBe(imgBeforeResolve);
      expect(decodeCountForS2V2).toBe(1);

      // Complete B v2 and let A v4 finish cleanly.
      pendingDecodeGate = null;
      await act(async () => {
        s2v2Gate.resolve({ ok: true, result: { slide: 2, selectedSlide: 2, selectedSlideBlank: false, objects: 2 } });
      });
      await waitFor(() => expect(s1Calls).toBe(3));
      await waitFor(() => expect(document.querySelector('[data-live-stage-task="t-r43"]')?.getAttribute("data-drawn-slides")).toBe("2"));

      // R43 P3-1: Malformed cancel receipt `{ canceled: true, cleared: "true", slide: "wrong", objects: -1 }`
      // MUST be rejected (restore cover + report failure), NOT treated as a valid cancel!
      rerender(
        <LocaleProvider initialLocale="en">
          <EditorCanvasHost
            file={null}
            visible
            adapter={adapter}
            fileless={false}
            stage
            hostStage={{ taskId: "t-r43", epoch: 1, slide: s3v5, slides: [s1v4, s2v2, s3v5] }}
            demoStartedAt={null}
          />
        </LocaleProvider>,
      );
      await waitFor(() => expect(drawIds["s3"]).toBeTruthy());
      await act(async () => {
        emit({ sessionId: "live-r43", type: "stageProgress", drawId: drawIds["s3"], slide: 3, phase: "firstChunk" });
      });
      await act(async () => {
        s3MalformedCancelGate.resolve({
          ok: true,
          result: { canceled: true, cleared: "true", slide: "wrong", objects: -1 },
        });
      });
      await waitFor(() => {
        const cover = document.querySelector('[data-live-stage-static-cover="true"]');
        expect(cover?.getAttribute("data-live-stage-cover-slide")).toBe("2");
        expect(cover?.querySelector('[data-testid="shell-static-deck-warning"]')?.textContent).toContain("Invalid slide draw receipt");
      });
      expect(document.querySelector('[data-live-stage-task="t-r43"]')?.getAttribute("data-drawn-slides")).toBe("2");
    } finally {
      if (origDecode) {
        Object.defineProperty(HTMLImageElement.prototype, "decode", { configurable: true, writable: true, value: origDecode });
      } else {
        delete (HTMLImageElement.prototype as { decode?: unknown }).decode;
      }
    }
  });

  it("shows a per-slide static preview overlay for compiler-unsupported slides (e.g. <feImage>) without closing the native session (R52 P2-1)", async () => {
    const calls: Array<CanvasLivePresentationStage | null> = [];
    const adapter: CanvasAdapter = {
      supportsLiveStage: true,
      mount: vi.fn(),
      unmount: vi.fn(),
      show: vi.fn(),
      hide: vi.fn(),
      showLiveStage: vi.fn((next: CanvasLivePresentationStage | null) => {
        calls.push(next);
      }),
      onSelectionChange: () => () => {},
      onDirtyChange: () => () => {},
      save: async () => true,
      undo: () => {},
      redo: () => {},
      print: () => {},
    };
    const slide1 = {
      type: "pptx.vibe_ops" as const,
      sessionId: "s-r52",
      taskId: "t-r52",
      epoch: 1,
      revision: 1,
      slideIndex: 0,
      phase: "ready" as const,
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text>Native Slide 1</text></svg>',
    };
    const slide2 = {
      type: "pptx.vibe_ops" as const,
      sessionId: "s-r52",
      taskId: "t-r52",
      epoch: 1,
      revision: 2,
      slideIndex: 1,
      phase: "ready" as const,
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text>Slide 2 With Filter</text></svg>',
    };
    const { rerender } = render(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-r52", epoch: 1, slide: slide1, slides: [slide1] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    await act(async () => {
      calls.at(-1)?.onDisplayChange?.({ selectedSlideIndex: 0, blank: false });
      calls.at(-1)?.onSlideSuccess?.(0, 1);
    });
    expect(document.querySelector('[data-live-stage-static-cover="true"]')).toBeNull();

    // Slide 2 fails compiler pre-check with `staticPreviewFallback: true` (e.g. `filter.unsupported`),
    // leaving healthy native Slide 1 untouched in Kit -> Shell MUST mount Slide 2's per-slide static overlay
    // WITHOUT closing the native session!
    rerender(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-r52", epoch: 1, slide: slide2, slides: [slide1, slide2] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    await act(async () => {
      calls.at(-1)?.onSlideFailure?.(1, "SVG slide cannot be compiled: filter.unsupported", 2, {
        selectedSlideIndex: 0,
        selectedSlideBlank: false,
        staticPreviewFallback: true,
      });
    });
    await waitFor(() => {
      const cover = document.querySelector('[data-live-stage-static-cover="true"]');
      expect(cover).not.toBeNull();
      expect(cover?.getAttribute("data-live-stage-cover-slide")).toBe("1");
      expect(decodeURIComponent(cover?.querySelector("img.shell-streamed-slide")?.getAttribute("src") ?? "")).toContain("Slide 2 With Filter");
    });
    // Native live stage session MUST still be active (showLiveStage was NOT called with null).
    expect(calls.at(-1)).not.toBeNull();

    // R53 P2-1b: Slide 3 fails pre-check WITHOUT touching Kit, so the adapter re-reports that Kit
    // still displays old Slide 1 (`selectedSlideIndex: 0, blank: false`). Slide 2's static overlay
    // MUST stay up instead of prematurely reverting to Slide 1!
    const slide3Failed = {
      type: "pptx.vibe_ops" as const,
      sessionId: "s-r52",
      taskId: "t-r52",
      epoch: 1,
      revision: 3,
      slideIndex: 2,
      phase: "ready" as const,
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text>Slide 3 Too Many Objects</text></svg>',
    };
    const slide4 = {
      type: "pptx.vibe_ops" as const,
      sessionId: "s-r52",
      taskId: "t-r52",
      epoch: 1,
      revision: 4,
      slideIndex: 3,
      phase: "ready" as const,
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text>Native Slide 4</text></svg>',
    };
    rerender(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-r52", epoch: 1, slide: slide3Failed, slides: [slide1, slide2, slide3Failed] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    await act(async () => {
      calls.at(-1)?.onDisplayChange?.({ selectedSlideIndex: 0, blank: false });
      calls.at(-1)?.onSlideFailure?.(2, "SVG slide exceeds object limit (260 > 250)", 3, {
        selectedSlideIndex: 0,
        selectedSlideBlank: false,
        untouched: true,
      });
    });
    const coverAfterS3Precheck = document.querySelector('[data-live-stage-static-cover="true"]');
    expect(coverAfterS3Precheck).not.toBeNull();
    expect(coverAfterS3Precheck?.getAttribute("data-live-stage-cover-slide")).toBe("1");

    // R53 P2-1a: Even if Kit is currently showing an OLDER blank slide (e.g. Slide 1 blank),
    // a newer `staticPreviewFallback: true` slide (Slide 2) MUST take precedence over blank Slide 1!
    await act(async () => {
      calls.at(-1)?.onDisplayChange?.({ selectedSlideIndex: 0, blank: true });
      calls.at(-1)?.onSlideFailure?.(1, "SVG slide cannot be compiled: filter.unsupported", 2, {
        selectedSlideIndex: 0,
        selectedSlideBlank: true,
        staticPreviewFallback: true,
      });
    });
    const coverOverBlankS1 = document.querySelector('[data-live-stage-static-cover="true"]');
    expect(coverOverBlankS1?.getAttribute("data-live-stage-cover-slide")).toBe("1");

    // R54 P2-1: If Slide 3 starts `preparing` and Shell sends `ackLiveStageCover`, but Main ALREADY
    // timed out Slide 3 (leaving Kit untouched on Slide 1), settling the timed-out ACK MUST restore
    // Slide 2's static preview overlay instead of falling back to older native Slide 1!
    const ackedIds: string[] = [];
    adapter.ackLiveStageCover = vi.fn((ackId: string) => ackedIds.push(ackId));
    const origDecodeR54 = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "decode");
    Object.defineProperty(HTMLImageElement.prototype, "decode", {
      configurable: true,
      writable: true,
      value: vi.fn().mockResolvedValue(undefined),
    });
    try {
      await act(async () => {
        calls.at(-1)?.onDisplayChange?.({ selectedSlideIndex: 0, blank: false });
        calls.at(-1)?.onSlideFailure?.(1, "SVG slide cannot be compiled: filter.unsupported", 2, {
          selectedSlideIndex: 0,
          selectedSlideBlank: false,
          staticPreviewFallback: true,
        });
      });
      let oldSlide2Img: HTMLImageElement | null = null;
      await waitFor(() => {
        oldSlide2Img = document.querySelector('[data-live-stage-static-cover="true"] img.shell-streamed-slide');
        expect(oldSlide2Img).not.toBeNull();
      });
      await act(async () => {
        calls.at(-1)?.onDisplayChange?.({
          selectedSlideIndex: 2,
          blank: true,
          ackId: "d-r54-timeout",
          ackFrameId: "rev:3",
        });
      });
      await waitFor(() => expect(ackedIds).toContain("d-r54-timeout"));
      // R55 P2-1: During ACK, Slide 2's `<img>` MUST stay connected underneath (`retained`) so timeout restores it with zero remount!
      expect(oldSlide2Img?.isConnected).toBe(true);
      // Main had already timed out `d-r54-timeout` -> Kit stays on Slide 1 untouched.
      await act(async () => {
        calls.at(-1)?.onDisplayChange?.({ selectedSlideIndex: 0, blank: false });
        calls.at(-1)?.onCoverAckSettled?.("d-r54-timeout");
        calls.at(-1)?.onSlideFailure?.(2, "Cover ACK timed out", 3, {
          selectedSlideIndex: 0,
          selectedSlideBlank: false,
          untouched: true,
        });
      });
      await waitFor(() => {
        const cover = document.querySelector('[data-live-stage-static-cover="true"]');
        expect(cover).not.toBeNull();
        expect(cover?.getAttribute("data-live-stage-cover-slide")).toBe("1");
        expect(cover?.querySelector("img.shell-streamed-slide")).toBe(oldSlide2Img);
      });

      // R55 P2-1: Same-slide redraw ACK timeout (Kit is on Slide 1 v1, Shell shows Slide 2 `<feImage>`,
      // Slide 1 rev 4 ACK times out -> adapter reports `selectedSlideIndex: 0, blank: true` WITHOUT `drawId`
      // due to rev mismatch): MUST NOT clear Slide 2's static overlay and MUST preserve `oldSlide2Img`!
      const slide1Rev4 = { ...slide1, revision: 4, svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text>Slide 1 Rev 4</text></svg>' };
      rerender(
        <LocaleProvider initialLocale="en">
          <EditorCanvasHost
            file={null}
            visible
            adapter={adapter}
            fileless={false}
            stage
            hostStage={{ taskId: "t-r52", epoch: 1, slide: slide1Rev4, slides: [slide1Rev4, slide2, slide3Failed] }}
            demoStartedAt={null}
          />
        </LocaleProvider>,
      );
      await act(async () => {
        calls.at(-1)?.onDisplayChange?.({
          selectedSlideIndex: 0,
          blank: true,
          ackId: "d-r55-same-slide-timeout",
          ackFrameId: "rev:4",
        });
      });
      await waitFor(() => expect(ackedIds).toContain("d-r55-same-slide-timeout"));
      expect(oldSlide2Img?.isConnected).toBe(true);
      await act(async () => {
        // Note: NO `drawId` because this comes from `syncKitDisplay` on timeout error, NOT Kit's real `selected`!
        calls.at(-1)?.onDisplayChange?.({ selectedSlideIndex: 0, blank: true });
        calls.at(-1)?.onCoverAckSettled?.("d-r55-same-slide-timeout");
        calls.at(-1)?.onSlideFailure?.(0, "Cover ACK timed out", 4, {
          selectedSlideIndex: 0,
          selectedSlideBlank: true,
          untouched: true,
        });
      });
      await waitFor(() => {
        const cover = document.querySelector('[data-live-stage-static-cover="true"]');
        expect(cover).not.toBeNull();
        expect(cover?.getAttribute("data-live-stage-cover-slide")).toBe("1");
        expect(cover?.querySelector("img.shell-streamed-slide")).toBe(oldSlide2Img);
      });

      // R56 P2-2: When the SAME slide held in `staticSlideOverlay` (Slide 2 rev 2) updates to a
      // newer revision (Slide 2 rev 5), its old `<img>` DOM node (`oldSlide2Img`) MUST stay mounted
      // BEFORE ACK, DURING ACK, and after ACK timeout — NEVER unmounted before Kit confirms!
      const slide2Rev5 = {
        ...slide2,
        revision: 5,
        svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text>Slide 2 Repaired Rev 5</text></svg>',
      };
      rerender(
        <LocaleProvider initialLocale="en">
          <EditorCanvasHost
            file={null}
            visible
            adapter={adapter}
            fileless={false}
            stage
            hostStage={{ taskId: "t-r52", epoch: 1, slide: slide2Rev5, slides: [slide1Rev4, slide2Rev5, slide3Failed] }}
            demoStartedAt={null}
          />
        </LocaleProvider>,
      );
      // BEFORE ACK: old Slide 2 rev 2 `<img>` MUST still be connected & active!
      expect(oldSlide2Img?.isConnected).toBe(true);
      expect(document.querySelector('[data-live-stage-static-cover="true"] img.shell-streamed-slide')).toBe(oldSlide2Img);

      // Slide 2 rev 5 enters `preparing` -> ACKs -> times out untouched -> old Slide 2 rev 2 `<img>` restored!
      await act(async () => {
        calls.at(-1)?.onDisplayChange?.({
          selectedSlideIndex: 1,
          blank: true,
          ackId: "d-r56-self-update-timeout",
          ackFrameId: "rev:5",
        });
      });
      await waitFor(() => expect(ackedIds).toContain("d-r56-self-update-timeout"));
      expect(oldSlide2Img?.isConnected).toBe(true);
      await act(async () => {
        calls.at(-1)?.onDisplayChange?.({ selectedSlideIndex: 0, blank: false });
        calls.at(-1)?.onCoverAckSettled?.("d-r56-self-update-timeout");
        calls.at(-1)?.onSlideFailure?.(1, "Cover ACK timed out", 5, {
          selectedSlideIndex: 0,
          selectedSlideBlank: false,
          untouched: true,
        });
      });
      await waitFor(() => {
        const cover = document.querySelector('[data-live-stage-static-cover="true"]');
        expect(cover?.getAttribute("data-live-stage-cover-slide")).toBe("1");
        expect(cover?.querySelector("img.shell-streamed-slide")).toBe(oldSlide2Img);
      });
    } finally {
      if (origDecodeR54) {
        Object.defineProperty(HTMLImageElement.prototype, "decode", origDecodeR54);
      } else {
        delete (HTMLImageElement.prototype as { decode?: unknown }).decode;
      }
    }

    // Slide 4 arrives and draws natively -> Slide 2's static overlay lifts immediately!
    rerender(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "t-r52", epoch: 1, slide: slide4, slides: [slide1, slide2, slide3Failed, slide4] }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    await act(async () => {
      calls.at(-1)?.onDisplayChange?.({ selectedSlideIndex: 3, blank: false });
      calls.at(-1)?.onSlideSuccess?.(3, 4);
    });
    expect(document.querySelector('[data-live-stage-static-cover="true"]')).toBeNull();
  });

  it("retains decoded v1 overlay when stale v2 selected arrives after v3 supersedes v2 and v3 fails decode (R57 P2-1)", async () => {
    const { createKitCanvas } = await import("../../canvas/createKitCanvas");
    const listeners: Array<(event: Record<string, unknown>) => void> = [];
    const acks: string[] = [];
    const draws = new Map<number, { id: string; resolve: (value: unknown) => void }>();
    let rejectDecodeForV3 = false;
    const origDecode = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "decode");
    Object.defineProperty(HTMLImageElement.prototype, "decode", {
      configurable: true,
      writable: true,
      value: vi.fn(function (this: HTMLImageElement) {
        if (rejectDecodeForV3 && decodeURIComponent(this.src).includes("V3")) {
          return Promise.reject(new Error("Simulated V3 decode failure"));
        }
        return Promise.resolve(undefined);
      }),
    });
    try {
      const editor = {
        openLiveStage: vi.fn(() => Promise.resolve({ fileId: "live", sessionId: "kit-r57", suite: "presentation" as const })),
        cancelLiveStageOpen: vi.fn().mockResolvedValue(undefined),
        open: vi.fn(),
        close: vi.fn().mockResolvedValue(undefined),
        discard: vi.fn().mockResolvedValue(undefined),
        saveCopy: vi.fn().mockResolvedValue(null),
        importDisk: vi.fn().mockResolvedValue(undefined),
        timeline: vi.fn().mockResolvedValue([]),
        importTimeline: vi.fn(),
        onEvent: vi.fn((cb: (event: Record<string, unknown>) => void) => {
          listeners.push(cb);
          return () => {
            const idx = listeners.indexOf(cb);
            if (idx >= 0) listeners.splice(idx, 1);
          };
        }),
        command: vi.fn((_sid: string, cmd: { method: string; drawId?: string; svg?: string }) => {
          if (cmd.method === "stage.ackCover") {
            if (cmd.drawId) acks.push(cmd.drawId);
            return Promise.resolve({ ok: true, result: { acked: true } });
          }
          if (cmd.method === "stage.drawSlide") {
            const ver = Number(cmd.svg?.match(/V(\d)/)?.[1] ?? "0");
            if (ver === 1) {
              return Promise.resolve({
                ok: false,
                error: {
                  code: "LIVE_STAGE_SLIDE_ERROR",
                  selectedSlideBlank: true,
                  staticPreviewFallback: true,
                  message: "filter.unsupported",
                },
              });
            }
            const gate = Promise.withResolvers<unknown>();
            draws.set(ver, { id: cmd.drawId ?? "", resolve: gate.resolve });
            return gate.promise;
          }
          return Promise.resolve({ ok: true, result: { status: "stopped" } });
        }),
      };
      const adapter = createKitCanvas({
        editor,
        connect: vi.fn(),
        activate: vi.fn(),
        onError: vi.fn(),
      });
      const emit = (ev: Record<string, unknown>) => {
        for (const cb of [...listeners]) cb({ sessionId: "kit-r57", ...ev });
      };
      const makeSlide = (rev: number) => ({
        type: "pptx.vibe_ops" as const,
        sessionId: "s-r57",
        taskId: "t-r57",
        epoch: 1,
        revision: rev,
        slideIndex: 0,
        phase: "ready" as const,
        svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text>V${rev}</text></svg>`,
      });
      const v1 = makeSlide(1);
      const v2 = makeSlide(2);
      const v3 = makeSlide(3);

      const { rerender } = render(
        <LocaleProvider initialLocale="en">
          <EditorCanvasHost
            file={null}
            visible
            adapter={adapter}
            fileless={false}
            stage
            hostStage={{ taskId: "t-r57", epoch: 1, slide: v1, slides: [v1] }}
            demoStartedAt={null}
          />
        </LocaleProvider>,
      );
      await waitFor(() => expect(listeners.length).toBeGreaterThan(0));
      await act(async () => {
        emit({ type: "state", dirty: false });
      });
      let v1Img: HTMLImageElement | null = null;
      await waitFor(() => {
        v1Img = document.querySelector('[data-live-stage-static-cover="true"] img.shell-streamed-slide');
        expect(v1Img).not.toBeNull();
        expect(decodeURIComponent(v1Img?.getAttribute("src") ?? "")).toContain("V1");
      });

      // v2 arrives -> prepares -> ACKs (v1 stays connected underneath).
      rerender(
        <LocaleProvider initialLocale="en">
          <EditorCanvasHost
            file={null}
            visible
            adapter={adapter}
            fileless={false}
            stage
            hostStage={{ taskId: "t-r57", epoch: 1, slide: v2, slides: [v2] }}
            demoStartedAt={null}
          />
        </LocaleProvider>,
      );
      await waitFor(() => expect(draws.has(2)).toBe(true));
      const draw2 = draws.get(2)!;
      await act(async () => {
        emit({ type: "stageProgress", drawId: draw2.id, slide: 1, phase: "preparing" });
      });
      await waitFor(() => expect(acks).toContain(draw2.id));
      expect(v1Img?.isConnected).toBe(true);

      // v3 arrives BEFORE v2's `selected`, and v3's decode will fail!
      rejectDecodeForV3 = true;
      rerender(
        <LocaleProvider initialLocale="en">
          <EditorCanvasHost
            file={null}
            visible
            adapter={adapter}
            fileless={false}
            stage
            hostStage={{ taskId: "t-r57", epoch: 1, slide: v3, slides: [v3] }}
            demoStartedAt={null}
          />
        </LocaleProvider>,
      );
      expect(v1Img?.isConnected).toBe(true);

      // Stale v2 `selected` arrives -> MUST NOT tear down decoded v1 cover!
      await act(async () => {
        emit({ type: "stageProgress", drawId: draw2.id, slide: 1, phase: "selected" });
      });
      expect(v1Img?.isConnected).toBe(true);

      // Stale v2 `firstChunk` + completion settles -> v1 remains visible while v3 prepares and fails decode!
      await act(async () => {
        emit({ type: "stageProgress", drawId: draw2.id, slide: 1, phase: "firstChunk" });
        draw2.resolve({ ok: true, result: { slide: 1, selectedSlide: 1, selectedSlideBlank: false, objects: 1 } });
      });
      await waitFor(() => expect(draws.has(3)).toBe(true));
      const draw3 = draws.get(3)!;
      await act(async () => {
        emit({ type: "stageProgress", drawId: draw3.id, slide: 1, phase: "preparing" });
      });
      expect(acks).not.toContain(draw3.id);
      await act(async () => {
        draw3.resolve({
          ok: false,
          error: {
            code: "LIVE_STAGE_SLIDE_ERROR",
            selectedSlide: 1,
            selectedSlideBlank: false,
            untouched: true,
            message: "ACK timeout",
          },
        });
      });
      await waitFor(() => {
        const cover = document.querySelector('[data-live-stage-static-cover="true"]');
        expect(cover).not.toBeNull();
        expect(cover?.querySelector("img.shell-streamed-slide")).toBe(v1Img);
        expect(v1Img?.isConnected).toBe(true);
      });
    } finally {
      if (origDecode) {
        Object.defineProperty(HTMLImageElement.prototype, "decode", origDecode);
      } else {
        delete (HTMLImageElement.prototype as { decode?: unknown }).decode;
      }
    }
  });

  it("keeps intact native v1 uncovered when same-slide v2 fails static decode and ACK times out untouched (R58 P2)", async () => {
    const { createKitCanvas } = await import("../../canvas/createKitCanvas");
    const listeners: Array<(event: Record<string, unknown>) => void> = [];
    const acks: string[] = [];
    const draws = new Map<number, { id: string; resolve: (value: unknown) => void }>();
    const origDecode = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "decode");
    Object.defineProperty(HTMLImageElement.prototype, "decode", {
      configurable: true,
      writable: true,
      value: vi.fn(function (this: HTMLImageElement) {
        if (decodeURIComponent(this.src).includes("Broken V2")) {
          return Promise.reject(new Error("Simulated V2 decode failure"));
        }
        return Promise.resolve(undefined);
      }),
    });
    try {
      const editor = {
        openLiveStage: vi.fn(() => Promise.resolve({ fileId: "live", sessionId: "kit-r58", suite: "presentation" as const })),
        cancelLiveStageOpen: vi.fn().mockResolvedValue(undefined),
        open: vi.fn(),
        close: vi.fn().mockResolvedValue(undefined),
        discard: vi.fn().mockResolvedValue(undefined),
        saveCopy: vi.fn().mockResolvedValue(null),
        importDisk: vi.fn().mockResolvedValue(undefined),
        timeline: vi.fn().mockResolvedValue([]),
        importTimeline: vi.fn(),
        onEvent: vi.fn((cb: (event: Record<string, unknown>) => void) => {
          listeners.push(cb);
          return () => {
            const idx = listeners.indexOf(cb);
            if (idx >= 0) listeners.splice(idx, 1);
          };
        }),
        command: vi.fn((_sid: string, cmd: { method: string; drawId?: string; svg?: string }) => {
          if (cmd.method === "stage.ackCover") {
            if (cmd.drawId) acks.push(cmd.drawId);
            return Promise.resolve({ ok: true, result: { acked: true } });
          }
          if (cmd.method === "stage.drawSlide") {
            const ver = cmd.svg?.includes("Broken V2") ? 2 : 1;
            const gate = Promise.withResolvers<unknown>();
            draws.set(ver, { id: cmd.drawId ?? "", resolve: gate.resolve });
            return gate.promise;
          }
          return Promise.resolve({ ok: true, result: { status: "stopped" } });
        }),
      };
      const adapter = createKitCanvas({
        editor,
        connect: vi.fn(),
        activate: vi.fn(),
        onError: vi.fn(),
      });
      const emit = (ev: Record<string, unknown>) => {
        for (const cb of [...listeners]) cb({ sessionId: "kit-r58", ...ev });
      };
      const v1 = {
        type: "pptx.vibe_ops" as const,
        sessionId: "s-r58",
        taskId: "t-r58",
        epoch: 1,
        revision: 1,
        slideIndex: 0,
        phase: "ready" as const,
        svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text>Healthy Native V1</text></svg>',
      };
      const v2 = {
        type: "pptx.vibe_ops" as const,
        sessionId: "s-r58",
        taskId: "t-r58",
        epoch: 1,
        revision: 2,
        slideIndex: 0,
        phase: "ready" as const,
        svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text>Broken V2</text></svg>',
      };

      const { rerender } = render(
        <LocaleProvider initialLocale="en">
          <EditorCanvasHost
            file={null}
            visible
            adapter={adapter}
            fileless={false}
            stage
            hostStage={{ taskId: "t-r58", epoch: 1, slide: v1, slides: [v1] }}
            demoStartedAt={null}
          />
        </LocaleProvider>,
      );
      await waitFor(() => expect(listeners.length).toBeGreaterThan(0));
      await act(async () => {
        emit({ type: "state", dirty: false });
      });
      await waitFor(() => expect(draws.has(1)).toBe(true));
      const draw1 = draws.get(1)!;
      await act(async () => {
        emit({ type: "stageProgress", drawId: draw1.id, slide: 1, phase: "firstChunk" });
        draw1.resolve({ ok: true, result: { slide: 1, selectedSlide: 1, selectedSlideBlank: false, objects: 2 } });
      });
      await waitFor(() => {
        expect(document.querySelector('[data-live-stage-task="t-r58"]')?.getAttribute("data-drawn-slides")).toBe("1");
        expect(document.querySelector('[data-live-stage-static-cover="true"]')).toBeNull();
      });

      // Same-slide v2 arrives whose static image fails decode -> healthy native v1 MUST NOT be obscured
      // by a decode error box, and after ACK timeout (`untouched: true`) no cover remains over native v1!
      rerender(
        <LocaleProvider initialLocale="en">
          <EditorCanvasHost
            file={null}
            visible
            adapter={adapter}
            fileless={false}
            stage
            hostStage={{ taskId: "t-r58", epoch: 1, slide: v2, slides: [v2] }}
            demoStartedAt={null}
          />
        </LocaleProvider>,
      );
      await waitFor(() => expect(draws.has(2)).toBe(true));
      const draw2 = draws.get(2)!;
      await act(async () => {
        emit({ type: "stageProgress", drawId: draw2.id, slide: 1, phase: "preparing" });
      });
      expect(acks).not.toContain(draw2.id);
      await act(async () => {
        draw2.resolve({
          ok: false,
          error: {
            code: "LIVE_STAGE_SLIDE_ERROR",
            selectedSlide: 1,
            selectedSlideBlank: false,
            untouched: true,
            message: "Static cover was not acknowledged (timeout)",
          },
        });
      });
      await waitFor(() => {
        expect(document.querySelector('[data-live-stage-static-cover="true"]')).toBeNull();
        expect(document.querySelector('[data-testid="shell-live-deck-warning"]')?.textContent).toContain("Static cover was not acknowledged");
      });
    } finally {
      if (origDecode) {
        Object.defineProperty(HTMLImageElement.prototype, "decode", origDecode);
      } else {
        delete (HTMLImageElement.prototype as { decode?: unknown }).decode;
      }
    }
  });

  it("waits for decode and keeps intact native slide uncovered when compiler-unsupported staticPreviewFallback fails decode (R59 P2)", async () => {
    const { createKitCanvas } = await import("../../canvas/createKitCanvas");
    const listeners: Array<(event: Record<string, unknown>) => void> = [];
    const decodeGate = Promise.withResolvers<void>();
    const slide2DecodeGate = Promise.withResolvers<void>();
    const origDecode = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "decode");
    Object.defineProperty(HTMLImageElement.prototype, "decode", {
      configurable: true,
      writable: true,
      value: vi.fn(function (this: HTMLImageElement) {
        const decoded = decodeURIComponent(this.src);
        if (decoded.includes("Unsupported Same-Slide V2")) {
          return decodeGate.promise;
        }
        if (decoded.includes("Unsupported Slide 2")) {
          return slide2DecodeGate.promise;
        }
        return Promise.resolve(undefined);
      }),
    });
    try {
      const editor = {
        openLiveStage: vi.fn(() => Promise.resolve({ fileId: "live", sessionId: "kit-r59", suite: "presentation" as const })),
        cancelLiveStageOpen: vi.fn().mockResolvedValue(undefined),
        open: vi.fn(),
        close: vi.fn().mockResolvedValue(undefined),
        discard: vi.fn().mockResolvedValue(undefined),
        saveCopy: vi.fn().mockResolvedValue(null),
        importDisk: vi.fn().mockResolvedValue(undefined),
        timeline: vi.fn().mockResolvedValue([]),
        importTimeline: vi.fn(),
        onEvent: vi.fn((cb: (event: Record<string, unknown>) => void) => {
          listeners.push(cb);
          return () => {
            const idx = listeners.indexOf(cb);
            if (idx >= 0) listeners.splice(idx, 1);
          };
        }),
        command: vi.fn((_sid: string, cmd: { method: string; slide?: number; svg?: string }) => {
          if (cmd.method === "stage.drawSlide") {
            if (cmd.svg?.includes("Healthy Native V1")) {
              return Promise.resolve({ ok: true, result: { slide: 1, selectedSlide: 1, selectedSlideBlank: false, objects: 2 } });
            }
            return Promise.resolve({
              ok: false,
              error: {
                code: "LIVE_STAGE_SLIDE_ERROR",
                selectedSlide: 1,
                selectedSlideBlank: false,
                untouched: true,
                staticPreviewFallback: true,
                message: "SVG slide cannot be compiled: filter.unsupported",
              },
            });
          }
          return Promise.resolve({ ok: true, result: { status: "stopped" } });
        }),
      };
      const adapter = createKitCanvas({
        editor,
        connect: vi.fn(),
        activate: vi.fn(),
        onError: vi.fn(),
      });
      const emit = (ev: Record<string, unknown>) => {
        for (const cb of [...listeners]) cb({ sessionId: "kit-r59", ...ev });
      };
      const v1 = {
        type: "pptx.vibe_ops" as const,
        sessionId: "s-r59",
        taskId: "t-r59",
        epoch: 1,
        revision: 1,
        slideIndex: 0,
        phase: "ready" as const,
        svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text>Healthy Native V1</text></svg>',
      };
      const v2Unsupported = {
        type: "pptx.vibe_ops" as const,
        sessionId: "s-r59",
        taskId: "t-r59",
        epoch: 1,
        revision: 2,
        slideIndex: 0,
        phase: "ready" as const,
        svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text>Unsupported Same-Slide V2</text></svg>',
      };
      const slide2Unsupported = {
        type: "pptx.vibe_ops" as const,
        sessionId: "s-r59",
        taskId: "t-r59",
        epoch: 1,
        revision: 3,
        slideIndex: 1,
        phase: "ready" as const,
        svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text>Unsupported Slide 2</text></svg>',
      };

      const { rerender } = render(
        <LocaleProvider initialLocale="en">
          <EditorCanvasHost
            file={null}
            visible
            adapter={adapter}
            fileless={false}
            stage
            hostStage={{ taskId: "t-r59", epoch: 1, slide: v1, slides: [v1] }}
            demoStartedAt={null}
          />
        </LocaleProvider>,
      );
      await waitFor(() => expect(listeners.length).toBeGreaterThan(0));
      await act(async () => {
        emit({ type: "state", dirty: false });
      });
      await waitFor(() => {
        expect(document.querySelector('[data-live-stage-task="t-r59"]')?.getAttribute("data-drawn-slides")).toBe("1");
        expect(document.querySelector('[data-live-stage-static-cover="true"]')).toBeNull();
      });

      // 1. Same-slide v2 fails compiler with `staticPreviewFallback: true` + `untouched: true`:
      // while static `<img>` is still decoding, the cover MUST stay hidden (`opacity: 0`) so native v1 stays visible!
      rerender(
        <LocaleProvider initialLocale="en">
          <EditorCanvasHost
            file={null}
            visible
            adapter={adapter}
            fileless={false}
            stage
            hostStage={{ taskId: "t-r59", epoch: 1, slide: v2Unsupported, slides: [v2Unsupported] }}
            demoStartedAt={null}
          />
        </LocaleProvider>,
      );
      await waitFor(() => {
        const pendingCover = document.querySelector<HTMLElement>('[data-live-stage-static-cover="true"]');
        expect(pendingCover).not.toBeNull();
        expect(pendingCover?.querySelector("img.shell-streamed-slide")).not.toBeNull();
        expect(pendingCover?.style.opacity).toBe("0");
        expect(pendingCover?.getAttribute("data-live-stage-cover-ready")).toBe("false");
        expect(document.querySelector('[data-testid="shell-live-deck-warning"]')?.textContent).toContain("filter.unsupported");
      });

      // Once v2 static decode rejects -> cover MUST unmount completely, keeping intact native v1 uncovered!
      await act(async () => {
        decodeGate.reject(new Error("Simulated V2 static decode failure"));
      });
      await waitFor(() => {
        expect(document.querySelector('[data-live-stage-static-cover="true"]')).toBeNull();
        expect(document.querySelector('[data-testid="shell-live-deck-warning"]')?.textContent).toContain("filter.unsupported");
      });

      // 2. Next slide (Slide 2) also fails compiler with `staticPreviewFallback: true` + `untouched: true`:
      // while Slide 2 is decoding it MUST stay at `opacity: 0`, and once decode fails it MUST unmount cleanly!
      rerender(
        <LocaleProvider initialLocale="en">
          <EditorCanvasHost
            file={null}
            visible
            adapter={adapter}
            fileless={false}
            stage
            hostStage={{ taskId: "t-r59", epoch: 1, slide: slide2Unsupported, slides: [v1, slide2Unsupported] }}
            demoStartedAt={null}
          />
        </LocaleProvider>,
      );
      await waitFor(() => {
        const pendingS2 = document.querySelector<HTMLElement>('[data-live-stage-static-cover="true"]');
        expect(pendingS2).not.toBeNull();
        expect(pendingS2?.querySelector("img.shell-streamed-slide")).not.toBeNull();
        expect(pendingS2?.getAttribute("data-live-stage-cover-slide")).toBe("1");
        expect(pendingS2?.style.opacity).toBe("0");
        expect(pendingS2?.getAttribute("data-live-stage-cover-ready")).toBe("false");
      });
      await act(async () => {
        slide2DecodeGate.reject(new Error("Simulated Slide 2 static decode failure"));
      });
      await waitFor(() => {
        expect(document.querySelector('[data-live-stage-static-cover="true"]')).toBeNull();
        expect(document.querySelector('[data-testid="shell-live-deck-warning"]')?.textContent).toContain("Slide 2");
        expect(document.querySelector('[data-testid="shell-live-deck-warning"]')?.textContent).toContain("filter.unsupported");
      });
    } finally {
      if (origDecode) {
        Object.defineProperty(HTMLImageElement.prototype, "decode", origDecode);
      } else {
        delete (HTMLImageElement.prototype as { decode?: unknown }).decode;
      }
    }
  });

  it("keeps intact native Slide 1 uncovered after clearing evicted Slide 2 and preserves prior decoded static fallback when next unsupported slide fails decode (R60 P2)", async () => {
    const { createKitCanvas } = await import("../../canvas/createKitCanvas");
    const origDecode = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "decode");
    const s2BadDecodeGate = Promise.withResolvers<void>();
    Object.defineProperty(HTMLImageElement.prototype, "decode", {
      configurable: true,
      writable: true,
      value: vi.fn(function (this: HTMLImageElement) {
        const decoded = decodeURIComponent(this.src);
        if (decoded.includes("Broken S1 V2")) {
          return Promise.reject(new Error("Simulated S1 V2 decode failure"));
        }
        if (decoded.includes("Broken Unsupported S2")) {
          return s2BadDecodeGate.promise;
        }
        return Promise.resolve(undefined);
      }),
    });
    try {
      // --- Part 1 (R60 P2-1): clearing evicted Slide 2 must NOT re-expose failed Slide 1 v2 cover over intact native Slide 1 v1 ---
      const listeners1: Array<(event: Record<string, unknown>) => void> = [];
      let clearCalls = 0;
      const editor1 = {
        openLiveStage: vi.fn(() => Promise.resolve({ fileId: "live", sessionId: "kit-r60-p1", suite: "presentation" as const })),
        cancelLiveStageOpen: vi.fn().mockResolvedValue(undefined),
        open: vi.fn(),
        close: vi.fn().mockResolvedValue(undefined),
        discard: vi.fn().mockResolvedValue(undefined),
        saveCopy: vi.fn().mockResolvedValue(null),
        importDisk: vi.fn().mockResolvedValue(undefined),
        timeline: vi.fn().mockResolvedValue([]),
        importTimeline: vi.fn(),
        onEvent: vi.fn((cb: (event: Record<string, unknown>) => void) => {
          listeners1.push(cb);
          return () => {
            const idx = listeners1.indexOf(cb);
            if (idx >= 0) listeners1.splice(idx, 1);
          };
        }),
        command: vi.fn((_sid: string, cmd: { method: string; slide?: number; svg?: string }) => {
          if (cmd.method === "stage.drawSlide") {
            if (cmd.svg?.includes("Broken S1 V2")) {
              return Promise.resolve({
                ok: false,
                error: {
                  code: "LIVE_STAGE_SLIDE_ERROR",
                  selectedSlide: 1,
                  selectedSlideBlank: false,
                  untouched: true,
                  staticPreviewFallback: true,
                  message: "SVG slide cannot be compiled: filter.unsupported",
                },
              });
            }
            return Promise.resolve({ ok: true, result: { slide: cmd.slide ?? 1, selectedSlide: cmd.slide ?? 1, selectedSlideBlank: false, objects: 2 } });
          }
          if (cmd.method === "stage.clearSlide") {
            clearCalls += 1;
            // Real clearSlide receipt does NOT carry `untouched: true`, yet Kit falls back to intact physical Slide 1 v1!
            return Promise.resolve({
              ok: true,
              result: { slide: cmd.slide ?? 2, objects: 0, cleared: true, selectedSlide: 1, selectedSlideBlank: false },
            });
          }
          return Promise.resolve({ ok: true, result: { status: "stopped" } });
        }),
      };
      const adapter1 = createKitCanvas({ editor: editor1, connect: vi.fn(), activate: vi.fn(), onError: vi.fn() });
      const mk1 = (slideIndex: number, revision: number, label: string) => ({
        type: "pptx.vibe_ops" as const,
        sessionId: "s-r60-1",
        taskId: "t-r60-1",
        epoch: 1,
        revision,
        slideIndex,
        phase: "ready" as const,
        svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text>${label}</text></svg>`,
      });
      const s1v1 = mk1(0, 1, "Native S1 V1");
      const s1v2Bad = mk1(0, 2, "Broken S1 V2");
      const s2Ok = mk1(1, 3, "Native S2");

      const view1 = render(
        <LocaleProvider initialLocale="en">
          <EditorCanvasHost file={null} visible adapter={adapter1} fileless={false} stage hostStage={{ taskId: "t-r60-1", epoch: 1, slide: s1v1, slides: [s1v1] }} demoStartedAt={null} />
        </LocaleProvider>,
      );
      await waitFor(() => expect(listeners1.length).toBeGreaterThan(0));
      await act(async () => {
        for (const cb of [...listeners1]) cb({ sessionId: "kit-r60-p1", type: "state", dirty: false });
      });
      await waitFor(() => expect(document.querySelector('[data-live-stage-task="t-r60-1"]')?.getAttribute("data-drawn-slides")).toBe("1"));

      // Slide 1 v2 fails compile + decode; Slide 2 draws natively.
      view1.rerender(
        <LocaleProvider initialLocale="en">
          <EditorCanvasHost file={null} visible adapter={adapter1} fileless={false} stage hostStage={{ taskId: "t-r60-1", epoch: 1, slide: s2Ok, slides: [s1v2Bad, s2Ok] }} demoStartedAt={null} />
        </LocaleProvider>,
      );
      await waitFor(() => expect(document.querySelector('[data-live-stage-task="t-r60-1"]')?.getAttribute("data-drawn-slides")).toBe("1"));

      // Evict Slide 2 -> Kit clears Slide 2 and falls back to intact physical Slide 1 v1 (NO `untouched` on receipt!) ->
      // failed Slide 1 v2 cover MUST NOT reappear over intact native Slide 1 v1!
      view1.rerender(
        <LocaleProvider initialLocale="en">
          <EditorCanvasHost file={null} visible adapter={adapter1} fileless={false} stage hostStage={{ taskId: "t-r60-1", epoch: 1, slide: s1v2Bad, slides: [s1v2Bad] }} demoStartedAt={null} />
        </LocaleProvider>,
      );
      await waitFor(() => expect(clearCalls).toBe(1));
      await act(async () => {});
      expect(document.querySelector('[data-live-stage-static-cover="true"]')).toBeNull();
      expect(document.querySelector('[data-testid="shell-live-deck-warning"]')?.textContent).toContain("filter.unsupported");
      view1.unmount();

      // --- Part 2 (R60 P2-2): on a blank Kit deck, decoding failure of next unsupported Slide 2 must preserve prior decoded Slide 1 static overlay ---
      const listeners2: Array<(event: Record<string, unknown>) => void> = [];
      const editor2 = {
        openLiveStage: vi.fn(() => Promise.resolve({ fileId: "live", sessionId: "kit-r60-p2", suite: "presentation" as const })),
        cancelLiveStageOpen: vi.fn().mockResolvedValue(undefined),
        open: vi.fn(),
        close: vi.fn().mockResolvedValue(undefined),
        discard: vi.fn().mockResolvedValue(undefined),
        saveCopy: vi.fn().mockResolvedValue(null),
        importDisk: vi.fn().mockResolvedValue(undefined),
        timeline: vi.fn().mockResolvedValue([]),
        importTimeline: vi.fn(),
        onEvent: vi.fn((cb: (event: Record<string, unknown>) => void) => {
          listeners2.push(cb);
          return () => {
            const idx = listeners2.indexOf(cb);
            if (idx >= 0) listeners2.splice(idx, 1);
          };
        }),
        command: vi.fn((_sid: string, cmd: { method: string }) => {
          if (cmd.method === "stage.drawSlide") {
            return Promise.resolve({
              ok: false,
              error: {
                code: "LIVE_STAGE_SLIDE_ERROR",
                selectedSlideBlank: true,
                untouched: true,
                staticPreviewFallback: true,
                message: "SVG slide cannot be compiled: filter.unsupported",
              },
            });
          }
          return Promise.resolve({ ok: true, result: { status: "stopped" } });
        }),
      };
      const adapter2 = createKitCanvas({ editor: editor2, connect: vi.fn(), activate: vi.fn(), onError: vi.fn() });
      const s1StaticOk = {
        type: "pptx.vibe_ops" as const,
        sessionId: "s-r60-2",
        taskId: "t-r60-2",
        epoch: 1,
        revision: 1,
        slideIndex: 0,
        phase: "ready" as const,
        svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text>Good Static S1</text></svg>',
      };
      const s2StaticBad = {
        type: "pptx.vibe_ops" as const,
        sessionId: "s-r60-2",
        taskId: "t-r60-2",
        epoch: 1,
        revision: 2,
        slideIndex: 1,
        phase: "ready" as const,
        svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text>Broken Unsupported S2</text></svg>',
      };

      const view2 = render(
        <LocaleProvider initialLocale="en">
          <EditorCanvasHost file={null} visible adapter={adapter2} fileless={false} stage hostStage={{ taskId: "t-r60-2", epoch: 1, slide: s1StaticOk, slides: [s1StaticOk] }} demoStartedAt={null} />
        </LocaleProvider>,
      );
      await waitFor(() => expect(listeners2.length).toBeGreaterThan(0));
      await act(async () => {
        for (const cb of [...listeners2]) cb({ sessionId: "kit-r60-p2", type: "state", dirty: false });
      });
      let s1Img: HTMLImageElement | null = null;
      await waitFor(() => {
        const cover = document.querySelector<HTMLElement>('[data-live-stage-static-cover="true"]');
        expect(cover?.style.opacity).toBe("1");
        s1Img = cover?.querySelector("img.shell-streamed-slide") ?? null;
        expect(s1Img).not.toBeNull();
        expect(decodeURIComponent(s1Img?.getAttribute("src") ?? "")).toContain("Good Static S1");
      });

      // Slide 2 arrives, fails compiler with `staticPreviewFallback: true`, and starts decoding ->
      // Slide 1's decoded `<img>` MUST stay connected and visible while Slide 2 prepares in the hidden layer!
      view2.rerender(
        <LocaleProvider initialLocale="en">
          <EditorCanvasHost file={null} visible adapter={adapter2} fileless={false} stage hostStage={{ taskId: "t-r60-2", epoch: 1, slide: s2StaticBad, slides: [s1StaticOk, s2StaticBad] }} demoStartedAt={null} />
        </LocaleProvider>,
      );
      await waitFor(() => {
        const prepare = document.querySelector<HTMLElement>('[data-live-stage-prepare-cover="true"]');
        expect(prepare).not.toBeNull();
        expect(prepare?.querySelector("img.shell-streamed-slide")).not.toBeNull();
        expect(prepare?.getAttribute("data-live-stage-cover-slide")).toBe("1");
        expect(prepare?.style.opacity).toBe("0");
      });
      expect(s1Img?.isConnected).toBe(true);

      // Slide 2 decode fails -> hidden prepare layer unmounts, while Slide 1's exact `<img>` stays mounted & visible!
      await act(async () => {
        s2BadDecodeGate.reject(new Error("Simulated Slide 2 static decode failure"));
      });
      await waitFor(() => {
        expect(document.querySelector('[data-live-stage-prepare-cover="true"]')).toBeNull();
        const cover = document.querySelector<HTMLElement>('[data-live-stage-static-cover="true"]');
        expect(cover?.style.opacity).toBe("1");
        expect(cover?.getAttribute("data-live-stage-cover-slide")).toBe("0");
        expect(cover?.querySelector("img.shell-streamed-slide")).toBe(s1Img);
        expect(s1Img?.isConnected).toBe(true);
      });
      view2.unmount();

      // --- Part 3 (R61 P2-1): late-decoding superseded v2 pendingStaticSlideOverlay MUST NOT overwrite newer displayed v3 ---
      const v2LateDecodeGate = Promise.withResolvers<void>();
      Object.defineProperty(HTMLImageElement.prototype, "decode", {
        configurable: true,
        writable: true,
        value: vi.fn(function (this: HTMLImageElement) {
          const decoded = decodeURIComponent(this.src);
          if (decoded.includes("Slow Stale V2")) {
            return v2LateDecodeGate.promise;
          }
          return Promise.resolve(undefined);
        }),
      });
      const calls3: Array<CanvasLivePresentationStage | null> = [];
      const adapter3: CanvasAdapter = {
        mount: async () => {},
        show: () => {},
        hide: () => {},
        unmount: () => {},
        supportsLiveStage: true,
        showLiveStage: props => { calls3.push(props); },
      };
      const v2Slow = {
        type: "pptx.vibe_ops" as const,
        sessionId: "s-r61",
        taskId: "t-r61",
        epoch: 1,
        revision: 2,
        slideIndex: 0,
        phase: "ready" as const,
        svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text>Slow Stale V2</text></svg>',
      };
      const v3New = {
        type: "pptx.vibe_ops" as const,
        sessionId: "s-r61",
        taskId: "t-r61",
        epoch: 1,
        revision: 3,
        slideIndex: 0,
        phase: "ready" as const,
        svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text>Fresh Displayed V3</text></svg>',
      };
      const view3 = render(
        <LocaleProvider initialLocale="en">
          <EditorCanvasHost file={null} visible adapter={adapter3} fileless={false} stage hostStage={{ taskId: "t-r61", epoch: 1, slide: v2Slow, slides: [v2Slow] }} demoStartedAt={null} />
        </LocaleProvider>,
      );
      await act(async () => {
        calls3.at(-1)?.onDisplayChange?.({ selectedSlideIndex: 0, blank: false });
        calls3.at(-1)?.onSlideFailure?.(0, "SVG slide cannot be compiled: filter.unsupported", 2, {
          selectedSlideIndex: 0,
          selectedSlideBlank: false,
          untouched: true,
          staticPreviewFallback: true,
        });
      });
      await waitFor(() => {
        const pendingV2 = document.querySelector<HTMLElement>('[data-live-stage-static-cover="true"]');
        expect(pendingV2?.querySelector("img.shell-streamed-slide")).not.toBeNull();
        expect(pendingV2?.style.opacity).toBe("0");
      });

      // v3 arrives and displays before v2 finishes decoding; then v2's decode resolves late ->
      // v2 MUST NOT promote or regress the canvas back from v3!
      view3.rerender(
        <LocaleProvider initialLocale="en">
          <EditorCanvasHost file={null} visible adapter={adapter3} fileless={false} stage hostStage={{ taskId: "t-r61", epoch: 1, slide: v3New, slides: [v3New] }} demoStartedAt={null} />
        </LocaleProvider>,
      );
      await act(async () => {
        calls3.at(-1)?.onDisplayChange?.({ selectedSlideIndex: 0, blank: true });
      });
      await waitFor(() => {
        const coverV3 = document.querySelector<HTMLElement>('[data-live-stage-static-cover="true"]');
        expect(coverV3?.style.opacity).toBe("1");
        expect(decodeURIComponent(coverV3?.querySelector("img.shell-streamed-slide")?.getAttribute("src") ?? "")).toContain("Fresh Displayed V3");
      });
      await act(async () => {
        v2LateDecodeGate.resolve();
      });
      await act(async () => {});
      const coverAfterLateV2 = document.querySelector<HTMLElement>('[data-live-stage-static-cover="true"]');
      expect(coverAfterLateV2?.style.opacity).toBe("1");
      expect(decodeURIComponent(coverAfterLateV2?.querySelector("img.shell-streamed-slide")?.getAttribute("src") ?? "")).toContain("Fresh Displayed V3");
    } finally {
      if (origDecode) {
        Object.defineProperty(HTMLImageElement.prototype, "decode", origDecode);
      } else {
        delete (HTMLImageElement.prototype as { decode?: unknown }).decode;
      }
    }
  });

  it("automatically retries native slide draw once a slow cover decode resolves after Main cover-ACK timeout (R71 P2-4)", async () => {
    const { createKitCanvas } = await import("../../canvas/createKitCanvas");
    const listeners: Array<(event: Record<string, unknown>) => void> = [];
    const slowDecodeGate = Promise.withResolvers<void>();
    const origDecode = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "decode");
    Object.defineProperty(HTMLImageElement.prototype, "decode", {
      configurable: true,
      writable: true,
      value: vi.fn(function (this: HTMLImageElement) {
        const decoded = decodeURIComponent(this.src);
        if (decoded.includes("Slow Cover V2")) {
          return slowDecodeGate.promise;
        }
        return Promise.resolve();
      }),
    });
    const emit = (event: Record<string, unknown>) => {
      for (const listener of [...listeners]) listener({ sessionId: "live-r71", ...event });
    };
    const drawCalls: Array<{ id: string; resolve: (value: unknown) => void }> = [];
    const acks: string[] = [];
    const adapter = createKitCanvas({
      editor: {
        open: vi.fn(),
        openPreview: vi.fn(),
        openLiveStage: vi.fn(async () => ({ sessionId: "live-r71", suite: "presentation", mode: "edit", toolbar: "compact" })),
        close: vi.fn(async () => {}),
        command: vi.fn(async (_sid, cmd: { method: string; drawId?: string }) => {
          if (cmd.method === "stage.drawSlide") {
            return await new Promise(resolve => {
              drawCalls.push({ id: cmd.drawId ?? "", resolve });
            });
          }
          if (cmd.method === "stage.ackCover" && cmd.drawId) {
            acks.push(cmd.drawId);
          }
          return { ok: true };
        }),
        onEvent: (listener: (event: Record<string, unknown>) => void) => {
          listeners.push(listener);
          return () => {
            const idx = listeners.indexOf(listener);
            if (idx >= 0) listeners.splice(idx, 1);
          };
        },
        readDrawingAsset: vi.fn(),
      } as never,
      images: { read: vi.fn(), write: vi.fn() } as never,
      connect: vi.fn(),
      activate: vi.fn(),
      onError: vi.fn(),
    });
    const v1 = {
      type: "pptx.vibe_ops" as const,
      sessionId: "s-r71",
      taskId: "t-r71",
      epoch: 1,
      revision: 1,
      slideIndex: 0,
      phase: "ready" as const,
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text>Native V1</text></svg>',
    };
    const v2 = {
      ...v1,
      revision: 2,
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text>Slow Cover V2</text></svg>',
    };

    try {
      const { rerender } = render(
        <LocaleProvider initialLocale="en">
          <EditorCanvasHost
            file={null}
            visible
            adapter={adapter}
            fileless={false}
            stage
            hostStage={{ taskId: "t-r71", epoch: 1, slide: v1, slides: [v1] }}
            demoStartedAt={null}
          />
        </LocaleProvider>,
      );
      await waitFor(() => expect(listeners.length).toBeGreaterThan(0));
      await act(async () => {
        emit({ type: "state", dirty: false });
      });
      await waitFor(() => expect(drawCalls.length).toBe(1));
      await act(async () => {
        emit({ type: "stageProgress", drawId: drawCalls[0].id, slide: 1, phase: "firstChunk" });
        drawCalls[0].resolve({ ok: true, result: { slide: 1, selectedSlide: 1, selectedSlideBlank: false, objects: 2 } });
      });
      await waitFor(() => {
        expect(document.querySelector('[data-live-stage-task="t-r71"]')?.getAttribute("data-drawn-slides")).toBe("1");
      });

      // v2 starts drawing; Main sends `preparing` and times out before slow decode finishes.
      rerender(
        <LocaleProvider initialLocale="en">
          <EditorCanvasHost
            file={null}
            visible
            adapter={adapter}
            fileless={false}
            stage
            hostStage={{ taskId: "t-r71", epoch: 1, slide: v2, slides: [v2] }}
            demoStartedAt={null}
          />
        </LocaleProvider>,
      );
      await waitFor(() => expect(drawCalls.length).toBe(2));
      const timedOutDraw = drawCalls[1];
      await act(async () => {
        emit({ type: "stageProgress", drawId: timedOutDraw.id, slide: 1, phase: "preparing" });
      });
      await waitFor(() => {
        expect(document.querySelector('[data-live-stage-cover-ready="false"] img.shell-streamed-slide')).not.toBeNull();
      });
      expect(acks).not.toContain(timedOutDraw.id);
      await act(async () => {
        timedOutDraw.resolve({
          ok: false,
          error: {
            code: "LIVE_STAGE_SLIDE_ERROR",
            selectedSlide: 1,
            selectedSlideBlank: false,
            untouched: true,
            coverAckTimeout: true,
            message: "Static cover was not acknowledged (timeout)",
          },
        });
      });
      // Healthy native v1 stays unobscured (cover opacity 0 / ready=false) while v2 continues decoding invisibly.
      await waitFor(() => {
        const cover = document.querySelector<HTMLElement>('[data-live-stage-static-cover="true"]');
        expect(cover?.style.opacity).toBe("0");
        expect(cover?.getAttribute("data-live-stage-cover-ready")).toBe("false");
      });

      // Once slow decode resolves, EditorCanvasHost automatically retries v2 natively!
      await act(async () => {
        slowDecodeGate.resolve();
      });
      await waitFor(() => expect(drawCalls.length).toBe(3));
      const retriedDraw = drawCalls[2];
      await act(async () => {
        emit({ type: "stageProgress", drawId: retriedDraw.id, slide: 1, phase: "preparing" });
      });
      // Cover is already decoded -> stage.ackCover fires immediately!
      await waitFor(() => expect(acks).toContain(retriedDraw.id));
      await act(async () => {
        emit({ type: "stageProgress", drawId: retriedDraw.id, slide: 1, phase: "firstChunk" });
        retriedDraw.resolve({ ok: true, result: { slide: 1, selectedSlide: 1, selectedSlideBlank: false, objects: 3 } });
      });
      await waitFor(() => {
        expect(document.querySelector('[data-live-stage-task="t-r71"]')?.getAttribute("data-drawn-slides")).toBe("1");
        const warning = document.querySelector<HTMLElement>('[data-testid="shell-live-deck-warning"]');
        expect(warning?.hidden).toBe(true);
        expect(warning?.textContent).toBe("");
      });
    } finally {
      if (origDecode) {
        Object.defineProperty(HTMLImageElement.prototype, "decode", origDecode);
      } else {
        delete (HTMLImageElement.prototype as { decode?: unknown }).decode;
      }
    }
  });

  it("tracks consecutive slow-decoding cover timeouts per slide so Slide 3 does not overwrite Slide 2's automatic retry (R72 P2-1)", async () => {
    const slide2DecodeGate = Promise.withResolvers<void>();
    const slide3DecodeGate = Promise.withResolvers<void>();
    const origDecode = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "decode");
    Object.defineProperty(HTMLImageElement.prototype, "decode", {
      configurable: true,
      writable: true,
      value: vi.fn(function (this: HTMLImageElement) {
        const decoded = decodeURIComponent(this.src);
        if (decoded.includes("Slow Slide 2")) return slide2DecodeGate.promise;
        if (decoded.includes("Slow Slide 3")) return slide3DecodeGate.promise;
        return Promise.resolve();
      }),
    });
    const calls: CanvasLivePresentationStage[] = [];
    const retried: Array<{ slideIndex: number; frameId?: string }> = [];
    const adapter: CanvasAdapter = {
      supportsLiveStage: true,
      mount: vi.fn(),
      show: vi.fn(),
      hide: vi.fn(),
      unmount: vi.fn(),
      showLiveStage: vi.fn(stage => {
        if (stage) calls.push(stage);
      }),
      retryLiveStageSlide: vi.fn((slideIndex, frameId) => {
        retried.push({ slideIndex, frameId });
      }),
    };
    const s1 = {
      type: "pptx.vibe_ops" as const,
      sessionId: "s-r72",
      taskId: "t-r72",
      epoch: 1,
      revision: 1,
      slideIndex: 0,
      phase: "ready" as const,
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text>Native Slide 1</text></svg>',
    };
    const s2 = {
      ...s1,
      slideIndex: 1,
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text>Slow Slide 2</text></svg>',
    };
    const s3 = {
      ...s1,
      slideIndex: 2,
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text>Slow Slide 3</text></svg>',
    };

    try {
      render(
        <LocaleProvider initialLocale="en">
          <EditorCanvasHost
            file={null}
            visible
            adapter={adapter}
            fileless={false}
            stage
            hostStage={{ taskId: "t-r72", epoch: 1, slide: s3, slides: [s1, s2, s3] }}
            demoStartedAt={null}
          />
        </LocaleProvider>,
      );
      await waitFor(() => expect(calls.length).toBeGreaterThan(0));
      // Slide 1 is drawn natively; Slide 2 and Slide 3 consecutively time out on cover ACK.
      await act(async () => {
        calls.at(-1)?.onDisplayChange?.({ selectedSlideIndex: 0, blank: false });
        calls.at(-1)?.onSlideFailure?.(1, "Static cover was not acknowledged (timeout)", 1, {
          selectedSlideIndex: 0,
          selectedSlideBlank: false,
          untouched: true,
          coverAckTimeout: true,
        });
        calls.at(-1)?.onSlideFailure?.(2, "Static cover was not acknowledged (timeout)", 1, {
          selectedSlideIndex: 0,
          selectedSlideBlank: false,
          untouched: true,
          coverAckTimeout: true,
        });
      });
      await waitFor(() => {
        expect(document.querySelectorAll('[data-live-stage-prepare-cover="true"] img.shell-streamed-slide').length).toBe(2);
      });
      // Both Slide 2 and Slide 3 finish decoding -> BOTH must automatically retry!
      await act(async () => {
        slide2DecodeGate.resolve();
        slide3DecodeGate.resolve();
      });
      await waitFor(() => {
        expect(retried).toEqual([
          { slideIndex: 1, frameId: "rev:1" },
          { slideIndex: 2, frameId: "rev:1" },
        ]);
      });
    } finally {
      if (origDecode) {
        Object.defineProperty(HTMLImageElement.prototype, "decode", origDecode);
      } else {
        delete (HTMLImageElement.prototype as { decode?: unknown }).decode;
      }
    }
  });

  it("reserves the native PPT status row for the whole camera and releases it on fallback", () => {
    const showLiveStage = vi.fn<(stage: CanvasLivePresentationStage | null) => void>();
    const adapter: CanvasAdapter = { supportsLiveStage: true, mount: vi.fn(), show: vi.fn(), hide: vi.fn(), unmount: vi.fn(), showLiveStage };
    const { container } = render(<LocaleProvider initialLocale="en">
      <EditorCanvasHost file={null} visible stage adapter={adapter} hostStage={{ taskId: "banner", slide: {
        type: "pptx.vibe_ops", sessionId: "banner", taskId: "banner", slideIndex: 0, totalSlides: 18,
        phase: "ready", svg: '<svg xmlns="http://www.w3.org/2000/svg"/>',
      } }} />
    </LocaleProvider>);
    const host = container.querySelector<HTMLElement>("[data-canvas-host]")!;
    const camera = host.querySelector<HTMLElement>(".dx-live-stage-camera")!;
    const padding = () => host.style.getPropertyValue("--shell-live-deck-note-end-pad");
    expect(padding()).toBe("");
    const bounds = vi.spyOn(camera, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 255.5, 30));
    let resize: (() => void) | undefined;
    vi.stubGlobal("ResizeObserver", class extends ResizeObserver {
      constructor(private callback: ResizeObserverCallback) { super(callback); }
      override observe(target: Element) {
        if (target === camera) resize = () => this.callback([], this);
      }
      override disconnect() { resize = undefined; }
    });
    try {
      act(() => showLiveStage.mock.lastCall?.[0]?.onFirstFrame?.());
      expect(camera.dataset.stageSuite).toBe("presentation");
      expect(padding()).toBe("256px");
      const bar = camera.querySelector('[data-live-stage-slide-bar="true"]')!;
      expect(bar.querySelectorAll('[data-act="live-slide-focus"]')).toHaveLength(18);
      fireEvent.click(bar.querySelector('[data-slide="18"]')!);
      expect(bar.nextElementSibling?.getAttribute("data-act")).toBe("live-stage-follow");
      bounds.mockReturnValue(new DOMRect(0, 0, 342, 30));
      resize!();
      expect(padding()).toBe("342px");
      fireEvent.click(bar.nextElementSibling!);
      bounds.mockReturnValue(new DOMRect(0, 0, 210, 30));
      resize!();
      expect(padding()).toBe("210px");
      act(() => showLiveStage.mock.lastCall?.[0]?.onSessionFallback?.({ retrySession: true }));
      expect(padding()).toBe("");
      expect(resize).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
      bounds.mockRestore();
    }
  });

  it.each(["sheet", "doc"])("keeps %s controls outside the PPT status row", suite => {
    const adapter: CanvasAdapter = {
      supportsLiveStage: true, mount: vi.fn(), show: vi.fn(), hide: vi.fn(), unmount: vi.fn(),
      showLiveWorkbookStage: vi.fn(), showLiveDocumentStage: vi.fn(),
    };
    const props: Partial<EditorCanvasHostProps> = suite === "sheet" ? {
      hostWorkbookStage: { taskId: suite, statusText: "Writing", regions: [
        { sequence: 1, region: { kind: "workbook_meta", title: "Sales", sheetNames: ["One", "Two"] } },
      ] },
    } : {
      hostDocumentStage: { taskId: suite, statusText: "Writing", blocks: [
        { sequence: 1, key: "title", op: { kind: "meta", title: "Report" } },
      ] },
    };
    const { container } = render(<LocaleProvider initialLocale="en">
      <EditorCanvasHost file={null} visible stage adapter={adapter} {...props} />
    </LocaleProvider>);
    const host = container.querySelector<HTMLElement>("[data-canvas-host]")!;
    fireEvent.wheel(host, { deltaY: 100 });
    const camera = host.querySelector<HTMLElement>(".dx-live-stage-camera")!;
    expect(camera.dataset.stageSuite).toBeUndefined();
    expect(host.style.getPropertyValue("--shell-live-deck-note-end-pad")).toBe("");
    expect(camera.querySelector("[data-live-stage-slide-bar]")).toBeNull();
    expect(camera.querySelector('[data-act="live-stage-follow"]')).not.toBeNull();
  });

  it.each(["doc", "sheet"])("keeps the native %s lock passive and docks inspection", async suite => {
    const scroll = vi.fn(async (delta: number) => ({ scrollTop: 0, atBottom: delta > 0 }));
    const showDoc = vi.fn<NonNullable<CanvasAdapter["showLiveDocumentStage"]>>();
    const showBook = vi.fn<NonNullable<CanvasAdapter["showLiveWorkbookStage"]>>();
    const adapter: CanvasAdapter = { supportsLiveStage: true, mount: vi.fn(), show: vi.fn(), hide: vi.fn(), unmount: vi.fn(),
      showLiveDocumentStage: showDoc, showLiveWorkbookStage: showBook, scrollLiveDocumentStage: scroll };
    const { container } = render(<LocaleProvider initialLocale="en">
      <EditorCanvasHost file={null} visible stage adapter={adapter}
        hostDocumentStage={suite === "doc" ? { taskId: suite, statusText: "Writing", blocks: [
          { sequence: 1, op: { kind: "meta", title: "Report", outline: ["First", "Second"] } },
        ] } : undefined}
        hostWorkbookStage={suite === "sheet" ? { taskId: suite, statusText: "Writing", regions: [
          { sequence: 1, region: { kind: "workbook_meta", title: "Book", sheetNames: ["One", "Two"] } },
        ] } : undefined} />
    </LocaleProvider>);
    act(() => (showDoc.mock.lastCall?.[0] ?? showBook.mock.lastCall?.[0])?.onFirstFrame?.());
    const host = container.querySelector<HTMLElement>("[data-canvas-host]")!;
    const resume = () => host.querySelector('[data-act="live-stage-follow"]');
    fireEvent.pointerDown(host);
    expect(resume()).toBeNull();
    expect(host.querySelector(".dx-live-stage-camera")?.getAttribute("data-stage-suite")).toBe(suite === "doc" ? "document" : "sheet");
    fireEvent.wheel(host, { deltaY: -100 });
    if (suite === "sheet") {
      expect(resume()).toBeNull();
      fireEvent.click(host.querySelectorAll('[data-act="live-sheet-focus"]')[1]!);
      expect(showBook.mock.lastCall?.[0]?.camera?.inspectingSheet).toBe(1);
    } else {
      await waitFor(() => expect(scroll).toHaveBeenCalledWith(-100));
      expect(resume()).not.toBeNull();
      fireEvent.wheel(host, { deltaY: 100 });
      await waitFor(() => expect(resume()).toBeNull());
      fireEvent.click(host.querySelector('[data-act="live-section-focus"]')!);
      expect(showDoc.mock.lastCall?.[0]?.camera?.inspectingSection).toBe(0);
    }
    expect(resume()).not.toBeNull();
  });

  it("keeps a failed Writer stage's actions uncovered until the native stage goes away", () => {
    const task: NonNullable<EditorCanvasHostProps["stageTask"]> = {
      id: "failed-doc", title: "Report", folderId: "folder-1", documentType: "docx",
      status: "done", outcome: "failed", phase: "Writing", steps: [], messages: [], question: null, suggestion: null,
    };
    const adapter: CanvasAdapter = {
      supportsLiveStage: true, mount: vi.fn(), show: vi.fn(), hide: vi.fn(), unmount: vi.fn(), showLiveDocumentStage: vi.fn(),
    };
    const view = (native: boolean) => <LocaleProvider initialLocale="en">
      <EditorCanvasHost file={null} visible stage stageTask={task} adapter={native ? adapter : undefined}
        hostDocumentStage={{ taskId: task.id, failureText: "Failed", blocks: [
          { sequence: 1, op: { kind: "meta", title: "Partial report" } },
        ] }} />
    </LocaleProvider>;
    const { container, rerender } = render(view(true));
    const draft = () => container.querySelector('[data-live-stage-draft="doc"]');
    expect(draft()?.getAttribute("data-draft-concealed")).toBe("true");
    expect(container.querySelector(".dx-live-stage-camera")).toBeNull();
    rerender(view(false));
    expect(draft()?.getAttribute("data-draft-concealed")).toBeNull();
  });

  it("ignores input on the PPT lock but pauses for an explicit page selection", () => {
    const task: NonNullable<EditorCanvasHostProps["stageTask"]> = {
      id: "lock-ppt", title: "Quarterly review", folderId: "folder-1", documentType: "pptx",
      status: "working", phase: "Drawing slides", steps: [], messages: [], question: null, suggestion: null,
      outline: Array.from({ length: 8 }, (_, i) => ({
        slide: i + 1, title: `Page ${i + 1}`,
        state: i === 1 ? "generating" : i === 2 ? "repairing" : "queued",
      })),
    };
    const slides = [0, 7].map(slideIndex => ({
      type: "pptx.vibe_ops" as const, sessionId: "lock", taskId: task.id, slideIndex,
      phase: "ready" as const, svg: '<svg xmlns="http://www.w3.org/2000/svg"><text>Page</text></svg>',
    }));
    const showLiveStage = vi.fn<(stage: CanvasLivePresentationStage | null) => void>();
    const adapter: CanvasAdapter = { supportsLiveStage: true, mount: vi.fn(), show: vi.fn(), hide: vi.fn(), unmount: vi.fn(), showLiveStage };
    const { container } = render(<LocaleProvider initialLocale="en">
      <EditorCanvasHost file={null} visible stage adapter={adapter} stageTask={task} hostStage={{ taskId: task.id, slides }} />
    </LocaleProvider>);
    act(() => showLiveStage.mock.lastCall?.[0]?.onFirstFrame?.());
    const lock = container.querySelector<HTMLElement>("[data-canvas-host]")!;
    fireEvent.pointerDown(lock);
    fireEvent.wheel(lock, { deltaY: 100 });
    fireEvent.keyDown(lock, { key: "ArrowRight" });
    expect(showLiveStage.mock.lastCall?.[0]?.camera?.mode).toBe("following");
    expect(container.querySelector('[data-act="live-stage-follow"]')).toBeNull();
    const bar = container.querySelector('[data-live-stage-slide-bar="true"]')!;
    const pills = bar.querySelectorAll("button");
    expect(pills).toHaveLength(8);
    expect(Array.from(pills, pill => pill.dataset.slideState).slice(0, 4)).toEqual(["ready", "generating", "repairing", "queued"]);
    expect(pills[0]?.getAttribute("aria-current")).toBe("true");
    expect(pills[7]?.getAttribute("data-slide-state")).toBe("ready");
    expect(pills[2]?.getAttribute("title")).toBe("Page 3");
    fireEvent.click(pills[7]!);
    expect(showLiveStage.mock.lastCall?.[0]?.camera).toMatchObject({ mode: "paused", inspectingSlide: 7 });
    act(() => showLiveStage.mock.lastCall?.[0]?.onDisplayChange?.({ selectedSlideIndex: 7, blank: false }));
    expect(bar.querySelector('[aria-current="true"]')).toBe(pills[7]);
    fireEvent.click(pills[2]!);
    expect(showLiveStage.mock.lastCall?.[0]?.camera?.inspectingSlide).toBe(2);
    fireEvent.click(container.querySelector('[data-act="live-stage-follow"]')!);
    expect(showLiveStage.mock.lastCall?.[0]?.camera?.mode).toBe("following");
  });

  it("keeps the native stage visible while the next slide draft is shown in a corner", () => {
    const task: NonNullable<EditorCanvasHostProps["stageTask"]> = {
      id: "ppt-pip", title: "Quarterly review", folderId: "folder-1", documentType: "pptx",
      status: "working", phase: "Drawing slides",
      steps: [], messages: [], question: null, suggestion: null,
      outline: [{ slide: 1, title: "Cover" }, { slide: 2, title: "Updates" }],
    };
    const slide = {
      type: "pptx.vibe_ops" as const, sessionId: "session-pip", taskId: task.id,
      slideIndex: 0, phase: "ready" as const,
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text>Slide</text></svg>',
    };
    const partial = { ...slide, slideIndex: 1, round: 2 };
    const showLiveStage = vi.fn<(stage: CanvasLivePresentationStage | null) => void>();
    const adapter: CanvasAdapter = { supportsLiveStage: true, mount: vi.fn(), show: vi.fn(), hide: vi.fn(), unmount: vi.fn(), showLiveStage };
    const view = (ready = false) => <LocaleProvider initialLocale="en">
      <EditorCanvasHost file={null} visible stage adapter={adapter} stageTask={task} hostStage={{
        taskId: task.id, slides: ready ? [slide, partial] : [slide],
        advisory: new Map([[1, { update: partial, draft: partial }]]),
      }} />
    </LocaleProvider>;
    const { container, rerender } = render(view());
    const draft = container.querySelector('[data-live-stage-draft="slides"]');
    expect(draft?.getAttribute("data-draft-concealed")).toBeNull();
    expect(showLiveStage.mock.lastCall?.[0]?.outlinePlaceholders?.totalSlides).toBe(2);
    expect(showLiveStage.mock.lastCall?.[0]?.statusText).toContain("1/2");
    act(() => showLiveStage.mock.lastCall?.[0]?.onFirstFrame?.());
    expect(draft?.getAttribute("data-draft-concealed")).toBe("true");
    expect(container.querySelector('[data-live-stage-draft-pip="true"]')).not.toBeNull();
    rerender(view(true));
    expect(showLiveStage.mock.lastCall?.[0]?.statusText).toContain("2/2");
    expect(container.querySelector('[data-live-stage-draft-pip="true"]')).toBeNull();
    act(() => showLiveStage.mock.lastCall?.[0]?.onSessionFallback?.({ retrySession: true }));
    expect(draft?.getAttribute("data-draft-concealed")).toBeNull();
  });

  it("reveals the PPT outline as the native stage tears down after a failed run", () => {
    const task: NonNullable<EditorCanvasHostProps["stageTask"]> = {
      id: "failed-ppt", title: "Quarterly review", folderId: "folder-1", documentType: "pptx",
      status: "working", phase: "Drawing slides",
      steps: [], messages: [], question: null, suggestion: null,
      outline: [{ slide: 1, title: "Quarterly highlights", state: "queued" }],
    };
    const slide = {
      type: "pptx.vibe_ops" as const,
      sessionId: "session-1",
      taskId: task.id,
      slideIndex: 0,
      phase: "ready" as const,
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><text>Native slide</text></svg>',
    };
    const showLiveStage = vi.fn<(stage: CanvasLivePresentationStage | null) => void>();
    const adapter: CanvasAdapter = {
      supportsLiveStage: true,
      mount: vi.fn(), show: vi.fn(), hide: vi.fn(), unmount: vi.fn(), showLiveStage,
    };
    const view = (stageTask: typeof task, hostStage?: EditorCanvasHostProps["hostStage"]) => (
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost file={null} visible stage adapter={adapter} stageTask={stageTask} hostStage={hostStage} />
      </LocaleProvider>
    );
    const { container, getByRole, rerender } = render(view(task));
    expect(getByRole("heading", { name: "Quarterly highlights" })).toBeTruthy();
    const draft = container.querySelector('[data-live-stage-draft="slides"]');

    rerender(view(task, { taskId: task.id, slides: [slide] }));
    expect(draft?.getAttribute("data-draft-concealed")).toBeNull();
    act(() => showLiveStage.mock.lastCall?.[0]?.onFirstFrame?.());
    expect(draft?.getAttribute("data-draft-concealed")).toBe("true");

    // The outline must be visible at teardown, not just after effects settle.
    showLiveStage.mockClear();
    showLiveStage.mockImplementationOnce(next => {
      expect(next).toBeNull();
      expect(draft?.getAttribute("data-draft-concealed")).toBeNull();
      expect(getByRole("heading", { name: "Quarterly highlights" })).toBeTruthy();
    });
    rerender(view({ ...task, status: "done", outcome: "failed" }));
    expect(showLiveStage).toHaveBeenLastCalledWith(null);
  });

  it("replaces research with the real outline and never flashes a static cover over brand-new slides", async () => {
    const { createKitCanvas } = await import("../../canvas/createKitCanvas");
    type TestEvent =
      | { sessionId: string; type: "state"; dirty: boolean }
      | { sessionId: string; type: "stageProgress"; drawId: string; slide: number; phase?: "preparing" | "selected" | "firstChunk" };
    const listeners = new Set<(event: TestEvent) => void>();
    const emit = (event: TestEvent) => {
      for (const listener of listeners) listener(event);
    };
    const ackedDrawIds: string[] = [];
    const drawIds: Record<number, string> = {};
    const slide1Gate = Promise.withResolvers<unknown>();
    const slide2Gate = Promise.withResolvers<unknown>();

    const editor = {
      open: vi.fn(),
      openDemo: vi.fn(),
      openLiveStage: vi.fn().mockResolvedValue({ fileId: "live", sessionId: "live-v1-parity", suite: "presentation" as const }),
      cancelLiveStageOpen: vi.fn().mockResolvedValue(true),
      close: vi.fn().mockResolvedValue(undefined),
      discard: vi.fn().mockResolvedValue(undefined),
      save: vi.fn().mockResolvedValue(undefined),
      saveCopy: vi.fn().mockResolvedValue(null),
      importDisk: vi.fn().mockResolvedValue(undefined),
      timeline: vi.fn().mockResolvedValue([]),
      importTimeline: vi.fn(),
      command: vi.fn((_sid: string, cmd: { method: string; slide?: number; drawId?: string }) => {
        if (cmd.method === "stage.ackCover") {
          ackedDrawIds.push(cmd.drawId ?? "");
          return Promise.resolve({ ok: true, result: { acked: true } });
        }
        if (cmd.method === "stage.drawSlide" && cmd.slide) {
          drawIds[cmd.slide] = cmd.drawId ?? "";
          return cmd.slide === 1 ? slide1Gate.promise : slide2Gate.promise;
        }
        return Promise.resolve({ ok: true, result: { status: "stopped" } });
      }),
      onEvent: vi.fn((cb: (event: TestEvent) => void) => {
        listeners.add(cb);
        return () => { listeners.delete(cb); };
      }),
    };

    const adapter = createKitCanvas({
      editor: editor as never,
      connect: vi.fn(),
      activate: vi.fn(),
      onError: vi.fn(),
    });

    const stageTask = {
      id: "task-dota",
      conversationId: "conv-dota",
      folderId: "folder-1",
      title: "Dota 2 7.42a Update",
      documentType: "pptx" as const,
      status: "working" as const,
      phase: "Parsing the PPTX structure and preparing assets",
      steps: [{ id: "s1", label: "Parsing the PPTX structure and preparing assets", status: "running" as const }],
      messages: [],
      outline: [
        { slide: 1, title: "Dota2 最新版本更新解读", state: "queued" as const },
        { slide: 2, title: "7.42a 英雄微调", state: "queued" as const },
      ],
      suggestion: null,
      question: null,
      startedAt: Date.now(),
    };

    const { rerender, unmount } = render(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          stageTask={{ ...stageTask, outline: undefined }}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );

    // Before real data, the working indicator can mount. The real outline replaces it.
    const generatingStage = document.querySelector('[data-testid="shell-slides-generating"]');
    expect(generatingStage).not.toBeNull();
    rerender(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost file={null} visible adapter={adapter} stage stageTask={stageTask} />
      </LocaleProvider>,
    );
    const draft = document.querySelector('[data-live-stage-draft="slides"]');
    expect(draft?.querySelectorAll("[data-draft-slide]")).toHaveLength(2);
    expect(draft?.textContent).toContain("Dota2 最新版本更新解读");
    expect(document.querySelector("[data-generating-stage]")).toBeNull();
    const traceMarks = () => (JSON.parse(document.documentElement.dataset.liveStageTrace ?? "[]") as Array<{
      taskId: string; marks: Array<{ name: string }>;
    }>).find(item => item.taskId === "task-dota")?.marks.map(mark => mark.name);
    expect(traceMarks()).toEqual(["task.start", "first_real_content", "skeleton.hidden"]);

    // Now Slide 1 arrives -> native Kit live stage mounts and publishes SLIDES_CHROME.
    const s1 = {
      type: "pptx.vibe_ops" as const,
      sessionId: "conv-dota",
      taskId: "task-dota",
      epoch: 1,
      revision: 1,
      slideIndex: 0,
      phase: "ready" as const,
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><text x="20" y="40">Slide 1</text></svg>',
    };
    const s2 = {
      type: "pptx.vibe_ops" as const,
      sessionId: "conv-dota",
      taskId: "task-dota",
      epoch: 1,
      revision: 2,
      slideIndex: 1,
      phase: "ready" as const,
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><text x="20" y="40">Slide 2</text></svg>',
    };

    rerender(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "task-dota", epoch: 1, slide: s1, slides: [s1] }}
          stageTask={stageTask}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );

    await waitFor(() => expect(editor.openLiveStage).toHaveBeenCalledTimes(1));
    await act(async () => {
      emit({ sessionId: "live-v1-parity", type: "state", dirty: false });
    });
    await waitFor(() => expect(drawIds[1]).toBeTruthy());
    expect(traceMarks()).toEqual([
      "task.start", "first_real_content", "skeleton.hidden", "prewarm.requested", "prewarm.ready",
    ]);

    // Brand-new Slide 1: preparing ACKs immediately WITHOUT flashing a full-screen static cover!
    await act(async () => {
      emit({ sessionId: "live-v1-parity", type: "stageProgress", drawId: drawIds[1], slide: 1, phase: "preparing" });
      emit({ sessionId: "live-v1-parity", type: "stageProgress", drawId: drawIds[1], slide: 1, phase: "selected" });
    });
    await waitFor(() => expect(ackedDrawIds).toEqual([drawIds[1]]));
    expect(document.querySelector('[data-live-stage-static-cover="true"]')).toBeNull();
    expect(document.querySelector("img.shell-streamed-slide")).toBeNull();

    await act(async () => {
      slide1Gate.resolve({ ok: true, result: { slide: 1, selectedSlide: 1, selectedSlideBlank: false, objects: 4 } });
    });
    await waitFor(() => expect(document.querySelector('[data-live-stage-task="task-dota"]')?.getAttribute("data-drawn-slides")).toBe("1"));

    // Brand-new Slide 2: stays inside live PowerPoint editor with ZERO static cover flash!
    rerender(
      <LocaleProvider initialLocale="en">
        <EditorCanvasHost
          file={null}
          visible
          adapter={adapter}
          fileless={false}
          stage
          hostStage={{ taskId: "task-dota", epoch: 1, slide: s2, slides: [s1, s2] }}
          stageTask={stageTask}
          demoStartedAt={null}
        />
      </LocaleProvider>,
    );
    await waitFor(() => expect(drawIds[2]).toBeTruthy());
    await act(async () => {
      emit({ sessionId: "live-v1-parity", type: "stageProgress", drawId: drawIds[2], slide: 2, phase: "preparing" });
      emit({ sessionId: "live-v1-parity", type: "stageProgress", drawId: drawIds[2], slide: 2, phase: "selected" });
    });
    await waitFor(() => expect(ackedDrawIds).toEqual([drawIds[1], drawIds[2]]));
    expect(document.querySelector('[data-live-stage-static-cover="true"]')).toBeNull();
    expect(document.querySelector("img.shell-streamed-slide")).toBeNull();

    await act(async () => {
      slide2Gate.resolve({ ok: true, result: { slide: 2, selectedSlide: 2, selectedSlideBlank: false, objects: 4 } });
    });
    await waitFor(() => expect(document.querySelector('[data-live-stage-task="task-dota"]')?.getAttribute("data-drawn-slides")).toBe("2"));
    expect(traceMarks()?.filter(name => name === "first_native_frame")).toEqual(["first_native_frame"]);
    unmount();
  });
});
