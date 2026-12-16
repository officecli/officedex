/**
 * The window's own furniture — OD-UI-1.2 §03, §07, §10, §17, §18.
 *
 * The sidebar, the top-left band, the document tabs, the divider and the
 * shortcuts. What they have in common is that none of them is about a document's
 * content: they are how the user moves between things, so what is asserted here
 * is where a gesture lands, not what it draws.
 *
 * The one rule worth naming is §18: a tab remembers how it was opened. Bringing
 * a Local tab forward leaves the conversation, because that tab was never part
 * of it — the alternative is a Local file silently joining whatever chat happens
 * to be beside it.
 */
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLayers } from "../kit/layers";
import {
  PROTOTYPE_CHAT_IDS,
  PROTOTYPE_FOLDER_IDS,
  prototypeFiles,
  prototypeFolders,
  prototypeTasks,
} from "../port/fake/prototypeSeed";
import { CHAT_DEFAULT_WIDTH, CHAT_MAX_WIDTH, CHAT_MIN_WIDTH } from "../state/shellReducer";
import { renderShell } from "../test/renderShell";
import type { AgentTask, FileMeta } from "../../shared/uiPort";

afterEach(() => {
  resetLayers();
  cleanup();
});

/** The prototype's workspace, with the projects' conversations loaded. */
async function shell(files: FileMeta[] = prototypeFiles()) {
  const harness = await renderShell({
    folders: prototypeFolders(),
    files,
    tasks: prototypeTasks().reverse(),
  });
  const find = <T extends HTMLElement>(selector: string) => harness.view.container.querySelector<T>(selector);
  const all = (selector: string) => [...harness.view.container.querySelectorAll<HTMLElement>(selector)];
  await waitFor(() => {
    if (!find("#dx-sidebar [data-act=toggle-project]")) throw new Error("the project tree is still loading");
  });
  return { ...harness, find, all };
}

type Shell = Awaited<ReturnType<typeof shell>>;

const openLaunchChat = async (view: Shell) => {
  await view.dispatch({
    type: "open-chat",
    chat: { folderId: PROTOTYPE_FOLDER_IDS.launch, conversationId: PROTOTYPE_CHAT_IDS.plan },
  });
};

