import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AgentTask, FileMeta } from "../../shared/uiPort";
import { resetLayers } from "../kit/layers";
import { deriveImageSeries } from "../image/useImageSeries";
import {
  PROTOTYPE_CHAT_IDS,
  PROTOTYPE_FOLDER_IDS,
  prototypeFiles,
  prototypeFolders,
  prototypeRun,
  prototypeTasks,
} from "../port/fake/prototypeSeed";
import { renderShell } from "../test/renderShell";
import {
  TICK_ACTIVE_WIDTH,
  TICK_BASE_WIDTH,
  TICK_MAX_WIDTH,
  computeRailMetrics,
  computeTrackPanOffset,
  deriveTimelineTurns,
  findActiveTurnIndex,
  tickWidthFor,
} from "./timelineTurns";

afterEach(() => {
  resetLayers();
  cleanup();
});

const identityT = (key: string) => key;

function dispatchPointer(
  target: HTMLElement,
  type: "pointerenter" | "pointermove" | "pointerdown" | "pointerup",
  { clientX = 12, clientY, button = 0, pointerId = 1 }: { clientX?: number; clientY: number; button?: number; pointerId?: number },
) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY, button });
  Object.defineProperty(event, "pointerId", { value: pointerId });
  fireEvent(target, event);
}

function multiTurnTask(overrides: Partial<AgentTask> = {}): AgentTask {
  const now = Date.now();
  return {
    ...prototypeRun("complete", now)!,
    messages: [
      { id: "u-1", role: "user", text: "Can you speed this up with subagents?", createdAt: now - 40_000 },
      { id: "a-1", role: "agent", text: "All 44 citation parser tests passed across DOCX, XLSX and PPTX.", createdAt: now - 35_000 },
      { id: "u-2", role: "user", text: "Now summarize the Q3 budget risks", createdAt: now - 20_000 },
      { id: "a-2", role: "agent", text: "Three budget line items exceeded Q3 forecast by more than 12%.", createdAt: now - 15_000 },
      { id: "u-3", role: "user", text: "Draft the executive slide", createdAt: now - 5_000 },
      { id: "a-3", role: "agent", text: "Prepared slide 1 with revenue trend and risk mitigation bullets.", createdAt: now - 1_000 },
    ],
    ...overrides,
  };
}

async function mountConversation(staged: AgentTask, extraFiles: FileMeta[] = []) {
  const now = Date.now();
  const tasks = prototypeTasks()
    .reverse()
    .map((task) => (task.conversationId === staged.conversationId ? staged : task));
  const shell = await renderShell({
    folders: prototypeFolders(),
    files: [...prototypeFiles(now), ...extraFiles],
    tasks,
  });
  await shell.dispatch({
    type: "open-chat",
    chat: { folderId: staged.folderId, conversationId: staged.conversationId ?? null },
  });
  await waitFor(() => {
    expect(shell.view.container.querySelector("#dx-conversation .dx-chat-scroll")).not.toBeNull();
  });
  return shell;
}

