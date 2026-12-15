import { executeWorkbookTool } from "./sheet-workbook-executor.mjs";
import { createSheetLiveStage } from "./sheet-live-stage.mjs";
import { createWordLiveStage } from "./word-live-stage.mjs";
import {
  clearLivePresentationSlide,
  drawLivePresentationSlide,
  installLiveStageAttentionAlignment,
  installPresentationSvgSlideHost,
  resetLivePresentation,
  seedLivePresentationPlaceholders,
} from "./svg-slide-host.mjs";

const parentOrigin = "https://workspace.officedex.local";
const sessionId = new URLSearchParams(globalThis.location?.search).get("session");
let documentPort;
let activeEditor;
let activeBridge;
let printing = false;
let clearPrintView;

function mediaReadUrl(reference) {
  const prefix = `${location.origin}/host/media?`;
  if (typeof reference === "string" && reference.startsWith(prefix)) {
    const url = new URL(reference);
    if (url.searchParams.get("session") === sessionId && url.searchParams.has("reference") &&
        url.searchParams.get("purpose") === "display") return reference;
  }
  return prefix + new URLSearchParams({ session: sessionId, reference, purpose: "display" });
}

// The input probe reads the committed cell through the same public model as print.
export function readSheetCell(row, column) {
  const sheet = activeEditor.api.sheet.workbook.getActiveWorksheet();
  const cell = row === undefined ? sheet.getActiveCell() : sheet.getCell(row, column);
  return cell && { row: cell.row, column: cell.column, text: cell.getCellText() };
}

export function readSheetContent() {
  return activeEditor.api.sheet.content.getContent();
}

/** Read-only Office.js probe returning live shape IDs and types on a presentation slide. */
export async function inspectPresentationSlide(slideNumber) {
  if (!activeEditor || activeEditor.suite !== "presentation") {
    throw new Error("No active presentation editor");
  }
  return activeEditor.api.presentation.getJsApi().PowerPoint.run(async context => {
    const slides = context.presentation.slides;
    const count = slides.getCount();
    await context.sync();
    if (!Number.isInteger(slideNumber) || slideNumber < 1 || slideNumber > count.value) {
      return { slideCount: count.value, shapes: [] };
    }
    const targetSlide = slides.getItemAt(slideNumber - 1);
    targetSlide.shapes.load("items/id,name,type");
    await context.sync();
    const items = Array.isArray(targetSlide.shapes.items) ? targetSlide.shapes.items : [];
    return {
      slideCount: count.value,
      shapes: items.map(shape => ({
        id: String(shape.id ?? ""),
        name: String(shape.name ?? ""),
        type: String(shape.type ?? ""),
      })),
    };
  });
}

export async function printDocument() {
  if (printing) return;
  if (!activeEditor) throw new Error("Wait for the editor to finish opening.");
  printing = true;
  clearPrintView?.();
  let pages;
  function cleanup() {
    pages?.remove();
    document.body.classList.remove("printing-pages");
    window.removeEventListener("afterprint", cleanup);
    clearPrintView = undefined;
  }
  try {
    if (activeEditor.suite !== "document") {
      const { preparePrintPages } = await import("/print-pages.mjs");
      pages = await preparePrintPages(activeEditor);
      document.body.append(pages);
      await Promise.all(Array.from(pages.querySelectorAll("img"), image => image.decode()));
      document.body.classList.add("printing-pages");
    }
    clearPrintView = cleanup;
    window.addEventListener("afterprint", cleanup, { once: true });
    window.print();
  } catch (error) {
    cleanup();
    throw error;
  } finally {
    printing = false;
  }
}
const pendingCalls = new Map();

export function reportLiveStageProgress(payload) {
  return call("reportStageProgress", payload);
}

export function createPortCallError(data) {
  const err = new Error(data?.error || "Editor port call failed");
  if (typeof data?.errorCode === "string" && data.errorCode) err.code = data.errorCode;
  if (data?.untouched === true) err.untouched = true;
  if (data?.coverAckTimeout === true) err.coverAckTimeout = true;
  return err;
}

export function toolbarOptions(mode, suite, catalog) {
  if (mode === "full") return undefined;
  if (mode !== "compact") throw new Error("Unknown toolbar mode");
  // rc.22 rejects toolbar at creation. Keep its live document and undo history
  // intact. Resource catalogs bind this component to its verified digest.
  if (suite === "presentation" && catalog?.files["ppt/ppt-sdk/code/sdk-66561b0e.js"] ===
      "sha256-MV9bcn61N8VgVKldelHEK2iMMr4tEtF5HNKqy8EI7H4=") {
    throw new Error("Compact toolbar unavailable in the current Presentation SDK");
  }
  return { features: { undo: { hidden: true }, redo: { hidden: true } } };
}

const WRITER_FIT_WIDTH_HYSTERESIS_PX = 4;

/**
 * Decides the next Writer adaptive fit-page-width action for a container resize
 * or zoom update. Narrow / split-pane viewports stay in native fit-page-width,
 * while wide viewports cap at `maxPercent` (default 100%) so text does not
 * scale past 100%. Once `mode` enters `"user-manual"`, auto-zoom yields forever.
 */
export function decideWriterFitWidthAction({
  mode,
  containerWidth,
  currentPercent,
  thresholdWidth,
  maxPercent = 100,
}) {
  if (mode === "user-manual" || !Number.isFinite(containerWidth) || containerWidth <= 0) {
    return { action: "none", nextMode: mode, nextThresholdWidth: thresholdWidth };
  }
  if (mode === "init") {
    return { action: "fit-page-width", nextMode: "fit-width", nextThresholdWidth: thresholdWidth };
  }
  if (mode === "fit-width") {
    if (Number.isFinite(currentPercent) && currentPercent > 0) {
      const nextThresholdWidth = Math.round((containerWidth * maxPercent) / currentPercent);
      if (currentPercent > maxPercent) {
        return { action: "cap-percent", nextMode: "capped-100", nextThresholdWidth };
      }
      return { action: "none", nextMode: "fit-width", nextThresholdWidth };
    }
    return { action: "none", nextMode: "fit-width", nextThresholdWidth: thresholdWidth };
  }
  if (mode === "capped-100") {
    if (thresholdWidth !== null && containerWidth < thresholdWidth - WRITER_FIT_WIDTH_HYSTERESIS_PX) {
      return { action: "fit-page-width", nextMode: "fit-width", nextThresholdWidth: thresholdWidth };
    }
    return { action: "none", nextMode: "capped-100", nextThresholdWidth: thresholdWidth };
  }
  return { action: "none", nextMode: mode, nextThresholdWidth: thresholdWidth };
}

function nextUiFrame(win) {
  return new Promise(resolve => {
    if (typeof win?.requestAnimationFrame === "function") win.requestAnimationFrame(() => resolve());
    else setTimeout(resolve, 16);
  });
}

async function withSilentUi(doc, fn) {
  const root = doc?.documentElement;
  if (!root) return fn();
  const prevDepth = Number(root.dataset.officedexSilentUiDepth ?? 0);
  root.dataset.officedexSilentUiDepth = String(prevDepth + 1);
  root.dataset.officedexSilentUi = "true";
  const prevFocus = doc.activeElement;
  try {
    return await fn();
  } finally {
    const active = doc.activeElement;
    if (active && active !== prevFocus && active !== doc.body) {
      if (prevFocus && prevFocus !== doc.body && prevFocus.isConnected && typeof prevFocus.focus === "function") {
        prevFocus.focus({ preventScroll: true });
      } else if (typeof active.blur === "function") {
        active.blur();
      }
    }
    const remaining = Math.max(0, Number(root.dataset.officedexSilentUiDepth ?? 1) - 1);
    if (remaining === 0) {
      delete root.dataset.officedexSilentUi;
      delete root.dataset.officedexSilentUiDepth;
    } else {
      root.dataset.officedexSilentUiDepth = String(remaining);
    }
  }
}

function isSingleLineRibbon(container) {
  const body = container?.querySelector?.(".toolbar-ribbon-body");
  if (!body) return false;
  if (body.getAttribute("data-toolbar-variant") === "single-line") return true;
  return Boolean(container.querySelector(".toolbar-root--single-line"));
}

/**
 * Switches the mounted @shimo/suite-components-toolbar-kit ribbon to its native
 * single-line layout without flashing the layout-switch popover.
 */
export async function applySingleLineToolbar(container, { signal, timeoutMs = 3000 } = {}) {
  const doc = container?.ownerDocument;
  const win = doc?.defaultView;
  if (!doc || signal?.aborted || container.childElementCount === 0) return false;
  const deadline = Date.now() + timeoutMs;
  while (
    !signal?.aborted &&
    !isSingleLineRibbon(container) &&
    !(container.querySelector('[data-role="toolbar-extra-menu"]') ?? doc.querySelector('[data-role="toolbar-extra-menu"]')) &&
    Date.now() < deadline
  ) {
    await nextUiFrame(win);
  }
  if (signal?.aborted) return false;
  if (isSingleLineRibbon(container)) return true;
  const trigger = container.querySelector('[data-role="toolbar-extra-menu"]') ??
    doc.querySelector('[data-role="toolbar-extra-menu"]');
  if (!trigger || trigger.disabled) return false;
  return withSilentUi(doc, async () => {
    const optionSelector = '[data-role="toolbar-ribbon-layout-switch-menu-layout-option"][data-layout="single-line"]';
    let option = doc.querySelector(optionSelector);
    const openedByUs = !option;
    if (openedByUs) trigger.click();
    for (let attempt = 0; attempt < 4 && !option && !signal?.aborted; attempt++) {
      await nextUiFrame(win);
      option = doc.querySelector(optionSelector);
    }
    if (option && !signal?.aborted) {
      option.click();
      await nextUiFrame(win);
    } else if (openedByUs && doc.querySelector('[data-role="toolbar-ribbon-layout-switch-menu"]')) {
      trigger.click();
      await nextUiFrame(win);
    }
    return isSingleLineRibbon(container);
  });
}

function parseZoomPercent(text) {
  if (typeof text !== "string") return null;
  const match = text.match(/(\d+)\s*%/);
  return match ? Number(match[1]) : null;
}

function readWriterZoomPercent(container) {
  const el = container?.querySelector?.('[data-testid="statusbar.zoom.value"]');
  return parseZoomPercent(el?.textContent);
}

async function selectWriterZoomMenuItem(container, target, signal) {
  const doc = container?.ownerDocument;
  const win = doc?.defaultView;
  if (!doc || signal?.aborted) return false;
  const trigger = container.querySelector('[data-testid="statusbar.zoom.value"]');
  if (!trigger || trigger.disabled) return false;
  return withSilentUi(doc, async () => {
    const panelSelector = '[data-role="zoom-dropdown-panel"]';
    let panel = doc.querySelector(panelSelector);
    const openedByUs = !panel;
    if (openedByUs) trigger.click();
    for (let attempt = 0; attempt < 4 && !panel && !signal?.aborted; attempt++) {
      await nextUiFrame(win);
      panel = doc.querySelector(panelSelector);
    }
    if (!panel || signal?.aborted) return false;
    const items = [...panel.querySelectorAll('[data-testid="statusbar.zoom.menu.item"]')];
    let item;
    if (target === "fit-page-width") {
      // WriterZoomDropdown always places fit-page-width second-to-last, right before fit-whole-page.
      item = items.length >= 2 ? items[items.length - 2] : undefined;
    } else if (target === "cap-percent") {
      item = items.find(entry => /^100\s*%$/.test(entry.textContent?.trim() ?? ""));
    }
    if (item && !item.disabled && item.getAttribute("aria-disabled") !== "true") {
      item.click();
      await nextUiFrame(win);
      return true;
    }
    if (openedByUs && doc.querySelector(panelSelector)) {
      trigger.click();
      await nextUiFrame(win);
    }
    return false;
  });
}

