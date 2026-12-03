import { createRoot, type Root } from "react-dom/client";
import type { ReactNode } from "react";

import { LocaleProvider, translate } from "@officedex/ui-shared/i18n";
import type { FileFailure } from "@officedex/contracts/fileFailure";
import type { DesktopAPI } from "../shared/types";
import type { FileMeta } from "../shared/uiPort";
import type { CanvasAdapter, CanvasSelection, CanvasToolbarProfile, CanvasZoom } from "../shell/editor/canvasContract";
import { useCanvasLocale } from "../shell/editor/canvasLocale";
import { CanvasTaskStore } from "./CanvasTaskStore";
import { CanvasContent } from "./CanvasContent";
import type { DocumentEditRunner } from "./DocxCanvas";
import { discardPendingWriterExport } from "../renderer/word/WriterEditorFrame";
import "./canvas.css";

/**
 * The shell's language, on this React tree.
 *
 * The canvas is a separate root (`createRoot` below), so the shell's
 * `LocaleProvider` does not reach anything mounted here. The sheet editor
 * reads `useLocale()`; without this wrap it always saw the default `"en"`,
 * even after the user had switched the app to Chinese.
 */
function CanvasLocaleRoot({ children }: { children: ReactNode }) {
  const locale = useCanvasLocale() ?? "en";
  return <LocaleProvider value={locale}>{children}</LocaleProvider>;
}

/**
 * The desktop's implementation of `CanvasAdapter`.
 *
 * This layer is to `canvasContract.ts` what `src/services` is to `uiPort.ts`:
 * the desktop half of a contract the shell owns. The difference is that this
 * one is allowed to use React, because what it supplies is a component rather
 * than a service — Word/Excel/PowerPoint rendering is not a call that returns
 * a value, it is something that lives in a box the shell provides.
 *
 * **One adapter for all three types, not one each.** `EditorCanvasHost` mounts
 * an adapter when its identity changes and the contract reserves `unmount` for
 * the shell itself being torn down; handing it a different adapter per file
 * type would tear down and rebuild the canvas on every tab switch between a
 * deck and a document, which is exactly the thing decision 4 exists to prevent.
 * So the React root here is created once and re-rendered.
 *
 * Presentations, documents and workbooks are all wired. A type with no editor
 * renders nothing and the host's skeleton shows through.
 */

export interface DesktopCanvasDeps {
  readonly api: DesktopAPI;
  /** Told when the editor cannot load, so the shell can say so out loud. */
  readonly onUnavailable: (reason: string) => void;
  /** Show the bundled NexaEdge recording; see `CanvasContent`. */
  readonly demo?: boolean;
  /**
   * Told when the recording loses the canvas to something newer, so the shell
   * can drop the flag it set. See `CanvasContentProps.onDemoSuperseded`.
   */
  readonly onDemoSuperseded?: () => void;
}

