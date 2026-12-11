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
  let metaAnchor;
  let leadingParagraphs;
  let headingsCount = 0;
  let tablesCount = 0;
  let lastSection = "";

  function resetState() {
    palette = PRESET_ACCENTS.executive;
    metaApplied = false;
    appliedBlocks.clear();
    metaAnchor = undefined;
    leadingParagraphs = undefined;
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

  async function syncWrite(context, signal) {
    signal?.throwIfAborted();
    await context.sync();
    signal?.throwIfAborted();
  }

  async function readAnchors(context, signal) {
    const body = context.document.body;
    if (!body.paragraphs || !body.tables) return undefined;
    const { paragraphs, tables } = body;
    paragraphs.load("items");
    tables.load("items");
    await syncWrite(context, signal);
    return { paragraphs: paragraphs.items, tables: tables.items };
  }

  function positions() {
    let paragraph = leadingParagraphs ?? 0;
    let table = 0;
    return [...(metaAnchor ? [metaAnchor] : []), ...[...appliedBlocks.values()].sort((a, b) => a.index - b.index)]
      .map(anchor => {
        const position = { anchor, paragraph, table };
        paragraph += anchor.span;
        table += anchor.tableCount;
        return position;
      });
  }

  async function writeAtAnchor(word, prior, index, render, signal) {
    let written;
    await word.run(async context => {
      const body = context.document.body;
      signal?.throwIfAborted();
      let layout = await readAnchors(context, signal);
      if (layout && leadingParagraphs === undefined) leadingParagraphs = layout.paragraphs.length;
      const ordered = positions();
      const replaced = ordered.find(item => item.anchor === prior);
      if (replaced && !layout) throw new Error("Writer paragraph anchors are unavailable");
      if (replaced && layout) {
        const old = replaced.anchor;
        const paragraphIndices = [
          ...Array.from({ length: old.textCount }, (_, i) => replaced.paragraph + i),
          ...Array.from({ length: Math.max(0, old.span - old.textCount - old.tableCells) },
            (_, i) => replaced.paragraph + old.textCount + old.tableCells + i),
        ];
        for (const at of paragraphIndices.reverse()) layout.paragraphs[at].delete();
        if (old.tableCount) layout.tables[replaced.table].delete();
        await syncWrite(context, signal);
        layout = await readAnchors(context, signal);
      }
      const next = ordered.find(item => item.anchor !== prior && item.anchor.index > index);
      let before;
      if (next && layout) {
        const shift = replaced && replaced.paragraph < next.paragraph ? replaced.anchor.span : 0;
        const tableShift = replaced && replaced.paragraph < next.paragraph ? replaced.anchor.tableCount : 0;
        before = next.anchor.textCount > 0
          ? layout.paragraphs[next.paragraph - shift]
          : layout.tables[next.table - tableShift];
        if (!before) throw new Error("Writer could not resolve the next block anchor");
      }
      let textCount = 0;
      let tableCount = 0;
      let tableCells = 0;
      const sink = {
        insertParagraph(text) {
          textCount++;
          return before ? before.insertParagraph(text, "Before") : body.insertParagraph(text, "End");
        },
        insertTable(rows, columns, _location, values) {
          tableCount++;
          tableCells += rows * columns;
          return before ? before.getRange("Whole").insertTable(rows, columns, "Before", values)
            : body.insertTable(rows, columns, "End", values);
        },
      };
      render(sink);
      await syncWrite(context, signal);
      const after = layout ? await readAnchors(context, signal) : undefined;
      const span = layout && after ? after.paragraphs.length - layout.paragraphs.length : textCount + tableCells;
      written = { index, span, textCount, tableCount, tableCells };
    });
    return written;
  }

  async function replacePlainParagraph(word, prior, text, signal) {
    let replaced = false;
    await word.run(async context => {
      const layout = await readAnchors(context, signal);
      const position = positions().find(item => item.anchor === prior);
      const paragraph = position && layout?.paragraphs[position.paragraph];
      const range = paragraph?.getRange?.("Content");
      if (typeof range?.insertText !== "function") return;
      range.insertText(text, "Replace");
      await syncWrite(context, signal);
      replaced = true;
    });
    return replaced;
  }

  async function applyBlock(writerApi, op, camera, signal) {
    signal?.throwIfAborted();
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
        await syncWrite(context, signal);
      });
      resetState();
      publishStats();
      return { ok: true, kind: "reset", ...getStats() };
    }

    if (op.kind === "meta") {
      if (op.themePreset && PRESET_ACCENTS[op.themePreset]) {
        palette = PRESET_ACCENTS[op.themePreset];
      }
      const fingerprint = JSON.stringify(op);
      if (metaAnchor?.fingerprint !== fingerprint && (op.title || op.subtitle || metaAnchor)) {
        const anchor = await writeAtAnchor(word, metaAnchor, -1, body => {
          if (op.title) {
            const titleP = body.insertParagraph(op.title, "End");
            applyParagraphStyle(titleP, {
              bold: true,
              size: 20,
              color: palette.accent,
              spaceAfter: op.subtitle ? 4 : 12,
            });
          }
          if (op.subtitle) {
            applyParagraphStyle(body.insertParagraph(op.subtitle, "End"), {
              size: 11.5, color: palette.muted, italic: true, spaceAfter: 12,
            });
          }
        }, signal);
        metaAnchor = anchor.span > 0 ? { ...anchor, fingerprint } : undefined;
        metaApplied = Boolean(metaAnchor);
        if (camera?.follow) camera.scroll?.();
      }
      publishStats();
      return { ok: true, kind: "meta", ...getStats() };
    }

    if (op.kind === "block") {
      const fingerprint = JSON.stringify([op.index, op.block]);
      const prior = appliedBlocks.get(op.blockId);
      if (prior?.fingerprint === fingerprint) {
        prior.partial = op.partial === true;
        return { ok: true, kind: "block", skipped: true, ...getStats() };
      }
      const plain = op.block.type === "paragraph" && !op.block.source && !/[\r\n*_`]/.test(op.block.text);
      const inPlace = prior?.partial && prior.plain && plain && prior.index === op.index &&
        prior.span === 1 && await replacePlainParagraph(word, prior, op.block.text, signal);
      const anchor = inPlace ? prior : await writeAtAnchor(word, prior, op.index, body => {
        switch (op.block.type) {
          case "heading": {
            const level = op.block.level === 1 || op.block.level === 2 || op.block.level === 3 ? op.block.level : 1;
            const size = level === 1 ? 16 : level === 2 ? 13.5 : 12;
            const spaceBefore = level === 1 ? 14 : level === 2 ? 10 : 8;
            insertFormattedParagraph(body, op.block.text, "End", {
              bold: true,
              size,
              color: palette.accent,
              spaceBefore,
              spaceAfter: 5,
            });
            break;
          }
          case "paragraph": {
            insertFormattedParagraph(body, op.block.text, "End", {
              size: 11,
              color: palette.ink,
              spaceAfter: op.block.source ? 2 : 7,
            });
            if (op.block.source) {
              applyParagraphStyle(body.insertParagraph(op.block.source, "End"), {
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
              insertFormattedParagraph(body, `${prefix}${op.block.items[i]}`, "End", {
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
              insertFormattedParagraph(body, `▎ ${op.block.title}`, "End", {
                bold: true,
                size: 10.5,
                color: accentColor,
                leftIndent: 14,
                spaceBefore: 6,
                spaceAfter: 2,
              });
            }
            insertFormattedParagraph(body, `▎ ${op.block.text}`, "End", {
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
            body.insertTable(values.length, op.block.columns.length, "End", values);
            break;
          }
        }
      }, signal);
      if (camera?.follow) camera.scroll?.();

      appliedBlocks.set(op.blockId, { ...anchor, fingerprint, type: op.block.type, plain, partial: op.partial === true });
      headingsCount += Number(op.block.type === "heading") - Number(prior?.type === "heading");
      tablesCount += Number(op.block.type === "table") - Number(prior?.type === "table");
      if (op.section) lastSection = op.section;
      else if (op.block.type === "heading") lastSection = op.block.text;

      publishStats();
      return { ok: true, kind: "block", blockId: op.blockId, ...getStats() };
    }

    return { ok: true, ...getStats() };
  }

  return { applyBlock, reset: resetState, getStats };
}
