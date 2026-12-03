import type { DesktopAPI, DocumentRecord, RecentFile } from "../shared/types";
import { desktopPreload } from "../shell/port/nativeWindow";
import { onDiskDrop } from "./diskDrop";
import type { FileFailure } from "@officedex/contracts/fileFailure";
import type { FileMeta, FilePort, FileType } from "../shared/uiPort";
import { NotImplementedError } from "../shared/notImplemented";
import { translate } from "@officedex/ui-shared/i18n";

/**
 * The id the desktop uses for the folder that work lands in when the user has
 * not chosen one. Mirrors DefaultFolderID in app_folders.go.
 */
export const DEFAULT_FOLDER_ID = "folder:default";

/**
 * The document types the new IA has a place for.
 *
 * `img` is a generated picture and opens in the canvas's image viewer. It used
 * to be filtered out with the rest, which meant an image run finished, the
 * shell looked for the file carrying its task id, found nothing, and left the
 * canvas on "No file open" — the picture existed only on disk.
 *
 * The desktop also produces `gif` and `report`. They have no `FileType` and
 * are filtered out of the file list rather than coerced into one — a GIF
 * shown as a "document" would open an editor that cannot read it. Giving them
 * a home is part of the deferred scope in docs/uiport-scope.md.
 */
const FILE_TYPES: Record<string, FileType> = {
  pptx: "slides",
  docx: "doc",
  xlsx: "sheet",
  img: "image",
};

const EXTENSIONS: Record<Exclude<FileType, "image">, string> = { doc: "docx", sheet: "xlsx", slides: "pptx" };

function fileTypeOf(record: DocumentRecord): FileType | undefined {
  return FILE_TYPES[record.documentType.trim().toLowerCase()];
}

