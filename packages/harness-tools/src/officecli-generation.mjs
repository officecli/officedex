import { execFile, spawn } from "node:child_process";
import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, isAbsolute, join, relative, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const MAX_HEADER = 4096;
const MAX_REQUEST = 4 * 1024 * 1024;
const MAX_FRAME = 16 * 1024 * 1024;
const MAX_STDOUT = 128 * 1024 * 1024;
const MAX_STDERR = 16 * 1024 * 1024;
const MAX_EARLY_EVENTS = 64;
const MAX_PPTX_SLIDES = 30;
const DEFAULT_TIMEOUT = 15 * 60_000;
const WINDOWS = process.platform === "win32";
const taskEvents = new Set([
  "task.vibe_ops", "task.vibe_outline", "task.output", "task.completed", "task.failed", "task.cancelled",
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
/** @typedef {OperationOptions & {onInput?: (request: InputRequest) => InputResponse | Promise<InputResponse>}} OfficeGenerationOptions */
/** @typedef {{taskId: string, slideIndex: number, svg: string, phase: "ready"}} SlideFrame */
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

function frameReader(onMessage) {
  const header = Buffer.alloc(MAX_HEADER);
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  let headerLength = 0;
  let body;
  let written = 0;
  return chunk => {
    let offset = 0;
    while (offset < chunk.length) {
      if (!body) {
        header[headerLength++] = chunk[offset++];
        if (headerLength >= 4 && header.readUInt32BE(headerLength - 4) === 0x0d0a0d0a) {
          const lines = header.toString("latin1", 0, headerLength - 4).split("\r\n");
          const sizes = lines.filter(line => /^content-length:/i.test(line));
          const length = sizes.length === 1 && Number(/^content-length:[ \t]*(\d+)[ \t]*$/i.exec(sizes[0])?.[1]);
          if (!Number.isSafeInteger(length) || length < 1 || length > MAX_FRAME) {
            throw new Error("Invalid or oversized OfficeCLI frame.");
          }
          body = Buffer.allocUnsafe(length);
          headerLength = 0;
        } else if (headerLength === MAX_HEADER) {
          throw new Error("OfficeCLI frame header exceeds the size limit.");
        }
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

function openBridge({ binary, env, cwd, timeoutMs }, operation, { signal, onSlide, onInput }) {
  signal?.throwIfAborted();
  const interactive = operation.args?.generation_mode === "plan";
  const inputController = interactive ? new AbortController() : undefined;
  const seenInputIds = new Set();
  let awaitingInput = false;
  const child = spawn(binary, ["agent-bridge"], {
    env, cwd, detached: !WINDOWS, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
  });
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
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let earlyBytes = 0;
  const earlyEvents = [];
  let lastSlide = 0;
  let resolve;
  let reject;
  const outcome = new Promise((ok, fail) => { resolve = ok; reject = fail; });

  function finish(error, value) {
    if (settled) return;
    settled = true;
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

  function emitSlides(payload) {
    if (!onSlide || operation.args.document_type !== "pptx") return;
    if (!Array.isArray(payload?.ops)) throw new Error("Invalid OfficeCLI slide frame.");
    for (const op of payload.ops) {
      if (op?.op !== "slide.svg") continue;
      if (!Number.isSafeInteger(op.slide) || op.slide < 1 || typeof op.svg !== "string" || !op.svg.trim()) {
        throw new Error("Invalid OfficeCLI SVG slide.");
      }
      // Accepted SVG pages are emitted in deck order, with one-based numbers.
      if (op.slide <= lastSlide) continue;
      lastSlide = op.slide;
      try { onSlide({ taskId, slideIndex: op.slide - 1, svg: op.svg, phase: "ready" }); }
      catch { throw new Error("Could not deliver the OfficeCLI slide preview."); }
      if (settled) return;
    }
  }

  function handleTaskEvent(event) {
    if (settled || event.task_id !== taskId) return;
    switch (event.type) {
      case "task.vibe_ops":
        emitSlides(event.payload);
        break;
      case "task.vibe_outline":
        if (interactive && operation.args.document_type === "pptx" && record(event.payload?.outline)) {
          outline = event.payload.outline;
        }
        break;
      case "task.output":
        if (output || !record(event.payload)) throw new Error("Invalid OfficeCLI output event.");
        output = event.payload;
        break;
      case "task.progress": {
        const stage = templateStages.get(event.payload?.content);
        if (stage) templateStage = stage;
        break;
      }
      case "task.completed":
        terminal = true;
        if (!output) throw new Error("OfficeCLI completed without an output artifact.");
        finish(undefined, { taskId, output });
        break;
      case "task.failed":
        terminal = true;
        throw authorizationError(event.payload?.code, templateBound ? templateFailure(event.payload, templateStage)
          : "OfficeCLI generation failed. Check the provider settings and try again.");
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
    if (settled) return;
    if (!record(message) || message.jsonrpc !== "2.0") throw new Error("Invalid OfficeCLI message.");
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
        (!taskEvents.has(event?.type) && !(templateBound && event?.type === "task.progress" && templateStages.has(event.payload?.content))) ||
        event.session_id !== sessionId || event.request_id !== invokeId || !bridgeId(event.task_id)) return;
    if (!interactive && event.type === "task.vibe_outline") return;
    if (taskId) {
      handleTaskEvent(event);
    } else {
      // Older releases can emit task events before they acknowledge task/invoke.
      earlyBytes += size;
      if (earlyEvents.length >= MAX_EARLY_EVENTS || earlyBytes > MAX_FRAME) {
        throw new Error("OfficeCLI emitted too much output before acknowledging the task.");
      }
      earlyEvents.push(event);
    }
  }

  const abort = () => finish(new DOMException("OfficeCLI operation was cancelled.", "AbortError"));
  const timer = setTimeout(() => finish(new Error("OfficeCLI operation timed out.")), timeoutMs);
  const readFrames = frameReader(onMessage);
  child.on("error", () => finish(new Error("Could not start OfficeCLI. Check the installed binary.")));
  child.on("exit", () => { if (!WINDOWS) stopGroup(); });
  child.on("close", () => finish(new Error("OfficeCLI exited before completing the operation.")));
  child.stdin.on("error", () => finish(new Error("Could not write to the OfficeCLI bridge.")));
  child.stdout.on("error", () => finish(new Error("Could not read from the OfficeCLI bridge.")));
  child.stderr.on("error", () => finish(new Error("Could not read the OfficeCLI diagnostic stream.")));
  child.stderr.on("data", chunk => {
    stderrBytes += chunk.length;
    if (stderrBytes > MAX_STDERR) finish(new Error("OfficeCLI diagnostic stream exceeds the size limit."));
  });
  child.stdout.on("data", chunk => {
    if (settled) return;
    stdoutBytes += chunk.length;
    if (stdoutBytes > MAX_STDOUT) return finish(new Error("OfficeCLI output stream exceeds the size limit."));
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
      }, task => {
        if (!bridgeId(task.task_id) || task.session_id !== sessionId ||
            !["running", "completed", "failed", "cancelled", "waiting_input"].includes(task.status)) {
          throw new Error("Invalid OfficeCLI task response.");
        }
        taskId = task.task_id;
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
    } else if (operation.args.document_type === "pptx") {
      send("capabilities/get", {}, capabilities => {
        const svg = capabilities.pptx_svg_design;
        if (svg?.v1 !== true || svg.backend !== "svg-design" || svg.contract !== "svg-design/v1") {
          throw new Error("This OfficeCLI build lacks svg-design/v1. Install an OfficeCLI build with SVG slide support.");
        }
        startGeneration();
      });
    } else startGeneration();
  } catch (error) {
    finish(error);
  }

  return outcome.finally(async () => {
    clearTimeout(timer);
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
 * @param {{binary: string, env: Record<string, string | undefined>, cwd?: string, timeoutMs?: number}} settings
 */
export function createOfficecliGeneration({ binary, env, cwd, timeoutMs = DEFAULT_TIMEOUT }) {
  if (!absolutePath(binary) || (cwd !== undefined && !absolutePath(cwd))) {
    throw new Error("OfficeCLI executable and working directory must be absolute paths.");
  }
  if (!record(env)) throw new Error("A prepared OfficeCLI environment is required.");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new Error("Invalid OfficeCLI timeout.");
  }
  const settings = { binary, env: { ...env }, cwd, timeoutMs };

  /** @returns {Promise<GenerationResult>} */
  async function generate(documentType, { prompt, outputDir, topic, outputFileName, generationMode }, options, extra, tool = "office.generate") {
    options.signal?.throwIfAborted();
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
    const result = await withBridge({ ...settings, cwd: cwd ?? outputDir }, { args, tool }, options);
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
      return generate(documentType, input, options);
    },
  };
}
