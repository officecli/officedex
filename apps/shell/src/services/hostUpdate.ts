import type { UpdatePort, UpdateStatus } from "@officedex/contracts/services";
import type { AppUpdateEvent } from "../shared/types";
import { hostResult, type HostRequest } from "./hostHttp";
import { projectUpdateStatus } from "./update";

type DownloadStatus = UpdateStatus & { bytesDone?: number; bytesTotal?: number };

export function createHostUpdate(request: HostRequest, prepareInstall?: () => Promise<void>): UpdatePort {
  const listeners = new Set<(event: AppUpdateEvent) => void>();
  const statusListeners = new Set<(value: UpdateStatus) => void>();
  const emit = (event: AppUpdateEvent) => { for (const listener of listeners) listener(event); };
  async function snapshot(method: "GET" | "POST", route: string) {
    const value = await hostResult(request<DownloadStatus>(method, route));
    return { ...value, ...projectUpdateStatus(value) };
  }
  const read = () => snapshot("GET", "/v1/update/status");
  let revision = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function stopWatching() {
    revision++;
    clearTimeout(timer);
    timer = undefined;
  }
  function publish(snapshot: DownloadStatus) {
    emit({ type: "status", status: snapshot, release: snapshot.release ?? undefined });
    for (const listener of statusListeners) listener(snapshot);
    if (snapshot.lastError) emit({ type: "error", message: snapshot.lastError });
    else if (snapshot.downloadedPath) emit({ type: "downloaded", downloadedPath: snapshot.downloadedPath });
    else if (snapshot.downloading) emit({ type: "progress", bytesDone: snapshot.bytesDone, bytesTotal: snapshot.bytesTotal });
  }
  function watchDownload() {
    if (timer || (!listeners.size && !statusListeners.size)) return;
    const epoch = revision;
    timer = setTimeout(async () => {
      try {
        const snapshot = await read();
        if (epoch !== revision) return;
        timer = undefined;
        publish(snapshot);
        if (snapshot.downloading && !snapshot.lastError) watchDownload();
      } catch (reason) {
        if (epoch !== revision) return;
        timer = undefined;
        emit({ type: "error", message: reason instanceof Error ? reason.message : String(reason) });
      }
    }, 500);
  }
  function listen<T>(set: Set<T>, listener: T) {
    set.add(listener);
    return () => {
      set.delete(listener);
      if (!listeners.size && !statusListeners.size) stopWatching();
    };
  }
  return {
    version: async () => (await read()).currentVersion,
    async status() {
      const snapshot = await read();
      if (snapshot.downloading) watchDownload();
      return snapshot;
    },
    async check() {
      const result = await snapshot("POST", "/v1/update/check");
      if (result.downloading) watchDownload();
      return result;
    },
    async download() {
      stopWatching();
      const epoch = revision;
      await request("POST", "/v1/update/download");
      if (epoch === revision) watchDownload();
    },
    async install() {
      await prepareInstall?.();
      await request("POST", "/v1/update/install");
    },
    async cancel() {
      await request("POST", "/v1/update/cancel");
      stopWatching();
    },
    onEvent: listener => listen(listeners, listener),
    subscribe: listener => listen(statusListeners, listener),
  };
}
