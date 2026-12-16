import { SetupHost } from "./onboarding/SetupHost";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { workspaceTheme } from "@officedex/contracts/workspaceTheme";
import { ToastHost } from "@officedex/ui-shared/ui";
import { AccountPage } from "./account/AccountPage";
import { useAccount } from "./account/useAccount";
import { AgentProvider, useAgent } from "./agent/AgentContext";
import { AttentionBorder } from "./agent/AttentionBorder";
import { useHostEditorSession } from "./agent/useHostEditorTools";
import type { HostConnection } from "../services/hostHttp";
import { useCanvas } from "./canvas/CanvasContext";
import { useCanvasSelection } from "./canvas/SelectionContext";
import { useCanvasDirty } from "./canvas/useCanvasDirty";
import { useDocumentDraft } from "./canvas/useDocumentDraft";
import { ConversationPane } from "./chat/ConversationPane";
import { DexLauncher, useUnseenOutput } from "./chat/DexLauncher";
import { runStateOf, isRunning } from "./chat/runState";
import { DocumentTabs } from "./chrome/DocumentTabs";
import { resolveLiveStageTab } from "./chrome/liveStageTab";
import { useShellAppUpdate } from "./chrome/UpdateGate";
import { FocusControls } from "./chrome/FocusControls";
import { GlobalControls } from "./chrome/GlobalControls";
import { useChatEntry } from "./chrome/useChatEntry";
import { useShellScrollbars } from "./chrome/useShellScrollbars";
import { Sidebar } from "./chrome/Sidebar";
import { SidebarResizer } from "./chrome/SidebarResizer";
import { Splitter } from "./chrome/Splitter";
import { UsageNotice } from "./chrome/UsageNotice";
import { useReduceMotion } from "./composer/useComposerSettings";
import { Dex } from "./dex/Dex";
import { dexFaceSettings } from "./dex/faceRenderer";
import { EditorCanvasHost } from "./editor/EditorCanvasHost";
import { useCanvasSurface } from "./editor/canvasSurface";
import { wordDraftToDocBlocks } from "./editor/wordDraftBlocks";
import { ImageWorkspace } from "./image/ImageWorkspace";
import { Layers } from "./kit/layers";
import { mountTooltips } from "./kit/tooltips";
import { AssetsPage } from "./pages/AssetsPage";
import { ChatEmpty } from "./pages/ChatEmpty";
import { FeatureHighlights } from "./pages/FeatureHighlights";
import { StartupDraftRecovery } from "./pages/DraftRecovery";
import { Home } from "./pages/Home";
import { useCreateOfType } from "./nav/useCreateOfType";
import { useConversationSearch } from "./nav/ConversationSearch";
import { ImageCreatePage } from "./pages/ImageCreatePage";
import { LocalPage } from "./pages/LocalPage";
import { ProjectsPage } from "./pages/ProjectsPage";
import { filesTouchedBy } from "./pages/fileRows";
import { useKeyboardShortcuts } from "./chrome/useKeyboardShortcuts";
import { SettingsPage } from "./pages/SettingsPage";
import { SkillsPage } from "./pages/SkillsPage";
import { McpPage } from "./pages/McpPage";
import { usePort } from "./port/PortContext";
import { workspaceClasses } from "./state/workspaceClasses";
import { activeProject, useShell } from "./state/ShellContext";
import { hasChat, navMaxWidth, showsFocusLauncher, showsTabStrip, tabIsChat, workspaceClosed } from "./state/shellReducer";
import { useT } from "@officedex/ui-shared/i18n";
import "./app.css";
import "./styles/ua-baseline.css";
import "./styles/workspace-v11.css";
import "./styles/workspace-v12.css";
import "./styles/attention.css";
import "./styles/workspace-structure.css";
import "./styles/ppt-skills.css";
import "./styles/mcp.css";
import "./styles/outer-typography.css";
import "./styles/sidebar-resize.css";
import { draftModelFromTask, sectionProgress } from "./editor/draftStage/draftModel";
import "./styles/product.css";
import "./styles/typography.css";
import "./chrome/sidebar.css";
import "./chrome/scrollbars.css";

