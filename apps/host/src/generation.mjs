import { accessSync, constants, statSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { blankOfficeFile } from "./library-blank.mjs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createOfficecliGeneration } from "../../../packages/harness-tools/src/officecli-generation.mjs";
import { buildOfficeCliEnv } from "../../../packages/harness-tools/src/officecli-env.mjs";
import { OpenAIAdapter } from "../../../packages/harness-llm/src/openai.ts";
import { DeepSeekAdapter } from "../../../packages/harness-llm/src/deepseek.ts";
import { analyzeTemplateWithModel, requireTemplateAssets, validateTemplateHandbook } from "./template-learning.mjs";
import { requestTemplateFacts } from "./template-facts-client.mjs";
import { resolveHostOfficeCli, readHostOfficeCliProvider } from "./hosted-model.mjs";

const typeFor = { report: "docx" };

function reviewText(value, limit = 4096) {
  return typeof value === "string" ? value.replaceAll("\0", "").trim().slice(0, limit) : "";
}

function reviewGate({ type, payload, outline }) {
  if (type === "task.plan") {
    const markdown = reviewText(payload.markdown, 64_000);
    if (!markdown) throw new Error("OfficeCLI did not provide its plan for review.");
    return {
      kind: "question",
      question: { text: markdown, allowFreeform: true, options: [{ id: "approve", label: "Approve plan" }] },
    };
  }
  if (payload.kind === "pptx_outline_gate") {
    const pages = Array.isArray(outline?.slides) && outline.slides.map(page => ({
      slide: page?.slide, title: reviewText(page?.headline || page?.title), state: "queued",
    }));
    if (!pages?.length || pages.some(page => !Number.isSafeInteger(page.slide) || page.slide < 1 || !page.title) ||
        new Set(pages.map(page => page.slide)).size !== pages.length) {
      throw new Error("OfficeCLI did not provide a valid presentation outline for review.");
    }
    return {
      kind: "pptx_outline_gate", outline: pages,
      question: { text: reviewText(payload.question) || "Review the presentation outline.", allowFreeform: false,
        options: [{ id: "approve", label: "Start generating", recommended: true }] },
    };
  }
  const brief = payload.kind === "pptx_brief";
  const options = (Array.isArray(payload.options) ? payload.options : []).map((option, index) => ({
    // OfficeCLI's discovery flow takes a 1-based option index, even when it supplies its own IDs.
    id: String(index + 1), label: reviewText(option?.label ?? option),
    ...(reviewText(option?.description) && { description: reviewText(option.description) }),
    ...(option?.recommended === true && { recommended: true }),
  })).filter(option => option.label);
  const details = brief ? [
    ["audience", "Audience"], ["scenario", "Scenario"], ["pages", "Pages"],
    ["style", "Style"], ["density", "Density"], ["language", "Language"],
  ].flatMap(([key, label]) => {
    const field = payload.brief?.[key];
    const value = key === "pages" && Number.isSafeInteger(field) && field > 0 ?
      String(field) : reviewText(field?.value ?? field);
    return value ? [{ label, value }] : [];
  }) : [];
  const text = reviewText(payload.question);
  const allowFreeform = payload.allow_freeform === true;
  if (!text || (!brief && !allowFreeform && !options.length)) throw new Error("OfficeCLI sent an invalid review question.");
  return {
    kind: brief ? "pptx_brief" : "question",
    question: { text, allowFreeform, ...(details.length && { details }),
      options: brief ? [{ id: "approve", label: options[0]?.label ?? "Start", recommended: true }] : options },
  };
}

function reviewResponse(gate, { optionId, answer }) {
  if (gate.kind === "pptx_outline_gate" && answer) {
    // The journal stores sections in display order. OfficeCLI needs the original slide IDs.
    const { sections } = JSON.parse(answer);
    answer = JSON.stringify({ slides: sections.map(({ id, title }) => ({ slide: Number(id), headline: title })) });
  }
  return { optionId, answer };
}

export function createGeneration({ library, templates, openRunner, publish }) {
  async function generate({ options, prompt, folderId, sessionId, turnId, signal, requestInput, draftPayload, validateDraft }) {
    signal.throwIfAborted();
    const { kind, fileName, slideCount, includeImages, enableWebSearch, templateId, ratio, size, style, fps, generationMode } = options;
    const officeOptions = {
      signal,
      ...(generationMode === "plan" && { async onInput(request) {
        const gate = reviewGate(request);
        const answer = await requestInput(gate, AbortSignal.any([signal, request.signal]));
        return reviewResponse(gate, answer);
      } }),
    };
    const stage = library.stageGeneration(folderId, turnId, options.baseFileId);
    try {
      const documentType = typeFor[options.documentType] ?? options.documentType;
      let template;
      if (templateId) {
        template = (await templates.route({ method: "GET", pathname: `/v1/pptx-templates/${encodeURIComponent(templateId)}` }))?.body;
        if (template?.status !== "ready") throw new Error("The requested presentation template is not ready.");
        await requireTemplateAssets(template.localAssetDir);
      }
      const runner = await openRunner(signal);
      signal.throwIfAborted();
      const input = { prompt, outputDir: stage.directory, outputFileName: fileName };
      let output;
      switch (kind) {
        case "pptx":
          output = await runner.generatePptx({
            ...input, generationMode, enableImages: includeImages, enableWebSearch, slideCount,
            ...(template && { templateAssetDir: template.localAssetDir }),
          }, {
            ...officeOptions,
            onSlide({ slideIndex, svg, phase }) {
              if (!signal.aborted) publish({ type: "pptx.vibe_ops", sessionId, taskId: turnId, slideIndex, svg, phase });
            },
          });
          break;
        case "image": output = await runner.generateImage({ ...input, ratio, size, style, referenceImage: stage.referenceImage }, { signal }); break;
        case "gif": output = await runner.generateGif({ ...input, fps }, { signal }); break;
        case "document":
          if (documentType === "docx" && draftPayload?.sections.length === 0) {
            const filePath = path.join(stage.directory, "Draft.docx");
            await writeFile(filePath, blankOfficeFile("doc"), { flag: "wx" });
            output = { documentType, filePath };
          } else if (documentType === "docx" && draftPayload) {
            output = await runner.renderWordDraft(input, draftPayload, { signal });
          } else output = await runner.generateDocument({ ...input, documentType, generationMode }, officeOptions);
          break;
        default: throw new Error("Unsupported generation format.");
      }
      signal.throwIfAborted();
      if (output.documentType !== documentType) throw new Error("OfficeCLI returned the wrong artifact format.");
      validateDraft?.();
      const { artifact, sha256 } = stage.register(output.filePath, documentType);
      return { artifact, announce: () => publish({
        type: "artifact.changed", fileId: artifact.id, filePath: artifact.path, sha256, source: "officecli",
      }) };
    } finally {
      stage.close();
    }
  };
  return Object.assign(generate, { supportsWordDraft: true });
}

export function createHostGenerationRunner({ env = process.env, getProvider } = {}) {
  return async function openRunner(signal) {
    signal?.throwIfAborted();
    const location = resolveHostOfficeCli(env);
    const resourcesDir = location.packaged ? location.bundle : fileURLToPath(new URL("../../../", import.meta.url));
    const { provider, proxyUrl } = getProvider ? await getProvider(location) :
      { provider: await readHostOfficeCliProvider(location.configPath) };
    signal?.throwIfAborted();
    const childEnv = buildOfficeCliEnv({ provider, proxyUrl, electronBinary: process.execPath, resourcesDir,
      cliHome: location.isolatedHome, parentEnv: env });
    const presentationRoot = location.packaged ? path.join(resourcesDir, "presentation")
      : env.OFFICECLI_MOP_PRESENTATION_ROOT || path.join(resourcesDir, "build", "presentation");
    if (!path.isAbsolute(presentationRoot)) throw new Error("The development presentation runtime path must be absolute.");
    childEnv.OFFICECLI_MOP_PRESENTATION_ROOT = presentationRoot;
    if (provider.mode === "hosted") {
      childEnv.OFFICE_CLI_CONFIG = location.configPath;
      childEnv.OFFICE_CLI_LICENSE_BASE_URL = location.baseUrl;
    }
    const skill = path.join(resourcesDir, "skills");
    try {
      accessSync(skill, constants.R_OK);
      if (!statSync(skill).isDirectory()) throw new Error();
    } catch {
      throw new Error("OfficeCLI generation resources are missing from this build.");
    }
    const runner = createOfficecliGeneration({ binary: location.binary, env: childEnv });
    const Adapter = provider.provider === "deepseek" ? DeepSeekAdapter
      : ["openai", "custom"].includes(provider.provider) ? OpenAIAdapter : undefined;
    // Some OpenAI-compatible providers reject the engine's strict analysis
    // schema. Use the selected provider directly when its transport is supported.
    const useByokAnalysis = provider.mode === "byok" && !proxyUrl && Adapter;
    return {
      ...runner,
      async learnTemplate({ facts }, { signal }) {
        if (useByokAnalysis) return analyzeTemplateWithModel(facts, new Adapter(provider), signal);
        return validateTemplateHandbook(facts, await runner.learnTemplate({ facts }, { signal }));
      },
    };
  };
}

export function createTemplateLearner({ openRunner, readFacts = requestTemplateFacts }) {
  return async (source, signal) => {
    const facts = await readFacts(source, signal);
    const runner = await openRunner(signal);
    const analysis = await runner.learnTemplate({ facts }, { signal });
    signal.throwIfAborted();
    if (!Array.isArray(analysis?.handbook?.pages) || !analysis.handbook.pages.length) {
      throw new Error("OfficeCLI returned no usable template handbook.");
    }
    return { facts, analysis };
  };
}
