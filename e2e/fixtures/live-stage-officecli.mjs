#!/usr/bin/env node
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import XLSX from "xlsx";
import { playLiveStageScenario } from "./live-stage-scenario.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const blankPptx = path.resolve(here, "../../apps/host/assets/blank.pptx");
const sessionId = "live-stage-smoke-session";
const taskId = "99188d9d-5ce9-4b38-a50d-b969079523b1";
const pngBytes = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const pngDigest = createHash("sha256").update(pngBytes).digest("hex");

function makePngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  let c = 0xffffffff;
  for (let i = 0; i < body.length; i++) {
    c ^= body[i];
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE((c ^ 0xffffffff) >>> 0, 0);
  return Buffer.concat([len, body, crc]);
}

/** Builds a valid CRC-32 + zlib 1x1 RGB PNG padded with a benign tEXt chunk to hit a target raw byte size. */
function makePaddedValidPng(targetTextBytes) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const textPayload = Buffer.concat([Buffer.from("Comment\0", "latin1"), Buffer.alloc(targetTextBytes, 0x61)]);
  const idatPayload = deflateSync(Buffer.from([0x00, 0x33, 0x66, 0x99]));
  return Buffer.concat([
    sig,
    makePngChunk("IHDR", ihdr),
    makePngChunk("tEXt", textPayload),
    makePngChunk("IDAT", idatPayload),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function frame(payload) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...payload }));
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
}

function reply(id, result) {
  return frame({ id, result });
}

function event(requestId, type, payload) {
  const envelope = () => ({ taskId: liveAttempt.live_task_id, attemptId: liveAttempt.live_attempt_id,
    seq: ++liveSeq, liveProtocol: 2 });
  if (liveAttempt && type === "task.progress") {
    const key = payload.sheet_region ? "sheet_region" : payload.doc_block ? "doc_block" : undefined;
    if (key) payload = { ...payload, [key]: { ...payload[key], ...envelope() } };
  }
  if (liveAttempt && type === "task.vibe_ops") {
    payload = { ...payload, ops: payload.ops.map(op => ({
      ...op, ...(op.op === "slide.svg" && { revision: op.revision ?? 1 }), ...envelope(),
    })) };
  }
  return frame({
    method: "event",
    params: { session_id: sessionId, request_id: requestId, task_id: taskId, type, payload },
  });
}

let buffer = Buffer.alloc(0);
let cancelRequested = false;
let liveAttempt;
let liveSeq = 0;
const scenarioStop = new AbortController();

process.stdin.on("data", chunk => {
  buffer = Buffer.concat([buffer, chunk]);
  while (true) {
    const boundary = buffer.indexOf("\r\n\r\n");
    if (boundary < 0) return;
    const match = /^Content-Length:\s*(\d+)$/im.exec(buffer.subarray(0, boundary).toString("latin1"));
    if (!match) process.exit(1);
    const length = Number(match[1]);
    if (buffer.length < boundary + 4 + length) return;
    const message = JSON.parse(buffer.subarray(boundary + 4, boundary + 4 + length).toString("utf8"));
    buffer = buffer.subarray(boundary + 4 + length);
    handle(message);
  }
});

