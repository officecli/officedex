import { Node as ProseMirrorNode, Schema } from "prosemirror-model";
import type { EditorState } from "prosemirror-state";

import type { Mention } from "../../shared/uiPort";
import type { TemplateReference } from "./templateReference";

export type InlineTokenKind = "template" | "skill" | "mcp" | "mention";

export interface InlineTokenData {
  kind: InlineTokenKind;
  id: string;
  label: string;
  /** PPT template metadata when `kind === "template"`. */
  version?: number;
  localAssetDir?: string;
  /** File/folder mention metadata when `kind === "mention"`. */
  mentionKind?: Mention["kind"];
  ext?: string;
}

export interface TokenRangeTrigger {
  from: number;
  to: number;
  query: string;
}

export interface ComposerDocSnapshot {
  isEmpty: boolean;
  /** Human-readable plain text including all inline tokens (for copy/history/test value). */
  plainText: string;
  /** Text sent in `submission.text` (template stripped; skill/mcp/mention kept naturally in sentence). */
  submissionText: string;
  /** Non-whitespace text outside template tokens; a template alone is not a task. */
  hasTaskBody: boolean;
  template: TemplateReference | null;
  skillNames: string[];
  mcpServers: Array<{ id: string; name: string }>;
  mentions: Mention[];
  tokens: InlineTokenData[];
}

export function serializeTokenMeta(token: InlineTokenData): string {
  if (token.kind === "template") {
    return JSON.stringify({ version: token.version ?? 1, localAssetDir: token.localAssetDir ?? "" });
  }
  if (token.kind === "mention") {
    return JSON.stringify({ mentionKind: token.mentionKind ?? "file", ext: token.ext ?? "file" });
  }
  return "";
}

export function parseTokenFromNode(node: ProseMirrorNode): InlineTokenData {
  const kind = (node.attrs.kind || "mcp") as InlineTokenKind;
  const id = String(node.attrs.id ?? "");
  const label = String(node.attrs.label ?? "");
  let parsed: Record<string, unknown> = {};
  if (typeof node.attrs.meta === "string" && node.attrs.meta) {
    try {
      parsed = JSON.parse(node.attrs.meta) as Record<string, unknown>;
    } catch {
      parsed = {};
    }
  }
  if (kind === "template") {
    return {
      kind,
      id,
      label,
      version: typeof parsed.version === "number" ? parsed.version : 1,
      localAssetDir: typeof parsed.localAssetDir === "string" ? parsed.localAssetDir : "",
    };
  }
  if (kind === "mention") {
    return {
      kind,
      id,
      label,
      mentionKind: parsed.mentionKind === "folder" ? "folder" : "file",
      ext: typeof parsed.ext === "string" ? parsed.ext : "file",
    };
  }
  return { kind, id, label };
}

export function tokenToAttrs(token: InlineTokenData) {
  return {
    kind: token.kind,
    id: token.id,
    label: token.label,
    meta: serializeTokenMeta(token),
  };
}

export function tokenPlainText(token: InlineTokenData): string {
  switch (token.kind) {
    case "template":
    case "skill":
      return `/${token.label}`;
    case "mention":
      return `@${token.label}`;
    case "mcp":
      return token.label;
  }
}

export const richComposerSchema = new Schema({
  nodes: {
    doc: {
      content: "paragraph+",
    },
    paragraph: {
      content: "(text | inlineToken)*",
      toDOM() {
        return ["p", 0];
      },
      parseDOM: [{ tag: "p" }],
    },
    text: {
      group: "inline",
    },
    inlineToken: {
      inline: true,
      group: "inline",
      atom: true,
      selectable: true,
      draggable: false,
      attrs: {
        kind: { default: "mcp" },
        id: { default: "" },
        label: { default: "" },
        meta: { default: "" },
      },
      toDOM(node) {
        const kind = String(node.attrs.kind ?? "mcp");
        const id = String(node.attrs.id ?? "");
        const label = String(node.attrs.label ?? "");
        const attrs: Record<string, string> = {
          class: "dx-inline-token",
          "data-token-kind": kind,
          contenteditable: "false",
        };
        if (kind === "mcp") attrs["data-mcp"] = id;
        else if (kind === "skill") attrs["data-skill"] = id;
        else if (kind === "template") attrs["data-template"] = id;
        else if (kind === "mention") attrs["data-mention"] = id;
        return ["span", attrs, label];
      },
      parseDOM: [
        {
          tag: "span.dx-inline-token[data-token-kind]",
          getAttrs(dom) {
            if (!(dom instanceof HTMLElement)) return false;
            const kind = dom.getAttribute("data-token-kind") ?? "mcp";
            const id =
              dom.getAttribute("data-mcp") ??
              dom.getAttribute("data-skill") ??
              dom.getAttribute("data-template") ??
              dom.getAttribute("data-mention") ??
              "";
            return {
              kind,
              id,
              label: dom.textContent ?? "",
              meta: dom.getAttribute("data-token-meta") ?? "",
            };
          },
        },
      ],
    },
  },
});

export function docFromPlainText(text: string): ProseMirrorNode {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const paragraphs = lines.map((line) =>
    richComposerSchema.nodes.paragraph.create(null, line ? richComposerSchema.text(line) : null),
  );
  return richComposerSchema.nodes.doc.create(null, paragraphs);
}

