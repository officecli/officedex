/**
 * The canvas slot contract.
 *
 * Word/Excel/PowerPoint rendering is deliberately *not* part of `UiPort`: it is
 * not a service call but a component the shell gives a box to. During
 * standalone UI development no adapter is registered and the host draws a
 * skeleton; at integration the desktop app registers an adapter that mounts
 * writer-component / @shimo/sdk-sheet / presentation-component into the host.
 *
 * The contract is shaped by decision 4: the host element outlives every mode
 * change, Home visit and tab switch, so an adapter is mounted once and told
 * about changes — it is never torn down and rebuilt to reflect a layout change.
 */

import type { FileFailure } from "@officedex/contracts/fileFailure";
import type { EditorClientTool } from "@officedex/contracts/editor-bridge";
import type { DocumentReviewLocation } from "@officedex/contracts/document-review";
import type { PreviewImageAsset } from "@officedex/contracts/stream-protocol";
import type { FileMeta } from "../../shared/uiPort";
import type { LiveStageCamera } from "./liveStageCamera";

/** A span the user selected inside the document, offered to the agent as a reference. */
export interface CanvasSelection {
  fileId: string;
  /** Human label for the reference chip, e.g. "MO launch plan.docx · Heading". */
  label: string;
  /**
   * The selected words — **empty until they are needed**.
   *
   * Editors report *that* the selection changed far more cheaply than they
   * report *what* it says: Writer pushes a summary (a caret? how many
   * paragraphs?) on every cursor move, while the text costs a round trip into
   * the embed that also re-targets the editor's one tracked edit scope. So the
   * push carries the label and `resolveSelection` fetches the text at the
   * moment the message is actually sent.
   */
  text: string;
  /**
   * The user singled a block out, rather than moving through the document.
   *
   * The reference chip quotes any selection — a cell address is worth quoting
   * — but the presence *opens itself* only for this one, and that difference
   * is the whole reason the flag exists. Picking a shape, or dragging across a
   * range, is a question about that thing; stepping from B2 to B3 with an
   * arrow key is not, and an agent panel that unfolded on every keystroke
   * would be something to fight rather than something to use.
   *
   * Only the editor can tell the two apart, which is why this is reported
   * rather than inferred: the shell sees a label and cannot know whether
   * "Sheet1!B2" was clicked or scrolled past.
   *
   * Absent means "this editor does not distinguish", and is read as false — an
   * adapter that has not thought about it must not get the loud behaviour by
   * default.
   */
  block?: boolean;
}

/**
 * A proposed change, shown *inside* the document rather than only in the panel.
 *
 * The prototype put the draft where the change would land — a block inserted
 * after the referenced paragraph, with Apply and Discard on it — so the user
 * read the proposal in the place it affects instead of comparing a panel
 * summary against a document across the window.
 *
 * **This part of the contract has no implementation yet.** The shell cannot
 * draw inside a mounted editor, so only an adapter can honour it, and none
 * does; the two methods are optional and the suggestion stays in the panel
 * where an adapter cannot show it. The shape is a proposal to whoever wires
 * the editors up — it is small on purpose (one text, one target, one action)
 * because every editor would have to implement it and docx, xlsx and pptx
 * agree on very little.
 */
export interface CanvasDraft {
  suggestionId: string;
  fileId: string;
  /** What the agent proposes, as text. */
  text: string;
  /** The span the run was given, when it was given one. */
  reference?: CanvasSelection;
}

/** What an in-place edit is doing right now, for the conversation to show. */
export type DocumentEditPhase = "reading" | "drafting" | "applying" | "saving";

/**
 * An instruction aimed at the document already open in the canvas.
 *
 * This is the other way to change a file, and the one that belongs to the
 * editor rather than to the generation runtime. `agent.send` with an
 * `activeFileId` re-runs the whole document through the model and hands back a
 * *new* file to overwrite the old one with; that is right for "rewrite this as
 * a board memo" and absurd for "make the second paragraph shorter", which it
 * answers by regenerating several thousand words and clobbering the copy the
 * user has open and has been typing into.
 *
 * So: exact replacements, planned by the model and applied by the editor, in
 * the document on screen. The user sees the change land where they are looking,
 * and the editor's own undo stack is still theirs.
 */
