import { useCallback, useEffect, useRef, useState } from "react";
import { canDeclineWithText } from "@officedex/contracts/approval";

import { usePort } from "../port/PortContext";
import { instructionText, reviewRequestedBy } from "@officedex/ui-shared/requestIntent";
import { requestsDeliverableWithoutOpenFile, requestsNewFile, inferHomeTaskRoute } from "@officedex/ui-shared/homeIntake";
import { translate } from "@officedex/ui-shared/i18n";
import type { AgentMessage, AgentOutlinePage, AgentTask, InputFileReplacement } from "../../shared/uiPort";
import { imageDimensions, imageSizeProblem, imageStyleText, ratioBucket } from "../../shared/imageGeneration";
import { canUseImageBase, hostEditorSessions, hostMediaTextOnly, isWorkbookImageName, registerHostFolderScope } from "../../services/hostSessions";
import { planModeRequested } from "../../services/planMode";
import { revokeApprovalGrant } from "../../services/agent";
import { useShell } from "../state/ShellContext";
import { newConversationId } from "../state/libraryMeta";
import { rememberConfirmedSuggestion } from "./confirmedSuggestions";
import { localPromptTitle } from "./localPromptTitle";
import { useCanvas } from "../canvas/CanvasContext";
import type { ComposerSubmission } from "../composer/Composer";
import type { CanvasAdapter } from "../editor/canvasContract";
import { logShellEvent } from "../port/shellLog";
import { useComposerSettings } from "../composer/useComposerSettings";
import { attempt, reportPortFailure } from "../port/reportPortFailure";
import { startDocumentEditRun, type DocumentEditRunHandle } from "./documentEditRun";
import { toast } from "@officedex/ui-shared/ui";

/**
 * The task for the conversation currently in scope, kept live off the port's
 * event stream. One subscription serves every placement of the presence,
 * because there is only one conversation on screen at a time.
 *
 * Which conversation that is comes from `ShellContext.scope`, not from the
 * folder: a project's chat is addressed by its id, a Local document by the
 * conversation it owns, and a Local document that owns none shows nothing
 * until its first message starts one. Asking the port for "the folder's
 * current conversation" is reserved for a chat that has no id yet — the
 * runtime names those after their first run.
 *
 * Every callback here reports its own failures. Several of these controls have
 * no implementation behind them yet — Pause on anything but a presentation —
 * and the rule is that the button stays where the UI layer put it and says so
 * when pressed, rather than being hidden or quietly doing nothing.
 *
 * ## Two places a message can go
 *
 * Most instructions go to the port, which starts a run in the generation
 * runtime. An instruction aimed at a Word document that is *already open* goes
 * to the editor instead, as exact replacements inside it (`documentEditRun`).
 *
 * The split is not a preference, it is what the two things can do. The runtime
 * regenerates a document from a prompt and hands back a new file; asked to
 * shorten one paragraph it rewrites several thousand words and overwrites the
 * copy the user has open — including whatever they had typed into it. The
 * editor path changes the paragraph.
 *
 * Which one runs is decided by `canvas.canEditDocument()`, so it follows the
 * document on screen rather than a guess made from file metadata: a Word file
 * whose editor failed to mount cannot be edited in place, and says so by
 * answering false, and the message goes the long way round instead.
 */
/**
 * Which in-place editor, if any, this instruction belongs to.
 *
 * A file the agent can change where it stands gets the in-place path; anything
 * else goes to the generation runtime. Two things have to be true at once — the
 * file is the kind that has an in-place editor, and one is mounted for it — and
 * the adapter answers the second because only it knows what is on screen.
 *
 * This used to ask about documents alone (`target?.type === "doc"`), so an
 * instruction about an open deck fell through to the generation runtime:
 * "change slide 3's title" re-authored the whole deck from the prompt, which
 * filled the canvas with a deck being drawn and left the title unchanged. Both
 * editors have had an in-place runner the whole time — Word's
 * `office.docx.edit.v1` and the deck's `office.pptx.plan_js` (`pptxEditRun`) —
 * and neither was reachable for a deck.
 *
 * Pure, so the decision can be tested without rendering the shell.
 */
export function inPlaceEditorFor(
  file: { readonly type?: string } | null,
  canvas: Pick<CanvasAdapter, "canEditDocument" | "editDocument" | "onDraftAction" | "showDraft"> | null,
): "docx" | "pptx" | null {
  if (!file || !canvas?.canEditDocument?.()) return null;
  if (file.type === "doc") return "docx";
  if (file.type === "slides") return "pptx";
  return null;
}

export function hasExplicitFileTargets(submission: Pick<ComposerSubmission, "attachments" | "mentions" | "reference" | "activeFileId">): boolean {
  return submission.attachments.length > 0 || submission.mentions.filter(mention => mention.kind === "file").length > 1 || Boolean(submission.reference && submission.reference.fileId !== submission.activeFileId);
}

function mediaOutput(submission: ComposerSubmission) {
  if (submission.documentType === "img" || submission.imageGeneration) return "img";
  if (submission.documentType) return;
  const instruction = instructionText(submission.text).trim();
  const creation = /^(?:(?:please|can you|could you|would you)\s+)*(?:create|generate|make|draw|render|design|animate)\s+(.+)/i.exec(instruction);
  const deliverable = creation?.[1].split(/\b(?:about|with|using|from|of|for)\b|[.!?\n]/i, 1)[0];
  const format = deliverable?.match(/\b(?:gif|image|picture|poster|banner|illustration|report|document|docx|word|pptx?|powerpoint|slides?|presentation|deck|workbook|spreadsheet|xlsx|excel)\b/i)?.[0];
  const chinese = /^(?:(?:请|帮我|给我|能否|可以)\s*)*(?:新建|创建|生成|制作|绘制|画)\s*([^。！？，\n]+)/.exec(instruction);
  const chineseDeliverable = chinese?.[1].split(/(?:关于|包含|使用|并)/, 1)[0];
  const chineseFormat = chineseDeliverable?.match(/动图|动画图|gif|图片|插画|海报|封面|配图|报告|文档|幻灯片|演示|表格|工作簿/i)?.[0];
  const requested = format ?? chineseFormat ?? "";
  if (/^(?:gif|动图|动画图)$/i.test(requested)) return "gif";
  if (/^(?:image|picture|poster|banner|illustration|图片|插画|海报|封面|配图)$/i.test(requested)) return "img";
}

