import { execFile, spawn } from "node:child_process";
import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, isAbsolute, join, relative, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  maxPresentationPreviewSlidePixels,
  maxPresentationPreviewSlides,
  maxPresentationPreviewSvgBytes,
  maxPresentationPreviewWireBytes,
  validateEncodedImage,
  validateSlidePreviewImages,
  validateSvgInlineImages,
} from "../../contracts/src/preview-image-validator.mjs";
import {
  openTaskRootAnchor,
  readConfinedSlideAssets,
  supportsConfinedAssetReader,
} from "./officecli-asset-reader.mjs";

const MAX_HEADER = 4096;
const MAX_REQUEST = 4 * 1024 * 1024;
const MAX_FRAME = 16 * 1024 * 1024;
const MAX_STDOUT = 128 * 1024 * 1024;
const MAX_STDERR = 16 * 1024 * 1024;
const MAX_EARLY_EVENTS = 64;
const MAX_EARLY_PREVIEW_EVENTS = 32;
const MAX_PPTX_SLIDES = 30;
const DEFAULT_TIMEOUT = 15 * 60_000;
const WINDOWS = process.platform === "win32";
const taskEvents = new Set([
  "task.vibe_ops", "task.vibe_outline", "task.progress", "task.output", "task.completed", "task.failed", "task.cancelled",
  "task.question", "task.plan",
]);
const extensions = {
  pptx: [".pptx"],
  img: [".png", ".jpg", ".jpeg", ".webp"],
  gif: [".gif"],
  docx: [".docx"],
  xlsx: [".xlsx"],
};

/** @typedef {{prompt: string, outputDir: string, topic?: string, outputFileName?: string}} GenerationInput */
/** @typedef {{signal?: AbortSignal}} OperationOptions */
/** @typedef {{generationMode?: "fast"|"plan"}} OfficeGenerationMode */
/** @typedef {{taskId: string, type: "task.question"|"task.plan", payload: Record<string, unknown>, outline?: Record<string, unknown>, signal: AbortSignal}} InputRequest */
/** @typedef {{optionId?: string, answer?: string}} InputResponse */
/** @typedef {OperationOptions & {onInput?: (request: InputRequest) => InputResponse | Promise<InputResponse>, onProgress?: (event: Record<string, unknown>) => void, onOutline?: (outline: Record<string, unknown>) => void}} OfficeGenerationOptions */
/** @typedef {{data: string, mimeType: "image/png"|"image/jpeg"|"image/gif"|"image/webp"}} SlideAsset */
/** @typedef {{taskId: string, slideIndex: number, svg: string, assets?: Record<string, SlideAsset>, phase: "ready"}} SlideFrame */
/** @typedef {{taskId: string, filePath: string, documentType: "pptx"|"img"|"gif"|"docx"|"xlsx", documentName: string, warnings: string[]}} GenerationResult */

function record(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function absolutePath(value) {
  return typeof value === "string" && isAbsolute(value) && !value.includes("\0");
}

function simpleFileName(value) {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value, "utf8") <= 255 &&
    value === value.trim() && !value.endsWith(".") && !/[/\\:*?"<>|\x00-\x1f\x7f]/.test(value);
}

function bridgeId(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}

function officeModeArgs(generationMode, onInput) {
  const mode = generationMode === undefined ? "" :
    typeof generationMode === "string" ? generationMode.trim().toLowerCase() : undefined;
  if (mode === "" || mode === "fast") return { mode: "fast" };
  if (mode !== "plan") throw new Error("OfficeCLI generation mode must be fast or plan.");
  if (typeof onInput !== "function") {
    throw new Error("OfficeCLI plan mode requires an interactive review handler. Choose fast mode to generate directly.");
  }
  return { mode: "best", generation_mode: "plan" };
}

function authorizationError(code, fallback) {
  switch (code) {
    case "license_check_failed":
      return new Error("OfficeCLI could not verify access. Check your OfficeCLI account or license.");
    case "license_usage_sync_failed":
      return new Error("OfficeCLI could not confirm usage with the licensing service.");
    case "license_service_unavailable":
      return new Error("OfficeCLI could not reach the licensing service successfully. Check the connection and try again.");
    case "license_response_error":
      return new Error("The licensing service returned an unexpected response to OfficeCLI.");
    case "llm_rate_limited":
      return new Error("The OfficeCLI provider is busy. Try again shortly.");
    case "llm_configuration_missing":
    case "platform_configuration_missing":
    case "configuration_missing":
      return new Error("OfficeCLI needs a configured generation provider. Check your provider settings.");
    default:
      return new Error(fallback);
  }
}

const generationFailureCodes = new Set([
  "execution_failed", "invalid_request", "document_assembly_failed", "file_read_failed", "svg_host_failed",
  "llm_request_failed", "research_failed", "generation_failed", "content_validation", "worker_send_failed",
  "worker_finish_failed", "worker_died", "license_check_failed", "llm_rate_limited",
  "license_usage_sync_failed", "license_service_unavailable", "license_response_error",
  "llm_configuration_missing", "platform_configuration_missing", "configuration_missing",
]);
const generationStages = new Set(["plan", "content", "render", "export", "transport"]);

function generationFailure(payload) {
  const code = payload?.code;
  const stage = generationStages.has(payload?.stage) ? ` during ${payload.stage}` : "";
  const exhausted = (code === "execution_failed" || code === "llm_request_failed") && typeof payload.message === "string" &&
    /(?:hosted|anonymous) credits? (?:are )?exhausted|out of hosted credits|insufficient hosted credits|hosted_credit_exhausted/i.test(payload.message);
  const fallback = `OfficeCLI generation failed${stage}.` + (exhausted ? " Hosted credits exhausted." : "");
  const message = authorizationError(code, fallback).message;
  const status = generationFailureCodes.has(code) &&
    Number.isInteger(payload.http_status) && payload.http_status >= 100 && payload.http_status <= 599
    ? `, HTTP ${payload.http_status}` : "";
  return new Error(generationFailureCodes.has(code) ? `${message} (${code}${status})` : message);
}

function spawnOfficecli(binary, args, options) {
  if (WINDOWS && /\.(?:mjs|cjs|js)$/i.test(binary)) {
    // In a desktop Host execPath can be Electron rather than standalone Node.
    const env = process.versions.electron ? { ...options.env, ELECTRON_RUN_AS_NODE: "1" } : options.env;
    return spawn(process.execPath, [binary, ...args], { ...options, env });
  }
  return spawn(binary, args, options);
}

function startFailure(error) {
  const code = /^E[A-Z0-9_]{1,30}$/.test(error?.code) ? ` (${error.code})` : "";
  return new Error(`Could not start OfficeCLI${code}. Check the installed binary.`);
}

function templateFailure(payload, stage) {
  switch (payload?.code) {
    case "content_validation": {
      const message = typeof payload.message === "string" ? payload.message.slice(0, 1024) : "";
      const count = /\brequested exactly ([1-9]\d{0,2}) slides, exported (\d{1,3})\b/.exec(message);
      return count
        ? `OfficeCLI template generation produced ${Number(count[2])} slides, but the request specified ${Number(count[1])}.`
        : "OfficeCLI template generation produced a deck that did not meet the requested content requirements.";
    }
    case "llm_request_failed":
      return `The OfficeCLI provider could not complete ${stage ?? "template generation"}.`;
    default:
      return stage ? `OfficeCLI template generation failed during ${stage}.` : "OfficeCLI template generation failed.";
  }
}

const templateStages = new Map([
  ["Planning outline against template page types", "template outline planning"],
  ["Filling cloned template slots", "template text generation"],
  ["Writing text into cloned template pages", "template export"],
  ["Exported filled template PPTX", "template output validation"],
]);

function encodeRequest(id, method, params) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }), "utf8");
  if (body.length > MAX_REQUEST) throw new Error("OfficeCLI request exceeds the size limit.");
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]);
}

