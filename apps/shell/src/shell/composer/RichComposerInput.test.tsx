import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RichComposerInput, type RichComposerChange, type RichComposerHandle } from "./RichComposerInput";

afterEach(cleanup);

function mountRichComposer(overrides: Partial<Parameters<typeof RichComposerInput>[0]> = {}) {
  const ref = createRef<RichComposerHandle>();
  const changes: RichComposerChange[] = [];
  const onSubmitKey = vi.fn();
  const onRecallHistory = vi.fn();
  const view = render(
    <div className="dx-composer">
      <RichComposerInput
        ref={ref}
        id="test-rich-composer"
        draftKind="home"
        ariaLabel="Describe your task"
        placeholder="Type a message"
        enterToSend={true}
        menuOpen={false}
        onChange={(change) => changes.push(change)}
        onSubmitKey={onSubmitKey}
        onRecallHistory={onRecallHistory}
        {...overrides}
      />
    </div>,
  );
  const editor = view.getByRole("textbox");
  return { ref, view, editor, changes, onSubmitKey, onRecallHistory };
}

describe("RichComposerInput (ProseMirror inline atomic nodes)", () => {
  it("renders MCP, Skill, PPT template, and @file inline with icons, zero remove buttons, and grammatical serialization", () => {
    const { ref, editor, changes } = mountRichComposer();

    act(() => {
      ref.current!.insertTextAtCaret("用 ");
      ref.current!.insertToken({ kind: "mcp", id: "mcp-notion", label: "Notion" });
      ref.current!.insertTextAtCaret("查 ");
      ref.current!.insertToken({ kind: "mention", id: "file-q3", label: "Q3.xlsx", mentionKind: "file", ext: "xlsx" });
      ref.current!.insertTextAtCaret("，再用 ");
      ref.current!.insertToken({ kind: "skill", id: "aippt-jssdk-design", label: "aippt-jssdk-design" });
      ref.current!.insertTextAtCaret("和 ");
      ref.current!.insertToken({
        kind: "template",
        id: "tpl-q3",
        label: "Quarterly review",
        version: 2,
        localAssetDir: "/templates/q3",
      });
      ref.current!.insertTextAtCaret("出汇报");
    });

    const tokens = [...editor.querySelectorAll<HTMLElement>(".dx-inline-token")];
    expect(tokens.map((el) => el.getAttribute("data-token-kind"))).toEqual(["mcp", "mention", "skill", "template"]);
    for (const token of tokens) {
      expect(token.querySelector("svg")).not.toBeNull();
      expect(token.querySelector("button")).toBeNull();
      expect(token.getAttribute("contenteditable")).toBe("false");
    }

    const latest = changes.at(-1)!;
    expect(latest.snapshot.mcpServers).toEqual([{ id: "mcp-notion", name: "Notion" }]);
    expect(latest.snapshot.skillNames).toEqual(["aippt-jssdk-design"]);
    expect(latest.snapshot.mentions).toEqual([{ kind: "file", id: "file-q3", label: "Q3.xlsx" }]);
    expect(latest.snapshot.template).toEqual({
      id: "tpl-q3",
      name: "Quarterly review",
      version: 2,
      localAssetDir: "/templates/q3",
    });
    // Template stripped from submissionText; MCP, @file, and /skill preserved inline in order.
    expect(latest.snapshot.submissionText).toBe("用 Notion 查 @Q3.xlsx，再用 /aippt-jssdk-design 和 出汇报");
  });

  it("deletes an inline atomic token in a single Backspace press", () => {
    const { ref, editor, changes } = mountRichComposer();

    act(() => {
      ref.current!.insertTextAtCaret("Query ");
      ref.current!.insertToken({ kind: "mcp", id: "builtin-google-drive", label: "Google Drive" });
    });
    expect(editor.querySelector('[data-mcp="builtin-google-drive"]')).not.toBeNull();

    act(() => {
      fireEvent.keyDown(editor, { key: "Backspace" });
    });
    expect(editor.querySelector('[data-mcp="builtin-google-drive"]')).toBeNull();
    expect(changes.at(-1)!.snapshot.mcpServers).toEqual([]);
    expect(changes.at(-1)!.snapshot.plainText).toBe("Query ");
  });

  it("enforces the single PPT template invariant by replacing any earlier template node", () => {
    const { ref, editor, changes } = mountRichComposer();

    act(() => {
      ref.current!.insertToken({ kind: "template", id: "tpl-1", label: "Old Deck", version: 1, localAssetDir: "/a" });
      ref.current!.insertTextAtCaret(" Make slides ");
      ref.current!.insertToken({ kind: "template", id: "tpl-2", label: "New Deck", version: 3, localAssetDir: "/b" });
    });

    expect(editor.querySelectorAll('[data-token-kind="template"]')).toHaveLength(1);
    expect(editor.querySelector('[data-template="tpl-2"]')).toHaveTextContent("New Deck");
    expect(changes.at(-1)!.snapshot.template?.id).toBe("tpl-2");
  });

  it("restores inline tokens losslessly from serialized docJson", () => {
    const first = mountRichComposer();
    act(() => {
      first.ref.current!.insertTextAtCaret("Check ");
      first.ref.current!.insertToken({ kind: "mention", id: "f1", label: "Budget.docx", mentionKind: "file", ext: "docx" });
      first.ref.current!.insertTextAtCaret(" with ");
      first.ref.current!.insertToken({ kind: "mcp", id: "mcp-1", label: "Notion" });
    });
    const savedJson = first.changes.at(-1)!.docJson;
    first.view.unmount();

    const restored = mountRichComposer({ initialDocJson: savedJson });
    expect(restored.editor.querySelector('[data-mention="f1"]')).toHaveTextContent("Budget.docx");
    expect(restored.editor.querySelector('[data-mcp="mcp-1"]')).toHaveTextContent("Notion");
  });

  it("isolates / and @ trigger detection after an inline token boundary", () => {
    const { ref, changes } = mountRichComposer();

    act(() => {
      ref.current!.insertToken({ kind: "skill", id: "slide-polish", label: "slide-polish" });
      ref.current!.insertTextAtCaret(" /not");
    });

    const latest = changes.at(-1)!;
    expect(latest.slash).toEqual(expect.objectContaining({ query: "not" }));
    expect(latest.mention).toBeNull();
  });

  it("pastes plain text without HTML formatting and preserves line breaks", () => {
    const { editor, changes } = mountRichComposer();

    act(() => {
      fireEvent.paste(editor, {
        clipboardData: {
          getData: (type: string) => (type === "text/plain" ? "Line one\nLine two" : "<b>Line one</b>"),
        },
      });
    });

    expect(editor.querySelector("b")).toBeNull();
    expect(changes.at(-1)!.snapshot.plainText).toBe("Line one\nLine two");
  });
});