export function useAgentTask() {
  const port = usePort();
  const canvas = useCanvas();
  const { scopeFolderId, scope, reload, files, setChatMeta, dispatch, state: shellState, chatMeta } = useShell();
  const hostEditor = hostEditorSessions(port.agent);
  const conversationOpen = shellState.chat !== null;
  const kind = scope.kind;
  // A project holds many conversations; the panel shows the addressed one.
  const conversationId = scope.kind === "conversation" ? scope.conversationId : null;
  const fileId = scope.kind === "file" ? scope.fileId : null;
  /** Changes exactly when the conversation on screen does. */
  const scopeKey = `${kind}:${scopeFolderId}:${conversationId ?? fileId ?? ""}`;
  const settings = useComposerSettings();
  const [task, setTask] = useState<AgentTask | null>(null);
  useEffect(() => {
    if (!conversationId || task?.conversationId !== conversationId) return;
    const title = localPromptTitle(task, chatMeta[conversationId]);
    if (title) setChatMeta(conversationId, { localPromptTitle: title });
  }, [conversationId, task, chatMeta, setChatMeta]);

  /**
   * The in-place edit currently on screen, when the last thing that happened
   * was one.
   *
   * Held as state *and* a ref: the state is what the panel renders, the ref is
   * what Stop and Undo reach for. They are pressed from callbacks that were
   * created before the run existed.
   */
  const [localTask, setLocalTask] = useState<AgentTask | null>(null);
  const localRun = useRef<DocumentEditRunHandle | null>(null);
  /** The newest snapshot of the local edit, for handing to the conversation when it ends. */
  const localSnapshot = useRef<AgentTask | null>(null);
  const lastLocalSubmission = useRef<ComposerSubmission | null>(null);
  const documentRequests = useRef(new Map<string, {
    messageId: string; text: string; skillNames?: ComposerSubmission["skillNames"]; mcpServerIds?: ComposerSubmission["mcpServerIds"];
    contextFiles?: { id: string; folderId: string }[];
    generation: { kind: "document"; documentType: "docx" | "xlsx"; appendFileId?: string; generationMode?: "fast" | "plan" };
  }>());
  const localAttempt = useRef(1);
  const [localQueue, setLocalQueue] = useState<Array<{ id: string; input: ComposerSubmission }>>([]);
  const queueRef = useRef(localQueue);
  queueRef.current = localQueue;
  const sendRef = useRef<(input: ComposerSubmission) => Promise<void | boolean>>(async () => {});
  const visibleScope = useRef(scopeKey);
  const scopeVersion = useRef(0);
  if (visibleScope.current !== scopeKey) {
    visibleScope.current = scopeKey;
    scopeVersion.current += 1;
  }
  const visibleFile = useRef(shellState.activeFileId);
  visibleFile.current = shellState.activeFileId;
  const hostLocalSession = useRef<{ scopeKey: string; id: string } | null>(null);
  const localSessions = useRef(new Map<string, { task: AgentTask | null; run: DocumentEditRunHandle | null; queue: typeof localQueue; submission: ComposerSubmission | null; attempt: number }>());
  const rememberQueue = (queue: typeof localQueue) => {
    const session = localSessions.current.get(visibleScope.current);
    if (session) session.queue = queue;
  };
  const takeLocalQueued = () => {
    const [next, ...rest] = queueRef.current;
    queueRef.current = rest;
    setLocalQueue(rest);
    rememberQueue(rest);
    return next;
  };

  useEffect(() => {
    let cancelled = false;
    // A Local document with no conversation of its own has nothing to show.
    // Asking the folder instead is how it came to show the previous file's.
    if (kind === "file") {
      setTask(previous => previous && hostLocalSession.current?.scopeKey === scopeKey &&
        hostLocalSession.current.id === conversationKey(previous) ? previous : null);
      return;
    }
    const releaseFolderScope = !conversationId ? registerHostFolderScope(scopeFolderId) : undefined;
    void (async () => {
      try {
        // The port shows one conversation per folder and keeps its own idea of
        // which. A restored selection, or a move between two conversations of
        // one project, has to tell it — otherwise the panel shows the folder's
        // last conversation under the selected one's name.
        const current = conversationId
          ? await port.agent.openConversation(scopeFolderId, conversationId)
          : await port.agent.current(scopeFolderId);
        if (cancelled) return;
        // A conversation the port has no run for yet answers null. Its first
        // run's event may have landed while this was in flight; that is the
        // conversation, not something to clear.
        setTask((previous) =>
          current ?? (conversationId && previous && conversationKey(previous) === conversationId ? previous : null),
        );
      } catch (reason) {
        if (!cancelled) reportPortFailure(reason);
      }
    })();
    return () => {
      cancelled = true;
      releaseFolderScope?.();
    };
  }, [port, kind, scopeFolderId, conversationId, scopeKey]);

  // A local edit belongs to the conversation it was run in. Changing scope is
  // the user looking somewhere else — another project, or another Local
  // document in the same folder — and what they find there should be that
  // conversation's, not the last document edit wherever it happened.
  useEffect(() => {
    const session = localSessions.current.get(scopeKey);
    localRun.current = session?.run ?? null;
    localSnapshot.current = session?.task ?? null;
    lastLocalSubmission.current = session?.submission ?? null;
    localAttempt.current = session?.attempt ?? 1;
    queueRef.current = session?.queue ?? [];
    setLocalQueue(queueRef.current);
    setLocalTask(session?.task ?? null);
  }, [scopeKey]);

  useEffect(
    () =>
      port.agent.subscribe((event) => {
        // A run that failed, and a limitation the run ran into, are both things
        // the user has to be told. This used to drop each on the floor.
        /*
         * One toast per thing said.
         *
         * This hook is mounted more than once (the agent context, and the
         * image edit target twice), so every error and notice reaches three
         * subscribers and used to be shown three times. The port also reports
         * a failure once per task now, but the module-level guard is what
         * makes the toast count independent of how many surfaces listen.
         */
        if (event.kind === "error") {
          if (!recentToasts.note(`error:${event.message}`)) return;
          toast.error({ content: translate("shell.agentRun.stopped"), description: event.message });
          return;
        }
        if (event.kind === "notice") {
          if (!recentToasts.note(`notice:${event.message}`)) return;
          toast.warning({ content: translate("shell.agentRun.notice"), description: event.message });
          return;
        }
        if (event.kind === "cleared") {
          if (event.folderId !== scopeFolderId) return;
          if (event.conversationId) {
            if (!event.keepBinding && kind === "file" && hostLocalSession.current?.id === event.conversationId) {
              hostLocalSession.current = null;
            }
            setTask(prev => (prev && conversationKey(prev) === event.conversationId ? null : prev));
            return;
          }
          // The folder's panel was emptied. An addressed conversation is not
          // that panel, and a document without one shows nothing anyway.
          if (kind !== "folder") return;
          setTask(null);
          // A finished in-place edit belongs to the conversation just left.
          // One still running keeps its place until it is done.
          if (!isLive(localSnapshot.current)) {
            localRun.current = null;
            setLocalTask(null);
          }
          return;
        }
        if (event.task.folderId !== scopeFolderId) return;
        // A document that owns no conversation has no run to show, whatever
        // else is happening in its folder — Home's run included.
        if (kind === "file" && (hostLocalSession.current?.scopeKey !== scopeKey ||
            hostLocalSession.current.id !== conversationKey(event.task))) return;
        // Another conversation in this folder: the list and the library want
        // it, the panel does not. Addressed by id when the scope has one, by
        // the port's own focus when it does not.
        if (conversationId && conversationKey(event.task) !== conversationId) return;
        // An older run of this conversation: its projection is out of date.
        if (event.focused === false) return;
        setTask(event.task);
      }),
    [port, kind, scopeFolderId, conversationId, scopeKey],
  );

  function isVisibleHostTask(task: AgentTask, activeFileId: string | null) {
    const id = conversationKey(task);
    return visibleFile.current === activeFileId &&
      (visibleScope.current === `conversation:${task.folderId}:${id}` ||
        (hostLocalSession.current?.id === id && hostLocalSession.current.scopeKey === visibleScope.current));
  }

  /*
   * The local edit wins while it is the newest thing in this folder.
   *
   * It is cleared the moment a message goes to the port, so the two can never
   * both be "the current conversation" — what this ordering decides is only
   * what happens to a runtime task that was already finished when the user
   * started editing by hand. That task is history; the edit is now.
   */
  const shown: AgentTask | null = localTask
    ? { ...localTask, history: task ? [...(task.history ?? []), { ...task, history: undefined }] : [], messages: mergeMessages(task?.messages ?? [], localTask.messages), queued: localQueue.map((entry) => ({ id: entry.id, text: entry.input.text })) }
    : task;
  const busy =
    shown?.status === "working" || shown?.status === "reading" || shown?.status === "writing";

  const send = useCallback(
    async (submission: ComposerSubmission & { newConversation?: boolean; conversationId?: string }) => {
      const taskText = submission.text;
      if (!taskText && (submission.skillNames?.length || submission.mcpServerIds?.length)) {
        const tokens = [
          ...(submission.skillNames ?? []).map(name => `/${name}`),
          ...(submission.mcpServerIds ?? []).map(id => `/${id}`),
        ];
        submission = { ...submission, text: tokens.join(" ") };
      }
      if (submission.inputIntent === "steer") {
        if (!task || !hostEditor?.owns(task) || task.id !== submission.steerTurnId ||
            submission.newConversation || submission.attachments.length || submission.mentions.length ||
            submission.reference || submission.documentType || submission.imageGeneration) {
          return attempt(async () => { throw new Error("This message cannot adjust the current turn. Queue it instead."); });
        }
        return attempt(() => hostEditor.intervene(task, submission.text, submission.messageId,
          () => isVisibleHostTask(task, shellState.activeFileId)));
      }
      if (!submission.inputIntent && localRun.current && localSnapshot.current?.question?.allowFreeform) {
        localRun.current.answer({ text: submission.text });
        return;
      }
      if (isLive(localSnapshot.current)) {
        const next = [...queueRef.current, { id: `local-queued:${Date.now()}:${queueRef.current.length}`, input: submission }];
        queueRef.current = next; setLocalQueue(next); rememberQueue(next);
        return;
      }
      if (!submission.inputIntent && !submission.newConversation && task?.status === "awaiting-review" &&
          task.question && canDeclineWithText(task.question) && hostEditor?.owns(task) &&
          submission.folderId === task.folderId &&
          (!submission.conversationId || submission.conversationId === conversationKey(task))) {
        return attempt(() => hostEditor.answer(task, { optionId: "reject", text: submission.text, messageId: submission.messageId },
          () => isVisibleHostTask(task, shellState.activeFileId)));
      }
      const queueTarget = submission.inputIntent === "queue" && task && hostEditor?.owns(task) ? task : undefined;
      const queuedSessionId = queueTarget && conversationKey(queueTarget);
      const startScopeVersion = scopeVersion.current;
      const stillOnTargetScope = (targetFolderId: string, targetConversationId?: string) => {
        const targetScope = targetConversationId ? `conversation:${targetFolderId}:${targetConversationId}` : scopeKey;
        return visibleScope.current === targetScope ||
          (targetScope !== scopeKey && visibleScope.current === scopeKey && scopeVersion.current === startScopeVersion);
      };
      // Only the current document belongs in the editor's target set. Keep
      // read-only sources separate, including on the dedicated generation path.
      const contextFiles: { id: string; folderId: string }[] = [];
      if (hostEditor && submission.contextApplied) {
        const folderId = submission.folderId || scopeFolderId;
        const sources = new Map<string, string>();
        for (const mention of submission.mentions) {
          if (mention.kind !== "file" || mention.id === submission.activeFileId) continue;
          const source = files.find(file => file.id === mention.id);
          if (!source) return attempt(async () => { throw new Error("Reattach the missing reference file."); });
          sources.set(source.id, source.folderId);
        }
        // Preserve the existing standalone attachment editing workflow on Home.
        const standalone = !shellState.activeFileId && !submission.documentType && !sources.size &&
          submission.attachments.length === 1;
        const attachments: ComposerSubmission["attachments"] = [];
        for (const item of submission.attachments) {
          if (standalone || isWorkbookImageName(item.name)) {
            attachments.push(item);
            continue;
          }
          const imported = await attempt(async () => {
            const source = files.find(file => file.id === item.id) ??
              (item.path && await hostEditor.importAttachment(item.path, folderId));
            if (!source) throw new Error("Attach the file again from disk.");
            if (source.id !== submission.activeFileId) sources.set(source.id, source.folderId);
          });
          if (!imported) return false;
        }
        for (const [id, folderId] of sources) contextFiles.push({ id, folderId });
        submission = { ...submission, attachments, mentions: submission.mentions.filter(item =>
          item.kind !== "file" || item.id === submission.activeFileId) };
      }
      const context = submission.contextApplied ? { contextFiles } : {};
      const explicitTargets = hasExplicitFileTargets(submission);
      const target = !explicitTargets && submission.activeFileId
        ? (files.find((file) => file.id === submission.activeFileId) ?? null)
        : null;
      const route = inferHomeTaskRoute({ prompt: taskText, documentType: submission.documentType });
      // Inline skill names can contain "analysis", "report" or "deck". In Auto mode
      // let the workflow inspect sources and ask questions before choosing a file tool.
      const workflow = Boolean(submission.skillNames?.length && !submission.documentType);
      const appendFile = !workflow && target?.type === "sheet" && !submission.documentType && !explicitTargets &&
        /(?:新增|添加|加|插入|新建).{0,24}(?:工作表|子表|[一张个](?:.{0,10})表|sheet)|\b(?:add|insert|create)\b.{0,40}\b(?:worksheet|sheet|tab)\b/iu.test(submission.text) ? target : undefined;
      const newFile = !workflow && (Boolean(submission.documentType || appendFile) ||
        requestsNewFile(taskText) ||
        (!target && !explicitTargets && requestsDeliverableWithoutOpenFile(taskText)) ||
        route.kind === "unsupported_format");
      const outputType = appendFile ? "xlsx" : submission.documentType ?? (route.kind === "generate" ? route.documentType : undefined);
      const media = hostEditor && !contextFiles.length && route.kind !== "unsupported_format" && mediaOutput(submission);
      if (hostEditor && media) {
        const folderId = submission.folderId || scopeFolderId;
        return attempt(async () => {
          const image = submission.imageGeneration;
          if (submission.mentions.length || submission.attachments.length || submission.reference ||
              image?.references?.length || (image?.baseFileId && !canUseImageBase(
                files.find(file => file.id === image.baseFileId && file.folderId === folderId && file.type === "image")?.name))) {
            throw new Error(hostMediaTextOnly);
          }
          const dimension = image && image.ratio !== "auto" ? imageDimensions(image) : undefined;
          if (dimension) {
            const problem = imageSizeProblem(...dimension);
            if (problem) throw new Error(problem);
          }
          const style = image ? imageStyleText(image) : "";
          const rate = media === "gif" ? /(?:^|[^\w.+-])([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*(?:fps\b|frames?\s+per\s+second\b|帧\s*[/／]\s*秒)/i
            .exec(instructionText(submission.text)) : null;
          const fps = rate ? Number(rate[1]) : undefined;
          if (fps !== undefined && (!Number.isInteger(fps) || fps < 4 || fps > 24)) {
            throw new Error("Choose a GIF frame rate from 4 to 24 fps.");
          }
          const existing = queuedSessionId ?? (!submission.newConversation
            ? (submission.conversationId ??
              (media === "img" && task?.documentType === "img" && task.folderId === folderId && task.conversationId === conversationId
                ? conversationId ?? undefined
                : undefined))
            : undefined);
          const prepared = await hostEditor.prepare({
            modelId: submission.modelId,
            key: `${existing ?? scopeKey}:${folderId}:${media}`, sessionId: existing, folderId, documentType: media,
            autoTitle: !(existing && chatMeta[existing]?.name || shellState.pendingChatName),
            title: (existing ? chatMeta[existing]?.name : undefined) || shellState.pendingChatName || submission.text.trim().slice(0, 80),
          });
          const id = conversationKey(prepared);
          const isVisible = () => queueTarget ? isVisibleHostTask(queueTarget, shellState.activeFileId)
            : visibleScope.current === `conversation:${folderId}:${id}`;
          if (!queueTarget) {
            if (!stillOnTargetScope(folderId, existing)) throw new Error("The conversation changed before generation started.");
            dispatch({ type: "resume-chat", chat: { folderId, conversationId: id }, fileId: null, fromRun: true });
            dispatch({ type: "enter-stage" });
          }
          const { messageId, inputIntent } = submission;
          if (media === "gif") {
            await hostEditor.generate(id, submission.text, { kind: "gif", documentType: "gif", ...(fps !== undefined && { fps }) }, isVisible, { messageId, inputIntent, skillNames: submission.skillNames });
            return;
          }
          const longStyle = [...style].length > 64;
          const text = longStyle ? `${submission.text}\n\nImage direction: ${style}` : submission.text;
          const count = Math.min(4, Math.max(1, Math.round(image?.count ?? 1) || 1));
          for (let index = 0; index < count; index += 1) {
            await hostEditor.generate(id, text, {
              kind: "image", documentType: "img",
              ...(image?.baseFileId && { baseFileId: image.baseFileId }),
              ...(dimension && { ratio: ratioBucket(...dimension), size: dimension.join("x") }),
              ...(style && !longStyle && { style }),
            }, isVisible, { inputIntent, skillNames: submission.skillNames, messageId: messageId && (index === 0 ? messageId : `${messageId}-${index}`) });
          }
        });
      }
      if (hostEditor && newFile && !explicitTargets && !submission.imageGeneration &&
          (outputType === "docx" || outputType === "xlsx" || outputType === "pptx")) {
        const folderId = submission.folderId || scopeFolderId;
        const generationMode = submission.generationMode ?? (planModeRequested() ? "plan" : undefined);
        const mode = generationMode ? { generationMode } : {};
        return attempt(async () => {
          const defaults = outputType === "pptx" ? (await port.preferences.read()).defaults : undefined;
          const textOnly = /(?:no|without|do not (?:add|include|create|generate))\s+(?:any\s+)?images?\b|不要(?:添加|生成|包含)?图片|无图片|纯文字/i.test(submission.text);
          const existing = queuedSessionId ?? (submission.newConversation ? undefined : submission.conversationId ?? conversationId ?? undefined);
          const task = await hostEditor.prepare({
            modelId: submission.modelId,
            key: `${existing ?? scopeKey}:${folderId}:${outputType}`, sessionId: existing, folderId, documentType: outputType,
            autoTitle: !(existing && chatMeta[existing]?.name || shellState.pendingChatName),
            title: (existing ? chatMeta[existing]?.name : undefined) || shellState.pendingChatName || submission.text.trim().slice(0, 80),
          });
          const id = conversationKey(task);
          if (!queueTarget) {
            if (!stillOnTargetScope(folderId, existing)) throw new Error("The conversation changed before generation started.");
            dispatch({ type: "resume-chat", chat: { folderId, conversationId: id }, fileId: null, fromRun: true });
            dispatch({ type: "enter-stage" });
          }
          const generation: Parameters<typeof hostEditor.generate>[2] = outputType === "pptx"
            ? { kind: "pptx", documentType: outputType, templateId: submission.pptxTemplate?.id, ...mode,
                includeImages: !textOnly && defaults!.enableImages, ...(defaults!.enableWebSearch && { enableWebSearch: true }) }
            : { kind: "document", documentType: outputType, ...mode, ...(appendFile && { appendFileId: appendFile.id }) };
          const messageId = submission.messageId || crypto.randomUUID();
          if (generation.kind === "document") {
            documentRequests.current.set(id, { messageId, text: submission.text, skillNames: submission.skillNames, mcpServerIds: submission.mcpServerIds, generation, ...context });
          }
          await hostEditor.generate(id, submission.text, generation, () => queueTarget
              ? isVisibleHostTask(queueTarget, shellState.activeFileId)
              : visibleScope.current === `conversation:${folderId}:${id}`, { ...submission, messageId, ...context });
        });
      }
      const hostFile = hostEditor && canvas?.executeClientTool
        ? files.find(file => file.id === submission.activeFileId && file.folderId === scopeFolderId)
        : undefined;
      const hostType = hostFile?.type === "doc" ? "docx" : hostFile?.type === "sheet" ? "xlsx" :
        hostFile?.type === "slides" ? "pptx" : undefined;
      const workbookImageIds = new Set(hostType === "xlsx" ? files.filter(file => file.type === "image").map(file => file.id) : []);
      const hasOtherFile = (id: string) => submission.mentions.some(item => item.kind === "file" && item.id !== id &&
          !workbookImageIds.has(item.id)) ||
        submission.attachments.some(item => item.id !== id && !workbookImageIds.has(item.id) &&
          !(hostType === "xlsx" && isWorkbookImageName(item.name))) ||
        Boolean(submission.reference && submission.reference.fileId !== id);
      if (hostEditor && hostFile && hostType && !newFile && !submission.imageGeneration &&
          !submission.newConversation && !hasOtherFile(hostFile.id)) {
        // TODO(focus editing): present DOCX edits as native revisions with
        // accept/reject; mark affected PPTX thumbnails and offer per-run undo.
        // Focus mode currently uses the same in-place editor tools as the dock.
        return attempt(async () => {
          const existingId = queuedSessionId ?? submission.conversationId ?? conversationId ?? undefined;
          const validateWorkbookImage = (id: string) => {
            const image = files.find(candidate => candidate.id === id);
            if (image?.type !== "image" || image.folderId !== scopeFolderId || !isWorkbookImageName(image.name)) {
              throw new Error("Choose a PNG, JPEG or GIF from this workbook's project.");
            }
          };
          let turn = submission;
          if (hostType === "xlsx") {
            for (const mention of submission.mentions) {
              if (mention.kind === "file" && mention.id !== hostFile.id) validateWorkbookImage(mention.id);
            }
            const attachments = [];
            for (const item of submission.attachments) {
              if (item.id === hostFile.id || workbookImageIds.has(item.id)) {
                if (item.id !== hostFile.id) validateWorkbookImage(item.id);
                attachments.push(item);
              } else {
                if (!item.path) throw new Error("This image is unavailable. Attach it again from disk or choose it from this project.");
                const image = await hostEditor.importWorkbookImage(item.path, scopeFolderId);
                attachments.push({ id: image.id, name: image.name, size: item.size });
              }
            }
            turn = { ...submission, attachments };
          }
          const task = await hostEditor.prepare({
            modelId: submission.modelId,
            key: existingId ?? scopeKey, sessionId: existingId, folderId: scopeFolderId,
            autoTitle: !(existingId && chatMeta[existingId]?.name || shellState.pendingChatName),
            title: (existingId ? chatMeta[existingId]?.name : shellState.pendingChatName) || hostFile.name,
            documentType: hostType,
          });
          const id = conversationKey(task);
          const isVisible = () => isVisibleHostTask(task, hostFile.id);
          if (!isVisible() && (visibleScope.current !== scopeKey || visibleFile.current !== hostFile.id)) {
            throw new Error("The document or conversation changed. Reopen it and try again.");
          }
          localRun.current = null;
          localSnapshot.current = null;
          setLocalTask(null);
          if (id !== conversationId) {
            if (conversationOpen) {
              if (conversationId) {
                dispatch({ type: "resume-chat", chat: { folderId: scopeFolderId, conversationId: id }, fileId: hostFile.id, fromRun: true });
              } else {
                if (shellState.pendingChatName) setChatMeta(id, { name: shellState.pendingChatName });
                dispatch({ type: "adopt-conversation", folderId: scopeFolderId, conversationId: id });
              }
            } else {
              if (kind === "file") hostLocalSession.current = { scopeKey, id };
              if (conversationId) setChatMeta(conversationId, { fileId: undefined });
              setChatMeta(id, { folderId: scopeFolderId, fileId: hostFile.id, createdAt: Date.now() });
            }
          }
          const { question } = task;
          if (!submission.inputIntent && question?.allowFreeform) await hostEditor.answer(task, { text: submission.text }, isVisible);
          else await hostEditor.send(id, hostFile.id, { ...turn, ...context }, isVisible);
        });
      }

      if (hostEditor) {
        return attempt(async () => {
          if (route.kind === "unsupported_format") throw new Error("Choose a supported output format.");
          const folderId = submission.folderId || scopeFolderId;
          const existing = queuedSessionId ?? (submission.newConversation ? undefined : submission.conversationId ?? conversationId ?? undefined);
          const document = files.find(file => file.id === submission.activeFileId && file.folderId === folderId);
          if (submission.activeFileId && !document) throw new Error("Reopen the document before sending.");
          const attachments = [];
          for (const item of submission.attachments) {
            const file = files.find(candidate => candidate.id === item.id && candidate.folderId === folderId)
              ?? (item.path ? await hostEditor.importAttachment(item.path, folderId) : undefined);
            if (!file) throw new Error("Attach the file again from this project.");
            attachments.push({ ...item, id: file.id, name: file.name });
          }
          const task = await hostEditor.prepare({
            modelId: submission.modelId,
            key: existing ?? scopeKey, sessionId: existing, folderId,
            autoTitle: !(existing && chatMeta[existing]?.name || shellState.pendingChatName),
            title: (existing ? chatMeta[existing]?.name : undefined) || shellState.pendingChatName || submission.text.trim().slice(0, 80) || "Chat",
          });
          const id = conversationKey(task);
          if (!queueTarget) {
            if (!stillOnTargetScope(folderId, existing)) throw new Error("The conversation changed before sending.");
            if (document) setChatMeta(id, { folderId, fileId: document.id, createdAt: Date.now() });
            dispatch({ type: "resume-chat", chat: { folderId, conversationId: id }, fileId: document?.id ?? null, fromRun: true });
          }
          const isVisible = () => isVisibleHostTask(task, queueTarget ? shellState.activeFileId : document?.id ?? null);
          if (!submission.inputIntent && task.question?.allowFreeform) await hostEditor.answer(task, { text: submission.text }, isVisible);
          else await hostEditor.send(id, document?.id, { ...submission, attachments, ...context }, isVisible);
        });
      }

      /*
       * Which conversation this message joins.
       *
       * An addressed one is named outright. A Local document without one gets
       * its own here, before anything is sent, and the id is recorded against
       * the file so the next open of that document finds the same thread.
       * Home's own draft leaves the id to the runtime; a project's draft chat
       * written on Home (1.0.12 §一) names the id it was given at New chat.
       */
      let addressed: string | undefined = submission.conversationId ?? conversationId ?? undefined;
      if (kind === "file" && fileId) {
        addressed = newConversationId();
        setChatMeta(addressed, { folderId: scopeFolderId, fileId, createdAt: Date.now() });
      }
      const addressing = addressed ? { conversationId: addressed } : {};
      const addressedScope = addressed ? `conversation:${scopeFolderId}:${addressed}` : scopeKey;
      const isVisible = () => visibleScope.current === scopeKey || visibleScope.current === addressedScope;

      const editableAs = newFile ? null : inPlaceEditorFor(target, canvas);
      /*
       * Which way this instruction went, and why.
       *
       * Whether a message edits the open file or starts a run is a decision
       * made from two inputs the user cannot see — what is on the canvas right
       * now, and whether the composer was aimed at a file — and getting it
       * wrong is invisible from the outside: the wrong path still succeeds, it
       * just rewrites the deck instead of changing slide 2. A packaged build
       * offers no console, so this is the only record that would let the next
       * report be diagnosed from a file rather than from a screenshot.
       */
      logShellEvent("agent.routing", {
        targetFileId: target?.id ?? null,
        targetType: target?.type ?? null,
        inPlace: editableAs,
        // `null` here with a file in mind means the canvas had something else
        // mounted — a run's stage, or an editor that is still coming up.
        canvasCanEditInPlace: Boolean(canvas?.canEditDocument?.()),
      });
      if (!submission.imageGeneration && !submission.newConversation && submission.mentions.filter((mention) => mention.kind === "file").length < 2 && editableAs && target && canvas) {
        // One at a time. A second instruction into the same document while the
        // first is mid-`apply` would capture a scope the first one is holding,
        // and the editor would reject whichever arrived second.
        localRun.current?.abort();
        if (lastLocalSubmission.current !== submission) localAttempt.current = 1;
        lastLocalSubmission.current = submission;
        const folderId = submission.folderId || scopeFolderId;
        let finishedLocal: AgentTask | null = null;
        const localSession = { task: null as AgentTask | null, run: null as DocumentEditRunHandle | null, queue: queueRef.current, submission, attempt: localAttempt.current };
        localSessions.current.set(scopeKey, localSession);
        localSessions.current.set(addressedScope, localSession);
        const run = startDocumentEditRun(
          {
            canvas,
            onTask: (next) => {
              next.attempt = localSession.attempt;
              finishedLocal = next;
              localSession.task = next;
              if (isVisible()) {
                localSnapshot.current = next;
                setLocalTask(next);
              }
            },
          },
          {
            instruction: submission.text,
            requireReview: settings.value.permission !== "full" || reviewRequestedBy(submission.text),
            folderId: submission.folderId || scopeFolderId,
            fileId: target.id,
            fileName: target.name,
            documentType: editableAs,
            ...(submission.reference ? { reference: submission.reference } : {}),
          },
        );
        localSession.run = run;
        localRun.current = run;
        await run.done;
        /*
         * The edit is part of the conversation. Handed to the port once it is
         * over, so the thread still has it after the next message goes to the
         * runtime — and the runtime is told it happened.
         */
        const finished = finishedLocal as AgentTask | null;
        if (finished?.messages.length) {
          await attempt(() => port.agent.recordExchange({ folderId, ...addressing, messages: finished.messages }));
        }
        // The document changed under the library's feet: the editor wrote it,
        // so nothing else knows its size or its modified time has moved.
        await reload();
        if (isVisible() && finished?.outcome !== "stopped") {
          const next = takeLocalQueued();
          if (next) void sendRef.current(next.input);
        }
        return;
      }

      localRun.current?.abort();
      localRun.current = null;
      localSnapshot.current = null;
      localSessions.current.delete(scopeKey);
      localSessions.current.delete(addressedScope);
      setLocalTask(null);
      /*
       * Creating a Word, Excel or PowerPoint file from a conversation opens
       * its draft on the right straight away (1.0.12 §一, §四): the run's stage
       * is that file's editor until the file exists, and the finished file
       * replaces it in place rather than arriving as a tab beside Assets.
       * Only an explicit ask counts — an output type, a template, or the
       * words for a new file — never the fallback guess every prompt gets.
       */
      const createsOffice =
        !submission.imageGeneration &&
        (submission.documentType ? submission.documentType !== "img" : requestsNewFile(submission.text));
      if (createsOffice && canvas && conversationOpen) dispatch({ type: "enter-stage" });
      await attempt(() =>
        port.agent.send({
          ...submission,
          ...(explicitTargets ? { activeFileId: null } : {}),
          ...addressing,
          modelId: settings.value.selectedModelId,
          permission: settings.value.permission,
        }),
      );
      while (queueRef.current.length) {
        const next = takeLocalQueued();
        if (next) await attempt(() => port.agent.send({ ...next.input, ...addressing,
          modelId: settings.value.selectedModelId, permission: settings.value.permission }));
      }
    },
    [
      port,
      canvas,
      files,
      task,
      reload,
      kind,
      fileId,
      conversationId,
      scopeFolderId,
      scopeKey,
      setChatMeta,
      settings.value.selectedModelId,
      settings.value.permission,
      dispatch,
      conversationOpen,
      hostEditor,
      chatMeta,
      shellState.pendingChatName,
      shellState.activeFileId,
    ],
  );

  sendRef.current = send;

  const rejectSuggestion = useCallback(async (id: string) => {
    if (await attempt(async () => {
      if (!port.agent.rejectSuggestion) throw new Error("Reject is unavailable in this runtime.");
      await port.agent.rejectSuggestion(id);
    })) await reload();
  }, [port, reload]);
  const suggestionChanges = useCallback(async (id: string) => {
    if (!port.agent.suggestionChanges) throw new Error("Review is unavailable in this runtime.");
    return port.agent.suggestionChanges(id);
  }, [port]);

  const applySuggestion = useCallback(
    async (id: string) => {
      /*
       * An in-place edit has nothing to apply — it was applied when it ran.
       *
       * The card withdraws itself after an undo so this should be unreachable,
       * but "should be unreachable" is how the port ends up being asked for an
       * artifact that was never written, and answering with
       * `NotImplementedError("agent.applySuggestion")` would blame the wrong
       * thing entirely.
       */
      if (localRun.current?.suggestionId === id) return;
      // Applying marks the target file dirty, so the tab dot and status bar
      // have to be re-read from the port rather than guessed at. Only worth
      // doing if the call actually went through.
      if (await attempt(() => port.agent.applySuggestion(id))) {
        rememberConfirmedSuggestion(id);
        await reload();
      }
    },
    [port, reload],
  );

  const undoSuggestion = useCallback(
    async (id: string) => {
      // An in-place edit owns its own undo — the editor made the change, and
      // only the editor can put it back. Routing this to the port would look
      // for an artifact that was never written.
      if (localRun.current?.suggestionId === id) {
        if (await attempt(() => localRun.current!.undo())) await reload();
        return;
      }
      if (await attempt(() => port.agent.undoSuggestion(id))) await reload();
    },
    [port, reload],
  );

  /**
   * Resolves to whether the run was actually stopped. The composer hands the
   * message back for editing on `true`, and a Stop the port refused must not
   * do that: the run is still going, and a full input turns Stop into Send.
   */
  const stop = useCallback(async (taskId?: string): Promise<boolean> => {
    if (localRun.current) {
      localRun.current.abort();
      return true;
    }
    if (shown && hostEditor?.owns(shown)) {
      return attempt(async () => {
        if ((taskId && taskId !== shown.id) || !isVisibleHostTask(shown, shellState.activeFileId)) {
          throw new Error("The Host turn is no longer on screen.");
        }
        await hostEditor.cancel(shown);
      });
    }
    // The card passes its run's id; the composer's Stop has none and ends
    // whatever the port holds live.
    return attempt(() => port.agent.finish(taskId));
  }, [port, hostEditor, shown, shellState.activeFileId]);

  return {
    task: shown,
    busy,
    hostQueue: shown && hostEditor?.owns(shown) ? {
      change: (messageId: string, command: Parameters<typeof hostEditor.changeQueued>[2]) =>
        attempt(() => hostEditor.changeQueued(shown, messageId, command)),
      remove: (messageId: string) => attempt(() => hostEditor.queue(shown, messageId)),
    } : undefined,
    send,
    revokeApprovalGrant: useCallback(async (grantKey?: string) => {
      if (shown) await attempt(() => revokeApprovalGrant(port.agent, shown, grantKey));
    }, [port, shown]),
    /** Empties the panel; the next message starts a new conversation. */
    newConversation: useCallback(async () => {
      // The panel disables the button while anything runs; this is the same
      // rule for a caller that did not.
      if (isLive(localSnapshot.current)) return;
      await attempt(() => port.agent.startConversation(scopeFolderId));
    }, [port, scopeFolderId]),
    answer: useCallback(
      async (input: { optionId?: string; text?: string; outline?: readonly AgentOutlinePage[] }) => {
        /*
         * A question from an in-place edit is answered here, not by the port.
         *
         * The run is local — it never reached the runtime — so `agent.answer`
         * would be answering a run that does not exist, and the edit would stay
         * blocked on a question the user had already pressed a button for.
         */
        const local = localRun.current;
        if (local) {
          local.answer(input);
          return;
        }
        if (shown?.question && hostEditor?.owns(shown)) {
          await attempt(() => hostEditor.answer(shown, input, () => isVisibleHostTask(shown, shellState.activeFileId)));
          return;
        }
        await attempt(() => port.agent.answer(input));
      },
      [port, hostEditor, shown, shellState.activeFileId],
    ),
    rejectSuggestion,
    suggestionChanges,
    applySuggestion,
    undoSuggestion,
    pause: useCallback(async () => void (await attempt(() => shown && hostEditor?.owns(shown)
      ? hostEditor.control(shown, "pause") : port.agent.pause())), [port, hostEditor, shown]),
    resume: useCallback(async () => void (await attempt(() => shown && hostEditor?.owns(shown)
      ? hostEditor.control(shown, "resume") : port.agent.resume())), [port, hostEditor, shown]),
    retryBatch: useCallback(async (taskId: string) => void (await attempt(async () => { await port.agent.retryBatch?.(taskId); })), [port]),
    retrySource: useCallback(async (taskId: string) => {
      if (!shown || shown.id !== taskId || shown.status !== "done" || busy) return;
      await attempt(async () => {
        if (!hostEditor?.owns(shown)) {
          await port.agent.retry?.(taskId);
          return;
        }
        const fileId = shellState.activeFileId;
        await hostEditor.send(conversationKey(shown), undefined, {
          text: translate("dx.run.retryLookupPrompt"),
          mentions: [],
          attachments: [],
        }, () => isVisibleHostTask(shown, fileId));
      });
    }, [busy, hostEditor, port, shellState.activeFileId, shown]),
    retry: useCallback(async (taskId: string) => {
      if (localSnapshot.current?.id === taskId && lastLocalSubmission.current) {
        localAttempt.current += 1;
        await sendRef.current(lastLocalSubmission.current);
        return;
      }
      const requested = shown?.id === taskId ? shown : shown?.history?.find(run => run.id === taskId);
      if (requested && hostEditor?.owns(requested)) {
        const sessionId = requested.conversationId;
        const request = sessionId && documentRequests.current.get(sessionId);
        if (request && sessionId && requested.id === shown?.id && requested.outcome === "failed" &&
            requested.documentType === request.generation.documentType && requested.sourceMessageId === request.messageId) {
          const retry = { ...request, messageId: crypto.randomUUID() };
          documentRequests.current.set(sessionId, retry);
          const sent = await attempt(() => hostEditor.generate(sessionId, retry.text, retry.generation,
            () => visibleScope.current === `conversation:${requested.folderId}:${sessionId}`, retry));
          if (!sent && documentRequests.current.get(sessionId) === retry) documentRequests.current.set(sessionId, request);
          return;
        }
        reportPortFailure(new Error(requested.error ?? "Check the document before sending another edit."));
        return;
      }
      await attempt(async () => { await port.agent.retry?.(taskId); });
    }, [port, hostEditor, shown]),
    retryWithFile: useCallback(
      async (taskId: string, replacement: InputFileReplacement) =>
        void (await attempt(async () => {
          if (!port.agent.retryWithFile) throw new Error(translate("shell.service.nothingToResume"));
          await port.agent.retryWithFile(taskId, replacement);
        })),
      [port],
    ),
    sendQueued: useCallback(async (taskId: string) => {
      if (localSnapshot.current?.id === taskId) { const next = takeLocalQueued(); if (next) await sendRef.current(next.input); }
      else if (shown?.id === taskId && hostEditor?.owns(shown)) await attempt(() => hostEditor.queue(shown));
      else await attempt(async () => { await port.agent.sendQueued?.(taskId); });
    }, [port, shown, hostEditor]),
    removeQueued: useCallback(async (taskId: string, messageId: string) => {
      if (localSnapshot.current?.id === taskId) {
        queueRef.current = queueRef.current.filter((entry) => entry.id !== messageId); setLocalQueue(queueRef.current); rememberQueue(queueRef.current);
      } else if (shown?.id === taskId && hostEditor?.owns(shown)) await attempt(() => hostEditor.queue(shown, messageId));
      else await attempt(async () => { await port.agent.removeQueued?.(taskId, messageId); });
    }, [port, shown, hostEditor]),
    resumeFailed: useCallback(
      async (taskId: string) => void (await attempt(() => port.agent.resumeFailed(taskId))),
      [port],
    ),
    finish: useCallback(async () => {
      // Finishing a local edit is dismissing it: there is no run left to stop,
      // and the change is already in the document.
      if (localRun.current) {
        localRun.current.abort();
        localRun.current = null;
        localSnapshot.current = null;
        for (const [key, session] of localSessions.current) {
          if (session.task?.id === localTask?.id) localSessions.current.delete(key);
        }
        setLocalTask(null);
        return;
      }
      await attempt(() => port.agent.finish());
    }, [port, localTask]),
    stop,
  };
}

/**
 * The conversation's messages with the in-place edit on screen added.
 *
 * The port also carries a finished edit once it has been recorded, so the two
 * overlap for as long as the edit stays on screen; the id is what they share.
 */
export function mergeMessages(conversation: readonly AgentMessage[], local: readonly AgentMessage[]): AgentMessage[] {
  const seen = new Set(conversation.map((message) => message.id));
  return [...conversation, ...local.filter((message) => !seen.has(message.id))];
}

/**
 * The error and notice messages toasted in the last few seconds.
 *
 * Module-level on purpose: the toast is one per message for the window,
 * however many instances of this hook are mounted (see the subscriber).
 */
export const recentToasts = {
  seen: new Map<string, number>(),
  window: 5000,
  /** Records the message; false when it was already shown inside the window. */
  note(message: string): boolean {
    const now = Date.now();
    for (const [key, at] of this.seen) if (now - at > this.window) this.seen.delete(key);
    if (this.seen.has(message)) return false;
    this.seen.set(message, now);
    return true;
  },
};

function isLive(task: AgentTask | null): boolean {
  return task?.status === "working" || task?.status === "reading" || task?.status === "writing" || Boolean(task?.question);
}

/** The conversation a task belongs to; a run that names none is its own. */
function conversationKey(task: AgentTask): string {
  return task.conversationId ?? task.id;
}