const MAX_OVERSIZED_JSON_DEPTH = 128;

/**
 * Strict, bounded-memory RFC 8259 streaming JSON validator & envelope extractor
 * for oversized (>16 MiB) frames. Matches `JSON.parse` grammar across arbitrary
 * chunk splits, whitespace, and key orderings using at most `MAX_OVERSIZED_JSON_DEPTH`
 * stack frames (O(1) memory), while rejecting duplicate envelope keys (`jsonrpc`,
 * `method`, `params`, `params.type`), mismatched `{}`/`[]` brackets, and any
 * non-`task.vibe_ops` control frame.
 */
function createOversizedPreviewEnvelopeParser() {
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  let phase = "before-root"; // "before-root" | "in-root" | "after-root"
  const stack = [];
  let inString = false;
  let escape = false;
  let unicodeDigits = 0;
  let unicodeAcc = 0;
  let literalTarget = "";
  let literalPos = 0;
  // Number FSM: "" | "sign" | "zero" | "int" | "dot" | "frac" | "exp-sign" | "exp-first" | "exp"
  let numState = "";
  let captureKind = "none"; // "none" | "key" | "jsonrpc" | "method" | "type"
  let captureBuf = "";
  let captureOverflow = false;
  let jsonrpc;
  let method;
  let eventType;
  let seenJsonrpc = false;
  let seenMethod = false;
  let seenParams = false;
  let seenType = false;

  function appendCaptured(ch) {
    if (captureKind === "none" || captureKind === "nested-key" || captureOverflow) return;
    if (captureBuf.length < 64) captureBuf += ch;
    else captureOverflow = true;
  }

  function fail() {
    throw new Error("Invalid or oversized OfficeCLI frame.");
  }

  function completeValue() {
    if (stack.length === 0) {
      phase = "after-root";
      return;
    }
    stack[stack.length - 1].expect = "comma-or-end";
  }

  function finishNumber() {
    if (numState !== "zero" && numState !== "int" && numState !== "frac" && numState !== "exp") {
      fail();
    }
    numState = "";
    completeValue();
  }

  function feedText(text) {
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];

      if (inString) {
        if (unicodeDigits > 0) {
          const hex = parseInt(ch, 16);
          if (Number.isNaN(hex)) fail();
          unicodeAcc = (unicodeAcc << 4) | hex;
          unicodeDigits -= 1;
          if (unicodeDigits === 0) appendCaptured(String.fromCharCode(unicodeAcc));
          continue;
        }
        if (escape) {
          escape = false;
          switch (ch) {
            case '"': appendCaptured('"'); break;
            case "\\": appendCaptured("\\"); break;
            case "/": appendCaptured("/"); break;
            case "b": appendCaptured("\b"); break;
            case "f": appendCaptured("\f"); break;
            case "n": appendCaptured("\n"); break;
            case "r": appendCaptured("\r"); break;
            case "t": appendCaptured("\t"); break;
            case "u": unicodeDigits = 4; unicodeAcc = 0; break;
            default: fail();
          }
          continue;
        }
        if (ch === "\\") {
          escape = true;
          continue;
        }
        if (ch === '"') {
          inString = false;
          const top = stack[stack.length - 1];
          const val = captureOverflow ? undefined : captureBuf;
          if (captureKind === "key") {
            top.currentKey = val ?? "";
            if (stack.length === 1) {
              if (top.currentKey === "result" || top.currentKey === "error") fail();
              if (top.currentKey === "jsonrpc") {
                if (seenJsonrpc) fail();
                seenJsonrpc = true;
              } else if (top.currentKey === "method") {
                if (seenMethod) fail();
                seenMethod = true;
              } else if (top.currentKey === "params") {
                if (seenParams) fail();
                seenParams = true;
              }
            } else if (stack.length === 2 && top.isParams && top.currentKey === "type") {
              if (seenType) fail();
              seenType = true;
            }
            top.expect = "colon";
          } else if (captureKind === "nested-key") {
            top.expect = "colon";
          } else if (captureKind === "jsonrpc") {
            jsonrpc = val;
            if (jsonrpc !== "2.0") fail();
            completeValue();
          } else if (captureKind === "method") {
            method = val;
            if (method !== "event") fail();
            completeValue();
          } else if (captureKind === "type") {
            eventType = val;
            if (eventType !== "task.vibe_ops") fail();
            completeValue();
          } else {
            completeValue();
          }
          captureKind = "none";
          captureBuf = "";
          captureOverflow = false;
          continue;
        }
        if (ch.charCodeAt(0) < 0x20) fail();
        appendCaptured(ch);
        continue;
      }

      if (literalTarget) {
        if (ch !== literalTarget[literalPos]) fail();
        literalPos += 1;
        if (literalPos === literalTarget.length) {
          literalTarget = "";
          literalPos = 0;
          completeValue();
        }
        continue;
      }

      if (numState) {
        if (ch >= "0" && ch <= "9") {
          if (numState === "sign") numState = ch === "0" ? "zero" : "int";
          else if (numState === "zero") fail();
          else if (numState === "dot") numState = "frac";
          else if (numState === "exp-sign" || numState === "exp-first") numState = "exp";
          continue;
        }
        if (ch === "." && (numState === "zero" || numState === "int")) {
          numState = "dot";
          continue;
        }
        if ((ch === "e" || ch === "E") && (numState === "zero" || numState === "int" || numState === "frac")) {
          numState = "exp-sign";
          continue;
        }
        if ((ch === "+" || ch === "-") && numState === "exp-sign") {
          numState = "exp-first";
          continue;
        }
        finishNumber();
        // Fall through to process the delimiter character `ch`.
      }

      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") continue;

      if (phase === "before-root") {
        if (ch !== "{") fail();
        phase = "in-root";
        stack.push({ kind: "{", isParams: false, expect: "key-or-end", currentKey: "" });
        continue;
      }

      if (phase === "after-root") fail();

      const top = stack[stack.length - 1];
      if (top.kind === "{") {
        if (top.expect === "key-or-end") {
          if (ch === "}") {
            stack.pop();
            completeValue();
            continue;
          }
          if (ch === '"') {
            inString = true;
            captureKind = stack.length <= 2 ? "key" : "nested-key";
            captureBuf = "";
            captureOverflow = false;
            continue;
          }
          fail();
        }
        if (top.expect === "key") {
          if (ch === '"') {
            inString = true;
            captureKind = stack.length <= 2 ? "key" : "nested-key";
            captureBuf = "";
            captureOverflow = false;
            continue;
          }
          fail();
        }
        if (top.expect === "colon") {
          if (ch !== ":") fail();
          top.expect = "value";
          continue;
        }
        if (top.expect === "comma-or-end") {
          if (ch === ",") {
            top.expect = "key";
            continue;
          }
          if (ch === "}") {
            stack.pop();
            completeValue();
            continue;
          }
          fail();
        }
      } else {
        // top.kind === "["
        if (top.expect === "value-or-end") {
          if (ch === "]") {
            stack.pop();
            completeValue();
            continue;
          }
          // Fall through to parse value.
        } else if (top.expect === "comma-or-end") {
          if (ch === ",") {
            top.expect = "value";
            continue;
          }
          if (ch === "]") {
            stack.pop();
            completeValue();
            continue;
          }
          fail();
        }
      }

      // Expecting a JSON value (for object property or array element)
      const isObjVal = top.kind === "{";
      const key = isObjVal ? top.currentKey : "";
      const isRootEnvelopeKey = isObjVal && stack.length === 1 && (key === "jsonrpc" || key === "method");
      const isParamsKey = isObjVal && stack.length === 1 && key === "params";
      const isEventTypeKey = isObjVal && stack.length === 2 && top.isParams && key === "type";

      if (ch === '"') {
        if (isParamsKey) fail();
        inString = true;
        captureBuf = "";
        captureOverflow = false;
        captureKind = isRootEnvelopeKey ? key : isEventTypeKey ? "type" : "none";
        continue;
      }
      if (ch === "{") {
        if (isRootEnvelopeKey || isEventTypeKey) fail();
        if (stack.length >= MAX_OVERSIZED_JSON_DEPTH) fail();
        stack.push({ kind: "{", isParams: isParamsKey, expect: "key-or-end", currentKey: "" });
        continue;
      }
      if (ch === "[") {
        if (isRootEnvelopeKey || isParamsKey || isEventTypeKey) fail();
        if (stack.length >= MAX_OVERSIZED_JSON_DEPTH) fail();
        stack.push({ kind: "[", isParams: false, expect: "value-or-end", currentKey: "" });
        continue;
      }
      if (isRootEnvelopeKey || isParamsKey || isEventTypeKey) fail();
      if (ch === "t") { literalTarget = "true"; literalPos = 1; continue; }
      if (ch === "f") { literalTarget = "false"; literalPos = 1; continue; }
      if (ch === "n") { literalTarget = "null"; literalPos = 1; continue; }
      if (ch === "-") { numState = "sign"; continue; }
      if (ch === "0") { numState = "zero"; continue; }
      if (ch >= "1" && ch <= "9") { numState = "int"; continue; }
      fail();
    }
  }

  return {
    push(bufferSlice) {
      let text;
      try { text = utf8.decode(bufferSlice, { stream: true }); }
      catch { fail(); }
      feedText(text);
    },
    finish() {
      let tail;
      try { tail = utf8.decode(); }
      catch { fail(); }
      if (tail) feedText(tail);
      if (numState) finishNumber();
      if (
        inString ||
        escape ||
        unicodeDigits !== 0 ||
        literalTarget !== "" ||
        phase !== "after-root" ||
        stack.length !== 0 ||
        jsonrpc !== "2.0" ||
        method !== "event" ||
        !seenParams ||
        eventType !== "task.vibe_ops"
      ) {
        fail();
      }
    },
  };
}