export interface DocumentEditRequest {
  requireReview?: boolean;
  onQuestion?(text: string): Promise<string>;
  instruction: string;
  /**
   * Narrow the edit to whatever the user has selected, when they have selected
   * something. False edits the whole document.
   */
  preferSelection: boolean;
  /**
   * *What* the user selected, when they quoted something.
   *
   * `preferSelection` says a selection exists; this says which one, and the two
   * are not interchangeable. A deck's editor holds the selection itself and can
   * look it up, but only if it knows to — and when its own snapshot has moved on
   * (the reference was captured when Send was pressed, the inspect happens after)
   * the quoted words are the last remaining way to find the shape the user meant.
   *
   * Optional, and an editor is free to ignore it: Word narrows by re-reading its
   * own tracked range and needs nothing here.
   */
  selection?: {
    /** The chip's text, e.g. "deck.pptx · Title 1". Diagnostics, not a target. */
    label?: string;
    /** The quoted words themselves, as they were when the message was sent. */
    text?: string;
  };
  /** Progress, so a run that takes twenty seconds does not look like a hang. */
  onPhase?(phase: DocumentEditPhase): void;
  /**
   * The planner wants the user to confirm before this lands; ask them.
   *
   * Resolves true to go ahead. A deck planner sets `requires_confirmation` when
   * an instruction reads as more than it looks — "change page 2 to Japanese" is
   * one slide and a dozen text runs — and the workbench has always put that
   * behind a confirmation step. On this path the shell asks, because an edit
   * that is refused with no way to approve it is a dead end: the user said what
   * they wanted and the app answered with a sentence they could not act on.
   *
   * Optional. An editor whose planner cannot ask, or a caller with nowhere to
   * put the question, gets the old behaviour: refuse rather than apply
   * something the planner itself flagged.
   *
   * `danger` marks the questions where yes is the wider-than-asked-for answer:
   * a plan that reaches outside what the user selected, or one that fell back
   * to the whole document because the quoted passage could not be placed. It
   * exists so the panel can stop pre-selecting Apply — a confirmation whose
   * default answer is yes teaches the user to click through it, and a gate
   * everybody clicks through is not a gate. Absent is an ordinary "are you
   * sure", where the recommendation is the planner's own caution.
   */
  onConfirm?(question: { text: string; detail?: string; danger?: boolean; changes?: Array<{ before: string; after: string }> }): Promise<boolean>;
  signal?: AbortSignal;
}

export interface DocumentEditResult {
  /** What the agent says it did, in the UI language. Shown verbatim. */
  summary: string;
  /**
   * How many replacements landed in the document.
   *
   * Zero is a legitimate outcome, not a failure: the model returns no edits
   * when it needs a clarification or when the request asks for something it
   * cannot do, and says which in `summary`. A caller must not report "applied"
   * on the strength of having been given a summary.
   */
  applied: number;
  /**
   * Why the file could not be written, when the changes landed but the save
   * did not — null when it was saved, or when there was nothing to save.
   *
   * These are two different states and collapsing them loses the user's work.
   * A save that fails after the edit has been applied leaves the document
   * genuinely changed in the editor and genuinely unchanged on disk; reporting
   * that as a plain failure tells the user nothing happened while their
   * document sits there modified and unsaved. The observed case is the Writer
   * embed's DOCX export failing, which has nothing to do with whether the
   * replacements worked.
   */
  saveError: string | null;
  /**
   * Undoes exactly this edit, or null when it can no longer be undone.
   *
   * Reports its own save failure rather than throwing one, for the reason
   * `saveError` exists: by the time the write is attempted the document has
   * already been put back, and an exception would describe that as a failed
   * undo. It still *throws* when it refuses outright — when the text it would
   * search for is no longer there to find — because then nothing changed and
   * there is nothing to report but the refusal.
   */
  undo: (() => Promise<{ saveError: string | null }>) | null;
  /** Which part of the document was rewritten, for the conversation to name. */
  scope: "selection" | "document";
}

