/**
 * Native Kit Writer live-stage writer.
 *
 * Uses 100% native Office.js / Kit Writer `Word.run` primitives
 * (`body.insertParagraph`, `paragraph.font`, `paragraph.leftIndent`,
 * `paragraph.spaceBefore/spaceAfter`, `body.insertTable`) so it works reliably
 * in Offline Kit without requiring an external HTML converter and is immune to
 * HTML/XSS injection by construction.
 */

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

export function scrollDocumentViewport(viewport, deltaY) {
  if (!viewport) return { scrollTop: 0, atBottom: true };
  const max = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
  viewport.scrollTop = Math.min(max, Math.max(0, viewport.scrollTop + Math.max(-2400, Math.min(2400, deltaY))));
  return { scrollTop: viewport.scrollTop, atBottom: max - viewport.scrollTop <= 24 };
}

function optionalStyle(target, key, value) {
  try {
    if (target && key in target && value !== undefined) target[key] = value;
  } catch { /* Not all Writer versions expose the same formatting properties. */ }
}

function applyParagraphStyle(paragraph, style = {}) {
  if (!paragraph) return;
  // Scratch Writer has native lists but no named ListParagraph style.
  if (style.styleName && style.styleName !== "ListParagraph") paragraph.styleBuiltIn = style.styleName;
  optionalStyle(paragraph, "alignment", "Left");
  if (paragraph.font) {
    if (style.bold !== undefined) paragraph.font.bold = style.bold;
    if (style.italic !== undefined) paragraph.font.italic = style.italic;
    if (style.fontSizePt !== undefined) paragraph.font.size = style.fontSizePt;
    if (style.fontFamily !== undefined) paragraph.font.name = style.fontFamily;
    optionalStyle(paragraph.font, "eastAsianName", style.eastAsiaFontFamily);
    if (style.color !== undefined) paragraph.font.color = style.color;
  }
  if (style.leftIndentPt !== undefined) paragraph.leftIndent = style.leftIndentPt;
  if (style.spaceBeforePt !== undefined) paragraph.spaceBefore = style.spaceBeforePt;
  if (style.spaceAfterPt !== undefined) paragraph.spaceAfter = style.spaceAfterPt;
  if (style.lineSpacing) optionalStyle(paragraph, "lineSpacing", style.lineSpacing * (style.fontSizePt ?? 11));
}

function applyCode(font) {
  if (!font) return;
  font.name = "Consolas";
  optionalStyle(font, "highlightColor", "#F1F5F9");
}

async function insertCallout(body, block, style, flush) {
  const runs = parseInlineRuns(block.title || block.text);
  const table = body.insertTable(1, 1, "End", [[runs[0].text]], block.title ? 2 : 1);
  await flush();
  const cell = table.getCell(0, 0);
  for (const edge of ["Top", "Bottom", "Right", "InsideHorizontal", "InsideVertical", "Left"]) {
    const border = table.getBorder(edge);
    if (edge === "Left" && style?.barColor) {
      Object.assign(border, { type: "Single", color: style.barColor, width: 2.25 });
    } else border.type = "None";
  }
  await flush();
  optionalStyle(cell, "shadingColor", style?.fill);
  for (const edge of ["Left", "Right", "Top", "Bottom"]) {
    cell.setCellPadding(edge, edge === "Left" || edge === "Right" ? 10 : 4);
  }
  await flush();
  // A new cell already owns its first paragraph. Keep all indentation on the cell.
  const compact = { leftIndentPt: 0, spaceBeforePt: 0, spaceAfterPt: 0 };
  const text = { bold: false, ...style?.text, ...compact };
  const first = cell.body.paragraphs.getFirst();
  formatParagraph(first, runs, block.title ? { ...style?.title, ...compact, bold: true, spaceAfterPt: 2 } : text);
  if (block.title) {
    await flush();
    insertFormattedParagraph(cell.body, block.text, "End", text);
  }
}

async function decorateTable(table, style, rows, flush) {
  if (!style || !table) return;
  await flush();
  for (const edge of ["Top", "Bottom", "Left", "Right", "InsideHorizontal", "InsideVertical"]) {
    const border = table.getBorder?.(edge);
    if (!border) continue;
    Object.assign(border, { color: style.borderColor, type: "Single", width: style.borderWidthPt ?? 1 });
    await flush();
  }
  for (const [r, row] of rows.entries()) {
    if (r && (!style.zebraFill || r % 2 !== 0)) continue;
    for (let c = 0; c < row.length; c++) {
      const cell = table.getCell?.(r, c);
      optionalStyle(cell, "shadingColor", r === 0 ? style.header.fill : r % 2 === 0 ? style.zebraFill : undefined);
      if (!r && cell?.body?.font) {
        cell.body.font.bold = true;
        cell.body.font.color = style.header.text.color;
      }
      if (c % 2 === 1) await flush();
    }
    await flush();
  }
}