describe("timelineTurns model and geometry", () => {
  it("groups user turns with paired agent replies and falls back to run summary", () => {
    const task = multiTurnTask({
      messages: [
        { id: "u-1", role: "user", text: "First prompt", createdAt: 1 },
        { id: "a-1", role: "agent", text: "First answer", createdAt: 2 },
        { id: "u-2", role: "user", text: "", reference: { fileId: "f1", label: "Doc · Heading", text: "Quoted text" }, createdAt: 3 },
      ],
      artifact: { path: "/tmp/report.docx", name: "report.docx" },
    });

    const turns = deriveTimelineTurns({ task, runs: [task], imageSeries: null, t: identityT });
    expect(turns).toEqual([
      { id: "u-1", title: "First prompt", preview: "First answer" },
      { id: "u-2", title: "Quoted text", preview: "dx.run.complete · report.docx" },
    ]);
  });

  it("derives turns from image batches", () => {
    const now = Date.now();
    const files: FileMeta[] = [
      { id: "img-1", name: "poster-v1.png", type: "image", folderId: PROTOTYPE_FOLDER_IDS.launch, createdAt: now, updatedAt: now, lastOpenedAt: null, dirty: false, pinned: false, artifactTaskId: "run-img-1" },
      { id: "img-2", name: "poster-v2.png", type: "image", folderId: PROTOTYPE_FOLDER_IDS.launch, createdAt: now, updatedAt: now, lastOpenedAt: null, dirty: false, pinned: false, artifactTaskId: "run-img-2" },
    ];
    const task: AgentTask = {
      ...multiTurnTask(),
      documentType: "img",
      messages: [],
      image: {
        runs: [
          { taskId: "run-img-1", status: "done", prompt: "Minimalist coffee poster", createdAt: now - 2000 },
          { taskId: "run-img-2", status: "done", prompt: "Make the lighting warmer", createdAt: now - 1000 },
        ],
      },
    };
    const series = deriveImageSeries(task, files, "img-2");
    const turns = deriveTimelineTurns({ task, runs: [], imageSeries: series, t: identityT });
    expect(turns).toEqual([
      { id: "run-img-1", title: "Minimalist coffee poster", preview: "poster-v1.png" },
      { id: "run-img-2", title: "Make the lighting warmer", preview: "poster-v2.png" },
    ]);
  });

  it("applies raised-cosine fisheye magnification and respects reduced motion", () => {
    const center = tickWidthFor(5, { pointerIndex: 5, hoveredIndex: 5, activeIndex: 0, reduceMotion: false });
    const near = tickWidthFor(4, { pointerIndex: 5, hoveredIndex: 5, activeIndex: 0, reduceMotion: false });
    const far = tickWidthFor(0, { pointerIndex: 5, hoveredIndex: 5, activeIndex: 0, reduceMotion: false });

    expect(center).toBe(TICK_MAX_WIDTH);
    expect(near).toBeGreaterThan(TICK_BASE_WIDTH);
    expect(near).toBeLessThan(TICK_MAX_WIDTH);
    expect(far).toBe(TICK_ACTIVE_WIDTH);

    // Reduced motion snaps only the hovered tick without neighbor interpolation.
    expect(tickWidthFor(4, { pointerIndex: 5, hoveredIndex: 5, activeIndex: 0, reduceMotion: true })).toBe(TICK_BASE_WIDTH);
    expect(tickWidthFor(5, { pointerIndex: 5, hoveredIndex: 5, activeIndex: 0, reduceMotion: true })).toBe(TICK_MAX_WIDTH);
  });

  it("compresses long rails to minimum pitch and pans around focus index", () => {
    const metrics = computeRailMetrics(80, 360);
    expect(metrics.overflows).toBe(true);
    expect(metrics.step).toBe(8);
    expect(computeTrackPanOffset(0, metrics)).toBe(0);
    expect(computeTrackPanOffset(79, metrics)).toBe(metrics.visibleHeight - metrics.trackHeight);
  });

  it("picks active turn from scroll position and pins last turn at bottom", () => {
    const anchors = [
      { id: "u-1", top: 20 },
      { id: "u-2", top: 340 },
      { id: "u-3", top: 720 },
    ];
    expect(findActiveTurnIndex(0, 300, 1000, anchors)).toBe(0);
    expect(findActiveTurnIndex(310, 300, 1000, anchors)).toBe(1);
    expect(findActiveTurnIndex(700, 300, 1000, anchors)).toBe(2);
  });
});

