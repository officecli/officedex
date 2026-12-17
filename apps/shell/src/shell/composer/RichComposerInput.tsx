import { baseKeymap, chainCommands, deleteSelection, joinBackward, selectNodeBackward, splitBlock } from "prosemirror-commands";
import { history, redo, undo } from "prosemirror-history";
import { keymap } from "prosemirror-keymap";
import { Node as ProseMirrorNode, Slice } from "prosemirror-model";
import { EditorState, NodeSelection, TextSelection, type Command, type Transaction } from "prosemirror-state";
import { EditorView, type NodeView } from "prosemirror-view";
import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef } from "react";
import { flushSync } from "react-dom";

import { fileIconSvg } from "../kit/fileIcons";
import { isImeKeyEvent } from "./MentionMenu";
import {
  detectTriggerAtSelection,
  docFromJson,
  docFromPlainText,
  extractComposerDoc,
  parseTokenFromNode,
  richComposerSchema,
  tokenPlainText,
  tokenToAttrs,
  type ComposerDocSnapshot,
  type InlineTokenData,
  type TokenRangeTrigger,
} from "./richComposerSchema";

const SVG_NS = "http://www.w3.org/2000/svg";

/** Crisp 13px inline token glyph SVG markup for non-file tokens. */
function tokenGlyphHtml(token: InlineTokenData): string {
  if (token.kind === "mention") {
    const ext = token.mentionKind === "folder" ? "folder" : (token.ext || "file");
    const normalized = ext === "png" || ext === "jpg" || ext === "jpeg" || ext === "webp" ? "image" : ext;
    return `<span class="dx-inline-token-icon dx-inline-token-file-icon" aria-hidden="true">${fileIconSvg(normalized, { size: 14, decorative: true })}</span>`;
  }
  if (token.kind === "mcp") {
    // Lucide Plug
    return `<svg class="dx-inline-token-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/></svg>`;
  }
  if (token.kind === "skill") {
    // Antigravity-style code / skill badge (`</>`)
    return `<svg class="dx-inline-token-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="m10 9-3 3 3 3"/><path d="m14 9 3 3-3 3"/></svg>`;
  }
  // PPT template (Presentation)
  return `<svg class="dx-inline-token-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 3h20"/><path d="M21 3v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V3"/><path d="m7 21 5-5 5 5"/></svg>`;
}

function createInlineTokenNodeView(node: ProseMirrorNode): NodeView {
  const token = parseTokenFromNode(node);
  const dom = document.createElement("span");
  dom.className = "dx-inline-token";
  dom.setAttribute("data-token-kind", token.kind);
  dom.setAttribute("contenteditable", "false");
  if (token.kind === "mcp") dom.setAttribute("data-mcp", token.id);
  else if (token.kind === "skill") dom.setAttribute("data-skill", token.id);
  else if (token.kind === "template") dom.setAttribute("data-template", token.id);
  else if (token.kind === "mention") dom.setAttribute("data-mention", token.id);
  dom.title = token.label;

  const iconHost = document.createElement("span");
  iconHost.className = "dx-inline-token-glyph";
  iconHost.setAttribute("aria-hidden", "true");
  iconHost.innerHTML = tokenGlyphHtml(token);
  // Keep SVG namespace clean in case innerHTML parsed in XML mode (noop in HTML)
  void SVG_NS;

  const label = document.createElement("span");
  label.className = "dx-inline-token-label";
  label.textContent = token.label;

  dom.appendChild(iconHost);
  dom.appendChild(label);

  return {
    dom,
    selectNode() {
      dom.classList.add("ProseMirror-selectednode");
    },
    deselectNode() {
      dom.classList.remove("ProseMirror-selectednode");
    },
    stopEvent() {
      return false;
    },
    ignoreMutation() {
      return true;
    },
  };
}

function serializeSliceToText(slice: Slice): string {
  const lines: string[] = [];
  let current = "";
  const flush = () => {
    lines.push(current);
    current = "";
  };
  slice.content.forEach((node, _offset, index) => {
    if (node.type.name === "paragraph") {
      if (index > 0) flush();
      node.forEach((child) => {
        if (child.isText) current += child.text ?? "";
        else if (child.type.name === "inlineToken") current += tokenPlainText(parseTokenFromNode(child));
      });
    } else if (node.isText) {
      current += node.text ?? "";
    } else if (node.type.name === "inlineToken") {
      current += tokenPlainText(parseTokenFromNode(node));
    }
  });
  flush();
  return lines.join("\n");
}

