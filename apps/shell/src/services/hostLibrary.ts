import type { FileMeta, FilePort, Folder, FolderPort } from "@officedex/contracts/uiPort";
import { hostResult as body, type HostRequest } from "./hostHttp";
import { onDiskDrop } from "./diskDrop";
import { DEFAULT_FOLDER_ID } from "./files";

function item(collection: string, id: string): string {
  if (!id || id === "." || id === "..") throw new Error("Invalid library record ID");
  return `/v1/${collection}/${encodeURIComponent(id)}`;
}

export function createHostLibrary(request: HostRequest, droppedPath: (file: File) => string): {
  files: FilePort;
  folders: FolderPort;
} {
  const folders: FolderPort = {
    list: () => body(request<Folder[]>("GET", "/v1/folders")),
    create: name => body(request<Folder>("POST", "/v1/folders", { name })),
    async rename(id, name) {
      if (id !== DEFAULT_FOLDER_ID) await request("PATCH", item("folders", id), { name });
    },
    async remove(id) {
      if (id !== DEFAULT_FOLDER_ID) await request("DELETE", item("folders", id));
    },
  };
  const dirty = new Set<string>();
  const withEditState = (file: FileMeta): FileMeta => ({ ...file, dirty: dirty.has(file.id) });
  const readFile = async (route: string, value?: unknown) =>
    withEditState(await body(request<FileMeta>("POST", route, value)));
  const files: FilePort = {
    listDrafts: () => body(request<Awaited<ReturnType<FilePort["listDrafts"]>>>("GET", "/v1/files/drafts")),
    async restoreDraftCopy(id) {
      const copy = await readFile(`${item("files/drafts", id)}/restore`);
      return copy.id;
    },
    list: async () => (await body(request<FileMeta[]>("GET", "/v1/files"))).map(withEditState),
    async create(type, folderId) {
      if (type === "image") throw new Error("Cannot create a blank image");
      return readFile("/v1/files", { type, folderId });
    },
    async openFromDisk() {
      const result = await body(request<FileMeta | null>("POST", "/v1/files/open-disk"));
      return result === null ? null : withEditState(result);
    },
    openDropped: path => readFile("/v1/files/import-dropped", { path }),
    onDropFromDisk: listener => onDiskDrop(droppedPath, listener),
    open: id => readFile(`${item("files", id)}/open`),
    async move(id, folderId) { await request("PATCH", item("files", id), { folderId }); },
    async rename(id, name) { await request("PATCH", item("files", id), { name }); },
    duplicate: id => readFile(`${item("files", id)}/duplicate`),
    async setPinned(id, pinned) { await request("PATCH", item("files", id), { pinned }); },
    async setDirty(id, changed) {
      if (changed) dirty.add(id);
      else dirty.delete(id);
    },
    async save(id) {
      await request("PATCH", item("files", id), { failure: null });
      dirty.delete(id);
    },
    async setFailure(id, failure) { await request("PATCH", item("files", id), { failure }); },
    async remove(id) {
      await request("DELETE", item("files", id));
      dirty.delete(id);
    },
    pathOf: id => body(request<string>("GET", `${item("files", id)}/path`)),
  };
  return { files, folders };
}