/**
 * The shell — OD-UI-1.2 (r10).
 *
 *   ┌──────────────┬───────────────────┬──────────────────────────────┐
 *   │ ● ● ●  ▯  ⌂  │ conversation   ▢ ⤢│ document tabs      save ⋯  ▯ │ 40
 *   ├──────────────┼───────────────────┼──────────────────────────────┤
 *   │ New chat     │                   │                              │
 *   │ Search       │  messages         │  Home · Local · Assets ·     │
 *   │              │                   │  Settings · a document       │
 *   │ Projects     │                   │                         Dex ●│
 *   │   chats      │  composer         │                              │
 *   │ account   ⚙  │                   │                              │
 *   └──────────────┴───────────────────┴──────────────────────────────┘
 *    244–480 / 0         320–520                    the rest
 *
 * Each column has its own 40px top row; there is no bar across the window, but
 * the rows share one colour (`--dx-titlebar`, 1.0.12 UI-06). The top-left band
 * — traffic lights, then the sidebar switch and the Logo Home tab as one group
 * on its right — is as wide as the sidebar (UI-04): the lights stay put and the
 * group follows the sidebar's edge. With the sidebar hidden the band is 244px.
 *
 * The document host never unmounts. An editor holding unsaved work survives a
 * trip to Home, Assets or Settings: the page is drawn in the same column and
 * the host is hidden, not removed.
 */
export function App({ hostConnection }: { hostConnection?: () => Promise<HostConnection> } = {}) {
  return (
    <AgentProvider>
      <Workspace hostConnection={hostConnection} />
      {hostConnection && <StartupDraftRecovery />}
    </AgentProvider>
  );
}