function frameReader(onMessage, { canSkipOversizedPreview, onOversizedPreview } = {}) {
  const header = Buffer.alloc(MAX_HEADER);
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  let headerLength = 0;
  let body;
  let written = 0;
  let skip;
  return chunk => {
    let offset = 0;
    while (offset < chunk.length) {
      if (!body && !skip) {
        header[headerLength++] = chunk[offset++];
        if (headerLength >= 4 && header.readUInt32BE(headerLength - 4) === 0x0d0a0d0a) {
          const lines = header.toString("latin1", 0, headerLength - 4).split("\r\n");
          const sizes = lines.filter(line => /^content-length:/i.test(line));
          const length = sizes.length === 1 && Number(/^content-length:[ \t]*(\d+)[ \t]*$/i.exec(sizes[0])?.[1]);
          if (!Number.isSafeInteger(length) || length < 1) {
            throw new Error("Invalid or oversized OfficeCLI frame.");
          }
          if (length > MAX_FRAME) {
            if (length > MAX_STDOUT || !canSkipOversizedPreview?.(length)) {
              throw new Error("Invalid or oversized OfficeCLI frame.");
            }
            // Stream-skip oversized advisory `task.vibe_ops` frames with O(1) memory using a
            // layout-independent JSON envelope parser so oversized control frames still fail.
            skip = {
              length,
              remaining: length,
              parser: createOversizedPreviewEnvelopeParser(),
            };
            headerLength = 0;
            continue;
          }
          body = Buffer.allocUnsafe(length);
          headerLength = 0;
        } else if (headerLength === MAX_HEADER) {
          throw new Error("OfficeCLI frame header exceeds the size limit.");
        }
        continue;
      }
      if (skip) {
        const end = Math.min(chunk.length, offset + skip.remaining);
        skip.parser.push(chunk.subarray(offset, end));
        skip.remaining -= end - offset;
        offset = end;
        if (skip.remaining !== 0) continue;
        const skippedLength = skip.length;
        const parser = skip.parser;
        skip = undefined;
        parser.finish();
        onOversizedPreview?.(skippedLength);
        continue;
      }
      const end = Math.min(chunk.length, offset + body.length - written);
      written += chunk.copy(body, written, offset, end);
      offset = end;
      if (written !== body.length) continue;
      let message;
      try { message = JSON.parse(utf8.decode(body)); }
      catch { throw new Error("Invalid OfficeCLI message."); }
      const size = body.length;
      body = undefined;
      written = 0;
      onMessage(message, size);
    }
  };
}

function killGroup(child) {
  if (!child.pid) return;
  try { process.kill(-child.pid, "SIGKILL"); }
  catch (error) { if (error.code !== "ESRCH") child.kill("SIGKILL"); }
}

