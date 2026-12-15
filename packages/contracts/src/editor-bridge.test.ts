import { describe, expect, it } from "vitest";
import {
  isEditorClientToolName,
  isReadOnlyEditorTool,
  parseEditorClientTool,
  parseLiveStageAckCoverCommand,
  parseLiveStageCancelCommand,
  parseLiveStageClearSlideCommand,
  parseLiveStageDrawCommand,
  parseLiveStageResetCommand,
  type EditorClientToolName,
} from "./editor-bridge";
import {
  isValidPreviewCursor,
  parsePreviewAssets,
  validateSlidePreviewImages,
  validateSvgCssResources,
  validateSvgInlineImages,
} from "./stream-protocol";

it("accepts only a named live-stage suite and reset reason", () => {
  expect(parseLiveStageResetCommand({ method: "stage.reset", suite: "sheet", reason: "retry", generation: 5 }))
    .toEqual({ method: "stage.reset", suite: "sheet", reason: "retry" });
  expect(parseLiveStageResetCommand({ method: "stage.reset", suite: "document", reason: "fallback" })).toBeDefined();
  expect(parseLiveStageResetCommand({ method: "stage.reset", suite: "xlsx", reason: "retry" })).toBeUndefined();
  expect(parseLiveStageResetCommand({ method: "stage.reset", suite: "presentation", reason: "anything" })).toBeUndefined();
});