/**
 * Initializes Writer to fit-page-width capped at 100%, keeping it responsive
 * to container width changes (e.g. toggling sidebars or resizing the window)
 * until the user explicitly adjusts zoom.
 */
export async function installWriterAdaptiveFitWidthZoom(container, { signal, maxPercent = 100, timeoutMs = 2000 } = {}) {
  const doc = container?.ownerDocument;
  const win = doc?.defaultView;
  if (!doc || signal?.aborted || container.childElementCount === 0) return () => {};
  const deadline = Date.now() + timeoutMs;
  while (!signal?.aborted && !container.querySelector('[data-testid="statusbar.zoom.value"]') && Date.now() < deadline) {
    await nextUiFrame(win);
  }
  if (signal?.aborted || !container.querySelector('[data-testid="statusbar.zoom.value"]')) return () => {};

  let disposed = false;
  let mode = "init";
  let thresholdWidth = null;
  let applyingAutoZoom = false;
  let scheduled = false;
  let resizeObserver;
  let zoomObserver;

  const isUserZoomControl = target => Boolean(
    target?.closest?.('[data-testid^="statusbar.zoom"], [data-role="zoom-dropdown-panel"], [data-item-id*="zoom"]'),
  );
  const stopObserving = () => {
    resizeObserver?.disconnect();
    resizeObserver = undefined;
    zoomObserver?.disconnect();
    zoomObserver = undefined;
  };
  const enterUserManual = () => {
    mode = "user-manual";
    stopObserving();
  };
  const onPointerOrKey = event => {
    if (disposed || applyingAutoZoom) return;
    if (event.type === "keydown" && (event.ctrlKey || event.metaKey) &&
        ["+", "=", "-", "_", "0"].includes(event.key)) {
      enterUserManual();
      return;
    }
    if (isUserZoomControl(event.target)) enterUserManual();
  };
  const onWheel = event => {
    if (disposed || applyingAutoZoom) return;
    if (event.ctrlKey || event.metaKey) enterUserManual();
  };

  const runAction = async action => {
    applyingAutoZoom = true;
    try {
      return await selectWriterZoomMenuItem(container, action, signal);
    } finally {
      await nextUiFrame(win);
      applyingAutoZoom = false;
    }
  };

  const reconcile = async () => {
    if (disposed || signal?.aborted || applyingAutoZoom || mode === "user-manual") return;
    const containerWidth = container.clientWidth || Math.round(container.getBoundingClientRect().width);
    const currentPercent = readWriterZoomPercent(container);
    const decision = decideWriterFitWidthAction({
      mode,
      containerWidth,
      currentPercent,
      thresholdWidth,
      maxPercent,
    });
    thresholdWidth = decision.nextThresholdWidth;
    if (decision.action === "none") {
      mode = decision.nextMode;
      return;
    }
    const ok = await runAction(decision.action);
    if (disposed || signal?.aborted || mode === "user-manual") return;
    if (ok) {
      mode = decision.nextMode;
      // After switching to fit-page-width, inspect the settled percent so wide
      // viewports cap immediately at 100% rather than waiting for another resize.
      if (decision.action === "fit-page-width") {
        await nextUiFrame(win);
        await nextUiFrame(win);
        if (!disposed && !signal?.aborted && mode === "fit-width") {
          const settledPercent = readWriterZoomPercent(container);
          const settledWidth = container.clientWidth || Math.round(container.getBoundingClientRect().width);
          const followUp = decideWriterFitWidthAction({
            mode,
            containerWidth: settledWidth,
            currentPercent: settledPercent,
            thresholdWidth,
            maxPercent,
          });
          thresholdWidth = followUp.nextThresholdWidth;
          if (followUp.action === "cap-percent") {
            const capped = await runAction("cap-percent");
            if (!disposed && !signal?.aborted && capped && mode !== "user-manual") mode = "capped-100";
          }
        }
      }
    }
  };

  const scheduleReconcile = () => {
    if (disposed || scheduled || mode === "user-manual") return;
    scheduled = true;
    void nextUiFrame(win).then(() => {
      scheduled = false;
      return reconcile();
    });
  };

  doc.addEventListener("pointerdown", onPointerOrKey, true);
  doc.addEventListener("keydown", onPointerOrKey, true);
  doc.addEventListener("wheel", onWheel, { capture: true, passive: true });

  const zoomValueEl = container.querySelector('[data-testid="statusbar.zoom.value"]');
  if (typeof win?.ResizeObserver === "function") {
    resizeObserver = new win.ResizeObserver(() => scheduleReconcile());
    resizeObserver.observe(container);
  }
  if (zoomValueEl && typeof win?.MutationObserver === "function") {
    zoomObserver = new win.MutationObserver(() => {
      if (disposed || applyingAutoZoom || mode === "user-manual") return;
      const percent = readWriterZoomPercent(container);
      if (mode === "capped-100" && percent !== null && percent !== maxPercent) {
        enterUserManual();
        return;
      }
      if (mode === "fit-width") scheduleReconcile();
    });
    zoomObserver.observe(zoomValueEl, { characterData: true, childList: true, subtree: true });
  }

  // Initial pass: retry briefly if Writer's layout has not enabled fit-page-width yet.
  for (let attempt = 0; attempt < 8 && !disposed && !signal?.aborted && mode === "init"; attempt++) {
    await reconcile();
    if (mode === "init") await nextUiFrame(win);
  }

  return () => {
    if (disposed) return;
    disposed = true;
    stopObserving();
    doc.removeEventListener("pointerdown", onPointerOrKey, true);
    doc.removeEventListener("keydown", onPointerOrKey, true);
    doc.removeEventListener("wheel", onWheel, true);
  };
}

export async function installEditorViewportDefaults(container, suite, { signal } = {}) {
  if (suite === "document" || suite === "presentation" || suite === "sheet") {
    await applySingleLineToolbar(container, { signal });
  }
  if (suite === "document") {
    return installWriterAdaptiveFitWidthZoom(container, { signal });
  }
  return () => {};
}

const unchanged = () => ({ noChanges: true });
const changed = () => ({ noChanges: false });
const uncertainEdit = () => ({
  uncertain: true,
  retryable: false,
  reason: "The edit may have changed the document. Inspect it and reopen the editor before making another agent edit.",
});
class UnconfirmedEditorMutation extends Error {}
const editablePresentationShapes = new Set(["TextBox", "Placeholder", "GeometricShape"]);

function sheetRange(sheet, bounds) {
  if (bounds.row + bounds.rowCount > sheet.rowCount || bounds.column + bounds.columnCount > sheet.columnCount) {
    throw new Error("Worksheet range is out of bounds");
  }
  const range = sheet.getRange({ type: "cells", ...bounds });
  if (!range) throw new Error("Invalid worksheet range");
  return range;
}

function sheetSnapshot(sheet, bounds, limit = 10_000) {
  if (!bounds) return { sheetId: sheet.id, sheetName: sheet.name, range: null, data: [], truncated: false };
  const { row, column, rowCount, columnCount, address } = bounds;
  const columns = Math.min(columnCount, limit);
  const rows = Math.min(rowCount, Math.floor(limit / columns));
  const sample = sheetRange(sheet, { row, column, rowCount: rows, columnCount: columns });
  return { sheetId: sheet.id, sheetName: sheet.name,
    range: { row, column, rowCount, columnCount, address: address ?? sample.address },
    data: sample.getData(), truncated: rows !== rowCount || columns !== columnCount };
}

async function imageFile({ mime, dataBase64 }, ownerWindow) {
  const extensions = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif" };
  const extension = Object.hasOwn(extensions, mime) ? extensions[mime] : undefined;
  if (!extension || typeof dataBase64 !== "string" || dataBase64.length > 5_592_408) throw new Error("Invalid sheet image");
  const bytes = Uint8Array.from(atob(dataBase64), c => c.charCodeAt(0));
  const startsWith = signature => signature.every((byte, index) => bytes[index] === byte);
  const correctFormat = extension === "png" ? startsWith([137, 80, 78, 71, 13, 10, 26, 10]) :
    extension === "jpg" ? startsWith([255, 216, 255]) :
    startsWith([71, 73, 70, 56, 55, 97]) || startsWith([71, 73, 70, 56, 57, 97]);
  if (!correctFormat || bytes.length > 4 * 1024 * 1024) throw new Error("Image bytes do not match the supported image format");
  const file = new ownerWindow.File([bytes], `officedex-${crypto.randomUUID()}.${extension}`, { type: mime });
  const bitmap = await ownerWindow.createImageBitmap(file);
  bitmap.close();
  return file;
}

async function editWord(word, tool, { find, text, expectedText }, markMutation) {
  const didChange = await word.run(async context => {
    let range;
    if (tool === "word.replaceExact") {
      if (typeof find !== "string" || find.length === 0 || find.length > 255) throw new Error("Invalid exact Word search text");
      const body = context.document.body.getRange("Content");
      body.load("text");
      await context.sync();
      const start = body.text.indexOf(find);
      if (start === -1) return false;
      if (body.text.indexOf(find, start + 1) !== -1) throw new Error("Exact Word text is ambiguous. Select the intended occurrence.");
      if (find === text) return false;
      // Writer's public subrange offsets count code points, while indexOf counts UTF-16 units.
      range = body.getSubrange([...body.text.slice(0, start)].length, [...find].length);
      range.load("text");
      await context.sync();
      if (range.text !== find) throw new Error("Word could not verify the exact replacement range");
    } else {
      range = context.document.getSelection();
      range.load("text");
      await context.sync();
      if (expectedText !== undefined && range.text !== expectedText) return false;
    }
    if (range.text === text || (!range.text && text === "")) return false;
    markMutation();
    range.insertText(text, "Replace");
    await context.sync();
    return true;
  });
  return { noChanges: !didChange };
}

