import type { DocStreamBlock } from "@officedex/contracts/stream-protocol";
import type { WordDraft } from "@officedex/contracts/word-draft";

/**
 * Adapts a `WordDraft` (emitted incrementally by `write_draft_paragraph`) into
 * ordered `DocStreamBlock` frames so the native Kit Writer live stage renders
 * both legacy paragraph-tool turns and rich `docx.doc_block` streams through
 * one unified pipeline.
 */
export function wordDraftToDocBlocks(
  draft: WordDraft | undefined,
): Array<{ sequence: number; key: string; op: DocStreamBlock }> {
  if (!draft) return [];
  const frames: Array<{ sequence: number; key: string; op: DocStreamBlock }> = [];
  let seq = 0;
  function keyFor(id: string, content: unknown) {
    let hash = 0x811c9dc5;
    for (const unit of JSON.stringify(content)) {
      hash = Math.imul(hash ^ unit.codePointAt(0)!, 0x01000193);
    }
    return `${id}:${(hash >>> 0).toString(36)}`;
  }
  if (draft.title) {
    frames.push({
      sequence: ++seq,
      key: "meta",
      op: { kind: "meta", title: draft.title },
    });
  }
  let lastSection = "";
  let blockIndex = 0;
  for (const p of draft.paragraphs) {
    if (p.section && p.section !== lastSection) {
      lastSection = p.section;
      frames.push({
        sequence: ++seq,
        key: keyFor(`section:${p.id}`, p.section),
        op: {
          kind: "block",
          blockId: `section:${p.id}`,
          index: blockIndex++,
          section: p.section,
          block: { type: "heading", level: 1, text: p.section },
        },
      });
    }
    frames.push({
      sequence: ++seq,
      key: keyFor(p.id, [p.text, p.source, p.section]),
      op: {
        kind: "block",
        blockId: p.id,
        index: blockIndex++,
        ...(p.section ? { section: p.section } : {}),
        block: {
          type: "paragraph",
          text: p.text,
          ...(p.source ? { source: p.source } : {}),
        },
      },
    });
  }
  return frames;
}