function Workspace({ hostConnection }: { hostConnection?: () => Promise<HostConnection> }) {
  const installingUpdate = useShellAppUpdate()?.phase === "installing";
  const t = useT();
  const port = usePort();
  const { state, dispatch, activeFile, currentChat, loaded, scope, projects, failedPreviewImport } = useShell();
  const canvas = useCanvas();
  const agent = useAgent();
  const reduceMotion = useReduceMotion();
  const account = useAccount();
  const createOfType = useCreateOfType();
  const { startChat } = useChatEntry();
  const openSearch = useConversationSearch();
  const surface = useCanvasSurface();
  const { selection } = useCanvasSelection();
  const shell = useRef<HTMLDivElement>(null);
  useShellScrollbars(shell);
  const editorWrapper = useRef<HTMLElement>(null);
  const [accountOpen, setAccountOpen] = useState(false);
  const [setupVisible, setSetupVisible] = useState(false);
  const [resizing, setResizing] = useState(false);
  const [sidebarResizing, setSidebarResizing] = useState(false);
  const viewportWidth = useViewportWidth();
  const [featureFlyout, setFeatureFlyout] = useState(false);
  const focus = showsFocusLauncher(state);
  const docked = hasChat(state);
  const unseen = useUnseenOutput(agent.task, (docked && state.panel === "chat") || (focus && state.focusPeek));

  const previousMode = useRef(state.chatMode);
  useLayoutEffect(() => {
    if (previousMode.current === state.chatMode) return;
    previousMode.current = state.chatMode;
    if (document.activeElement !== document.body) return;
    shell.current?.querySelector<HTMLElement>(
      state.chatMode === "focus" ? '[data-act="toggle-focus-peek"]' : '[data-act="toggle-focus"]',
    )?.focus({ preventScroll: true });
  }, [state.chatMode]);

  useEffect(() => {
    if (!focus || !state.focusPeek) return;
    // A click in an isolated Kit iframe moves focus there without bubbling a
    // pointer event into the shell. Do not mistake a window app-switch for it.
    const onBlur = () => {
      if (document.activeElement?.tagName === "IFRAME" && editorWrapper.current?.contains(document.activeElement)) {
        dispatch({ type: "close-focus-peek" });
      }
    };
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, [focus, state.focusPeek, dispatch]);

  const hostSessionId = scope.kind === "conversation" ? scope.conversationId : null;
  const previewed = useRef<string | null>(null);
  useEffect(() => {
    const task = agent.task;
    const autoStage = Boolean(
      task &&
      (task.wordStage ||
        task.wordDraft?.paragraphs.length ||
        task.documentType === "docx" ||
        task.documentType === "xlsx" ||
        (task.documentType === "pptx" && task.steps.some(step =>
          step.calls?.some(call => call.name === "office_create_document")))),
    );
    if (!hostSessionId || task?.conversationId !== hostSessionId || !autoStage ||
        task.artifact || task.finishedAt !== undefined || state.page !== "editor" || state.activeFileId || previewed.current === task.id) return;
    previewed.current = task.id;
    if (!state.stage) dispatch({ type: "enter-stage" });
  }, [agent.task, hostSessionId, state.page, state.stage, state.activeFileId, dispatch]);
  const stageTaskId = hostSessionId && agent.task?.conversationId === hostSessionId &&
    agent.task.documentType === "pptx" ? agent.task.id : undefined;
  const importFailed = failedPreviewImport?.sessionId === hostSessionId && failedPreviewImport.taskId === stageTaskId;
  const watchedStageTaskId = state.page === "editor" && state.stage && !state.activeFileId &&
    !workspaceClosed(state) && !state.demo && !importFailed ? stageTaskId : undefined;
  const [dismissedStage, dismissStage] = useState<string>();
  const { book, doc, previewIssues, slide: stageSlide, slides: stageSlides, advisory: stageAdvisory, epoch: stageEpoch, attemptId: stageAttemptId, resetting: stageResetting } = useHostEditorSession(hostConnection, hostSessionId,
    workspaceClosed(state) || state.demo ? null : activeFile, canvas, stageTaskId, watchedStageTaskId);
  useCanvasDirty(canvas, activeFile?.id ?? null);
  useDocumentDraft(canvas, agent.task, activeFile?.id ?? null, agent.applySuggestion);
  // Home's project picker binds a draft before it becomes the active conversation.
  const folderId = state.page === "home" ? state.homeChat?.folderId : scope.folderId;
  const newChatProjectId = projects.find(project => project.id === folderId && activeProject(project))?.id ?? null;
  useKeyboardShortcuts({
    onNew: () => startChat(newChatProjectId),
    onSearch: openSearch,
    enabled: !setupVisible && !accountOpen,
  });

  /* ---- one-time mounts ---------------------------------------------------- */
  useEffect(() => (shell.current ? mountTooltips(shell.current) : undefined), []);
  useEffect(() => dexFaceSettings({ paused: reduceMotion }), [reduceMotion]);
  const theme = workspaceTheme(state.theme);
  useEffect(() => port.window.setTheme?.(theme), [port, theme]);

  /* ---- a selection made beside a conversation goes to its composer (§19) --- */
  useEffect(() => {
    if (selection && state.chat && state.panel === "assets") dispatch({ type: "set-panel", panel: "chat" });
    if (selection && state.chat && state.dexOpen) dispatch({ type: "set-dex-open", open: false });
  }, [selection, state.chat, state.panel, state.dexOpen, dispatch]);

  /* ---- Hot and fresh features --------------------------------------------- */
  const atHome = state.page === "home";
  useEffect(() => {
    if (atHome) setFeatureFlyout(false);
  }, [atHome]);
  useEffect(() => {
    if (!featureFlyout) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setFeatureFlyout(false);
    };
    const onClick = (event: MouseEvent) => {
      const target = event.target as HTMLElement;
      if (!target.closest("#dx-feature-flyout,#dx-features-toggle,#dx-modal")) setFeatureFlyout(false);
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("click", onClick);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("click", onClick);
    };
  }, [featureFlyout]);
  const featuresExpanded = atHome ? state.featuresVisible : featureFlyout;
  const toggleFeatures = () => {
    if (atHome) {
      dispatch({ type: "set-features", visible: !state.featuresVisible });
      if (!state.featuresVisible) {
        requestAnimationFrame(() =>
          document.querySelector<HTMLElement>("#dx-feature-highlights [data-act=hide-features]")?.focus({ preventScroll: true }),
        );
      }
      return;
    }
    setFeatureFlyout((open) => !open);
  };

  /* ---- what the run is doing to which files -------------------------------- */
  const touched = useMemo(() => filesTouchedBy(agent.task), [agent.task]);
  const running = isRunning(runStateOf(agent.task));

  const onEditor = state.page === "editor";
  const taskRunState = runStateOf(agent.task);
  const taskFailureText = taskRunState === "failed"
    ? agent.task?.steps.find(step => step.calls?.some(call => call.status === "failed"))?.label ||
      agent.task?.error || t("shell.canvas.live.failed")
    : undefined;

  const bookStageKey = book ? `sheet|${book.taskId}|${book.attemptId}` : undefined;
  const hostWorkbookStage = useMemo(() => {
    if (!onEditor || state.demo || activeFile || !book || !bookStageKey ||
        agent.task?.id !== book.taskId || dismissedStage === bookStageKey ||
        (!running && taskRunState !== "failed" && taskRunState !== "complete")) {
      return undefined;
    }
    const draft = draftModelFromTask({ documentType: "xlsx" }, { regions: book.all.map(item => item.region) });
    const sheets = draft?.suite === "sheet" ? draft.sheets : [];
    const sheet = sheets.find(item => item.state === "writing")?.name ?? sheets[0]?.name;
    const rows = sheets.reduce((sum, item) => sum + item.rows.length, 0);
    const done = sheets.filter(item => item.state === "done").length;
    return {
      taskId: book.taskId,
      attemptId: book.attemptId,
      regions: book.all,
      statusText: !sheet ? t("shell.canvas.live.sheet") : sheets.length === 1
        ? t("shell.liveStage.sheetProgress", { sheet, rows })
        : t("shell.liveStage.bookProgress", { done, total: sheets.length, sheet, rows }),
      ...(taskFailureText ? { failureText: taskFailureText } : {}),
      onRetry: () => void agent.retry(book.taskId),
      onClose: () => dismissStage(bookStageKey),
    };
  }, [activeFile, agent, book, bookStageKey, dismissedStage, onEditor, running, state.demo, t, taskFailureText, taskRunState]);

  const draftDocBlocks = useMemo(
    () => (agent.task?.wordDraft ? wordDraftToDocBlocks(agent.task.wordDraft) : []),
    [agent.task?.wordDraft],
  );
  const docStageBlocks = doc && agent.task?.id === doc.taskId && doc.blocks.length > 0 ? doc.blocks : draftDocBlocks;
  const docStageKey = agent.task ? `doc|${agent.task.id}|${doc?.attemptId ?? ""}` : undefined;
  const hostDocumentStage = useMemo(() => {
    if (!onEditor || state.demo || activeFile || !agent.task || !docStageKey ||
        agent.task.conversationId !== hostSessionId || docStageBlocks.length === 0 ||
        dismissedStage === docStageKey || (!running && taskRunState !== "failed" && taskRunState !== "complete")) {
      return undefined;
    }
    let lastBlock = docStageBlocks.at(-1);
    for (let i = docStageBlocks.length - 2; lastBlock && lastBlock.op.kind !== "block" && i >= 0; i--) {
      lastBlock = docStageBlocks[i];
    }
    const section = lastBlock?.op.kind === "block"
      ? (lastBlock.op.section || (lastBlock.op.block.type === "heading" ? lastBlock.op.block.text : undefined))
      : undefined;
    const draft = draftModelFromTask({ documentType: "docx" }, { blocks: docStageBlocks.map(item => item.op) });
    const outline = draft?.suite === "doc" ? draft.outline ?? [] : [];
    const { done, focus } = sectionProgress(draft?.suite === "doc" ? draft.blocks : [], outline);
    return {
      taskId: agent.task.id,
      ...(doc?.attemptId ? { attemptId: doc.attemptId } : {}),
      blocks: docStageBlocks,
      statusText: outline.length >= 2 ? t("shell.liveStage.sectionProgress", { done, total: outline.length, section: outline[focus]! })
        : section ? t("shell.liveStage.docProgress", { section }) : t("shell.canvas.live.doc"),
      ...(taskFailureText ? { failureText: taskFailureText } : {}),
      onRetry: () => void agent.retry(agent.task!.id),
      onClose: () => dismissStage(docStageKey),
    };
  }, [activeFile, agent, dismissedStage, doc?.attemptId, docStageBlocks, docStageKey, hostSessionId, onEditor, running, state.demo, t, taskFailureText, taskRunState]);

  const liveStageTab = useMemo(() => {
    if (!onEditor || !state.stage || activeFile || state.demo) return null;
    const currentConversationId = state.chat?.conversationId ?? null;
    const liveTask =
      agent.task && (!currentConversationId || !agent.task.conversationId || agent.task.conversationId === currentConversationId)
        ? agent.task
        : null;
    return resolveLiveStageTab({
      task: liveTask,
      chatName: currentChat?.name,
      pendingChatName: state.pendingChatName,
      hasPresentationStage: Boolean(stageTaskId),
      workbookRegions: hostWorkbookStage?.regions,
      documentBlocks: hostDocumentStage?.blocks,
      t,
    });
  }, [
    activeFile,
    agent.task,
    currentChat?.name,
    hostDocumentStage?.blocks,
    hostWorkbookStage?.regions,
    onEditor,
    stageTaskId,
    state.chat?.conversationId,
    state.demo,
    state.pendingChatName,
    state.stage,
    t,
  ]);

  // A conversation resumed with no file it can show (1.0.12 §四).
  const chatEmpty = onEditor && state.chat !== null && state.activeFileId === null && !state.stage && !state.demo;
  const closed = workspaceClosed(state);
  const officeEditorOpen = activeFile !== null && activeFile.type !== "image";
  const editorKind = activeFile?.type === "sheet" || hostWorkbookStage ? "sheet" : "other";
  /*
   * The attention border shows while the agent is touching the document on
   * screen, and only then. Waiting for review does not light it: nothing is
   * happening in there any more.
   */
  const attentionActive = !focus && running && onEditor && (activeFile !== null || surface.chrome !== null);

  const classes = workspaceClasses(state).join(" ");

  return (
    <div
      id="shell"
      ref={shell}
      className={[
        "shell",
        reduceMotion ? "dx-reduced" : "",
        resizing ? "dx-resizing" : "",
        sidebarResizing ? "dx-sidebar-resizing" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      data-theme={theme}
      data-page={state.page}
      data-loaded={String(loaded)}
      style={{ "--dx-chat": `${state.chatWidth}px` } as React.CSSProperties}
    >
      <div
        id="dx-workspace"
        className={classes}
        inert={setupVisible || installingUpdate}
        // The expanded sidebar's width (UI-03), clamped to what this window can spare.
        style={{ "--dx-sidebar-width": `${Math.min(state.navWidth, navMaxWidth(viewportWidth))}px` } as React.CSSProperties}
      >
        <Sidebar
          account={account.account}
          newChatProjectId={newChatProjectId}
          onOpenFeatures={toggleFeatures}
          featuresExpanded={featuresExpanded}
          resizing={sidebarResizing || resizing}
          reduceMotion={reduceMotion}
        />

        <SidebarResizer onResizing={setSidebarResizing} />

        {(docked || (focus && state.chat !== null)) && (
          <ConversationPane showUpdatePill={closed} dormant={!docked}
            resizing={resizing || sidebarResizing} reduceMotion={reduceMotion} />
        )}
        {docked && <Splitter onResizing={setResizing} />}

        <main id="dx-content" inert={closed ? true : undefined} onPointerDownCapture={event => {
          if (focus && state.focusPeek && !(event.target as Element).closest(".dx-focus-layer")) {
            dispatch({ type: "close-focus-peek" });
          }
        }}>
          <DocumentTabs workingFileIds={touched.working} stageTab={liveStageTab} showUpdatePill={!closed} />

          {state.page === "home" ? <Home onQuickStart={createOfType} /> : null}
          {state.page === "local" ? <LocalPage /> : null}
          {state.page === "projects" ? <ProjectsPage /> : null}
          {state.page === "assets" ? <AssetsPage /> : null}
          {state.page === "image" ? <ImageCreatePage /> : null}
          {state.page === "skills" ? <SkillsPage /> : null}
          {state.page === "mcps" ? <McpPage /> : null}
          {state.page === "settings" ? <SettingsPage onOpenAccount={() => setAccountOpen(true)} /> : null}
          {chatEmpty ? <ChatEmpty /> : null}

          {/* Hidden rather than unmounted: see the note at the top of this file. */}
          <section
            ref={editorWrapper}
            className="dx-editor-wrapper dx-office-editor shell-workspace"
            data-file-editor={activeFile?.id ?? ""}
            data-editor-mode={state.chat ? "agent" : "editor"}
            data-editor-kind={editorKind}
            hidden={!onEditor || chatEmpty}
          >
            <EditorCanvasHost
              file={activeFile}
              visible={onEditor && !chatEmpty}
              adapter={canvas}
              // A document beside a conversation gets Writer's single-line
              // toolbar; one opened from Local keeps the full ribbon. The tab
              // remembers which (`tabContexts`), so the choice follows the tab.
              toolbarProfile={activeFile && tabIsChat(state, activeFile.id) ? "compact" : "full"}
              fileless={state.demo}
              stage={state.stage}
              hostStage={hostConnection && stageTaskId && !closed
                ? {
                    taskId: stageTaskId,
                    slide: stageSlide,
                    slides: stageSlides,
                    advisory: stageAdvisory,
                    reset: stageResetting,
                    ...(stageEpoch !== undefined && { epoch: stageEpoch }),
                    ...(stageAttemptId !== undefined && { attemptId: stageAttemptId }),
                  }
                : undefined}
              hostWorkbookStage={hostConnection && !closed ? hostWorkbookStage : undefined}
              hostDocumentStage={hostConnection && !closed ? hostDocumentStage : undefined}
              previewIssues={previewIssues}
              stageTask={hostConnection && agent.task?.conversationId === hostSessionId && !state.demo &&
                (!activeFile || activeFile.artifactTaskId === agent.task?.id ||
                  (agent.task?.outcome === "completed" && agent.task.artifact?.fileId === activeFile.id))
                ? agent.task
                : null}
              demoStartedAt={state.demoStartedAt}
              onDemoSuperseded={() => dispatch({ type: "leave-demo" })}
            />
            <ImageWorkspace agent={agent} />
            <AttentionBorder
              active={attentionActive}
              frameEditorEdge={officeEditorOpen}
              reducedMotion={reduceMotion}
            />
            {!focus && !state.localChatOpen && onEditor && officeEditorOpen
              ? <Dex host={editorWrapper} editorKind={editorKind} /> : null}
          </section>
          {focus && <DexLauncher unread={unseen} />}
        </main>

        {/*
          Rendered after `#dx-conversation` and `#dx-content` so Chromium's
          DOM-ordered draggable-region calculation lets both corners' no-drag
          buttons punch through the full-width top drag bars.
        */}
        <GlobalControls />
        {!closed && showsTabStrip(state) && (docked || focus) && <FocusControls />}

        {!atHome && featureFlyout ? (
          <aside id="dx-feature-flyout" data-ui-scope="officedex" aria-label={t("dx.features.title")}>
            <FeatureHighlights
              onHide={() => {
                setFeatureFlyout(false);
                document.getElementById("dx-features-toggle")?.focus({ preventScroll: true });
              }}
            />
          </aside>
        ) : null}
      </div>

      <Layers />
      <ToastHost />
      <UsageNotice />
      <SetupHost onVisibility={setSetupVisible} onAccountChanged={account.refresh} />

      {/*
        The sign-in page covers the window rather than replacing the shell, so
        the open document's editor survives the trip.
      */}
      {accountOpen ? (
        <AccountPage
          onClose={() => setAccountOpen(false)}
          onAccountChanged={account.refresh}
          // A sign-in started from this page ends on Home, not back on the
          // Settings section it was opened from.
          onSignedIn={() => {
            setAccountOpen(false);
            dispatch({ type: "go", page: "home" });
          }}
        />
      ) : null}
    </div>
  );
}

/** The window's width, for the sidebar's limit; follows a resize. */
function useViewportWidth(): number {
  const [width, setWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    const onResize = () => setWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return width;
}