/** Timestamps cross the bridge as RFC3339; `FileMeta` wants epoch millis. */
function toEpoch(value: string | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export interface FileService extends FilePort {
  /** Resolves a file id to its path on disk, for the canvas adapter. */
  pathOf(id: string): Promise<string>;
  /** Drops cached state for files that no longer exist. */
  forget(id: string): void;
}

export function createFileService(api: DesktopAPI): FileService {
  /**
   * `dirty` is the one field with no home on disk.
   *
   * It is a property of an open editor, not of a file: a document is dirty
   * because a canvas has unsaved changes for it, and that fact dies with the
   * session. Persisting it would mean a crash leaves every file permanently
   * marked. So it lives here, and the canvas adapter reports it.
   */
  const dirtyFiles = new Set<string>();
  // The last failed operation remains a fact after a restart. Only a successful
  // retry or explicit discard/removal clears it; dirty editor state stays local.
  const failureKey = "officedex.file-failures.v1";
  const failures = new Map<string, FileFailure>();
  try {
    const saved = JSON.parse(localStorage.getItem(failureKey) ?? "[]");
    if (Array.isArray(saved)) for (const [id, failure] of saved) {
      if (typeof id === "string" && failure && ["open", "save"].includes(failure.kind)
        && typeof failure.reason === "string" && typeof failure.detail === "string" && Number.isFinite(failure.at)) {
        failures.set(id, failure);
      }
    }
  } catch { /* Missing or damaged storage must not prevent opening files. */ }
  const persistFailures = () => {
    try { localStorage.setItem(failureKey, JSON.stringify([...failures])); } catch { /* Keep session state. */ }
  };

  /**
   * What the recent-files list knows about a path that the document row does
   * not: when it was last opened, and — for a generated file — which
   * conversation made it.
   *
   * The desktop writes a "generated" recent entry for every artifact it
   * records, with the task's conversation id from its context, so this is
   * the one place the origin is written down; `conversationId` is empty for
   * a first run, whose conversation is its own task id.
   */
  interface RecentFacts {
    lastOpenedAt?: number;
    originConversationId?: string;
  }
  async function recentsByPath(): Promise<Map<string, RecentFacts>> {
    const recents = await api.listRecentFiles("").catch(() => [] as RecentFile[]);
    const byPath = new Map<string, RecentFacts>();
    for (const recent of recents) {
      const facts: RecentFacts = { ...(byPath.get(recent.filePath) ?? {}) };
      const opened = toEpoch(recent.lastOpenedAt);
      if (opened > 0) facts.lastOpenedAt = opened;
      const origin = recent.conversationId?.trim() || (recent.source === "generated" ? recent.taskId?.trim() : "");
      if (origin) facts.originConversationId = origin;
      byPath.set(recent.filePath, facts);
    }
    return byPath;
  }

  function toFileMeta(record: DocumentRecord, recents: Map<string, RecentFacts>): FileMeta | null {
    const type = fileTypeOf(record);
    if (!type) return null;
    const created = toEpoch(record.createdAt);
    const recent = recents.get(record.filePath);
    return {
      id: record.id,
      name: record.fileName,
      type,
      // Documents filed nowhere belong to the default folder, which is a real
      // directory — their files are already in it.
      folderId: record.workspaceId?.trim() || DEFAULT_FOLDER_ID,
      createdAt: created,
      updatedAt: toEpoch(record.updatedAt) || created,
      lastOpenedAt: recent?.lastOpenedAt ?? null,
      dirty: dirtyFiles.has(record.id),
      ...(failures.has(record.id) ? { failure: failures.get(record.id) } : {}),
      pinned: record.pinned,
      ...(record.currentArtifactTaskId ? { artifactTaskId: record.currentArtifactTaskId } : {}),
      ...(recent?.originConversationId ? { originConversationId: recent.originConversationId } : {}),
    };
  }

  async function read(id: string): Promise<FileMeta> {
    const [record, lastOpened] = await Promise.all([api.getDocument(id), recentsByPath()]);
    const meta = toFileMeta(record, lastOpened);
    if (!meta) throw new Error(`Unsupported document type: ${record.documentType}`);
    return meta;
  }

  return {
    async listDrafts() {
      if (!api.listDocumentDrafts) throw new Error("Draft recovery is unavailable.");
      return api.listDocumentDrafts();
    },
    async restoreDraftCopy(id) {
      if (!api.restoreDocumentDraft) throw new Error("Draft recovery is unavailable.");
      const path = await api.restoreDocumentDraft(id);
      if (!path) throw new Error("The recovered copy has no file path.");
      return (await api.importLocalFile(path)).id;
    },
    async list() {
      const [page, lastOpened] = await Promise.all([api.listDocuments({}), recentsByPath()]);
      const out: FileMeta[] = [];
      for (const record of page.items) {
        const meta = toFileMeta(record, lastOpened);
        if (meta) out.push(meta);
      }
      return out;
    },

    async create(type, folderId): Promise<FileMeta> {
      // There is no blank picture to start from; images come from a run.
      if (type === "image") throw new Error(translate("shell.service.file.imageNotBlank"));
      if (!api.createBlankDocument) {
        throw new NotImplementedError(
          "files.create",
          translate("shell.service.file.createNeedsRuntime"),
        );
      }
      const record = await api.createBlankDocument(
        EXTENSIONS[type] as "docx" | "xlsx" | "pptx",
        folderId,
      );
      const meta = toFileMeta(record, await recentsByPath());
      if (!meta) throw new Error(`Unsupported document type: ${record.documentType}`);
      return meta;
    },

    async openFromDisk() {
      const record = await api.openLocalFile();
      // Cancelling a picker is an ordinary thing to do.
      if (!record) return null;
      const meta = toFileMeta(record, await recentsByPath());
      // The Go side only accepts docx/xlsx/pptx, so this cannot normally fire —
      // it is here because returning null for "opened but unmappable" would be
      // indistinguishable from "cancelled", and the file would just not appear.
      if (!meta) throw new Error(`Unsupported document type: ${record.documentType}`);
      return meta;
    },

    async openDropped(path) {
      const record = await api.importLocalFile(path);
      const meta = toFileMeta(record, await recentsByPath());
      if (!meta) throw new Error(`Unsupported document type: ${record.documentType}`);
      return meta;
    },

    onDropFromDisk(callback) {
      const host = desktopPreload();
      if (host) return onDiskDrop(file => host.droppedPath(file), callback);
      return api.onFileDrop(callback);
    },

    async open(id) {
      const record = await api.getDocument(id);
      // openRecentFile records the open; it is what moves lastOpenedAt.
      await api.openRecentFile({
        filePath: record.filePath,
        fileName: record.fileName,
        documentType: record.documentType,
        source: "generated",
        lastOpenedAt: new Date().toISOString(),
        ...(record.currentArtifactTaskId ? { taskId: record.currentArtifactTaskId } : {}),
        ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
      });
      return read(id);
    },

    async move(id, folderId) {
      await api.moveDocument(id, folderId);
    },

    async rename(id, name) {
      await api.renameDocument(id, name);
    },

    async duplicate(id) {
      const copy = await api.duplicateDocument(id);
      const meta = toFileMeta(copy, await recentsByPath());
      if (!meta) throw new Error(`Unsupported document type: ${copy.documentType}`);
      return meta;
    },

    async setPinned(id, pinned) {
      await api.setDocumentPinned(id, pinned);
    },

    async save(id) {
      // The bytes are the canvas adapter's — each editor saves through its own
      // session (savePptxEditorSnapshot, saveXlsxEditor, saveDocx). What this
      // owns is the flag those saves clear, and it is called only once that
      // save has resolved: a caller that reached here after a rejected write
      // would be marking unsaved work as saved.
      dirtyFiles.delete(id);
      failures.delete(id);
      persistFailures();
    },

    async setFailure(id, failure) {
      if (failure) failures.set(id, failure);
      else failures.delete(id);
      persistFailures();
    },

    /**
     * Unregisters the file. Nothing is deleted from disk.
     *
     * This used to forget the recent-files entry and stop there, which removed
     * nothing the user could see: `list` reads `listDocuments`, so the row came
     * straight back on the next reload and the menu item looked dead.
     *
     * `removeDocument` is the call that removes a row this list shows. It also
     * decides which removal a row needs — a generated document goes through its
     * task, so a run still in flight is cancelled first — because that is a fact
     * about the desktop's storage, not about the UI.
     */
    async remove(id) {
      dirtyFiles.delete(id);
      failures.delete(id);
      persistFailures();
      if (api.removeDocument) {
        await api.removeDocument(id);
        return;
      }
      // An older runtime has no document-level removal. A generated document can
      // still go through the task that produced it; an imported file has no task
      // and cannot be removed at all, which is said rather than swallowed.
      const record = await api.getDocument(id);
      const taskId = record.currentArtifactTaskId?.trim();
      if (!taskId) {
        throw new NotImplementedError(
          "files.remove",
          translate("shell.service.file.removeNeedsRuntime"),
        );
      }
      await api.deleteDocument(taskId);
    },

    async pathOf(id) {
      const record = await api.getDocument(id);
      return record.filePath;
    },

    async setDirty(id, dirty) {
      if (dirty) dirtyFiles.add(id);
      else dirtyFiles.delete(id);
    },

    forget(id) {
      dirtyFiles.delete(id);
      failures.delete(id);
      persistFailures();
    },
  };
}

export { EXTENSIONS as FILE_EXTENSIONS };