export function docFromJson(json: unknown, fallbackText = ""): ProseMirrorNode {
  if (json && typeof json === "object") {
    try {
      const parsed = ProseMirrorNode.fromJSON(richComposerSchema, json);
      if (parsed.type.name === "doc" && parsed.childCount > 0) return parsed;
    } catch {
      /* fall back to plain text */
    }
  }
  return docFromPlainText(fallbackText);
}

export function extractComposerDoc(doc: ProseMirrorNode): ComposerDocSnapshot {
  const plainLines: string[] = [];
  const submissionLines: string[] = [];
  let template: TemplateReference | null = null;
  const skillNames: string[] = [];
  const skillSeen = new Set<string>();
  const mcpServers: Array<{ id: string; name: string }> = [];
  const mcpSeen = new Set<string>();
  const mentions: Mention[] = [];
  const mentionSeen = new Set<string>();
  const tokens: InlineTokenData[] = [];
  let hasAnyContent = false;
  let hasNonTemplateText = false;

  doc.forEach((paragraph) => {
    let plain = "";
    let submission = "";
    let prevWasEmittedToken = false;
    paragraph.forEach((child) => {
      if (child.isText) {
        const value = child.text ?? "";
        if (value.length > 0) hasAnyContent = true;
        if (value.trim().length > 0) hasNonTemplateText = true;
        plain += value;
        if (prevWasEmittedToken && value.length > 0 && !/^[\s,.;:!?，。；：！？、)\]】]/.test(value)) {
          submission += " ";
        }
        submission += value;
        prevWasEmittedToken = false;
        return;
      }
      if (child.type.name === "inlineToken") {
        hasAnyContent = true;
        const token = parseTokenFromNode(child);
        tokens.push(token);
        plain += tokenPlainText(token);
        if (token.kind === "template") {
          template = {
            id: token.id,
            name: token.label,
            version: token.version ?? 1,
            localAssetDir: token.localAssetDir ?? "",
          };
          // Template tokens are carried in `pptxTemplate` and omitted from `submission.text`.
          prevWasEmittedToken = false;
        } else {
          if (submission.length > 0 && !/\s$/.test(submission)) {
            submission += " ";
          }
          if (token.kind === "skill") {
            if (!skillSeen.has(token.id)) {
              skillSeen.add(token.id);
              skillNames.push(token.id);
            }
            submission += `/${token.label}`;
          } else if (token.kind === "mcp") {
            if (!mcpSeen.has(token.id)) {
              mcpSeen.add(token.id);
              mcpServers.push({ id: token.id, name: token.label });
            }
            submission += token.label;
          } else if (token.kind === "mention") {
            const kind = token.mentionKind ?? "file";
            const key = `${kind}:${token.id}`;
            if (!mentionSeen.has(key)) {
              mentionSeen.add(key);
              mentions.push({ kind, id: token.id, label: token.label });
            }
            submission += `@${token.label}`;
            hasNonTemplateText = true;
          }
          prevWasEmittedToken = true;
        }
      }
    });
    plainLines.push(plain);
    submissionLines.push(submission.replace(/[ \t]{2,}/g, " "));
  });

  const isEmpty = !hasAnyContent && doc.childCount <= 1;
  const plainText = plainLines.join("\n");
  const submissionText = submissionLines.join("\n").trim();

  return {
    isEmpty,
    plainText,
    submissionText,
    hasTaskBody: hasNonTemplateText,
    template,
    skillNames,
    mcpServers,
    mentions,
    tokens,
  };
}

/**
 * Finds an active `@query` or `/query` in the contiguous plain-text run
 * immediately before the caret inside the current paragraph, stopping at any
 * `inlineToken` boundary so typing after a pill never re-triggers an earlier token.
 */
export function detectTriggerAtSelection(state: EditorState): {
  mention: TokenRangeTrigger | null;
  slash: TokenRangeTrigger | null;
} {
  const { selection } = state;
  if (!selection.empty) return { mention: null, slash: null };
  const { $from } = selection;
  if ($from.parent.type.name !== "paragraph") return { mention: null, slash: null };

  const parentStart = $from.start();
  let runText = "";
  let runStart = $from.pos;
  let offset = $from.parentOffset;

  // Walk backwards through children of the current paragraph up to the caret.
  let pos = 0;
  const parts: Array<{ start: number; text: string | null }> = [];
  $from.parent.forEach((child) => {
    const end = pos + child.nodeSize;
    if (pos < offset) {
      if (child.isText) {
        const sliceEnd = Math.min(end, offset) - pos;
        parts.push({ start: pos, text: (child.text ?? "").slice(0, sliceEnd) });
      } else {
        parts.push({ start: pos, text: null });
      }
    }
    pos = end;
  });

  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const part = parts[i]!;
    if (part.text === null) break;
    runText = part.text + runText;
    runStart = parentStart + part.start;
  }

  const atMatch = /(?:^|\s)@([^@\n]{0,100})$/.exec(runText);
  if (atMatch) {
    const query = atMatch[1] ?? "";
    const from = $from.pos - query.length - 1;
    if (from >= runStart) {
      return { mention: { from, to: $from.pos, query }, slash: null };
    }
  }

  const slashMatch = /(?:^|\s)\/([^\n/]{0,80})$/.exec(runText);
  if (slashMatch) {
    const query = slashMatch[1] ?? "";
    const from = $from.pos - query.length - 1;
    if (from >= runStart) {
      return { mention: null, slash: { from, to: $from.pos, query } };
    }
  }

  return { mention: null, slash: null };
}
