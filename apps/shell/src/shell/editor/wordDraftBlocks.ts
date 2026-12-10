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
): Array<{ sequence: number; op: DocStreamBlock }> {
  if (!draft) return [];
  const frames: Array<{ sequence: number; op: DocStreamBlock }> = [];
  let seq = 0;
  if (draft.title) {
    frames.push({
      sequence: ++seq,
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