function handle(message) {
  const { id, method, params } = message;
  if (method === "capabilities/get") {
    process.stdout.write(reply(id, {
      methods: ["session/open", "task/invoke", "task/cancel", "pptx/analyze-template"],
      live_stream: 2,
      pptx_svg_design: { v1: true, backend: "svg-design", contract: "svg-design/v1" },
      pptx_presentation_runtime: { ssr_bundle_v1: true, vite_free: true },
    }));
    return;
  }
  if (method === "session/open") {
    process.stdout.write(reply(id, { id: sessionId }));
    return;
  }
  if (method === "task/cancel") {
    cancelRequested = true;
    scenarioStop.abort();
    process.stdout.write(reply(id, { accepted: true, task_id: taskId }));
    process.stdout.write(event(id, "task.cancelled", {}));
    return;
  }
  if (method !== "task/invoke") {
    process.stdout.write(frame({ id, error: { code: -32601, message: "unsupported" } }));
    return;
  }

  liveAttempt = params.metadata?.live_task_id && params.metadata?.live_attempt_id ? params.metadata : undefined;
  liveSeq = 0;
  const promptText = String(params?.args?.prompt ?? "");
  const quotaBurst = /\[quota-burst\]/.test(promptText);
  const slide2GateMatch = /\[slide2-gate:([^\]]+)\]/.exec(promptText);
  const slide2GateFile = slide2GateMatch?.[1];
  const gateMatch = /\[gate:([^\]]+)\]/.exec(promptText);
  const gateFile = gateMatch?.[1] || process.env.OFFICEDEX_LIVE_STAGE_GATE_FILE;

  const out = params.args.out;
  const scenarioFile = /\[live-stage-scenario:([^\]]+)\]/.exec(promptText)?.[1];
  if (scenarioFile) {
    process.stdout.write(reply(id, { session_id: sessionId, task_id: taskId, status: "running" }));
    void runScenario(id, scenarioFile, out, params.args.document_type).catch(error => {
      if (scenarioStop.signal.aborted) return;
      process.stderr.write(`Invalid live-stage fixture scenario: ${error.message}\n`);
      process.stdout.write(event(id, "task.failed", { message: "Invalid live-stage fixture scenario" }));
    });
    return;
  }
  if (params.args.document_type === "xlsx") {
    process.stdout.write(reply(id, { session_id: sessionId, task_id: taskId, status: "running" }));
    process.stdout.write(event(id, "task.progress", {
      step: "generate_llm",
      status: "running",
      sheet_region: {
        kind: "workbook_meta",
        title: "Regional Orders",
        subtitle: "Live Kit Sheet Stage Fixture",
        sheetNames: ["Regional totals", "Details"],
        theme: { primaryHex: "#2F5E4E", headerBgHex: "#2F5E4E", headerFgHex: "#FFFFFF", zebraBgHex: "#F5F8F6" },
      },
    }));
    for (const region of [
      {
        kind: "header",
        start: 0,
        title: "Regional totals",
        summary: [{ label: "Total Orders", value: "203" }],
        columns: [
          { label: "Region", width: 18, format: "text", align: "left" },
          { label: "Orders", width: 14, format: "number", align: "right" },
        ],
        rows: [["Region", "Orders"]],
      },
      { kind: "rows", start: 1, rows: [["North", "125"], ["South", "78"]], isTotalsRow: false },
      { kind: "chart", start: 1, title: "Orders by Region", chartType: "column", rows: [["North", "125"], ["South", "78"]] },
    ]) {
      process.stdout.write(event(id, "task.progress", {
        step: "generate_llm", status: "running", sheet_region: { ...region, sheet: "Regional totals", index: 0 },
      }));
    }
    const deadline = Date.now() + 60_000;
    const poll = setInterval(() => {
      if (cancelRequested || Date.now() > deadline) { clearInterval(poll); return; }
      if (gateFile && !existsSync(gateFile)) return;
      clearInterval(poll);
      const outputPath = path.join(out, "PreviewFixture.xlsx");
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
        ["Region", "Orders"], ["North", 125], ["South", 78],
      ]), "Regional totals");
      XLSX.writeFile(workbook, outputPath);
      process.stdout.write(event(id, "task.output", { file_path: outputPath, document_type: "xlsx", document_name: "PreviewFixture.xlsx" }));
      process.stdout.write(event(id, "task.completed", {}));
    }, 100);
    return;
  }
  const assetsDir = path.join(out, ".mop-assets");
  mkdirSync(assetsDir, { recursive: true });
  writeFileSync(path.join(assetsDir, `${pngDigest}.png`), pngBytes);

  let activeAssetName = "hero.png";
  let activeAssetDigest = pngDigest;
  if (quotaBurst) {
    // 2.85 MB raw valid 1x1 PNG (~3.8 MB base64 < 4 MB per-slide cap; 1 pixel).
    // Referencing it 3 times per slide charges ~8.55 MB per slide in Main's store quota,
    // so Slide 1 succeeds (8.55 MB <= 16 MB) and Slide 2 triggers real LIVE_STAGE_QUOTA_EXCEEDED!
    const bigPng = makePaddedValidPng(2_850_000);
    activeAssetDigest = createHash("sha256").update(bigPng).digest("hex");
    activeAssetName = "quota-hero.png";
    writeFileSync(path.join(assetsDir, `${activeAssetDigest}.png`), bigPng);
  }

  const outputPath = path.join(out, "LiveStageSmoke.pptx");
  copyFileSync(blankPptx, outputPath);

  const slide1Svg = quotaBurst
    ? `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">
        <rect x="0" y="0" width="1280" height="720" fill="#0F172A"/>
        <text x="108" y="120" font-family="Arial" font-size="40" font-weight="700" fill="#F8FAFC">Quota Slide 1</text>
        <image x="100" y="200" width="240" height="180" href="${activeAssetName}"/>
        <image x="420" y="200" width="240" height="180" href="${activeAssetName}"/>
        <image x="740" y="200" width="240" height="180" href="${activeAssetName}"/>
      </svg>`
    : `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">
        <rect x="0" y="0" width="1280" height="720" fill="#0F172A"/>
        <rect x="72" y="96" width="520" height="240" rx="16" fill="#1E293B"/>
        <text x="108" y="180" font-family="Arial" font-size="40" font-weight="700" fill="#F8FAFC">Live Native Stage</text>
        <image x="660" y="120" width="420" height="300" href="hero.png"/>
      </svg>`;

  const slide2Svg = quotaBurst
    ? `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">
        <rect x="0" y="0" width="1280" height="720" fill="#111827"/>
        <text x="108" y="120" font-family="Arial" font-size="40" font-weight="700" fill="#E5E7EB">Quota Slide 2 Static</text>
        <image x="100" y="200" width="240" height="180" href="${activeAssetName}"/>
        <image x="420" y="200" width="240" height="180" href="${activeAssetName}"/>
        <image x="740" y="200" width="240" height="180" href="${activeAssetName}"/>
      </svg>`
    : `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720">
        <rect x="0" y="0" width="1280" height="720" fill="#111827"/>
        <rect x="96" y="140" width="600" height="220" rx="12" fill="#1F2937"/>
        <text x="132" y="240" font-family="Arial" font-size="36" font-weight="700" fill="#E5E7EB">Second Native Slide</text>
      </svg>`;

  const emitSlide2 = () => {
    if (cancelRequested) return;
    process.stdout.write(event(id, "task.vibe_ops", {
      ops: [{
        op: "slide.svg",
        slide: 2,
        svg: slide2Svg,
        ...(quotaBurst ? { assets: [{ name: activeAssetName, digest: activeAssetDigest, mimeType: "image/png" }] } : {}),
      }],
    }));
  };

  process.stdout.write(Buffer.concat([
    reply(id, { session_id: sessionId, task_id: taskId, status: "running" }),
    event(id, "task.vibe_ops", { ops: [{ op: "deck.begin", assetsDir }] }),
    event(id, "task.vibe_ops", {
      ops: [{
        op: "slide.svg",
        slide: 1,
        svg: slide1Svg,
        assets: [{ name: activeAssetName, digest: activeAssetDigest, mimeType: "image/png" }],
      }],
    }),
  ]));

  let slide2Emitted = false;
  if (!slide2GateFile) {
    emitSlide2();
    slide2Emitted = true;
  }

  const finish = () => {
    if (cancelRequested) return;
    process.stdout.write(Buffer.concat([
      event(id, "task.output", {
        file_path: outputPath,
        document_type: "pptx",
        document_name: "LiveStageSmoke.pptx",
        warnings: [],
      }),
      event(id, "task.completed", {}),
    ]));
  };

  if (!gateFile && !slide2GateFile) {
    setTimeout(finish, 4000);
    return;
  }
  const deadline = Date.now() + 60_000;
  const poll = setInterval(() => {
    if (cancelRequested) {
      clearInterval(poll);
      return;
    }
    if (!slide2Emitted && slide2GateFile && existsSync(slide2GateFile)) {
      slide2Emitted = true;
      emitSlide2();
    }
    if ((gateFile && existsSync(gateFile)) || Date.now() >= deadline) {
      if (!slide2Emitted) {
        slide2Emitted = true;
        emitSlide2();
      }
      clearInterval(poll);
      finish();
    }
  }, 60);
}

