/**
 * Native Kit Writer live-stage writer.
 *
 * Uses 100% native Office.js / Kit Writer `Word.run` primitives
 * (`body.insertParagraph`, `paragraph.font`, `paragraph.leftIndent`,
 * `paragraph.spaceBefore/spaceAfter`, `body.insertTable`) so it works reliably
 * in Offline Kit without requiring an external HTML converter and is immune to
 * HTML/XSS injection by construction.
 */

const PRESET_ACCENTS = {
  executive: { accent: "#2B4C7E", warning: "#B45309", ink: "#1F2937", muted: "#5B6778" },
  editorial: { accent: "#7C4D3A", warning: "#B45309", ink: "#1F2937", muted: "#6B5E57" },
  modern: { accent: "#2F5E4E", warning: "#B45309", ink: "#1F2937", muted: "#586B64" },
};

export function escapeHtml(raw) {
  return String(raw ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function formatInlineSafeHtml(raw) {
  let safe = escapeHtml(raw);
  safe = safe.replace(/`([^`\n]{1,200})`/g, (_, code) =>
    `<code style="font-family:monospace;background:#f3f4f6;padding:1px 4px;border-radius:3px;">${code}</code>`);
  safe = safe.replace(/\*\*([^*\n]{1,400}?)\*\*/g, "<strong>$1</strong>");
  safe = safe.replace(/(^|[^*])\*([^*\n]{1,400}?)\*(?!\*)/g, "$1<em>$2</em>");
  safe = safe.replace(/\r?\n/g, "<br/>");
  return safe;
}

/** Parses lightweight inline Markdown (`**bold**`, `*italic*`, `` `code` ``) into styled text runs. */
export function parseInlineRuns(raw) {
  const text = String(raw ?? "");
  const runs = [];
  const pattern = /(\*\*[^*\n]{1,400}?\*\*|`[^`\n]{1,200}`|\*[^*\n]{1,400}?\*)/g;
  let lastIndex = 0;
  for (const match of text.matchAll(pattern)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      runs.push({ text: text.slice(lastIndex, idx) });
    }
    const token = match[0];
    if (token.startsWith("**") && token.endsWith("**")) {
      runs.push({ text: token.slice(2, -2), bold: true });
    } else if (token.startsWith("`") && token.endsWith("`")) {
      runs.push({ text: token.slice(1, -1), code: true });
    } else if (token.startsWith("*") && token.endsWith("*")) {
      runs.push({ text: token.slice(1, -1), italic: true });
    }
    lastIndex = idx + token.length;
  }
  if (lastIndex < text.length) {
    runs.push({ text: text.slice(lastIndex) });
  }
  return runs.length ? runs : [{ text }];
}

function applyParagraphStyle(paragraph, style) {
  if (!paragraph) return;
  if (paragraph.font) {
    if (style.bold !== undefined) paragraph.font.bold = style.bold;
    if (style.italic !== undefined) paragraph.font.italic = style.italic;
    if (style.size !== undefined) paragraph.font.size = style.size;
    if (style.color !== undefined) paragraph.font.color = style.color;
  }
  if (style.leftIndent !== undefined) paragraph.leftIndent = style.leftIndent;
  if (style.spaceBefore !== undefined) paragraph.spaceBefore = style.spaceBefore;
  if (style.spaceAfter !== undefined) paragraph.spaceAfter = style.spaceAfter;
}

function insertFormattedParagraph(body, rawText, location, baseStyle) {
  const runs = parseInlineRuns(rawText);
  const plainOnly = runs.length === 1 && !runs[0].bold && !runs[0].italic && !runs[0].code;
  if (plainOnly) {
    const p = body.insertParagraph(runs[0].text, location);
    applyParagraphStyle(p, baseStyle);
    return p;
  }
  const first = runs[0];
  const p = body.insertParagraph(first.text, location);
  applyParagraphStyle(p, {
    ...baseStyle,
    ...(first.bold ? { bold: true } : {}),
    ...(first.italic ? { italic: true } : {}),
  });
  for (let i = 1; i < runs.length; i++) {
    const seg = runs[i];
    if (!seg.text) continue;
    if (typeof p.insertText === "function") {
      const range = p.insertText(seg.text, "End");
      if (range?.font) {
        if (baseStyle.size !== undefined) range.font.size = baseStyle.size;
        if (baseStyle.color !== undefined) range.font.color = baseStyle.color;
        range.font.bold = Boolean(seg.bold || baseStyle.bold);
        range.font.italic = Boolean(seg.italic || baseStyle.italic);
      }
    }
  }
  return p;
}

