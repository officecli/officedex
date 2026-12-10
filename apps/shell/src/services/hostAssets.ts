import type { PptxTemplateAssetSummary } from "../shared/pptxTemplates";
import type { ImagePort, PptxTemplatePort, UiPort } from "../shared/uiPort";
import type { DesktopPreload } from "../shell/port/nativeWindow";
import { hostResult, type HostRequest } from "./hostHttp";

const templatesRoute = "/v1/pptx-templates";
const imageTypes = new Map([
  ["image/png", "png"], ["image/jpeg", "jpg"], ["image/webp", "webp"],
]);
const maxReferenceBytes = 20 * 1024 * 1024;

type DesktopAssets = Pick<DesktopPreload,
  "pickAssets" | "pickTemplateSource" | "grantTemplateSource" | "readImage" | "copyFile" | "readImageReference" | "importImageReference">;

function templateRoute(id: string) {
  if (!/^tpl-[a-z0-9][a-z0-9-]{0,122}$/.test(id)) throw new Error("Invalid template ID");
  return `${templatesRoute}/${encodeURIComponent(id)}`;
}

function imageBlob({ bytes, type }: Awaited<ReturnType<DesktopAssets["readImage"]>>) {
  return new Blob([bytes], { type });
}

export function createHostAssets(request: HostRequest, desktop: DesktopAssets): {
  pptxTemplates: PptxTemplatePort;
  listSkills: NonNullable<UiPort["listSkills"]>;
  images: ImagePort;
  pickAttachmentPaths: NonNullable<UiPort["pickAttachmentPaths"]>;
} {
  return {
    listSkills: () => hostResult(request<Array<{ name: string; description: string }>>("GET", "/v1/skills")),
    pickAttachmentPaths: () => desktop.pickAssets("attachments"),
    pptxTemplates: {
      list: () => hostResult(request<PptxTemplateAssetSummary[]>("GET", templatesRoute)),
      async pick() {
        const selected = await desktop.pickTemplateSource();
        // Jobs keep the selection ID, so a later pick of the same path cannot replace it.
        return selected && { path: selected.selectionId, fileName: selected.fileName };
      },
      async learn({ sourcePath, name }, onProgress) {
        const granted = await desktop.grantTemplateSource(sourcePath);
        const template = await hostResult(request<PptxTemplateAssetSummary>("POST", templatesRoute, {
          sourcePath: granted.path, sourceGrant: granted.sourceGrant, name,
        }));
        const { id, sourceFileName, localAssetDir, status } = template;
        const stage = status === "ready" ? "ready" : status === "failed" ? "failed" : "imported";
        const error = status !== "ready" ? template.warnings[0] || "Template analysis did not finish." : undefined;
        onProgress({ id, name: template.name, sourceFileName, localAssetDir, status, stage, step: 1, steps: 1, error });
        // A failed import must not cause the caller to remove the template it was replacing.
        if (error) throw new Error(error);
        return template;
      },
      async rename(id, name) { await request("PATCH", templateRoute(id), { name }); },
      async remove(id) { await request("DELETE", templateRoute(id)); },
    },
    images: {
      pickReferences: () => desktop.pickAssets("references"),
      async importReference(file) {
        const extension = imageTypes.get(file.type);
        if (!extension || file.size === 0 || file.size > maxReferenceBytes) throw new Error("Unsupported image reference");
        return desktop.importImageReference(new Uint8Array(await file.arrayBuffer()), extension);
      },
      async readPath(path) { return imageBlob(await desktop.readImageReference(path)); },
      async readFile(id) { return imageBlob(await desktop.readImage(id)); },
      saveCopy: id => desktop.copyFile(id),
    },
  };
}