export async function locateReview(editor, { location, text }) {
  if (location?.kind === "word" && editor.suite === "document" && typeof text === "string" && text.length <= 12_000) {
    return editor.api.writer.Word.run(async context => {
      const body = context.document.body.getRange("Content");
      body.load("text");
      await context.sync();
      const lines = body.text.split(/\r\n|\r|\n/);
      const candidate = lines[location.paragraph - 1];
      const normalized = value => value?.replace(/[\t ]+/g, " ").trim();
      const same = value => normalized(value) === normalized(text);
      const matches = lines.flatMap((line, index) => same(line) ? [index] : []);
      const index = matches.length === 1 ? matches[0] :
        same(candidate) && Number.isInteger(location.paragraph) ? location.paragraph - 1 : -1;
      if (index < 0) throw new Error("The reviewed paragraph could not be located in the current document.");
      const offset = [...body.text.matchAll(/\r\n|\r|\n/g)][index - 1];
      const start = offset ? offset.index + offset[0].length : 0;
      body.getSubrange([...body.text.slice(0, start)].length, [...lines[index]].length).select();
      await context.sync();
    });
  }
  if (location?.kind === "slides" && editor.suite === "presentation" && Number.isInteger(location.slide) &&
      location.slide > 0 && typeof location.shapeId === "string") {
    return editor.api.presentation.getJsApi().PowerPoint.run(async context => {
      const presentation = context.presentation;
      const slide = presentation.slides.getItemAt(location.slide - 1);
      slide.load("id");
      slide.shapes.load("items/id,name,type");
      await context.sync();
      const shape = slide.shapes.items.find(entry => entry.id === location.shapeId && entry.name === location.shape) ??
        (slide.shapes.items.filter(entry => entry.name === location.shape).length === 1 ?
          slide.shapes.items.find(entry => entry.name === location.shape) : undefined);
      if (!shape) throw new Error("The reviewed shape is unavailable.");
      presentation.setSelectedSlides([slide.id]);
      await context.sync();
      presentation.setSelectedShapes([shape.id]);
      await context.sync();
    });
  }
  if (location?.kind === "sheet" && editor.suite === "sheet" && typeof location.sheet === "string" &&
      /^[A-Z]{1,3}[1-9]\d{0,6}$/.test(location.address)) {
    const [, letters, digits] = /^([A-Z]+)(\d+)$/.exec(location.address);
    const row = Number(digits) - 1;
    const column = [...letters].reduce((index, letter) => index * 26 + letter.charCodeAt(0) - 64, 0) - 1;
    const workbook = editor.api.sheet.workbook;
    const sheet = workbook.getWorksheets().find(entry => entry.name === location.sheet);
    if (!sheet) throw new Error("The reviewed worksheet is unavailable.");
    const range = sheetRange(sheet, { row, column, rowCount: 1, columnCount: 1 });
    workbook.setActiveWorksheet(sheet.id);
    range.select();
    return;
  }
  throw new Error("This review location is unavailable in the current editor.");
}

async function replayPresentationStep(api, { slide: number, background, shape: item, image, seq }) {
  if (!Number.isInteger(number) || number < 1 || number > 8 || !Number.isInteger(seq)) {
    throw new Error("Invalid recorded slide");
  }
  await api.getJsApi().PowerPoint.run(async context => {
    const presentation = context.presentation;
    const slides = presentation.slides;
    const count = slides.getCount();
    await context.sync();
    if (number > count.value + 1) throw new Error("Recording skipped a slide");
    if (number > count.value) {
      slides.add();
      await context.sync();
    }
    const slide = slides.getItemAt(number - 1);
    if (background) {
      slide.load("id");
      await context.sync();
      slide.background.fill.setSolidFill({ color: background });
      presentation.setSelectedSlides([slide.id]);
    }
    if (item) {
      const { kind, left, top, width, height } = item;
      const position = { left, top, width, height };
      let shape;
      if (kind === "text") {
        shape = slide.shapes.addTextBox(item.text, position);
        shape.fill.clear();
        const frame = shape.textFrame;
        frame.leftMargin = frame.rightMargin = frame.topMargin = frame.bottomMargin = 0;
        frame.wordWrap = true;
        const range = frame.textRange;
        range.font.name = "Aptos";
        if (item.size) range.font.size = item.size;
        range.font.bold = item.bold === true;
        if (item.color) range.font.color = item.color;
        if (item.align === "center" || item.align === "right") {
          range.paragraphFormat.horizontalAlignment = item.align === "center" ? "Center" : "Right";
        }
      } else if (kind === "rect" || kind === "ellipse" || kind === "picture") {
        shape = slide.shapes.addGeometricShape(kind === "ellipse" ? "Ellipse" : "Rectangle", position);
        if (kind === "picture" && image) shape.fill.setImage(image);
        else if (item.fill) shape.fill.setSolidColor(item.fill);
      } else {
        throw new Error("Unknown recorded shape");
      }
      shape.name = `${item.role || kind}-live-${seq}`;
      if (item.weight > 0 && item.line) {
        shape.lineFormat.color = item.line;
        shape.lineFormat.weight = item.weight;
      } else shape.lineFormat.visible = false;
    }
    await context.sync();
  });
}

// Load one level per sync. Keep the SDK's group-scoped objects for writes:
// slide.shapes.getItem(childId) cannot address a group member.
async function presentationShapes(context, slides, geometry) {
  const rows = slides.map(slide => ({ slide, ids: new Set(), children: [] }));
  let level = rows.map(row => ({ row, collection: row.slide.shapes, children: row.children }));
  for (let depth = 0; level.length; depth++) {
    if (depth > 32) return { inspectionError: "traversal_limit" };
    for (const { collection } of level) {
      collection.load(geometry ? "items/id,name,type,left,top,width,height" : "items/id,type");
    }
    await context.sync();
    const next = [];
    for (const { row, collection, children, parentId } of level) {
      if (row.ids.size + collection.items.length > 10_000) return { inspectionError: "traversal_limit" };
      for (const shape of collection.items) {
        const id = shape.id;
        if (!id?.trim() || id.length > 256 || id !== id.trim() || row.ids.has(id)) {
          return { inspectionError: "ambiguous_shape_id" };
        }
        row.ids.add(id);
        const item = { shape, parentId, children: [] };
        children.push(item);
        if (shape.type === "Group") {
          next.push({ row, collection: shape.group.shapes, children: item.children, parentId: id });
        }
      }
    }
    level = next;
  }
  function flatten(items, out) {
    for (const item of items) {
      out.push(item);
      flatten(item.children, out);
    }
    return out;
  }
  return { rows: rows.map(({ slide, children }) => ({ slide, shapes: flatten(children, []) })) };
}

const inspectionEncoder = new TextEncoder();
const inspectionBytes = value => inspectionEncoder.encode(JSON.stringify(value)).length;
const inspectionBudget = 24 * 1024;

async function inspectPresentation(api, { slideId, shapeId, slideOffset = 0, shapeOffset = 0, textOnly = false, textOffset = 0 }) {
  return api.getJsApi().PowerPoint.run(async context => {
    const presentation = context.presentation;
    const slides = presentation.slides;
    const selectedSlides = presentation.getSelectedSlides();
    const selectedShapes = presentation.getSelectedShapes();
    slides.load("items/id,index");
    selectedSlides.load("items/id");
    selectedShapes.load("items/id,name,type");
    await context.sync();
    const targetSlides = slideId === undefined ? slides.items.slice(slideOffset, slideOffset + 8) :
      slides.items.filter(slide => slide.id === slideId);
    if (slideId !== undefined && !targetSlides.length) return { inspectionError: "slide_not_found" };
    if (slideOffset > 0 && !targetSlides.length) return { inspectionError: "offset_out_of_bounds" };
    const loaded = await presentationShapes(context, targetSlides, !textOnly);
    if (loaded.inspectionError) return loaded;
    const limit = textOnly ? 128 : 32;
    let hasText = false;
    for (const row of loaded.rows) {
      if (shapeId !== undefined) {
        row.page = row.shapes.filter(({ shape }) => shape.id === shapeId);
        if (!row.page.length) return { inspectionError: "shape_not_found" };
      } else {
        row.page = textOnly ? row.shapes : row.shapes.slice(shapeOffset, shapeOffset + limit);
      }
      for (const { shape } of row.page) {
        if (!editablePresentationShapes.has(shape.type)) continue;
        shape.textFrame.textRange.load("text");
        hasText = true;
      }
    }
    if (hasText) await context.sync();
    const result = {
      slideCount: slides.items.length, truncated: false, slides: [],
      selectedSlideIds: selectedSlides.items.map(slide => slide.id),
      selectedShapes: selectedShapes.items.map(shape => ({ id: shape.id, name: shape.name.slice(0, 128), type: shape.type })),
    };
    if (inspectionBytes(result) > 2048) {
      result.selectedSlideIds = [];
      result.selectedShapes = [];
      result.selectionTruncated = true;
    }
    // Leave room for the continuation fields and stay below the Host spill threshold.
    let remaining = inspectionBudget - inspectionBytes(result) - 512;
    const readText = shape => editablePresentationShapes.has(shape.type) ? shape.textFrame.textRange.text ?? "" : "";
    for (const { slide, shapes, page } of loaded.rows) {
      const filtered = textOnly && shapeId === undefined ? shapes.filter(({ shape }) => readText(shape).trim()) : undefined;
      const items = filtered ? filtered.slice(shapeOffset, shapeOffset + limit) : page;
      if (shapeOffset && !items.length) return { inspectionError: "offset_out_of_bounds" };
      const row = { id: slide.id, index: slide.index, shapeCount: (filtered ?? shapes).length, shapes: [] };
      let size = inspectionBytes(row) + 1;
      for (const { shape, parentId } of items) {
        const text = readText(shape);
        if (textOffset && textOffset >= text.length) return { inspectionError: "offset_out_of_bounds" };
        let end = Math.min(text.length, textOffset + (shapeId === undefined ? 400 : 3000));
        if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
        const item = {
          id: shape.id, ...(parentId && { parentId }),
          ...(!textOnly && { name: shape.name.slice(0, 128), type: shape.type,
            left: shape.left, top: shape.top, width: shape.width, height: shape.height }),
          text: text.slice(textOffset, end), textEditable: editablePresentationShapes.has(shape.type) && text.length <= 32_767,
          textTruncated: end < text.length, ...(end < text.length && { nextTextOffset: end }),
        };
        const bytes = inspectionBytes(item) + 1;
        if (size + bytes > remaining) break;
        size += bytes;
        row.shapes.push(item);
      }
      if (result.slides.length && (row.shapes.length < items.length || size > remaining)) break;
      if (shapeId === undefined && shapeOffset + row.shapes.length < row.shapeCount) {
        row.nextShapeOffset = shapeOffset + row.shapes.length;
        result.truncated = true;
      }
      result.slides.push(row);
      remaining -= size;
    }
    if (slideId === undefined && slideOffset + result.slides.length < result.slideCount) {
      result.nextSlideOffset = slideOffset + result.slides.length;
      result.truncated = true;
    }
    return result;
  });
}