function insertFormattedParagraph(body, rawText, location, baseStyle = {}) {
  const runs = parseInlineRuns(rawText);
  return formatParagraph(body.insertParagraph(runs[0].text, location), runs, baseStyle);
}

function formatParagraph(p, runs, baseStyle) {
  const first = runs[0];
  applyParagraphStyle(p, {
    ...baseStyle,
    ...(first.bold ? { bold: true } : {}),
    ...(first.italic ? { italic: true } : {}),
  });
  if (first.code) applyCode(p.font);
  for (let i = 1; i < runs.length; i++) {
    const seg = runs[i];
    if (!seg.text) continue;
    if (typeof p.insertText === "function") {
      const range = p.insertText(seg.text, "End");
      if (range?.font) {
        if (baseStyle.fontSizePt !== undefined) range.font.size = baseStyle.fontSizePt;
        if (baseStyle.fontFamily !== undefined) range.font.name = baseStyle.fontFamily;
        if (baseStyle.color !== undefined) range.font.color = baseStyle.color;
        range.font.bold = Boolean(seg.bold || baseStyle.bold);
        if (seg.italic || first.italic || baseStyle.italic) range.font.italic = Boolean(seg.italic || baseStyle.italic);
        if (seg.code) applyCode(range.font);
      }
    }
  }
  return p;
}