const deleteTokenBackward: Command = (state, dispatch) => {
  const { selection } = state;
  if (selection instanceof NodeSelection) {
    if (dispatch) dispatch(state.tr.deleteSelection().scrollIntoView());
    return true;
  }
  if (!selection.empty) return false;
  const { $from } = selection;
  const before = $from.nodeBefore;
  if (before && before.type.name === "inlineToken") {
    if (dispatch) {
      dispatch(state.tr.delete($from.pos - before.nodeSize, $from.pos).scrollIntoView());
    }
    return true;
  }
  return false;
};

const deleteTokenForward: Command = (state, dispatch) => {
  const { selection } = state;
  if (selection instanceof NodeSelection) {
    if (dispatch) dispatch(state.tr.deleteSelection().scrollIntoView());
    return true;
  }
  if (!selection.empty) return false;
  const { $from } = selection;
  const after = $from.nodeAfter;
  if (after && after.type.name === "inlineToken") {
    if (dispatch) {
      dispatch(state.tr.delete($from.pos, $from.pos + after.nodeSize).scrollIntoView());
    }
    return true;
  }
  return false;
};

export interface RichComposerChange {
  snapshot: ComposerDocSnapshot;
  docJson: Record<string, unknown>;
  mention: TokenRangeTrigger | null;
  slash: TokenRangeTrigger | null;
}

export interface RichComposerHandle {
  focus(options?: FocusOptions): void;
  setPlainText(text: string, placeCaretAtEnd?: boolean): void;
  setDoc(docJson: unknown, fallbackText?: string, placeCaretAtEnd?: boolean): void;
  restoreDraft(docJson: unknown, fallbackText: string): void;
  insertToken(token: InlineTokenData, replaceRange?: { from: number; to: number }): void;
  ensureToken(token: InlineTokenData): void;
  applyWorkflowStarter(input: {
    token: InlineTokenData;
    prompt: string;
    selectSubstring?: string;
    previousStarterPrompt?: string | null;
  }): { replaced: boolean };
  removeTokensBy(predicate: (token: InlineTokenData) => boolean): void;
  removeRange(from: number, to: number): void;
  insertTextAtCaret(text: string, ensureLeadingSpace?: boolean): void;
  clear(): void;
  getElement(): HTMLElement | null;
}

export interface RichComposerInputProps {
  id: string;
  draftKind: "home" | "chat" | "dex";
  ariaLabel: string;
  placeholder: string;
  initialDocJson?: unknown;
  initialText?: string;
  enterToSend: boolean;
  menuOpen: boolean;
  onChange: (change: RichComposerChange) => void;
  onSubmitKey: (modified: boolean) => void;
  onRecallHistory: () => void;
  onComposingChange?: (composing: boolean) => void;
}