async function editPresentation(api, tool, args, markMutation) {
  if (tool === "presentation.snapshot") return api.exportSnapshot();
  if (tool === "presentation.inspect") return inspectPresentation(api, args);
  if (tool === "presentation.undo") {
    const history = api.editorInternals();
    if (!history.getDocument().canUndo) return unchanged();
    markMutation();
    await history.undo();
    return changed();
  }
  const operations = tool === "presentation.addTextBox" ? [{ ...args, op: "addTextBox" }] : args.operations;
  if (!Array.isArray(operations) || !operations.length || operations.length > 32 ||
      [...operations].some(op => {
        if (typeof op?.text !== "string") return true;
        if (op.op === "addTextBox") return !Number.isInteger(op.slide) || op.slide < 0 || !op.text.length;
        return op.op !== "replaceShapeText" || typeof op.slideId !== "string" || !op.slideId ||
          typeof op.shapeId !== "string" || !op.shapeId || typeof op.expectedText !== "string";
      })) throw new Error("Invalid Presentation operations");
  const didChange = await api.getJsApi().PowerPoint.run(async context => {
    const slides = context.presentation.slides;
    slides.load("items/id");
    await context.sync();
    const requested = new Set(operations.filter(op => op.op === "replaceShapeText").map(op => op.slideId));
    const loaded = await presentationShapes(context, slides.items.filter(slide => requested.has(slide.id)), false);
    if (loaded.inspectionError) throw new Error("Cannot safely resolve presentation shape IDs");
    const byId = new Map(loaded.rows.map(({ slide, shapes }) => [slide.id, new Map(shapes.map(({ shape }) => [shape.id, shape]))]));
    const targets = new Set();
    const edits = operations.map(op => {
      if (op.op === "addTextBox") {
        if (op.slide >= slides.items.length) throw new Error("Slide index out of bounds");
        return { op, slide: slides.getItemAt(op.slide) };
      }
      if (!byId.has(op.slideId)) throw new Error("Slide ID is no longer present");
      const key = JSON.stringify([op.slideId, op.shapeId]);
      if (targets.has(key)) throw new Error("A shape can only be replaced once per reviewed plan");
      targets.add(key);
      const shape = byId.get(op.slideId).get(op.shapeId);
      if (!shape) throw new Error("Shape ID is no longer present on this slide");
      return { op, shape };
    });
    for (const edit of edits) {
      if (!edit.shape) continue;
      if (edit.shape.id !== edit.op.shapeId || !editablePresentationShapes.has(edit.shape.type)) {
        throw new Error("The requested shape does not support text replacement");
      }
      edit.range = edit.shape.textFrame.textRange;
      edit.range.load("text");
    }
    if (targets.size) await context.sync();
    const writes = edits.filter(({ op, range }) => {
      if (!range) return true;
      const current = range.text ?? "";
      if (current !== op.expectedText) throw new Error("Shape text changed since review. Inspect it before preparing a new plan.");
      return current !== op.text;
    });
    if (!writes.length) return false;
    markMutation();
    for (const { op, range, slide } of writes) {
      if (range) range.text = op.text;
      else slide.shapes.addTextBox(op.text);
    }
    await context.sync();
    return true;
  });
  return { noChanges: !didChange };
}

async function executeSheet(api, tool, args, insertSheetImage, markMutation, layout) {
  const sheet = api.activeSheet;
  switch (tool) {
    case "sheet.readSelection": {
      const ranges = (sheet.getSelections() ?? []).slice(0, 8).map(item => item.getRange()).filter(Boolean);
      return { hasSelection: ranges.length > 0, summary: ranges.map(range => range.address).join(", ").slice(0, 80),
        ranges: ranges.map(range => sheetSnapshot(sheet, range, 500)) };
    }
    case "sheet.snapshot":
      return sheetSnapshot(sheet, args.range ?? sheet.getUsedRange());
    case "sheet.setData": {
      const { row, column, data } = args;
      if (!Number.isInteger(row) || row < 0 || !Number.isInteger(column) || column < 0 ||
          !Array.isArray(data) || !data.length || !Array.isArray(data[0]) || !data[0].length ||
          !data.every(line => Array.isArray(line) && line.length === data[0].length)) throw new Error("Invalid worksheet data");
      const target = sheetRange(sheet, { row, column, rowCount: data.length, columnCount: data[0].length });
      if (data.every(line => line.every(cell => Object.keys(cell).every(key => key === "value")))) {
        const current = target.getData();
        const identical = data.every((line, r) => line.every((patch, c) => {
          if (!Object.hasOwn(patch, "value")) return true;
          const cell = current[r]?.[c];
          if (!cell || cell.formula) return false;
          return cell.value === null ? patch.value === null :
            cell.value?.type === "primitive" && cell.value.value === patch.value;
        }));
        if (identical) return unchanged();
      }
      markMutation();
      await target.setData(data);
      return changed();
    }
    case "sheet.addWorksheet":
      if (api.workbook.getWorksheets().some(item => item.name.toLowerCase() === args.name.toLowerCase())) return unchanged();
      markMutation();
      await api.workbook.addWorksheet(args.name);
      return changed();
    case "sheet.renameWorksheet":
      if (sheet.name === args.name) return unchanged();
      if (api.workbook.getWorksheets().some(item => item.id !== sheet.id && item.name.toLowerCase() === args.name.toLowerCase())) {
        throw new Error("Worksheet name is already in use");
      }
      markMutation();
      await sheet.rename(args.name);
      return changed();
    case "sheet.editRows":
    case "sheet.editColumns": {
      const rows = tool === "sheet.editRows";
      const size = rows ? sheet.rowCount : sheet.columnCount;
      const { index, count, action } = args;
      if (action !== "insert" && action !== "delete") throw new Error("Unknown worksheet axis operation");
      if (index >= size || (action === "delete" && (index + count > size || count === size)) ||
          (action === "insert" && size + count > (rows ? 1_048_576 : 16_384))) throw new Error("Worksheet axis edit is out of bounds");
      markMutation();
      if (rows && action === "insert") await sheet.addRows(index, count, "up");
      else if (rows && action === "delete") await sheet.deleteRows(index, count);
      else if (!rows && action === "insert") await sheet.addColumns(index, count, "left");
      else await sheet.deleteColumns(index, count);
      return changed();
    }
    case "sheet.setColumnsWidth": {
      if (args.columns.some(({ column }) => column >= sheet.columnCount)) throw new Error("Worksheet column is out of bounds");
      const widths = new Map(args.columns.map(({ column, width }) => [column, width]));
      const current = layout?.read(sheet.id, tool);
      if (current && args.columns.every(({ column, width }) => current.get(column) === width)) return unchanged();
      markMutation({ onConfirmed: layout?.confirm(sheet.id, tool, widths) });
      await sheet.setColumnsWidth(args.columns);
      return changed();
    }
    case "sheet.setFrozenRowCount": {
      if (args.count >= sheet.rowCount) throw new Error("Frozen rows would cover the whole worksheet");
      if (layout?.read(sheet.id, tool) === args.count) return unchanged();
      markMutation({ onConfirmed: layout?.confirm(sheet.id, tool, args.count) });
      await sheet.setFrozenRowCount(args.count);
      return changed();
    }
    case "sheet.addChart": {
      const { range, title, legendVisible } = args;
      if (range) sheetRange(sheet, range);
      // The public chart API returns undefined when it did not create a chart.
      markMutation({ canReturnNoChanges: true });
      const result = await sheet.charts.addFromSelection({
        ...(range && { range: { type: "cells", ...range } }), chart: { title, legendVisible },
      });
      if (result === undefined) return unchanged();
      if (!result?.chartId) throw new Error("Sheet returned an invalid chart result");
      return { ...changed(), chartId: result.chartId, chartType: result.chartType };
    }
    case "sheet.insertImage": {
      const { row, column } = args;
      if (row >= sheet.rowCount || column >= sheet.columnCount) throw new Error("Worksheet cell is out of bounds");
      const cell = sheet.getCell(row, column);
      if (typeof cell?.insertImage !== "function" || !insertSheetImage) throw new Error("Sheet image insertion unavailable");
      const reference = await insertSheetImage(args, file => {
        sheet.setActiveCell({ row, column });
        markMutation();
        return cell.insertImage(file);
      });
      return { ...changed(), reference };
    }
    default: throw new Error("Unsupported worksheet tool");
  }
}

export class EditorAgentBridge {
  #editor;
  #send;
  #onFault;
  #release = [];
  #selectionRevision = 0;
  #dirty;
  #preparing = false;
  #insertSheetImage;

  constructor(editor, send, onFault, dirty = false, insertSheetImage) {
    this.#editor = editor;
    this.#send = send;
    this.#onFault = onFault;
    this.#dirty = dirty;
    this.#insertSheetImage = insertSheetImage;
  }

  async selection(includeText = true) {
    const editor = this.#editor;
    if (editor.suite === "document") {
      const text = await editor.api.writer.Word.run(async context => {
        const range = context.document.getSelection();
        range.load("text");
        await context.sync();
        return range.text ?? "";
      });
      return { hasSelection: Boolean(text), summary: text.slice(0, 80), ...(includeText && { text }) };
    }
    if (editor.suite === "presentation") {
      return editor.api.presentation.getJsApi().PowerPoint.run(async context => {
        const slides = context.presentation.getSelectedSlides();
        const shapes = context.presentation.getSelectedShapes();
        slides.load("items/id");
        shapes.load("items/id,name");
        await context.sync();
        return { hasSelection: Boolean(slides.items.length || shapes.items.length),
          summary: shapes.items.map(s => s.name).join(", ").slice(0, 80) || slides.items.map(s => s.id).join(", ").slice(0, 80),
          slideIds: slides.items.map(s => s.id), shapeIds: shapes.items.map(s => s.id) };
      });
    }
    const sheet = editor.api.sheet.activeSheet;
    const ranges = (sheet.getSelections() ?? []).map(item => item.getRange()).filter(Boolean);
    return { hasSelection: ranges.length > 0, summary: ranges.map(r => r.address).join(", ").slice(0, 80),
      ...(includeText && { text: ranges.map(r => r.getText()).join("\n") }) };
  }

