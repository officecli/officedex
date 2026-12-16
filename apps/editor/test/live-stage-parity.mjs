import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildOfficeCliEnv } from "../../../packages/harness-tools/src/officecli-env.mjs";
import { createOfficecliGeneration } from "../../../packages/harness-tools/src/officecli-generation.mjs";
import { parseDocStreamBlock, parseLiveFrameEnvelope, parseSheetRegionV2 } from "../../../packages/contracts/src/stream-protocol.ts";
import { missingRealKitArtifacts, withRealKitWriters } from "./real-kit-writer-harness.mjs";

const threshold = Number(process.env.OFFICEDEX_LIVE_STAGE_PARITY_THRESHOLD ?? "0.02");
assert(Number.isFinite(threshold) && threshold > 0 && threshold <= 0.02, "Invalid pixel fraction threshold");
const missing = await missingRealKitArtifacts();
assert.equal(missing.length, 0, `Missing real Kit artifacts: ${missing.join(", ")}`);
const binary = process.env.OFFICEDEX_DEV_OFFICECLI_BINARY;
assert(path.isAbsolute(binary ?? "") && (await stat(binary)).isFile(), "Set OFFICEDEX_DEV_OFFICECLI_BINARY to a local v2 binary");

const root = fileURLToPath(new URL("../../../", import.meta.url));
if (process.argv[2] === "--generate-fixture") {
  const directory = process.argv[3];
  const { spec, suite } = JSON.parse(await readFile(path.join(directory, "input.json"), "utf8"));
  const generated = await generate(spec, suite, directory, true);
  if (suite === "xlsx") await verifyMetricHandoff(generated, spec.sheets[0]);
  await writeFile(path.join(directory, "generated.json"), JSON.stringify(generated));
} else await checkParity();

async function checkParity() {
const output = path.resolve(process.env.OFFICEDEX_LIVE_STAGE_PARITY_OUTPUT || path.join(root, "test-results", `live-stage-parity-${Date.now()}`));
await mkdir(output, { recursive: true });
console.log(`Parity evidence: ${output}`);
const work = await mkdtemp(path.join(tmpdir(), "officedex-live-stage-parity-"));
const cases = ["report.docx", "finance.xlsx", "mixed.docx"];
const results = [];
// Fixed capture geometry: this finance fixture uses A:C, ending at x=414.
// Mask only the unused columns below the ribbon; no populated cell is masked.
const unusedFinanceGrid = { x: 414, y: 155 };

try {
  for (const staged of [false, true]) for (const name of cases) {
    const mode = staged ? "staged" : "monolithic";
    const prefix = `${mode}-${name}`;
    const spec = JSON.parse(await readFile(new URL(`./fixtures/live-stage-parity/${name}.json`, import.meta.url), "utf8"));
    const suite = path.extname(name).slice(1);
    const out = await mkdtemp(path.join(work, "case-"));
    const generated = await generate(spec, suite, out, staged);
    await withRealKitWriters(async open => {
      const live = await open(suite);
      for (const op of generated.frames) {
        const frame = op.kind === "meta" ? { ...op, placeholderText: "Drafting…" } : op;
        try { await live.apply(frame, { follow: false }); }
        catch (cause) { throw new Error(`${prefix}: ${op.blockId ?? op.kind} ${op.block?.type ?? ""}`, { cause }); }
      }
      const sheetSpec = spec.sheets?.[0];
      await checkContent(live, spec, sheetSpec);
      const liveImage = await live.screenshot(path.join(output, `${prefix}-live.png`));
      assert.deepEqual(live.errors(), []);
      await live.close();

      const final = await open(suite, generated.filePath);
      await checkContent(final, spec, sheetSpec);
      const finalImage = await final.screenshot(path.join(output, `${prefix}-final.png`));
      const exclude = sheetSpec ? unusedFinanceGrid : undefined;
      const metrics = await final.compareScreenshots(liveImage, finalImage, exclude);
      assert.deepEqual(final.errors(), []);
      await final.close();
      assert(metrics.inkA > 200 && metrics.inkB > 200, `${name}: missing rendered content`);
      if (exclude) assert(metrics.width === 1280 && metrics.height === 700, `${name}: update and review capture geometry`);
      results.push({ name, mode, ...(exclude && { exclude }), ...metrics });
      console.log(`${prefix}: ${(metrics.fraction * 100).toFixed(3)}% comparable, ${(metrics.rawFraction * 100).toFixed(3)}% full`);
    });
  }
  await writeFile(path.join(output, "report.json"), JSON.stringify({ threshold, results }, null, 2));
  assert(results.every(pair => pair.fraction <= threshold), `Visual parity exceeds ${(threshold * 100).toFixed(2)}%; inspect the PNG pairs.`);
} finally {
  await rm(work, { recursive: true, force: true });
}
}