export function createWordLiveStage() {
  let styles;
  let metaApplied = false;
  const appliedBlocks = new Map();
  let metaAnchor;
  let leadingParagraphs;
  let headingsCount = 0;
  let tablesCount = 0;
  let lastSection = "";
  let tail = -Infinity;
  let focusIndex;
  let placeholders = 0;

  function resetState() {
    styles = undefined;
    metaApplied = false;
    appliedBlocks.clear();
    metaAnchor = undefined;
    leadingParagraphs = undefined;
    headingsCount = 0;
    tablesCount = 0;
    lastSection = "";
    tail = -Infinity;
    focusIndex = undefined;
    placeholders = 0;
  }

  function getStats() {
    return {
      blocks: appliedBlocks.size - placeholders,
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
    paragraphs.load(leadingParagraphs === undefined ? "items/text" : "items");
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

  async function writeAtAnchor(word, prior, index, render, signal, isList = false) {
    let written;
    await word.run(async context => {
      const body = context.document.body;
      signal?.throwIfAborted();
      const append = !prior && index > tail;
      const layout = !append || leadingParagraphs === undefined ? await readAnchors(context, signal) : undefined;
      leadingParagraphs ??= layout?.paragraphs.length ?? 0;
      const ordered = append ? [] : positions();
      const replaced = ordered.find(item => item.anchor === prior);
      const next = ordered.find(item => item.anchor !== prior && item.anchor.index > index);
      const before = next && layout && (next.anchor.textCount > 0
        ? layout.paragraphs[next.paragraph] : layout.tables[next.table]);
      if (next && !before) throw new Error("Writer could not resolve the next block anchor");
      if (replaced && !layout) throw new Error("Writer paragraph anchors are unavailable");
      if (replaced && layout) {
        const old = replaced.anchor;
        const paragraphIndices = [
          ...Array.from({ length: old.textCount }, (_, i) => replaced.paragraph + i),
          ...(old.span > old.contentSpan ? [replaced.paragraph + old.contentSpan] : []),
        ];
        for (const at of paragraphIndices.reverse()) layout.paragraphs[at].delete();
        if (old.tableCount) layout.tables[replaced.table].delete();
      }
      let textCount = 0;
      let tableCount = 0;
      let cellParagraphs = 0;
      let trailing;
      const nonList = [];
      // Table.insertParagraph("Before") targets its first cell in Kit.
      let after = next && !next.anchor.textCount ? layout.paragraphs[(replaced ?? next).paragraph - 1] : undefined;
      const sink = {
        insertParagraph(text) {
          textCount++;
          const p = after ? after.insertParagraph(text, "After")
            : before ? before.insertParagraph(text, "Before") : body.insertParagraph(text, "End");
          if (after) after = p;
          if (!isList) nonList.push(p);
          return p;
        },
        insertTable(rows, columns, _location, values, paragraphCount = rows * columns) {
          tableCount++;
          cellParagraphs += paragraphCount;
          if (!before) return body.insertTable(rows, columns, "End", values);
          // Separate adjacent tables or Kit treats the next one as nested.
          trailing = after ? after.insertParagraph("", "After") : before.insertParagraph("", "Before");
          return trailing.getRange("Whole").insertTable(rows, columns, "Before", values);
        },
      };
      await render(sink, context);
      // Kit synthesizes a trailing paragraph only when inserting a table at End.
      if (tableCount && !before) trailing = body.paragraphs?.getLast?.();
      if (trailing) nonList.push(trailing);
      for (const p of nonList) p.load?.("isListItem");
      await syncWrite(context, signal);
      // Detaching a non-list paragraph fails asynchronously at context.sync().
      const inherited = nonList.filter(p => p.isListItem);
      for (const p of inherited) {
        try { p.detachFromList?.(); } catch { /* Older Kit versions lack native lists. */ }
      }
      // Collapse the blank template's spacer after writing the title so the
      // title cannot inherit its line height. Keep the paragraph for anchors.
      const spacer = index === -1 && layout?.paragraphs.length === 1 && layout.paragraphs[0].text === ""
        ? layout.paragraphs[0] : undefined;
      if (spacer) {
        spacer.spaceBefore = 0;
        spacer.spaceAfter = 0;
        optionalStyle(spacer, "lineSpacing", 1);
      }
      if (trailing) {
        trailing.spaceBefore = 0;
        trailing.spaceAfter = 0;
        optionalStyle(trailing, "lineSpacing", 12);
      }
      if (inherited.length || spacer || trailing) await syncWrite(context, signal);
      const contentSpan = textCount + cellParagraphs;
      const span = contentSpan + Number(Boolean(trailing));
      tail = Math.max(tail, index);
      written = { index, span, contentSpan, textCount, tableCount };
    });
    return written;
  }

  async function replacePlainParagraph(word, prior, text, signal) {
    let replaced = false;
    await word.run(async context => {
      const paragraphs = context.document.body.paragraphs;
      if (!paragraphs) return;
      paragraphs.load("items");
      await syncWrite(context, signal);
      const position = positions().find(item => item.anchor === prior);
      const paragraph = position && paragraphs.items[position.paragraph];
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
      if (op.styleTokens) styles = op.styleTokens;
      const fingerprint = JSON.stringify([op.title, op.subtitle, styles]);
      if (metaAnchor?.fingerprint !== fingerprint && (op.title || op.subtitle || metaAnchor)) {
        const anchor = await writeAtAnchor(word, metaAnchor, -1, body => {
          if (op.title) {
            insertFormattedParagraph(body, op.title, "End", styles?.title ?? { styleName: "Title", bold: true });
          }
          if (op.subtitle) {
            insertFormattedParagraph(body, op.subtitle, "End", styles?.subtitle ?? { styleName: "Subtitle" });
          }
        }, signal);
        metaAnchor = anchor.span > 0 ? { ...anchor, fingerprint } : undefined;
        metaApplied = Boolean(metaAnchor);
        if (camera?.follow) camera.scroll?.();
      }
      for (const [i, heading] of (op.outline ?? []).entries()) {
        const id = `placeholder:s${i}`;
        const index = i * 1000;
        if ([...appliedBlocks.values()].some(a => !a.placeholder && Math.floor(a.index / 1000) === i)) continue;
        const prior = appliedBlocks.get(id);
        const key = JSON.stringify([heading, op.placeholderText, styles]);
        if (prior?.fingerprint === key) continue;
        const anchor = await writeAtAnchor(word, prior, index, body => {
          insertFormattedParagraph(body, heading, "End", styles?.heading[1] ?? { styleName: "Heading1" });
          const pending = body.insertParagraph(op.placeholderText ?? "", "End");
          if (op.placeholderText) applyParagraphStyle(pending, { ...styles?.source, italic: true });
        }, signal);
        if (!prior) placeholders++;
        appliedBlocks.set(id, { ...anchor, placeholder: true, fingerprint: key });
      }
      publishStats();
      return { ok: true, kind: "meta", ...getStats() };
    }

    if (op.kind === "block") {
      const fingerprint = JSON.stringify([op.index, op.block, styles]);
      const placeholder = `placeholder:s${Math.floor(op.index / 1000)}`;
      const prior = appliedBlocks.get(op.blockId) ?? appliedBlocks.get(placeholder);
      if (prior?.fingerprint === fingerprint) {
        prior.partial = op.partial === true;
        return { ok: true, kind: "block", skipped: true, ...getStats() };
      }
      const plain = ["paragraph", "heading"].includes(op.block.type) && !op.block.source && !/[\r\n*`]/.test(op.block.text);
      const inPlace = prior?.partial && prior.type === op.block.type && prior.plain && plain && prior.index === op.index &&
        prior.span === 1 && await replacePlainParagraph(word, prior, op.block.text, signal);
      const anchor = inPlace ? prior : await writeAtAnchor(word, prior, op.index, async (body, context) => {
        switch (op.block.type) {
          case "heading": {
            const level = op.block.level === 1 || op.block.level === 2 || op.block.level === 3 ? op.block.level : 1;
            insertFormattedParagraph(body, op.block.text, "End", styles?.heading[level] ?? { styleName: `Heading${level}` });
            break;
          }
          case "paragraph": {
            insertFormattedParagraph(body, op.block.text, "End", styles?.paragraph);
            if (op.block.source) {
              applyParagraphStyle(body.insertParagraph(op.block.source, "End"), styles?.source);
            }
            break;
          }
          case "bullets": {
            const style = op.block.ordered ? styles?.list.ordered : styles?.list.bullet;
            const items = op.block.items.map(text => insertFormattedParagraph(body, text, "End",
              style?.text ?? { styleName: "ListParagraph" }));
            const list = items[0]?.startNewList?.();
            if (list) {
              if (op.block.ordered) {
                list.setLevelNumbering(0, { lowerLetter: "LowerLetter", upperRoman: "UpperRoman" }[style?.format] ?? "Arabic");
              } else if (style?.glyph) {
                list.setLevelBullet(0, "Custom", style.glyph.codePointAt(0), style.text.fontFamily);
              } else list.setLevelBullet(0, "Solid");
              if (style?.indentPt !== undefined) list.setLevelIndents?.(0, style.indentPt, -style.indentPt / 2);
              list.load("id");
              await syncWrite(context, signal);
              for (const item of items.slice(1)) item.attachToList(list.id, 0);
            }
            break;
          }
          case "callout": {
            const style = styles?.callout?.[op.block.tone] ?? styles?.callout?.info;
            await insertCallout(body, op.block, style, () => syncWrite(context, signal));
            break;
          }
          case "table": {
            if (op.block.title) {
              const caption = body.insertParagraph(op.block.title, "End");
              applyParagraphStyle(caption, styles?.table.caption);
            }
            const values = [
              op.block.columns,
              ...op.block.rows.map(r => op.block.columns.map((_, i) => r[i] ?? "")),
            ];
            const clean = values.map(row => row.map(value => parseInlineRuns(value).map(run => run.text).join("")));
            const table = body.insertTable(values.length, op.block.columns.length, "End", clean);
            await decorateTable(table, styles?.table, clean, () => syncWrite(context, signal));
            break;
          }
        }
      }, signal, op.block.type === "bullets");
      if (appliedBlocks.delete(placeholder)) placeholders--;
      appliedBlocks.set(op.blockId, { ...anchor, fingerprint, type: op.block.type, plain, partial: op.partial === true });
      if (camera?.focus !== false) focusIndex = op.index;
      if (camera?.follow && camera.focus !== false) camera.scroll?.();
      headingsCount += Number(op.block.type === "heading") - Number(prior?.type === "heading");
      tablesCount += Number(op.block.type === "table") - Number(prior?.type === "table");
      if (op.section) lastSection = op.section;
      else if (op.block.type === "heading") lastSection = op.block.text;

      publishStats();
      return { ok: true, kind: "block", blockId: op.blockId, ...getStats() };
    }

    return { ok: true, ...getStats() };
  }

  function getSectionParagraphIndex(section) {
    const ordered = positions();
    const target = ordered.find(({ anchor }) => section === undefined
      ? anchor.index === focusIndex : Math.floor(anchor.index / 1000) === section);
    return target?.paragraph;
  }

  function getHandoffParagraphIndex() {
    if (focusIndex === undefined) return undefined;
    let index = metaAnchor?.span ?? 0;
    for (const anchor of appliedBlocks.values()) {
      if (!anchor.placeholder && anchor.index < focusIndex) index += anchor.contentSpan;
    }
    return index;
  }

  return { applyBlock, reset: resetState, getStats, getSectionParagraphIndex, getHandoffParagraphIndex,
    paragraphCount: () => positions().reduce((n, { anchor }) => n + anchor.span, leadingParagraphs ?? 0) };
}