/**
 * How much toolbar the editor lays out. `compact` is for a document opened
 * from a conversation (Chat), where the editor shares the window with the
 * conversation column; `full` is for one opened from Local. Only Word has a
 * compact layout today — a deck and a workbook keep their full chrome either
 * way, as the standard asks.
 */
export type CanvasToolbarProfile = "full" | "compact";

/**
 * How large the document page is drawn: a percentage, or one of the editor's
 * fit-to-window modes. A fit mode is stored as a mode, not as the percentage it
 * happened to work out to — the window decides that, not the user.
 *
 * Only the page: the client and the editor's own toolbar keep their size.
 * Writer has both fit modes, a deck fits its slide to the window (`fit-page`),
 * and a workbook has percentages only; an editor shown a mode it lacks keeps
 * its own default.
 */
export type CanvasZoom = number | "fit-width" | "fit-page";

export interface CanvasShowOptions {
  /**
   * Which toolbar to lay out. Advisory: an adapter that keeps an editor alive
   * across `show` calls applies it when the file is first shown and keeps that
   * for the life of the editor, because changing a mounted editor's chrome
   * means rebuilding it and losing the document's state.
   */
  toolbarProfile?: CanvasToolbarProfile;
  /**
   * The zoom the file's page opens at (UI-14). Applied once its editor is up;
   * an editor already showing the file keeps the zoom it has, because the user
   * may have changed it since.
   */
  zoom?: CanvasZoom;
  liveStageHandoff?: {
    taskId: string;
    replacesWorkbook?: boolean;
    openingText: string;
    stillOpeningText: string;
    onReady: () => void;
  };
}

export interface CanvasLivePresentationSlide {
  slideIndex: number;
  svg: string;
  assets?: Record<string, PreviewImageAsset>;
  epoch?: number;
  revision?: number;
  /** Canonical frame identity computed by the host so cover ACK handshakes bind strictly to the initiating frame. */
  frameId?: string;
}

export interface CanvasLiveDisplayState {
  /** Zero-based slide index Kit is currently displaying, or `null` before Kit has ever selected a slide. */
  selectedSlideIndex: number | null;
  /** True when the slide currently selected in Kit is blank or incomplete. */
  blank: boolean;
  /** True during pre-clear preparation while Kit is still showing the previous intact slide. */
  preparing?: boolean;
  /** Optional handshake ID requiring `CanvasAdapter.ackLiveStageCover(ackId)` once the cover image is ready in DOM. */
  ackId?: string;
  /** Frame identity that initiated `ackId`, preventing a newer revision's cover from acknowledging an older draw. */
  ackFrameId?: string;
  /** Draw ID confirmed by Kit's real `selected` or `firstChunk` progress event (absent on fallback/timeout syncs). */
  drawId?: string;
  /**
   * True when Kit physically still displays an intact older native revision of `selectedSlideIndex`
   * (not cleared/blank), so Shell should only reveal the newer static cover once it decodes and
   * never cover the healthy older native slide with a decode error alert (R58 P2).
   */
  staleOnly?: boolean;
}

export interface CanvasLiveSlideFailureMeta {
  /** Zero-based slide index Kit actually had selected when this draw failed. */
  selectedSlideIndex?: number;
  /** True when the slide currently selected in Kit is blank or incomplete. */
  selectedSlideBlank?: boolean;
  /** True when the failure happened before reaching Kit (so Kit selection did not change). */
  untouched?: boolean;
  /** True when Main rejected the draw solely because the static cover ACK timed out before Kit was touched. */
  coverAckTimeout?: boolean;
  /**
   * True when a valid SVG slide failed only due to a native compiler capability gap (e.g.
   * `filter.unsupported` for `<feImage>`), so Shell should show this slide's static preview
   * overlay individually without closing the native live-stage session.
   */
  staticPreviewFallback?: boolean;
}