async function verifyMetricHandoff(generated, sheet) {
  const tokens = generated.frames[0].styleTokens;
  const luminance = hex => [1, 3, 5].reduce((sum, offset, i) => {
    const value = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return sum + [0.2126, 0.7152, 0.0722][i] * (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  }, 0);
  const [low, high] = [tokens.header.fill, tokens.header.color].map(luminance).sort((a, b) => a - b);
  assert((high + 0.05) / (low + 0.05) >= 4.5);
  await withRealKitWriters(async open => {
    const live = await open("xlsx");
    const widths = [];
    for (const frame of generated.frames) {
      await live.apply(frame, { follow: false });
      if (frame.index === 0 && ["header", "rows"].includes(frame.kind)) {
        widths.push(await live.inspect(() => window.fixtureWriter.editor.api.sheet.workbook.getWorksheets()[0].getColumnWidth(0)));
      }
    }
    assert(widths.length === 3 && widths[0] <= widths[1] && widths[1] < widths[2], `Expected widening: ${widths}`);
    const data = await live.inspect(() => window.fixtureWriter.editor.api.sheet.workbook.getWorksheets()[0]
      .getRange({ type: "cells", row: 2, column: 0, rowCount: 3, columnCount: 1 }).getData());
    const header = data[0][0];
    assert.equal(header.background?.toUpperCase(), tokens.header.fill);
    assert.equal(header.bold, true);
    assert.equal(header.color?.toUpperCase(), tokens.header.color);
    assert.equal(header.borderBottom[1], 2);
    assert.equal(data[2][0].background?.toUpperCase(), tokens.zebraFill);
    const read = async editor => {
      const cells = await editor.read(sheet.name, 0, 0, 9, 2);
      assert.deepEqual(cells[2], sheet.columns.map(column => column.label));
      assert.deepEqual(cells[8], [sheet.lateSummary[0].label, sheet.lateSummary[0].value]);
      return cells;
    };
    const before = await read(live);
    await live.close();
    const final = await open("xlsx", generated.filePath);
    assert.deepEqual(await read(final), before);
    await final.close();
  });
}

async function checkContent(editor, spec, sheet) {
  if (sheet) {
    const cells = await editor.read(sheet.name, 0, 0, 4 + sheet.rows.length, sheet.columns.length);
    assert.deepEqual(cells, [
      [sheet.name, "", ""], [spec.subtitle, "", ""], ["", "", ""],
      sheet.columns.map(col => col.label),
      ...sheet.rows.map(([label, amount, percent]) => [
        label, new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(amount),
        `${Number.parseFloat(percent).toFixed(1)}%`,
      ]),
    ]);
  } else {
    const text = await editor.read();
    for (const value of [spec.title, spec.subtitle, ...spec.blocks.flatMap(block =>
      [block.title, block.text, ...block.items ?? [], ...block.columns ?? [], ...block.rows?.flat() ?? []])]) {
      if (value) assert(text.includes(value.replace(/\*\*([^*]+)\*\*|`([^`]+)`/g, "$1$2")), `Word body is missing ${value}`);
    }
    assert(!text.includes("**"), "Unparsed emphasis in Word body");
  }
}

async function generate(spec, documentType, outputDir, staged) {
  const groups = [];
  for (const block of spec.blocks ?? []) {
    if (block.type === "heading" && block.level === 1) groups.push({ heading: block.text, blocks: [] });
    groups.at(-1).blocks.push(block);
  }
  let planned = false;
  const filled = new Set();
  function response(prompt) {
    if (!staged) return spec;
    if (!planned) {
      planned = true;
      const { title, subtitle, theme } = spec;
      if (spec.sheets) return { title, subtitle, theme, sheets: spec.sheets.map(({ rows, lateSummary, ...sheet }) => sheet) };
      return { title, subtitle, theme, sections: groups.map(({ heading }) => ({ heading })) };
    }
    const items = spec.sheets ?? groups;
    const key = spec.sheets ? "name" : "heading";
    const item = items.find(item => prompt.includes(`"${key}":${JSON.stringify(item[key])}`));
    assert(item, "No matching section/sheet in fill request");
    filled.add(item[key]);
    return spec.sheets ? { rows: item.rows, summary: item.lateSummary } : { blocks: item.blocks };
  }
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const raw = JSON.stringify(response(body.messages.at(-1).content));
      if (body.stream) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: raw } }] })}\n\ndata: [DONE]\n\n`);
      } else {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: raw } }] }));
      }
    } catch { res.writeHead(400).end(); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const cliHome = await mkdtemp(path.join(outputDir, "home-"));
    const env = buildOfficeCliEnv({ cliHome, resourcesDir: root, electronBinary: process.env.OFFICEDEX_ELECTRON_BINARY,
      provider: { mode: "byok", provider: "openai", model: "parity-fixture", protocol: "chat",
        baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "loopback-only" } });
    const flag = staged ? "1" : "0";
    const runner = createOfficecliGeneration({ binary, env: { ...env, OFFICECLI_DOCX_STAGED: flag, OFFICECLI_XLSX_STAGED: flag },
      timeoutMs: 60_000 });
    const frames = [];
    const liveAttempt = { taskId: randomUUID(), attemptId: randomUUID() };
    const receive = frame => frames.push(frame);
    const artifact = await runner.generateDocument({ documentType, outputDir, prompt: `Render a document named ${spec.title}` }, {
      liveAttempt, onDocBlock: receive, onSheetRegion: receive,
    });
    const final = new Map();
    if (staged) {
      assert.equal(filled.size, (spec.sheets ?? groups).length, "Staged generation did not fill every section/sheet");
      assert(!frames.some(frame => frame.kind === "reset"), "Staged generation fell back");
    }
    for (const [i, rawFrame] of frames.entries()) {
      const parsed = documentType === "docx" ? parseDocStreamBlock(rawFrame) : parseSheetRegionV2(rawFrame);
      assert(parsed && parseLiveFrameEnvelope(rawFrame) && rawFrame.seq === i + 1, "Invalid OfficeCLI parity frame");
      if (parsed.kind === "reset") final.clear();
      else if (parsed.kind === "block") {
        if (!parsed.partial) final.set(parsed.blockId, parsed);
      } else if (parsed.kind === "meta" || parsed.kind === "workbook_meta") {
        final.set("meta", parsed);
      } else final.set(`frame-${i}`, parsed);
    }
    const meta = final.get("meta");
    if (staged && groups.length) assert.deepEqual(meta.outline, groups.map(group => group.heading));
    assert.equal(meta?.styleTokens?.version, 1, "Expected v2 runtime style tokens");
    assert(final.size > 1, "Expected real body frames");
    return { filePath: artifact.filePath, frames: [meta, ...[...final.values()].filter(op => op !== meta)] };
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}