async function runScenario(id, filename, out, suite) {
  if (!path.isAbsolute(filename) || !["pptx", "xlsx", "docx"].includes(suite)) throw new Error("Invalid fixture scenario request");
  const scenario = JSON.parse(readFileSync(filename, "utf8"));
  const artifactName = `LiveStageFixture.${suite}`;
  const signal = scenarioStop.signal;
  const polish = scenario.steps.some(step => step.kind === "vibe_outline" && step.payload?.fixtureProgress === "ppt-stage-polish");
  let finished = 0;
  const progress = (step, status, content, slide_state) =>
    process.stdout.write(event(id, "task.progress", { step, status, content, ...(slide_state && { slide_state }) }));
  await playLiveStageScenario(scenario, {
    signal,
    sleep: ms => sleep(ms, undefined, { signal }),
    emit(type, payload) {
      if (polish && type === "task.vibe_outline") {
        progress("generate", "running", "");
        progress("generate_llm", "running", "Writing the deck's design brief");
      }
      if (polish && type === "task.vibe_ops") {
        for (const op of payload.ops) {
          if (op.op === "slide.svg") {
            progress("generate_llm", "running",
              `Slide ${op.slide}/8 ${op.fallback ? "fell back to a drawer" : "passed lint"} (${++finished}/8 done)`,
              { slide: op.slide, state: "ready" });
          } else if (op.op === "slide.svg.draft" || op.op === "slide.repairing") {
            const state = op.op === "slide.repairing" ? "repairing" : "generating";
            progress("generate_llm", "running", `Slide ${op.slide}/8 ${state}`, { slide: op.slide, state });
          }
        }
        payload = { ...payload, ops: payload.ops.flatMap(op =>
          op.op === "slide.svg" ? [op, { op: "slide.end", slide: op.slide }] : [op]) };
      }
      if (polish && type === "task.output") {
        progress("render", "completed", "");
        progress("assemble", "running", "Compiling SVG pages through the presentation Host");
        progress("assemble", "completed", "SVG pages compiled and exported");
      }
      process.stdout.write(event(id, type, payload));
    },
    output() {
      const outputPath = path.join(out, artifactName);
      if (suite === "xlsx" && scenario.workbookRows) {
        const book = XLSX.utils.book_new();
        if (scenario.firstWorksheet) {
          XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["Wrong sheet"]]), scenario.firstWorksheet);
        }
        XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(scenario.workbookRows), scenario.workbookSheet ?? "Sheet1");
        XLSX.writeFile(book, outputPath);
      } else {
        const source = scenario.artifact ?? path.resolve(here, `../../apps/host/assets/blank.${suite}`);
        if (!path.isAbsolute(source) || path.extname(source) !== `.${suite}`) throw new Error("Artifact must match scenario suite");
        copyFileSync(source, outputPath);
      }
      return { file_path: outputPath, document_type: suite, document_name: artifactName };
    },
    async checkpoint(name) {
      if (name === "fixture-failure") {
        writeFileSync(`${filename}.attempts`, "failure\n", { flag: "a" });
        throw new Error("Scripted live-stage failure");
      }
      const base = `${filename}.${name}`;
      writeFileSync(`${base}.ready`, "");
      const deadline = Date.now() + 60_000;
      while (!existsSync(`${base}.continue`)) {
        if (Date.now() >= deadline) throw new Error(`Checkpoint ${name} was not released`);
        await sleep(25, undefined, { signal });
      }
    },
  });
}
