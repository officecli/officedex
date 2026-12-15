import { randomUUID } from "node:crypto";
import { generationProgressCopy } from "./generation-progress-copy.mjs";

const MAX_REASONING_CHARS = 16_384;
const REASONING_FLUSH_MS = 40;
const REASONING_FLUSH_CHARS = 256;
const MAX_LABEL_CHARS = 240;

function cleanText(value, limit = MAX_LABEL_CHARS) {
  if (typeof value !== "string") return "";
  const trimmed = value.replaceAll("\0", "").trim();
  if (!trimmed) return "";
  if (trimmed.length <= limit) return trimmed;
  return `${trimmed.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd()}…`;
}

function mapSlideState(raw) {
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!value) return null;
  if (["ready", "done", "completed", "written", "expanded", "synthesized", "rendered"].includes(value)) return "ready";
  if (["repairing", "retrying", "fixing"].includes(value)) return "repairing";
  if (["failed", "error"].includes(value)) return "failed";
  if (["canceled", "cancelled", "stopped"].includes(value)) return "canceled";
  if (["queued", "pending"].includes(value)) return "queued";
  if (["running", "generating", "writing", "expanding", "drawing", "active", "in_progress"].includes(value)) return "generating";
  return null;
}

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

function cleanHexColor(value) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return HEX_COLOR_RE.test(trimmed) ? trimmed.toUpperCase() : undefined;
}

