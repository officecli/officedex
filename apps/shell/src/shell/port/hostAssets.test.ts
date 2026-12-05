import { afterEach, expect, it, vi } from "vitest";
import { createHostAssets } from "../../services/hostAssets";
import { createHostHttp } from "../../services/hostHttp";
import { createShellPort } from "./createShellPort";

const origin = "http://127.0.0.1:49152";
const token = "a".repeat(64);
const chosen = "3dcad491-245d-4699-a093-1ef3fdd2a037";
const sourceGrant = "ccba32cd-a98f-4e61-b48f-32513a4e0e81";
const template = {
  id: "tpl-quarterly", name: "Quarterly", sourceFileName: "Quarterly.PPTX",
  localAssetDir: "/data/templates/tpl-quarterly", version: 1, status: "ready",
  supportedPageTypes: [], assetCounts: { logo: 0, icons: 0, images: 0, decorative: 0 },
  warnings: [], createdAt: "2026-12-05", updatedAt: "2026-12-05",
};
const connection = async () => ({ origin, token });

function native() {
  return {
    connection,
    pickAssets: vi.fn(async (kind: "attachments" | "references"): Promise<string[] | null> =>
      kind === "attachments" ? ["/chosen/Report.docx"] : null),
    pickTemplateSource: vi.fn(async () => ({ selectionId: chosen, fileName: "Quarterly.PPTX" })),
    grantTemplateSource: vi.fn(async (_selectionId: string) => ({ path: "/canonical/Quarterly.PPTX", sourceGrant })),
    readImage: vi.fn(async (_id: string) => ({ bytes: Uint8Array.of(1, 2, 3), type: "image/gif" })),
    copyFile: vi.fn(async (_id: string) => null),
    readImageReference: vi.fn(async (_path: string) => ({ bytes: Uint8Array.of(4, 5), type: "image/png" })),
    importImageReference: vi.fn(async (_bytes: Uint8Array, _extension: string) => "/data/reference/file.jpg"),
  };
}

afterEach(() => vi.unstubAllGlobals());

it("uses the authenticated Host template catalog and renews the selected file grant for each import", async () => {
  const desktop = native();
  const send = vi.fn(async (url: URL, init: RequestInit) => {
    expect(url.origin).toBe(origin);
    expect(new Headers(init.headers).get("Authorization")).toBe(`Bearer ${token}`);
    if (init.method === "POST") {
      expect(desktop.grantTemplateSource).toHaveBeenCalledWith(chosen);
      expect(JSON.parse(String(init.body))).toEqual({ sourcePath: "/canonical/Quarterly.PPTX", sourceGrant, name: "Quarterly" });
      return Response.json({ ...template, ...(send.mock.calls.filter(([, options]) => options.method === "POST").length === 1
        ? { status: "failed", warnings: ["Analysis failed."] } : {}) });
    }
    if (init.method === "PATCH") {
      expect(JSON.parse(String(init.body))).toEqual({ name: "New name" });
      return Response.json(template);
    }
    return init.method === "DELETE" ? new Response(null, { status: 204 }) : Response.json([template]);
  });
  const { pptxTemplates } = createHostAssets(createHostHttp(connection, send as typeof fetch), desktop);
  expect(await pptxTemplates.pick()).toEqual({ path: chosen, fileName: "Quarterly.PPTX" });
  expect(await pptxTemplates.list()).toEqual([template]);
  const progress = vi.fn();
  await expect(pptxTemplates.learn({ sourcePath: chosen, name: "Quarterly" }, progress)).rejects.toThrow("Analysis failed.");
  expect(progress).toHaveBeenLastCalledWith(expect.objectContaining({ stage: "failed" }));
  await expect(pptxTemplates.learn({ sourcePath: chosen, name: "Quarterly" }, progress)).resolves.toEqual(template);
  expect(progress).toHaveBeenLastCalledWith(expect.objectContaining({ stage: "ready" }));
  await pptxTemplates.rename(template.id, "New name");
  await pptxTemplates.remove(template.id);
  await expect(pptxTemplates.remove("..")).rejects.toThrow("Invalid template ID");
  expect(desktop.grantTemplateSource).toHaveBeenCalledTimes(2);
  expect(send.mock.calls.map(([url, init]) => `${init.method} ${url.pathname}`)).toEqual([
    "GET /v1/pptx-templates", "POST /v1/pptx-templates", "POST /v1/pptx-templates",
    "PATCH /v1/pptx-templates/tpl-quarterly", "DELETE /v1/pptx-templates/tpl-quarterly",
  ]);
});

it("wires the Electron shell to native attachment and image operations", async () => {
  const desktop = native();
  vi.stubGlobal("documents", desktop);
  const ui = createShellPort();
  expect(await ui.pickAttachmentPaths?.()).toEqual(["/chosen/Report.docx"]);
  expect(await ui.images?.pickReferences?.()).toBeNull();
  expect(await ui.pptxTemplates?.pick()).toEqual({ path: chosen, fileName: "Quarterly.PPTX" });
  expect(desktop.pickAssets.mock.calls.flat()).toEqual(["attachments", "references"]);
  expect(desktop.pickTemplateSource).toHaveBeenCalledOnce();
  expect(await ui.images?.readFile("image-id")).toMatchObject({ type: "image/gif", size: 3 });
  expect(await ui.images?.readPath("/data/reference/file.png")).toMatchObject({ type: "image/png", size: 2 });
  expect(await ui.images?.saveCopy("image-id")).toBeNull();
  expect(desktop.copyFile).toHaveBeenCalledWith("image-id");
  const file = { type: "image/jpeg", size: 2, arrayBuffer: async () => Uint8Array.of(5, 6).buffer } as File;
  expect(await ui.images?.importReference(file)).toBe("/data/reference/file.jpg");
  expect(desktop.importImageReference).toHaveBeenLastCalledWith(Uint8Array.of(5, 6), "jpg");
  await expect(ui.images?.importReference({ ...file, type: "image/svg+xml" } as File)).rejects.toThrow("Unsupported image");
  expect(desktop.importImageReference).toHaveBeenCalledTimes(1);
});

it("keeps browser preview picker behavior outside Electron", async () => {
  vi.stubGlobal("documents", undefined);
  const ui = createShellPort();
  await expect(ui.pickAttachmentPaths?.()).resolves.toBeNull();
  await expect(ui.pptxTemplates?.pick()).resolves.toBeNull();
});
