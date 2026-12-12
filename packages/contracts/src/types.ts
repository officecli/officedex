export type DocumentType = "pptx" | "docx" | "xlsx" | "report" | "img" | "gif";

export interface AppPreferences {
  version: number;
  updateChannel?: "stable" | "beta";
  defaults: {
    documentType: DocumentType;
    enableImages: boolean;
    enableWebSearch: boolean;
    imageQuality: "standard" | "premium";
  };
  workspaceDir: string | null;
  outputDir: string | null;
  llmProvider: {
    type: "openai" | "anthropic" | "azure" | "custom" | "official";
    baseUrl: string;
    apiKey: string;
    model: string;
  } | null;
  onboardingCompletedAt: string | null;
  proxy: { enabled: boolean; url: string } | null;
  imageWatermark: { showWatermark: boolean; preferenceSource: "system" | "user" };
  waiting2048Enabled: boolean;
  usageAnalyticsEnabled: boolean;
}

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