export const RichComposerInput = forwardRef<RichComposerHandle, RichComposerInputProps>(function RichComposerInput(
  {
    id,
    draftKind,
    ariaLabel,
    placeholder,
    initialDocJson,
    initialText = "",
    enterToSend,
    menuOpen,
    onChange,
    onSubmitKey,
    onRecallHistory,
    onComposingChange,
  },
  ref,
) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const callbacksRef = useRef({
    enterToSend,
    menuOpen,
    onChange,
    onSubmitKey,
    onRecallHistory,
    onComposingChange,
  });
  callbacksRef.current = {
    enterToSend,
    menuOpen,
    onChange,
    onSubmitKey,
    onRecallHistory,
    onComposingChange,
  };

  const emitState = (state: EditorState) => {
    const snapshot = extractComposerDoc(state.doc);
    const triggers = detectTriggerAtSelection(state);
    callbacksRef.current.onChange({
      snapshot,
      docJson: state.doc.toJSON() as Record<string, unknown>,
      mention: triggers.mention,
      slash: triggers.slash,
    });
  };

  const syncDomAttributes = (view: EditorView) => {
    const empty = extractComposerDoc(view.state.doc).isEmpty;
    if (empty) view.dom.setAttribute("data-empty", "true");
    else view.dom.removeAttribute("data-empty");
  };

  const applyDoc = (doc: ProseMirrorNode, placeCaretAtEnd = true, emit = true) => {
    const view = viewRef.current;
    if (!view) return;
    const tr = view.state.tr.replaceWith(0, view.state.doc.content.size, doc.content);
    if (placeCaretAtEnd) {
      tr.setSelection(TextSelection.atEnd(tr.doc));
    }
    view.dispatch(tr);
    syncDomAttributes(view);
    if (emit) emitState(view.state);
  };

  const insertTokenIntoView = (token: InlineTokenData, replaceRange?: { from: number; to: number }) => {
    const view = viewRef.current;
    if (!view) return;
    let tr: Transaction = view.state.tr;
    let from = replaceRange ? replaceRange.from : tr.selection.from;
    let to = replaceRange ? replaceRange.to : tr.selection.to;

    // Single-template invariant (1.0.12 §五): replacing any earlier template token.
    if (token.kind === "template") {
      const removals: Array<{ from: number; to: number }> = [];
      tr.doc.descendants((node, pos) => {
        if (node.type.name === "inlineToken" && node.attrs.kind === "template") {
          let end = pos + node.nodeSize;
          // Also strip one trailing space after the old template so no double gap remains.
          const afterText = tr.doc.textBetween(end, Math.min(end + 1, tr.doc.content.size));
          if (afterText === " ") end += 1;
          removals.push({ from: pos, to: end });
        }
      });
      for (let i = removals.length - 1; i >= 0; i -= 1) {
        const range = removals[i]!;
        tr = tr.delete(range.from, range.to);
        from = tr.mapping.map(from);
        to = tr.mapping.map(to);
      }
    }

    const tokenNode = richComposerSchema.nodes.inlineToken.create(tokenToAttrs(token));
    const $from = tr.doc.resolve(from);
    const prevChar = $from.parentOffset > 0 ? tr.doc.textBetween(from - 1, from) : "";
    const needLeadSpace = Boolean(prevChar && !/\s/.test(prevChar));

    const nodes: ProseMirrorNode[] = [];
    if (needLeadSpace) nodes.push(richComposerSchema.text(" "));
    nodes.push(tokenNode);

    tr = tr.replaceWith(from, to, nodes);
    const caretPos = from + (needLeadSpace ? 1 : 0) + tokenNode.nodeSize;
    tr = tr.setSelection(TextSelection.create(tr.doc, Math.min(caretPos, tr.doc.content.size))).scrollIntoView();
    view.dispatch(tr);
    syncDomAttributes(view);
    emitState(view.state);
    queueMicrotask(() => view.focus());
  };

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const initialDoc = docFromJson(initialDocJson, initialText);
    const customKeymap = keymap({
      "Mod-z": undo,
      "Mod-y": redo,
      "Shift-Mod-z": redo,
      Backspace: chainCommands(deleteTokenBackward, deleteSelection, joinBackward, selectNodeBackward),
      Delete: chainCommands(deleteTokenForward, deleteSelection),
      "Shift-Enter": splitBlock,
      Enter: (state, dispatch) => {
        if (callbacksRef.current.menuOpen) return true;
        if (!callbacksRef.current.enterToSend) return splitBlock(state, dispatch);
        callbacksRef.current.onSubmitKey(false);
        return true;
      },
      "Meta-Enter": () => {
        if (callbacksRef.current.menuOpen) return true;
        callbacksRef.current.onSubmitKey(true);
        return true;
      },
      "Ctrl-Enter": () => {
        if (callbacksRef.current.menuOpen) return true;
        callbacksRef.current.onSubmitKey(true);
        return true;
      },
      ArrowUp: (state) => {
        if (callbacksRef.current.menuOpen) return true;
        if (extractComposerDoc(state.doc).isEmpty) {
          callbacksRef.current.onRecallHistory();
          return true;
        }
        return false;
      },
      ArrowDown: () => {
        if (callbacksRef.current.menuOpen) return true;
        return false;
      },
    });

    const state = EditorState.create({
      doc: initialDoc,
      plugins: [history(), customKeymap, keymap(baseKeymap)],
    });

    let localComposing = false;
    const view = new EditorView(container, {
      state,
      attributes: {
        id,
        class: "dx-rich-input",
        "data-draft": draftKind,
        role: "textbox",
        "aria-multiline": "true",
        "aria-label": ariaLabel,
        "data-placeholder": placeholder,
        spellcheck: "true",
        tabindex: "0",
      },
      nodeViews: {
        inlineToken: (node) => createInlineTokenNodeView(node),
      },
      clipboardTextSerializer: serializeSliceToText,
      dispatchTransaction(transaction) {
        const nextState = view.state.apply(transaction);
        view.updateState(nextState);
        syncDomAttributes(view);
        if (transaction.docChanged || transaction.selectionSet) {
          emitState(nextState);
        }
      },
      handleDOMEvents: {
        compositionstart() {
          localComposing = true;
          callbacksRef.current.onComposingChange?.(true);
          return false;
        },
        compositionend() {
          localComposing = false;
          callbacksRef.current.onComposingChange?.(false);
          queueMicrotask(() => {
            if (viewRef.current) emitState(viewRef.current.state);
          });
          return false;
        },
        keydown(_view, event) {
          if (localComposing || isImeKeyEvent(event)) {
            return true;
          }
          // ProseMirror's default key handler prevents Escape even when no
          // command runs. Leave it to the active menu, popover or Dex panel.
          if (event.key === "Escape") return true;
          // Keep menu navigation keys from mutating ProseMirror while slash/mention listbox is open.
          if (callbacksRef.current.menuOpen && (event.key === "Enter" || event.key === "ArrowUp" || event.key === "ArrowDown")) {
            return true;
          }
          return false;
        },
        paste(_view, event) {
          const text = event.clipboardData?.getData("text/plain");
          if (typeof text !== "string" || !text.length) return false;
          event.preventDefault();
          const pasted = docFromPlainText(text);
          const slice = new Slice(pasted.content, 1, 1);
          const tr = view.state.tr.replaceSelection(slice).scrollIntoView();
          view.dispatch(tr);
          return true;
        },
      },
    });

    viewRef.current = view;
    syncDomAttributes(view);

    // Lightweight DOM value/selection compatibility bridge for Testing Library (`fireEvent.change` & `.value`).
    const dom = view.dom as HTMLElement & {
      value?: string;
      selectionStart?: number;
      selectionEnd?: number;
      setSelectionRange?: (start: number, end: number) => void;
    };
    Object.defineProperty(dom, "value", {
      configurable: true,
      get() {
        return viewRef.current ? extractComposerDoc(viewRef.current.state.doc).plainText : "";
      },
      set(nextValue: string) {
        const current = viewRef.current;
        if (!current) return;
        const doc = docFromPlainText(String(nextValue ?? ""));
        const tr = current.state.tr.replaceWith(0, current.state.doc.content.size, doc.content);
        tr.setSelection(TextSelection.atEnd(tr.doc));
        try {
          flushSync(() => current.dispatch(tr));
        } catch {
          current.dispatch(tr);
        }
      },
    });
    Object.defineProperty(dom, "selectionStart", {
      configurable: true,
      get() {
        const current = viewRef.current;
        if (!current) return 0;
        const before = current.state.doc.slice(0, current.state.selection.from);
        return serializeSliceToText(before).length;
      },
      set(_pos: number) {
        /* handled by setSelectionRange or end-caret */
      },
    });
    Object.defineProperty(dom, "selectionEnd", {
      configurable: true,
      get() {
        const current = viewRef.current;
        if (!current) return 0;
        const before = current.state.doc.slice(0, current.state.selection.to);
        return serializeSliceToText(before).length;
      },
      set(_pos: number) {
        /* noop */
      },
    });
    dom.setSelectionRange = (start: number, end: number) => {
      const current = viewRef.current;
      if (!current) return;
      const max = current.state.doc.content.size;
      // Map flat offset roughly inside first paragraph for test callers.
      const toPos = (offset: number) => {
        let seen = 0;
        let resolved = 1;
        current.state.doc.descendants((node, pos) => {
          if (seen >= offset) return false;
          if (node.isText) {
            const len = (node.text ?? "").length;
            if (seen + len >= offset) {
              resolved = pos + (offset - seen);
              seen = offset;
              return false;
            }
            seen += len;
            resolved = pos + len;
          } else if (node.type.name === "inlineToken") {
            const len = tokenPlainText(parseTokenFromNode(node)).length;
            seen += len;
            resolved = pos + node.nodeSize;
          }
          return true;
        });
        return Math.max(1, Math.min(resolved, Math.max(1, max - 1)));
      };
      const tr = current.state.tr.setSelection(TextSelection.create(current.state.doc, toPos(start), toPos(end)));
      current.dispatch(tr);
    };
    const onCompatChange = (event: Event) => {
      // If a test dispatched a synthetic `change` event directly after setting value, state is already updated.
      void event;
      if (viewRef.current) emitState(viewRef.current.state);
    };
    // Run in capture phase before ProseMirror's 50ms post-composition guard so a
    // genuine Enter (not keyCode 229) right after compositionend submits immediately.
    const onCaptureKeyDown = (event: KeyboardEvent) => {
      if (localComposing || isImeKeyEvent(event) || callbacksRef.current.menuOpen) return;
      if (event.key === "Enter" && !event.shiftKey && !event.altKey) {
        const modified = event.metaKey || event.ctrlKey;
        if (callbacksRef.current.enterToSend || modified) {
          event.preventDefault();
          event.stopPropagation();
          callbacksRef.current.onSubmitKey(modified);
        }
        return;
      }
      if (
        event.key === "ArrowUp" &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        viewRef.current &&
        extractComposerDoc(viewRef.current.state.doc).isEmpty
      ) {
        event.preventDefault();
        event.stopPropagation();
        callbacksRef.current.onRecallHistory();
      }
    };
    dom.addEventListener("keydown", onCaptureKeyDown, true);
    dom.addEventListener("change", onCompatChange);

    return () => {
      dom.removeEventListener("keydown", onCaptureKeyDown, true);
      dom.removeEventListener("change", onCompatChange);
      view.destroy();
      viewRef.current = null;
    };
    // EditorView mounts once per ComposerInput lifecycle; dynamic attributes sync in the effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, draftKind]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dom.setAttribute("aria-label", ariaLabel);
    view.dom.setAttribute("data-placeholder", placeholder);
  }, [ariaLabel, placeholder]);

  useImperativeHandle(ref, () => ({
    focus(options) {
      const view = viewRef.current;
      if (!view) return;
      if (options?.preventScroll) {
        view.dom.focus({ preventScroll: true });
      } else {
        view.focus();
      }
    },
    setPlainText(text, placeCaretAtEnd = true) {
      applyDoc(docFromPlainText(text), placeCaretAtEnd, true);
    },
    setDoc(docJson, fallbackText = "", placeCaretAtEnd = true) {
      applyDoc(docFromJson(docJson, fallbackText), placeCaretAtEnd, true);
    },
    restoreDraft(docJson, fallbackText) {
      const view = viewRef.current;
      if (!view) return;
      const doc = docFromJson(docJson, fallbackText);
      if (view.state.doc.eq(doc)) return;
      const tr = view.state.tr.replaceWith(0, view.state.doc.content.size, doc.content);
      tr.setSelection(TextSelection.atEnd(tr.doc));
      view.updateState(view.state.apply(tr));
      syncDomAttributes(view);
    },
    insertToken(token, replaceRange) {
      insertTokenIntoView(token, replaceRange);
    },
    ensureToken(token) {
      const view = viewRef.current;
      if (!view) return;
      const existing = extractComposerDoc(view.state.doc).tokens.some(
        (item) => item.kind === token.kind && item.id === token.id,
      );
      if (existing) {
        view.focus();
        return;
      }
      const end = Math.max(1, view.state.doc.content.size - 1);
      insertTokenIntoView(token, { from: end, to: end });
    },
    applyWorkflowStarter({ token, prompt, selectSubstring, previousStarterPrompt }) {
      const view = viewRef.current;
      if (!view) return { replaced: false };
      const lines: string[] = [];
      view.state.doc.forEach((paragraph) => {
        let line = "";
        paragraph.forEach((child) => {
          if (child.isText) line += child.text ?? "";
        });
        lines.push(line);
      });
      const nonTokenBody = lines.join("\n").trim();
      const canReplace =
        nonTokenBody.length === 0 ||
        (typeof previousStarterPrompt === "string" &&
          previousStarterPrompt.trim().length > 0 &&
          nonTokenBody === previousStarterPrompt.trim());

      if (canReplace) {
        const tokenNode = richComposerSchema.nodes.inlineToken.create(tokenToAttrs(token));
        const bodyText = prompt ? ` ${prompt}` : "";
        const children: ProseMirrorNode[] = [tokenNode];
        if (bodyText) children.push(richComposerSchema.text(bodyText));
        const paragraph = richComposerSchema.nodes.paragraph.create(null, children);
        const nextDoc = richComposerSchema.nodes.doc.create(null, [paragraph]);
        const tr = view.state.tr.replaceWith(0, view.state.doc.content.size, nextDoc.content);
        const matchIndex = selectSubstring ? prompt.indexOf(selectSubstring) : -1;
        if (selectSubstring && matchIndex >= 0) {
          // Position 1 is the inlineToken (size 1), position 2 is the leading space, position 3 is prompt[0].
          const selFrom = 1 + tokenNode.nodeSize + 1 + matchIndex;
          const selTo = selFrom + selectSubstring.length;
          tr.setSelection(TextSelection.create(tr.doc, selFrom, selTo));
        } else {
          tr.setSelection(TextSelection.atEnd(tr.doc));
        }
        view.dispatch(tr.scrollIntoView());
        syncDomAttributes(view);
        emitState(view.state);
        view.focus();
        queueMicrotask(() => view.focus());
        return { replaced: true };
      }

      // Preserve existing user-typed text: only ensure/prepend the workflow token.
      const existing = extractComposerDoc(view.state.doc).tokens.some(
        (item) => item.kind === token.kind && item.id === token.id,
      );
      if (existing) {
        view.focus();
        queueMicrotask(() => view.focus());
        return { replaced: false };
      }

      let tr = view.state.tr;
      if (token.kind === "template") {
        const removals: Array<{ from: number; to: number }> = [];
        tr.doc.descendants((node, pos) => {
          if (node.type.name === "inlineToken" && node.attrs.kind === "template") {
            let end = pos + node.nodeSize;
            const after = tr.doc.textBetween(end, Math.min(end + 1, tr.doc.content.size));
            if (after === " ") end += 1;
            removals.push({ from: pos, to: end });
          }
        });
        for (let i = removals.length - 1; i >= 0; i -= 1) {
          const range = removals[i]!;
          tr = tr.delete(range.from, range.to);
        }
      }

      const tokenNode = richComposerSchema.nodes.inlineToken.create(tokenToAttrs(token));
      const firstChar = tr.doc.content.size > 2 ? tr.doc.textBetween(1, Math.min(2, tr.doc.content.size - 1)) : "";
      const nodes: ProseMirrorNode[] = [tokenNode];
      if (firstChar && !/\s/.test(firstChar)) nodes.push(richComposerSchema.text(" "));
      tr = tr.insert(1, nodes);
      tr = tr.setSelection(TextSelection.atEnd(tr.doc)).scrollIntoView();
      view.dispatch(tr);
      syncDomAttributes(view);
      emitState(view.state);
      view.focus();
      queueMicrotask(() => view.focus());
      return { replaced: false };
    },
    removeTokensBy(predicate) {
      const view = viewRef.current;
      if (!view) return;
      let tr = view.state.tr;
      const ranges: Array<{ from: number; to: number }> = [];
      tr.doc.descendants((node, pos) => {
        if (node.type.name === "inlineToken" && predicate(parseTokenFromNode(node))) {
          let end = pos + node.nodeSize;
          const after = tr.doc.textBetween(end, Math.min(end + 1, tr.doc.content.size));
          if (after === " ") end += 1;
          ranges.push({ from: pos, to: end });
        }
      });
      if (!ranges.length) return;
      for (let i = ranges.length - 1; i >= 0; i -= 1) {
        const range = ranges[i]!;
        tr = tr.delete(range.from, range.to);
      }
      view.dispatch(tr);
      syncDomAttributes(view);
      emitState(view.state);
    },
    removeRange(from, to) {
      const view = viewRef.current;
      if (!view) return;
      const safeFrom = Math.max(1, Math.min(from, view.state.doc.content.size - 1));
      const safeTo = Math.max(safeFrom, Math.min(to, view.state.doc.content.size - 1));
      const tr = view.state.tr.delete(safeFrom, safeTo);
      view.dispatch(tr);
      syncDomAttributes(view);
      emitState(view.state);
    },
    insertTextAtCaret(text, ensureLeadingSpace = false) {
      const view = viewRef.current;
      if (!view) return;
      const { from, to } = view.state.selection;
      const prevChar = from > 1 ? view.state.doc.textBetween(from - 1, from) : "";
      const lead = ensureLeadingSpace && prevChar && !/\s/.test(prevChar) ? " " : "";
      const tr = view.state.tr.insertText(`${lead}${text}`, from, to).scrollIntoView();
      view.dispatch(tr);
      syncDomAttributes(view);
      emitState(view.state);
      queueMicrotask(() => view.focus());
    },
    clear() {
      applyDoc(docFromPlainText(""), true, true);
    },
    getElement() {
      return viewRef.current?.dom ?? null;
    },
  }));

  return <div className="dx-rich-input-wrap" ref={containerRef} />;
});
