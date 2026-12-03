export type DocumentType = "pptx" | "docx" | "xlsx" | "report" | "img" | "gif";

export type ImageRatio = "square" | "landscape" | "portrait";

export interface PptxTemplateProgress {
  id: string;
  name: string;
  sourceFileName: string;
  localAssetDir: string;
  status: "uploaded" | "imported" | "assets_extracted" | "analyzing" | "ready" | "failed";
  stage: "copy" | "convert" | "extract" | "analyze" | "skill" | "ready" | "imported" | "failed";
  step: number;
  steps: number;
  error?: string;
}
