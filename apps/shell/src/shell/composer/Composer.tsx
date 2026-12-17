import { ArrowUp, ShieldAlert, ShieldCheck, ShieldQuestionMark, Square } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";

import { toast } from "@officedex/ui-shared/ui";
import { translate, useLocale, useT } from "@officedex/ui-shared/i18n";
import { referenceRequests } from "../chrome/useFileActions";
import { useCanvas } from "../canvas/CanvasContext";
import { useCanvasSelection, selectionForFile } from "../canvas/SelectionContext";
import type { PptxTemplateAssetSummary } from "../../shared/pptxTemplates";
import type { AgentTask, Attachment, FileType, McpSnapshot, Mention, SendInput } from "../../shared/uiPort";
import { canUseImageBase, hostEditorSessions, hostMediaTextOnly, isWorkbookImageName } from "../../services/hostSessions";
import { FileIcon, Icon, extensionOf } from "../kit/Icon";
import { openConfirmDialog } from "../kit/dialogs";
import { openModelPicker } from "./ModelPicker";
import { ModelIcon } from "../kit/ProviderIcons";
import { notice, openMenu, type MenuItem } from "../kit/layers";
import { useSessionApprovals } from "../agent/AgentContext";
import { onTemplateUse, openSkills, readyTemplates, takeTemplateUse, useTemplateLibrary } from "../skills/templateLibrary";
import { useShell } from "../state/ShellContext";
import { usePort } from "../port/PortContext";
import { desktopPreload } from "../port/nativeWindow";
import { useDiskDrop } from "../home/useDiskDrop";
import { notBuiltYet } from "../port/reportPortFailure";
import { MentionMenu, isImeKeyEvent, type MentionOption } from "./MentionMenu";
import { SlashTemplateMenu } from "./SlashTemplateMenu";
import { RichComposerInput, type RichComposerChange, type RichComposerHandle } from "./RichComposerInput";
import type { InlineTokenData, TokenRangeTrigger } from "./richComposerSchema";
import {
  promptWithoutTemplate,
  templateReferenceOf,
  type TemplateReference,
} from "./templateReference";
import { openTaskContext, outputLabel } from "./TaskContextDialog";
import { useComposerSettings } from "./useComposerSettings";
import { ComposerQueue, type QueueControls } from "./ComposerQueue";
import { imageEditKey, readImageEdit, writeImageEdit } from "./imageEditRecovery";
import { ImageComposerHeader, ImageSummary, ImageTools } from "../image/composer/ImageTools";
import { ReferenceList, ReferenceStrip } from "../image/composer/ReferenceList";
import { EMPTY_IMAGE_DRAFT, restoreImageDraft, toImageGenerationInput, type ImageDraft } from "../image/composer/imageDraft";
import { useComposerFillRequests } from "../image/composerFill";
import { useImageBesideDocument, useImageEditTarget } from "../image/useImageEditTarget";
import { ImageAsideNotice } from "../image/composer/ImageAsideNotice";
import "./composer.css";
import "../image/composer/imageComposer.css";

export type ComposerPlacement = "home" | "task" | "floating";

const MAX_ATTACHMENTS = 10;
const MAX_BYTES = 20 * 1024 * 1024;

/**
 * What this message will produce, as the user states it.
 *
 * `auto` is the historical behaviour and stays the default: the runtime reads
 * the instruction and picks a type. It is a heuristic, though, and Home's own
 * "Write a document" prompt is a case it gets wrong — no word in "Draft a
 * project plan covering goals, milestones, owners and risks" matches the
 * document rule, so it fell through to the settings default and the document
 * button produced a deck. A stated type is not a hint; it is the answer.
 *
 * The three types are the ones `SendInput.documentType` carries, which is in
 * turn the three the generate runtime accepts from this shell.
 */
type OutputChoice = "auto" | FileType;

const DOCUMENT_TYPES: Record<FileType, NonNullable<SendInput["documentType"]>> = {
  doc: "docx",
  sheet: "xlsx",
  slides: "pptx",
  image: "img",
};

/** Everything a half-written message carries, not just its words. */
interface Draft {
  missing?: string[];
  text: string;
  /** ProseMirror document JSON for Agent mode (preserves inline atomic nodes). */
  docJson?: Record<string, unknown>;
  /** Submission text derived from ProseMirror doc (template stripped; skill/mcp/mention kept inline). */
  submissionText?: string;
  /** Non-template body presence derived from ProseMirror doc. */
  hasTaskBody?: boolean;
  /** Mentions attached via Task context dialog (top chips) or image mode. */
  mentions: Mention[];
  /** Mentions inserted inline as ProseMirror `@file` / `@folder` atomic nodes. */
  inlineMentions?: Mention[];
  attachments: Attachment[];
  /** Undefined follows the open document; null explicitly excludes it. */
  contextTarget?: string | null;
  /** What the user said to make, or "auto" to let the instruction decide. */
  output: OutputChoice;
  mode: "agent" | "image";
  /**
   * The document on screen when image mode was picked, or null when none was.
   *
   * Image mode chosen beside a picture is not a choice about the deck opened
   * after it, and the draft outlives both the tab switch and the panel's
   * remount — so the mode is only honoured beside the file it was picked for.
   */
  modeFileId?: string | null;
  image: ImageDraft;
  /** The PPT template `/Name` in the text stands for (1.0.12 §五). */
  template?: TemplateReference | null;
  skillNames?: string[];
  mcpServers?: Array<{ id: string; name: string }>;
}