export function createDesktopCanvas({
  api,
  onUnavailable,
  demo,
  onDemoSuperseded,
}: DesktopCanvasDeps): CanvasAdapter {
  let root: Root | null = null;
  /** The node `root` is attached to, so a repeat mount reuses it. */
  let mountedHost: HTMLElement | null = null;
  let current: FileMeta | null = null;
  /**
   * Whether the canvas should show the bundled recording rather than a file.
   *
   * Seeded from the `demo` dep (`?deckDemo=1`) and flipped by `showFileless`,
   * because the button that starts it lives on Home — after the adapter was
   * built. Cleared by `show`, so opening any real file ends the demo.
   */
  let demoRequested = demo === true;
  /** When the recording was asked for; see `showFileless`. */
  let demoStartedAt: string | null = null;
  /**
   * Bumped by `reopen`. The Word leaf is keyed on it, so a retry is a fresh
   * mount with a fresh preview token rather than the same editor shown again.
   */
  let openAttempt = 0;
  /**
   * Which toolbar the editor showing right now lays out.
   *
   * Decided when a file is first shown and kept until a different file is
   * shown: `hide()` and a repeat `show()` keep the editor alive on purpose,
   * and the profile travels on Writer's iframe URL, so honouring a change for
   * the same file would mean reloading the document. A file opened from Local
   * and later opened again from a conversation keeps its full toolbar until
   * its tab is closed and it is opened afresh. `reopen` keeps it too: that is
   * the same file, retried.
   */
  let toolbarProfile: CanvasToolbarProfile = "full";
  /**
   * The zoom the next editor for `current` opens at.
   *
   * Taken from every `show` and only read by an editor as it mounts, so an
   * editor already up keeps the zoom the user gave it. Updated by the user's
   * own changes too: `reopen` and `invalidate` rebuild the editor without a
   * new `show`, and the rebuilt one should come back where the user left it.
   */
  let zoom: CanvasZoom | undefined;
  const zoomListeners = new Set<(fileId: string, zoom: CanvasZoom) => void>();
  /**
   * How the editor showing right now writes itself to disk, or null when none
   * is. Generalised from a presentation controller because each editor hands
   * back a different handle — a deck gives a controller, Writer gives the same
   * `WriterAgentEditor` the agent's edit path uses — and the only thing this
   * adapter ever wants from either of them is `save`.
   */
  let saveCopyCurrent: (() => Promise<{ filePath: string }>) | null = null;
  let saveCurrent: (() => Promise<unknown>) | null = null;
  const saveWaiters = new Set<{ fileId: string; resolve: (save: () => Promise<unknown>) => void; reject: (error: Error) => void }>();
  /**
   * How the editor showing right now reads its own selection, text included,
   * or null when it cannot. Reported by the leaf alongside `save`, and for the
   * same reason: only the mounted editor can answer, and which editor is
   * mounted changes under this adapter's feet.
   */
  let resolveCurrent: (() => Promise<CanvasSelection | null>) | null = null;
  /**
   * How the editor showing right now rewrites part of itself in place, or null
   * when it cannot. Word is the only one that can; see `docxEditRun.ts`.
   */
  let editCurrent: DocumentEditRunner | null = null;
  const selectionListeners = new Set<(selection: CanvasSelection | null) => void>();
  const dirtyListeners = new Set<(dirty: boolean) => void>();
  /**
   * The last thing the mounted editor said about unsaved changes.
   *
   * `hide()` keeps the editor and its document alive, so a tab that is closed
   * and reopened comes back to the same editor holding the same edits — but
   * the shell forgot its flag when the tab closed, and the editor, having
   * already said "dirty" once, has no reason to say it again. The deck sat
   * with a typed title under a tab that showed no dot. `show` repeats this
   * for the file it already has, so the tab is honest about the document
   * behind it.
   */
  let lastDirty: boolean | null = null;
  const failureListeners = new Set<(fileId: string, failure: FileFailure | null) => void>();

  const announceDirty = (dirty: boolean) => {
    lastDirty = dirty;
    for (const listener of dirtyListeners) listener(dirty);
  };

  const announceZoom = (fileId: string, next: CanvasZoom) => {
    if (current?.id === fileId) zoom = next;
    for (const listener of zoomListeners) listener(fileId, next);
  };

  const announceFailure = (fileId: string, failure: FileFailure | null) => {
    if (failure?.kind === "open") for (const waiter of [...saveWaiters]) {
      if (waiter.fileId === fileId) waiter.reject(new Error(failure.detail || translate("shell.canvas.stillLoading")));
    }
    for (const listener of failureListeners) listener(fileId, failure);
  };

  /**
   * The names the file on screen had before its current one.
   *
   * A selection's label is "<file name> · <where>", composed by the editor
   * when the selection was made — and a rename does not restart the editor, so
   * a reference that already existed went on naming the old file until the
   * user selected something again (UX30-04). The file is the same one, by id;
   * only what it is called moved. So the adapter, which is told the new name
   * by `show`, rewrites the name in every label that passes through it and
   * repeats the selection it last announced. The range is untouched.
   */
  let formerNames: string[] = [];
  let lastSelection: CanvasSelection | null = null;

  const relabel = (selection: CanvasSelection | null): CanvasSelection | null => {
    if (!selection || !current || selection.fileId !== current.id) return selection;
    const former = formerNames.find((name) => name !== current!.name && selection.label.startsWith(`${name} · `));
    return former ? { ...selection, label: `${current.name}${selection.label.slice(former.length)}` } : selection;
  };

  const announceSelection = (selection: CanvasSelection | null) => {
    lastSelection = relabel(selection);
    for (const listener of selectionListeners) listener(lastSelection);
  };

  const setSaveCopy = (save: typeof saveCopyCurrent) => { saveCopyCurrent = save; };

  const setSave = (save: (() => Promise<unknown>) | null) => {
    saveCurrent = save;
    if (save) for (const waiter of [...saveWaiters]) {
      if (waiter.fileId === current?.id) waiter.resolve(save);
    }
  };

  const setResolveSelection = (resolve: (() => Promise<CanvasSelection | null>) | null) => {
    resolveCurrent = resolve;
  };

  const setEditRunner = (edit: DocumentEditRunner | null) => {
    editCurrent = edit;
  };

  function render() {
    if (!root) return;
    // One element, always the same component type, so React updates the tree
    // rather than rebuilding it. That is what keeps the task store alive — and
    // with it a drawing run's history — across every tab switch.
    root.render(
      <CanvasLocaleRoot>
        <CanvasTaskStore api={api}>
          <CanvasContent
            api={api}
            file={current}
            onDirtyChange={announceDirty}
            onFileFailure={announceFailure}
            onSelectionChange={announceSelection}
            onResolveSelection={setResolveSelection}
            onSave={setSave}
            onSaveCopy={setSaveCopy}
            onEditRunner={setEditRunner}
            onUnavailable={onUnavailable}
            openAttempt={openAttempt}
            toolbarProfile={toolbarProfile}
            zoom={zoom}
            onZoomChange={announceZoom}
            demo={demoRequested}
            demoStartedAt={demoStartedAt}
            onDemoSuperseded={onDemoSuperseded}
          />
        </CanvasTaskStore>
      </CanvasLocaleRoot>,
    );
  }

  return {
    mount(host) {
      // Mounting the same node twice is a re-render, not a second root. The
      // host hands over one element for the life of the shell (decision 4), so
      // the only way this fires with a different node is a genuine remount.
      if (root && mountedHost === host) {
        render();
        return;
      }
      root?.unmount();
      root = createRoot(host);
      mountedHost = host;
      render();
    },

    show(file, options) {
      for (const waiter of [...saveWaiters]) {
        if (waiter.fileId !== file.id) waiter.reject(new Error(translate("shell.edit.aborted")));
      }
      toolbarProfile = options?.toolbarProfile ?? "full";
      zoom = options?.zoom;
      // A different document is a different editor, so the handle the old one
      // left behind is stale — and stale in the dangerous direction: `save()`
      // would write the document the user just switched away from. Clearing on
      // the branch that renders nothing was not enough, because switching
      // between two editable types never reaches it. Each leaf re-reports its
      // own handle once its editor is up.
      if (current?.id !== file.id) {
        saveCurrent = null;
        saveCopyCurrent = null;
        resolveCurrent = null;
        // Same argument, and a sharper one: an edit runner holds a live Writer
        // handle onto a specific document. Left behind after a tab switch it
        // would rewrite the file the user just left, while they watched a
        // different one.
        editCurrent = null;
        // Whatever was selected belonged to the document being left. Saying so
        // is what stops the composer quoting the previous file.
        announceSelection(null);
        lastDirty = null;
        formerNames = [];
      } else if (lastDirty !== null) {
        // The same editor, still holding whatever it held; see `lastDirty`.
        announceDirty(lastDirty);
      }
      const renamed = current?.id === file.id && current.name !== file.name ? current.name : null;
      current = file;
      demoRequested = false;
      if (renamed) {
        formerNames.push(renamed);
        // The reference already on screen takes the new name now, not at the next selection.
        if (lastSelection) announceSelection(lastSelection);
      }
      render();
    },

    reopen(file) {
      // The handles the failed editor left are stale the same way a tab
      // switch leaves them stale; the leaf re-reports once it is up.
      saveCurrent = null;
      saveCopyCurrent = null;
      resolveCurrent = null;
      editCurrent = null;
      announceSelection(null);
      openAttempt += 1;
      current = file;
      demoRequested = false;
      render();
    },

    invalidate(fileId) {
      if (current?.id !== fileId) return;
      saveCurrent = null;
      saveCopyCurrent = null;
      resolveCurrent = null;
      editCurrent = null;
      announceSelection(null);
      // The editor that said "dirty" is the one being thrown away.
      if (lastDirty) announceDirty(false);
      lastDirty = null;
      openAttempt += 1;
      render();
    },

    showFileless(options) {
      for (const waiter of [...saveWaiters]) waiter.reject(new Error(translate("shell.edit.aborted")));
      /*
       * Visible with no file behind it.
       *
       * A deck being drawn has no library entry — `CreateLivePptxDraft` writes
       * to `workspaceDir/live/` and registers only a preview token — so
       * `activeFile` is null for its whole life. Without this the canvas stayed
       * hidden and the stage had nowhere to draw.
       *
       * `options.demo` selects the bundled recording; a real run leaves it
       * unset. Either way the handles are cleared for the same reason `show`
       * clears them: they belong to whichever document was open, and `save()`
       * on a stale one writes the file the user just left.
       */
      if (current) {
        saveCurrent = null;
        saveCopyCurrent = null;
        resolveCurrent = null;
        editCurrent = null;
        announceSelection(null);
      }
      current = null;
      demoRequested = options?.demo === true;
      if (options?.demo === true) {
        demoStartedAt = options.demoStartedAt ?? new Date().toISOString();
      }
      render();
    },

    hide() {
      // Home is showing. The document stays open behind it — the editor keeps
      // its session, its scroll position and its undo stack, and coming back
      // costs nothing.
      //
      // So this does nothing at all, deliberately. It used to clear `current`
      // and re-render, which renders null, which unmounts the editor: every
      // trip to Home was a document reload, the exact thing the comment here
      // said it was avoiding. The shell already hides the whole workspace
      // (`<main hidden>`), so there is nothing for this to do — a hidden iframe
      // keeps its document, an unmounted one does not.
    },

    unmount() {
      for (const waiter of [...saveWaiters]) waiter.reject(new Error(translate("shell.edit.aborted")));
      const dying = root;
      root = null;
      mountedHost = null;
      current = null;
      saveCurrent = null;
      saveCopyCurrent = null;
      resolveCurrent = null;
      editCurrent = null;
      selectionListeners.clear();
      dirtyListeners.clear();
      failureListeners.clear();
      zoomListeners.clear();
      // Synchronously, so the host node is free before anything mounts into it
      // again. It used to be deferred to a microtask, and a mount that followed
      // immediately — StrictMode does exactly that — found the old root still
      // attached and created a second one on the same node, which React reports
      // as "createRoot() on a container that has already been passed to
      // createRoot()". Unmounting from an effect cleanup is allowed; the rule
      // that needs deferring is unmounting *during a render*, which this is not.
      dying?.unmount();
      queueMicrotask(() => dying?.unmount());
    },

    onSelection(listener) {
      // Documents push: Writer reports a selection summary on every caret move
      // and `DocxCanvas` turns it into a label. Presentations do not — they
      // answer `controller.inspect()` when asked — so a deck stays silent
      // rather than being polled for a chip that may never be used.
      selectionListeners.add(listener);
      return () => selectionListeners.delete(listener);
    },

    async resolveSelection() {
      if (!resolveCurrent) return null;
      return relabel(await resolveCurrent());
    },

    onDirtyChange(listener) {
      dirtyListeners.add(listener);
      return () => dirtyListeners.delete(listener);
    },

    onFileFailure(listener) {
      failureListeners.add(listener);
      return () => failureListeners.delete(listener);
    },

    onZoomChange(listener) {
      zoomListeners.add(listener);
      return () => zoomListeners.delete(listener);
    },

    async save(fileId) {
      // A retry may first activate the source after a recovery copy was open.
      // Wait for that source's editor, never write through the old tab's handle.
      if (fileId && (current?.id !== fileId || !saveCurrent)) {
        const save = await new Promise<() => Promise<unknown>>((resolve, reject) => {
          const finish = () => { clearTimeout(timer); saveWaiters.delete(waiter); };
          const waiter = { fileId,
            resolve: (save: () => Promise<unknown>) => { finish(); resolve(save); },
            reject: (error: Error) => { finish(); reject(error); } };
          const timer = setTimeout(() => waiter.reject(new Error(translate("shell.canvas.stillLoading"))), 150_000);
          saveWaiters.add(waiter);
        });
        if (current?.id !== fileId) throw new Error(translate("shell.edit.aborted"));
        await save();
        return;
      }
      // Home and read-only previews have no editor bytes to save.
      if (!saveCurrent) {
        if (current && ["doc", "sheet", "slides"].includes(current.type)) throw new Error(translate("shell.canvas.stillLoading"));
        return;
      }
      await saveCurrent();
    },

    async saveCopy(fileId) {
      if (current?.id !== fileId || !saveCopyCurrent) throw new Error(translate("shell.canvas.stillLoading"));
      return saveCopyCurrent();
    },

    async discard(fileId) {
      const record = await api.getDocument(fileId);
      for (const waiter of [...saveWaiters]) {
        if (waiter.fileId === fileId) waiter.reject(new Error(translate("shell.edit.aborted")));
      }
      discardPendingWriterExport(record.filePath);
      if (current?.id === fileId) {
        current = null;
        saveCurrent = null;
        saveCopyCurrent = null;
        resolveCurrent = null;
        editCurrent = null;
        lastDirty = null;
        render();
      }
    },

    canEditDocument() {
      return editCurrent !== null;
    },

    /*
     * Refuses rather than no-ops when nothing on screen can be edited in
     * place. Unlike `save`, there is no reading under which doing nothing is
     * the right answer here: the caller asked for an instruction to be carried
     * out, and silence would look exactly like an instruction that was carried
     * out and changed nothing.
     */
    async editDocument(request) {
      if (!editCurrent) {
        throw new Error(translate("shell.edit.noWordDocument"));
      }
      return editCurrent(request);
    },
  };
}