export interface CanvasLivePresentationStage {
  prewarm?: boolean;
  recovering?: boolean;
  onFrameOmitted?: (loss: LiveStageFrameLoss) => void;
  camera?: LiveStageCamera;
  taskId: string;
  epoch?: number;
  attemptId?: string;
  slides: readonly CanvasLivePresentationSlide[];
  outlinePlaceholders?: {
    totalSlides: number;
    badgeText: string;
    theme?: { background: string; accent: string; text: string; muted: string; divider: string };
    slides: readonly { slide: number; title: string; bullets?: readonly string[] }[];
  };
  /** Local cache no longer holds SVG for these pages; leave native slides intact. */
  evictedSlideIndexes?: readonly number[];
  reset?: boolean;
  orderedCamera?: boolean;
  statusText: string;
  onFirstFrame?: () => void;
  warningText?: string;
  onSessionFallback?: (info?: { recoverable?: boolean; retrySession?: boolean }) => void;
  onSessionRecovered?: () => void;
  onDisplayChange?: (state: CanvasLiveDisplayState) => void;
  /** Called once the in-flight draw associated with `ackId` settles (completed, failed, or cancelled). */
  onCoverAckSettled?: (ackId: string) => void;
  /** When true, host acknowledges `display.ackId` via `ackLiveStageCover` after DOM commit. */
  deferCoverAck?: boolean;
  onSlideFailure?: (slideIndex: number, reason: string, revision?: number, meta?: CanvasLiveSlideFailureMeta) => void;
  onSlideWarning?: (slideIndex: number, missingAssets: readonly string[], revision?: number) => void;
  onSlideSuccess?: (slideIndex: number, revision?: number) => void;
}

export interface CanvasLiveWorkbookStage {
  prewarm?: boolean;
  recovering?: boolean;
  onFrameOmitted?: (loss: LiveStageFrameLoss) => void;
  camera?: LiveStageCamera;
  taskId: string;
  attemptId?: string;
  regions: ReadonlyArray<{
    sequence: number;
    region: import("@officedex/contracts/stream-protocol").SheetRegionV2;
  }>;
  statusText: string;
  onFirstFrame?: () => void;
  openingFinalText?: string;
  failureText?: string;
  retryLabel?: string;
  closeLabel?: string;
  onRetry?: () => void;
  onClose?: () => void;
  onSessionFallback?: (info?: { recoverable?: boolean }) => void;
}

export interface CanvasLiveDocumentStage {
  prewarm?: boolean;
  recovering?: boolean;
  onFrameOmitted?: (loss: LiveStageFrameLoss) => void;
  camera?: LiveStageCamera;
  taskId: string;
  attemptId?: string;
  blocks: ReadonlyArray<{
    sequence: number;
    key?: string;
    op: import("@officedex/contracts/stream-protocol").DocStreamBlock;
  }>;
  statusText: string;
  onFirstFrame?: () => void;
  onFallbackPainted?: (resetSequence: number) => void;
  openingFinalText?: string;
  failureText?: string;
  retryLabel?: string;
  closeLabel?: string;
  onRetry?: () => void;
  onClose?: () => void;
  onSessionFallback?: (info?: { recoverable?: boolean }) => void;
}

export type LiveStageFrameLoss = { seq: number | string; key: string; code: string };