function mergeMentions(inline: Mention[] | undefined, context: Mention[]): Mention[] {
  if (!inline?.length) return context;
  if (!context.length) return inline;
  const seen = new Set<string>();
  const merged: Mention[] = [];
  for (const item of [...inline, ...context]) {
    const key = `${item.kind}:${item.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }
  return merged;
}

const EMPTY_DRAFT: Draft = { text: "", mentions: [], attachments: [], output: "auto", mode: "agent", image: EMPTY_IMAGE_DRAFT, template: null };

/**
 * Half-written messages, per placement, for as long as the tab is open.
 *
 * Docking the panel, floating it or going to Home unmounts one composer and
 * mounts another, and everything typed went with it — the prototype kept a
 * `drafts[kind]` for exactly this. Module scope rather than persisted state:
 * an unsent message is not worth restoring after a restart, but losing it
 * because a panel moved is the app throwing away the user's typing.
 *
 * The whole draft, because keeping only the string was worse than keeping
 * nothing. `mentions` and `attachments` were plain component state, so coming
 * back to Home restored text reading "@MO sales forecast.xlsx" with no mention
 * behind it: the message still looked like it carried the file and silently
 * did not, and the attachments were gone without even a chip left to notice.
 */
/** What the model button says when no configuration is picked: the official one's name. */
const OFFICIAL_MODEL_NAME = "OfficeDex";

const drafts = new Map<string, Draft>();
type ApprovalMode = NonNullable<SendInput["approvalMode"]>;
const APPROVAL_MODE_STORAGE_KEY = "officedex.shell.approval-modes";
const VALID_APPROVAL_MODES = new Set<ApprovalMode>(["ask", "auto", "full"]);

function loadPersistedModes(): Map<string, ApprovalMode> {
  const map = new Map<string, ApprovalMode>();
  try {
    const raw = typeof localStorage === "undefined" ? null : localStorage.getItem(APPROVAL_MODE_STORAGE_KEY);
    if (!raw) return map;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return map;
    for (const [scope, mode] of Object.entries(parsed)) {
      if (typeof mode === "string" && VALID_APPROVAL_MODES.has(mode as ApprovalMode)) {
        map.set(scope, mode as ApprovalMode);
      }
    }
  } catch {
    /* storage unavailable */
  }
  return map;
}

function savePersistedModes(map: Map<string, ApprovalMode>) {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(APPROVAL_MODE_STORAGE_KEY, JSON.stringify(Object.fromEntries(map)));
  } catch {
    /* storage unavailable */
  }
}

const projectModes = loadPersistedModes();
const modeChanges = new EventTarget();
const subscribeModes = (notify: () => void) => {
  modeChanges.addEventListener("change", notify);
  return () => modeChanges.removeEventListener("change", notify);
};
const imageDraftUpdates = new EventTarget();
const pendingImageSends = new Set<string>();

/**
 * Whether a placement's kept draft for `draftKey` holds anything the user put
 * there — text, a reference, an attachment, an output choice. Empty drafts are
 * not kept, so presence is the answer. New chat reuses an untouched draft chat
 * and must never take over one the user has started writing (1.0.12 §一).
 */
export function hasComposerDraft(placement: ComposerPlacement, draftKey: string): boolean {
  return drafts.has(`${placement}:${draftKey}`);
}

/**
 * Forgets every kept draft.
 *
 * Exists for tests. The map is module state, so one test's half-written message
 * is the next one's starting value — which was survivable while it held a
 * string and is not now that it holds chips.
 */
export function resetComposerDrafts(): void {
  drafts.clear();
  lastSent = null;
  lastSentImageKey = undefined;
  restoredByStop = null;
}

/**
 * The message that started the run now going, exactly as it sat in the input.
 *
 * An Enter pressed too early sends a half-written message, and Stop used to be
 * the end of it: the words were in the transcript, not in the input, so fixing
 * one typo meant typing the whole thing again. Stop now puts them back — the
 * way the send took them, chips and attachments included — so the fix is an
 * edit and a second Enter.
 *
 * Module scope for the same reason as `drafts`, and more so: the commonest
 * slip is on Home, whose composer is gone by the time Stop is pressed from the
 * task panel's. Cleared when the run ends on its own, so a Stop pressed on some
 * later run — one started by a quick reply or a retry — does not bring back an
 * old message.
 */
let lastSent: Draft | null = null;
let lastSentImageKey: string | undefined;

/**
 * The message Stop put back, until something else happens to it.
 *
 * Continuing the stopped run from its card sends that same request again, and
 * the copy in the input then looked like a second, unsent task — one Enter
 * from a duplicate (UX28-09). When a run starts while the input still holds
 * exactly what Stop restored, that copy has been sent and is cleared; anything
 * the user typed over it is theirs and stays.
 */
let restoredByStop: Draft | null = null;

const sameMessage = (left: Draft, right: Draft) =>
  left.text === right.text &&
  left.mentions.length === right.mentions.length &&
  left.mentions.every((mention, index) => mention.kind === right.mentions[index]?.kind && mention.id === right.mentions[index]?.id) &&
  left.attachments.length === right.attachments.length &&
  left.attachments.every((attachment, index) => attachment.id === right.attachments[index]?.id);

/** Everything the composer gathers; the caller adds model and permission. */
export type ComposerSubmission = Pick<
  SendInput,
  "text" | "folderId" | "mentions" | "attachments" | "activeFileId" | "reference" | "documentType" | "imageGeneration" | "pptxTemplate" | "skillNames" | "mcpServerIds" | "generationMode" | "approvalMode" | "messageId" | "inputIntent" | "steerTurnId"
> & { contextApplied?: boolean; modelId?: string };

export interface WorkflowStarterFill {
  token: InlineTokenData;
  prompt: string;
  selectSubstring?: string;
}

export interface ComposerProps {
  placement: ComposerPlacement;
  dormant?: boolean;
  /**
   * What the half-written message belongs to — a conversation, a document.
   * Drafts are kept per object (OD-UI-1.2 §02), so a message begun in one
   * conversation is still there on the way back and never shows up in another.
   */
  draftKey?: string;
  /**
   * Starts in image mode and stays there: the image creator's composer. Home's
   * "AI image" opens that page rather than switching this control's mode.
   */
  imageOnly?: boolean;
  /** True while a task is running, which turns an empty Send into Stop. */
  busy?: boolean;
  canStop?: boolean;
  task?: AgentTask | null;
  queueControls?: QueueControls;
  onSend: (submission: ComposerSubmission) => void | boolean | Promise<void | boolean>;
  /**
   * Stops the run. Resolving to `false` says it did not stop, and the message
   * that started it stays out of the input.
   */
  onStop?: () => void | boolean | Promise<void | boolean>;
  /**
   * Hands the parent a function that types into this composer.
   *
   * Home's quick prompts need to *fill* the input rather than send — the
   * prototype's whole point there is that you edit the suggestion before it
   * goes out. Lifting `text` into the parent to achieve that would make every
   * keystroke on Home a parent re-render, and the docked and floating
   * placements would pay for a feature only the hero uses.
   *
   * The second argument sets the output type along with the words. A quick
   * prompt is a whole intent — "Write a document" says the type out loud, and
   * leaving it to be re-derived from the sentence is what made that button
   * produce a deck.
   *
   * Wrap the callback in `useCallback`: it is an effect dependency, and a new
   * identity each render re-registers on every keystroke.
   */
  onRegisterFill?: (fill: (text: string, output?: FileType | "image") => void) => void;
  /**
   * Hands Home a callback that applies a starter workflow card into the
   * ProseMirror composer: inserts the inline `/skill` or `/template` token and
   * an editable starter prompt (preserving custom user text when present).
   */
  onRegisterWorkflowFill?: (fill: (starter: WorkflowStarterFill) => void) => void;
  /**
   * Hands the caller a way to switch image mode on and off without touching
   * the words — Home's "Create an image" is a mode, not a suggested sentence.
   */
  onRegisterImageMode?: (set: (on: boolean) => void) => void;
  /** Told whenever image mode turns on or off, so Home can retitle itself. */
  onImageModeChange?: (on: boolean) => void;
  /**
   * The task beside this composer is making a picture. Every message from here
   * is then a change to it, so the composer stays in image mode and cannot be
   * switched out of it.
   */
  imageTask?: boolean;
}

/**
 * One composer, three placements — OD-CHAT-2026.09.
 *
 * Home, the project conversation and the Dex panel over a document are the
 * same component at three widths. Top to bottom: what the message refers to
 * (when anything), the text, then one row of tools: context and permissions
 * on the left, model and send controls on the right. An empty
 * input beside a running task turns Send into Stop in the same 32px circle.
 *
 * Container 24px radius with 8px padding; the text sits 4px further in. The
 * text box grows from 56 to 200px and then scrolls. Focus shows as the
 * container's neutral border; there is no colour glow or halo (1.0.12 UI-09),
 * and the textarea inside has no outline of its own.
 *
 * The image creator keeps the interface it already had (§18: "AI image 保留
 * 既有图像创作界面"); that branch of this component is unchanged.
 */
export function Composer(props: ComposerProps) {
  const { state, activeFile, scopeFolderId } = useShell();
  const suggestedTarget = useImageEditTarget();
  const folderId = props.placement === "task" ? state.chat?.folderId : scopeFolderId;
  const recoveryKey = props.placement !== "home" && state.page === "editor" && !state.stage &&
    activeFile?.type === "image" && activeFile.folderId === folderId && canUseImageBase(activeFile.name) &&
    suggestedTarget?.source === "open" && suggestedTarget.fileId === activeFile.id
    ? imageEditKey(folderId, activeFile.id) : undefined;
  return <ComposerInput key={recoveryKey ?? "ordinary"} {...props} recoveryKey={recoveryKey} suggestedTarget={suggestedTarget} />;
}

function ComposerInput({ placement, draftKey = "", dormant = false, imageOnly = false, busy = false, canStop = busy, task, queueControls, onSend, onStop, onRegisterFill, onRegisterWorkflowFill, onRegisterImageMode, onImageModeChange, imageTask = false, recoveryKey, suggestedTarget }: ComposerProps & {
  recoveryKey?: string;
  suggestedTarget: ReturnType<typeof useImageEditTarget>;
}) {
  const { state, folders, files, activeFile, scopeFolderId, dispatch } = useShell();
  const t = useT();
  const port = usePort();
  const settings = useComposerSettings();
  const canvas = useCanvas();
  const { selection, clear: clearSelection } = useCanvasSelection();
  const inputId = useId();
  const locale = useLocale();
  const approvalScope = (placement === "task" ? state.chat?.folderId : scopeFolderId) ?? "";
  const approvalMode = useSyncExternalStore(subscribeModes, () => projectModes.get(approvalScope) ?? "auto");
  function setApprovalMode(mode: ApprovalMode) {
    projectModes.set(approvalScope, mode);
    savePersistedModes(projectModes);
    modeChanges.dispatchEvent(new Event("change"));
  }
  const approvalOptions = [
    { value: "ask", icon: ShieldQuestionMark, label: t("dx.composer.approvalAsk"), detail: t("dx.composer.approvalAskDesc") },
    { value: "auto", icon: ShieldCheck, label: t("dx.composer.approvalAuto"), detail: t("dx.composer.approvalAutoDesc") },
    { value: "full", icon: ShieldAlert, label: t("dx.composer.approvalFull"), detail: t("dx.composer.approvalFullDesc") },
  ] as const;
  const memoryKey = recoveryKey ?? `${placement}:${draftKey}`;
  const providers = port.models.providers;
  const conversation = placement === "home" ? undefined : task?.conversationId;
  const modelScope = conversation ?? memoryKey;
  const [choice, setChoice] = useState<{ scope: string; id: string }>();
  const [switching, setSwitching] = useState(false);
  const pinnedModelId = choice?.scope === modelScope ? choice.id : conversation ? task?.modelId : undefined;
  const modelId = pinnedModelId ?? settings.value.selectedModelId;
  const selectedModel = settings.models.find(model => model.id === modelId);
  const unavailable = Boolean(providers && settings.models.length && !selectedModel);
  useEffect(() => {
    if (choice && (choice.scope !== modelScope || (conversation && task?.modelId === choice.id))) setChoice(undefined);
  }, [choice, modelScope, conversation, task?.modelId]);
  const [storageFailed, setStorageFailed] = useState(false);

  const [draft, setDraft] = useState<Draft>(() => {
    const saved = drafts.get(memoryKey) ?? (recoveryKey ? readImageEdit(recoveryKey) : undefined);
    return saved ? { ...EMPTY_DRAFT, ...saved, image: restoreImageDraft(saved.image) } : EMPTY_DRAFT;
  });
  /** The draft as of the last write, so several in one event build on each other. */
  const latestDraft = useRef(draft);
  const { text, mentions, attachments, output, image } = draft;
  useLayoutEffect(() => {
    if (!recoveryKey) return;
    const refresh = () => {
      latestDraft.current = drafts.get(recoveryKey) ?? EMPTY_DRAFT;
      setDraft(latestDraft.current);
    };
    imageDraftUpdates.addEventListener(recoveryKey, refresh);
    return () => imageDraftUpdates.removeEventListener(recoveryKey, refresh);
  }, [recoveryKey]);
  /*
   * "New image instead", for a version the shell picked rather than one the
   * user opened. Held as the file it was said about, so it lapses by itself
   * when a newer version lands or a picture is opened — the choice was about
   * that one picture, not a standing preference.
   */
  const [declinedTarget, setDeclinedTarget] = useState<string | null>(null);
  const editTarget =
    suggestedTarget && !(suggestedTarget.source === "latest" && suggestedTarget.fileId === declinedTarget)
      ? suggestedTarget
      : null;
  const declined = suggestedTarget && !editTarget ? suggestedTarget : null;
  const imageAside = useImageBesideDocument();
  /**
   * A document open in the editor — never on Home, where nothing is.
   *
   * The panel's task is the *folder's* latest, not the open file's. Open a
   * deck in a folder whose last run made a picture, and `imageTask` is still
   * true: without this, "summarise this deck" was locked into image mode and
   * went to the image model as a brief, with the deck left untouched.
   */
  const documentOnScreen = placement !== "home" && activeFile !== null && activeFile.type !== "image";
  /*
   * Beside an image task the mode is not a choice. Anything typed there is a
   * change to the picture on screen; letting it fall back to Agent would send
   * it down the document path, which has no idea what to do with an image.
   * Unless what is on screen is a document: then the message is about that.
   */
  const forcedImage =
    imageOnly || (placement !== "home" && (editTarget !== null || (imageTask && !documentOnScreen)));
  /*
   * Picked beside something else — a picture, the workspace, another file —
   * and now looking at a document: the message is about the document.
   */
  const staleImage = draft.mode === "image" && documentOnScreen && (draft.modeFileId ?? null) !== activeFile?.id;
  const mode: Draft["mode"] = forcedImage ? "image" : staleImage ? "agent" : draft.mode;
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionRange, setMentionRange] = useState<{ from: number; to: number } | null>(null);
  /*
   * `/` and the PPT templates it offers: Home and a conversation, not Dex over
   * a Local document (1.0.12 §五 keeps that entry as it is).
   */
  const templatesHere = placement !== "floating";
  const { snapshot: templateSnapshot } = useTemplateLibrary(port);
  const ready = readyTemplates(templateSnapshot);
  const [slash, setSlash] = useState<TokenRangeTrigger | null>(null);
  const template = draft.template ?? null;
  const skillNames = mode === "agent" ? draft.skillNames ?? [] : [];
  const selectedMcps = mode === "agent" ? draft.mcpServers ?? [] : [];
  const selectedMcpIds = selectedMcps.map(item => item.id);
  const allMentions = mergeMentions(mode === "agent" ? draft.inlineMentions : undefined, mentions);
  const [skills, setSkills] = useState<Array<{ name: string; description: string }>>([]);
  const [mcpSnapshots, setMcpSnapshots] = useState<McpSnapshot[]>([]);
  const slashOpen = slash !== null;
  useEffect(() => {
    if (!slashOpen || !port.listSkills) return;
    let active = true;
    port.listSkills().then(items => { if (active) setSkills(items); }, error => {
      if (active) { setSkills([]); notice(String(error)); }
    });
    return () => { active = false; };
  }, [slashOpen, port.listSkills]);
  useEffect(() => {
    if (!slashOpen || !port.mcp) return;
    let active = true;
    port.mcp.snapshot(false).then(({ servers }) => { if (active) setMcpSnapshots(servers); }, () => {
      if (active) setMcpSnapshots([]);
    });
    return () => { active = false; };
  }, [slashOpen, port.mcp]);
  /** True while a speech recogniser is running — see `dictate`. */
  const [listening, setListening] = useState(false);

  // Every write to the draft goes through here so what is kept cannot drift
  // from what is on screen — the parts are saved together or not at all.
  //
  // The kept copy is written here, as the call is made, and not from inside the
  // state update. Sending a conversation's first message gives it an id, which
  // re-keys this composer: it is replaced in the same commit, its queued
  // updates are dropped with it, and a write that waited for them left the
  // message that had just gone out — attachments included — as the draft of
  // the next new chat in that project.
  function patchDraft(patch: (current: Draft) => Partial<Draft>) {
    const next = { ...latestDraft.current, ...patch(latestDraft.current) };
    latestDraft.current = next;
    const empty = !next.text && next.mentions.length === 0 && !next.inlineMentions?.length && next.attachments.length === 0 && next.contextTarget === undefined &&
      next.output === "auto" && next.mode === "agent" && !next.template && !next.skillNames?.length && !next.mcpServers?.length;
    if (empty && !recoveryKey) drafts.delete(memoryKey);
    else drafts.set(memoryKey, next);
    if (recoveryKey) {
      persistEdit(next);
      imageDraftUpdates.dispatchEvent(new Event(recoveryKey));
    }
    setDraft(next);
  }

  function persistEdit(next: Draft) {
    if (!recoveryKey) return;
    const quote = selectionForFile(selection, state.activeFileId);
    const missing = [...(next.missing ?? []), ...next.attachments.map(item => item.name),
      ...next.mentions.map(item => `@${item.label}`), ...next.image.references.map(item => item.name),
      ...(next.template ? [next.template.name] : []), ...(quote && next.text ? [quote.label] : [])];
    setStorageFailed(!writeImageEdit(recoveryKey, { text: next.text, image: next.image, missing }));
  }

  useLayoutEffect(() => {
    if (recoveryKey && latestDraft.current.text) persistEdit(latestDraft.current);
  }, [selection, recoveryKey]);

  /** React's own setState shape — a value or an updater — for one draft field. */
  type Update<T> = T | ((current: T) => T);
  const resolve = <T,>(value: Update<T>, current: T): T =>
    typeof value === "function" ? (value as (previous: T) => T)(current) : value;

  const setText = (value: Update<string>) =>
    patchDraft((current) => ({ text: resolve(value, current.text) }));
  const setMentions = (value: Update<Mention[]>) =>
    patchDraft((current) => ({ mentions: resolve(value, current.mentions) }));
  const setAttachments = (value: Update<Attachment[]>) =>
    patchDraft((current) => ({ attachments: resolve(value, current.attachments) }));
  const setOutput = (value: OutputChoice) => patchDraft(() => ({ output: value }));
  const setMode = (value: Draft["mode"]) =>
    patchDraft(() => ({ mode: value, modeFileId: documentOnScreen ? (activeFile?.id ?? null) : null }));
  const setImage = (patch: Partial<ImageDraft>) => patchDraft((current) => ({ image: { ...current.image, ...patch } }));
  const setTemplate = (template: TemplateReference | null) => patchDraft(() => ({ template }));

  useEffect(() => {
    onRegisterImageMode?.((on) => setMode(on ? "image" : "agent"));
    // `setMode` only calls the state setter; see the fill registration below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onRegisterImageMode]);

  useEffect(() => {
    onImageModeChange?.(mode === "image");
  }, [mode, onImageModeChange]);

  /*
   * "Create another" and "Try again" on the image workspace put words here.
   * Only the composer beside the task listens: Home's belongs to the next task.
   */
  useComposerFillRequests((next) => {
    if (dormant || placement !== "task") return;
    const hasText = latestDraft.current.text.length > 0;
    if (!hasText) {
      if (mode === "image") setText(next);
      else richInputRef.current?.setPlainText(next, true);
    }
    queueMicrotask(() => {
      if (mode === "image") {
        const input = inputRef.current;
        input?.focus();
        if (!hasText) input?.setSelectionRange(next.length, next.length);
      } else {
        richInputRef.current?.focus();
      }
    });
  });

  const inputRef = useRef<HTMLTextAreaElement>(null);
  const richInputRef = useRef<RichComposerHandle>(null);
  // FocusPeek writes to the same draft slot. Leave the live selection and
  // history alone unless the slot actually changed while the dock slept.
  const sleepingDraft = useRef<Draft | undefined>(undefined);
  useLayoutEffect(() => {
    if (recoveryKey) return; // Image edits already subscribe to imageDraftUpdates.
    const saved = drafts.get(memoryKey) ?? EMPTY_DRAFT;
    if (dormant) {
      sleepingDraft.current = saved;
      return;
    }
    const previous = sleepingDraft.current;
    sleepingDraft.current = undefined;
    if (!previous || previous === saved) return;
    latestDraft.current = saved;
    setDraft(saved);
    richInputRef.current?.restoreDraft(saved.docJson, saved.text);
  }, [dormant, memoryKey, recoveryKey]);
  const focusComposerInput = (options?: FocusOptions) => {
    if (mode === "image") inputRef.current?.focus(options);
    else richInputRef.current?.focus(options);
  };
  const composingRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const finishPicker = useRef<(() => void) | null>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const recognitionRef = useRef<{ stop: () => void } | null>(null);

  const scope = folders.find((folder) => folder.id === scopeFolderId) ?? folders[0];
  const targetFileId = placement === "home" ? null : state.activeFileId;
  const openFile = files.find((file) => file.id === targetFileId) ?? null;
  const includeCurrent = targetFileId !== null && (draft.contextTarget === undefined || draft.contextTarget === targetFileId);
  const reference = includeCurrent ? selectionForFile(selection, targetFileId) : null;
  /** What the message asks for, without the template token: a template alone is not a task. */
  const body = mode !== "image" && draft.docJson ? (draft.submissionText ?? "") : promptWithoutTemplate(text, template);
  const hasTaskBody = mode !== "image" && draft.docJson ? Boolean(draft.hasTaskBody) : Boolean(body.length);
  const canSend = Boolean(
    skillNames.length ||
    selectedMcpIds.length ||
    (template ? hasTaskBody : mode !== "image" && draft.docJson ? (hasTaskBody || Boolean(draft.inlineMentions?.length)) : text.trim().length),
  );
  const lastUserInput = useRef("");
  const requestIdentity = useRef<{ key: string; id: string } | undefined>(undefined);
  const sending = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const answeringApproval = placement !== "home" && task?.status === "awaiting-review" &&
    Boolean(task.question && canDeclineWithText(task.question));
  const running = placement !== "home" && !answeringApproval && Boolean(busy || task?.status === "paused" || task?.question);
  const canSteer = Boolean(task?.acceptsSteering && mode !== "image" && output === "auto" &&
    !skillNames.length && !selectedMcpIds.length && !template && !reference && !attachments.length && !allMentions.length);
  const intent = running ? (canSteer ? settings.value.runningInputDefault ?? "steer" : "queue") : undefined;
  const steeringApproval = intent === "steer"
    ? approvalOptions.find(option => option.value === task?.activeApprovalMode)
    : undefined;
  const approval = steeringApproval ?? approvalOptions.find(option => option.value === approvalMode)!;
  const approvalLabel = intent === "steer" && !steeringApproval ? t("shell.cx.steerPermission") : approval.label;
  const approvals = useSessionApprovals(placement === "home" ? null : task);
  const hasSessionGrants = approvals?.grants.some(grant =>
    approval.value === "ask" || (approval.value === "auto" && grant.scope === "mcp"));
  function openPermissions(anchor: HTMLButtonElement) {
    const items: MenuItem[] = [];
    if (approvals?.grants.length) {
      for (const grant of approvals.grants) {
        const label = grant.scope === "routine_edits" ? t("dx.approval.routineEdits")
          : grant.scope === "local_scripts" ? t("dx.approval.localScripts")
          : `${grant.serverName ?? grant.serverId} · ${grant.toolName ?? grant.label}`;
        items.push({ label, description: t("dx.approval.revoke"), onSelect: () => void approvals.revoke(grant.key) });
      }
      items.push({ label: t("dx.approval.reset"), onSelect: () => void approvals.revoke() }, "-");
    }
    items.push(...approvalOptions.map(option => ({
      label: option.label, description: option.detail, leading: <option.icon size={15} strokeWidth={1.5} />,
      checked: approvalMode === option.value, onSelect: () => setApprovalMode(option.value),
    })));
    openMenu(anchor, items, { side: "above", className: "dx-approval-menu",
      heading: approvals?.grants.length ? t("dx.approval.allowedInChat") : t("dx.composer.approvalHeading") });
  }
  const queue = task && queueControls ? <ComposerQueue key={task.conversationId ?? task.id} task={task} controls={queueControls} running={running} /> : null;
  /**
   * The send button doubles as Stop — but never on Home.
   *
   * `busy` is the scope *folder's* task, not one this composer started, and
   * Home's composer is for starting something new. So a run going anywhere in
   * the selected folder turned the hero's main button into Stop the moment the
   * input was empty: a destructive action, with no confirmation, on the first
   * control a new user sees, cancelling work they may not even know about.
   *
   * Home already makes this same exception twice — `reference` and
   * `targetFileId` both refuse to read the workspace from here. `busy` was the
   * one that got missed. Stopping a run stays available where the run is: the
   * task panel, and Home's own task list.
   */
  const stopping = placement !== "home" && canStop && Boolean(onStop) && !canSend;

  /*
   * A run that ends on its own took its message with it — see `lastSent`.
   *
   * Only the busy-to-idle edge counts. Idle on its own proves nothing: the
   * render right after a send is still idle, because the run has not reported
   * in yet, and clearing there would forget the message before Stop could
   * reach it.
   */
  const wasBusy = useRef(busy);
  useEffect(() => {
    if (dormant) {
      wasBusy.current = busy;
      return;
    }
    if (wasBusy.current && !busy) lastSent = null;
    if (!wasBusy.current && busy && restoredByStop && lastSentImageKey === recoveryKey) {
      const restored = restoredByStop;
      restoredByStop = null;
      patchDraft((current) => {
        if (!sameMessage(current, restored)) return {};
        if (current.mode !== "image") queueMicrotask(() => richInputRef.current?.clear());
        return { text: "", docJson: undefined, submissionText: undefined, hasTaskBody: undefined, mentions: [], inlineMentions: undefined, attachments: [] };
      });
    }
    wasBusy.current = busy;
  }, [busy, dormant]);

  async function stop() {
    const sent = lastSent;
    const stopped = await onStop?.();
    if (stopped === false || !sent || lastSentImageKey !== recoveryKey) return;
    // Another message went out while the stop was in flight; that one is now
    // the run, and this one is history.
    if (lastSent !== null && lastSent !== sent) return;
    lastSent = null;
    // Only into an empty input: anything typed while the stop was in flight is
    // newer than the message coming back, and is not the user's to lose.
    let didRestore = false;
    patchDraft((current) => {
      if (current.text.trim() || current.mentions.length > 0 || current.inlineMentions?.length || current.attachments.length > 0) return {};
      restoredByStop = sent;
      didRestore = true;
      return { ...sent, modeFileId: documentOnScreen ? (activeFile?.id ?? null) : null };
    });
    if (didRestore) {
      queueMicrotask(() => {
        if (sent.mode === "image") {
          const input = inputRef.current;
          input?.focus();
          const end = input?.value.length ?? 0;
          input?.setSelectionRange(end, end);
        } else {
          richInputRef.current?.setDoc(sent.docJson, sent.text, true);
          richInputRef.current?.focus();
        }
      });
    }
  }

  /**
   * The file this message would edit, once the stated output type is taken
   * into account.
   *
   * Picking a type is how the user says "a new one, not this one". Without
   * that, a document open in the editor captures every message sent from the
   * panel beside it — including "now write me the summary memo", which would
   * rewrite the document being read rather than produce the memo.
   */
  const editingFileId = includeCurrent && output === "auto" ? targetFileId : null;
  const editingFile = editingFileId ? openFile : null;

  /*
   * Auto-height, capped so a long draft scrolls instead of eating the panel.
   * Measured again when the width changes: the task column opens from zero
   * width, and a placeholder measured mid-animation wraps a word per line and
   * leaves the box at its cap with nothing in it.
   */
  useEffect(() => {
    const input = inputRef.current;
    if (dormant || !input) return;
    // OD-CHAT §2: 56–200 in every placement. The image creator keeps its own.
    const min = mode === "image" ? (placement === "home" ? 88 : 58) : 56;
    const max = mode === "image" ? (placement === "home" ? 220 : 145) : 200;
    const fit = () => {
      input.style.height = "auto";
      input.style.height = `${Math.min(max, Math.max(min, input.scrollHeight))}px`;
      input.style.overflowY = input.scrollHeight > max ? "auto" : "hidden";
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    let width = input.clientWidth;
    const observer = new ResizeObserver(() => {
      if (input.clientWidth === width) return;
      width = input.clientWidth;
      fit();
    });
    observer.observe(input);
    return () => observer.disconnect();
  }, [text, placement, mode, dormant]);

  /*
   * A recogniser outlives the component that started it. Leaving the composer
   * mid-dictation would keep the microphone open with nothing left to receive
   * the transcript — a live mic and no indicator anywhere in the app.
   */
  useEffect(() => () => recognitionRef.current?.stop(), []);

  const lastStarterPromptRef = useRef<string | null>(null);
  useEffect(() => {
    lastStarterPromptRef.current = null;
  }, [memoryKey]);

  useEffect(() => {
    if (!onRegisterWorkflowFill) return;
    onRegisterWorkflowFill((starter) => {
      const apply = () => {
        const result = richInputRef.current?.applyWorkflowStarter({
          token: starter.token,
          prompt: starter.prompt,
          selectSubstring: starter.selectSubstring,
          previousStarterPrompt: lastStarterPromptRef.current,
        });
        if (result?.replaced) {
          lastStarterPromptRef.current = starter.prompt;
        }
      };
      setMentionQuery(null);
      setMentionRange(null);
      setSlash(null);
      if (latestDraft.current.mode === "image") {
        setMode("agent");
        queueMicrotask(apply);
      } else {
        apply();
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onRegisterWorkflowFill]);

  /*
   * Replace, not append: a quick prompt is a different suggestion, not an
   * addition to the one already there. The caret lands at the end so the
   * next thing typed continues the sentence.
   */
  useEffect(() => {
    if (!onRegisterFill) return;
    onRegisterFill((next, output) => {
      if (output === "image") {
        setMode("image");
        setText(next);
      } else {
        if (output) {
          setMode("agent");
          setOutput(output);
        }
        patchDraft(() => ({ text: next, docJson: undefined, submissionText: next, hasTaskBody: Boolean(next.trim()) }));
        richInputRef.current?.setPlainText(next, true);
      }
      setMentionQuery(null);
      setMentionRange(null);
      setSlash(null);
      queueMicrotask(() => {
        if (output === "image" || mode === "image") {
          const input = inputRef.current;
          input?.focus();
          input?.setSelectionRange(next.length, next.length);
        } else {
          richInputRef.current?.focus();
        }
      });
    });
    // `setText` is redefined each render but only ever calls the state setter,
    // so it is safe to leave out — including it would re-register constantly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onRegisterFill]);

  function addAttachments(list: FileList | null, asFolder = false) {
    const incoming = [...(list ?? [])];
    if (incoming.length === 0) return;

    const tooBig = incoming.find((file) => file.size > MAX_BYTES);
    if (tooBig) {
      toast.error(translate("shell.cx.attach.tooBig", { name: tooBig.name }));
      return;
    }

    if (asFolder) {
      if (attachments.length >= MAX_ATTACHMENTS) {
        toast.error(translate("shell.cx.attach.max", { count: MAX_ATTACHMENTS }));
        return;
      }
      const name = incoming[0].webkitRelativePath?.split("/")[0] || translate("shell.cx.attach.uploadedFolder");
      setAttachments((current) => [
        ...current,
        {
          id: crypto.randomUUID(),
          name,
          size: incoming.reduce((total, file) => total + file.size, 0),
          fileCount: incoming.length,
        },
      ]);
      return;
    }

    const room = MAX_ATTACHMENTS - latestDraft.current.attachments.length;
    if (room <= 0) {
      toast.error(translate("shell.cx.attach.max", { count: MAX_ATTACHMENTS }));
      return;
    }
    if (incoming.length > room) toast.info(translate("shell.cx.attach.onlyFirst", { count: room }));
    const desktop = editingFile?.type === "sheet" && hostEditorSessions(port.agent) ? desktopPreload() : undefined;
    const selected = incoming.slice(0, room).map((file) => {
      const path = isWorkbookImageName(file.name) ? desktop?.droppedPath(file) : undefined;
      return { id: crypto.randomUUID(), name: file.name, size: file.size, ...(path && { path }) };
    });
    setAttachments((current) => [...current, ...selected]);
  }

  async function pickNativeAttachments() {
    const before = latestDraft.current.attachments.length;
    const picker = port.pickAttachmentPaths;
    if (picker) {
      const paths = await picker();
      if (paths?.length) attachPaths(paths);
    } else {
      const input = fileInputRef.current;
      if (!input) return false;
      await new Promise<void>((resolve) => {
        finishPicker.current = resolve;
        input.oncancel = () => resolve();
        input.click();
      });
      finishPicker.current = input.oncancel = null;
    }
    return latestDraft.current.attachments.length > before;
  }

  /** Real paths — from the native picker or a drop — which the agent can read. */
  function attachPaths(paths: string[]) {
    const room = MAX_ATTACHMENTS - latestDraft.current.attachments.length;
    if (room <= 0) {
      toast.error(translate("shell.cx.attach.max", { count: MAX_ATTACHMENTS }));
      return;
    }
    if (paths.length > room) toast.info(translate("shell.cx.attach.onlyFirst", { count: room }));
    setAttachments((current) => [
      ...current,
      ...paths.slice(0, room).map((path) => ({
        id: crypto.randomUUID(),
        name: path.split(/[\\/]/).pop() || path,
        size: 0,
        path,
      })),
    ]);
  }

  /*
   * Files dragged in from the desktop are attached by path, which only the
   * port can supply: on the desktop Wails keeps the drop from the webview and
   * reports the paths natively, so the DOM `drop` never arrives. Handling it
   * here left `dragging` set for good, and the drop overlay covered the whole
   * composer — it looked frozen. `dataTransfer.files` would not have helped
   * either; a browser `File` has no path, and pathless attachments are dropped
   * at send.
   */
  const { overlay: dropOverlay, zoneHandlers: dropZone } = useDiskDrop(attachPaths);
  const dragging = dropOverlay !== null;

  function handleInput(value: string, caret: number) {
    setText(value);
    const before = value.slice(0, caret);
    const match = /(?:^|\s)@([^@\n]{0,100})$/.exec(before);
    setMentionQuery(match ? match[1] : null);
    setMentionRange(null);
  }

  function handleRichChange(change: RichComposerChange) {
    const { snapshot, docJson, mention, slash: nextSlash } = change;
    patchDraft(() => ({
      text: snapshot.plainText,
      docJson,
      submissionText: snapshot.submissionText,
      hasTaskBody: snapshot.hasTaskBody,
      template: snapshot.template,
      skillNames: snapshot.skillNames.length ? snapshot.skillNames : undefined,
      mcpServers: snapshot.mcpServers.length ? snapshot.mcpServers : undefined,
      inlineMentions: snapshot.mentions.length ? snapshot.mentions : undefined,
    }));
    setMentionQuery(mention ? mention.query : null);
    setMentionRange(mention ? { from: mention.from, to: mention.to } : null);
    const allowSlash = (templatesHere || port.listSkills || port.mcp) && mode !== "image" && !answeringApproval && !mention;
    setSlash(allowSlash ? nextSlash : null);
  }

  function pickSkill(name: string) {
    richInputRef.current?.insertToken(
      { kind: "skill", id: name, label: name },
      slash ? { from: slash.from, to: slash.to } : undefined,
    );
    setSlash(null);
  }

  function pickMcp(server: McpSnapshot) {
    richInputRef.current?.insertToken(
      { kind: "mcp", id: server.config.id, label: server.config.name },
      slash ? { from: slash.from, to: slash.to } : undefined,
    );
    setSlash(null);
  }

  function openMcpSetup() {
    if (slash) {
      richInputRef.current?.removeRange(slash.from, slash.to);
    }
    setSlash(null);
    dispatch({ type: "go", page: "mcps" });
  }

  /** Puts an inline PPT template token at the `/` range — or at the caret, from Skills' Use. */
  function pickTemplate(picked: PptxTemplateAssetSummary, appendAtEnd = false) {
    if (picked.status !== "ready") return;
    const reference = templateReferenceOf(picked);
    if (mode === "image") {
      patchDraft(() => ({ mode: "agent", template: reference }));
      setSlash(null);
      queueMicrotask(() => {
        richInputRef.current?.insertToken({
          kind: "template",
          id: reference.id,
          label: reference.name,
          version: reference.version,
          localAssetDir: reference.localAssetDir,
        });
      });
      return;
    }
    const replaceRange = appendAtEnd ? undefined : (slash ? { from: slash.from, to: slash.to } : undefined);
    richInputRef.current?.insertToken(
      {
        kind: "template",
        id: reference.id,
        label: reference.name,
        version: reference.version,
        localAssetDir: reference.localAssetDir,
      },
      replaceRange,
    );
    setSlash(null);
  }

  // Skills → Use: the template comes here, to the composer the user came from.
  useEffect(() => {
    if (!templatesHere) return;
    const take = () => {
      const requested = takeTemplateUse();
      if (requested) pickTemplate(requested, true);
    };
    take();
    return onTemplateUse(take);
    // `pickTemplate` reads the latest draft through refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [templatesHere]);

  function pickMention(option: MentionOption) {
    if (option.kind === "upload-files" || option.kind === "upload-folder") {
      setMentionQuery(null);
      setMentionRange(null);
      (option.kind === "upload-folder" ? folderInputRef : fileInputRef).current?.click();
      return;
    }
    const mention = option.mention;
    if (!mention) return;

    if (mode !== "image") {
      const file = mention.kind === "file" ? files.find((entry) => entry.id === mention.id) : undefined;
      const ext = file ? extensionOf(file) : mention.kind === "folder" ? "folder" : "file";
      richInputRef.current?.insertToken(
        { kind: "mention", id: mention.id, label: mention.label, mentionKind: mention.kind, ext },
        mentionRange ?? undefined,
      );
      setMentionQuery(null);
      setMentionRange(null);
      return;
    }

    const input = inputRef.current;
    const caret = input?.selectionStart ?? text.length;
    const before = text.slice(0, caret);
    const start = before.search(/(?:^|\s)@[^@\n]{0,100}$/);
    const head = start < 0 ? before : before.slice(0, start === 0 ? 0 : start + 1);
    const token = `@${mention.label} `;

    setText(`${head}${token}${text.slice(caret)}`);
    setMentions((current) =>
      current.some((entry) => entry.kind === mention.kind && entry.id === mention.id)
        ? current
        : [...current, mention],
    );
    setMentionQuery(null);
    setMentionRange(null);
    queueMicrotask(() => {
      input?.focus();
      const position = head.length + token.length;
      input?.setSelectionRange(position, position);
    });
  }

  function removeMention(mention: Mention) {
    if (mention.kind === "file" && mention.id === openFile?.id) patchDraft(() => ({ contextTarget: null }));
    setMentions((current) => current.filter((entry) => entry !== mention));
    if (mode === "image") {
      setText((current) => current.split(`@${mention.label}`).join("").replace(/ {2,}/g, " "));
    } else {
      richInputRef.current?.removeTokensBy((token) => token.kind === "mention" && token.id === mention.id);
    }
  }

  // The Enter that confirms an IME candidate must stay inside the IME. WebKit
  // (Wails) fires compositionend before that keydown, so isComposing is already
  // false there — keyCode 229 is what still marks it.
  function onCompositionStart() {
    composingRef.current = true;
  }

  function onCompositionEnd() {
    composingRef.current = false;
  }

  function draftMetrics(current: Draft) {
    const curMode: Draft["mode"] = forcedImage ? "image" : (current.mode === "image" && documentOnScreen && (current.modeFileId ?? null) !== activeFile?.id) ? "agent" : current.mode;
    const curTemplate = current.template ?? null;
    const curSkillNames = curMode === "agent" ? current.skillNames ?? [] : [];
    const curMcpIds = curMode === "agent" ? (current.mcpServers ?? []).map(item => item.id) : [];
    const curAllMentions = mergeMentions(curMode === "agent" ? current.inlineMentions : undefined, current.mentions);
    const curBody = curMode !== "image" && current.docJson ? (current.submissionText ?? "") : promptWithoutTemplate(current.text, curTemplate);
    const curHasTaskBody = curMode !== "image" && current.docJson ? Boolean(current.hasTaskBody) : Boolean(curBody.length);
    const curCanSend = Boolean(
      curSkillNames.length ||
      curMcpIds.length ||
      (curTemplate ? curHasTaskBody : curMode !== "image" && current.docJson ? (curHasTaskBody || Boolean(current.inlineMentions?.length)) : current.text.trim().length),
    );
    return { curMode, curTemplate, curSkillNames, curMcpIds, curAllMentions, curBody, curHasTaskBody, curCanSend };
  }

  function handleRichSubmitKey(modified: boolean) {
    const m = draftMetrics(latestDraft.current);
    const curStopping = placement !== "home" && canStop && Boolean(onStop) && !m.curCanSend;
    if (m.curTemplate && !m.curHasTaskBody && !m.curSkillNames.length && !m.curMcpIds.length && !curStopping) {
      notice(t("dx.composer.templateNeedsTask"));
      return;
    }
    if (curStopping) return;
    const curCanSteer = Boolean(task?.acceptsSteering && m.curMode !== "image" && latestDraft.current.output === "auto" &&
      !m.curSkillNames.length && !m.curMcpIds.length && !m.curTemplate && !reference && !latestDraft.current.attachments.length && !m.curAllMentions.length);
    const curIntent = running ? (curCanSteer ? settings.value.runningInputDefault ?? "steer" : "queue") : undefined;
    const alternate = running && settings.value.enterToSend && modified && curCanSteer;
    void submit(alternate ? (curIntent === "steer" ? "queue" : "steer") : curIntent);
  }

  function handleRecallHistory() {
    const previous = lastUserInput.current || task?.messages.slice().reverse().find(message =>
      message.role === "user" && !task.queued?.some(queued => queued.id === message.id))?.text;
    if (previous) {
      richInputRef.current?.setPlainText(previous, true);
    }
  }

  function onInputKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (isImeKeyEvent(event.nativeEvent) || composingRef.current) return;
    if (event.key === "ArrowUp" && !text && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
      mentionQuery === null && slash === null) {
      const previous = lastUserInput.current || task?.messages.slice().reverse().find(message =>
        message.role === "user" && !task.queued?.some(queued => queued.id === message.id))?.text;
      if (previous) {
        event.preventDefault();
        setText(previous);
        queueMicrotask(() => inputRef.current?.setSelectionRange(previous.length, previous.length));
      }
      return;
    }
    if (event.key !== "Enter" || event.shiftKey) return;
    const modified = event.metaKey || event.ctrlKey;
    if (!settings.value.enterToSend && !modified) return;
    event.preventDefault();
    if (stopping) return;
    const alternate = running && settings.value.enterToSend && modified && canSteer;
    void submit(alternate ? (intent === "steer" ? "queue" : "steer") : intent);
  }

  async function submit(inputIntent: SendInput["inputIntent"] = intent) {
    const currentDraft = latestDraft.current;
    const m = draftMetrics(currentDraft);
    const curStopping = placement !== "home" && canStop && Boolean(onStop) && !m.curCanSend;
    if (curStopping) {
      await stop();
      return;
    }
    if (!m.curCanSend || unavailable || switching || currentDraft.missing?.length || sending.current || composingRef.current) return;
    if (!recoveryKey && !hostEditorSessions(port.agent)) {
      await sendDraft(inputIntent);
      return;
    }
    sending.current = true;
    setSubmitting(true);
    try { await sendDraft(inputIntent); }
    finally { sending.current = false; setSubmitting(false); }
  }

  async function sendDraft(inputIntent: SendInput["inputIntent"]) {
    const currentDraft = latestDraft.current;
    const { curMode, curTemplate, curSkillNames, curMcpIds, curAllMentions, curBody } = draftMetrics(currentDraft);
    const curText = currentDraft.text;
    const curAttachments = currentDraft.attachments;
    const curOutput = currentDraft.output;
    const curImage = currentDraft.image;
    const curIncludeCurrent = targetFileId !== null && (currentDraft.contextTarget === undefined || currentDraft.contextTarget === targetFileId);
    const curEditingFileId = curIncludeCurrent && curOutput === "auto" ? targetFileId : null;

    if (!answeringApproval && curMode === "image" && hostEditorSessions(port.agent) &&
        (curImage.references.length || curAllMentions.length || curAttachments.length || reference ||
          (placement !== "home" && editTarget && !canUseImageBase(files.find(file => file.id === editTarget.fileId)?.name)))) {
      notice(hostMediaTextOnly);
      return;
    }
    // The template is fixed as it is now; one removed or re-learning since it
    // was chosen is not silently swapped for something else.
    const chosen = curTemplate ? ready.find((entry) => entry.id === curTemplate.id) : null;
    if (!answeringApproval && curTemplate && !chosen) {
      notice(t("dx.composer.templateGone"));
      return;
    }

    let quoted = reference;
    if (reference && canvas?.resolveSelection) {
      try {
        const resolved = await canvas.resolveSelection();
        if (resolved && resolved.fileId === reference.fileId) quoted = resolved;
      } catch {
        // Keep the label-only reference.
      }
    }

    // An inherited default is not an explicit pick. The Host resolves it atomically
    // when creating the session, even if another client changed it since render.
    if (providers && !pinnedModelId) void settings.refresh();
    const submission: ComposerSubmission = {
      ...(providers && pinnedModelId && { modelId: pinnedModelId }),
      ...(hostEditorSessions(port.agent) && curMode !== "image" && { approvalMode }),
      ...(queueControls && inputIntent && { inputIntent }),
      ...(queueControls && inputIntent === "steer" && task && { steerTurnId: task.id }),
      text: answeringApproval ? curText.trim() : curBody,
      ...(curSkillNames.length && !answeringApproval ? { skillNames: curSkillNames } : {}),
      ...(curMcpIds.length && !answeringApproval ? { mcpServerIds: curMcpIds } : {}),
      folderId: scope?.id ?? "",
      mentions: curAllMentions,
      attachments: curAttachments,
      activeFileId: !answeringApproval && curMode === "image" ? null : curEditingFileId,
      ...(currentDraft.contextTarget !== undefined && curMode !== "image" &&
        (openFile !== null || curAllMentions.some((mention) => mention.kind === "file") || curAttachments.length > 0 || curOutput !== "auto") &&
        { contextApplied: true }),
      ...(curOutput === "auto" ? {} : { documentType: DOCUMENT_TYPES[curOutput] }),
      ...(curMode === "image" ? {
        documentType: "img" as const,
        imageGeneration: toImageGenerationInput(curImage, curText.trim(), placement === "home" ? null : editTarget?.fileId ?? null),
      } : {}),
      ...(quoted
        ? { reference: { fileId: quoted.fileId, label: quoted.label, text: quoted.text } }
        : {}),
      // A new deck in the template's style (§五): the snapshot as it is now.
      ...(curTemplate && chosen
        ? {
            documentType: "pptx" as const,
            generationMode: "fast" as const,
            pptxTemplate: { id: chosen.id, version: chosen.version, localAssetDir: chosen.localAssetDir },
          }
        : {}),
    };

    const nativeHost = hostEditorSessions(port.agent);
    if (nativeHost) {
      const key = JSON.stringify(submission);
      if (requestIdentity.current?.key !== key) requestIdentity.current = { key, id: crypto.randomUUID() };
      submission.messageId = requestIdentity.current.id;
    }
    const sendKey = recoveryKey || (nativeHost ? `host:${memoryKey}` : undefined);
    if (sendKey) {
      if (pendingImageSends.has(sendKey)) return;
      const submitted = drafts.get(memoryKey);
      pendingImageSends.add(sendKey);
      try {
        if (await onSend(submission) === false) return;
      } catch (error) {
        notice(error instanceof Error ? error.message : String(error));
        return;
      } finally {
        pendingImageSends.delete(sendKey);
      }
      requestIdentity.current = undefined;
      if (drafts.get(memoryKey) !== submitted) return;
    }
    // Kept whole, before any of it is cleared, so Stop can put it back.
    lastUserInput.current = submission.text;
    if (!submission.inputIntent) lastSent = currentDraft;
    lastSentImageKey = recoveryKey;
    restoredByStop = null;
    setText("");
    setMentions([]);
    setAttachments([]);
    // Back to auto: a stated type belongs to the message that stated it. Left
    // sticky, one "New document" would silently turn every later instruction
    // typed beside an open file into a new file.
    setOutput("auto");
    // The references went with the picture they were for; the look (ratio,
    // style, camera) is kept, since the next version usually wants the same.
    if (mode === "image") setImage({ references: [] });
    // "New image instead" was about this message.
    setDeclinedTarget(null);
    if (placement === "home") setMode("agent");
    setMentionQuery(null);
    setMentionRange(null);
    setTemplate(null);
    patchDraft(() => ({
      docJson: undefined,
      submissionText: undefined,
      hasTaskBody: undefined,
      inlineMentions: undefined,
      skillNames: undefined,
      mcpServers: undefined,
      contextTarget: undefined,
    }));
    lastStarterPromptRef.current = null;
    richInputRef.current?.clear();
    setSlash(null);
    // The quote went with the message; leaving it up would make the next one
    // look like it is about the same passage.
    if (reference) clearSelection();
    // A picture asked for beside a document is a new thing, not a change to
    // that document: step off it the way Home does, so "Creating your image"
    // has the canvas instead of waiting behind the deck.
    // The mode goes with it: coming back to the deck is coming back to Agent.
    if (!answeringApproval && mode === "image" && documentOnScreen) {
      patchDraft(() => ({ modeFileId: null }));
      dispatch({ type: "enter-stage" });
    }
    if (!sendKey) await onSend(submission);
  }

  /**
   * Speech to text, with the fact that it is listening on screen.
   *
   * It used to run entirely in the dark: pressing the mic opened the
   * browser's permission flow, sat silent for as long as it took, and then
   * appended a sentence to whatever was in the box. Nothing said a recogniser
   * was running, nothing said one had failed, and there was no way to call it
   * off — so a mic pressed by accident could only be waited out.
   *
   * The handle lives in a ref because the second press has to reach the same
   * recogniser the first one started.
   */
  function dictate() {
    if (recognitionRef.current) {
      // `stop` still delivers whatever was heard so far, which is what someone
      // pressing a live mic button means by it.
      recognitionRef.current.stop();
      return;
    }

    type Recognition = {
      lang: string;
      interimResults: boolean;
      maxAlternatives: number;
      onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
      onerror: (() => void) | null;
      onend: (() => void) | null;
      start: () => void;
      stop: () => void;
    };
    const speech = window as unknown as {
      SpeechRecognition?: new () => Recognition;
      webkitSpeechRecognition?: new () => Recognition;
    };
    const Constructor = speech.SpeechRecognition ?? speech.webkitSpeechRecognition;
    if (!Constructor) {
      notBuiltYet("dictate", translate("shell.cx.dictateUnavailable"));
      return;
    }
    const recognition = new Constructor();
    recognition.lang = navigator.language || "en-US";
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;
    recognition.onresult = (event) => {
      const transcript = event.results[0]?.[0]?.transcript?.trim();
      if (!transcript) return;
      if (mode === "image") setText((current) => `${current}${current ? " " : ""}${transcript}`);
      else richInputRef.current?.insertTextAtCaret(transcript, true);
    };
    /*
     * `onend` fires however the session finished — a result, an error, the
     * recogniser's own silence timeout — so it is the one place that can
     * honestly clear the listening state. Clearing it in `onresult` alone would
     * leave the button pulsing after a recogniser that simply heard nothing.
     */
    recognition.onend = () => {
      recognitionRef.current = null;
      setListening(false);
    };
    recognition.onerror = () => toast.error(translate("shell.cx.dictateFailed"));
    try {
      recognition.start();
      recognitionRef.current = recognition;
      setListening(true);
    } catch {
      toast.error(translate("shell.cx.dictateFailed"));
    }
  }

  /*
   * A file picked from a menu elsewhere ("Reference") joins the message being
   * written here. Only the composer beside the work listens; on Home it is the
   * hero's, because that is the only one there is.
   */
  useEffect(
    () =>
      referenceRequests.subscribe((fileId) => {
        const file = files.find((entry) => entry.id === fileId);
        if (!file) return;
        if (mode === "image") {
          setMentions((current) =>
            current.some((entry) => entry.kind === "file" && entry.id === file.id)
              ? current
              : [...current, { kind: "file", id: file.id, label: file.name }],
          );
          inputRef.current?.focus();
        } else {
          richInputRef.current?.ensureToken({
            kind: "mention",
            id: file.id,
            label: file.name,
            mentionKind: "file",
            ext: extensionOf(file),
          });
        }
      }),
    // `setMentions` only calls the state setter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [files, mode],
  );

  /** The "add" button: which files this message may use, and what it should make. */
  function chooseContext(anchor?: HTMLElement | null) {
    const folderNames = new Map(folders.map((folder) => [folder.id, folder.name]));
    openTaskContext({
      anchor,
      files,
      folderNameOf: (file) => folderNames.get(file.folderId),
      currentFile: openFile,
      initial: {
        includeCurrent: Boolean(openFile && includeCurrent),
        fileIds: mentions.filter((mention) => mention.kind === "file" && mention.id !== openFile?.id).map((mention) => mention.id),
        attachments,
        output,
      },
      provider: selectedModel?.provider ?? "",
      pathOf: port.files.pathOf ? (id) => port.files.pathOf!(id) : undefined,
      onChooseFromDisk: pickNativeAttachments,
      focusComposer: () => focusComposerInput({ preventScroll: true }),
      onChange: (next) => {
        const ids = openFile && next.includeCurrent ? [...next.fileIds, openFile.id] : next.fileIds;
        const hasHomeContext = next.fileIds.length > 0 || next.attachments.length > 0 || next.output !== "auto";
        patchDraft((current) => ({
          contextTarget: openFile ? (next.includeCurrent ? openFile.id : null) : (hasHomeContext ? null : undefined),
          mentions: [
            ...current.mentions.filter((mention) => mention.kind !== "file"),
            ...ids.flatMap((id): Mention[] => {
              const file = files.find((entry) => entry.id === id);
              return file ? [{ kind: "file", id, label: file.name }] : [];
            }),
          ],
          output: next.output,
          attachments: next.attachments,
        }));
      },
    });
  }

  function chooseModel(anchor: HTMLElement) {
    if (providers) {
      openModelPicker(anchor, {
        models: settings.models, selected: modelId,
        manage: () => dispatch({ type: "go", page: "settings", section: "models" }),
        choose: async id => {
          setSwitching(true);
          try {
            if (conversation) await providers.selectSession(conversation, id);
            setChoice({ scope: modelScope, id });
          } catch { notice(t("dx.provider.switchFailed")); }
          finally { setSwitching(false); }
        },
      });
      return;
    }
    const current = settings.models.find((model) => model.id === settings.value.selectedModelId);
    openMenu(anchor, [
      ...settings.models.map((model) => ({
        label: model.provider ? `${model.name} · ${model.provider}` : model.name,
        leading: <ModelIcon model={model} />,
        checked: model.id === current?.id,
        onSelect: () => {
          if (model.id === current?.id) return;
          if (!current?.removedOnSwitch) {
            void settings.selectModel(model.id);
            return;
          }
          // Leaving this model deletes its endpoint and key, so it gets the
          // question the Models page asks for the same thing, in its words.
          openConfirmDialog({
            title: t("dx.settings.modelUseOfficialTitle"),
            body: <p>{t("dx.settings.modelUseOfficialBody")}</p>,
            action: t("dx.settings.modelUseOfficialAction"),
            onConfirm: async () => void (await settings.selectModel(model.id)),
          });
        },
      })),
      "-",
      { label: t("dx.composer.manageModels"), onSelect: () => dispatch({ type: "go", page: "settings", section: "models" }) },
    ], { side: "above", heading: t("dx.composer.model") });
  }

  /** "@" at the caret, and the mention menu open on it — the @ tool's job. */
  function startMention() {
    const input = inputRef.current;
    const start = input?.selectionStart ?? text.length;
    const end = input?.selectionEnd ?? text.length;
    const gap = start > 0 && !/\s$/.test(text.slice(0, start)) ? " " : "";
    const next = `${text.slice(0, start)}${gap}@${text.slice(end)}`;
    setText(next);
    setMentionQuery("");
    queueMicrotask(() => {
      input?.focus();
      const caret = start + gap.length + 1;
      input?.setSelectionRange(caret, caret);
    });
  }

  /**
   * Quotes the selection — or opens an empty pair at the caret. Words in
   * quotes are what image models read as "draw this text", which is the whole
   * of what the Tт tool promises.
   */
  function quoteSelection() {
    const input = inputRef.current;
    const start = input?.selectionStart ?? text.length;
    const end = input?.selectionEnd ?? text.length;
    const gap = start > 0 && !/\s$/.test(text.slice(0, start)) ? " " : "";
    const picked = text.slice(start, end);
    setText(`${text.slice(0, start)}${gap}"${picked}"${text.slice(end)}`);
    queueMicrotask(() => {
      input?.focus();
      const from = start + gap.length + 1;
      input?.setSelectionRange(from, from + picked.length);
    });
  }

  const imageMode = mode === "image";
  /* The task column is ~300px: Home's two-column prompt and wide strip do not fit it. */
  const compactImage = imageMode && placement !== "home";
  const placeholder = placement === "home"
    ? imageMode ? t("shell.cx.placeholder.homeImage") : t("shell.cx.placeholder.home")
    : imageMode
      ? editTarget ? t("shell.cx.placeholder.imageVersion", { version: editTarget.version }) : t("shell.cx.placeholder.homeImage")
      : t("shell.cx.placeholder.task");

  const hiddenInputs = (
    <>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          addAttachments(event.target.files);
          event.target.value = "";
          finishPicker.current?.();
        }}
      />
      <input
        ref={folderInputRef}
        type="file"
        multiple
        hidden
        // `webkitdirectory` is not in React's HTML typings but is what every
        // engine implements for folder pickers.
        {...{ webkitdirectory: "" }}
        onChange={(event) => {
          addAttachments(event.target.files, true);
          event.target.value = "";
        }}
      />
    </>
  );

  const sendButton = (
    <button
      type="button"
      className={imageMode ? "shell-cx-send" : "dx-send"}
      data-act={stopping ? "task-stop" : "send"}
      aria-keyshortcuts={stopping || slash !== null || mentionQuery !== null ? undefined
        : settings.value.enterToSend ? "Enter" : "Meta+Enter Control+Enter"}
      disabled={submitting || ((!canSend || switching || unavailable || Boolean(draft.missing?.length)) && !stopping)}
      aria-label={t(stopping ? "shell.cx.stop" : intent && queueControls ? `shell.cx.${intent}` : "shell.cx.send")}
      title={t(stopping ? "shell.cx.stop" : intent && queueControls ? `shell.cx.${intent}` : "shell.cx.send")}
      onClick={() => void submit()}
    >
      {imageMode ? (
        stopping ? (
          <Square size={13} fill="currentColor" strokeWidth={0} aria-hidden="true" />
        ) : (
          <ArrowUp size={20} strokeWidth={1.7} aria-hidden="true" />
        )
      ) : (
        <Icon name={stopping ? "Square" : "ArrowUp"} />
      )}
    </button>
  );

  if (imageMode) {
    return (
      <>
      {queue}
      <div
        className={`shell-cx shell-cx--${placement}${dragging ? " is-dragging" : ""} is-image`}
        {...dropZone}
      >
        {compactImage ? (
          <>
            {storageFailed && <p role="alert">{locale === "zh" ? "图片草稿未能保存在此设备上。" : "This image draft could not be saved on this device."}</p>}
            {Boolean(draft.missing?.length) && <div role="group" aria-label={t("dx.composer.context")}>
              <p role="status">{locale === "zh" ? "恢复的草稿需要重新选择或移除以下引用。" : "Reattach or remove these references before sending the recovered draft."}</p>
              {draft.missing?.map((name, index) => <button type="button" key={index}
                aria-label={t("shell.cx.chip.remove", { name })}
                onClick={() => patchDraft(current => ({ missing: current.missing?.filter((_, i) => i !== index) }))}>
                {name} <Icon name="X" />
              </button>)}
            </div>}
            <ImageComposerHeader
              draft={image}
              onChange={setImage}
              target={editTarget}
              declined={declined}
              onDecline={() => setDeclinedTarget(editTarget?.fileId ?? null)}
              onRestore={() => setDeclinedTarget(null)}
              onExit={forcedImage ? undefined : () => setMode("agent")}
              disabled={busy}
            />
            <ReferenceStrip
              references={image.references}
              onChange={(references) => setImage({ references })}
              disabled={busy}
            />
            <textarea
              id={inputId}
              ref={inputRef}
              className="shell-cx-input"
              rows={2}
              value={text}
              aria-label={t("shell.cx.aria.messageAgent")}
              placeholder={placeholder}
              onChange={(event) => handleInput(event.target.value, event.target.selectionStart ?? 0)}
              onCompositionStart={onCompositionStart}
              onCompositionEnd={onCompositionEnd}
              onKeyDown={onInputKeyDown}
            />
          </>
        ) : (
          <div className="shell-ig-prompt-row">
            <ReferenceList
              references={image.references}
              onChange={(references) => setImage({ references })}
              disabled={busy && placement !== "home"}
            />
            <textarea
              id={inputId}
              ref={inputRef}
              className="shell-cx-input"
              rows={2}
              value={text}
              aria-label={placement === "home" ? t("shell.cx.aria.newTask") : t("shell.cx.aria.messageAgent")}
              placeholder={placeholder}
              onChange={(event) => handleInput(event.target.value, event.target.selectionStart ?? 0)}
              onCompositionStart={onCompositionStart}
              onCompositionEnd={onCompositionEnd}
              onKeyDown={onInputKeyDown}
            />
          </div>
        )}

        <ImageSummary draft={image} onChange={setImage} disabled={busy && placement !== "home"} />

        <div className="shell-cx-toolbar">
          <div className="shell-cx-left">
            <ImageTools
              draft={image}
              onChange={setImage}
              onExit={forcedImage ? undefined : () => setMode("agent")}
              onMention={startMention}
              onQuoteText={quoteSelection}
              disabled={busy && placement !== "home"}
              compact={compactImage}
            />
          </div>
          <div className="shell-cx-right">{sendButton}</div>
        </div>

        {dragging ? <div className="shell-cx-drop">{t("shell.cx.drop")}</div> : null}

        <MentionMenu
          open={mentionQuery !== null}
          query={mentionQuery ?? ""}
          folders={folders}
          files={files}
          inputId={inputId}
          onPick={pickMention}
          onClose={() => setMentionQuery(null)}
        />
        {hiddenInputs}
      </div>
      </>
    );
  }

  const kind = placement === "home" ? "home" : placement === "floating" ? "dex" : "chat";

  /*
   * 1.0.12 UI-17: the button names the configuration runs use — "OfficeDex"
   * unless the user picked another — and follows a switch made anywhere. It is
   * the configuration's display name, not a claim about the model underneath.
   */
  const modelName = unavailable ? t("dx.provider.unavailable") : selectedModel?.name || OFFICIAL_MODEL_NAME;
  const modelDisplayLabel = providers ? modelName :
    !selectedModel || selectedModel.id === "official" || modelName === OFFICIAL_MODEL_NAME
      ? t("dx.composer.modelDefault")
      : modelName;

  /*
   * What "this" refers to: the passage selected in the document, with its
   * source and its actual words — never a bare "Selected content" (§17). In a
   * conversation it sits inside the composer, above the text; over a Local
   * document the Dex panel shows it above the composer, so it is drawn outside
   * the box there.
   */
  const quote = reference ? (
    <div
      className={kind === "dex" ? "dx-dex-reference" : "dx-chat-reference"}
      role="group"
      aria-label={t("dx.composer.referenceAria")}
    >
      <header>
        {kind === "chat" && activeFile ? <FileIcon ext={extensionOf(activeFile)} size={16} /> : null}
        <span className="dx-ellipsis" title={reference.label}>
          {reference.label}
        </span>
        <button
          type="button"
          className="dx-ib"
          aria-label={t("dx.composer.removeReference")}
          title={t("dx.composer.removeReference")}
          data-act="remove-selection-reference"
          onClick={() => {
            clearSelection();
            focusComposerInput({ preventScroll: true });
          }}
        >
          <Icon name="X" />
        </button>
      </header>
      {reference.text ? <p>{reference.text}</p> : null}
    </div>
  ) : null;

  const richInput = (
    <RichComposerInput
      ref={richInputRef}
      id={inputId}
      draftKind={kind}
      ariaLabel={t(kind === "home" ? "dx.composer.ariaHome" : kind === "dex" ? "dx.composer.ariaDex" : "dx.composer.ariaChat")}
      // 1.0.12 UI-10: Home describes the task; a conversation and Dex both read "与Dex协作".
      placeholder={t(kind === "home" ? "dx.composer.placeholder" : "dx.composer.placeholderDex")}
      initialDocJson={draft.docJson}
      initialText={text}
      enterToSend={settings.value.enterToSend}
      menuOpen={mentionQuery !== null || slash !== null}
      onChange={handleRichChange}
      onSubmitKey={handleRichSubmitKey}
      onRecallHistory={handleRecallHistory}
      onComposingChange={(composing) => { composingRef.current = composing; }}
    />
  );

  return (
    <>
      {queue}
      {kind === "dex" ? quote : null}
      <div className="dx-composer" data-composer={kind} data-dragging={dragging ? "true" : undefined} {...dropZone}>
        {/* The panel is a picture's conversation; the message is about the document. */}
        {placement !== "home" && imageAside ? <ImageAsideNotice aside={imageAside} /> : null}

        {kind === "dex" ? null : quote}

        {mentions.map((mention) => {
          const file = mention.kind === "file" ? files.find((entry) => entry.id === mention.id) : undefined;
          return (
            <span key={`${mention.kind}:${mention.id}`} className="dx-reference-chip">
              <FileIcon ext={file ? extensionOf(file) : mention.kind === "folder" ? "folder" : "file"} size={16} />
              <span className="dx-reference-label dx-ellipsis" title={mention.label}>
                {mention.label}
              </span>
              <button
                type="button"
                className="dx-ib"
                aria-label={t("shell.cx.chip.remove", { name: mention.label })}
                title={t("shell.cx.chip.remove", { name: mention.label })}
                data-act="remove-ref"
                onClick={() => removeMention(mention)}
              >
                <Icon name="X" />
              </button>
            </span>
          );
        })}

        {attachments.map((attachment) => (
          <span key={attachment.id} className="dx-reference-chip">
            <FileIcon ext={attachment.fileCount ? "folder" : attachment.name} size={16} />
            <span className="dx-reference-label dx-ellipsis" title={attachment.name}>
              {attachment.name}
              {attachment.fileCount ? t("shell.cx.chip.fileCount", { count: attachment.fileCount }) : ""}
            </span>
            <button
              type="button"
              className="dx-ib"
              aria-label={t("shell.cx.chip.remove", { name: attachment.name })}
              title={t("shell.cx.chip.remove", { name: attachment.name })}
              data-act="remove-ref"
              onClick={() => setAttachments((current) => current.filter((entry) => entry !== attachment))}
            >
              <Icon name="X" />
            </button>
          </span>
        ))}

        {output !== "auto" ? (
          <span className="dx-reference-chip" data-output={output}>
            <FileIcon ext={DOCUMENT_TYPES[output]} size={16} />
            <span className="dx-reference-label dx-ellipsis">
              {t(outputLabel(output))}
            </span>
            <button
              type="button"
              className="dx-ib"
              aria-label={t("dx.composer.clearOutput")}
              title={t("dx.composer.clearOutput")}
              onClick={() => setOutput("auto")}
            >
              <Icon name="X" />
            </button>
          </span>
        ) : null}

        {richInput}

        <div className="dx-composer-tools">
          <div className="dx-composer-tools-start">
            <button
              type="button"
              className="dx-context-button"
              data-act="context"
              aria-label={t("dx.composer.context")}
              title={t("dx.composer.context")}
              onClick={(event) => chooseContext(event.currentTarget)}
            >
              <Icon name="Plus" />
            </button>
            {hostEditorSessions(port.agent) && (
              <button
                type="button"
                className="dx-model-button dx-approval-button"
                data-act="approval-picker"
                data-approval-mode={approval.value}
                data-has-session-grants={hasSessionGrants || undefined}
                aria-haspopup="menu"
                disabled={intent === "steer"}
                data-tooltip={intent === "steer" ? t("shell.cx.steerPermission") : approval.detail}
                title={intent === "steer" ? t("shell.cx.steerPermission") : approval.detail}
                aria-label={approvalLabel}
                onClick={event => openPermissions(event.currentTarget)}
              >
                <approval.icon size={15} strokeWidth={1.5} />
                <span className="dx-ellipsis dx-permission-long">{approvalLabel}</span>
                <span className="dx-permission-short">{t(`dx.composer.short.${approval.value}`)}</span>
              </button>
            )}
          </div>
          <div className="dx-composer-tools-end">
            <button
              type="button"
              className="dx-model-button"
              data-act="model-picker"
              disabled={Boolean(providers && (submitting || switching || running || answeringApproval || (conversation && task?.queued?.length)))}
              aria-label={t("dx.composer.chooseModelNamed", { name: modelName })}
              aria-haspopup={providers && settings.models.length > 8 ? "dialog" : "menu"}
              title={providers && selectedModel?.custom ? `${modelName} · ${selectedModel.provider}` : modelName}
              onClick={(event) => chooseModel(event.currentTarget)}
            >
              {selectedModel && <ModelIcon model={selectedModel} size={14} />}
              <span className="dx-ellipsis">{modelDisplayLabel}</span>
              <Icon name="ChevronDown" />
            </button>
            {import.meta.env.VITE_COMPOSER_DICTATION === "true" && (
              <button
                type="button"
                className="dx-ib"
                data-act="voice"
                aria-label={listening ? t("shell.cx.dictateStop") : t("dx.composer.voice")}
                aria-pressed={listening}
                title={listening ? t("shell.cx.dictateListening") : t("dx.composer.voice")}
                onClick={dictate}
              >
                <Icon name="Mic" />
              </button>
            )}
            {sendButton}
          </div>
        </div>

        <MentionMenu
          open={mentionQuery !== null}
          query={mentionQuery ?? ""}
          folders={folders}
          files={files}
          inputId={inputId}
          onPick={pickMention}
          onClose={() => setMentionQuery(null)}
        />
        {templatesHere || port.listSkills || port.mcp ? (
          <SlashTemplateMenu
            open={slash !== null}
            query={slash?.query ?? ""}
            templates={templatesHere ? ready : []}
            skills={skills}
            selectedSkills={skillNames}
            onSkill={pickSkill}
            mcpServers={mcpSnapshots}
            selectedMcpIds={selectedMcpIds}
            onMcp={pickMcp}
            onOpenMcp={openMcpSetup}
            selectedId={template?.id ?? null}
            inputId={inputId}
            onPick={(picked) => pickTemplate(picked)}
            onManage={() => {
              setSlash(null);
              openSkills(state, dispatch, "ppt-templates");
            }}
            onClose={() => setSlash(null)}
          />
        ) : null}
        {hiddenInputs}
        {dragging ? <div className="dx-composer-drop" aria-hidden="true">{t("dx.composer.dropFiles")}</div> : null}
      </div>
    </>
  );
}
import { canDeclineWithText } from "@officedex/contracts/approval";
