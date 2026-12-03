export type ToolbarMode = "compact" | "full";
export type EditorClientTool =
  | { tool: "word.replaceSelection"; args: { text: string } }
  | { tool: "presentation.addTextBox"; args: { slide: number; text: string } }
  | { tool: "presentation.snapshot"; args: Record<string, never> }
  | { tool: "sheet.setData"; args: { row: number; column: number; data: Record<string, unknown>[][] } };
export type EditorClientToolName = EditorClientTool["tool"];
export type HostToEditorCommand =
  | { id: string; method: "reload"; content: string; nextChangeSetRevision?: number }
  | { id: string; method: "setToolbar"; mode: ToolbarMode }
  | { id: string; method: "setZoom"; zoom: number }
  | { id: string; method: "resolveSelection" | "undo" | "redo" | "saveIntent" }
  | ({ id: string; method: "agent.exec"; callId: string } & EditorClientTool);

export type KitPortRequest =
  | { id: string; method: "bootstrap" | "fontCatalog" }
  | { id: string; method: "apply"; body: string; seq: number }
  | { id: string; method: "store"; extension: string; kind?: string; bytes: ArrayBuffer }
  | { id: string; method: "fontPrioritize"; family: string }
  | { id: string; method: "clipboardStage"; copyId: string; references: string[] }
  | { id: string; method: "clipboardResolve"; references: string[]; copyId?: string; sourceDocumentId?: string }
  | { id: string; method: "save"; target?: string; overwrite?: boolean }
  | { id: string; method: "reportState"; dirty: boolean; undoable: boolean; redoable: boolean; zoom?: number }
  | { id: string; method: "reportSelection"; summary: string; hasSelection: boolean; revision: number };