describe("the sidebar's project tree", () => {
  it("returns AI Chat to Home and focuses the composer without creating an empty chat", async () => {
    const view = await shell();
    const startConversation = vi.spyOn(view.port.agent, "startConversation");
    await openLaunchChat(view);
    const before = view.all('#dx-sidebar [data-act="open-chat"]').map(row => row.dataset.id);
    fireEvent.click(view.find('#dx-sidebar [data-act="new-conversation"]')!);
    await waitFor(() => expect(document.activeElement).toBe(view.find('.dx-home-composer [data-draft]')));
    expect(view.state().page).toBe("home");
    expect(view.state().chat).toBeNull();
    expect(view.find('#dx-new-popover')).toBeNull();
    expect(view.all('#dx-sidebar [data-act="open-chat"]').map(row => row.dataset.id)).toEqual(before);
    expect(startConversation).not.toHaveBeenCalled();
  });

  it("lists the projects closed, with no files in the tree", async () => {
    const view = await shell();
    const projects = view.all("#dx-sidebar [data-act=toggle-project]");

    expect(projects.map((row) => row.dataset.id)).toEqual([PROTOTYPE_FOLDER_IDS.launch, PROTOTYPE_FOLDER_IDS.quarter]);
    expect(projects.every((row) => row.getAttribute("aria-expanded") === "false")).toBe(true);
    expect(view.all("#dx-sidebar [data-act=open-chat]")).toHaveLength(0);
    // Files live in Local, Home's Recent or a project's Assets — never here.
    expect(view.find("#dx-sidebar")?.textContent).not.toContain("MO launch plan.docx");
  });

  it("shows only the header + button and hint text when there are no projects", async () => {
    const harness = await renderShell({ folders: [] });
    expect(harness.view.container.querySelectorAll("#dx-sidebar [data-act=new-project]")).toHaveLength(1);
    expect(harness.view.container.querySelector("#dx-sidebar")?.textContent).toContain(
      "No projects",
    );
    expect(harness.view.container.querySelector("#dx-sidebar")?.textContent).not.toContain("Create project");
  });

  it("opens and closes a project", async () => {
    const view = await shell();
    const toggle = () => view.find("#dx-sidebar [data-act=toggle-project][data-id=launch]")!;

    fireEvent.click(toggle());
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(view.all("#dx-sidebar [data-act=open-chat] .dx-ellipsis").map((row) => row.textContent)).toEqual([
      "Launch plan & copy",
      "Sales forecast review",
      "Launch presentation",
    ]);

    fireEvent.click(toggle());
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(view.all("#dx-sidebar [data-act=open-chat]")).toHaveLength(0);
  });

  it("renders leading icons on every project, conversation and file action menu item", async () => {
    const view = await shell();
    const menuItems = () => [...document.querySelectorAll<HTMLButtonElement>("#dx-layers .dx-menu [role=menuitem]")];

    fireEvent.click(view.find("#dx-sidebar [data-act=project-menu][data-id=launch]")!);
    expect(menuItems().length).toBeGreaterThan(0);
    expect(menuItems().every((item) => Boolean(item.querySelector(".dx-menu-leading svg")))).toBe(true);

    fireEvent.click(view.find("#dx-sidebar [data-act=toggle-project][data-id=launch]")!);
    fireEvent.click(view.find(`#dx-sidebar [data-act=chat-menu][data-id=${PROTOTYPE_CHAT_IDS.plan}]`)!);
    expect(menuItems().map((item) => item.textContent)).toEqual(["Rename", "Pin", "Archive", "Delete"]);
    expect(menuItems().every((item) => Boolean(item.querySelector(".dx-menu-leading svg")))).toBe(true);

    fireEvent.click(view.find("#dx-sidebar [data-act=local]")!);
    await waitFor(() => expect(view.find(".dx-local-page [data-act=file-menu]")).not.toBeNull());
    fireEvent.click(view.find(".dx-local-page [data-act=file-menu]")!);
    expect(menuItems().length).toBeGreaterThan(0);
    expect(menuItems().every((item) => Boolean(item.querySelector(".dx-menu-leading svg")))).toBe(true);
  });

  it("moves conversations between projects and out to Unfiled by dragging in the sidebar, with Undo", async () => {
    const view = await shell();
    await openLaunchChat(view);

    const dragRow = () =>
      view.find(`#dx-sidebar [data-project=launch] [data-act=open-chat][data-id=${PROTOTYPE_CHAT_IDS.plan}]`)!.closest<HTMLElement>(".dx-chat-tree")!;
    const quarterProject = () => view.find<HTMLElement>("#dx-sidebar [data-project=quarter]")!;
    const transfer = () => {
      const bag = new Map<string, string>();
      return {
        effectAllowed: "move",
        dropEffect: "move",
        setData: (type: string, value: string) => bag.set(type, value),
        getData: (type: string) => bag.get(type) ?? "",
      };
    };

    // Drag active conversation from launch into collapsed quarter project.
    expect(dragRow().getAttribute("draggable")).toBe("true");
    const dt1 = transfer();
    fireEvent.dragStart(dragRow(), { dataTransfer: dt1 });
    // Dynamic unfile drop zone appears while dragging a project chat.
    expect(view.find("#dx-sidebar .dx-unfile-drop-zone")).not.toBeNull();
    fireEvent.dragOver(quarterProject(), { dataTransfer: dt1 });
    expect(quarterProject().getAttribute("data-drop-target")).toBe("true");
    fireEvent.drop(quarterProject(), { dataTransfer: dt1 });

    await waitFor(() => {
      expect(view.find(`#dx-sidebar [data-project=quarter] [data-act=open-chat][data-id=${PROTOTYPE_CHAT_IDS.plan}]`)).not.toBeNull();
    });
    expect(view.state().chat).toEqual({ folderId: PROTOTYPE_FOLDER_IDS.quarter, conversationId: PROTOTYPE_CHAT_IDS.plan });
    expect(view.state().expandedFolderIds).toContain(PROTOTYPE_FOLDER_IDS.quarter);

    // Undo restores it back to launch.
    const undo = await screen.findByRole("button", { name: "Undo" });
    fireEvent.click(undo);
    await waitFor(() => {
      expect(view.find(`#dx-sidebar [data-project=launch] [data-act=open-chat][data-id=${PROTOTYPE_CHAT_IDS.plan}]`)).not.toBeNull();
    });
    expect(view.state().chat).toEqual({ folderId: PROTOTYPE_FOLDER_IDS.launch, conversationId: PROTOTYPE_CHAT_IDS.plan });

    // Drag out of launch onto the dynamic unfile drop zone removes it from the project.
    const dt2 = transfer();
    fireEvent.dragStart(dragRow(), { dataTransfer: dt2 });
    const unfileZone = view.find<HTMLElement>("#dx-sidebar [data-unfiled-drop-zone]")!;
    fireEvent.dragOver(unfileZone, { dataTransfer: dt2 });
    expect(unfileZone.getAttribute("data-drop-target")).toBe("true");
    fireEvent.drop(unfileZone, { dataTransfer: dt2 });

    await waitFor(() => {
      expect(view.find(`#dx-sidebar [data-project=launch] [data-act=open-chat][data-id=${PROTOTYPE_CHAT_IDS.plan}]`)).toBeNull();
    });
    expect(view.state().chat).toEqual({ folderId: PROTOTYPE_FOLDER_IDS.local, conversationId: PROTOTYPE_CHAT_IDS.plan });
  });

  it("prevents dragging conversations that have a running or awaiting-review task", async () => {
    const baseTask = prototypeTasks()[0]!;
    const harness = await renderShell({
      folders: prototypeFolders(),
      files: prototypeFiles(),
      tasks: [
        { ...baseTask, id: "busy-run", conversationId: "busy-run", title: "Running chat", status: "working" },
        { ...baseTask, id: "review-run", conversationId: "review-run", title: "Review chat", status: "awaiting-review" },
      ],
    });
    const find = <T extends HTMLElement>(selector: string) => harness.view.container.querySelector<T>(selector);
    await waitFor(() => expect(find("#dx-sidebar [data-act=toggle-project][data-id=launch]")).not.toBeNull());
    fireEvent.click(find("#dx-sidebar [data-act=toggle-project][data-id=launch]")!);
    const busyRow = find("#dx-sidebar [data-project=launch] [data-act=open-chat][data-id=busy-run]")!.closest<HTMLElement>(".dx-chat-tree")!;
    const reviewRow = find("#dx-sidebar [data-project=launch] [data-act=open-chat][data-id=review-run]")!.closest<HTMLElement>(".dx-chat-tree")!;
    expect(busyRow.hasAttribute("draggable")).toBe(false);
    expect(reviewRow.hasAttribute("draggable")).toBe(false);
  });

  it("opens the project library directly from the Projects heading", async () => {
    const view = await shell();
    const library = view.view.getByRole("button", { name: "Projects", exact: true });
    fireEvent.click(library);
    expect(view.state().page).toBe("projects");
    expect(library.getAttribute("aria-current")).toBe("page");
    expect(view.view.queryByRole("menu")).toBeNull();
  });

  // The port shows one conversation per folder, so it has to be told which
  // before the second column can show it.
  it("tells the port which conversation, then shows it", async () => {
    const view = await shell();
    const openConversation = vi.spyOn(view.port.agent, "openConversation");

    fireEvent.click(view.find("#dx-sidebar [data-act=toggle-project][data-id=launch]")!);
    fireEvent.click(view.find("#dx-sidebar [data-act=open-chat][data-id=plan]")!);

    await waitFor(() => {
      if (!view.state().chat) throw new Error("no conversation open");
    });
    expect(openConversation).toHaveBeenCalledWith(PROTOTYPE_FOLDER_IDS.launch, PROTOTYPE_CHAT_IDS.plan);
    expect(view.find("#dx-conversation .dx-conversation-title")?.textContent).toBe("Launch plan & copy");
    expect(view.find("#dx-sidebar [data-act=open-chat][data-id=plan]")?.closest(".dx-chat-tree")?.getAttribute("aria-selected")).toBe("true");
  });

  /*
   * A chat that has been started but not spoken in has no conversation id yet —
   * the runtime names a conversation after its first run. It still has a row,
   * under the project it belongs to, so it is not invisible while it is empty.
   */
  it("shows a chat that has not been spoken in yet", async () => {
    const view = await shell();
    await view.dispatch({
      type: "open-chat",
      chat: { folderId: PROTOTYPE_FOLDER_IDS.launch, conversationId: null },
      name: "Pricing questions",
    });

    const rows = view.all("#dx-sidebar .dx-chat-tree");
    expect(rows[0].textContent).toContain("Pricing questions");
    expect(rows[0].getAttribute("aria-selected")).toBe("true");
    // Nothing to manage yet, so no menu button on that row.
    expect(rows[0].querySelector("[data-act=chat-menu]")).toBeNull();
  });

  it("falls back to a name for an unnamed new chat", async () => {
    const view = await shell();
    await view.dispatch({
      type: "open-chat",
      chat: { folderId: PROTOTYPE_FOLDER_IDS.launch, conversationId: null },
    });
    expect(view.all("#dx-sidebar .dx-chat-tree")[0].textContent).toContain("New chat");
  });

  it("renders icons with custom tooltips for active/error states while keeping Draft text and relative times", async () => {
    const now = Date.now();
    const threeHoursAgo = now - 3 * 3_600_000;
    const makeTask = (id: string, title: string, overrides: Partial<AgentTask>): AgentTask => ({
      id,
      conversationId: id,
      title,
      folderId: PROTOTYPE_FOLDER_IDS.launch,
      status: "done",
      phase: "",
      steps: [],
      messages: [],
      suggestion: null,
      question: null,
      ...overrides,
    });
    const harness = await renderShell({
      folders: prototypeFolders(),
      files: prototypeFiles(now),
      tasks: [
        makeTask("run-chat", "Alpha chat", { status: "working", startedAt: now - 60_000 }),
        makeTask("fail-chat", "Beta chat", { status: "done", outcome: "failed", finishedAt: threeHoursAgo }),
        makeTask("fail-no-time", "Gamma chat", { status: "done", outcome: "failed" }),
        makeTask("review-chat", "Delta chat", { status: "awaiting-review", finishedAt: threeHoursAgo }),
        makeTask("paused-chat", "Epsilon chat", { status: "paused", startedAt: threeHoursAgo }),
        makeTask("done-chat", "Zeta chat", { status: "done", outcome: "completed", finishedAt: threeHoursAgo }),
      ],
    });
    const find = <T extends HTMLElement>(selector: string) => harness.view.container.querySelector<T>(selector);
    await waitFor(() => {
      if (!find("#dx-sidebar [data-act=toggle-project]")) throw new Error("the project tree is still loading");
    });

    fireEvent.click(find("#dx-sidebar [data-act=toggle-project][data-id=launch]")!);
    await harness.dispatch({
      type: "open-chat",
      chat: { folderId: PROTOTYPE_FOLDER_IDS.launch, conversationId: null },
      name: "Untitled notes",
    });

    const assertIconRow = (selector: string, kind: string, label: string, tooltip: string, isSpinner = false) => {
      const button = find(selector)!;
      expect(button).not.toBeNull();
      const status = button.querySelector<HTMLElement>(".dx-sidebar-status-icon");
      expect(status).not.toBeNull();
      expect(status?.dataset.status).toBe(kind);
      expect(status?.getAttribute("role")).toBe("img");
      expect(status?.getAttribute("aria-label")).toBe(label);
      expect(status?.dataset.tooltip).toBe(tooltip);
      expect(status?.getAttribute("title")).toBe("");
      expect(status?.textContent).toBe("");
      expect(button.textContent).not.toContain(label);
      if (isSpinner) {
        expect(status?.querySelector(".dx-spinner")).not.toBeNull();
      } else {
        expect(status?.querySelector("svg.dx-icon")).not.toBeNull();
      }
    };

    // Projects tree rows
    assertIconRow('#dx-sidebar [data-act="open-chat"][data-id="run-chat"]', "running", "Running", "Running", true);
    assertIconRow('#dx-sidebar [data-act="open-chat"][data-id="fail-chat"]', "failed", "Failed", "Failed · 3h ago");
    assertIconRow('#dx-sidebar [data-act="open-chat"][data-id="fail-no-time"]', "failed", "Failed", "Failed");
    assertIconRow('#dx-sidebar [data-act="open-chat"][data-id="review-chat"]', "awaiting-review", "Needs attention", "Needs attention · 3h ago");
    assertIconRow('#dx-sidebar [data-act="open-chat"][data-id="paused-chat"]', "paused", "Paused", "Paused · 3h ago");

    // Recent conversations use the same icon & tooltip treatment
    assertIconRow('#dx-recent-conversations [data-act="open-recent-chat"][data-id="run-chat"]', "running", "Running", "Running", true);
    assertIconRow('#dx-recent-conversations [data-act="open-recent-chat"][data-id="fail-chat"]', "failed", "Failed", "Failed · 3h ago");

    // Hovering a status icon displays the custom tooltip without falling back to the button's native title
    const failedIcon = find<HTMLElement>('#dx-sidebar [data-act="open-chat"][data-id="fail-chat"] .dx-sidebar-status-icon')!;
    const realMatches = failedIcon.matches.bind(failedIcon);
    failedIcon.matches = (sel: string) => (sel === ":hover" ? true : realMatches(sel));
    vi.useFakeTimers();
    try {
      fireEvent.pointerOver(failedIcon);
      vi.advanceTimersByTime(500);
      expect(document.getElementById("dx-control-tooltip")?.textContent).toBe("Failed · 3h ago");
      fireEvent.pointerOut(failedIcon);
      expect(document.getElementById("dx-control-tooltip")).toBeNull();
    } finally {
      vi.useRealTimers();
    }

    // Completed conversation keeps relative time
    const doneRow = find('#dx-sidebar [data-act="open-chat"][data-id="done-chat"]')!;
    expect(doneRow.querySelector("time.dx-sidebar-status")?.textContent).toBe("3h");
    expect(doneRow.querySelector(".dx-sidebar-status-icon")).toBeNull();

    // Draft keeps text label
    const draftRow = find('#dx-sidebar [data-act="open-chat"][data-id=""]')!;
    const draftStatus = draftRow.querySelector<HTMLElement>(".dx-sidebar-status");
    expect(draftStatus?.dataset.status).toBe("draft");
    expect(draftStatus?.textContent).toBe("Draft");
    expect(draftStatus?.classList.contains("dx-sidebar-status-icon")).toBe(false);
  });
});