async function stopChild(child) {
  if (child.pid && child.exitCode === null && child.signalCode === null) {
    const taskkill = join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
    await new Promise(resolve => {
      execFile(taskkill, ["/PID", String(child.pid), "/T", "/F"],
        { timeout: 5000, maxBuffer: 32 * 1024, windowsHide: true }, () => resolve(undefined));
    });
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}

const ANCHOR_INIT_TIMEOUT_MS = 1_000;

async function acquireTaskRootAnchor(
  outDir,
  { signal, timeoutMs, resolveRoot = realpath, openAnchor = openTaskRootAnchor },
) {
  signal?.throwIfAborted();
  let settled = false;
  let timer;
  let onAbort;
  const work = (async () => {
    const canonicalRoot = await resolveRoot(outDir);
    if (settled || signal?.aborted) return undefined;
    const anchor = await openAnchor(canonicalRoot);
    if (settled || signal?.aborted) {
      await anchor?.close?.().catch(() => {});
      return undefined;
    }
    return anchor;
  })();
  work.catch(() => {});
  try {
    return await new Promise((resolveAnchor, rejectAnchor) => {
      timer = setTimeout(() => {
        settled = true;
        resolveAnchor(undefined);
      }, timeoutMs);
      if (signal) {
        onAbort = () => {
          settled = true;
          rejectAnchor(new DOMException("OfficeCLI operation was cancelled.", "AbortError"));
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      work.then(
        anchor => {
          if (settled || signal?.aborted) {
            if (anchor) void anchor.close?.().catch(() => {});
            return;
          }
          settled = true;
          resolveAnchor(anchor);
        },
        () => {
          if (settled) return;
          settled = true;
          resolveAnchor(undefined);
        },
      );
    });
  } finally {
    clearTimeout(timer);
    if (onAbort && signal) signal.removeEventListener("abort", onAbort);
  }
}

async function openBridge(
  { binary, env, cwd, timeoutMs, onCapabilities, requireViteFreePresentation },
  operation,
  {
    signal,
    liveAttempt,
    onSlide,
    onSheetRegion,
    onDocBlock,
    onInput,
    onProgress,
    onOutline,
    readAssets = readConfinedSlideAssets,
    openAnchor = openTaskRootAnchor,
    resolveAnchorRoot = realpath,
    anchorInitTimeoutMs = ANCHOR_INIT_TIMEOUT_MS,
  },
) {
  signal?.throwIfAborted();
  // Only acquire the optional preview asset root anchor when live previews are subscribed (`onSlide`),
  // and bound the acquisition with an independent deadline + AbortSignal so slow/stalled filesystems
  // degrade previews gracefully without blocking PPTX generation or cancellation.
  let taskRootAnchor;
  if (onSlide && operation.args?.document_type === "pptx" && absolutePath(operation.args?.out) && supportsConfinedAssetReader()) {
    const boundedInitTimeout = Math.max(1, Math.min(anchorInitTimeoutMs, timeoutMs));
    taskRootAnchor = await acquireTaskRootAnchor(operation.args.out, {
      signal,
      timeoutMs: boundedInitTimeout,
      resolveRoot: resolveAnchorRoot,
      openAnchor,
    });
  }
  if (signal?.aborted) {
    await taskRootAnchor?.close().catch(() => {});
    signal.throwIfAborted();
  }
  const interactive = operation.args?.generation_mode === "plan";
  const inputController = interactive ? new AbortController() : undefined;
  const seenInputIds = new Set();
  let awaitingInput = false;
  let child;
  try {
    child = spawnOfficecli(binary, ["agent-bridge"], {
      env, cwd, detached: !WINDOWS, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (error) {
    await taskRootAnchor?.close().catch(() => {});
    throw startFailure(error);
  }
  const closed = new Promise(resolve => child.once("close", resolve));
  let groupStopped = false;
  function stopGroup() {
    if (groupStopped) return;
    groupStopped = true;
    killGroup(child);
  }
  let nextId = 0;
  const pending = new Map();
  let sessionId;
  let invokeId;
  let taskId;
  let terminal = false;
  let output;
  let outline;
  let templateStage;
  const templateBound = Boolean(operation.args?.template_asset_dir);
  let settled = false;
  let controlStdoutBytes = 0;
  let previewStdoutBytes = 0;
  let draftStdoutBytes = 0;
  let progressStdoutBytes = 0;
  let stderrBytes = 0;
  let earlyBytes = 0;
  let earlyPreviewBytes = 0;
  const earlyEvents = [];
  const earlyPreviewEvents = [];
  const lastSlideRevision = new Map();
  let discardedDrafts = 0;
  let completedResult = null;
  const drainAbort = new AbortController();
  const assetReadAbort = new AbortController();
  if (signal?.aborted) assetReadAbort.abort();
  let resolve;
  let reject;
  const outcome = new Promise((ok, fail) => { resolve = ok; reject = fail; });

  function finish(error, value, { callerAbort = false } = {}) {
    if (settled) return;
    // Once a valid task.completed with task.output has locked terminal success,
    // never let bridge events (including late task.cancelled), child EOF, stdio
    // errors, timers, or preview failures turn it into a failure. Only an explicit
    // caller AbortSignal may cancel during the bounded post-completion drain.
    if (completedResult && error && !callerAbort) {
      return;
    }
    settled = true;
    drainAbort.abort();
    assetReadAbort.abort();
    if (error) reject(error);
    else resolve(value);
  }

  function send(method, params, receive) {
    const id = `officecli-${++nextId}`;
    const frame = encodeRequest(id, method, params);
    pending.set(id, { method, receive });
    child.stdin.write(frame);
    return id;
  }

  async function respondToInput({ type, payload }) {
    const inputId = payload?.id;
    if (!record(payload) || !bridgeId(inputId)) throw new Error("Invalid OfficeCLI review request.");
    if (seenInputIds.has(inputId)) return;
    if (awaitingInput) throw new Error("OfficeCLI requested multiple reviews at once.");
    seenInputIds.add(inputId);
    awaitingInput = true;
    let response;
    try {
      response = await onInput({
        taskId, type, payload, signal: inputController.signal,
        ...(payload.kind === "pptx_outline_gate" && outline && { outline }),
      });
    } catch {
      throw new Error("Could not collect a response to the OfficeCLI review.");
    }
    if (settled) return;
    if (!record(response) || [response.optionId, response.answer].some(value =>
      value !== undefined && (typeof value !== "string" || value.includes("\0")))) {
      throw new Error("Invalid OfficeCLI review response.");
    }
    const optionId = response.optionId?.trim();
    const answer = response.answer?.trim();
    if (!optionId && !answer) throw new Error("OfficeCLI review requires a response.");
    awaitingInput = false;
    send("task/respond", {
      task_id: taskId, question_id: inputId, option_id: optionId || undefined, answer: answer || undefined,
    }, result => {
      if (result.accepted !== true || result.task_id !== taskId) {
        throw new Error("OfficeCLI did not accept the review response.");
      }
    });
  }

  let assetsDir = "";
  let totalSlides;
  let slideDelivery = Promise.resolve();
  let slideDeliveryPending = 0;
  let taskAssetBytes = 0;

  const assetExtsByMime = {
    "image/png": [".png"],
    "image/jpeg": [".jpg", ".jpeg"],
    "image/gif": [".gif"],
    "image/webp": [".webp"],
  };
  const fallbackAssetExts = [".png", ".jpg", ".jpeg", ".webp", ".gif"];
  const maxSlideAssetBytes = 3 * 1024 * 1024;
  const maxTaskAssetBytes = 12 * 1024 * 1024;
  const maxAssetsPerSlide = 16;
  const assetReadDeadlineMs = 1_500;
  const completedDrainBudgetMs = 200;
  const validAssetName = /^[^\x00-\x1f\x7f/\\]{1,256}$/;

  function extractRelativeSegments(taskRoot, canonicalRoot, candidateDir) {
    if (!absolutePath(candidateDir)) return undefined;
    for (const base of [canonicalRoot, taskRoot]) {
      if (!absolutePath(base)) continue;
      const rel = relative(base, candidateDir);
      if (!rel || rel.startsWith("..") || isAbsolute(rel)) continue;
      const segments = rel.split(sep);
      if (
        segments.length > 0 &&
        segments.length <= 16 &&
        segments.every(
          seg => seg.length > 0 && seg !== "." && seg !== ".." && !seg.includes("\0") && !seg.includes("/") && !seg.includes("\\"),
        )
      ) {
        return segments;
      }
    }
    return undefined;
  }

  async function readSlideAssets(candidateDir, entries, svg) {
    if (!candidateDir || !Array.isArray(entries) || !entries.length) return undefined;
    const anchor = taskRootAnchor;
    if (!anchor) return undefined;
    const relSegments = extractRelativeSegments(operation.args?.out, anchor.rootPath, candidateDir);
    if (!relSegments) return undefined;
    const remainingTaskBytes = liveAttempt ? maxSlideAssetBytes : Math.max(0, maxTaskAssetBytes - taskAssetBytes);
    // Keep reading with maxSlideBytes === 0 when the byte budget is exhausted so 0-byte
    // SHA-256-matched files are still detected as confirmed-corrupt `invalid-assets`.
    const maxSlideBytes = Math.min(maxSlideAssetBytes, remainingTaskBytes);

    const items = [];
    for (const entry of entries) {
      if (items.length >= maxAssetsPerSlide) break;
      if (
        !record(entry) || typeof entry.name !== "string" || !validAssetName.test(entry.name) ||
        entry.name === "." || entry.name === ".." || entry.name === "__proto__" ||
        entry.name === "constructor" || entry.name === "prototype"
      ) continue;
      if (typeof entry.digest !== "string" || !/^[a-f0-9]{64}$/i.test(entry.digest)) continue;
      const digest = entry.digest.toLowerCase();
      const mime = typeof entry.mimeType === "string" ? entry.mimeType.toLowerCase()
        : typeof entry.contentType === "string" ? entry.contentType.toLowerCase() : "";
      const exts = [...new Set([...(assetExtsByMime[mime] ?? []), ...fallbackAssetExts])];
      items.push({ name: entry.name, digest, exts });
    }
    if (!items.length) return undefined;

    const rawAssets = await readAssets({
      anchor,
      relSegments,
      items,
      maxSlideBytes,
      maxAssets: maxAssetsPerSlide,
      timeoutMs: assetReadDeadlineMs,
      signal: assetReadAbort.signal,
    });
    if (!rawAssets) return undefined;

    const assets = Object.create(null);
    let slideBytes = 0;
    let totalPixels = 0;
    let count = 0;
    for (const item of items) {
      if (count >= maxAssetsPerSlide) break;
      const raw = Object.hasOwn(rawAssets, item.name) ? rawAssets[item.name] : undefined;
      if (!raw || typeof raw.data !== "string" || typeof raw.byteLength !== "number" || raw.byteLength < 0) continue;
      if (!liveAttempt && raw.byteLength > 0 && taskAssetBytes + slideBytes + raw.byteLength > maxTaskAssetBytes) continue;
      const checked = raw.byteLength > 0 ? validateEncodedImage(raw.data) : { ok: false, reason: "invalid-assets" };
      if (!checked.ok) {
        return { reason: checked.reason === "asset-too-large" ? "svg-too-large" : "invalid-assets" };
      }
      if (totalPixels + checked.effectivePixels > maxPresentationPreviewSlidePixels) {
        return { reason: "svg-too-large" };
      }
      assets[item.name] = { data: raw.data, mimeType: checked.mimeType };
      slideBytes += raw.byteLength;
      totalPixels += checked.effectivePixels;
      count += 1;
    }
    if (count > 0) {
      const candidateAssets = { ...assets };
      // Run the exact Host admission validation (combined SVG inline + external pixel/byte limits
      // and wire size cap) BEFORE committing `taskAssetBytes`, so a slide that Host will reject
      // NEVER consumes task asset budget from subsequent valid slides!
      const combined = validateSlidePreviewImages(svg, candidateAssets);
      if (!combined.ok) {
        return { reason: combined.reason === "asset-too-large" ? "svg-too-large" : "invalid-assets" };
      }
      const approxWireBytes = Buffer.byteLength(JSON.stringify({ svg: combined.svg, assets: candidateAssets })) + 512;
      if (approxWireBytes > maxPresentationPreviewWireBytes) {
        return { reason: "svg-too-large" };
      }
      if (!liveAttempt) taskAssetBytes += slideBytes;
      return { assets: candidateAssets, svg: combined.svg };
    }
    return undefined;
  }

  function deliverSlide(frame) {
    if (settled || signal?.aborted) return;
    // Live slide previews are advisory; synchronous throws AND async rejections must never abort PPTX generation.
    try {
      const maybePromise = onSlide(totalSlides ? { ...frame, totalSlides } : frame);
      if (maybePromise && typeof maybePromise.then === "function") {
        void Promise.resolve(maybePromise).catch(() => {});
      }
    } catch {}
  }

  function emitSlides(payload) {
    if (!onSlide || operation.args.document_type !== "pptx") return;
    if (!Array.isArray(payload?.ops)) return;
    for (const op of payload.ops) {
      if (!op || typeof op !== "object") continue;
      if (op.op === "deck.begin") {
        assetsDir = absolutePath(op.assetsDir) ? op.assetsDir : "";
        totalSlides = Number.isSafeInteger(op.slides) && op.slides > 0 && op.slides <= maxPresentationPreviewSlides
          ? op.slides : undefined;
        continue;
      }
      const draft = op.op === "slide.svg.draft";
      const repairing = op.op === "slide.repairing";
      if (op.op !== "slide.svg" && !draft && !repairing) continue;
      const versioned = op.liveProtocol === 2 && liveAttempt && op.taskId === liveAttempt.taskId &&
        op.attemptId === liveAttempt.attemptId && Number.isSafeInteger(op.seq) && op.seq > 0;
      if (
        !Number.isSafeInteger(op.slide) ||
        op.slide < 1 ||
        op.slide > maxPresentationPreviewSlides ||
        ((draft || repairing) && (!versioned || op.slide > (totalSlides ?? maxPresentationPreviewSlides) ||
          !Number.isSafeInteger(op.round) || op.round < (repairing ? 1 : 0) || op.round > 4)) ||
        (!repairing && (typeof op.svg !== "string" || !op.svg.trim()))
      ) {
        // Advisory preview frames (including out-of-range slide numbers) must never abort PPTX
        // generation or poison the page's revision for subsequent valid slides.
        if (draft) discardedDrafts++;
        continue;
      }
      const slideIndex = op.slide - 1;
      if (draft || repairing) {
        if (lastSlideRevision.has(op.slide)) continue;
        const identity = { taskId, slideIndex, seq: op.seq, liveProtocol: 2, round: op.round };
        if (repairing) {
          deliverSlide({ ...identity, phase: "repairing" });
        } else {
          const check = Buffer.byteLength(op.svg) <= maxPresentationPreviewSvgBytes && validateSvgInlineImages(op.svg);
          if (!check?.ok || Buffer.byteLength(check.svg) > maxPresentationPreviewSvgBytes ||
              Buffer.byteLength(JSON.stringify(check.svg)) + 512 > maxPresentationPreviewWireBytes) {
            discardedDrafts++;
            continue;
          }
          deliverSlide({ ...identity, phase: "draft", svg: check.svg });
        }
        continue;
      }
      const revision = op.revision ?? 1;
      if (!Number.isSafeInteger(revision) || revision <= (lastSlideRevision.get(op.slide) ?? 0)) continue;
      if ((liveAttempt || op.liveProtocol !== undefined) && !versioned) continue;
      lastSlideRevision.set(op.slide, revision);
      const identity = { taskId, slideIndex, ...(versioned && { seq: op.seq, revision, liveProtocol: 2 }) };
      const rawSvg = op.svg;
      // Pre-check Host SVG byte limit and inline image validity BEFORE reading disk assets or
      // spending `taskAssetBytes`, so rejected slides never starve subsequent slides!
      let preRejectReason;
      let svg = rawSvg;
      let referencedAssets;
      if (Buffer.byteLength(rawSvg) > maxPresentationPreviewSvgBytes) {
        preRejectReason = "svg-too-large";
      } else {
        const inlineCheck = validateSvgInlineImages(rawSvg);
        if (!inlineCheck.ok) {
          preRejectReason = inlineCheck.reason === "asset-too-large" ? "svg-too-large" : "invalid-assets";
        } else if (Buffer.byteLength(inlineCheck.svg) > maxPresentationPreviewSvgBytes) {
          preRejectReason = "svg-too-large";
        } else {
          svg = inlineCheck.svg;
          referencedAssets = new Set(inlineCheck.referencedAssetNames);
        }
      }
      if (preRejectReason) {
        if (slideDeliveryPending === 0) {
          deliverSlide({ ...identity, reason: preRejectReason, phase: "ready" });
          if (settled) return;
        } else {
          slideDeliveryPending += 1;
          slideDelivery = slideDelivery.then(() => {
            if (settled || signal?.aborted) return;
            deliverSlide({ ...identity, reason: preRejectReason, phase: "ready" });
          }).catch(() => {}).finally(() => {
            slideDeliveryPending -= 1;
          });
        }
        continue;
      }
      // Only read, validate, and charge manifest assets that are still referenced by the normalized SVG
      // so stripped inert/foreign `<image>` elements can never consume budget or fail the slide.
      const filteredOpAssets = Array.isArray(op.assets) && referencedAssets
        ? op.assets.filter(entry => record(entry) && typeof entry.name === "string" && referencedAssets.has(entry.name))
        : undefined;
      const hasAssets = Boolean(assetsDir && filteredOpAssets && filteredOpAssets.length > 0);
      if (!hasAssets && slideDeliveryPending === 0) {
        deliverSlide({ ...identity, svg, phase: "ready" });
        if (settled) return;
        continue;
      }
      const candidateDir = assetsDir;
      const opAssets = filteredOpAssets;
      slideDeliveryPending += 1;
      slideDelivery = slideDelivery.then(async () => {
        if (settled || signal?.aborted) return;
        let readResult;
        if (hasAssets && !assetReadAbort.signal.aborted) {
          try { readResult = await readSlideAssets(candidateDir, opAssets, svg); }
          catch { readResult = undefined; }
        }
        if (settled || signal?.aborted) return;
        if (readResult?.reason) {
          deliverSlide({ ...identity, reason: readResult.reason, phase: "ready" });
          return;
        }
        const assets = readResult?.assets;
        deliverSlide({ ...identity, svg, ...(assets && { assets }), phase: "ready" });
      }).catch(() => {
        // Preview pipeline errors must never affect generation completion.
      }).finally(() => {
        slideDeliveryPending -= 1;
      });
    }
  }

  function handleTaskEvent(event) {
    if (settled || completedResult || event.task_id !== taskId) return;
    switch (event.type) {
      case "task.vibe_ops":
        try { emitSlides(event.payload); } catch {}
        break;
      case "task.vibe_outline":
        if (operation.args.document_type === "pptx" && record(event.payload?.outline)) {
          if (interactive) outline = event.payload.outline;
          if (onOutline) {
            try { onOutline(event.payload.outline); } catch {}
          }
        }
        break;
      case "task.output":
        if (output || !record(event.payload)) throw new Error("Invalid OfficeCLI output event.");
        output = event.payload;
        break;
      case "task.progress": {
        if (operation.args.document_type === "xlsx" && record(event.payload?.sheet_region)) {
          try { onSheetRegion?.(event.payload.sheet_region); } catch {}
          break;
        }
        if (operation.args.document_type === "docx" && record(event.payload?.doc_block)) {
          try { onDocBlock?.(event.payload.doc_block); } catch {}
          break;
        }
        const stage = templateStages.get(event.payload?.content);
        if (stage) templateStage = stage;
        if (onProgress && record(event.payload)) {
          const p = event.payload;
          try {
            onProgress({
              taskId,
              step: typeof p.step === "string" ? p.step.trim() : "",
              status: typeof p.status === "string" ? p.status.trim() : "",
              content: typeof p.content === "string" ? p.content.trim() : "",
              activeContent: typeof p.active_content === "string" ? p.active_content.trim() : "",
              heartbeat: p.heartbeat === true,
              ...(typeof p.elapsed_ms === "number" && Number.isFinite(p.elapsed_ms) && p.elapsed_ms >= 0 && { elapsedMs: p.elapsed_ms }),
              ...(typeof p.duration_ms === "number" && Number.isFinite(p.duration_ms) && p.duration_ms >= 0 && { durationMs: p.duration_ms }),
              ...(record(p.slide_state) && { slideState: p.slide_state }),
              ...(Array.isArray(p.sheet_state) && { sheetState: p.sheet_state }),
              ...(typeof p.reasoning_delta === "string" && p.reasoning_delta.length > 0 && { reasoningDelta: p.reasoning_delta }),
              ...(typeof p.reasoning_scope === "string" && p.reasoning_scope.trim() && { reasoningScope: p.reasoning_scope.trim() }),
              ...(typeof p.error === "string" && p.error.trim() && { error: p.error.trim() }),
            });
          } catch {}
        }
        break;
      }
      case "task.completed":
        terminal = true;
        if (!output) throw new Error("OfficeCLI completed without an output artifact.");
        completedResult = { taskId, output };
        clearTimeout(timer);
        if (slideDeliveryPending > 0) {
          // Bound preview drain without allowing child EOF or stream errors to override completion.
          // If a slow image read outlasts the 200ms drain, cancel the in-flight asset reader so that
          // slide degrades cleanly to placeholder and queued lightweight/text-only slides flush in order.
          void (async () => {
            const raced = await Promise.race([
              slideDelivery.catch(() => {}).then(() => "drained"),
              delay(completedDrainBudgetMs, "timeout", { signal: drainAbort.signal, ref: false }).catch(() => "aborted"),
            ]);
            if (raced === "timeout" && !settled && slideDeliveryPending > 0) {
              assetReadAbort.abort();
              await Promise.race([
                slideDelivery.catch(() => {}),
                delay(50, undefined, { signal: drainAbort.signal, ref: false }).catch(() => {}),
              ]);
            }
            finish(undefined, completedResult);
          })();
        } else {
          finish(undefined, completedResult);
        }
        break;
      case "task.failed":
        terminal = true;
        throw templateBound ? authorizationError(event.payload?.code, templateFailure(event.payload, templateStage))
          : generationFailure(event.payload);
      case "task.cancelled":
        terminal = true;
        throw new DOMException("OfficeCLI generation was cancelled.", "AbortError");
      case "task.question":
      case "task.plan":
        if (!interactive) throw new Error("OfficeCLI requested input during noninteractive generation.");
        void respondToInput(event).catch(error => finish(error));
        break;
    }
  }

  function onMessage(message, size) {
    if (settled || completedResult) return;
    if (!record(message) || message.jsonrpc !== "2.0") throw new Error("Invalid OfficeCLI message.");
    const progress = message.params?.payload;
    const eventType = message.method === "event" ? message.params?.type : undefined;
    const draftBatch = eventType === "task.vibe_ops" && Array.isArray(progress?.ops) &&
      progress.ops.length > 0 && progress.ops.every(op => op?.op === "slide.svg.draft" || op?.op === "slide.repairing");
    const isContent = Boolean(liveAttempt &&
      (eventType === "task.vibe_ops" || eventType === "task.progress" &&
        (record(progress?.sheet_region) || record(progress?.doc_block))));
    const isAdvisoryPreview = draftBatch || (!liveAttempt && eventType === "task.vibe_ops");
    const isAdvisoryProgress = message.method === "event" && message.params?.type === "task.progress" &&
      !record(progress?.sheet_region) && !record(progress?.doc_block) &&
      !(templateBound && templateStages.has(progress?.content));
    if (isAdvisoryPreview) {
      // Advisory preview frames have a separate discardable byte budget so verbose previews
      // (before OR after ack) can NEVER exhaust the critical protocol stdout budget.
      if (draftBatch) {
        if (draftStdoutBytes + size > MAX_STDOUT) {
          discardedDrafts += progress.ops.filter(op => op.op === "slide.svg.draft").length;
          return;
        }
        draftStdoutBytes += size;
      } else {
        if (previewStdoutBytes + size > MAX_STDOUT) return;
        previewStdoutBytes += size;
      }
    } else if (isAdvisoryProgress) {
      // Advisory progress & reasoning frames also use a separate discardable budget so long
      // CoT streams can never abort generation by exhausting the control stdout budget.
      if (progressStdoutBytes + size > MAX_STDOUT) return;
      progressStdoutBytes += size;
    } else if (!isContent) {
      controlStdoutBytes += size;
      if (controlStdoutBytes > MAX_STDOUT) {
        throw new Error("OfficeCLI output stream exceeds the size limit.");
      }
    }
    const request = pending.get(message.id);
    if (request) {
      const { method, receive } = request;
      pending.delete(message.id);
      if (message.error) throw authorizationError(message.error.data?.code, `OfficeCLI rejected ${method}.`);
      if (!record(message.result)) throw new Error(`Invalid OfficeCLI ${method} response.`);
      receive(message.result);
      return;
    }
    const event = message.params;
    if (message.method !== "event" || !invokeId ||
        !taskEvents.has(event?.type) ||
        event.session_id !== sessionId || event.request_id !== invokeId || !bridgeId(event.task_id)) return;
    if (taskId) {
      handleTaskEvent(event);
    } else if (isAdvisoryPreview || isAdvisoryProgress) {
      // Pre-ack advisory previews and progress frames use a separate discardable buffer so a burst
      // can NEVER overflow the critical `earlyEvents` buffer (task.output/completed).
      if (earlyPreviewEvents.length < MAX_EARLY_PREVIEW_EVENTS && earlyPreviewBytes + size <= MAX_FRAME) {
        earlyPreviewBytes += size;
        earlyPreviewEvents.push(event);
      }
    } else {
      // Older releases can emit task events before they acknowledge task/invoke.
      earlyBytes += size;
      if (earlyEvents.length >= MAX_EARLY_EVENTS || earlyBytes > MAX_FRAME) {
        throw new Error("OfficeCLI emitted too much output before acknowledging the task.");
      }
      earlyEvents.push(event);
    }
  }

  const abort = () => finish(new DOMException("OfficeCLI operation was cancelled.", "AbortError"), undefined, { callerAbort: true });
  const timer = setTimeout(() => finish(new Error("OfficeCLI operation timed out.")), timeoutMs);
  const readFrames = frameReader(onMessage, {
    canSkipOversizedPreview: () => !liveAttempt && operation.args?.document_type === "pptx" && Boolean(invokeId),
    onOversizedPreview: length => {
      previewStdoutBytes = Math.min(MAX_STDOUT, previewStdoutBytes + length);
    },
  });
  child.on("error", error => finish(startFailure(error)));
  child.on("exit", () => { if (!WINDOWS) stopGroup(); });
  child.on("close", (code, signal) => {
    const reason = Number.isInteger(code) ? `exit ${code}` : signal ?? "unknown";
    finish(new Error(`OfficeCLI exited before completing the operation (${reason}).`));
  });
  child.stdin.on("error", () => finish(new Error("Could not write to the OfficeCLI bridge.")));
  child.stdout.on("error", () => finish(new Error("Could not read from the OfficeCLI bridge.")));
  child.stderr.on("error", () => finish(new Error("Could not read the OfficeCLI diagnostic stream.")));
  child.stderr.on("data", chunk => {
    stderrBytes += chunk.length;
    if (stderrBytes > MAX_STDERR) finish(new Error("OfficeCLI diagnostic stream exceeds the size limit."));
  });
  child.stdout.on("data", chunk => {
    if (settled) return;
    try { readFrames(chunk); }
    catch (error) { finish(error); }
  });
  signal?.addEventListener("abort", abort, { once: true });

  function startGeneration() {
    send("session/open", {}, session => {
      if (!bridgeId(session.id)) throw new Error("Invalid OfficeCLI session ID.");
      sessionId = session.id;
      invokeId = send("task/invoke", {
        session_id: sessionId, tool: operation.tool ?? "office.generate", interactive,
        output_format: "bundle", args: operation.args,
        ...(liveAttempt && { metadata: { live_task_id: liveAttempt.taskId, live_attempt_id: liveAttempt.attemptId } }),
      }, task => {
        if (!bridgeId(task.task_id) || task.session_id !== sessionId ||
            !["running", "completed", "failed", "cancelled", "waiting_input"].includes(task.status)) {
          throw new Error("Invalid OfficeCLI task response.");
        }
        taskId = task.task_id;
        for (const event of earlyPreviewEvents.splice(0)) handleTaskEvent(event);
        for (const event of earlyEvents.splice(0)) handleTaskEvent(event);
        if (!settled && !interactive && task.status === "waiting_input") {
          throw new Error("OfficeCLI requested input during noninteractive generation.");
        }
      });
    });
  }

  try {
    if (signal?.aborted) abort();
    else if (operation.facts !== undefined) {
      send("capabilities/get", {}, capabilities => {
        if (!Array.isArray(capabilities.methods) || !capabilities.methods.includes("pptx/analyze-template")) {
          throw new Error("This OfficeCLI build lacks template analysis. Install an OfficeCLI build with pptx/analyze-template support.");
        }
        send("pptx/analyze-template", { facts: operation.facts }, result => finish(undefined, result));
      });
    } else if (operation.args.document_type === "pptx" || (liveAttempt && onCapabilities)) {
      send("capabilities/get", {}, capabilities => {
        onCapabilities?.(capabilities);
        const svg = capabilities.pptx_svg_design;
        if (operation.args.document_type === "pptx" &&
            (svg?.v1 !== true || svg.backend !== "svg-design" || svg.contract !== "svg-design/v1")) {
          throw new Error("This OfficeCLI build lacks svg-design/v1. Install an OfficeCLI build with SVG slide support.");
        }
        const runtime = capabilities.pptx_presentation_runtime;
        if (operation.args.document_type === "pptx" && requireViteFreePresentation &&
            (runtime?.ssr_bundle_v1 !== true || runtime?.vite_free !== true)) {
          throw new Error("This OfficeCLI build lacks Vite-free presentation SSR bundle v1 support. Update OfficeCLI.");
        }
        startGeneration();
      });
    } else startGeneration();
  } catch (error) {
    finish(error);
  }

  return outcome.finally(async () => {
    if (discardedDrafts && process.env.OFFICEDEX_LIVE_STAGE_TRACE === "1") {
      console.info("[live-stage-trace]", JSON.stringify({ taskId, discardedDrafts }));
    }
    clearTimeout(timer);
    drainAbort.abort();
    signal?.removeEventListener("abort", abort);
    inputController?.abort();
    try {
      if (taskId && !terminal && child.stdin.writable) {
        // Give the bridge a short window to propagate cancellation to its workers.
        child.stdin.write(encodeRequest(`officecli-${++nextId}`, "task/cancel", { task_id: taskId }));
        await Promise.race([closed, delay(200, undefined, { ref: false })]);
      }
      if (WINDOWS) await stopChild(child);
      else stopGroup();
    } finally {
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      await closed;
      await taskRootAnchor?.close().catch(() => {});
    }
  });
}

async function withBridge(settings, operation, options) {
  options.signal?.throwIfAborted();
  // Each one-shot bridge must see an empty runtime store so it cannot replay
  // another invocation's interrupted task and repeat its provider calls.
  const runtimeDir = await mkdtemp(join(tmpdir(), "officedex-generation-"));
  try {
    return await openBridge({
      ...settings, env: { ...settings.env, OFFICECLI_AGENT_RUNTIME_DIR: runtimeDir },
    }, operation, options);
  } finally {
    await rm(runtimeDir, { recursive: true, force: true });
  }
}

/** @returns {Promise<GenerationResult>} */
async function readArtifact(documentType, outputDir, { taskId, output }) {
  if (output.document_type !== documentType || !absolutePath(output.file_path) ||
      !simpleFileName(output.document_name)) {
    throw new Error("OfficeCLI returned invalid artifact metadata.");
  }
  let filePath;
  let info;
  try {
    filePath = await realpath(output.file_path);
    info = await stat(filePath);
  } catch {
    throw new Error("OfficeCLI output artifact is missing.");
  }
  const location = relative(outputDir, filePath);
  if (!location || location === ".." || location.startsWith(`..${sep}`) || isAbsolute(location) ||
      !info.isFile() || info.size === 0 || !simpleFileName(basename(filePath)) ||
      !extensions[documentType].includes(extname(filePath).toLowerCase()) ||
      !extensions[documentType].includes(extname(output.document_name).toLowerCase())) {
    throw new Error("OfficeCLI did not return an expected artifact in the output directory.");
  }
  const warnings = Array.isArray(output.warnings)
    ? output.warnings.slice(0, 32).filter(value => typeof value === "string")
      .map(value => value.slice(0, 512).replace(/[\x00-\x1f\x7f]/g, " ").trim()).filter(Boolean)
    : [];
  return { taskId, filePath, documentType, documentName: output.document_name, warnings };
}

function imageArgs({ ratio, size, style, referenceImage }) {
  if (ratio !== undefined && !["square", "portrait", "landscape"].includes(ratio)) {
    throw new Error("Image ratio must be square, portrait, or landscape.");
  }
  if (size !== undefined && (typeof size !== "string" || !/^\d{3,4}x\d{3,4}$/.test(size) ||
      !size.split("x").every(side => Number(side) >= 256 && Number(side) <= 4096))) {
    throw new Error("Image size must be width x height, with sides between 256 and 4096 pixels.");
  }
  if (style !== undefined && (typeof style !== "string" || [...style].length > 64 ||
      /[\x00-\x1f\x7f]/.test(style))) throw new Error("Invalid image style.");
  if (referenceImage !== undefined && (!absolutePath(referenceImage) ||
      ![".png", ".jpg", ".jpeg", ".webp"].includes(extname(referenceImage).toLowerCase()))) {
    throw new Error("Expected a Host-approved PNG, JPEG or WebP reference path.");
  }
  return { ratio, size, style, reference_image: referenceImage };
}

/**
 * The Host selects a trusted executable, prepares its environment, and grants
 * an existing output directory. Tool arguments never select the binary or env.
 * @param {{binary: string, env: Record<string, string | undefined>, cwd?: string, timeoutMs?: number,
 *   requireViteFreePresentation?: boolean, onCapabilities?: (capabilities: Record<string, unknown>) => void}} settings
 */
export function createOfficecliGeneration({ binary, env, cwd, timeoutMs = DEFAULT_TIMEOUT, onCapabilities, requireViteFreePresentation = false }) {
  if (!absolutePath(binary) || (cwd !== undefined && !absolutePath(cwd))) {
    throw new Error("OfficeCLI executable and working directory must be absolute paths.");
  }
  if (!record(env)) throw new Error("A prepared OfficeCLI environment is required.");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new Error("Invalid OfficeCLI timeout.");
  }
  const settings = { binary, env: { ...env }, cwd, timeoutMs, onCapabilities, requireViteFreePresentation };

  /** @returns {Promise<GenerationResult>} */
  async function generate(documentType, { prompt, outputDir, topic, outputFileName, generationMode }, options, extra, tool = "office.generate") {
    options.signal?.throwIfAborted();
    if (options.onProgress !== undefined && typeof options.onProgress !== "function") {
      throw new Error("Invalid OfficeCLI progress callback.");
    }
    if (options.onOutline !== undefined && typeof options.onOutline !== "function") {
      throw new Error("Invalid OfficeCLI outline callback.");
    }
    const modeArgs = ["pptx", "docx", "xlsx"].includes(documentType)
      ? officeModeArgs(generationMode, options.onInput) : undefined;
    if (typeof prompt !== "string" || !prompt.trim() || prompt.includes("\0") ||
        Buffer.byteLength(prompt, "utf8") > MAX_REQUEST) throw new Error("Invalid OfficeCLI generation prompt.");
    if (topic !== undefined && (typeof topic !== "string" || !topic.trim() ||
        topic.includes("\0") || topic.length > 1024)) throw new Error("Invalid OfficeCLI generation topic.");
    if (outputFileName !== undefined && (!simpleFileName(outputFileName) || [...outputFileName].length > 80)) {
      throw new Error("OfficeCLI output file name must be a single file name of at most 80 characters.");
    }
    if (!absolutePath(outputDir)) throw new Error("OfficeCLI output directory must be an absolute path.");
    try {
      outputDir = await realpath(outputDir);
      if (!(await stat(outputDir)).isDirectory()) throw new Error();
    } catch {
      throw new Error("OfficeCLI output directory does not exist.");
    }
    const args = {
      document_type: documentType, prompt, topic: topic ?? prompt.trim().split(/\r?\n/, 1)[0].slice(0, 160).trim(),
      out: outputDir, output_file_name: outputFileName, publish: false, ...modeArgs, ...extra,
    };
    // Image responses are buffered, so the CLI's 60s text idle timeout would
    // also cap the entire download. Leave room for the fallback request.
    const bridge = { ...settings, cwd: cwd ?? outputDir };
    if (documentType === "img" && bridge.env.OFFICE_CLI_RUNTIME_MODE === "custom" &&
        !bridge.env.OFFICE_CLI_LLM_TIMEOUT_SEC) {
      bridge.env = { ...bridge.env, OFFICE_CLI_LLM_TIMEOUT_SEC: "300" };
    }
    const result = await withBridge(bridge, { args, tool }, options);
    options.signal?.throwIfAborted();
    return readArtifact(documentType, outputDir, result);
  }

  return {
    async renderWordDraft(input, payload, options = {}) {
      const runtimeMode = env.OFFICE_CLI_RUNTIME_MODE === "custom" ? "external" : env.OFFICE_CLI_RUNTIME_MODE;
      return generate("docx", input, options, { payload, runtime_mode: runtimeMode }, "office.render");
    },
    /** @param {GenerationInput & OfficeGenerationMode & {enableImages?: boolean, enableWebSearch?: boolean, slideCount?: number, templateAssetDir?: string}} input
     * @param {OfficeGenerationOptions & {onSlide?: (frame: SlideFrame) => void}} options */
    async generatePptx(input, options = {}) {
      const { enableImages, enableWebSearch, slideCount, templateAssetDir } = input;
      if ([enableImages, enableWebSearch].some(value => value !== undefined && typeof value !== "boolean")) {
        throw new Error("Invalid OfficeCLI PPT generation options.");
      }
      if (options.onSlide !== undefined && typeof options.onSlide !== "function") {
        throw new Error("Invalid OfficeCLI slide callback.");
      }
      if (slideCount !== undefined && (!Number.isSafeInteger(slideCount) || slideCount < 1 || slideCount > MAX_PPTX_SLIDES)) {
        throw new Error(`Presentation slide count must be an integer between 1 and ${MAX_PPTX_SLIDES}.`);
      }
      if (templateAssetDir !== undefined && !absolutePath(templateAssetDir)) {
        throw new Error("OfficeCLI template assets must be in a Host-approved absolute directory.");
      }
      return generate("pptx", input, options, {
        pptx_backend: "svg-design", enable_reference_scan: false,
        enable_images: enableImages, enable_web_search: enableWebSearch, template_asset_dir: templateAssetDir,
        // The public bridge has no slide_count field. Its planner reads the
        // explicit count from the prompt, where it also accepts other constraints.
        ...(slideCount !== undefined && typeof input.prompt === "string" && input.prompt.trim() && {
          prompt: `Create exactly ${slideCount} ${slideCount === 1 ? "slide" : "slides"}.\n\n${input.prompt}`,
        }),
      });
    },

    /** @param {{facts: object}} input @param {OperationOptions} options */
    async learnTemplate({ facts }, options = {}) {
      if (!record(facts)) throw new Error("OfficeCLI template learning requires a facts object.");
      return withBridge(settings, { facts }, options);
    },

    /** @param {GenerationInput & {ratio?: "square"|"landscape"|"portrait", size?: string, style?: string, referenceImage?: string}} input
     * @param {OperationOptions} options */
    async generateImage(input, options = {}) {
      return generate("img", input, options, imageArgs(input));
    },

    /** @param {GenerationInput & {fps?: number}} input @param {OperationOptions} options */
    async generateGif(input, options = {}) {
      const { fps } = input;
      if (fps !== undefined && (!Number.isInteger(fps) || fps < 4 || fps > 24)) {
        throw new Error("GIF frame rate must be an integer between 4 and 24.");
      }
      return generate("gif", input, options, { fps });
    },

    /** @param {GenerationInput & OfficeGenerationMode & {documentType?: "docx"|"xlsx"}} input
     * @param {OfficeGenerationOptions} options */
    async generateDocument(input, options = {}) {
      const { documentType = "docx" } = input;
      if (documentType !== "docx" && documentType !== "xlsx") {
        throw new Error("OfficeCLI document draft type must be docx or xlsx.");
      }
      return generate(documentType, input, options, input.appendWorkbook ? { append_workbook: input.appendWorkbook } : undefined);
    },
  };
}