describe("editor client tool contract", () => {
  const cases: Record<EditorClientToolName, unknown> = {
    "word.readSelection": {},
    "word.readContext": {},
    "word.replaceSelection": { text: "", expectedText: "old" },
    "word.replaceExact": { find: "old", text: "new" },
    "presentation.addTextBox": { slide: 0, text: "title" },
    "presentation.runScript": { operations: [{ op: "addTextBox", slide: 0, text: "title" }] },
    "presentation.inspect": { slideId: "slide-7", shapeId: "shape-3" },
    "presentation.snapshot": {},
    "presentation.undo": {},
    "sheet.readSelection": {},
    "sheet.snapshot": { range: { row: 0, column: 0, rowCount: 1, columnCount: 1 } },
    "sheet.setData": { row: 0, column: 0, data: [[{ formula: "=A2+1", bold: true, borderTop: ["#123456", 1] }]] },
    "sheet.addWorksheet": { name: "Quarter 1" },
    "sheet.renameWorksheet": { name: "Quarter 2" },
    "sheet.editRows": { action: "insert", index: 1, count: 2 },
    "sheet.editColumns": { action: "delete", index: 0, count: 1 },
    "sheet.setColumnsWidth": { columns: [{ column: 1, width: 160 }] },
    "sheet.setFrozenRowCount": { count: 0 },
    "sheet.addChart": { title: "Sales", legendVisible: false },
    "sheet.insertImage": { row: 0, column: 0, mime: "image/png", dataBase64: "iVBORw0KGgoAAAAN" },
    "workbook.snapshot": { sheet_id: "sales" },
    "workbook.review_write": { sheet_id: "sales", start_row: 0, start_column: 0, values: [[20]], review_id: "review" },
    "workbook.read_selection": {},
    "workbook.write_cells": { sheet_id: "sales", start_row: 0, start_column: 0, values: [["Sales"]] },
    "workbook.format_cells": { sheet_id: "sales", range: { start_row: 0, start_column: 0, row_count: 1, column_count: 1 },
      style: { bold: true } },
    "workbook.stage_media": { sheet_id: "sales", row: 0, column: 0, file_id: "image-1" },
    "workbook.add_chart": { sheet_id: "sales", range: { start_row: 0, start_column: 0, row_count: 2, column_count: 2 },
      chart_type: "line" },
    "workbook.save": {},
    "workbook.catalog_cleanup.apply": { batch: { sheetId: "sales", headerRowIndex: 0, existingColumnCount: 2, rows: [],
      resultColumns: { status: 2, issues: 3, cleanup: 4, handle: 5, sku: 6, title: 7, price: 8 } } },
    "workbook.insert_image": { batch: { sheetId: "sales", outputColumn: 2 }, row_index: 1, file_id: "image-1" },
    "workbook.set_status": { batch: { sheetId: "sales", statusColumn: 3 }, row_index: 1, status: "Done" },
    "workbook.write_managed_sheet": { sheet_name: "Sales", headers: ["Product"], rows: [["Pencils"]] },
  };

  it("validates every allowed tool and classifies reads explicitly", () => {
    const names = Object.keys(cases) as EditorClientToolName[];
    expect(names.every(isEditorClientToolName)).toBe(true);
    expect(["constructor", "sheet.eval", "", undefined, 1].some(isEditorClientToolName)).toBe(false);
    for (const tool of names) expect(parseEditorClientTool(tool, cases[tool])).toEqual({ tool, args: cases[tool] });
    expect(names.filter(isReadOnlyEditorTool)).toEqual([
      "word.readSelection", "word.readContext", "presentation.inspect", "presentation.snapshot", "sheet.readSelection", "sheet.snapshot",
      "workbook.snapshot", "workbook.review_write", "workbook.read_selection",
    ]);
  });

  it("rejects unexpected fields, invalid matrix shapes, and unbounded targets", () => {
    const malformed: [unknown, unknown][] = [
      ["constructor", {}],
      ["sheet.eval", {}],
      ["word.readSelection", { text: "unexpected" }],
      ["word.replaceExact", { find: "", text: "x" }],
      ["word.replaceExact", { find: "x", text: [] }],
      ["presentation.runScript", { script: "return 1" }],
      ["presentation.runScript", { operations: [{ op: "constructor", slide: 0, text: "x" }] }],
      ["presentation.runScript", { operations: [{ op: "addTextBox", slide: 0, text: "x", program: "x" }] }],
      ["presentation.runScript", { operations: [{ op: "replaceShapeText", slideId: "1", shapeId: "2", text: "x" }] }],
      ["presentation.inspect", { shapeId: "shape-1" }],
      ["presentation.inspect", { textOnly: "true" }],
      ["presentation.inspect", { slideId: "slide-1", textOffset: 2 }],
      ["presentation.inspect", { slideId: "slide-1", shapeId: "shape-1", textOffset: -1 }],
      ["presentation.inspect", { slideId: "slide-1", slideOffset: 4 }],
      ["sheet.setData", { row: 0, column: 0, data: [[{ value: 1 }], []] }],
      ["sheet.setData", { row: 0, column: 16_383, data: [[{}, {}]] }],
      ["sheet.setData", { row: 0, column: 0, data: [new Array(1)] }],
      ["sheet.setData", { row: 0, column: 0, data: [[{ value: Infinity }]] }],
      ["sheet.setData", { row: 0, column: 0, data: [[{ color: "url(https://example.com)" }]] }],
      ["sheet.setData", { row: 0, column: 0, data: [[JSON.parse('{"__proto__":{}}')]] }],
      ["sheet.snapshot", { range: { row: 0, column: 0, rowCount: 100, columnCount: 101 } }],
      ["sheet.renameWorksheet", { name: "a/b" }],
      ["sheet.editRows", { action: "delete", index: 1_048_575, count: 2 }],
      ["sheet.setColumnsWidth", { columns: [{ column: 0, width: 100 }, { column: 0, width: 200 }] }],
      ["sheet.insertImage", { ...cases["sheet.insertImage"] as object, filePath: "/tmp/example.png" }],
      ["sheet.insertImage", { row: 0, column: 0, mime: "image/svg+xml", dataBase64: "iVBORw0KGgoAAAAN" }],
      ["sheet.insertImage", { row: 0, column: 0, mime: "image/png", dataBase64: "https://example.com/x" }],
    ];
    for (const [tool, args] of malformed) expect(parseEditorClientTool(tool, args), String(tool)).toBeUndefined();
  });

  it("accepts stable IDs, exact before text, and empty replacement for PowerPoint", () => {
    const query = { slideId: "slide-2", shapeId: "4", textOnly: true, textOffset: 400 };
    expect(parseEditorClientTool("presentation.inspect", query)?.args).toEqual(query);
    const args = { operations: [{ op: "replaceShapeText", slideId: "slide-2", shapeId: "4",
      expectedText: "  Original title  ", text: "" }] };
    expect(parseEditorClientTool("presentation.runScript", args)).toEqual({ tool: "presentation.runScript", args });
  });

  it("does not read accessors or inherited arguments", () => {
    const args = { get text() { throw new Error("unexpected getter"); } };
    expect(parseEditorClientTool("word.replaceSelection", args)).toBeUndefined();
    expect(parseEditorClientTool("word.replaceSelection", Object.create({ text: "x" }))).toBeUndefined();
  });

  it("validates and rebuilds live stage draw/cancel DTOs and rejects unsafe fields", () => {
    const validPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const valid = parseLiveStageDrawCommand({
      method: "stage.drawSlide",
      slide: 1,
      drawId: "draw-1",
      svg: "<svg><text>Hi</text></svg>",
      assets: { "hero.png": { data: validPng, mimeType: "image/png" } },
      generation: 3,
      chunkSize: 999999,
      beatMs: 999999,
      extra: "ignored",
    });
    expect(valid).toEqual({
      method: "stage.drawSlide",
      slide: 1,
      drawId: "draw-1",
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><text>Hi</text></svg>',
      assets: { "hero.png": { data: validPng, mimeType: "image/png" } },
      generation: 3,
    });
    expect(parseLiveStageCancelCommand({ method: "stage.cancel", generation: 4 })).toEqual({
      method: "stage.cancel",
      generation: 4,
    });
    const invalid = [
      // R42 P2-3: missing drawId MUST be rejected so stage.drawSlide cannot bypass cover ACK handshake.
      { method: "stage.drawSlide", slide: 1, svg: "<svg/>" },
      { method: "stage.drawSlide", slide: 0, drawId: "d0", svg: "<svg/>" },
      { method: "stage.drawSlide", slide: 201, drawId: "d1", svg: "<svg/>" },
      { method: "stage.drawSlide", slide: 1, drawId: "d2", svg: "   " },
      { method: "stage.drawSlide", slide: 1, drawId: "d3", svg: "a".repeat(1024 * 1024 + 1) },
      { method: "stage.drawSlide", slide: 1, drawId: "d4", svg: "<svg/>", assets: { "a.png": validPng } },
      { method: "stage.drawSlide", slide: 1, drawId: "d5", svg: "<svg/>", assets: { "a.png": { data: "not base64!", mimeType: "image/png" } } },
      // Corrupt / unrecognized header must NOT fail open.
      { method: "stage.drawSlide", slide: 1, drawId: "d6", svg: "<svg/>", assets: { "a.png": { data: "AAAA", mimeType: "image/png" } } },
      { method: "stage.drawSlide", slide: 1, drawId: "d7", svg: "<svg/>", assets: { "a.png": { data: validPng, mimeType: "image/svg+xml" } } },
      { method: "stage.drawSlide", slide: 1, drawId: "d8", svg: "<svg/>", assets: { "../escape.png": { data: validPng, mimeType: "image/png" } } },
      { method: "stage.drawSlide", slide: 1, drawId: "d9", svg: "<svg/>", assets: JSON.parse(`{"__proto__":{"data":"${validPng}","mimeType":"image/png"}}`) },
      { method: "stage.drawSlide", slide: 1, drawId: "d10", svg: "<svg/>", generation: -1 },
      // R42 P2-4 & R43 P2-3: wrong explicit xmlns, wrong-case <SVG>, unbound element/attr prefixes,
      // out-of-scope prefixes, and empty xmlns:p="" are all rejected.
      { method: "stage.drawSlide", slide: 1, drawId: "d11", svg: '<svg xmlns="http://www.w3.org/1999/xhtml"><rect/></svg>' },
      { method: "stage.drawSlide", slide: 1, drawId: "d12", svg: "<SVG><rect/></SVG>" },
      { method: "stage.drawSlide", slide: 1, drawId: "d13", svg: "<svg:svg><svg:rect/></svg:svg>" },
      { method: "stage.drawSlide", slide: 1, drawId: "d14", svg: '<svg viewBox="0 0 1280 720"><rect bad:name="v" width="10" height="10"/></svg>' },
      { method: "stage.drawSlide", slide: 1, drawId: "d15", svg: '<svg xmlns="http://www.w3.org/2000/svg"><bad:rect/></svg>' },
      { method: "stage.drawSlide", slide: 1, drawId: "d16", svg: '<svg xmlns="http://www.w3.org/2000/svg"><g xmlns:foo="https://example.com/foo"><rect foo:bar="1"/></g><rect foo:bar="2"/></svg>' },
      { method: "stage.drawSlide", slide: 1, drawId: "d17", svg: '<svg xmlns="http://www.w3.org/2000/svg" xmlns:foo=""><rect foo:bar="1"/></svg>' },
      // R44 P2-2: duplicate expanded attribute across two prefixes bound to the same URI, and padded xmlns URI!
      { method: "stage.drawSlide", slide: 1, drawId: "d18", svg: '<svg xmlns="http://www.w3.org/2000/svg"><rect xmlns:a="https://ex.test" xmlns:b="https://ex.test" a:k="1" b:k="2"/></svg>' },
      { method: "stage.drawSlide", slide: 1, drawId: "d19", svg: '<svg xmlns="http://www.w3.org/2000/svg" xmlns:a="https://ex.test"><rect xmlns:b="https://ex.test" a:k="1" b:k="2"/></svg>' },
      { method: "stage.drawSlide", slide: 1, drawId: "d20", svg: '<svg xmlns=" http://www.w3.org/2000/svg "><rect/></svg>' },
      // R45 P2-1: XML 1.0 §3.3.3 normalizes literal tab/LF/CR to space in attribute values, so a:k and b:k collide!
      { method: "stage.drawSlide", slide: 1, drawId: "d21", svg: '<svg xmlns="http://www.w3.org/2000/svg"><rect xmlns:a="https://ex.test\t" xmlns:b="https://ex.test " a:k="1" b:k="2"/></svg>' },
      { method: "stage.drawSlide", slide: 1, drawId: "d22", svg: '<svg xmlns="http://www.w3.org/2000/svg"><rect xmlns:a="https://ex.test\n" xmlns:b="https://ex.test " a:k="1" b:k="2"/></svg>' },
      // R47 P2-3 & R48 P2-4: Invalid XML QNames (`<x!>`, `bad!=`), illegal XML control chars (`\u0001`),
      // invalid PI targets (`<?bad! ?>`), malformed XMLDecl (`<?xml foo?>`), invalid closing tag whitespace (`</ rect>`),
      // and non-XML whitespace separators (NBSP `\u00a0`) MUST all be rejected!
      { method: "stage.drawSlide", slide: 1, drawId: "d23", svg: '<svg xmlns="http://www.w3.org/2000/svg"><x! xmlns=""/></svg>' },
      { method: "stage.drawSlide", slide: 1, drawId: "d24", svg: '<svg xmlns="http://www.w3.org/2000/svg"><x xmlns="" bad!="1"/></svg>' },
      { method: "stage.drawSlide", slide: 1, drawId: "d25", svg: '<svg xmlns="http://www.w3.org/2000/svg"><x xmlns="">\u0001</x></svg>' },
      { method: "stage.drawSlide", slide: 1, drawId: "d26", svg: '<svg xmlns="http://www.w3.org/2000/svg"><?bad! ?></svg>' },
      { method: "stage.drawSlide", slide: 1, drawId: "d27", svg: '<?xml foo?><svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>' },
      { method: "stage.drawSlide", slide: 1, drawId: "d28", svg: '<svg xmlns="http://www.w3.org/2000/svg"><rect></ rect></svg>' },
      { method: "stage.drawSlide", slide: 1, drawId: "d29", svg: '<svg\u00a0xmlns="http://www.w3.org/2000/svg"><rect/></svg>' },
    ];
    for (const candidate of invalid) expect(parseLiveStageDrawCommand(candidate)).toBeUndefined();
    // Valid XML declaration, root non-XLink `xmlns:xlink` binding (R48 P2-3), and valid Unicode NCNames pass cleanly.
    expect(parseLiveStageDrawCommand({
      method: "stage.drawSlide",
      slide: 1,
      drawId: "d-xmldecl-ok",
      svg: '<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="urn:metadata"><rect/></svg>',
    })).toBeDefined();
    expect(parseLiveStageDrawCommand({
      method: "stage.drawSlide",
      slide: 1,
      drawId: "d-unicode-ncname",
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><中文 xmlns=""/><rect width="10" height="10"/></svg>',
    })?.svg).toBe('<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>');
    // R47 P2-1: Stripping a non-SVG node between `]]` and `>` MUST NOT synthesize illegal `]]>`;
    // normalization MUST be idempotent across repeated validation passes (OfficeCLI -> Host -> Main).
    const cdataGlue = parseLiveStageDrawCommand({
      method: "stage.drawSlide",
      slide: 1,
      drawId: "d-cdata-glue-1",
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><text>]]<meta xmlns=""/>></text></svg>',
    });
    expect(cdataGlue?.svg).toBe('<svg xmlns="http://www.w3.org/2000/svg"><text>]]<!---->></text></svg>');
    expect(parseLiveStageDrawCommand({
      method: "stage.drawSlide",
      slide: 1,
      drawId: "d-cdata-glue-2",
      svg: cdataGlue!.svg,
    })?.svg).toBe(cdataGlue!.svg);
    // R47 P2-2 & R48 P2-1/P2-2: XLink href normalization by (namespaceURI, localName), plain href precedence
    // (even when shadowed `a:href` holds invalid `data:`), and stripping inert `<image>` with no effective href!
    expect(parseLiveStageDrawCommand({
      method: "stage.drawSlide",
      slide: 1,
      drawId: "d-xlink-alias",
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><image xmlns:a="http://www.w3.org/1999/xlink" a:href="hero.png" width="10" height="10"/></svg>',
    })?.svg).toBe('<svg xmlns="http://www.w3.org/2000/svg"><image xmlns:a="http://www.w3.org/1999/xlink" href="hero.png" width="10" height="10"/></svg>');
    expect(parseLiveStageDrawCommand({
      method: "stage.drawSlide",
      slide: 1,
      drawId: "d-xlink-precedence",
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><image xmlns:a="http://www.w3.org/1999/xlink" href="real.png" a:href="data:image/png;base64,AAAA" width="10" height="10"/></svg>',
    })?.svg).toBe('<svg xmlns="http://www.w3.org/2000/svg"><image xmlns:a="http://www.w3.org/1999/xlink" href="real.png" width="10" height="10"/></svg>');
    expect(parseLiveStageDrawCommand({
      method: "stage.drawSlide",
      slide: 1,
      drawId: "d-xlink-shadow",
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><image xmlns:xlink="urn:metadata" xlink:href="hero.png" width="10" height="10"/><rect width="10" height="10"/></svg>',
    })?.svg).toBe('<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>');
    // R72 P2-2: Passive `data-odx-orig-xlink-href` preserved from 17 dual-attribute inline images
    // MUST NOT be double-counted against the 32-image limit on repeated validation passes!
    const tinyPngDataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const dual17Svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><style>image { opacity: 1; }</style>${Array.from({ length: 17 }, (_, k) => `<image x="${k}" href="${tinyPngDataUrl}" xlink:href="${tinyPngDataUrl}" width="1" height="1"/>`).join("")}</svg>`;
    const dualPass1 = parseLiveStageDrawCommand({ method: "stage.drawSlide", slide: 1, drawId: "d-dual-17-1", svg: dual17Svg });
    expect(dualPass1).toBeDefined();
    expect(dualPass1?.svg).toContain("data-odx-orig-xlink-href=");
    const dualPass2 = parseLiveStageDrawCommand({ method: "stage.drawSlide", slide: 1, drawId: "d-dual-17-2", svg: dualPass1!.svg });
    expect(dualPass2?.svg).toBe(dualPass1!.svg);
    // Character reference &#9; stays literal TAB (does NOT collide with space under XML 1.0 §3.3.3).
    expect(parseLiveStageDrawCommand({
      method: "stage.drawSlide",
      slide: 1,
      drawId: "d-charref-tab-ok",
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><rect xmlns:a="https://ex.test&#9;" xmlns:b="https://ex.test " a:k="1" b:k="2"/></svg>',
    })).toBeDefined();
    // Valid scoped & predefined prefixes (`xml:space`, same-tag `xmlns:foo`) AND prefixed SVG elements
    // (`<s:svg>`, `<s:rect>`) are canonicalized cleanly while preserving non-SVG child namespaces!
    expect(parseLiveStageDrawCommand({
      method: "stage.drawSlide",
      slide: 1,
      drawId: "d-scoped-ok",
      svg: '<svg viewBox="0 0 1280 720"><rect foo:bar="1" xmlns:foo="https://example.com/foo"/><text xml:space="preserve">hi</text></svg>',
    })).toEqual({
      method: "stage.drawSlide",
      slide: 1,
      drawId: "d-scoped-ok",
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><rect foo:bar="1" xmlns:foo="https://example.com/foo"/><text xml:space="preserve">hi</text></svg>',
    });
    expect(parseLiveStageDrawCommand({
      method: "stage.drawSlide",
      slide: 1,
      drawId: "d-prefixed-root",
      svg: '<s:svg xmlns:s="http://www.w3.org/2000/svg" xmlns=""><s:rect width="10" height="10"/><rect width="20" height="20"/><meta/></s:svg>',
    })).toEqual({
      method: "stage.drawSlide",
      slide: 1,
      drawId: "d-prefixed-root",
      svg: '<svg xmlns:s="http://www.w3.org/2000/svg" xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>',
    });
    // R46 P2-2: 550 non-SVG child elements under a 2KB foreign default namespace MUST NOT amplify memory
    // beyond maxPresentationPreviewSvgBytes (stripped cleanly instead of duplicating the 2KB xmlns URI).
    const longForeignNs = `https://example.invalid/${"x".repeat(2000)}`;
    const mixedForeignSvg =
      `<s:svg xmlns:s="http://www.w3.org/2000/svg" xmlns="${longForeignNs}">` +
      `<s:rect width="10" height="10"/>` +
      "<m/>".repeat(550) +
      "</s:svg>";
    const mixedParsed = parseLiveStageDrawCommand({
      method: "stage.drawSlide",
      slide: 1,
      drawId: "d-no-expand",
      svg: mixedForeignSvg,
    });
    expect(mixedParsed?.svg).toBe(
      `<svg xmlns:s="http://www.w3.org/2000/svg" xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>`,
    );
    expect(parseLiveStageCancelCommand({ method: "stage.cancel", generation: -1 })).toBeUndefined();

    // Helper to build a CRC-verified PNG container (sig + IHDR + minimal IDAT + IEND).
    const pngChunk = (type: string, data: Buffer, { corruptCrc = false } = {}) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const typeBuf = Buffer.from(type, "ascii");
      const body = Buffer.concat([typeBuf, data]);
      let c = 0xffffffff;
      for (const byte of body) {
        c ^= byte;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      }
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32BE((((c ^ 0xffffffff) >>> 0) ^ (corruptCrc ? 1 : 0)) >>> 0, 0);
      return Buffer.concat([len, body, crcBuf]);
    };
    const makePngContainer = (width: number, height: number, { truncated = false, corruptCrc = false } = {}) => {
      const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const ihdrData = Buffer.alloc(13);
      ihdrData.writeUInt32BE(width, 0);
      ihdrData.writeUInt32BE(height, 4);
      ihdrData[8] = 8;
      ihdrData[9] = 2;
      const ihdr = pngChunk("IHDR", ihdrData, { corruptCrc });
      if (truncated) return Buffer.concat([sig, ihdr]).toString("base64");
      const idat = pngChunk("IDAT", Buffer.from([0x00]));
      const iend = pngChunk("IEND", Buffer.alloc(0));
      return Buffer.concat([sig, ihdr, idat, iend]).toString("base64");
    };
    // Truncated IHDR-only PNG and corrupt-CRC PNG MUST be rejected as invalid-assets (never ok: true).
    expect(parsePreviewAssets({ "truncated.png": { data: makePngContainer(10, 10, { truncated: true }), mimeType: "image/png" } })).toEqual({
      ok: false,
      reason: "invalid-assets",
    });
    expect(parsePreviewAssets({ "badcrc.png": { data: makePngContainer(10, 10, { corruptCrc: true }), mimeType: "image/png" } })).toEqual({
      ok: false,
      reason: "invalid-assets",
    });
    // Animated WebP with an ANMF chunk lacking any valid VP8/VP8L payload MUST be rejected as invalid-assets.
    const fakeAnmfWebp = (() => {
      const vp8xData = Buffer.alloc(10);
      vp8xData[0] = 0x02; // animation flag
      const anmfData = Buffer.alloc(28); // 16-byte header + 12 bytes of non-image junk
      const riffBody = Buffer.concat([
        Buffer.from("WEBP"),
        Buffer.from("VP8X"), Buffer.from([10, 0, 0, 0]), vp8xData,
        Buffer.from("ANMF"), Buffer.from([anmfData.length, 0, 0, 0]), anmfData,
      ]);
      const riffSize = Buffer.alloc(4);
      riffSize.writeUInt32LE(riffBody.length, 0);
      return Buffer.concat([Buffer.from("RIFF"), riffSize, riffBody]).toString("base64");
    })();
    expect(parsePreviewAssets({ "fake-anmf.webp": { data: fakeAnmfWebp, mimeType: "image/webp" } })).toEqual({
      ok: false,
      reason: "invalid-assets",
    });

    // Decompression pixel bomb (5000x5000 = 25 MP PNG > 16 MP limit) is rejected across external, inline, <feImage>, and entity-encoded forms.
    const ihdrBombB64 = makePngContainer(5000, 5000);
    expect(parsePreviewAssets({ "bomb.png": { data: ihdrBombB64, mimeType: "image/png" } })).toEqual({
      ok: false,
      reason: "asset-too-large",
    });
    expect(parseLiveStageDrawCommand({
      method: "stage.drawSlide",
      slide: 1,
      drawId: "draw-bomb-1",
      svg: `<svg><image href="data:image/png;base64,${ihdrBombB64}"/></svg>`,
    })).toBeUndefined();
    expect(parseLiveStageDrawCommand({
      method: "stage.drawSlide",
      slide: 1,
      drawId: "draw-bomb-2",
      svg: `<svg><filter><feImage href="&#100;ata:image/png;base64,${ihdrBombB64}"/></filter></svg>`,
    })).toBeUndefined();
    expect(parseLiveStageDrawCommand({
      method: "stage.drawSlide",
      slide: 1,
      drawId: "draw-bomb-3",
      svg: `<svg><image href="data:image/svg+xml;base64,PHN2Zy8+"/></svg>`,
    })).toBeUndefined();

    // JPEG with >70 KB APP1 EXIF padding before real DQT/SOF0/DHT/SOS/EOI must be scanned past
    // the old 64 KB cap, while fake header-only JPEGs (missing DQT/DHT or SOS/EOI) must be rejected.
    const real1x1Jpeg = Buffer.from(
      "/9j/4AAQSkZJRgABAQAASABIAAD/4QBARXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAAqACAAQAAAABAAAAAaADAAQAAAABAAAAAQAAAAD/wAALCAABAAEBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9sAQwACAgICAgIDAgIDBQMDAwUGBQUFBQYIBgYGBgYICggICAgICAoKCgoKCgoKDAwMDAwMDg4ODg4PDw8PDw8PDw8P/90ABAAB/9oACAEBAAA/APwDr//Z",
      "base64",
    );
    const makeExifPaddedRealJpeg = (overrideWidth?: number, overrideHeight?: number) => {
      const app1BodyLen = 60_000;
      const app1a = Buffer.concat([Buffer.from([0xff, 0xe1]), Buffer.from([(app1BodyLen + 2) >> 8, (app1BodyLen + 2) & 0xff]), Buffer.alloc(app1BodyLen)]);
      const app1b = Buffer.concat([Buffer.from([0xff, 0xe1]), Buffer.from([(app1BodyLen + 2) >> 8, (app1BodyLen + 2) & 0xff]), Buffer.alloc(app1BodyLen)]);
      const tail = Buffer.from(real1x1Jpeg.subarray(2));
      if (overrideWidth !== undefined && overrideHeight !== undefined) {
        const sofIdx = tail.indexOf(Buffer.from([0xff, 0xc0, 0x00, 0x0b]));
        tail.writeUInt16BE(overrideHeight, sofIdx + 5);
        tail.writeUInt16BE(overrideWidth, sofIdx + 7);
      }
      return Buffer.concat([Buffer.from([0xff, 0xd8]), app1a, app1b, tail]).toString("base64");
    };
    const fakeHeaderOnlyJpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x64, 0x00, 0x64, 0x01, 0x01, 0x11, 0x00]),
      Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x01]),
      Buffer.from([0xff, 0xd9]),
    ]).toString("base64");
    expect(parsePreviewAssets({ "fake-no-dqt-dht.jpg": { data: fakeHeaderOnlyJpeg, mimeType: "image/jpeg" } })).toEqual({
      ok: false,
      reason: "invalid-assets",
    });
    expect(parsePreviewAssets({ "valid-exif.jpg": { data: makeExifPaddedRealJpeg(), mimeType: "image/jpeg" } }).ok).toBe(true);
    expect(parsePreviewAssets({ "bomb-exif.jpg": { data: makeExifPaddedRealJpeg(5000, 5000), mimeType: "image/jpeg" } })).toEqual({
      ok: false,
      reason: "asset-too-large",
    });

    // CSS tokenizer rejects image-set() with CSS string line continuations, XML-entity-encoded quotes,
    // CDATA <style> bombs, and @import while allowing benign #fragment url() references.
    expect(validateSvgCssResources("fill: url(#grad-1); opacity: 0.9;").ok).toBe(true);
    expect(validateSvgCssResources(`background-image: image-set("da\\\nta:image/png;base64,${ihdrBombB64}" 1x)`).ok).toBe(false);
    expect(validateSvgCssResources(`background-image: -webkit-image-set('da\\\r\nta:image/png;base64,${ihdrBombB64}' 1x)`).ok).toBe(false);
    expect(validateSvgCssResources('@\\69 mport "https://evil.invalid/x.css";').ok).toBe(false);
    expect(parseLiveStageDrawCommand({
      method: "stage.drawSlide",
      slide: 1,
      drawId: "draw-css-1",
      svg: `<svg style="background:image-set(&quot;da\\&#10;ta:image/png;base64,${ihdrBombB64}&quot; 1x)"><rect width="10" height="10"/></svg>`,
    })).toBeUndefined();
    expect(parseLiveStageDrawCommand({
      method: "stage.drawSlide",
      slide: 1,
      drawId: "draw-css-2",
      svg: `<svg><style><![CDATA[rect { background: image-set("da\\\nta:image/png;base64,${ihdrBombB64}" 1x); }]]></style><rect width="10" height="10"/></svg>`,
    })).toBeUndefined();
    expect(parseLiveStageClearSlideCommand({ method: "stage.clearSlide", slide: 2, generation: 4 })).toEqual({
      method: "stage.clearSlide",
      slide: 2,
      generation: 4,
    });
    expect(parseLiveStageClearSlideCommand({ method: "stage.clearSlide", slide: 2, fallbackSlide: 1, generation: 4 })).toEqual({
      method: "stage.clearSlide",
      slide: 2,
      fallbackSlide: 1,
      generation: 4,
    });
    expect(parseLiveStageClearSlideCommand({ method: "stage.clearSlide", slide: 2, fallbackSlide: 2 })).toBeUndefined();
    expect(parseLiveStageClearSlideCommand({ method: "stage.clearSlide", slide: 2, fallbackSlide: 0 })).toBeUndefined();
    expect(parseLiveStageClearSlideCommand({ method: "stage.clearSlide", slide: 0 })).toBeUndefined();
    expect(parseLiveStageDrawCommand({ method: "stage.drawSlide", slide: 2, drawId: "draw-123", svg: "<svg><rect/></svg>" })).toEqual({
      method: "stage.drawSlide",
      slide: 2,
      drawId: "draw-123",
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>',
    });
    expect(parseLiveStageDrawCommand({
      method: "stage.drawSlide",
      slide: 2,
      drawId: "draw-xlink",
      svg: '<svg viewBox="0 0 1280 720"><image xlink:href="hero.png" width="10" height="10"/></svg>',
    })).toEqual({
      method: "stage.drawSlide",
      slide: 2,
      drawId: "draw-xlink",
      svg: '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 1280 720"><image xlink:href="hero.png" width="10" height="10"/></svg>',
    });
    expect(parseLiveStageDrawCommand({ method: "stage.drawSlide", slide: 2, drawId: "   ", svg: "<svg><rect/></svg>" })).toBeUndefined();
    expect(parseLiveStageDrawCommand({ method: "stage.drawSlide", slide: 2, drawId: "bad\nid", svg: "<svg><rect/></svg>" })).toBeUndefined();
    expect(parseLiveStageAckCoverCommand({ method: "stage.ackCover", drawId: "draw-123" })).toEqual({
      method: "stage.ackCover",
      drawId: "draw-123",
    });
    expect(parseLiveStageAckCoverCommand({ method: "stage.ackCover", drawId: "" })).toBeUndefined();
    expect(parseLiveStageAckCoverCommand({ method: "stage.ackCover", drawId: "bad\nid" })).toBeUndefined();

    // Animated GIF exceeding max animation frame count (>16 frames) is rejected.
    const makeAnimatedGif = (frames: number) => {
      const header = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 10, 0, 10, 0, 0x00, 0x00, 0x00]);
      const frame = Buffer.from([0x2c, 0, 0, 0, 0, 10, 0, 10, 0, 0x00, 0x02, 0x00]);
      return Buffer.concat([header, ...Array.from({ length: frames }, () => frame), Buffer.from([0x3b])]).toString("base64");
    };
    expect(parsePreviewAssets({ "ok.gif": { data: makeAnimatedGif(4), mimeType: "image/gif" } }).ok).toBe(true);
    expect(parsePreviewAssets({ "anim-bomb.gif": { data: makeAnimatedGif(20), mimeType: "image/gif" } })).toEqual({
      ok: false,
      reason: "asset-too-large",
    });

    // Cursor validation for { taskId, epoch, revision }.
    expect(isValidPreviewCursor({ taskId: "turn-1", epoch: 2, revision: 5 })).toBe(true);
    expect(isValidPreviewCursor({ taskId: "", epoch: 1, revision: 0 })).toBe(false);
    expect(isValidPreviewCursor({ taskId: "turn-1", epoch: 0, revision: 0 })).toBe(false);
    expect(isValidPreviewCursor({ taskId: "turn-1", epoch: 1, revision: -1 })).toBe(false);

    // R22 P3-2 / R23 P3-1: Literal prose (`data:image/...`, `style="..."`), XML comments (`<!-- <style> -->`),
    // and CDATA outside `<style>` (`<![CDATA[<image .../>]]>`) MUST NOT be misclassified as invalid assets,
    // while real `<image href="data:image/...">`, real `<style>`, real `style="..."`, and unclosed `<style>` fail.
    const proseDataUriSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540">' +
      '<!-- <style>rect { background: url(data:image/png;base64,AAAA); }</style> -->' +
      '<!-- <style> unclosed comment style -->' +
      '<text x="10" y="24">Data URI example: data:image/png;base64,not-valid, image-set(foo), style="background: url(data:image/png;base64,AAAA)"</text>' +
      '<text x="10" y="48"><![CDATA[<image width="10" height="10" href="data:image/png;base64,AAAA"/>]]></text>' +
      "</svg>";
    expect(validateSlidePreviewImages(proseDataUriSvg, undefined).ok).toBe(true);
    expect(parseLiveStageDrawCommand({ method: "stage.drawSlide", slide: 1, drawId: "draw-prose", svg: proseDataUriSvg })).toEqual({
      method: "stage.drawSlide",
      slide: 1,
      drawId: "draw-prose",
      svg: proseDataUriSvg,
    });
    expect(
      validateSlidePreviewImages(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><image width="10" height="10" href="data:image/png;base64,AAAA"/></svg>',
        undefined,
      ),
    ).toEqual({ ok: false, reason: "invalid-assets" });
    expect(
      validateSlidePreviewImages(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><style>rect { background: url(data:image/png;base64,AAAA); }</style><rect width="10" height="10"/></svg>',
        undefined,
      ),
    ).toEqual({ ok: false, reason: "invalid-assets" });
    expect(
      validateSlidePreviewImages(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><rect style="background: url(data:image/png;base64,AAAA)" width="10" height="10"/></svg>',
        undefined,
      ),
    ).toEqual({ ok: false, reason: "invalid-assets" });
    expect(
      validateSlidePreviewImages(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><style>rect { fill: red; }</svg>',
        undefined,
      ),
    ).toEqual({ ok: false, reason: "invalid-assets" });

    // R24 P2-2 / R25 P3-2: XML comments inside `<style>` are skipped cleanly, unclosed tags/elements
    // (`<svg><rect`, `<svg><rect/>`, `<svg><g></svg>`) fail, and linear scan stays O(N) on both valid
    // CDATA CSS and malformed `<style>` input.
    expect(
      validateSlidePreviewImages(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><style><!-- Old browser notes: try image-set() --> rect { fill: #ffffff; }</style><rect width="10" height="10"/></svg>',
        undefined,
      ).ok,
    ).toBe(true);
    expect(validateSlidePreviewImages("<svg><rect", undefined)).toEqual({
      ok: false,
      reason: "invalid-assets",
    });
    expect(validateSlidePreviewImages("<svg><rect/>", undefined)).toEqual({
      ok: false,
      reason: "invalid-assets",
    });
    expect(validateSlidePreviewImages("<svg><g></svg>", undefined)).toEqual({
      ok: false,
      reason: "invalid-assets",
    });
    // R26 P3-1: Single `<svg>` root, no non-whitespace outside root, strict XML attribute syntax.
    for (const invalidXml of [
      "<svg/><svg/>",
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><text>a</text></svg><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><text>b</text></svg>',
      "<div/>",
      "prefix<svg/>",
      "<svg/>suffix",
      "<svg><rect width=10/></svg>",
      '<svg><rect title="a < b"/></svg>',
      '<svg><rect x="1"y="2"/></svg>',
      '<svg><rect x="1" x="2"/></svg>',
    ]) {
      expect(validateSlidePreviewImages(invalidXml, undefined)).toEqual({
        ok: false,
        reason: "invalid-assets",
      });
    }
    expect(
      validateSlidePreviewImages(
        '<?xml version="1.0"?><!-- header --><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540"><rect title="a > b" width="10" height="10"/></svg>',
        undefined,
      ).ok,
    ).toBe(true);
    // R27 P3-1: Strict XML 1.0 entity/DTD parity with browser DOMParser:
    // reject bare `&` (e.g. `R&D`), unknown entities, DTD/entity declarations, invalid char refs, and `--` in comments;
    // accept `&amp;` and CDATA `&`.
    for (const invalidEntityXml of [
      '<svg xmlns="http://www.w3.org/2000/svg"><text>R&D</text></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect title="R&D"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><text>&custom;</text></svg>',
      '<!DOCTYPE svg [<!ENTITY x "a">]><svg xmlns="http://www.w3.org/2000/svg"/>',
      '<svg xmlns="http://www.w3.org/2000/svg"><text>&#x0;</text></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><text>&#X41;</text></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><text>&#x110000;</text></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><text>&#x00000000;</text></svg>',
      '<!-- bad -- comment --><svg xmlns="http://www.w3.org/2000/svg"/>',
    ]) {
      expect(validateSlidePreviewImages(invalidEntityXml, undefined)).toEqual({
        ok: false,
        reason: "invalid-assets",
      });
    }
    for (const validEntityXml of [
      '<svg xmlns="http://www.w3.org/2000/svg"><text>R&amp;D</text></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><rect title="R&amp;D &lt; 2026"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><text>&#x000000041; &#0000000065;</text></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><text><![CDATA[R&D]]></text></svg>',
    ]) {
      expect(validateSlidePreviewImages(validEntityXml, undefined).ok).toBe(true);
    }
    const validLinearStart = performance.now();
    expect(
      validateSlidePreviewImages(
        `<svg xmlns="http://www.w3.org/2000/svg"><style><![CDATA[${"</foo".repeat(40_000)}]]></style><rect width="10" height="10"/></svg>`,
        undefined,
      ).ok,
    ).toBe(true);
    expect(performance.now() - validLinearStart).toBeLessThan(200);
    const malformedLinearStart = performance.now();
    expect(
      validateSlidePreviewImages(
        `<svg xmlns="http://www.w3.org/2000/svg"><style>${"</foo".repeat(40_000)}</style><rect width="10" height="10"/></svg>`,
        undefined,
      ),
    ).toEqual({ ok: false, reason: "invalid-assets" });
    expect(performance.now() - malformedLinearStart).toBeLessThan(200);

    // R49 P2-1: Assets referenced ONLY by stripped `<image>` elements or stripped shadowed/foreign `*:href`
    // MUST be ignored before validation and budget accounting (neither charging pixels/bytes nor failing if corrupt),
    // while forbidden prototype keys (e.g. `__proto__`) are STILL hard-rejected.
    const shadowedGhostSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="urn:metadata" viewBox="0 0 1280 720"><rect x="10" y="10" width="100" height="100"/><image xlink:href="ghost.png" x="10" y="10" width="50" height="50"/></svg>';
    const strippedValidAsset = validateSlidePreviewImages(shadowedGhostSvg, {
      "ghost.png": { data: validPng, mimeType: "image/png" },
    });
    expect(strippedValidAsset).toEqual({
      ok: true,
      svg: '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="urn:metadata" viewBox="0 0 1280 720"><rect x="10" y="10" width="100" height="100"/></svg>',
      assets: undefined,
      totalBytes: 0,
      totalPixels: 0,
    });
    const strippedCorruptAsset = validateSlidePreviewImages(shadowedGhostSvg, {
      "ghost.png": { data: "AAAA", mimeType: "image/png" },
    });
    expect(strippedCorruptAsset.ok).toBe(true);
    if (strippedCorruptAsset.ok) {
      expect(strippedCorruptAsset.assets).toBeUndefined();
      expect(strippedCorruptAsset.totalPixels).toBe(0);
    }
    const shadowedWithRealSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><image href="real.png" xlink:href="ghost.png" width="10" height="10"/></svg>';
    const mixedShadowRes = validateSlidePreviewImages(shadowedWithRealSvg, {
      "real.png": { data: validPng, mimeType: "image/png" },
      "ghost.png": { data: "AAAA", mimeType: "image/png" },
    });
    expect(mixedShadowRes.ok).toBe(true);
    if (mixedShadowRes.ok) {
      expect(mixedShadowRes.assets).toEqual({ "real.png": { data: validPng, mimeType: "image/png" } });
      expect(mixedShadowRes.totalPixels).toBe(1);
    }
    const protoBypassAttempt = validateSlidePreviewImages(
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="urn:metadata"><image xlink:href="__proto__"/></svg>',
      JSON.parse(`{"__proto__":{"data":"${validPng}","mimeType":"image/png"}}`),
    );
    expect(protoBypassAttempt).toEqual({ ok: false, reason: "invalid-assets" });

    // R49 P2-2: Foreign-namespace `<m:style>` / `<style xmlns="urn:metadata">` containing child elements
    // MUST be scanned as XML and stripped cleanly instead of entering the SVG CSS-only `<style>` scanner,
    // while kept SVG `<s:style>` still enforces CSS resource validation.
    const foreignStyleRes = validateSlidePreviewImages(
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:m="urn:metadata"><m:style><m:entry>metadata</m:entry></m:style><style xmlns="urn:metadata"><entry>v</entry></style><rect width="10" height="10"/></svg>',
      undefined,
    );
    expect(foreignStyleRes).toEqual({
      ok: true,
      svg: '<svg xmlns="http://www.w3.org/2000/svg" xmlns:m="urn:metadata"><rect width="10" height="10"/></svg>',
      assets: undefined,
      totalBytes: 0,
      totalPixels: 0,
    });
    expect(
      validateSlidePreviewImages(
        '<svg xmlns="http://www.w3.org/2000/svg" xmlns:s="http://www.w3.org/2000/svg"><s:style>.a{background:url(data:image/png;base64,AAAA)}</s:style><rect/></svg>',
        undefined,
      ),
    ).toEqual({ ok: false, reason: "invalid-assets" });

    // R49 P2-3: Non-XLink foreign `a:href` (bound to `urn:metadata`) MUST be stripped and excluded from
    // inline `data:image/...` validation, keeping valid plain `href="real.png"` intact.
    const foreignHrefCmd = parseLiveStageDrawCommand({
      method: "stage.drawSlide",
      slide: 1,
      drawId: "d-r49-foreign-href",
      svg: '<svg xmlns="http://www.w3.org/2000/svg" xmlns:a="urn:metadata"><image href="real.png" a:href="data:image/png;base64,AAAA" width="10" height="10"/></svg>',
      assets: { "real.png": { data: validPng, mimeType: "image/png" } },
    });
    expect(foreignHrefCmd).toEqual({
      method: "stage.drawSlide",
      slide: 1,
      drawId: "d-r49-foreign-href",
      svg: '<svg xmlns="http://www.w3.org/2000/svg" xmlns:a="urn:metadata"><image href="real.png" width="10" height="10"/></svg>',
      assets: { "real.png": { data: validPng, mimeType: "image/png" } },
    });

    // R49 P2-4: Validated XML prolog (comments/PIs containing `<svg>`, XMLDecl) and epilog MUST be
    // stripped after validation so normalized SVG always begins directly with the real `<svg` root element.
    const prologCommentRes = validateSlidePreviewImages(
      '<?xml version="1.0" encoding="UTF-8"?>\n<!-- slide template uses <svg> -->\n<?pi <svg>?>\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><rect width="10" height="10"/></svg>\n<!-- trailing </svg> -->',
      undefined,
    );
    expect(prologCommentRes).toEqual({
      ok: true,
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><rect width="10" height="10"/></svg>',
      assets: undefined,
      totalBytes: 0,
      totalPixels: 0,
    });

    // R50 P2-1: Literal CR/LF/TAB in kept image `href` values MUST be normalized to space per XML 1.0 §3.3.3
    // so manifest, browser DOMParser, and native `svg-slide.js` all resolve the exact same asset key.
    const wsHrefRes = validateSlidePreviewImages(
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><image href="my\r\nhero.png" width="10" height="10"/><image xlink:href="my\thero.png" width="10" height="10"/></svg>',
      { "my hero.png": { data: validPng, mimeType: "image/png" } },
    );
    expect(wsHrefRes.ok).toBe(true);
    if (wsHrefRes.ok) {
      expect(wsHrefRes.svg).toBe(
        '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><image href="my hero.png" width="10" height="10"/><image xlink:href="my hero.png" width="10" height="10"/></svg>',
      );
      expect(wsHrefRes.assets).toEqual({ "my hero.png": { data: validPng, mimeType: "image/png" } });
    }

    // R50 P2-3: Per-slide 32-image-ref limit MUST accumulate across separate `style="..."` attributes,
    // `<style>` blocks, and external `<image>` tags combined (32 passes, 33 rejected as `asset-too-large`).
    const styleRect = `<rect style="background:url(data:image/png;base64,${validPng})" width="1" height="1"/>`;
    expect(
      validateSlidePreviewImages(`<svg xmlns="http://www.w3.org/2000/svg">${styleRect.repeat(32)}</svg>`, undefined).ok,
    ).toBe(true);
    expect(
      validateSlidePreviewImages(`<svg xmlns="http://www.w3.org/2000/svg">${styleRect.repeat(33)}</svg>`, undefined),
    ).toEqual({ ok: false, reason: "asset-too-large" });
    expect(
      validateSlidePreviewImages(
        `<svg xmlns="http://www.w3.org/2000/svg">${'<image href="a.png" width="1" height="1"/>'.repeat(20)}${styleRect.repeat(13)}</svg>`,
        { "a.png": { data: validPng, mimeType: "image/png" } },
      ),
    ).toEqual({ ok: false, reason: "asset-too-large" });

    // R50 P3-1: Stripped foreign metadata nodes MUST NOT consume kept SVG `tagCount`.
    const manyForeign = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:m="urn:metadata">${"<m:meta/>".repeat(1500)}<rect width="10" height="10"/></svg>`;
    const foreignCountRes = validateSvgInlineImages(manyForeign);
    expect(foreignCountRes.ok).toBe(true);
    if (foreignCountRes.ok) {
      expect(foreignCountRes.tagCount).toBe(2);
      expect(foreignCountRes.svg).toBe('<svg xmlns="http://www.w3.org/2000/svg" xmlns:m="urn:metadata"><rect width="10" height="10"/></svg>');
    }

    // R50 P3-2: Exact 1 MiB SVG with trailing whitespace epilog MUST NOT falsely fail byte cap when inserting `xmlns`.
    const epilogHead = '<svg viewBox="0 0 1280 720"><rect width="10" height="10"/></svg>';
    const paddedEpilogSvg = epilogHead + " ".repeat(1024 * 1024 - epilogHead.length);
    const epilogRes = validateSlidePreviewImages(paddedEpilogSvg, undefined);
    expect(epilogRes).toEqual({
      ok: true,
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><rect width="10" height="10"/></svg>',
      assets: undefined,
      totalBytes: 0,
      totalPixels: 0,
    });
  });
});