describe("the sidebar's footer", () => {
  /*
   * The gift is a masked span: the ported rule gives it a mask's size and
   * position, and the glyph itself is the SVG the prototype carried inline.
   * Without the image the mask is `none` and the span paints as a solid square.
   */
  it("draws the features gift from its glyph, not as a solid square", async () => {
    const view = await shell();
    await view.dispatch({ type: "set-features", visible: false });

    const gift = await waitFor(() => {
      const node = view.find<HTMLElement>("#dx-features-toggle .dx-feature-gift");
      if (!node) throw new Error("the docked features toggle is missing");
      return node;
    });
    const mask = gift.style.maskImage || gift.style.getPropertyValue("mask-image");
    expect(mask).toMatch(/^url\("/);
    expect(mask).toMatch(/ic_fluent_gift_open_20_regular\.svg|data:image\/svg\+xml/);
  });
});

describe("the top-left band", () => {
  it("toggles the sidebar on click and keeps it collapsed on hover", async () => {
    const view = await shell();
    const toggle = () => view.find("#dx-global-controls [data-act=toggle-sidebar]")!;
    const sidebar = () => view.find("#dx-sidebar")!;

    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(toggle().getAttribute("aria-label")).toBe("Toggle sidebar");
    expect(toggle().getAttribute("aria-keyshortcuts")).toBe("Alt+Meta+S Control+Alt+S");
    // Expanded uses the filled left-pane glyph; cold start does not animate.
    expect(toggle().querySelector('svg path[fill="currentColor"]')).not.toBeNull();
    expect(sidebar().getAttribute("data-nav-motion")).toBeNull();

    fireEvent.click(toggle());
    expect(view.state().navCollapsed).toBe(true);
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(toggle().querySelector('svg path[fill="currentColor"]')).toBeNull();
    expect(sidebar().getAttribute("data-nav-motion")).toBe("closing");
    fireEvent.animationEnd(sidebar());
    expect(sidebar().getAttribute("data-nav-motion")).toBeNull();
    fireEvent.pointerOver(toggle());
    expect(toggle().getAttribute("aria-label")).toBe("Toggle sidebar");
    expect(view.find("#dx-workspace")?.className).toContain("dx-compact");
    // Hidden means out of the tab order as well as out of sight.
    expect(sidebar().hasAttribute("inert")).toBe(true);

    fireEvent.click(toggle());
    expect(view.state().navCollapsed).toBe(false);
    expect(toggle().querySelector('svg path[fill="currentColor"]')).not.toBeNull();
    expect(sidebar().getAttribute("data-nav-motion")).toBe("opening");
    fireEvent.animationEnd(sidebar());
    expect(sidebar().getAttribute("data-nav-motion")).toBeNull();
    expect(sidebar().hasAttribute("inert")).toBe(false);
  });

  it("renders after conversation and content so no-drag controls stay clickable over compact drag strips", async () => {
    const view = await shell();
    await view.dispatch({ type: "open-chat", chat: { folderId: PROTOTYPE_FOLDER_IDS.launch, conversationId: PROTOTYPE_CHAT_IDS.plan } });
    const controls = view.find("#dx-global-controls")!;
    const conversation = view.find("#dx-conversation")!;
    const content = view.find("#dx-content")!;

    expect(conversation.compareDocumentPosition(controls) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(content.compareDocumentPosition(controls) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  // The Logo tab is a permanent page tab, not a document tab: it does not close,
  // and it stays where it is when the sidebar goes.
  it("keeps a Home tab that always goes Home", async () => {
    const view = await shell();
    const home = () => view.find("#dx-global-controls [data-act=home]")!;

    expect(home().getAttribute("aria-current")).toBe("page");
    expect(home().getAttribute("aria-label")).toBe("OfficeDex Home");
    expect(home().dataset.tooltip).toBe("Home");

    await view.dispatch({ type: "go", page: "local" });
    expect(home().getAttribute("aria-current")).toBe("false");

    fireEvent.click(home());
    expect(view.state().page).toBe("home");
    expect(home().getAttribute("aria-current")).toBe("page");

    // And it is still there with the sidebar hidden.
    fireEvent.click(view.find("#dx-global-controls [data-act=toggle-sidebar]")!);
    expect(view.find("#dx-global-controls [data-act=home]")).not.toBeNull();
  });

  it("leaves a conversation when it goes Home", async () => {
    const view = await shell();
    await openLaunchChat(view);
    fireEvent.click(view.find("#dx-global-controls [data-act=home]")!);

    expect(view.state().chat).toBeNull();
    expect(view.state().page).toBe("home");
  });

  it("reserves macOS traffic-light space only outside fullscreen and omits left lights on Windows overlay", async () => {
    const setFullscreenElement = (value: Element | null) => {
      Object.defineProperty(document, "fullscreenElement", { value, configurable: true });
      document.dispatchEvent(new Event("fullscreenchange"));
    };

    document.documentElement.setAttribute("data-window-chrome", "overlay");
    try {
      const mac = await shell();
      expect(mac.find("#dx-global-controls .dx-traffic-reserve")).not.toBeNull();
      expect(mac.find("#dx-global-controls .dx-traffic")).toBeNull();

      setFullscreenElement(document.documentElement);
      await waitFor(() => expect(mac.find("#dx-global-controls .dx-traffic-reserve")).toBeNull());

      setFullscreenElement(null);
      await waitFor(() => expect(mac.find("#dx-global-controls .dx-traffic-reserve")).not.toBeNull());
    } finally {
      setFullscreenElement(null);
      document.documentElement.removeAttribute("data-window-chrome");
      cleanup();
    }

    document.documentElement.setAttribute("data-window-chrome", "win-overlay");
    try {
      const win = await shell();
      expect(win.find("#dx-global-controls .dx-traffic-reserve")).toBeNull();
      expect(win.find("#dx-global-controls .dx-traffic")).toBeNull();
    } finally {
      document.documentElement.removeAttribute("data-window-chrome");
    }
  });
});

describe("the document tabs", () => {
  const tab = (view: Shell, fileId: string) => view.find(`[data-tab="${fileId}"]`);

  it("marks a Local tab and a Chat tab differently", async () => {
    const view = await shell();
    await view.dispatch({ type: "open-local-file", fileId: "brief" });
    expect(tab(view, "brief")?.dataset.context).toBe("local");

    await openLaunchChat(view);
    await view.dispatch({ type: "open-file", fileId: "doc" });
    expect(tab(view, "doc")?.dataset.context).toBe("chat");
    // 1.0.12 UI-13: the context is data, not a Dex watermark.
    expect(view.find(".dx-tab-dex-watermark")).toBeNull();
    expect(tab(view, "brief")?.dataset.context).toBe("local");
  });

  // §18: a tab remembers how it was opened, and activating it restores that.
  it("leaves the conversation when a Local tab is brought forward", async () => {
    const view = await shell();
    await view.dispatch({ type: "open-local-file", fileId: "brief" });
    await openLaunchChat(view);
    await view.dispatch({ type: "open-file", fileId: "doc" });
    expect(view.state().chat).not.toBeNull();

    fireEvent.click(tab(view, "brief")!.querySelector<HTMLElement>(".dx-tab-title")!);

    expect(view.state().activeFileId).toBe("brief");
    expect(view.state().chat).toBeNull();
    // And it did not quietly become a Chat tab on the way.
    expect(tab(view, "brief")?.dataset.context).toBe("local");
  });

  it("returns to the conversation when its own tab is brought forward", async () => {
    const view = await shell();
    await openLaunchChat(view);
    await view.dispatch({ type: "open-file", fileId: "doc" });
    await view.dispatch({ type: "open-local-file", fileId: "brief" });
    expect(view.state().chat).toBeNull();

    fireEvent.click(tab(view, "doc")!.querySelector<HTMLElement>(".dx-tab-title")!);
    expect(view.state().chat).toEqual({
      folderId: PROTOTYPE_FOLDER_IDS.launch,
      conversationId: PROTOTYPE_CHAT_IDS.plan,
    });
  });

  it("closes a tab from its own close button", async () => {
    const view = await shell();
    await view.dispatch({ type: "open-local-file", fileId: "brief" });
    await view.dispatch({ type: "open-local-file", fileId: "doc" });

    fireEvent.click(view.find("[data-act=close-file][data-id=brief]")!);

    expect(tab(view, "brief")).toBeNull();
    expect(tab(view, "doc")).not.toBeNull();
    expect(view.state().openFileIds).toEqual(["doc"]);
  });

  /*
   * A finished run does not take the screen: its result becomes a tab with the
   * unread dot, and opening the file is what clears it.
   */
  it("marks a tab a run added as unread, until it is opened", async () => {
    const view = await shell();
    await view.dispatch({ type: "open-local-file", fileId: "brief" });
    await view.dispatch({ type: "add-tab", fileId: "slides", chat: null, unread: true });

    expect(tab(view, "slides")?.querySelector(".dx-dot")).not.toBeNull();
    // Added, not activated: the document being read is still the one on screen.
    expect(view.state().activeFileId).toBe("brief");
    expect(tab(view, "slides")?.className).not.toContain("dx-active");

    fireEvent.click(tab(view, "slides")!.querySelector<HTMLElement>(".dx-tab-title")!);
    expect(tab(view, "slides")?.querySelector(".dx-dot")).toBeNull();
  });

  it("adds no dot for a tab that was not flagged", async () => {
    const view = await shell();
    await view.dispatch({ type: "open-local-file", fileId: "brief" });
    await view.dispatch({ type: "add-tab", fileId: "slides", chat: null });

    expect(tab(view, "slides")).not.toBeNull();
    expect(tab(view, "slides")?.querySelector(".dx-dot")).toBeNull();
  });

  it("says whether the document on screen is saved", async () => {
    const dirty = prototypeFiles().map((file) => (file.id === "sheet" ? { ...file, dirty: true } : file));
    const view = await shell(dirty);

    await view.dispatch({ type: "open-local-file", fileId: "brief" });
    expect(view.find("[data-act=save]")?.getAttribute("data-tooltip")).toBe("Saved");

    await view.dispatch({ type: "open-local-file", fileId: "sheet" });
    expect(view.find("[data-act=save]")?.getAttribute("data-tooltip")).toBe("Unsaved, click to save");
    // The tab itself carries the same news, for a file that is not on screen.
    expect(tab(view, "sheet")?.querySelector(".dx-dirty-mark")).not.toBeNull();
  });

  it("shows an active titled tab while a live stage is generating and replaces it when the file opens", async () => {
    const view = await shell();
    await view.dispatch({ type: "open-local-file", fileId: "brief" });
    await openLaunchChat(view);
    await view.dispatch({ type: "enter-stage" });

    const stageTab = view.find<HTMLElement>('.dx-file-tab[data-stage-tab="true"]');
    expect(stageTab).not.toBeNull();
    expect(stageTab?.className).toContain("dx-active");
    expect(stageTab?.querySelector(".dx-tab-title")?.getAttribute("aria-selected")).toBe("true");
    expect(stageTab?.querySelector(".dx-ellipsis")?.textContent?.trim()).not.toBe("");
    expect(tab(view, "brief")?.className).not.toContain("dx-active");

    // ArrowLeft from the live stage tab moves focus back to the previous open tab.
    fireEvent.keyDown(stageTab!.querySelector<HTMLElement>(".dx-tab-title")!, { key: "ArrowLeft" });
    expect(view.state().activeFileId).toBe("brief");
    expect(view.find('.dx-file-tab[data-stage-tab="true"]')).toBeNull();

    // Returning to the stage and then opening the final file leaves only the real file tab.
    await openLaunchChat(view);
    await view.dispatch({ type: "enter-stage" });
    expect(view.find('.dx-file-tab[data-stage-tab="true"]')).not.toBeNull();
    await view.dispatch({ type: "open-file", fileId: "slides" });
    expect(view.find('.dx-file-tab[data-stage-tab="true"]')).toBeNull();
    expect(tab(view, "slides")?.className).toContain("dx-active");
  });
});

describe("the divider between the columns", () => {
  /** jsdom has neither PointerEvent nor pointer capture; a drag needs both. */
  function capturable(element: HTMLElement) {
    Object.assign(element, { setPointerCapture: () => {}, releasePointerCapture: () => {} });
  }
  const pointer = (type: string, clientX: number) => {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, button: 0 });
    Object.defineProperty(event, "pointerId", { value: 1 });
    return event;
  };

  const openSplitter = async () => {
    const view = await shell();
    await openLaunchChat(view);
    const handle = view.find(".dx-resize-handle")!;
    return { view, handle, width: () => view.state().chatWidth };
  };

  it("steps the conversation's width with the arrow keys", async () => {
    const { view, handle, width } = await openSplitter();
    expect(width()).toBe(CHAT_DEFAULT_WIDTH);
    expect(handle.getAttribute("aria-valuenow")).toBe(String(CHAT_DEFAULT_WIDTH));

    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(width()).toBe(CHAT_DEFAULT_WIDTH + 16);

    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(width()).toBe(CHAT_DEFAULT_WIDTH - 16);
    expect(view.find(".dx-resize-handle")?.getAttribute("aria-valuenow")).toBe(String(CHAT_DEFAULT_WIDTH - 16));
  });

  it("goes to the limits with Home and End, and stays inside them", async () => {
    const { handle, width } = await openSplitter();

    fireEvent.keyDown(handle, { key: "Home" });
    expect(width()).toBe(CHAT_MIN_WIDTH);
    // Already at the minimum: a further step changes nothing.
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(width()).toBe(CHAT_MIN_WIDTH);

    fireEvent.keyDown(handle, { key: "End" });
    expect(width()).toBe(CHAT_MAX_WIDTH);
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(width()).toBe(CHAT_MAX_WIDTH);
  });

  it("puts the width back when a drag is abandoned with Escape", async () => {
    const { handle, width } = await openSplitter();
    capturable(handle);

    act(() => {
      handle.dispatchEvent(pointer("pointerdown", 400));
    });
    act(() => {
      handle.dispatchEvent(pointer("pointermove", 460));
    });
    expect(width()).toBe(CHAT_DEFAULT_WIDTH + 60);

    fireEvent.keyDown(handle, { key: "Escape" });
    expect(width()).toBe(CHAT_DEFAULT_WIDTH);
  });

  it("swaps which side the conversation is on", async () => {
    const { view } = await openSplitter();
    expect(view.state().chatPosition).toBe("left");
    expect(view.find("#dx-workspace")?.className).not.toContain("dx-chat-right");

    fireEvent.click(view.find("[data-act=swap]")!);
    expect(view.state().chatPosition).toBe("right");
    expect(view.find("#dx-workspace")?.className).toContain("dx-chat-right");

    fireEvent.click(view.find("[data-act=swap]")!);
    expect(view.state().chatPosition).toBe("left");
  });
});

describe("the workspace switch", () => {
  it("only offers full view in the window corner beside a chat", async () => {
    const view = await shell();
    const toggle = () => view.find("[data-act=toggle-focus]");
    for (const page of ["home", "projects", "local", "settings", "skills", "mcps"] as const) {
      await view.dispatch({ type: "go", page });
      expect(toggle()).toBeNull();
    }
    await view.dispatch({ type: "open-local-file", fileId: "doc" });
    expect(toggle()).toBeNull();
    await openLaunchChat(view);
    expect(toggle()?.parentElement?.id).toBe("dx-focus-controls");
    expect(toggle()?.getAttribute("aria-keyshortcuts")).toBe("Shift+Meta+F Control+Shift+F");
    await view.dispatch({ type: "toggle-workspace" });
    expect(toggle()).toBeNull();
  });
  it("is absent with no conversation, and with a conversation that has nothing beside it", async () => {
    const view = await shell();
    expect(view.find("#dx-workspace-toggle")).toBeNull();

    await openLaunchChat(view);
    expect(view.find("#dx-workspace-toggle")).toBeNull();
  });

  it("leaves the document title bar without a workspace switch or its reserved space", async () => {
    const view = await shell();
    await openLaunchChat(view);
    await view.dispatch({ type: "open-file", fileId: "doc" });

    expect(view.find("#dx-workspace-toggle")).toBeNull();
    expect(view.find("#dx-workspace")?.className).not.toContain("dx-has-workspace-toggle");
    expect(view.find("[data-act=toggle-focus]")).not.toBeNull();
    expect(view.state().workspaceOpen).toBe(true);
    expect(view.find("#dx-content")?.hasAttribute("inert")).toBe(false);
  });
});

describe("the keyboard shortcuts", () => {
  const chord = (key: string) => fireEvent.keyDown(window, { key, metaKey: true });

  it("⌘O opens a file from the system picker, as Local", async () => {
    const view = await shell();
    await openLaunchChat(view);

    chord("o");
    await waitFor(() => {
      if (view.state().page !== "editor") throw new Error(`still on ${view.state().page}`);
    });
    // Opened from outside any project, so it brings no conversation with it.
    expect(view.state().chat).toBeNull();
    expect(view.find(".dx-tabs-strip")?.textContent).toContain("From this computer 1");
  });

  it("⌘N starts a new conversation", async () => {
    const view = await shell();
    await openLaunchChat(view);
    chord("n");
    expect(view.state().page).toBe("home");
    expect(view.state().chat).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(view.find(".dx-home-composer [data-draft]")));
  });

  it("opens the file picker from Local and creates a blank document there", async () => {
    const view = await shell();
    fireEvent.click(view.find("#dx-sidebar [data-act=local]")!);
    const create = vi.spyOn(view.port.files, "create");
    fireEvent.click(view.find(".dx-local-page [data-act=new-file]")!);
    const picker = view.find("#dx-new-popover")!;
    expect(picker.hasAttribute("data-keyboard-nav")).toBe(false);
    expect(Array.from(picker.querySelectorAll<HTMLButtonElement>("[data-act=create-local]"), button => button.dataset.id))
      .toEqual(["docx", "xlsx", "pptx", "png"]);
    fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    expect(picker.getAttribute("data-keyboard-nav")).toBe("true");
    fireEvent.pointerMove(picker);
    expect(picker.hasAttribute("data-keyboard-nav")).toBe(false);
    fireEvent.click(picker.querySelector("[data-id=docx]")!);
    await waitFor(() => expect(view.state().page).toBe("editor"));
    expect(view.state().chat).toBeNull();
    expect(create).toHaveBeenCalledWith("doc", PROTOTYPE_FOLDER_IDS.local);
  });

  it("⌘, opens Settings", async () => {
    const view = await shell();
    chord(",");
    expect(view.state().page).toBe("settings");
  });

  it("⌘S saves the document on screen", async () => {
    const view = await shell();
    await view.dispatch({ type: "open-local-file", fileId: "brief" });
    const save = vi.spyOn(view.port.files, "save");

    chord("s");
    await waitFor(() => {
      if (save.mock.calls.length === 0) throw new Error("the port was not asked to save");
    });
    expect(save).toHaveBeenCalledWith("brief");
  });

  // With nothing on screen ⌘S is not the shell's to take; it keeps its usual
  // meaning for whatever has focus.
  it("⌘S is left alone with no document on screen", async () => {
    const view = await shell();
    const save = vi.spyOn(view.port.files, "save");

    chord("s");
    await act(async () => {
      await Promise.resolve();
    });
    expect(save).not.toHaveBeenCalled();
  });
});