function sanitizeOutlineTheme(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out = {};
  for (const key of ["background", "background2", "surface", "primary", "accent", "text", "muted", "divider"]) {
    const color = cleanHexColor(raw[key]);
    if (color) out[key] = color;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function cloneOutline(outline) {
  return outline
    ? outline.map(page => ({
        ...page,
        ...(page.bullets && { bullets: [...page.bullets] }),
        ...(page.sections && { sections: page.sections.map(sec => ({ ...sec })) }),
        ...(page.metrics && { metrics: page.metrics.map(metric => ({ ...metric })) }),
      }))
    : undefined;
}

function cloneOutlineTheme(theme) {
  return theme ? { ...theme } : undefined;
}

function appendSurrogateSafe(target, pendingHigh, incoming, maxBudget) {
  if (!incoming || maxBudget <= 0) return { appended: "", pendingHigh };
  let source = pendingHigh ? pendingHigh + incoming : incoming;
  let nextPending = "";
  const lastCode = source.charCodeAt(source.length - 1);
  if (lastCode >= 0xD800 && lastCode <= 0xDBFF) {
    nextPending = source.slice(-1);
    source = source.slice(0, -1);
  }
  if (!source) return { appended: "", pendingHigh: nextPending };
  let out = "";
  for (let i = 0; i < source.length; i += 1) {
    const code = source.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = i + 1 < source.length ? source.charCodeAt(i + 1) : 0;
      if (next >= 0xDC00 && next <= 0xDFFF) {
        if (target.length + out.length + 2 > maxBudget) break;
        out += source.slice(i, i + 2);
        i += 1;
      } else {
        if (target.length + out.length + 1 > maxBudget) break;
        out += "\uFFFD";
      }
    } else if (code >= 0xDC00 && code <= 0xDFFF) {
      if (target.length + out.length + 1 > maxBudget) break;
      out += "\uFFFD";
    } else {
      if (target.length + out.length + 1 > maxBudget) break;
      out += source[i];
    }
  }
  return { appended: out, pendingHigh: nextPending };
}

function formatScopedReasoning(scopeOrder, scopeText) {
  const nonEmpty = [];
  for (const scope of scopeOrder) {
    const text = scopeText.get(scope) ?? "";
    if (!text) continue;
    nonEmpty.push({ scope, text });
  }
  if (!nonEmpty.length) return "";
  if (nonEmpty.length === 1 && nonEmpty[0].scope === "") {
    return nonEmpty[0].text;
  }
  const parts = [];
  for (const { scope, text } of nonEmpty) {
    if (!scope) {
      parts.push(text.trimEnd());
    } else {
      parts.push(`[${scope}]\n${text.trimStart()}`);
    }
  }
  const joined = parts.join("\n\n");
  if (joined.length <= MAX_REASONING_CHARS) return joined;
  return joined.slice(0, MAX_REASONING_CHARS).replace(/[\uD800-\uDBFF]$/, "");
}

const wrappers = new Set(["generate", "render", "modify", "execute"]);
const hidden = new Set(["init", "license", "skill.manifest", "publish", "finalize"]);

/**
 * Projects OfficeCLI bridge progress, outline, slide/sheet state, and streamed
 * CoT reasoning into durable session journal steps (`step.start` / `step.end`)
 * and ephemeral live WebSocket overlays (`assistant.delta` / `step.progress`).
 */
export function createGenerationProgressTracker({
  store,
  sessionId,
  turnId,
  baseStepId,
  ownsBaseStep = false,
  language = { chat: "en", activity: "Creating the file…" },
  publish,
  isTurnStoppedOrPaused,
}) {
  const copy = generationProgressCopy(language);
  // Tool calls run inside a model step. Give their wrapper its own lifetime.
  if (ownsBaseStep) store.append(sessionId, {
    type: "step.start", payload: { turnId, stepId: baseStepId, label: language.activity },
  });
  let baseStepClosed = false;
  let stageSeq = 0;
  let activeStage = null;
  let lastClosedStepId = null;
  let lastClosedStage = null;
  let presentationTotal = 0;
  let currentOutline = null;
  let currentOutlineTheme = null;
  let outlineDirty = false;
  let finished = false;

  function stoppedOrPaused() {
    return finished || Boolean(isTurnStoppedOrPaused?.());
  }

  function closeBaseStep() {
    if (baseStepClosed) return;
    baseStepClosed = true;
    store.append(sessionId, { type: "step.end", payload: { turnId, stepId: baseStepId } });
  }

  function cancelStageTimer(stage) {
    if (stage?.flushTimer) {
      clearTimeout(stage.flushTimer);
      stage.flushTimer = undefined;
    }
  }

  function flushStageReasoning(stage) {
    if (!stage) return;
    cancelStageTimer(stage);
    if (!publish || stoppedOrPaused()) return;
    const formatted = formatScopedReasoning(stage.scopeOrder, stage.scopeText);
    if (!formatted || formatted === stage.lastPublished) return;

    if (formatted.startsWith(stage.lastPublished)) {
      const delta = formatted.slice(stage.lastPublished.length);
      if (!delta) return;
      const offset = stage.lastPublished.length;
      stage.lastPublished = formatted;
      publish({
        type: "assistant.delta",
        sessionId,
        turnId,
        stepId: stage.stepId,
        attemptId: stage.attemptId,
        reasoningOffset: offset,
        delta: "",
        reasoningDelta: delta,
      });
      return;
    }

    // Multiple concurrent scopes interleaved (for example Slide 1 and Slide 2):
    // bump attemptId so the shell cleanly replaces the live thought buffer with
    // the grouped view instead of garbling interleaved chunks.
    stage.attemptId = randomUUID();
    stage.lastPublished = formatted;
    publish({
      type: "assistant.delta",
      sessionId,
      turnId,
      stepId: stage.stepId,
      attemptId: stage.attemptId,
      reasoningOffset: 0,
      delta: "",
      reasoningDelta: formatted,
    });
  }

  function scheduleReasoningFlush(stage) {
    if (!stage || !publish || stoppedOrPaused()) return;
    const formatted = formatScopedReasoning(stage.scopeOrder, stage.scopeText);
    if (formatted.length - stage.lastPublished.length >= REASONING_FLUSH_CHARS) {
      flushStageReasoning(stage);
      return;
    }
    if (!stage.flushTimer) {
      stage.flushTimer = setTimeout(() => {
        stage.flushTimer = undefined;
        flushStageReasoning(stage);
      }, REASONING_FLUSH_MS);
      stage.flushTimer.unref?.();
    }
  }

  function publishStepProgress({ stepId, statusText, includeOutline = false }) {
    if (!publish || stoppedOrPaused()) return;
    const payload = {
      type: "step.progress",
      sessionId,
      turnId,
      ...(stepId && { stepId }),
      ...(statusText && { statusText }),
      ...(includeOutline && currentOutline?.length && { outline: cloneOutline(currentOutline) }),
      ...(includeOutline && currentOutlineTheme && { outlineTheme: cloneOutlineTheme(currentOutlineTheme) }),
    };
    if (!payload.statusText && !payload.outline && !payload.outlineTheme) return;
    publish(payload);
  }

  function endActiveStage({ detail, failed = false, hideLabel = false } = {}) {
    const stage = activeStage;
    if (!stage) return;
    activeStage = null;
    cancelStageTimer(stage);

    const reasoning = formatScopedReasoning(stage.scopeOrder, stage.scopeText).trim();
    const boundedReasoning = reasoning
      ? reasoning.slice(0, MAX_REASONING_CHARS).replace(/[\uD800-\uDBFF]$/, "")
      : undefined;
    const label = hideLabel ? "" : cleanText(copy.final(stage.label, failed, detail));
    if (stage.stepId === baseStepId) baseStepClosed = true;
    const persistOutline = outlineDirty && currentOutline?.length ? cloneOutline(currentOutline) : undefined;
    const persistOutlineTheme = outlineDirty && currentOutlineTheme ? cloneOutlineTheme(currentOutlineTheme) : undefined;
    if (persistOutline || persistOutlineTheme) outlineDirty = false;
    lastClosedStepId = stage.stepId;
    lastClosedStage = { key: stage.key, label: stage.label };

    store.append(sessionId, {
      type: "step.end",
      payload: {
        turnId,
        stepId: stage.stepId,
        ...(boundedReasoning && { reasoning: boundedReasoning }),
        ...(label && { label }),
        ...(persistOutline && { outline: persistOutline }),
        ...(persistOutlineTheme && { outlineTheme: persistOutlineTheme }),
        ...(failed && { failed: true }),
      },
    });
  }

  function openStage(stageKey, wrapper = false) {
    if (!wrapper) closeBaseStep();
    const stepId = wrapper ? baseStepId : `${baseStepId}:gen:${++stageSeq}`;
    const label = copy.label(stageKey);
    const stage = {
      key: stageKey,
      stepId,
      label,
      statusText: "",
      attemptId: randomUUID(),
      scopeOrder: [],
      scopeText: new Map(),
      scopePendingHigh: new Map(),
      rawChars: 0,
      lastPublished: "",
      flushTimer: undefined,
    };
    activeStage = stage;
    if (!wrapper) store.append(sessionId, {
      type: "step.start",
      payload: { turnId, stepId, label },
    });
    return stage;
  }

  function applyOutline(rawOutline) {
    if (!rawOutline || typeof rawOutline !== "object" || !Array.isArray(rawOutline.slides)) return false;
    const existingBySlide = new Map((currentOutline ?? []).map(page => [page.slide, page]));
    const pages = rawOutline.slides
      .map(page => {
        const slide = page?.slide;
        const title = cleanText(page?.headline || page?.title, 200);
        if (!Number.isSafeInteger(slide) || slide < 1 || !title) return null;
        const prev = existingBySlide.get(slide);
        const role = cleanText(page.role, 40) || prev?.role;
        const takeaway = cleanText(page.takeaway || page.subtitle, 300) || prev?.takeaway;
        const form = cleanText(page.form, 40) || prev?.form;
        const image = cleanText(page.image, 60) || prev?.image;
        const chartTitle = cleanText(page.chartTitle, 160) || prev?.chartTitle;
        const chartKind = cleanText(page.chartKind, 40) || prev?.chartKind;
        const bullets = Array.isArray(page.bullets)
          ? page.bullets.slice(0, 7).map(text => cleanText(text, 600)).filter(Boolean)
          : (prev?.bullets ?? []);
        const sections = Array.isArray(page.sections)
          ? page.sections
              .slice(0, 4)
              .map(sec => {
                if (!sec || typeof sec !== "object") return null;
                const heading = cleanText(sec.heading, 120);
                const detail = cleanText(sec.detail, 260);
                if (!heading) return null;
                return { heading, ...(detail && { detail }) };
              })
              .filter(Boolean)
          : (prev?.sections ?? []);
        const metrics = Array.isArray(page.metrics)
          ? page.metrics
              .slice(0, 4)
              .map(metric => {
                if (!metric || typeof metric !== "object") return null;
                const label = cleanText(metric.label, 80);
                const value = cleanText(metric.value, 60);
                const note = cleanText(metric.note, 120);
                if (!label && !value) return null;
                return { label, value, ...(note && { note }) };
              })
              .filter(Boolean)
          : (prev?.metrics ?? []);
        return {
          slide,
          title,
          state: prev?.state ?? "queued",
          ...(role && { role }),
          ...(takeaway && { takeaway }),
          ...(form && { form }),
          ...(image && { image }),
          ...(bullets.length && { bullets }),
          ...(sections.length && { sections }),
          ...(metrics.length && { metrics }),
          ...(chartTitle && { chartTitle }),
          ...(chartKind && { chartKind }),
        };
      })
      .filter(Boolean);
    if (!pages.length) return false;
    currentOutline = pages;
    const nextTheme = sanitizeOutlineTheme(rawOutline.theme);
    if (nextTheme) currentOutlineTheme = nextTheme;
    outlineDirty = true;
    publishStepProgress({ stepId: activeStage?.stepId, includeOutline: true });
    return true;
  }

  function applySlideState(slideState) {
    if (!slideState || typeof slideState !== "object") return false;
    const slide = slideState.slide;
    const state = mapSlideState(slideState.state);
    if (!Number.isSafeInteger(slide) || slide < 1 || !state) return false;
    if (!currentOutline) currentOutline = [];
    const existing = currentOutline.find(page => page.slide === slide);
    if (existing) {
      if (existing.state === state) return false;
      existing.state = state;
    } else {
      currentOutline.push({ slide, title: copy.slide(slide), state });
      currentOutline.sort((a, b) => a.slide - b.slide);
    }
    outlineDirty = true;
    return true;
  }

  function applySheetState(sheetState) {
    if (!Array.isArray(sheetState) || !sheetState.length) return false;
    const pages = sheetState
      .map((sheet, idx) => {
        if (!sheet || typeof sheet !== "object") return null;
        const slide = Number.isSafeInteger(sheet.index) && sheet.index >= 1 ? sheet.index : idx + 1;
        const title = cleanText(sheet.name, 200) || copy.sheet(slide);
        const state = mapSlideState(sheet.state) ?? "queued";
        return { slide, title, state };
      })
      .filter(Boolean);
    if (!pages.length) return false;
    currentOutline = pages;
    outlineDirty = true;
    return true;
  }

  function appendStageReasoning(stage, delta, rawScope) {
    if (!delta || stage.rawChars >= MAX_REASONING_CHARS) return;
    const scope = cleanText(rawScope, 80);
    if (!stage.scopeText.has(scope)) {
      stage.scopeOrder.push(scope);
      stage.scopeText.set(scope, "");
    }
    const remaining = MAX_REASONING_CHARS - stage.rawChars;
    const existing = stage.scopeText.get(scope) ?? "";
    const pendingHigh = stage.scopePendingHigh.get(scope) ?? "";
    const { appended, pendingHigh: nextPending } = appendSurrogateSafe(existing, pendingHigh, delta, existing.length + remaining);
    if (nextPending) stage.scopePendingHigh.set(scope, nextPending);
    else stage.scopePendingHigh.delete(scope);
    if (!appended) return;
    stage.scopeText.set(scope, existing + appended);
    stage.rawChars += appended.length;
    scheduleReasoningFlush(stage);
  }

  return {
    onOutline(rawOutline) {
      if (finished) return;
      applyOutline(rawOutline);
    },

    onProgress(event) {
      if (finished || !event || typeof event !== "object") return;
      const presentation = copy.presentationPhase(event);
      if (presentation?.total > 0) presentationTotal = presentation.total;
      const extendsPresentation =
        (event.step === "generate_llm" &&
          (activeStage?.key === "svg_design_brief" || activeStage?.key === "svg_design_draw")) ||
        (event.step === "assemble" && activeStage?.key === "svg_design_assemble");
      const stageKey = presentation?.key || (extendsPresentation ? activeStage.key : cleanText(event.step, 80)) ||
        activeStage?.key || "generate";
      const status = typeof event.status === "string" ? event.status.trim().toLowerCase() : "";
      const reasoningDelta = typeof event.reasoningDelta === "string" ? event.reasoningDelta : "";
      const reasoningScope = copy.scope(event.reasoningScope);

      let outlineChanged = false;
      if (event.slideState) outlineChanged = applySlideState(event.slideState) || outlineChanged;
      if (event.sheetState) outlineChanged = applySheetState(event.sheetState) || outlineChanged;

      const wrapper = wrappers.has(stageKey);
      const terminal = status === "completed" || status === "failed";
      if (hidden.has(stageKey) || stageKey.endsWith(".trace") || (wrapper && stageSeq > 0)) {
        if (reasoningDelta && activeStage) appendStageReasoning(activeStage, reasoningDelta, reasoningScope);
        const detail = wrapper && activeStage && !activeStage.key.startsWith("svg_design_") ? cleanText(copy.detail(event)) : "";
        const changed = detail && detail !== activeStage.statusText;
        if (changed) activeStage.statusText = detail;
        if (changed || outlineChanged) {
          publishStepProgress({ stepId: activeStage?.stepId, statusText: changed ? detail : undefined, includeOutline: outlineChanged });
        }
        return;
      }
      const pureDelta = reasoningDelta && !event.content && !event.activeContent && !terminal;
      const label = copy.label(stageKey);
      if (!activeStage && !wrapper && terminal &&
          (lastClosedStage?.key === stageKey || lastClosedStage?.label === label)) {
        if (outlineChanged) publishStepProgress({ stepId: lastClosedStepId, includeOutline: true });
        return;
      }
      if (activeStage && activeStage.key !== stageKey && activeStage.label !== label &&
          !pureDelta && !(wrapper && activeStage.stepId === baseStepId)) {
        endActiveStage({ hideLabel: activeStage.stepId === baseStepId });
      }
      const stage = activeStage ?? openStage(stageKey, wrapper);
      if (reasoningDelta) appendStageReasoning(stage, reasoningDelta, reasoningScope);
      const detail = cleanText(stageKey === "svg_design_draw" && event.slideState && presentationTotal && currentOutline
        ? copy.presentationProgress(currentOutline, presentationTotal)
        : copy.detail(event));
      if (terminal && !wrapper) {
        endActiveStage({ detail, failed: status === "failed" });
        return;
      }
      // The base step doubles as a provisional wrapper. Name it in the journal
      // only at finish, once we know it didn't just surround real sub-stages.
      if (wrapper && terminal) {
        stage.finalDetail = detail;
        stage.failed = status === "failed";
      }
      const keepDetail = event.heartbeat || stageKey === "svg_design_draw" ||
        (stageKey === "generate_llm" && !event.content && !event.activeContent);
      const nextStatus = detail || (keepDetail && stage.statusText) || stage.label;
      const statusChanged = !pureDelta && nextStatus !== stage.statusText;
      if (statusChanged) stage.statusText = nextStatus;
      if (statusChanged || outlineChanged || event.heartbeat) {
        publishStepProgress({
          stepId: stage.stepId,
          statusText: statusChanged || event.heartbeat ? stage.statusText : undefined,
          includeOutline: outlineChanged,
        });
      }
    },

    finish({ failed = false } = {}) {
      if (finished) return;
      finished = true;
      if (activeStage) {
        endActiveStage({ failed: failed || activeStage.failed, detail: activeStage.finalDetail });
      } else if (outlineDirty && (currentOutline?.length || currentOutlineTheme)) {
        outlineDirty = false;
        const targetStepId = lastClosedStepId ?? baseStepId;
        if (!lastClosedStepId) baseStepClosed = true;
        store.append(sessionId, {
          type: "step.end",
          payload: {
            turnId,
            stepId: targetStepId,
            ...(currentOutline?.length && { outline: cloneOutline(currentOutline) }),
            ...(currentOutlineTheme && { outlineTheme: cloneOutlineTheme(currentOutlineTheme) }),
            ...(failed && { failed: true }),
          },
        });
      }
      if (ownsBaseStep) closeBaseStep();
    },
  };
}
