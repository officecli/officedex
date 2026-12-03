import { expect, it, vi } from "vitest";
import { createHostUpdate } from "../../services/hostUpdate";
import { createHostHttp } from "../../services/hostHttp";

it("projects the available release and observes a completed download", async () => {
  vi.useFakeTimers();
  try {
    const status = { currentVersion: "1", latestVersion: "2", mandatory: false, updateAvailable: true,
      downloadedPath: null, downloading: false, lastError: null, release: { version: "2" } };
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(status))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({ ...status, downloading: true, bytesDone: 10, bytesTotal: 100 }))
      .mockResolvedValueOnce(Response.json({ ...status, downloadedPath: "/tmp/update" }));
    const update = createHostUpdate(createHostHttp(async () => ({ origin: "http://127.0.0.1:49321", token: "a".repeat(64) }), send));
    const listener = vi.fn();
    const off = update.onEvent(listener);
    expect(await update.check()).toMatchObject({ available: true, release: { version: "2" } });
    await update.download();
    await vi.advanceTimersByTimeAsync(500);
    expect(listener).toHaveBeenCalledWith({ type: "progress", bytesDone: 10, bytesTotal: 100 });
    await vi.advanceTimersByTimeAsync(500);
    expect(listener).toHaveBeenCalledWith({ type: "downloaded", downloadedPath: "/tmp/update" });
    off();
    await vi.advanceTimersByTimeAsync(2000);
    expect(send).toHaveBeenCalledTimes(4);
  } finally {
    vi.clearAllTimers();
    vi.useRealTimers();
  }
});
