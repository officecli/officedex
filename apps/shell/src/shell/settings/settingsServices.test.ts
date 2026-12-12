import { expect, it, vi } from "vitest";
import { createBrowserPreviewAPI } from "../../renderer/bridge/browserPreview";
import { createModelService } from "../../services/models";
import { createFileService } from "../../services/files";
import type { DesktopAPI } from "../../shared/types";

it("only requests a paid official probe for the explicitly confirmed target", async () => {
  const testProvider = vi.fn<DesktopAPI["testProvider"]>().mockResolvedValue({
    ok: true, httpStatus: 200, url: "", latencyMs: 1,
  });
  const models = createModelService({ ...createBrowserPreviewAPI(), testProvider });
  await models.probe("configured");
  await models.probe("confirmed-paid-official");
  expect(testProvider.mock.calls).toEqual([[], [
    { useProviderOverride: true, llmProvider: null, allowPaidOfficialProbe: true },
  ]]);
});

it("imports only the path returned for the restored copy", async () => {
  const restored = "/workspace/example-recovered-1.docx";
  const backend = createBrowserPreviewAPI();
  const restore = vi.fn().mockResolvedValueOnce(restored).mockResolvedValueOnce("");
  const importCopy = vi.spyOn(backend, "importLocalFile");
  importCopy.mockResolvedValue({ id: "copy" } as Awaited<ReturnType<DesktopAPI["importLocalFile"]>>);
  const files = createFileService({ ...backend, restoreDocumentDraft: restore });
  expect(await files.restoreDraftCopy("draft")).toBe("copy");
  await expect(files.restoreDraftCopy("draft")).rejects.toThrow(/path/);
  expect(importCopy.mock.calls).toEqual([[restored]]);
});
