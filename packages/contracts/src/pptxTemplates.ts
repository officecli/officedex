export type PptxTemplateStatus =
  | "uploaded"
  | "imported"
  | "assets_extracted"
  | "analyzing"
  | "ready"
  | "failed";

export interface PptxTemplateAssetSummary {
  id: string;
  name: string;
  sourceFileName: string;
  sourceSha256?: string;
  localAssetDir: string;
  status: PptxTemplateStatus;
  version: number;
  previewPath?: string;
  pageCount?: number;
  supportedPageTypes: string[];
  assetCounts: {
    logo: number;
    icons: number;
    images: number;
    decorative: number;
  };
  warnings: string[];
  createdAt: string;
  updatedAt: string;
}