export function createWordLiveStage() {
  let palette = PRESET_ACCENTS.executive;
  let metaApplied = false;
  const appliedBlocks = new Map();
  let headingsCount = 0;
  let tablesCount = 0;
  let lastSection = "";

  function resetState() {
    palette = PRESET_ACCENTS.executive;
    metaApplied = false;
    appliedBlocks.clear();
    headingsCount = 0;
    tablesCount = 0;
    lastSection = "";
  }

  function getStats() {
    return {
      blocks: appliedBlocks.size,
      headings: headingsCount,
      tables: tablesCount,
      metaApplied,
      lastSection,
    };
  }

  function publishStats() {
    if (typeof document !== "undefined" && document.documentElement) {
      document.documentElement.dataset.liveStageDocStats = JSON.stringify(getStats());
    }
  }

  async function applyBlock(writerApi, op) {
    const word = writerApi?.Word;
    if (!word?.run) throw new Error("Kit Writer Word JS-API is unavailable");

    if (op.kind === "reset") {
      await word.run(async context => {
        if (typeof context.document.body.clear === "function") {
          context.document.body.clear();
        } else {
          const all = context.document.body.getRange("Content");
          all.insertText("", "Replace");
        }
        await context.sync();
      });
      resetState();
      publishStats();
      return { ok: true, kind: "reset", ...getStats() };
    }

    if (op.kind === "meta") {
      if (op.themePreset && PRESET_ACCENTS[op.themePreset]) {
        palette = PRESET_ACCENTS[op.themePreset];
      }
      if (!metaApplied && (op.title || op.subtitle)) {
        await word.run(async context => {
          const body = context.document.body;
          let lastNode = null;
          if (op.subtitle) {
            lastNode = body.insertParagraph(op.subtitle, "Start");
            applyParagraphStyle(lastNode, {
              size: 11.5,
              color: palette.muted,
              italic: true,
              spaceAfter: 12,
            });
          }
          if (op.title) {
            const titleP = body.insertParagraph(op.title, "Start");
            applyParagraphStyle(titleP, {
              bold: true,
              size: 20,
              color: palette.accent,
              spaceAfter: op.subtitle ? 4 : 12,
            });
            lastNode ??= titleP;
          }
          lastNode?.getRange?.("End")?.select?.("End");
          await context.sync();
        });
        metaApplied = true;
      }
      publishStats();
      return { ok: true, kind: "meta", ...getStats() };
    }

    if (op.kind === "block") {
      const fingerprint = JSON.stringify(op.block);
      if (appliedBlocks.get(op.blockId) === fingerprint) {
        return { ok: true, kind: "block", skipped: true, ...getStats() };
      }
      const isNew = !appliedBlocks.has(op.blockId);

      await word.run(async context => {
        const body = context.document.body;
        let lastNode = null;
        switch (op.block.type) {
          case "heading": {
            const level = op.block.level === 1 || op.block.level === 2 || op.block.level === 3 ? op.block.level : 1;
            const size = level === 1 ? 16 : level === 2 ? 13.5 : 12;
            const spaceBefore = level === 1 ? 14 : level === 2 ? 10 : 8;
            lastNode = insertFormattedParagraph(body, op.block.text, "End", {
              bold: true,
              size,
              color: palette.accent,
              spaceBefore,
              spaceAfter: 5,
            });
            break;
          }
          case "paragraph": {
            lastNode = insertFormattedParagraph(body, op.block.text, "End", {
              size: 11,
              color: palette.ink,
              spaceAfter: op.block.source ? 2 : 7,
            });
            if (op.block.source) {
              lastNode = body.insertParagraph(op.block.source, "End");
              applyParagraphStyle(lastNode, {
                size: 9,
                italic: true,
                color: palette.muted,
                spaceAfter: 7,
              });
            }
            break;
          }
          case "bullets": {
            for (let i = 0; i < op.block.items.length; i++) {
              const prefix = op.block.ordered ? `${i + 1}. ` : "• ";
              lastNode = insertFormattedParagraph(body, `${prefix}${op.block.items[i]}`, "End", {
                size: 11,
                color: palette.ink,
                leftIndent: 18,
                spaceAfter: i === op.block.items.length - 1 ? 8 : 3,
              });
            }
            break;
          }
          case "callout": {
            const accentColor = op.block.tone === "warning" ? palette.warning : palette.accent;
            if (op.block.title) {
              lastNode = insertFormattedParagraph(body, `▎ ${op.block.title}`, "End", {
                bold: true,
                size: 10.5,
                color: accentColor,
                leftIndent: 14,
                spaceBefore: 6,
                spaceAfter: 2,
              });
            }
            lastNode = insertFormattedParagraph(body, `▎ ${op.block.text}`, "End", {
              size: 10.5,
              color: palette.ink,
              leftIndent: 14,
              spaceAfter: 8,
            });
            break;
          }
          case "table": {
            if (op.block.title) {
              const caption = body.insertParagraph(op.block.title, "End");
              applyParagraphStyle(caption, {
                bold: true,
                size: 10,
                color: palette.muted,
                spaceBefore: 6,
                spaceAfter: 4,
              });
            }
            const values = [
              op.block.columns,
              ...op.block.rows.map(r => op.block.columns.map((_, i) => r[i] ?? "")),
            ];
            lastNode = body.insertTable(values.length, op.block.columns.length, "End", values);
            break;
          }
        }
        lastNode?.getRange?.("End")?.select?.("End");
        await context.sync();
      });

      appliedBlocks.set(op.blockId, fingerprint);
      if (isNew) {
        if (op.block.type === "heading") headingsCount += 1;
        if (op.block.type === "table") tablesCount += 1;
      }
      if (op.section) lastSection = op.section;
      else if (op.block.type === "heading") lastSection = op.block.text;

      publishStats();
      return { ok: true, kind: "block", blockId: op.blockId, ...getStats() };
    }

    return { ok: true, ...getStats() };
  }

  return { applyBlock, reset: resetState, getStats };
}
