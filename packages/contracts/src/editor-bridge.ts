export type ToolbarMode = "compact" | "full";
export interface KitViewSession {
  fileId: string;
  sessionId: string;
  suite: "document" | "sheet" | "presentation";
}

export type KitViewEvent =
  | { sessionId: string; type: "state"; dirty: boolean; zoom?: number }
  | { sessionId: string; type: "selection"; hasSelection: boolean; summary: string; revision: number }
  | { sessionId: string; type: "failure"; detail: string };

/** Trusted workspace controls. Each operation targets a library record or an opened Kit session. */
export interface KitViewPort {
  open(fileId: string, options: { toolbar?: ToolbarMode; zoom?: number }): Promise<KitViewSession>;
  close(sessionId: string): Promise<void>;
  discard(sessionId: string): Promise<void>;
  saveCopy(sessionId: string): Promise<{ filePath: string } | null>;
  importDisk(sessionId: string): Promise<void>;
  timeline(sessionId: string): Promise<Array<{ id: string; label: string }>>;
  importTimeline(sessionId: string, snapshotId: string): Promise<KitViewSession>;
  command(sessionId: string, command: HostToEditorCommand): Promise<unknown>;
  onEvent(callback: (event: KitViewEvent) => void): () => void;
}
export type EditorClientTool =
  | { tool: "word.replaceSelection"; args: { text: string } }
  | { tool: "presentation.addTextBox"; args: { slide: number; text: string } }
  | { tool: "presentation.snapshot"; args: Record<string, never> }
  | { tool: "sheet.setData"; args: { row: number; column: number; data: Record<string, unknown>[][] } };
export type EditorClientToolName = EditorClientTool["tool"];
export type HostToEditorCommand =
  | { id: string; method: "exportCopy"; copyToken: string }
  | { id: string; method: "reload"; content: string; nextChangeSetRevision?: number }
  | { id: string; method: "setToolbar"; mode: ToolbarMode }
  | { id: string; method: "setZoom"; zoom: number }
  | { id: string; method: "resolveSelection" | "undo" | "redo" | "saveIntent" }
  | ({ id: string; method: "agent.exec"; callId: string } & EditorClientTool);

export type KitPortRequest =
  | { id: string; method: "exportCopy"; copyToken: string }
  | { id: string; method: "bootstrap" | "fontCatalog" }
  | { id: string; method: "apply"; body: string; seq: number }
  | { id: string; method: "store"; extension: string; kind?: string; bytes: ArrayBuffer }
  | { id: string; method: "fontPrioritize"; family: string }
  | { id: string; method: "clipboardStage"; copyId: string; references: string[] }
  | { id: string; method: "clipboardResolve"; references: string[]; copyId?: string; sourceDocumentId?: string }
  | { id: string; method: "save"; target?: string; overwrite?: boolean }
  | { id: string; method: "reportState"; dirty: boolean; undoable: boolean; redoable: boolean; zoom?: number }
  | { id: string; method: "reportSelection"; summary: string; hasSelection: boolean; revision: number };