export interface CanvasAdapter {
  executeClientTool?(
    targetFileId: string, callId: string, operation: import("@officedex/contracts/editor-bridge").EditorClientTool,
  ): Promise<unknown>;
  executeAttachmentEdit?(id: string, callId: string, operation: EditorClientTool, stillCurrent: () => boolean): Promise<unknown>;
  /** True when the adapter can draw streamed `slide.svg` pages natively via `__presentationSvgSlide`. */
  supportsLiveStage?: boolean;
  supportsLiveStagePrewarm?: boolean;
  /** Opens, feeds, or closes the native live-drawing presentation stage. */
  showLiveStage?(stage: CanvasLivePresentationStage | null): void;
  /** Opens, feeds, or closes the native live-writing Kit Sheet workbook stage. */
  showLiveWorkbookStage?(stage: CanvasLiveWorkbookStage | null): void;
  /** Opens, feeds, or closes the native live-writing Kit Writer document stage. */
  showLiveDocumentStage?(stage: CanvasLiveDocumentStage | null): void;
  scrollLiveDocumentStage?(deltaY: number): Promise<{ scrollTop: number; atBottom: boolean } | undefined>;
  /** Acknowledges that the static cover for `ackId` has committed to the DOM before Kit clears a slide. */
  ackLiveStageCover?(ackId: string): void;
  /** Re-enqueues a slide whose prior draw failed solely on a cover-ACK decode timeout once its cover finishes decoding. */
  retryLiveStageSlide?(slideIndex: number, frameId?: string): void;
  /** Called once, with the persistent host element. */
  mount(host: HTMLElement): void | Promise<void>;
  /** The visible file changed, or became visible again after Home. */
  show(file: FileMeta, options?: CanvasShowOptions): void;
  /**
   * Become visible with no file behind it.
   *
   * A deck being drawn is a run, not a file: it has no library entry for `show`
   * to key on, and yet the canvas is exactly where it belongs. Optional,
   * because an adapter that cannot render anything without a file should keep
   * the skeleton rather than pretend.
   *
   * `demo` selects the bundled recording instead of a live run — the shell's
   * "watch a deck being drawn" entry. It is a parameter rather than a
   * construction-time choice because the button that starts it is on Home, and
   * the adapter is built before any of that.
   *
   * `demoStartedAt` changes every time the recording is asked for, so asking
   * again restarts it — `demo` alone cannot carry that, because a second press
   * sets a flag that is already set. It is also what lets a later run take the
   * canvas back; see `CanvasContent`.
   */
  showFileless?(options?: { demo?: boolean; demoStartedAt?: string | null }): void;
  /** The workspace is hidden (Home). The adapter keeps its state. */
  hide(): void;
  /** Called only when the shell itself is torn down. */
  unmount(): void;
  /** Selection changes drive the agent's reference chip. Returns unsubscribe. */
  onSelection(listener: (selection: CanvasSelection | null) => void): () => void;
  /**
   * The current selection, text included, read afresh because it is about to
   * be sent. Optional: without it the reference travels as a label alone.
   *
   * Separate from `onSelection` because it is a round trip into the editor,
   * and because what `onSelection` pushed may be stale by the time Send is
   * pressed: the push carries a label, and the words it was later filled with
   * belong to the range as it stood when they were read. One read at Send is
   * the one that is guaranteed to match the message going out. In Writer the
   * read tracks nothing, so the edit scope an in-flight agent edit holds is
   * left alone.
   *
   * Rejections are the caller's to swallow: a reference that could not be read
   * must not stop the message.
   */
  resolveSelection?(): Promise<CanvasSelection | null>;
  /**
   * Writes the open document back to disk.
   *
   * The editor is the only thing that has the bytes — `files.save` on the port
   * clears the dirty flag and writes nothing, which is fine while the canvas is
   * a skeleton and a lie the moment a real editor is mounted. The shell saves
   * by calling this first and the port second.
   */
  save(fileId?: string): Promise<void>;
  /** Export current editor bytes to a new file without writing the source. */
  saveCopy?(fileId: string): Promise<{ filePath: string } | null>;
  /** Explicit Don't save: forget the editor's draft before closing its tab. */
  discard?(fileId: string): Promise<void>;
  /**
   * The open document became dirty, or stopped being. Returns unsubscribe.
   *
   * Symmetric with `onSelection`, and for the same reason: the editor is the
   * only thing that knows. Nothing else in the app can tell that a user typed.
   */
  onDirtyChange(listener: (dirty: boolean) => void): () => void;
  /**
   * The user changed a document's zoom. Returns unsubscribe.
   *
   * Only the user's changes: an editor applying the zoom it was shown with,
   * or a fit mode following a window resize, says nothing — otherwise every
   * file opened once would be remembered at whatever the editor started on.
   * Optional; an editor without zoom has nothing to report.
   */
  onZoomChange?(listener: (fileId: string, zoom: CanvasZoom) => void): () => void;
  /**
   * The editor could not open its file, or a save it ran on its own did not
   * reach the disk — or, with `null`, the file is fine again. Returns
   * unsubscribe.
   *
   * The shell's own save path sees its failure as a rejected `save()`. This is
   * for the saves the shell never asked for: Writer's idle autosave and the
   * save control inside its frame both write through the host, and when the
   * host refuses the editor keeps its changes while the shell has no idea.
   * Optional, because a leaf that writes nothing on its own has nothing to say.
   */
  onFileFailure?(listener: (fileId: string, failure: FileFailure | null) => void): () => void;
  /**
   * Opens the file again in a fresh editor, after it could not be opened.
   *
   * `show` is not this: shown the file it already has, an adapter keeps the
   * editor it already has — that is the whole point of `hide` doing nothing —
   * so closing the tab and opening it again never retries the import. This is
   * the one call that does. Optional; a leaf with no editor to rebuild has
   * nothing to retry. The failure on record stays until the new editor says
   * the document loaded (`onFileFailure` with `null`).
   */
  reopen?(file: FileMeta): void;
  /**
   * The file's bytes on disk were replaced behind the editor's back.
   *
   * An applied suggestion and its undo both rewrite the source file while an
   * editor may be holding it, and `hide` keeps that editor alive after its tab
   * closes — so the old content came back on reopening the same path, under a
   * status that read "Saved" (UX30-01). If the editor being kept is for this
   * file it is rebuilt from disk; any other file is left alone. Whatever the
   * old editor had not saved goes with it: saving it would have written the
   * stale document over the bytes that were just put there.
   */
  invalidate?(fileId: string, options?: { whenClean?: boolean }): void | Promise<void>;
  locateReview?(fileId: string, location: DocumentReviewLocation, expected: string): Promise<void>;
  popOut?(fileId: string): Promise<void>;
  /** Import the selected snapshot into the active presentation session. */
  openTimelineNode?(fileId: string, snapshotId: string): Promise<void>;
  timeline?(fileId: string): Promise<Array<{ id: string; label: string }>>;
  exitTimeline?(fileId: string): void;
  closeView?(fileId: string): void;
  /**
   * Show, replace or remove the in-document draft. Optional: an editor that
   * cannot render one leaves it out, and nothing else changes.
   */
  showDraft?(draft: CanvasDraft | null): void;
  /**
   * Rewrites the open file in place, or null-ish (absent) when the mounted
   * editor cannot.
   *
   * Word and PowerPoint implement it, in different ways and through different
   * planners: a document is handed one scope of text and returns exact
   * replacements (`office.docx.edit.v1`), while a deck is handed a snapshot of
   * itself and returns Office.js the editor runs (`office.pptx.plan_js`). A
   * workbook's changes are cell values rather than prose and it leaves this
   * out, so its instructions keep going to the generation runtime.
   */
  editDocument?(request: DocumentEditRequest): Promise<DocumentEditResult>;
  /**
   * Whether `editDocument` would work *right now*.
   *
   * Separate from the method's presence because the adapter is one object for
   * the life of the shell while the editor under it changes with every tab: the
   * method exists whether or not an editable file happens to be open, and a
   * caller deciding how to route a message has to be able to ask about the file
   * on screen rather than about the adapter.
   *
   * The answer also says *which* editor: a caller routes an instruction by file
   * type, and `inPlaceEditorFor` is that decision.
   */
  canEditDocument?(): boolean;
  /**
   * The user acted on the draft from inside the document. Returns unsubscribe.
   *
   * Only `apply` for now: it is the one action the port can carry out
   * (`agent.applySuggestion`). A Discard would be a local dismissal the
   * service layer has no notion of, and inventing one here would make the
   * document offer something the rest of the app cannot honour.
   */
  onDraftAction?(listener: (action: "apply") => void): () => void;
}

/** What the shell offers an adapter; set by the host at integration time. */
export type CanvasAdapterFactory = () => CanvasAdapter;