  observe() {
    const editor = this.#editor;
    this.#release.push(editor.on("selectionChange", () => {
      const revision = ++this.#selectionRevision;
      this.selection(false).then(({ summary, hasSelection }) => {
        if (revision === this.#selectionRevision) return this.#send("reportSelection", { summary, hasSelection, revision });
      }).catch(this.#onFault);
    }));
    if (editor.suite === "presentation") {
      this.#release.push(editor.api.presentation.editorInternals().on("state-change", () => this.reportState()));
    } else {
      this.#release.push(editor.on("undoRedoStateChange", () => this.reportState()));
    }
    if (editor.suite === "sheet") this.#release.push(editor.onZoomChange(() => this.reportState()));
    this.reportState();
  }

  reportState(dirty = this.#dirty) {
    this.#dirty = dirty;
    if (this.#preparing) return;
    try {
      const { canUndo, canRedo } = this.#editor.suite === "presentation"
      ? this.#editor.api.presentation.editorInternals().getDocument() : this.#editor.getUndoRedoState();
      const state = { dirty, undoable: canUndo, redoable: canRedo };
      if (this.#editor.suite === "sheet") state.zoom = this.#editor.getZoom();
      this.#send("reportState", state).catch(this.#onFault);
    } catch (error) { this.#onFault(error); }
  }

  get dirty() { return this.#dirty; }

  async prepare() {
    this.#preparing = true;
    try {
      await this.#editor.prepare();
    } finally {
      this.#preparing = false;
    }
    this.reportState();
  }

  dispose() {
    this.#selectionRevision++;
    for (const unsubscribe of this.#release.splice(0)) unsubscribe();
  }

  async execute(command, markMutation = () => {}, layout) {
    const editor = this.#editor;
    switch (command.method) {
      case "resolveSelection": return this.selection();
      case "review.locate": return locateReview(editor, command);
      case "undo":
      case "redo":
        if (editor.suite === "presentation") return editor.api.presentation.editorInternals()[command.method]();
        return editor[command.method]();
      case "setZoom":
        if (editor.suite !== "sheet") throw new Error("Native zoom unavailable for this suite");
        if (!Number.isFinite(command.zoom) || command.zoom <= 0) throw new Error("Invalid zoom");
        return editor.setZoom(command.zoom);
      case "agent.exec": break;
      default: throw new Error("Unknown editor command");
    }
    const { tool, args } = command;
    if (!args || typeof args !== "object" || Array.isArray(args) || typeof tool !== "string") throw new Error("Invalid tool arguments");
    if (editor.suite === "document") {
      if (tool === "word.readSelection") return this.selection();
      if (tool === "word.readContext") {
        let text = "";
        await editor.api.writer.Word.run(async context => {
          const body = context.document.body.getRange("Content");
          body.load("text");
          await context.sync();
          text = String(body.text);
        });
        return text.length <= 12000 ? { text } : { opening: text.slice(0, 6000), closing: text.slice(-6000), truncated: true };
      }
      if ((tool === "word.replaceSelection" || tool === "word.replaceExact") && typeof args.text === "string") {
        return editWord(editor.api.writer.Word, tool, args, markMutation);
      }
    }
    if (editor.suite === "presentation" &&
        ["presentation.snapshot", "presentation.inspect", "presentation.undo", "presentation.runScript", "presentation.addTextBox"].includes(tool)) {
      return editPresentation(editor.api.presentation, tool, args, markMutation);
    }
    if (editor.suite === "sheet" && tool.startsWith("sheet.")) {
      return executeSheet(editor.api.sheet, tool, args, this.#insertSheetImage, markMutation, layout);
    }
    if (editor.suite === "sheet" && tool.startsWith("workbook.")) {
      return executeWorkbookTool(editor.api.sheet, { tool, args }, { insertImage: this.#insertSheetImage, markMutation });
    }
    throw new Error("Invalid tool or arguments for this editor");
  }
}

async function call(method, fields = {}) {
  if (!documentPort) throw new Error("Document port unavailable");
  const id = crypto.randomUUID();
  const reply = Promise.withResolvers();
  // A disk operation can consume the Kit's whole 60s request deadline.
  const timeout = method === "save" || method === "exportCopy" ? 90000 : 15000;
  const timer = setTimeout(() => reply.reject(new Error(`${method} timed out`)), timeout);
  pendingCalls.set(id, reply);
  try {
    documentPort.postMessage({ id, method, ...fields });
    return await reply.promise;
  } finally {
    clearTimeout(timer);
    pendingCalls.delete(id);
  }
}

// Only cache fields may be skipped. A mixed formula/value or layout delta must
// still go through Kit even when it also refreshes calculated values.
export function sheetCalculationMetadata(body) {
  if (typeof body !== "string" || !/^[a-z0-9:@!#]+T0\$/u.test(body)) return false;
  const cacheField = /^\$2e[vft](?:\*-?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)?$/iu;
  const parts = body.split(/(\[[^\[\]]*\])/u);
  if (parts.length < 5 || parts.at(-1) !== "") return false;
  for (let i = 1; i < parts.length; i += 2) {
    if (!/^[A-Za-z0-9:@!#$ ]*$/u.test(parts[i - 1])) return false;
    let fields;
    try { fields = JSON.parse(parts[i]); } catch { return false; }
    if (i === parts.length - 2) {
      return fields.some(field => /^G:[A-Za-z0-9_-]+$/u.test(field)) &&
        fields.every(field => typeof field === "string" && (field === "$mspread-custom-calc-csr" ||
          /^G:[A-Za-z0-9_-]+$/u.test(field) || /^\$[0-9a-z]+csr-[A-Za-z0-9_-]+\*1$/u.test(field)));
    }
    if (!fields.length || !fields.every(field => typeof field === "string" && cacheField.test(field))) return false;
  }
  return false;
}

export class EditQueue {
  #tail = Promise.resolve();
  #revision = 0;
  #send;
  #failure;
  #onChange;

  constructor(send) { this.#send = send; }

  apply(body) {
    const seq = ++this.#revision;
    const ack = this.#tail.then(async () => {
      this.check();
      try { await this.#send("apply", { body, seq }); }
      catch (cause) {
        // A missing acknowledgement may mean Kit already applied the edit.
        this.#failure = new Error(`Reopen the document to reconcile the failed edit: ${cause.message}`, { cause });
        throw this.#failure;
      }
    });
    this.#tail = ack.catch(() => {});
    this.#onChange?.();
    return ack;
  }

  get revision() { return this.#revision; }
  check() { if (this.#failure) throw this.#failure; }
  async drain() { await this.#tail; this.check(); }

  async waitForChange(revision, timeout = 2500) {
    if (this.#revision !== revision) return;
    const pending = Promise.withResolvers();
    const timer = setTimeout(pending.resolve, timeout);
    this.#onChange = pending.resolve;
    try { await pending.promise; }
    finally {
      clearTimeout(timer);
      this.#onChange = undefined;
    }
  }

  async bootstrap() {
    // Sheet can emit its final change after prepare() resolves.
    for (let attempt = 0; attempt < 3; attempt++) {
      const revision = this.#revision;
      await this.drain();
      const snapshot = await this.#send("bootstrap");
      if (revision === this.#revision) return snapshot;
    }
    throw new Error("Document changed while refreshing the editor");
  }

  async save(copyToken) {
    const revision = this.#revision;
    await this.drain();
    if (copyToken === undefined) await this.#send("save");
    else await this.#send("exportCopy", { copyToken });
    return revision === this.#revision;
  }
}

export class AgentMutationGuard {
  #uncertain = false;
  #confirmedLayout;

  async run(bridge, changes, command) {
    if (this.#uncertain) return uncertainEdit();
    const revision = changes.revision;
    let started = false;
    let canReturnNoChanges = false;
    let onConfirmed;
    // OfflineSheetApi has layout setters but no exact layout getters. A successful
    // write and its Kit acknowledgement establish the value at this revision.
    const layout = {
      read: (sheetId, tool) => {
        const confirmed = this.#confirmedLayout;
        if (confirmed?.bridge === bridge && confirmed.sheetId === sheetId &&
            confirmed.tool === tool && confirmed.revision === revision) return confirmed.value;
      },
      confirm: (sheetId, tool, value) => revision => {
        this.#confirmedLayout = { bridge, sheetId, tool, value, revision };
      },
    };
    try {
      const result = await bridge.execute(command, options => {
        canReturnNoChanges = !started && options?.canReturnNoChanges === true;
        started = true;
        onConfirmed = options?.onConfirmed;
      }, layout);
      if (result.noChanges === true) {
        return started && (!canReturnNoChanges || changes.revision !== revision) ? this.#block() : result;
      }
      started = true;
      await bridge.prepare();
      await changes.waitForChange(revision);
      await changes.drain();
      if (changes.revision === revision) return this.#block();
      onConfirmed?.(changes.revision);
      return result;
    } catch (error) {
      if (started || error instanceof UnconfirmedEditorMutation) return this.#block();
      throw error;
    }
  }

  #block() {
    this.#uncertain = true;
    return uncertainEdit();
  }
}

export function mediaBuffer(bytes) {
  if (ArrayBuffer.isView(bytes)) {
    if (bytes.byteOffset !== 0 || bytes.byteLength !== bytes.buffer.byteLength) {
      return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength).slice().buffer;
    }
    bytes = bytes.buffer;
  }
  if (bytes instanceof ArrayBuffer) return bytes;
  // Sheet can supply an ArrayBuffer from its remounted iframe.
  return ArrayBuffer.prototype.slice.call(bytes, 0);
}

export function storeMedia({ bytes, extension, kind }) {
  return call("store", { bytes: mediaBuffer(bytes), extension, kind });
}

globalThis.window?.addEventListener("message", async function connect(e) {
  if (e.origin !== parentOrigin || e.source !== parent || e.data?.type !== "kit:port" || e.data.sessionId !== sessionId || !e.ports[0]) return;
  window.removeEventListener("message", connect);
  documentPort = e.ports[0];
  let commands = Promise.resolve();
  const changes = new EditQueue(call);
  const agentMutations = new AgentMutationGuard();
  let mountEditor;
  let language = new URLSearchParams(location.search).get("locale") || "en-US";
  let catalog;
  let freshEditorPage = false;
  let mode;
  let productionBridge = false;
  let demo = false;
  let liveStage = false;
  let liveStageGeneration = 0;
  let liveStageSelectedSlide;
  let liveStageSelectedSlideBlank = true;
  let liveStageDrawAbort;
  let liveStageDrawPromise = null;
  let liveStageAttentionKeepAliveTimer;
  const liveStageSlideStats = Object.create(null);
  const liveStagePlaceholderSlides = new Map();
  const publishPlaceholders = () => {
    document.documentElement.dataset.liveStagePlaceholderSlides = JSON.stringify([...liveStagePlaceholderSlides.keys()]);
  };
  const clearPresentationStageStats = () => {
    for (const slide of Object.keys(liveStageSlideStats)) delete liveStageSlideStats[slide];
    document.documentElement.dataset.liveStageSlides = "{}";
    liveStagePlaceholderSlides.clear();
    publishPlaceholders();
  };
  const sheetLiveStage = createSheetLiveStage();
  const wordLiveStage = createWordLiveStage();
  async function replaceLiveSheetSurface(initial, signal) {
    const previousEditor = activeEditor;
    const previousBridge = activeBridge;
    await mountEditor(initial, signal);
    previousBridge.dispose();
    await previousEditor.destroy();
  }
  async function runLiveWrite(write) {
    const controller = new AbortController();
    liveStageDrawAbort = controller;
    const promise = write(controller.signal);
    liveStageDrawPromise = promise;
    try { return await promise; }
    catch (error) {
      if (controller.signal.aborted) throw controller.signal.reason;
      throw Object.assign(new Error(error?.message ?? String(error), { cause: error }),
        { code: "LIVE_STAGE_SLIDE_ERROR" });
    }
    finally {
      if (liveStageDrawAbort === controller) liveStageDrawAbort = undefined;
      if (liveStageDrawPromise === promise) liveStageDrawPromise = null;
    }
  }
  let liveStageScrollFrame;
  let followedParagraph;
  let liveTitleParagraphs = 0;
  function visibleSheetCorner(sheet, row, column) {
    const visible = (row, column) => Boolean(
      sheet.getRange({ type: "cells", row, column, rowCount: 1, columnCount: 1 })?.getBounding?.(),
    );
    // The active cell anchors the visible interval; search back to its leading edge.
    if (!visible(row, column)) return {};
    function firstVisible(end, contains) {
      let start = 0;
      while (start < end) {
        const mid = Math.floor((start + end) / 2);
        if (contains(mid)) end = mid;
        else start = mid + 1;
      }
      return start;
    }
    return {
      topRow: firstVisible(row, index => visible(index, column)),
      leftColumn: firstVisible(column, index => visible(row, index)),
    };
  }
  function documentViewport() {
    const root = document.getElementById("canvas");
    if (!root) return undefined;
    return [root, ...root.querySelectorAll("div")].filter(node =>
      node.clientHeight > 100 && node.scrollHeight > node.clientHeight &&
      /^(auto|scroll)$/.test(getComputedStyle(node).overflowY))
      .sort((a, b) => b.clientHeight * b.clientWidth - a.clientHeight * a.clientWidth)[0];
  }
  function scrollLiveDocument() {
    if (liveStageScrollFrame !== undefined) return;
    liveStageScrollFrame = requestAnimationFrame(() => {
      liveStageScrollFrame = undefined;
      const viewport = documentViewport();
      viewport?.scrollTo({ top: viewport.scrollHeight, behavior: "instant" });
    });
  }
  function stopLiveStageAttentionKeepAlive() {
    if (liveStageAttentionKeepAliveTimer !== undefined) {
      clearTimeout(liveStageAttentionKeepAliveTimer);
      liveStageAttentionKeepAliveTimer = undefined;
    }
  }
  function scheduleLiveStageAttentionKeepAlive() {
    stopLiveStageAttentionKeepAlive();
    if (!liveStage || mode !== "edit" || activeEditor?.suite !== "presentation") return;
    if (!Number.isInteger(liveStageSelectedSlide) || liveStageSelectedSlideBlank) return;
    liveStageAttentionKeepAliveTimer = setTimeout(() => {
      liveStageAttentionKeepAliveTimer = undefined;
      if (!liveStage || mode !== "edit" || activeEditor?.suite !== "presentation" || liveStageDrawPromise) return;
      const jsApi = activeEditor.api?.presentation?.getJsApi?.();
      if (!jsApi?.PowerPoint?.run) return;
      void jsApi.PowerPoint.run(async context => {
        if (typeof context.presentation?.focusAttention === "function") {
          context.presentation.focusAttention({ left: 9, top: 9, width: 942, height: 522, wholeSlide: true });
          await context.sync();
        }
      }).catch(() => {}).finally(() => {
        if (liveStage && !liveStageDrawPromise && !liveStageSelectedSlideBlank) {
          scheduleLiveStageAttentionKeepAlive();
        }
      });
    }, 4500);
  }
  let uninstallSvgSlideHost;
  let uninstallLiveStageAttentionAlignment;
  let uninstallEditorViewportDefaults;
  let svgSlideCompilerPromise;
  function loadSvgSlideCompiler() {
    svgSlideCompilerPromise ??= import("/svg-slide.js").catch(error => {
      svgSlideCompilerPromise = undefined;
      throw error;
    });
    return svgSlideCompilerPromise;
  }
  let attachmentLocked = false;
  let toolbar = "full";
  let pendingImage;
  async function confirmSheetImage(file, insert) {
    const result = Promise.withResolvers();
    const pending = { ...result, name: file.name };
    const timer = setTimeout(() => result.reject(new UnconfirmedEditorMutation("Sheet did not confirm image insertion")), 12_000);
    pendingImage = pending;
    try {
      insert(file);
      return await result.promise;
    } finally {
      clearTimeout(timer);
      if (pendingImage === pending) pendingImage = undefined;
    }
  }
  function fault(error) {
    document.documentElement.dataset.error = error.message;
    console.error(error);
  }
  async function command(data) {
    if (data.method === "attachment.unlock") {
      if (attachmentLocked) document.body.inert = attachmentLocked = false;
      return;
    }
    if (!activeBridge) throw new Error("Editor is not ready");
    if (attachmentLocked && data.method !== "reload") throw new Error("A reviewed edit is being applied");
    if (data.method === "attachment.lock") {
      if (mode !== "edit") throw new Error("The document editor is unavailable");
      document.body.inert = attachmentLocked = true;
      await activeBridge.prepare();
      const snapshot = await changes.bootstrap();
      return { dirty: activeBridge.dirty || snapshot.unsaved === true };
    }
    if (data.method === "demo.step") {
      if (!demo || mode !== "edit" || activeEditor.suite !== "presentation") throw new Error("No recording session");
      await replayPresentationStep(activeEditor.api.presentation, data);
      return;
    }
    if (data.method === "stage.applySheetRegion") {
      if (!liveStage || mode !== "edit" || activeEditor.suite !== "sheet") {
        const err = new Error("LIVE_STAGE_SESSION_CLOSED: No live sheet stage session");
        err.code = "LIVE_STAGE_SESSION_CLOSED";
        throw err;
      }
      if (typeof data.generation === "number" && data.generation < liveStageGeneration) {
        return { ok: true, canceled: true };
      }
      return runLiveWrite(signal => sheetLiveStage.applyRegion(activeEditor.api.sheet, data.region, data.camera, signal));
    }
    if (data.method === "stage.applyDocBlock") {
      if (!liveStage || mode !== "edit" || activeEditor.suite !== "document") {
        const err = new Error("LIVE_STAGE_SESSION_CLOSED: No live document stage session");
        err.code = "LIVE_STAGE_SESSION_CLOSED";
        throw err;
      }
      if (typeof data.generation === "number" && data.generation < liveStageGeneration) {
        return { ok: true, canceled: true };
      }
      return runLiveWrite(signal => wordLiveStage.applyBlock(activeEditor.api.writer, data.op, {
        follow: data.camera?.follow ?? true, scroll: () => {
          if (data.op.kind === "block") followedParagraph = data.op.index;
          scrollLiveDocument();
        },
      }, signal).then(result => {
        if (data.op.kind === "meta") liveTitleParagraphs = Number(Boolean(data.op.title)) + Number(Boolean(data.op.subtitle));
        if (data.op.kind === "reset") { followedParagraph = undefined; liveTitleParagraphs = 0; }
        return result;
      }));
    }
    if (data.method === "stage.reset") {
      if (!liveStage || mode !== "edit" || data.suite !== activeEditor.suite) throw new Error("No matching live stage");
      if (data.generation < liveStageGeneration) return { canceled: true };
      return runLiveWrite(async signal => {
        if (data.suite === "sheet") {
          // Scratch changes never go back to Kit Host. Bootstrap is still the
          // original blank workbook; the desktop session and port stay open.
          const initial = await changes.bootstrap();
          signal.throwIfAborted();
          await replaceLiveSheetSurface(initial, signal);
          sheetLiveStage.reset();
          delete document.documentElement.dataset.liveStageSheetStats;
        } else if (data.suite === "document") {
          await wordLiveStage.applyBlock(activeEditor.api.writer, { kind: "reset" }, undefined, signal);
          followedParagraph = undefined;
          liveTitleParagraphs = 0;
        } else {
          stopLiveStageAttentionKeepAlive();
          await resetLivePresentation(activeEditor.api.presentation, signal);
          clearPresentationStageStats();
          liveStageSelectedSlide = 1;
          liveStageSelectedSlideBlank = true;
        }
        document.documentElement.dataset.liveStageReset = data.suite;
        return { reset: true };
      });
    }
    if (data.method === "stage.captureCamera" && liveStage) {
      const suite = activeEditor.suite;
      if (suite === "presentation" && Number.isInteger(liveStageSelectedSlide)) {
        return { suite, slide: liveStageSelectedSlide };
      }
      if (suite === "sheet") {
        const sheet = activeEditor.api.sheet.workbook.getActiveWorksheet();
        const cell = sheet?.getActiveCell();
        if (sheet) {
          const row = cell?.row ?? 0;
          const column = cell?.column ?? 0;
          return { suite, sheet: sheet.name, row, column, ...visibleSheetCorner(sheet, row, column) };
        }
      }
      if (suite === "document") {
        const viewport = documentViewport();
        const remaining = viewport ? viewport.scrollHeight - viewport.clientHeight : 0;
        return { suite, paragraph: followedParagraph === undefined ? undefined : followedParagraph + liveTitleParagraphs,
          scroll: remaining > 0 ? Math.min(1, Math.max(0, viewport.scrollTop / remaining)) : 0 };
      }
      return null;
    }
    if (data.method === "view.restoreCamera" && !liveStage) {
      const position = data.position;
      if (position.suite !== activeEditor.suite) return false;
      if (position.suite === "presentation") {
        await activeEditor.api.presentation.getJsApi().PowerPoint.run(async context => {
          const target = context.presentation.slides.getItemAt(position.slide - 1);
          target.load("id");
          await context.sync();
          context.presentation.setSelectedSlides([target.id]);
          await context.sync();
        });
      } else if (position.suite === "sheet") {
        const { workbook } = activeEditor.api.sheet;
        const sheet = workbook.getWorksheets().find(value => value.name === position.sheet);
        if (!sheet) return false;
        if (workbook.getActiveWorksheet()?.id !== sheet.id) {
          await workbook.setActiveWorksheet(sheet.id);
          if (workbook.getActiveWorksheet()?.id !== sheet.id) return false;
        }
        if (position.topRow !== undefined && position.leftColumn !== undefined &&
            position.topRow < sheet.rowCount && position.leftColumn < sheet.columnCount) {
          await sheet.locateCell(position.topRow, position.leftColumn);
        }
        if (position.row < sheet.rowCount && position.column < sheet.columnCount) {
          await sheet.setActiveCell({ row: position.row, column: position.column });
        }
      } else {
        let located = false;
        if (position.paragraph !== undefined) {
          located = await activeEditor.api.writer.Word.run(async context => {
            const paragraphs = context.document.body.paragraphs;
            paragraphs.load("items");
            await context.sync();
            const paragraph = paragraphs.items[position.paragraph];
            if (!paragraph) return false;
            paragraph.getRange("Start").select();
            await context.sync();
            return true;
          }).catch(() => false);
        }
        if (!located) {
          const viewport = documentViewport();
          viewport?.scrollTo({ top: position.scroll * (viewport.scrollHeight - viewport.clientHeight), behavior: "instant" });
        }
      }
      return true;
    }
    if (data.method === "stage.snapshot") {
      if (!liveStage || mode !== "edit") throw new Error("No live stage session");
      const suite = activeEditor.suite;
      const content = suite === "sheet" ? sheetLiveStage.getStats().sheets :
        suite === "document" ? wordLiveStage.getStats().blocks + Number(wordLiveStage.getStats().metaApplied)
          : Object.keys(liveStageSlideStats).length;
      return { suite, content };
    }
    if (data.method === "stage.seedPlaceholders") {
      if (!liveStage || mode !== "edit" || activeEditor.suite !== "presentation") {
        throw Object.assign(new Error("No live stage session"), { code: "LIVE_STAGE_SESSION_CLOSED" });
      }
      if (data.generation < liveStageGeneration) return { canceled: true };
      return runLiveWrite(async signal => {
        const result = await seedLivePresentationPlaceholders(activeEditor.api.presentation, data, {
          placeholders: liveStagePlaceholderSlides,
          isDrawn: slide => Boolean(liveStageSlideStats[String(slide)]),
          selectedSlide: liveStageSelectedSlide,
          signal,
        });
        publishPlaceholders();
        liveStageSelectedSlide ??= 1;
        if (liveStagePlaceholderSlides.has(liveStageSelectedSlide)) liveStageSelectedSlideBlank = false;
        return result;
      });
    }
    if (data.method === "stage.camera") {
      if (!liveStage || mode !== "edit") throw new Error("No live stage session");
      if (activeEditor.suite === "sheet") {
        return runLiveWrite(signal => sheetLiveStage.focusSheet(activeEditor.api.sheet, data.sheet, signal));
      }
      if (activeEditor.suite === "document") { scrollLiveDocument(); return true; }
      if (activeEditor.suite === "presentation") {
        if (!liveStageSlideStats[String(data.slide)] && !liveStagePlaceholderSlides.has(data.slide)) return false;
        await activeEditor.api.presentation.getJsApi().PowerPoint.run(async context => {
          const target = context.presentation.slides.getItemAt(data.slide - 1);
          target.load("id");
          await context.sync();
          context.presentation.setSelectedSlides([target.id]);
          await context.sync();
        });
        liveStageSelectedSlide = data.slide;
        liveStageSelectedSlideBlank = false;
        return true;
      }
      return false;
    }
    if (data.method === "stage.clearSlide") {
      if (!liveStage || mode !== "edit" || activeEditor.suite !== "presentation") {
        const err = new Error("LIVE_STAGE_SESSION_CLOSED: No live stage session");
        err.code = "LIVE_STAGE_SESSION_CLOSED";
        throw err;
      }
      if (typeof data.generation === "number" && data.generation < liveStageGeneration) {
        return { slide: data.slide, objects: 0, canceled: true };
      }
      stopLiveStageAttentionKeepAlive();
      const controller = new AbortController();
      liveStageDrawAbort = controller;
      const validFallback =
        Number.isInteger(data.fallbackSlide) &&
        data.fallbackSlide >= 1 &&
        data.fallbackSlide !== data.slide &&
        Boolean(liveStageSlideStats[String(data.fallbackSlide)])
          ? data.fallbackSlide
          : undefined;
      const wasSelected = data.slide === liveStageSelectedSlide;
      const clearRun = clearLivePresentationSlide(
        activeEditor.api.presentation,
        { ...data, ...(validFallback !== undefined ? { fallbackSlide: validFallback } : { fallbackSlide: undefined }) },
        {
          signal: controller.signal,
          isCurrentlySelected: wasSelected,
          onSlideCleared: clearedSlide => {
            delete liveStageSlideStats[String(clearedSlide)];
            if (liveStagePlaceholderSlides.delete(clearedSlide)) publishPlaceholders();
            document.documentElement.dataset.liveStageSlides = JSON.stringify(liveStageSlideStats);
            if (clearedSlide === liveStageSelectedSlide) {
              liveStageSelectedSlideBlank = true;
            }
          },
        },
      );
      liveStageDrawPromise = clearRun;
      try {
        const cleared = await clearRun;
        if (typeof data.slide === "number") {
          delete liveStageSlideStats[String(data.slide)];
          document.documentElement.dataset.liveStageSlides = JSON.stringify(liveStageSlideStats);
        }
        if (cleared?.cleared === true && wasSelected) {
          if (validFallback !== undefined && cleared.selectedSlide === validFallback) {
            liveStageSelectedSlide = validFallback;
            liveStageSelectedSlideBlank = false;
          } else {
            liveStageSelectedSlideBlank = true;
          }
        }
        return {
          ...cleared,
          ...(Number.isInteger(liveStageSelectedSlide) ? { selectedSlide: liveStageSelectedSlide } : {}),
          selectedSlideBlank: liveStageSelectedSlideBlank,
        };
      } catch (error) {
        if (error && typeof error === "object") {
          if (!Number.isInteger(error.selectedSlide) && Number.isInteger(liveStageSelectedSlide)) {
            error.selectedSlide = liveStageSelectedSlide;
          }
          if (typeof error.selectedSlideBlank !== "boolean") {
            error.selectedSlideBlank = liveStageSelectedSlideBlank;
          }
        }
        throw error;
      } finally {
        if (liveStageDrawAbort === controller) liveStageDrawAbort = undefined;
        if (liveStageDrawPromise === clearRun) liveStageDrawPromise = null;
      }
    }
    if (data.method === "stage.drawSlide") {
      if (!liveStage || mode !== "edit" || activeEditor.suite !== "presentation") {
        const err = new Error("LIVE_STAGE_SESSION_CLOSED: No live stage session");
        err.code = "LIVE_STAGE_SESSION_CLOSED";
        throw err;
      }
      if (typeof data.generation === "number" && data.generation < liveStageGeneration) {
        return { slide: data.slide, objects: 0, canceled: true };
      }
      if (typeof data.drawId !== "string" || !data.drawId.trim()) {
        const err = new Error("LIVE_STAGE_SLIDE_ERROR: Missing required drawId for stage.drawSlide");
        err.code = "LIVE_STAGE_SLIDE_ERROR";
        err.untouched = true;
        throw err;
      }
      const drawId = data.drawId;
      stopLiveStageAttentionKeepAlive();
      liveStageDrawAbort?.abort();
      const controller = new AbortController();
      liveStageDrawAbort = controller;
      const writeStartedAt = performance.now();
      const drawRun = drawLivePresentationSlide(activeEditor.api.presentation, {
        ...data, cover: liveStagePlaceholderSlides.has(data.slide) || data.cover,
      }, {
        signal: controller.signal,
        onBeforeSlideMutate: async slideNum => {
          let onAbort;
          const abortPromise = new Promise((_, reject) => {
            const makeAbort = () => {
              const err = new Error("LIVE_STAGE_CANCELLED: Live stage slide drawing aborted");
              err.name = "AbortError";
              err.code = "LIVE_STAGE_CANCELLED";
              return err;
            };
            if (controller.signal.aborted) {
              reject(makeAbort());
              return;
            }
            onAbort = () => reject(makeAbort());
            controller.signal.addEventListener("abort", onAbort, { once: true });
          });
          try {
            // Do NOT swallow handshake errors/timeouts: only an acknowledged cover may release Kit to clear/switch slides.
            await Promise.race([
              reportLiveStageProgress({ drawId, slide: slideNum, phase: "preparing" }),
              abortPromise,
            ]);
          } finally {
            if (onAbort) controller.signal.removeEventListener("abort", onAbort);
          }
        },
        onSlideSelected: slideNum => {
          liveStageSelectedSlide = slideNum;
          liveStageSelectedSlideBlank = true;
          delete liveStageSlideStats[String(slideNum)];
          document.documentElement.dataset.liveStageSlides = JSON.stringify(liveStageSlideStats);
          void reportLiveStageProgress({ drawId, slide: slideNum, phase: "selected" }).catch(() => {});
        },
        onFirstChunkCommitted: slideNum => {
          if (data.pace === "compressed") {
            document.getElementById("canvas")?.animate?.([{ opacity: 0.88 }, { opacity: 1 }], 150);
          }
          void reportLiveStageProgress({ drawId, slide: slideNum, phase: "firstChunk" }).catch(() => {});
        },
      });
      liveStageDrawPromise = drawRun;
      try {
        const drawn = await drawRun;
        if (typeof drawn?.selectedSlide === "number") {
          liveStageSelectedSlide = drawn.selectedSlide;
          liveStageSelectedSlideBlank = false;
        }
        if (typeof drawn?.nativeShapes === "number") {
          document.documentElement.dataset.liveStageNativeShapes = String(drawn.nativeShapes);
        }
        if (typeof drawn?.slide === "number") {
          if (liveStagePlaceholderSlides.delete(drawn.slide)) publishPlaceholders();
          liveStageSlideStats[String(drawn.slide)] = {
            objects: drawn.objects ?? 0,
            nativeShapes: drawn.nativeShapes ?? 0,
            nativeImages: drawn.nativeImages ?? 0,
            partial: Boolean(drawn.partial),
            pace: data.pace ?? "full",
            writeMs: performance.now() - writeStartedAt,
            finishedAt: Date.now(),
          };
          document.documentElement.dataset.liveStageSlides = JSON.stringify(liveStageSlideStats);
        }
        if (data.pace === undefined || data.pace === "full") scheduleLiveStageAttentionKeepAlive();
        return drawn;
      } catch (error) {
        if (error && typeof error === "object") {
          if (!Number.isInteger(error.selectedSlide) && Number.isInteger(liveStageSelectedSlide)) {
            error.selectedSlide = liveStageSelectedSlide;
          }
          if (typeof error.selectedSlideBlank !== "boolean") {
            error.selectedSlideBlank = liveStageSelectedSlideBlank;
          }
        }
        throw error;
      } finally {
        if (liveStageDrawAbort === controller) liveStageDrawAbort = undefined;
        if (liveStageDrawPromise === drawRun) liveStageDrawPromise = null;
      }
    }
    const agent = data.method === "agent.exec";
    // The desktop sender validates the tool and derives its access from the contract.
    if (agent && !["read", "edit", "save"].includes(data.toolAccess)) throw new Error("Invalid editor tool access");
    const workbookSave = agent && data.toolAccess === "save";
    if (workbookSave && activeEditor.suite !== "sheet") throw new Error("Workbook save requires a Sheet editor.");
    const mutates = agent && data.toolAccess === "edit";
    if (data.method === "saveIntent" || workbookSave || data.method === "undo" || data.method === "redo" || mutates) {
      if (mode !== "edit") throw new Error("Document is read-only");
      changes.check();
    }
    if (data.method === "reload" || data.method === "setToolbar" || data.method === "setLanguage") {
      if (data.method === "setLanguage") {
        if (!Object.hasOwn(catalog.sharedLocales, data.language)) throw new Error("Unsupported editor language");
        if (data.language === language) return;
      }
      if (data.method === "setToolbar" && data.mode === toolbar) return;
      if (data.method === "reload" && typeof data.content !== "string") throw new Error("Missing document content");
      const nextToolbar = data.method === "setToolbar" ? data.mode : toolbar;
      toolbarOptions(nextToolbar, activeEditor.suite, catalog);
      if (mode === "edit") await activeBridge.prepare();
      let bootstrap = await changes.bootstrap();
      const revision = changes.revision;
      freshEditorPage ||= activeEditor.suite === "sheet" || data.method === "setLanguage";
      const previousToolbar = toolbar;
      activeBridge.dispose();
      stopLiveStageAttentionKeepAlive();
      uninstallLiveStageAttentionAlignment?.();
      uninstallLiveStageAttentionAlignment = undefined;
      uninstallSvgSlideHost?.();
      uninstallSvgSlideHost = undefined;
      uninstallEditorViewportDefaults?.();
      uninstallEditorViewportDefaults = undefined;
      await activeEditor.destroy();
      if (liveStage && activeEditor.suite === "presentation") {
        clearPresentationStageStats();
        liveStageSelectedSlide = undefined;
        liveStageSelectedSlideBlank = true;
      }
      activeBridge = activeEditor = undefined;
      if (changes.revision !== revision) bootstrap = await changes.bootstrap();
      toolbar = nextToolbar;
      const previousLanguage = language;
      if (data.method === "setLanguage") language = data.language;
      try {
        await mountEditor(data.method === "reload" ? { ...bootstrap, content: data.content,
          nextChangeSetRevision: data.nextChangeSetRevision } : bootstrap);
      } catch (error) {
        toolbar = previousToolbar;
        language = previousLanguage;
        await mountEditor(bootstrap);
        throw error;
      }
      return;
    }
    if (data.method === "exportCopy") {
      if (typeof data.copyToken !== "string") throw new Error("Missing copy request");
      if (mode === "edit") await activeBridge.prepare();
      return { complete: await changes.save(data.copyToken) };
    }
    if (data.method === "prepareUpdate") {
      if (mode === "readonly") return { complete: true };
      if (mode !== "edit") throw new Error("Editor is not ready");
      await activeBridge.prepare();
      const snapshot = await changes.bootstrap();
      if (!snapshot.unsaved && !activeBridge.dirty) return { complete: true };
      let complete = await changes.save();
      if (!complete && activeEditor.suite === "sheet") complete = await changes.save();
      activeBridge.reportState(!complete);
      return { complete };
    }
    if (data.method === "saveIntent" || workbookSave) {
      await activeBridge.prepare();
      const complete = await changes.save();
      activeBridge.reportState(!complete);
      if (workbookSave) {
        return complete ? { saved: true } :
          { saved: false, editorChanged: true, reason: "The workbook changed during saving." };
      }
      return { complete };
    }
    if (mutates) return agentMutations.run(activeBridge, changes, data);
    return activeBridge.execute(data);
  }
  documentPort.onmessage = ({ data }) => {
    if (data?.method === "saveIntent") {
      document.dispatchEvent(new CustomEvent("officedex:save-intent", { detail: { id: data.id, sessionId } }));
      if (!productionBridge) return;
    }
    if (typeof data?.method === "string" && typeof data.id === "string") {
      if (data.method === "stage.cancel") {
        // Out-of-band cancellation: never queue behind an active stage.drawSlide.
        if (!liveStage) {
          documentPort.postMessage({
            id: data.id,
            ok: false,
            error: "No live stage session",
            errorCode: "LIVE_STAGE_SESSION_CLOSED",
          });
          return;
        }
        const nextGen = typeof data.generation === "number" && Number.isSafeInteger(data.generation)
          ? Math.max(liveStageGeneration + 1, data.generation)
          : liveStageGeneration + 1;
        liveStageGeneration = nextGen;
        stopLiveStageAttentionKeepAlive();
        liveStageDrawAbort?.abort();
        const inFlight = liveStageDrawPromise;
        if (!inFlight) {
          documentPort.postMessage({
            id: data.id,
            ok: true,
            result: { status: "stopped", generation: liveStageGeneration },
          });
          return;
        }
        void Promise.race([
          inFlight.catch(() => {}),
          new Promise(resolve => setTimeout(resolve, 120)),
        ]).then(() => {
          const stopped = liveStageDrawPromise !== inFlight && liveStageDrawPromise === null;
          documentPort.postMessage({
            id: data.id,
            ok: true,
            result: { status: stopped ? "stopped" : "cancel_dispatched", generation: liveStageGeneration },
          });
        });
        return;
      }
      commands = commands.then(async () => {
        try {
          const result = await command(data);
          documentPort.postMessage({ id: data.id, ok: true, result });
        } catch (error) {
          const code = typeof error?.code === "string" && error.code
            ? error.code
            : error?.name === "AbortError"
              ? "LIVE_STAGE_CANCELLED"
              : undefined;
          const selectedSlide = Number.isInteger(error?.selectedSlide) && error.selectedSlide >= 1
            ? error.selectedSlide
            : undefined;
          const selectedSlideBlank = typeof error?.selectedSlideBlank === "boolean"
            ? error.selectedSlideBlank
            : undefined;
          const slideCleared = error?.slideCleared === true ? true : undefined;
          const untouched = error?.untouched === true ? true : undefined;
          const coverAckTimeout = error?.coverAckTimeout === true ? true : undefined;
          const staticPreviewFallback = error?.staticPreviewFallback === true ? true : undefined;
          documentPort.postMessage({
            id: data.id,
            ok: false,
            error: [error?.message, error?.cause?.message].filter(Boolean).join(": "),
            ...(code && { errorCode: code }),
            ...(selectedSlide !== undefined && { selectedSlide }),
            ...(selectedSlideBlank !== undefined && { selectedSlideBlank }),
            ...(slideCleared && { slideCleared: true }),
            ...(untouched && { untouched: true }),
            ...(coverAckTimeout && { coverAckTimeout: true }),
            ...(staticPreviewFallback && { staticPreviewFallback: true }),
          });
        }
      });
      return;
    }
    const p = pendingCalls.get(data?.id);
    if (p) {
      if (data.ok) {
        p.resolve(data.result);
      } else {
        p.reject(createPortCallError(data));
      }
    }
  };
  try {
    const bootstrap = await call("bootstrap");
    const { createOfflineEditor } = await import("/sdk.mjs");
    const baseUrl = new URL("/offline-resources/", location.origin).href;
    catalog = await (await fetch(baseUrl + "catalog.json")).json();
    productionBridge = bootstrap.mode === "edit" || bootstrap.mode === "readonly";
    demo = bootstrap.demo === true;
    liveStage = bootstrap.liveStage === true;
    toolbar = bootstrap.toolbar ?? "full";
    mountEditor = async ({ content, suite, nextChangeSetRevision, unsaved, mode: requestedMode, user, zoom }, resetSignal) => {
    const inputProbe = suite === "sheet" && e.data.inputProbe === true;
    mode = inputProbe ? "edit" : requestedMode ?? "readonly";
    let container = document.querySelector("#canvas");
    const root = container;
    let replacement;
    let create = createOfflineEditor;
    if (freshEditorPage || resetSignal) {
      const frame = document.createElement("iframe");
      frame.title = `OfficeDex ${suite}`;
      frame.style.cssText = "display:block;width:100%;height:100%;border:0";
      frame.src = `${location.pathname}?editorSurface=1`;
      const loaded = new Promise(resolve => frame.addEventListener("load", resolve, { once: true }));
      if (resetSignal) {
        replacement = frame;
        frame.style.position = "absolute";
        frame.style.inset = "0";
        frame.style.visibility = "hidden";
        root.append(frame);
      } else container.replaceChildren(frame);
      await loaded;
      container = frame.contentDocument.querySelector("#canvas");
      create = frame.contentWindow.createSurfaceEditor;
    }
    const sdkLanguage = Object.hasOwn(catalog.sharedLocales, language) ? language : "en-US";
    document.documentElement.lang = sdkLanguage;
    container.ownerDocument.documentElement.lang = sdkLanguage;
    const editor = await create({
      suite, container, content,
      ...(toolbar === "full" ? {} : { toolbar: toolbarOptions(toolbar, suite, catalog) }),
      ...(mode === "edit" ? { mode,
        ...(suite === "sheet" ? { user: user ?? { uid: "1", name: "OfficeDex" } } : { nextChangeSetRevision }),
        attachment: { store: {
          async store({ file, extension, kind, signal }) {
            const agentImage = pendingImage?.name === file.name ? pendingImage : undefined;
            try {
              const bytes = await file.arrayBuffer();
              signal?.throwIfAborted();
              const { reference } = await storeMedia({ bytes, extension, kind });
              if (agentImage) agentImage.reference = reference;
              return { resourceRef: reference };
            } catch (error) {
              agentImage?.reject(error);
              throw error;
            }
          },
          // Completed streams in the disposable probe have no host-side reservation.
          async cancel() {},
        } },
      } : { mode: "readonly" }),
      language: sdkLanguage, direction: "ltr", resources: {
        baseUrl, catalog, runtimeScripts: ["shared/react.js", "shared/react-dom.js", "shared/react-aliases.js"],
      },
      assets: { baseUrl: location.origin, resolveReadUrl: mediaReadUrl },
      fontProvider: {
        async getSystemCatalog() {
          const { pending, schemaVersion, catalogVersion, fonts } = await call("fontCatalog");
          return { status: "available", pending, catalog: { schemaVersion, catalogVersion, fonts } };
        },
        async readResource(id, { signal } = {}) {
          const params = new URLSearchParams({ id });
          if (liveStage && sessionId) params.set("session", sessionId);
          const response = await fetch(`/host/font?${params}`, { signal });
          if (!response.ok) throw new Error(`Font read failed (${response.status})`);
          return new Uint8Array(await response.arrayBuffer());
        },
      },
    });
    if (mode === "edit") editor.on("change", change => {
      if (inputProbe) document.dispatchEvent(new CustomEvent("officedex:probe-change", { detail: change }));
      // Live stage scratch decks are ephemeral previews never persisted to disk;
      // skipping changeset persistence prevents background Kit writes from racing
      // with closing the stage and opening the final .pptx artifact.
      if (productionBridge && !liveStage) {
        if (suite === "sheet" && sheetCalculationMetadata(change.body)) return;
        changes.apply(change.body).catch(fault);
        activeBridge?.reportState(true);
        const reference = pendingImage?.reference;
        if (reference && change.body.includes(reference.split("/").at(-1))) pendingImage.resolve(reference);
      }
    });
    try {
      await editor.start();
      if (suite === "sheet" && Number.isFinite(zoom)) await editor.setZoom(zoom);
      resetSignal?.throwIfAborted();
    } catch (error) {
      await editor.destroy();
      replacement?.remove();
      throw error;
    }
    if (replacement) {
      for (const child of [...root.childNodes]) {
        if (child !== replacement) child.remove();
      }
      replacement.style.position = "";
      replacement.style.inset = "";
      replacement.style.visibility = "";
    }
    uninstallEditorViewportDefaults?.();
    uninstallEditorViewportDefaults = undefined;
    try {
      uninstallEditorViewportDefaults = await installEditorViewportDefaults(container, suite, { signal: resetSignal });
    } catch (error) {
      if (resetSignal?.aborted) throw error;
      console.warn("[editor] viewport defaults unavailable:", error?.message ?? error);
    }
    if (suite === "presentation") {
      uninstallLiveStageAttentionAlignment?.();
      uninstallLiveStageAttentionAlignment = liveStage ? installLiveStageAttentionAlignment(container) : undefined;
      uninstallSvgSlideHost?.();
      uninstallSvgSlideHost = undefined;
      try {
        const compiler = await loadSvgSlideCompiler();
        uninstallSvgSlideHost = installPresentationSvgSlideHost({ compiler });
      } catch (error) {
        // Non-fatal for standard editing when svg-slide.js is absent in minimal probes;
        // live stage calls surface SVG_SLIDE_UNSUPPORTED if invoked without it.
        console.warn("[editor] __presentationSvgSlide unavailable:", error?.message ?? error);
      }
    }
    activeEditor = editor;
    activeBridge = new EditorAgentBridge(editor, call, fault, unsaved === true, async (args, insert) => {
      const file = await imageFile(args, container.ownerDocument.defaultView);
      return confirmSheetImage(file, insert);
    });
    if (productionBridge) activeBridge.observe();
    delete document.documentElement.dataset.error;
    document.documentElement.dataset.ready = suite;
    if (productionBridge && !liveStage && !demo) {
      // Kit's start resolves after the suite's mount and ready hooks, not after the
      // browser has had a rendering opportunity. Do not send this with state.
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (activeEditor !== editor || !editor.state().contentReady ||
            !container.firstElementChild || !container.getBoundingClientRect().width) return;
        void call("reportFirstPaint").catch(fault);
      }));
    }
    };
    await mountEditor(bootstrap);
  } catch (error) {
    document.querySelector("#canvas").textContent = error.message;
    document.documentElement.dataset.error = error.message;
    console.error(error);
  }
});
if (globalThis.window) {
  if (new URLSearchParams(location.search).get("editorSurface") === "1") {
    window.createSurfaceEditor = async options => (await import("/sdk.mjs")).createOfflineEditor(options);
  } else {
    parent.postMessage({ type: "kit:connect", id: sessionId }, parentOrigin);
  }
}
