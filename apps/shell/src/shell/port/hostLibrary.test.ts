import { expect, it, vi } from "vitest";
import { createHostLibrary } from "../../services/hostLibrary";
import { createHostHttp } from "../../services/hostHttp";

function library(send: typeof fetch) {
  const request = createHostHttp(async () => ({ origin: "http://127.0.0.1:49001", token: "a".repeat(64) }), send);
  return createHostLibrary(request, () => "");
}

it("distinguishes a cancelled picker from a failed read", async () => {
  const send = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(null))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  const { files } = library(send);
  expect(await files.openFromDisk()).toBeNull();
  await expect(files.openFromDisk()).rejects.toThrow(/omitted/);
  await expect(files.openFromDisk()).rejects.toThrow(/503/);
});

it("moves by folder ID, and restores a draft by opening its new file ID", async () => {
  const send = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(Response.json({ id: "restored-copy" }));
  const { files } = library(send);
  await files.move("file 1", "folder-2");
  expect(await files.restoreDraftCopy("draft 1")).toBe("restored-copy");
  expect(send.mock.calls.map(([url, init]) => [new URL(String(url)).pathname, init?.method, init?.body])).toEqual([
    ["/v1/files/file%201", "PATCH", '{"folderId":"folder-2"}'],
    ["/v1/files/drafts/draft%201/restore", "POST", undefined],
  ]);
});