describe("ConversationTimeline integration", () => {
  it("stays hidden when fewer than 2 user turns exist", async () => {
    const staged = multiTurnTask({
      messages: [
        { id: "u-1", role: "user", text: "Only one question", createdAt: 1 },
        { id: "a-1", role: "agent", text: "One answer", createdAt: 2 },
      ],
    });
    const shell = await mountConversation(staged);
    expect(shell.view.container.querySelector(".dx-chat-timeline")).toBeNull();
    expect(shell.view.container.querySelector(".dx-chat-scroll.dx-has-timeline")).toBeNull();
  });

  it("shows ticks, previews on hover, bookmarks turns, and hides in Assets panel", async () => {
    const staged = multiTurnTask();
    const shell = await mountConversation(staged);

    await waitFor(() => {
      expect(shell.view.container.querySelectorAll('[data-act="timeline-tick"]')).toHaveLength(3);
    });
    expect(shell.view.container.querySelector(".dx-chat-scroll.dx-has-timeline")).not.toBeNull();

    const rail = shell.view.container.querySelector<HTMLElement>(".dx-chat-timeline-rail")!;
    vi.spyOn(rail, "getBoundingClientRect").mockReturnValue({
      top: 100,
      bottom: 142,
      left: 0,
      right: 28,
      width: 28,
      height: 42,
      x: 0,
      y: 100,
      toJSON: () => ({}),
    });

    // Hover the first tick (center at top + 7 = 107).
    dispatchPointer(rail, "pointermove", { clientY: 107, clientX: 12, pointerId: 1 });
    await waitFor(() => {
      expect(shell.view.container.querySelector(".dx-chat-timeline-card-title")?.textContent).toBe(
        "Can you speed this up with subagents?",
      );
    });
    expect(shell.view.container.querySelector(".dx-chat-timeline-card-preview")?.textContent).toContain(
      "All 44 citation parser tests passed",
    );

    // Bookmark the hovered turn from the preview card.
    const bookmarkBtn = shell.view.container.querySelector<HTMLButtonElement>('[data-act="timeline-bookmark"]')!;
    expect(bookmarkBtn.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(bookmarkBtn);
    await waitFor(() => {
      expect(bookmarkBtn.getAttribute("aria-pressed")).toBe("true");
    });
    expect(
      shell.view.container.querySelector('[data-act="timeline-tick"][data-turn-id="u-1"]')?.classList.contains("dx-bookmarked"),
    ).toBe(true);

    // Switching to Assets hides the timeline rail.
    fireEvent.click(shell.view.container.querySelector<HTMLButtonElement>('[data-act="toggle-assets"]')!);
    await waitFor(() => {
      expect(shell.view.container.querySelector(".dx-chat-timeline")).toBeNull();
    });
  });

  it("jumps on click and live-scrubs on vertical drag", async () => {
    const staged = multiTurnTask();
    const shell = await mountConversation(staged);

    await waitFor(() => {
      expect(shell.view.container.querySelectorAll('[data-act="timeline-tick"]')).toHaveLength(3);
    });

    const scroller = shell.view.container.querySelector<HTMLElement>(".dx-chat-scroll")!;
    const scrollToSpy = vi.fn(({ top }: ScrollToOptions) => {
      if (typeof top === "number") scroller.scrollTop = top;
    });
    scroller.scrollTo = scrollToSpy as unknown as typeof scroller.scrollTo;

    const u1 = scroller.querySelector<HTMLElement>('[data-turn-id="u-1"]')!;
    const u3 = scroller.querySelector<HTMLElement>('[data-turn-id="u-3"]')!;
    expect(u1).toHaveClass("dx-turn");
    expect(u1.querySelector(".dx-message.dx-user")).not.toHaveAttribute("data-turn-id");
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue({
      top: 40,
      bottom: 440,
      left: 0,
      right: 360,
      width: 360,
      height: 400,
      x: 0,
      y: 40,
      toJSON: () => ({}),
    });
    vi.spyOn(u1, "getBoundingClientRect").mockReturnValue({
      top: 80,
      bottom: 120,
      left: 30,
      right: 340,
      width: 310,
      height: 40,
      x: 30,
      y: 80,
      toJSON: () => ({}),
    });
    vi.spyOn(u3, "getBoundingClientRect").mockReturnValue({
      top: 540,
      bottom: 580,
      left: 30,
      right: 340,
      width: 310,
      height: 40,
      x: 30,
      y: 540,
      toJSON: () => ({}),
    });

    // Click tick 1 -> smooth scrolls to u-1 (offset 40 - 16 = 24).
    const firstTick = shell.view.container.querySelector<HTMLButtonElement>('[data-act="timeline-tick"][data-turn-id="u-1"]')!;
    fireEvent.click(firstTick);
    expect(scrollToSpy).toHaveBeenCalledWith({ top: 24, behavior: "smooth" });

    // Scrub down along the rail -> live-scrolls directly to u-3.
    const rail = shell.view.container.querySelector<HTMLElement>(".dx-chat-timeline-rail")!;
    vi.spyOn(rail, "getBoundingClientRect").mockReturnValue({
      top: 100,
      bottom: 142,
      left: 0,
      right: 28,
      width: 28,
      height: 42,
      x: 0,
      y: 100,
      toJSON: () => ({}),
    });

    dispatchPointer(rail, "pointerdown", { button: 0, pointerId: 2, clientY: 105, clientX: 12 });
    dispatchPointer(rail, "pointermove", { button: 0, pointerId: 2, clientY: 136, clientX: 12 });
    expect(scroller.scrollTop).toBeGreaterThan(24);
    dispatchPointer(rail, "pointerup", { button: 0, pointerId: 2, clientY: 136, clientX: 12 });
  });

  it("renders timeline ticks for image creation conversations with multiple batches", async () => {
    const now = Date.now();
    const files: FileMeta[] = [
      { id: "img-a", name: "hero-v1.png", type: "image", folderId: PROTOTYPE_FOLDER_IDS.launch, createdAt: now, updatedAt: now, lastOpenedAt: null, dirty: false, pinned: false, artifactTaskId: "img-run-1" },
      { id: "img-b", name: "hero-v2.png", type: "image", folderId: PROTOTYPE_FOLDER_IDS.launch, createdAt: now, updatedAt: now, lastOpenedAt: null, dirty: false, pinned: false, artifactTaskId: "img-run-2" },
    ];
    const staged: AgentTask = {
      ...prototypeRun("complete", now)!,
      id: "img-task-1",
      conversationId: PROTOTYPE_CHAT_IDS.plan,
      documentType: "img",
      messages: [],
      image: {
        runs: [
          { taskId: "img-run-1", status: "done", prompt: "Editorial hero banner", createdAt: now - 3000 },
          { taskId: "img-run-2", status: "done", prompt: "Add morning sunlight", createdAt: now - 1000 },
        ],
      },
    };
    const shell = await mountConversation(staged, files);
    await waitFor(() => {
      expect(shell.view.container.querySelectorAll('[data-act="timeline-tick"]')).toHaveLength(2);
    });
  });

  it("syncs floating composer inset and keeps timeline viewport strictly above the composer", async () => {
    const staged = multiTurnTask();
    const shell = await mountConversation(staged);

    await waitFor(() => {
      expect(shell.view.container.querySelector(".dx-chat-timeline")).not.toBeNull();
    });

    const pane = shell.view.container.querySelector<HTMLElement>("#dx-conversation")!;
    const scroller = shell.view.container.querySelector<HTMLElement>(".dx-chat-scroll")!;
    const composerWrap = shell.view.container.querySelector<HTMLElement>(".dx-chat-composer-wrap")!;
    const timeline = shell.view.container.querySelector<HTMLElement>(".dx-chat-timeline")!;

    expect(scroller.getAttribute("data-has-composer")).toBe("true");
    // Timeline renders after the floating composer wrap so ticks stay crisp above the fade mask.
    expect(composerWrap.compareDocumentPosition(timeline) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 520 });
    Object.defineProperty(composerWrap, "offsetHeight", { configurable: true, value: 140 });
    window.dispatchEvent(new Event("resize"));

    await waitFor(() => {
      expect(pane.style.getPropertyValue("--dx-chat-composer-inset")).toBe("140px");
      expect(timeline.style.height).toBe("380px");
    });

    // Switching to Assets removes the composer inset and attribute.
    fireEvent.click(shell.view.container.querySelector<HTMLButtonElement>('[data-act="toggle-assets"]')!);
    await waitFor(() => {
      expect(scroller.getAttribute("data-has-composer")).toBeNull();
      expect(pane.style.getPropertyValue("--dx-chat-composer-inset")).toBe("");
    });
  });
});
