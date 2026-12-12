import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  isPreviewImageMime,
  maxPresentationPreviewImageRefs,
  maxPresentationPreviewSlidePixels,
  normalizePreviewSvg,
  validateDataImageUrl,
  validateEncodedImage,
  validateSvgCssResources,
  type ImageValidationSuccess,
} from "@officedex/contracts/stream-protocol";
import { useT } from "@officedex/ui-shared/i18n";
import type { DesktopAPI, VibeOp } from "../shared/types";

const MAX_EXPANDED_SVG_BYTES = 5 * 1024 * 1024;
// Raw SVG input is already capped at 1 MiB, so allowing 1 MiB of pre-serialization headroom during
// DOM embedding guarantees we never drop an image that actually serializes to <= 5 MiB UTF-8
// (after subtracting replaced hrefs/comments) while still bounding peak memory before XMLSerializer.
const EMBED_LOOP_MEMORY_CEILING_BYTES = MAX_EXPANDED_SVG_BYTES + 1024 * 1024;
const UTF8_ENCODER = new TextEncoder();
const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";

function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}
const SKIPPED_USE_ATTRS = new Set(["href", "preserveaspectratio", "crossorigin", "decoding"]);
const ORIG_HREF_CSS_ATTR = "data-odx-orig-href";
const ORIG_XLINK_HREF_CSS_ATTR = "data-odx-orig-xlink-href";
const LIVE_HREF_CSS_ATTR = "data-odx-live-href";
const LIVE_XLINK_HREF_CSS_ATTR = "data-odx-live-xlink-href";
const FORBIDDEN_SVG_ELEMENTS = new Set(["script", "foreignobject", "iframe", "object", "embed"]);
const XML_NS = "http://www.w3.org/XML/1998/namespace";
const XMLNS_NS = "http://www.w3.org/2000/xmlns/";

function isRemovableMetadataAttr(attr: Attr): boolean {
  const local = attr.localName.toLowerCase();
  if (local.startsWith("data-") || local.startsWith("aria-")) return true;
  if (local === "title" || local === "desc" || local === "role") return true;
  if (
    attr.prefix &&
    attr.namespaceURI &&
    attr.namespaceURI !== SVG_NS &&
    attr.namespaceURI !== XLINK_NS &&
    attr.namespaceURI !== XML_NS &&
    attr.namespaceURI !== XMLNS_NS
  ) {
    return true;
  }
  return false;
}

function clipCodePoints(text: string, maxCodePoints: number): string {
  const points = Array.from(text);
  if (points.length <= maxCodePoints) return text;
  return `${points.slice(0, Math.max(0, maxCodePoints - 3)).join("")}...`;
}

function unescapeCssSelectorText(css: string): string {
  // Strip CSS comments and decode CSS backslash escapes (`\64 ` -> `d`, `\-` -> `-`, line continuations)
  // so attribute selectors like `[\64 ata-note]` are recognized as referencing `data-note` (R57 P3).
  return css
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\\(?:\r\n|[\r\n\f])/g, "")
    .replace(/\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?|\\(.)/g, (_match, hex: string | undefined, ch: string | undefined) => {
      if (hex) {
        const cp = Number.parseInt(hex, 16);
        return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "\ufffd";
      }
      return ch ?? "";
    });
}

function hasCssImageDependentSelector(root: Element): boolean {
  for (const styleEl of Array.from(root.querySelectorAll("style"))) {
    const css = unescapeCssSelectorText(styleEl.textContent ?? "");
    // Any CSS attribute selector targeting `<image>`-only attributes skipped on `<use>`
    // (`decoding`, `crossorigin`, `preserveAspectRatio`, `href`) requires keeping `<image>` (R67 P2-2).
    for (const attrMatch of css.matchAll(/\[\s*(?:[^\s\]=~|^$*]*\|)?([^\s\]=~|^$*]+)/gu)) {
      const localAttr = attrMatch[1].toLowerCase().replace(/^.*:/, "");
      if (SKIPPED_USE_ATTRS.has(localAttr)) {
        return true;
      }
    }
    const masked = css
      .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""')
      .replace(/\[[^\]]*\]/g, "[]");
    for (const match of masked.matchAll(/([^{};]+)\{/g)) {
      const prelude = match[1];
      if (/^\s*@/.test(prelude)) continue;
      if (
        /(?:^|[\s,+>~|(])(?:image|use)(?=$|[\s.,#:[>+~),])/i.test(prelude) ||
        /:(?:first|last|only|nth|nth-last)-(?:of-type|child)\b/i.test(prelude)
      ) {
        return true;
      }
    }
  }
  return false;
}

function hasCssDefsDependentSelector(root: Element): boolean {
  for (const styleEl of Array.from(root.querySelectorAll("style"))) {
    const css = unescapeCssSelectorText(styleEl.textContent ?? "");
    const masked = css
      .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""')
      .replace(/\[[^\]]*\]/g, "[]");
    for (const match of masked.matchAll(/([^{};]+)\{/g)) {
      const prelude = match[1];
      if (/^\s*@/.test(prelude)) continue;
      if (
        /(?:^|[\s,+>~|(])defs(?=$|[\s.,#:[>+~),])/i.test(prelude) ||
        /:(?:first|last|only|nth|nth-last)-(?:of-type|child)\b/i.test(prelude) ||
        /:empty\b/i.test(prelude) ||
        /[+~]/.test(prelude)
      ) {
        return true;
      }
    }
  }
  return false;
}

function hasCssHrefAttrSelector(root: Element): boolean {
  for (const styleEl of Array.from(root.querySelectorAll("style"))) {
    const css = unescapeCssSelectorText(styleEl.textContent ?? "");
    for (const attrMatch of css.matchAll(/\[\s*(?:[^\s\]=~|^$*]*\|)?([^\s\]=~|^$*]+)/gu)) {
      if (attrMatch[1].toLowerCase().replace(/^.*:/, "") === "href") return true;
    }
  }
  return false;
}

type HrefRewriteOptions = {
  rewrotePlain: boolean;
  rewroteXlink: boolean;
  removedDualXlink: boolean;
};

type ParsedHrefBracket = {
  kind: "plain" | "xlink" | "any";
  hasOperator: boolean;
  leadWs: string;
  normalizedLiveName: string;
  rest: string;
  closed: boolean;
};

const CSS_ATTR_IDENT_ATOM = String.raw`(?:\\(?:\r\n|[0-9a-fA-F]{1,6}[ \t\r\n\f]?|[\s\S])|[^\s\]=~|^$*])`;
const CSS_HREF_BRACKET_RE = new RegExp(
  `^(\\s*)(?:((?:${CSS_ATTR_IDENT_ATOM}*|\\*))\\|(?!=))?(${CSS_ATTR_IDENT_ATOM}+)(\\s*(?:[~|^$*]?=[\\s\\S]*)?)$`,
  "u",
);

function parseHrefBracket(segment: string): ParsedHrefBracket | null {
  const closed = segment.endsWith("]");
  const inner = segment.slice(1, closed ? -1 : undefined);
  const m = CSS_HREF_BRACKET_RE.exec(inner);
  if (!m) return null;
  const [, leadWs, rawNs, rawLocal, rest] = m;
  let kind: "plain" | "xlink" | "any";
  let normalizedLiveName: string;
  if (rawNs !== undefined) {
    if (unescapeCssSelectorText(rawLocal).trim().toLowerCase() !== "href") return null;
    const ns = unescapeCssSelectorText(rawNs).trim();
    if (ns === "") {
      kind = "plain";
      normalizedLiveName = "href";
    } else if (ns === "*") {
      kind = "any";
      normalizedLiveName = "*|href";
    } else {
      kind = "xlink";
      normalizedLiveName = `${rawNs}|href`;
    }
  } else {
    const decoded = unescapeCssSelectorText(rawLocal).trim().toLowerCase();
    if (decoded === "href") {
      kind = "plain";
      normalizedLiveName = "href";
    } else if (decoded.endsWith(":href")) {
      kind = "xlink";
      normalizedLiveName = `${decoded.slice(0, -5)}\\:href`;
    } else {
      return null;
    }
  }
  return {
    kind,
    hasOperator: /^\s*[~|^$*]?=/.test(rest),
    leadWs,
    normalizedLiveName,
    rest,
    closed,
  };
}

function scanCssBracket(text: string, start: number): number {
  let j = start + 1;
  while (j < text.length) {
    const c = text[j];
    if (c === "\\") { j += 2; continue; }
    if (c === '"' || c === "'") {
      const q = c;
      j += 1;
      while (j < text.length) {
        if (text[j] === "\\") { j += 2; continue; }
        if (text[j] === q) { j += 1; break; }
        j += 1;
      }
      continue;
    }
    if (c === "]") { j += 1; break; }
    j += 1;
  }
  return j;
}

function buildHrefBracketAlts(
  parsed: ParsedHrefBracket,
  opts: HrefRewriteOptions,
  context: "top" | "not" | "nested",
): string[] | null {
  const end = parsed.closed ? "]" : "";
  const live = `[${parsed.leadWs}${parsed.normalizedLiveName}${parsed.rest}${end}`;
  if (!parsed.hasOperator) {
    if (parsed.kind === "xlink" && opts.removedDualXlink) {
      const mirror = `[${parsed.leadWs}${ORIG_XLINK_HREF_CSS_ATTR}${end}`;
      if (context === "not") return [`:not(${live}):not(${mirror})`];
      if (context === "nested") return [`${live}, ${mirror}`];
      return [live, mirror];
    }
    return null;
  }
  if (parsed.kind === "plain") {
    if (!opts.rewrotePlain) return null;
    const mirror = `[${parsed.leadWs}${ORIG_HREF_CSS_ATTR}${parsed.rest}${end}`;
    if (context === "not") {
      return [
        `:not(${live}):where(:not([${ORIG_HREF_CSS_ATTR}]))`,
        `:where([${ORIG_HREF_CSS_ATTR}]):not(${mirror})`,
      ];
    }
    if (context === "nested") return [`${live}, ${mirror}`];
    return [`${live}:where(:not([${ORIG_HREF_CSS_ATTR}]))`, mirror];
  }
  if (parsed.kind === "xlink") {
    if (!opts.rewroteXlink) return null;
    const mirror = `[${parsed.leadWs}${ORIG_XLINK_HREF_CSS_ATTR}${parsed.rest}${end}`;
    if (context === "not") {
      return [
        `:not(${live}):where(:not([${ORIG_XLINK_HREF_CSS_ATTR}]))`,
        `:where([${ORIG_XLINK_HREF_CSS_ATTR}]):not(${mirror})`,
      ];
    }
    if (context === "nested") return [`${live}, ${mirror}`];
    return [`${live}:where(:not([${ORIG_XLINK_HREF_CSS_ATTR}]))`, mirror];
  }
  // Wildcard namespace `[*|href=...]`
  if (!opts.rewrotePlain && !opts.rewroteXlink) return null;
  const plainMirror = `[${parsed.leadWs}${ORIG_HREF_CSS_ATTR}${parsed.rest}${end}`;
  const xlinkMirror = `[${parsed.leadWs}${ORIG_XLINK_HREF_CSS_ATTR}${parsed.rest}${end}`;
  const guards = `${opts.rewrotePlain ? `:where(:not([${ORIG_HREF_CSS_ATTR}]))` : ""}${opts.rewroteXlink ? `:where(:not([${ORIG_XLINK_HREF_CSS_ATTR}]))` : ""}`;
  if (context === "not") {
    const alts = [`:not(${live})${guards}`];
    if (opts.rewrotePlain) alts.push(`:where([${ORIG_HREF_CSS_ATTR}]):not(${plainMirror})`);
    if (opts.rewroteXlink) alts.push(`:where([${ORIG_XLINK_HREF_CSS_ATTR}]):not(${xlinkMirror})`);
    return alts;
  }
  if (context === "nested") {
    const parts = [live];
    if (opts.rewrotePlain) parts.push(plainMirror);
    if (opts.rewroteXlink) parts.push(xlinkMirror);
    return [parts.join(", ")];
  }
  const alts = [`${live}${guards}`];
  if (opts.rewrotePlain) alts.push(plainMirror);
  if (opts.rewroteXlink) alts.push(xlinkMirror);
  return alts;
}

function scanCssParens(text: string, openIdx: number): number {
  let j = openIdx + 1;
  let depth = 1;
  while (j < text.length && depth > 0) {
    const c = text[j];
    if (c === "/" && text[j + 1] === "*") {
      const end = text.indexOf("*/", j + 2);
      j = end >= 0 ? end + 2 : text.length;
      continue;
    }
    if (c === "\\") { j += 2; continue; }
    if (c === '"' || c === "'") {
      const q = c;
      j += 1;
      while (j < text.length) {
        if (text[j] === "\\") { j += 2; continue; }
        if (text[j] === q) { j += 1; break; }
        j += 1;
      }
      continue;
    }
    if (c === "[") { j = scanCssBracket(text, j); continue; }
    if (c === "(") depth += 1;
    else if (c === ")") depth -= 1;
    j += 1;
  }
  return j;
}

function splitTopLevelCssList(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let i = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end >= 0 ? end + 2 : text.length;
      continue;
    }
    if (ch === "\\") { i += 2; continue; }
    if (ch === '"' || ch === "'") {
      const q = ch;
      i += 1;
      while (i < text.length) {
        if (text[i] === "\\") { i += 2; continue; }
        if (text[i] === q) { i += 1; break; }
        i += 1;
      }
      continue;
    }
    if (ch === "[") { bracketDepth += 1; i += 1; continue; }
    if (ch === "]") { if (bracketDepth > 0) bracketDepth -= 1; i += 1; continue; }
    if (ch === "(") { parenDepth += 1; i += 1; continue; }
    if (ch === ")") { if (parenDepth > 0) parenDepth -= 1; i += 1; continue; }
    if (ch === "," && parenDepth === 0 && bracketDepth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
    i += 1;
  }
  parts.push(text.slice(start));
  return parts;
}

function splitTrailingCompound(prefix: string): { head: string; compound: string } {
  let i = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let lastBoundary = 0;
  while (i < prefix.length) {
    const ch = prefix[i];
    if (ch === "/" && prefix[i + 1] === "*") {
      const end = prefix.indexOf("*/", i + 2);
      i = end >= 0 ? end + 2 : prefix.length;
      continue;
    }
    if (ch === "\\") { i += 2; continue; }
    if (ch === '"' || ch === "'") {
      const q = ch;
      i += 1;
      while (i < prefix.length) {
        if (prefix[i] === "\\") { i += 2; continue; }
        if (prefix[i] === q) { i += 1; break; }
        i += 1;
      }
      continue;
    }
    if (ch === "[") { bracketDepth += 1; i += 1; continue; }
    if (ch === "]") { if (bracketDepth > 0) bracketDepth -= 1; i += 1; continue; }
    if (ch === "(") { parenDepth += 1; i += 1; continue; }
    if (ch === ")") { if (parenDepth > 0) parenDepth -= 1; i += 1; continue; }
    if (parenDepth === 0 && bracketDepth === 0 && /[\s>+~]/.test(ch)) {
      lastBoundary = i + 1;
    }
    i += 1;
  }
  return { head: prefix.slice(0, lastBoundary), compound: prefix.slice(lastBoundary) };
}

type GuardedBranch = { inner: string; guard: string };

function buildHrefBracketGuarded(
  parsed: ParsedHrefBracket,
  opts: HrefRewriteOptions,
): GuardedBranch[] | null {
  const end = parsed.closed ? "]" : "";
  const live = `[${parsed.leadWs}${parsed.normalizedLiveName}${parsed.rest}${end}`;
  if (!parsed.hasOperator) {
    if (parsed.kind === "xlink" && opts.removedDualXlink) {
      return [
        { inner: live, guard: "" },
        { inner: `[${parsed.leadWs}${ORIG_XLINK_HREF_CSS_ATTR}${end}`, guard: "" },
      ];
    }
    return null;
  }
  if (parsed.kind === "plain") {
    if (!opts.rewrotePlain) return null;
    const mirror = `[${parsed.leadWs}${ORIG_HREF_CSS_ATTR}${parsed.rest}${end}`;
    return [
      { inner: live, guard: `:where(:not([${ORIG_HREF_CSS_ATTR}]))` },
      { inner: mirror, guard: "" },
    ];
  }
  if (parsed.kind === "xlink") {
    if (!opts.rewroteXlink) return null;
    const mirror = `[${parsed.leadWs}${ORIG_XLINK_HREF_CSS_ATTR}${parsed.rest}${end}`;
    return [
      { inner: live, guard: `:where(:not([${ORIG_XLINK_HREF_CSS_ATTR}]))` },
      { inner: mirror, guard: "" },
    ];
  }
  if (!opts.rewrotePlain && !opts.rewroteXlink) return null;
  const plainMirror = `[${parsed.leadWs}${ORIG_HREF_CSS_ATTR}${parsed.rest}${end}`;
  const xlinkMirror = `[${parsed.leadWs}${ORIG_XLINK_HREF_CSS_ATTR}${parsed.rest}${end}`;
  const liveGuard = `${opts.rewrotePlain ? `:where(:not([${ORIG_HREF_CSS_ATTR}]))` : ""}${opts.rewroteXlink ? `:where(:not([${ORIG_XLINK_HREF_CSS_ATTR}]))` : ""}`;
  const out: GuardedBranch[] = [{ inner: live, guard: liveGuard }];
  if (opts.rewrotePlain) out.push({ inner: plainMirror, guard: "" });
  if (opts.rewroteXlink) out.push({ inner: xlinkMirror, guard: "" });
  return out;
}

function buildHrefBracketInlineInsidePseudo(
  parsed: ParsedHrefBracket,
  opts: HrefRewriteOptions,
): string[] | null {
  const end = parsed.closed ? "]" : "";
  const live = `[${parsed.leadWs}${parsed.normalizedLiveName}${parsed.rest}${end}`;
  if (!parsed.hasOperator) {
    if (parsed.kind === "xlink" && opts.removedDualXlink) {
      return [live, `[${parsed.leadWs}${ORIG_XLINK_HREF_CSS_ATTR}${end}`];
    }
    return null;
  }
  if (parsed.kind === "plain") {
    if (!opts.rewrotePlain) return null;
    return [
      `${live}[${LIVE_HREF_CSS_ATTR}]`,
      `[${parsed.leadWs}${ORIG_HREF_CSS_ATTR}${parsed.rest}${end}`,
    ];
  }
  if (parsed.kind === "xlink") {
    if (!opts.rewroteXlink) return null;
    return [
      `${live}[${LIVE_XLINK_HREF_CSS_ATTR}]`,
      `[${parsed.leadWs}${ORIG_XLINK_HREF_CSS_ATTR}${parsed.rest}${end}`,
    ];
  }
  if (!opts.rewrotePlain && !opts.rewroteXlink) return null;
  const out = [
    `${live}${opts.rewrotePlain ? `[${LIVE_HREF_CSS_ATTR}]` : ""}${opts.rewroteXlink ? `[${LIVE_XLINK_HREF_CSS_ATTR}]` : ""}`,
  ];
  if (opts.rewrotePlain) out.push(`[${parsed.leadWs}${ORIG_HREF_CSS_ATTR}${parsed.rest}${end}`);
  if (opts.rewroteXlink) out.push(`[${parsed.leadWs}${ORIG_XLINK_HREF_CSS_ATTR}${parsed.rest}${end}`);
  return out;
}

function expandSelectorHeadInsidePseudo(head: string, opts: HrefRewriteOptions): string[] {
  if (!head) return [""];
  let parts = [""];
  const appendLit = (chunk: string) => {
    for (let k = 0; k < parts.length; k += 1) parts[k] += chunk;
  };
  let i = 0;
  while (i < head.length) {
    const ch = head[i];
    if (ch === "/" && head[i + 1] === "*") {
      const end = head.indexOf("*/", i + 2);
      const stop = end >= 0 ? end + 2 : head.length;
      appendLit(head.slice(i, stop));
      i = stop;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < head.length) {
        if (head[j] === "\\") { j += 2; continue; }
        if (head[j] === ch) { j += 1; break; }
        j += 1;
      }
      appendLit(head.slice(i, j));
      i = j;
      continue;
    }
    if (ch === "[") {
      const j = scanCssBracket(head, i);
      const segment = head.slice(i, j);
      const parsed = parseHrefBracket(segment);
      const alts = parsed ? buildHrefBracketInlineInsidePseudo(parsed, opts) : null;
      if (alts) {
        if (parts.length * alts.length <= 16) {
          parts = parts.flatMap(p => alts.map(a => p + a));
        } else {
          appendLit(alts[alts.length - 1]);
        }
      } else {
        appendLit(segment);
      }
      i = j;
      continue;
    }
    appendLit(ch);
    i += 1;
  }
  return parts;
}

function rewriteFunctionalArg(arg: string, opts: HrefRewriteOptions): GuardedBranch[] {
  const { head, compound } = splitTrailingCompound(arg);
  const expandedHeads = expandSelectorHeadInsidePseudo(head, opts);
  let branches: GuardedBranch[] = expandedHeads.map(h => ({ inner: h, guard: "" }));
  const appendLiteral = (chunk: string) => {
    for (const b of branches) b.inner += chunk;
  };
  const appendGuarded = (alts: GuardedBranch[]) => {
    if (branches.length * alts.length <= 16) {
      branches = branches.flatMap(b =>
        alts.map(a => ({
          inner: b.inner + a.inner,
          guard: b.guard.includes(a.guard) ? b.guard : b.guard + a.guard,
        })),
      );
    } else {
      const last = alts[alts.length - 1];
      for (const b of branches) {
        b.inner += last.inner;
        if (!b.guard.includes(last.guard)) b.guard += last.guard;
      }
    }
  };
  let i = 0;
  while (i < compound.length) {
    const ch = compound[i];
    if (ch === "/" && compound[i + 1] === "*") {
      const end = compound.indexOf("*/", i + 2);
      const stop = end >= 0 ? end + 2 : compound.length;
      appendLiteral(compound.slice(i, stop));
      i = stop;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < compound.length) {
        if (compound[j] === "\\") { j += 2; continue; }
        if (compound[j] === ch) { j += 1; break; }
        j += 1;
      }
      appendLiteral(compound.slice(i, j));
      i = j;
      continue;
    }
    if (ch === ":") {
      const fnMatch = /^:(is|where)\(/i.exec(compound.slice(i));
      if (fnMatch) {
        const openIdx = i + fnMatch[0].length - 1;
        const closeIdx = scanCssParens(compound, openIdx);
        if (closeIdx > openIdx + 1 && compound[closeIdx - 1] === ")") {
          const innerArgs = splitTopLevelCssList(compound.slice(openIdx + 1, closeIdx - 1));
          const subAlts: GuardedBranch[] = [];
          let anyChanged = false;
          for (const sub of innerArgs) {
            const trimmed = sub.trim();
            if (!trimmed) continue;
            const res = rewriteFunctionalArg(trimmed, opts);
            if (res.length !== 1 || res[0].inner !== trimmed || res[0].guard !== "") anyChanged = true;
            for (const r of res) {
              subAlts.push({ inner: `:${fnMatch[1]}(${r.inner})`, guard: r.guard });
            }
          }
          if (anyChanged && subAlts.length > 0) {
            appendGuarded(subAlts);
            i = closeIdx;
            continue;
          }
        }
      }
    }
    if (ch === "[") {
      const j = scanCssBracket(compound, i);
      const segment = compound.slice(i, j);
      const parsed = parseHrefBracket(segment);
      const alts = parsed ? buildHrefBracketGuarded(parsed, opts) : null;
      if (alts) {
        appendGuarded(alts);
      } else {
        appendLiteral(segment);
      }
      i = j;
      continue;
    }
    appendLiteral(ch);
    i += 1;
  }
  return branches;
}

function isStructureOrDefsSelector(sel: string): boolean {
  const unescaped = unescapeCssSelectorText(sel);
  const masked = unescaped
    .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""')
    .replace(/\[[^\]]*\]/g, "[]");
  return (
    /(?:^|[\s,+>~|(])defs(?=$|[\s.,#:[>+~),])/i.test(masked) ||
    /:(?:first|last|only|nth|nth-last)-(?:of-type|child)\b/i.test(masked) ||
    /:empty\b/i.test(masked) ||
    /[+~]/.test(masked)
  );
}

const MAX_DEFS_PROBE_QUERIES = 64;

function extractCssRuleSelectors(root: Element): string[] {
  const selectors: string[] = [];
  for (const styleEl of Array.from(root.querySelectorAll("style"))) {
    const css = styleEl.textContent ?? "";
    let i = 0;
    let braceDepth = 0;
    let inAtPrelude = false;
    let preludeStart = 0;
    while (i < css.length) {
      const ch = css[i];
      if (ch === "/" && css[i + 1] === "*") {
        const end = css.indexOf("*/", i + 2);
        i = end >= 0 ? end + 2 : css.length;
        continue;
      }
      if (ch === '"' || ch === "'") {
        const q = ch;
        i += 1;
        while (i < css.length) {
          if (css[i] === "\\") { i += 2; continue; }
          if (css[i] === q) { i += 1; break; }
          i += 1;
        }
        continue;
      }
      if (ch === "@" && braceDepth === 0 && !inAtPrelude) {
        inAtPrelude = true;
        i += 1;
        continue;
      }
      if (ch === "{") {
        if (inAtPrelude) {
          inAtPrelude = false;
          i += 1;
          preludeStart = i;
          continue;
        }
        if (braceDepth === 0) {
          const prelude = css.slice(preludeStart, i).trim();
          if (prelude) selectors.push(prelude);
        }
        braceDepth += 1;
        i += 1;
        continue;
      }
      if (ch === "}") {
        if (braceDepth > 0) braceDepth -= 1;
        inAtPrelude = false;
        i += 1;
        if (braceDepth === 0) preludeStart = i;
        continue;
      }
      if (ch === ";") {
        if (inAtPrelude || braceDepth === 0) {
          inAtPrelude = false;
          i += 1;
          preludeStart = i;
          continue;
        }
      }
      i += 1;
    }
  }
  return selectors;
}

function rewriteSingleSelector(sel: string, opts: HrefRewriteOptions): string[] {
  let variants = [""];
  const appendLiteral = (chunk: string) => {
    for (let k = 0; k < variants.length; k += 1) variants[k] += chunk;
  };
  const appendAlts = (alts: string[]) => {
    if (alts.length === 1) {
      appendLiteral(alts[0]);
      return;
    }
    if (variants.length * alts.length <= 16) {
      variants = variants.flatMap(v => alts.map(a => v + a));
    } else {
      appendLiteral(alts[alts.length - 1]);
    }
  };
  let i = 0;
  let parenDepth = 0;
  while (i < sel.length) {
    const ch = sel[i];
    if (ch === "/" && sel[i + 1] === "*") {
      const end = sel.indexOf("*/", i + 2);
      const stop = end >= 0 ? end + 2 : sel.length;
      appendLiteral(sel.slice(i, stop));
      i = stop;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < sel.length) {
        if (sel[j] === "\\") { j += 2; continue; }
        if (sel[j] === ch) { j += 1; break; }
        j += 1;
      }
      appendLiteral(sel.slice(i, j));
      i = j;
      continue;
    }
    if (parenDepth === 0 && ch === ":") {
      const fnMatch = /^:(not|is|where)\(/i.exec(sel.slice(i));
      if (fnMatch) {
        const fnName = fnMatch[1].toLowerCase();
        const openIdx = i + fnMatch[0].length - 1;
        const closeIdx = scanCssParens(sel, openIdx);
        if (closeIdx > openIdx + 1 && sel[closeIdx - 1] === ")") {
          const inner = sel.slice(openIdx + 1, closeIdx - 1);
          const args = splitTopLevelCssList(inner);
          if (fnName === "not") {
            const parsedArgs = args.map(rawArg => {
              const trimmed = rawArg.trim();
              if (trimmed.startsWith("[") && scanCssBracket(trimmed, 0) === trimmed.length) {
                const parsed = parseHrefBracket(trimmed);
                const alts = parsed ? buildHrefBracketAlts(parsed, opts, "not") : null;
                if (alts) return { trimmed, alts };
              }
              return { trimmed, alts: null as string[] | null };
            });
            if (parsedArgs.some(item => item.alts !== null)) {
              for (const item of parsedArgs) {
                if (item.alts) {
                  appendAlts(item.alts);
                } else if (item.trimmed) {
                  appendLiteral(`:not(${item.trimmed})`);
                }
              }
              i = closeIdx;
              continue;
            }
          } else {
            // `:is(...)` / `:where(...)`: keep the functional pseudo-class wrapper intact so complex
            // ancestor chains (`g > :is(svg image[href="pic.png"])`), preceding compound selectors
            // (`:is(image.special[href="pic.png"] + rect)`), compound intersections
            // (`image:is(image[href="pic.png"])`), `:is(#sentinel, [href="pic.png"])` max-specificity
            // rules, and `:where()` zero specificity are ALL preserved accurately in both browsers
            // and JSDOM `nwsapi` (R71/R72/R73/R74 P2).
            const unguardedInners: string[] = [];
            const guardedGroups = new Map<string, string[]>();
            let anyChanged = false;
            for (const rawArg of args) {
              const trimmed = rawArg.trim();
              if (!trimmed) continue;
              const rewritten = rewriteFunctionalArg(trimmed, opts);
              if (rewritten.length === 1 && rewritten[0].inner === trimmed && rewritten[0].guard === "") {
                unguardedInners.push(trimmed);
              } else {
                anyChanged = true;
                for (const branch of rewritten) {
                  if (!branch.guard) {
                    unguardedInners.push(branch.inner);
                  } else {
                    const list = guardedGroups.get(branch.guard) ?? [];
                    list.push(branch.inner);
                    guardedGroups.set(branch.guard, list);
                  }
                }
              }
            }
            if (anyChanged) {
              const alts: string[] = [];
              if (unguardedInners.length > 0) {
                alts.push(`:${fnMatch[1]}(${unguardedInners.join(",")})`);
              }
              for (const [guard, groupInners] of guardedGroups.entries()) {
                // For `:is(...)`, include `unguardedInners` (e.g. `#sentinel` + mirror branches)
                // inside every guarded `:is(...)` so EVERY branch retains the exact highest
                // specificity of the original `:is(...)` argument list (R74 P2-2); `:where(...)`
                // always has (0,0,0) specificity and needs no duplication.
                const combined =
                  fnName === "is" && unguardedInners.length > 0
                    ? [...unguardedInners, ...groupInners]
                    : groupInners;
                alts.push(`:${fnMatch[1]}(${combined.join(",")})${guard}`);
              }
              if (alts.length > 0) {
                appendAlts(alts);
                i = closeIdx;
                continue;
              }
            }
          }
        }
      }
    }
    if (ch === "(") {
      parenDepth += 1;
      appendLiteral(ch);
      i += 1;
      continue;
    }
    if (ch === ")") {
      if (parenDepth > 0) parenDepth -= 1;
      appendLiteral(ch);
      i += 1;
      continue;
    }
    if (ch === "[") {
      const j = scanCssBracket(sel, i);
      const segment = sel.slice(i, j);
      const parsed = parseHrefBracket(segment);
      const alts = parsed ? buildHrefBracketAlts(parsed, opts, parenDepth === 0 ? "top" : "nested") : null;
      if (alts) {
        appendAlts(alts);
      } else {
        appendLiteral(segment);
      }
      i = j;
      continue;
    }
    appendLiteral(ch);
    i += 1;
  }
  return variants;
}

function rewriteSelectorList(prelude: string, opts: HrefRewriteOptions): string {
  const parts: string[] = [];
  let start = 0;
  let i = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  while (i < prelude.length) {
    const ch = prelude[i];
    if (ch === "/" && prelude[i + 1] === "*") {
      const end = prelude.indexOf("*/", i + 2);
      i = end >= 0 ? end + 2 : prelude.length;
      continue;
    }
    if (ch === "\\") { i += 2; continue; }
    if (ch === '"' || ch === "'") {
      const q = ch;
      i += 1;
      while (i < prelude.length) {
        if (prelude[i] === "\\") { i += 2; continue; }
        if (prelude[i] === q) { i += 1; break; }
        i += 1;
      }
      continue;
    }
    if (ch === "[") { bracketDepth += 1; i += 1; continue; }
    if (ch === "]") { if (bracketDepth > 0) bracketDepth -= 1; i += 1; continue; }
    if (ch === "(") { parenDepth += 1; i += 1; continue; }
    if (ch === ")") { if (parenDepth > 0) parenDepth -= 1; i += 1; continue; }
    if (ch === "," && parenDepth === 0 && bracketDepth === 0) {
      parts.push(...rewriteSingleSelector(prelude.slice(start, i), opts));
      start = i + 1;
    }
    i += 1;
  }
  parts.push(...rewriteSingleSelector(prelude.slice(start), opts));
  return parts.join(",");
}

function rewriteCssHrefAttrSelectors(css: string, opts: HrefRewriteOptions): string {
  // Rewrite value-matching `[href...]` / `[xlink|href...]` / `[\68 ref...]` inside CSS selector
  // preludes while keeping plain `href` and `xlink:href` namespaces completely separate, leaving
  // presence-only `[href]` untouched, and preserving untouched inline `data:` URLs without
  // truncation (R68/R69/R70 P2-2).
  if (!opts.rewrotePlain && !opts.rewroteXlink && !opts.removedDualXlink) return css;
  let out = "";
  let i = 0;
  let braceDepth = 0;
  let inAtPrelude = false;
  let preludeStart = 0;
  const flushPrelude = (end: number) => {
    if (end > preludeStart) {
      out += rewriteSelectorList(css.slice(preludeStart, end), opts);
    }
    preludeStart = end;
  };
  while (i < css.length) {
    const ch = css[i];
    if (ch === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      const stop = end >= 0 ? end + 2 : css.length;
      if (braceDepth > 0 || inAtPrelude) out += css.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < css.length) {
        if (css[j] === "\\") { j += 2; continue; }
        if (css[j] === ch) { j += 1; break; }
        j += 1;
      }
      if (braceDepth > 0 || inAtPrelude) out += css.slice(i, j);
      i = j;
      continue;
    }
    if (ch === "@" && braceDepth === 0 && !inAtPrelude) {
      flushPrelude(i);
      inAtPrelude = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "{") {
      if (inAtPrelude) {
        inAtPrelude = false;
        out += ch;
        i += 1;
        preludeStart = i;
        continue;
      }
      if (braceDepth === 0) {
        flushPrelude(i);
      }
      braceDepth += 1;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "}") {
      if (braceDepth === 0 && !inAtPrelude) {
        out += css.slice(preludeStart, i);
      }
      if (braceDepth > 0) braceDepth -= 1;
      inAtPrelude = false;
      out += ch;
      i += 1;
      if (braceDepth === 0) preludeStart = i;
      continue;
    }
    if (ch === ";") {
      if (inAtPrelude) {
        inAtPrelude = false;
        out += ch;
        i += 1;
        preludeStart = i;
        continue;
      }
      if (braceDepth === 0) {
        out += css.slice(preludeStart, i + 1);
        i += 1;
        preludeStart = i;
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }
    if (braceDepth > 0 || inAtPrelude) {
      out += ch;
    }
    i += 1;
  }
  if (braceDepth === 0 && !inAtPrelude && preludeStart < css.length) {
    out += css.slice(preludeStart);
  }
  return out;
}

function buildLightweightFallbackSvg(root: Element): string {
  const viewBox = root.getAttribute("viewBox") || "0 0 1280 720";
  const parts = viewBox.trim().split(/[\s,]+/).map(Number);
  const vbX = Number.isFinite(parts[0]) ? parts[0] : 0;
  const vbY = Number.isFinite(parts[1]) ? parts[1] : 0;
  const vbW = Number.isFinite(parts[2]) && parts[2] > 0 ? parts[2] : 1280;
  const vbH = Number.isFinite(parts[3]) && parts[3] > 0 ? parts[3] : 720;
  const fallbackDoc = new DOMParser().parseFromString(
    `<svg xmlns="${SVG_NS}" viewBox="${vbX} ${vbY} ${vbW} ${vbH}"></svg>`,
    "image/svg+xml",
  );
  const outRoot = fallbackDoc.documentElement;
  const bg = fallbackDoc.createElementNS(SVG_NS, "rect");
  bg.setAttribute("x", String(vbX));
  bg.setAttribute("y", String(vbY));
  bg.setAttribute("width", String(vbW));
  bg.setAttribute("height", String(vbH));
  bg.setAttribute("fill", "#FFFFFF");
  outRoot.append(bg);

  // Preserve visible slide text snippets (bounded to <= 24 KiB) so the lightweight cover never
  // discards readable page body content.
  const lines: string[] = [];
  let codePointBudget = 6_000;
  for (const el of Array.from(root.querySelectorAll("text"))) {
    if (codePointBudget <= 0 || lines.length >= 24) break;
    const raw = (el.textContent ?? "").replace(/\s+/g, " ").trim();
    if (!raw) continue;
    const clipped = clipCodePoints(raw, 240);
    lines.push(clipped);
    codePointBudget -= Array.from(clipped).length;
  }
  const padX = vbX + vbW * 0.06;
  const startY = vbY + vbH * 0.14;
  const lineStep = Math.max(24, vbH * 0.055);
  const fontSize = Math.max(16, Math.round(vbH * 0.032));
  lines.forEach((line, idx) => {
    const y = startY + idx * lineStep;
    if (y > vbY + vbH * 0.92) return;
    const textEl = fallbackDoc.createElementNS(SVG_NS, "text");
    textEl.setAttribute("x", String(padX));
    textEl.setAttribute("y", String(y));
    textEl.setAttribute("fill", "#0F172A");
    textEl.setAttribute("font-family", "sans-serif");
    textEl.setAttribute("font-size", String(idx === 0 ? Math.round(fontSize * 1.35) : fontSize));
    if (idx === 0) textEl.setAttribute("font-weight", "600");
    textEl.textContent = line;
    outRoot.append(textEl);
  });
  return new XMLSerializer().serializeToString(outRoot);
}

export function latestSlide(ops: readonly VibeOp[]) {
  let assetsDir = "";
  let slide = 1;
  let latest: { op: VibeOp; slide: number; assetsDir: string } | undefined;
  for (const op of ops) {
    if (op.op === "deck.begin") {
      assetsDir = op.assetsDir ?? "";
      slide = 1;
      latest = undefined;
    }
    if ((op.op === "slide.begin" || op.op === "slide.svg") && Number.isInteger(op.slide) && op.slide! > 0) slide = op.slide!;
    if (op.op === "slide.svg" && op.svg?.trim()) latest = { op, slide, assetsDir };
  }
  return latest;
}

function replaceWithImagePlaceholder(doc: Document, image: Element) {
  const rect = doc.createElementNS(SVG_NS, "rect");
  for (const attr of ["x", "y", "width", "height", "transform", "clip-path"]) {
    const value = image.getAttribute(attr);
    if (value !== null) rect.setAttribute(attr, value);
  }
  rect.setAttribute("rx", "6");
  rect.setAttribute("fill", "#E2E8F0");
  rect.setAttribute("stroke", "#CBD5E1");
  rect.setAttribute("stroke-width", "1.5");
  rect.setAttribute("data-missing-asset", "true");
  image.replaceWith(rect);
}

function estimateDedupMarkupOverhead(count: number, distinctAspectCount: number): number {
  return count * 12 + Math.max(1, distinctAspectCount) * 120 + 64;
}

function estimateDedupNetSavings(dataUrlBytes: number, count: number, distinctAspectCount: number): number {
  if (count <= 1) return 0;
  return (count - 1) * dataUrlBytes - estimateDedupMarkupOverhead(count, distinctAspectCount);
}

function getXlinkHrefAttr(el: Element): Attr | undefined {
  return Array.from(el.attributes).find(
    attr => attr.namespaceURI === XLINK_NS && attr.localName === "href",
  );
}

function setHrefPreservingNamespace(el: Element, value: string, sourceEl: Element = el) {
  if (sourceEl.hasAttribute("href")) {
    el.removeAttributeNS(XLINK_NS, "href");
    el.setAttribute("href", value);
    return;
  }
  const xlinkAttr = getXlinkHrefAttr(sourceEl);
  if (xlinkAttr) {
    el.removeAttribute("href");
    el.setAttributeNS(XLINK_NS, xlinkAttr.name, value);
    return;
  }
  el.setAttribute("href", value);
}

function replaceWithSymbolUse(doc: Document, image: Element, symbolId: string): Element {
  const use = doc.createElementNS(SVG_NS, "use");
  setHrefPreservingNamespace(use, `#${symbolId}`, image);
  for (const attr of Array.from(image.attributes)) {
    const local = attr.localName.toLowerCase();
    if (SKIPPED_USE_ATTRS.has(local) || local.startsWith("on")) continue;
    if (attr.namespaceURI) {
      use.setAttributeNS(attr.namespaceURI, attr.name, attr.value);
    } else {
      use.setAttribute(attr.name, attr.value);
    }
  }
  image.replaceWith(use);
  return use;
}

async function renderSvg(
  op: VibeOp,
  assetsDir: string,
  api: Pick<DesktopAPI, "readDrawingAsset">,
  placeholderOnMissingAsset = false,
) {
  const normalized = normalizePreviewSvg(op.svg ?? "");
  if (!normalized.ok) {
    throw new Error("Invalid slide SVG");
  }
  const doc = new DOMParser().parseFromString(normalized.svg, "image/svg+xml");
  const root = doc.documentElement;
  if (root.localName !== "svg" || root.namespaceURI !== SVG_NS || doc.querySelector("parsererror")) {
    throw new Error("Invalid slide SVG");
  }
  const images = Array.from(root.querySelectorAll("image"));
  if (images.length > maxPresentationPreviewImageRefs) {
    throw new Error("Too many slide images");
  }
  const refs = new Map(op.assets?.map(({ name, digest }) => [name, digest]));
  const reads = new Map<string, Promise<{ dataUrl: string; info: ImageValidationSuccess }>>();

  // Count references and distinct aspect ratios by resolved asset identity (digest for external
  // assets, URI for inline data URLs) so repeated instances share one <defs> <image> and per-aspect
  // <symbol viewBox="..."> viewport only when deduplication saves bytes or fits within budget.
  const identityCounts = new Map<string, number>();
  const aspectsByIdentity = new Map<string, Set<string>>();
  for (const image of images) {
    const name = image.getAttribute("href") ?? image.getAttributeNS(XLINK_NS, "href");
    if (!name) continue;
    const identity = /^data:/i.test(name) ? name : (refs.get(name) ?? name);
    identityCounts.set(identity, (identityCounts.get(identity) ?? 0) + 1);
    const aspect = image.getAttribute("preserveAspectRatio") ?? "xMidYMid meet";
    const aspects = aspectsByIdentity.get(identity) ?? new Set<string>();
    aspects.add(aspect);
    aspectsByIdentity.set(identity, aspects);
  }

  let defs: Element | null = null;
  let createdDefs = false;
  const getCurrentDefs = (): Element | null => defs;
  const isProgrammaticDefs = (el: Element | null): boolean => Boolean(createdDefs && el && el === defs);
  const resetDefs = () => {
    defs = null;
    createdDefs = false;
  };
  const usedIds = new Set<string>();
  const rootId = root.getAttribute("id");
  if (rootId) usedIds.add(rootId);
  for (const el of root.querySelectorAll("[id]")) {
    const id = el.getAttribute("id");
    if (id) usedIds.add(id);
  }
  const definedImageIds = new Map<string, string>();
  const definedImageEls = new Map<string, Element>();
  const definedSymbolIds = new Map<string, string>();
  const definedSymbolElsByAsset = new Map<string, Element[]>();
  const embeddedFeImages: Element[] = [];
  const embeddedDirectImages: Element[] = [];
  const embeddedDefGroups = new Map<
    string,
    {
      defImageEl: Element;
      dataUrl: string;
      netDedupSavings: number;
      symbols: Element[];
      uses: Array<{ el: Element; origImage: Element }>;
    }
  >();
  const validatedImageElements = new Set<Element>();
  let nextDefId = 0;
  let nextSymbolId = 0;

  function allocateId(prefix: string, next: () => number): string {
    let candidate = `${prefix}-${next()}`;
    while (usedIds.has(candidate)) {
      candidate = `${prefix}-${next()}`;
    }
    usedIds.add(candidate);
    return candidate;
  }

  const preserveDefsForCss = hasCssDefsDependentSelector(root);
  const preserveImageTagForCss = hasCssImageDependentSelector(root) || preserveDefsForCss;
  const mirrorHrefForCss = hasCssHrefAttrSelector(root);
  const mirroredHrefElements = new Set<Element>();
  let rewroteExternalPlainHref = false;
  let rewroteExternalXlinkHref = false;
  let removedDualXlinkHref = false;

  if (mirrorHrefForCss) {
    // Recognize passive `data-odx-orig-xlink-href` preserved by `normalizePreviewSvg` from shadowed
    // dual-attribute (`href` + `xlink:href`) elements (R71 P2-2).
    for (const el of [root, ...Array.from(root.querySelectorAll("*"))]) {
      const preMirroredXlink = el.getAttribute(ORIG_XLINK_HREF_CSS_ATTR);
      if (preMirroredXlink === null) continue;
      const trimmed = preMirroredXlink.trim();
      const safeNonData =
        !/[\\(]|@import/i.test(trimmed) &&
        !/^(?:https?:|file:|javascript:|vbscript:|data:)/i.test(trimmed);
      const safeInlineData = /^data:/i.test(trimmed) && validateDataImageUrl(trimmed).ok;
      if (safeNonData || safeInlineData) {
        mirroredHrefElements.add(el);
        rewroteExternalXlinkHref = true;
        removedDualXlinkHref = true;
      }
    }
  }

  function mirrorExternalHref(el: Element) {
    if (!mirrorHrefForCss) return;
    const plainHref = el.getAttribute("href");
    const xlinkAttr = getXlinkHrefAttr(el);
    if (plainHref !== null && !/^data:/i.test(plainHref) && !/[\\(]|@import/i.test(plainHref)) {
      el.setAttribute(ORIG_HREF_CSS_ATTR, plainHref);
      mirroredHrefElements.add(el);
      rewroteExternalPlainHref = true;
    }
    if (xlinkAttr && !/^data:/i.test(xlinkAttr.value) && !/[\\(]|@import/i.test(xlinkAttr.value)) {
      el.setAttribute(ORIG_XLINK_HREF_CSS_ATTR, xlinkAttr.value);
      mirroredHrefElements.add(el);
      rewroteExternalXlinkHref = true;
      if (plainHref !== null) removedDualXlinkHref = true;
    }
  }

  function ensureDefs(): Element {
    if (!defs || !defs.parentNode) {
      const allDefs = Array.from(root.querySelectorAll("defs"));
      if (!preserveDefsForCss) {
        const existing = allDefs[0];
        if (existing) {
          defs = existing;
          createdDefs = false;
        } else {
          defs = doc.createElementNS(SVG_NS, "defs");
          root.prepend(defs);
          createdDefs = true;
        }
        return defs;
      }

      // When `<style>` contains defs/positional/sibling selectors, score BOTH reusing existing
      // non-empty `<defs>` using probe nodes that match the real `<image>` + `<symbol>` elements
      // deduplication will append (protecting `:only-child` AND `:nth-last-child(3)`, R73/R74 P2),
      // AND creating a new `<defs>` within a SINGLE combined O(1) query budget
      // (`MAX_DEFS_PROBE_QUERIES = 64` covering baselines + all anchor probes, R74 P2-5).
      const uniqueStructureSelectors: string[] = [];
      const seenSelectors = new Set<string>();
      for (const sel of extractCssRuleSelectors(root)) {
        if (!isStructureOrDefsSelector(sel) || seenSelectors.has(sel)) continue;
        seenSelectors.add(sel);
        uniqueStructureSelectors.push(sel);
      }

      let queryBudget = MAX_DEFS_PROBE_QUERIES;
      const baselines: Array<{ sel: string; before: Set<Element> }> = [];
      const addBaseline = (sel: string): boolean => {
        if (queryBudget <= 0) return false;
        queryBudget -= 1;
        try {
          baselines.push({ sel, before: new Set(doc.querySelectorAll(sel)) });
          return true;
        } catch {
          return false;
        }
      };
      if (uniqueStructureSelectors.length <= 12) {
        for (const sel of uniqueStructureSelectors) {
          addBaseline(sel);
        }
      } else {
        // Batch >12 structure selectors into <= 8 combined queries so baselines consume at most 8
        // queries and always leave ample budget to test candidate anchors (R74 P2-5).
        const maxGroups = 8;
        const groupSize = Math.ceil(uniqueStructureSelectors.length / maxGroups);
        for (let start = 0; start < uniqueStructureSelectors.length && queryBudget > 16; start += groupSize) {
          const chunk = uniqueStructureSelectors.slice(start, start + groupSize);
          const combined = chunk.join(",");
          if (!addBaseline(combined)) {
            for (const single of chunk) {
              if (queryBudget <= 16) break;
              addBaseline(single);
            }
          }
        }
      }

      // Build probe nodes matching the actual `<image>` + `<symbol>` elements dedup will insert
      // into `<defs>` (at least 1 `<image>` + 1 `<symbol>`, capped at 16 nodes total, R74 P2-4).
      let expectedDefImages = 0;
      let expectedDefSymbols = 0;
      for (const [identity, count] of identityCounts.entries()) {
        if (count <= 1 || directInlineForCssAssets.has(identity)) continue;
        expectedDefImages += 1;
        expectedDefSymbols += Math.max(1, aspectsByIdentity.get(identity)?.size ?? 1);
      }
      const probeImageCount = Math.min(8, Math.max(1, expectedDefImages));
      const probeSymbolCount = Math.min(8, Math.max(1, expectedDefSymbols));
      const probeNodes: Element[] = [];
      for (let k = 0; k < probeImageCount; k += 1) {
        probeNodes.push(doc.createElementNS(SVG_NS, "image"));
      }
      for (let k = 0; k < probeSymbolCount; k += 1) {
        probeNodes.push(doc.createElementNS(SVG_NS, "symbol"));
      }

      const scoreDomExcluding = (excludedSet: ReadonlySet<Element>): number => {
        let regressions = 0;
        for (const { sel, before } of baselines) {
          if (queryBudget <= 0) break;
          queryBudget -= 1;
          let matched: Element[];
          try {
            matched = Array.from(doc.querySelectorAll(sel));
          } catch {
            continue;
          }
          const after = new Set<Element>();
          for (const el of matched) {
            let skip = false;
            for (const ex of excludedSet) {
              if (el === ex || ex.contains(el)) {
                skip = true;
                break;
              }
            }
            if (!skip) after.add(el);
          }
          let diff = after.size !== before.size;
          if (!diff) {
            for (const el of before) {
              if (!after.has(el)) {
                diff = true;
                break;
              }
            }
          }
          if (diff) regressions += 1;
        }
        return regressions;
      };

      const nonEmptyExistingDefs = allDefs
        .filter(el => el.childElementCount > 0 || Boolean((el.textContent ?? "").trim()))
        .slice(0, 4);
      const probeNodeSet = new Set<Element>(probeNodes);
      for (const candidateDefs of nonEmptyExistingDefs) {
        if (baselines.length === 0) {
          defs = candidateDefs;
          createdDefs = false;
          return defs;
        }
        if (queryBudget < baselines.length) break;
        for (const node of probeNodes) candidateDefs.append(node);
        const regressions = scoreDomExcluding(probeNodeSet);
        for (const node of probeNodes) node.remove();
        if (regressions === 0) {
          defs = candidateDefs;
          createdDefs = false;
          return defs;
        }
      }

      defs = doc.createElementNS(SVG_NS, "defs");
      const anchors: Array<ChildNode | null> = [];
      const seenAnchors = new Set<ChildNode | null>();
      const addAnchor = (node: ChildNode | null) => {
        if (!seenAnchors.has(node)) {
          seenAnchors.add(node);
          anchors.push(node);
        }
      };
      const rootChildren = Array.from(root.children);
      // Prefer end (`null`) first as a safe default that never shifts `:first-child`/`:nth-child(n)`,
      // then start (`root.firstChild`), media boundaries, tag transitions, and remaining children.
      addAnchor(null);
      addAnchor(root.firstChild);
      const firstMediaChild = rootChildren.find(el => {
        const tag = el.localName.toLowerCase();
        return tag === "image" || tag === "use";
      });
      if (firstMediaChild) addAnchor(firstMediaChild);
      for (let k = rootChildren.length - 1; k >= 0; k -= 1) {
        const tag = rootChildren[k].localName.toLowerCase();
        if (tag === "image" || tag === "use") {
          addAnchor(rootChildren[k].nextSibling);
          break;
        }
      }
      for (let k = 1; k < rootChildren.length; k += 1) {
        const prevTag = rootChildren[k - 1].localName.toLowerCase();
        const currTag = rootChildren[k].localName.toLowerCase();
        if (prevTag !== currTag || prevTag === "defs" || currTag === "defs" || prevTag === "style" || currTag === "style") {
          addAnchor(rootChildren[k]);
        }
      }
      for (const child of rootChildren) {
        addAnchor(child);
      }

      for (const node of probeNodes) defs.append(node);
      const defsExclusion = new Set<Element>([defs]);
      let bestAnchor: ChildNode | null = null;
      let bestRegressions = Number.POSITIVE_INFINITY;
      if (baselines.length > 0) {
        for (const anchor of anchors) {
          if (queryBudget < baselines.length) break;
          root.insertBefore(defs, anchor);
          const regressions = scoreDomExcluding(defsExclusion);
          if (regressions < bestRegressions) {
            bestRegressions = regressions;
            bestAnchor = anchor;
            if (regressions === 0) break;
          }
        }
      }
      root.insertBefore(defs, bestAnchor);
      for (const node of probeNodes) node.remove();
      createdDefs = true;
    }
    return defs;
  }

  function ensureSymbolDef(assetKey: string, dataUrl: string, width: number, height: number, preserveAspectRatio: string): string {
    const symbolKey = `${assetKey}\0${preserveAspectRatio}`;
    const existingSymbol = definedSymbolIds.get(symbolKey);
    if (existingSymbol) return existingSymbol;

    const defsEl = ensureDefs();
    let imageId = definedImageIds.get(assetKey);
    if (!imageId) {
      imageId = allocateId("odx-slide-img", () => nextDefId++);
      const defImage = doc.createElementNS(SVG_NS, "image");
      defImage.setAttribute("id", imageId);
      defImage.setAttribute("href", dataUrl);
      defImage.setAttribute("x", "0");
      defImage.setAttribute("y", "0");
      defImage.setAttribute("width", String(width));
      defImage.setAttribute("height", String(height));
      defsEl.append(defImage);
      validatedImageElements.add(defImage);
      definedImageIds.set(assetKey, imageId);
      definedImageEls.set(assetKey, defImage);
    }

    const symbolId = allocateId("odx-slide-sym", () => nextSymbolId++);
    const symbol = doc.createElementNS(SVG_NS, "symbol");
    symbol.setAttribute("id", symbolId);
    symbol.setAttribute("viewBox", `0 0 ${width} ${height}`);
    symbol.setAttribute("preserveAspectRatio", preserveAspectRatio);
    const innerUse = doc.createElementNS(SVG_NS, "use");
    innerUse.setAttribute("href", `#${imageId}`);
    symbol.append(innerUse);
    defsEl.append(symbol);
    definedSymbolIds.set(symbolKey, symbolId);
    const list = definedSymbolElsByAsset.get(assetKey) ?? [];
    list.push(symbol);
    definedSymbolElsByAsset.set(assetKey, list);
    return symbolId;
  }

  const inlineValidationCache = new Map<string, ReturnType<typeof validateDataImageUrl>>();
  const directInlineForCssAssets = new Set<string>();
  const optionalCssDirectGroups = new Map<
    string,
    {
      dataUrl: string;
      width: number;
      height: number;
      savingsBytes: number;
      entries: Array<{ el: Element; preserveAspectRatio: string }>;
    }
  >();
  let allowInlineDataDirectForCss = false;
  let embeddedBytes = utf8ByteLength(normalized.svg);
  let totalPixels = 0;

  async function loadExternalAsset(name: string): Promise<{ dataUrl: string; info: ImageValidationSuccess } | undefined> {
    const digest = refs.get(name);
    if (!digest || !assetsDir) return undefined;
    let read = reads.get(digest);
    if (!read) {
      read = api.readDrawingAsset(assetsDir, digest).then(asset => {
        const mimeType = typeof asset.contentType === "string" ? asset.contentType.toLowerCase() : "";
        if (asset.digest !== digest || !isPreviewImageMime(mimeType)) {
          throw new Error("Invalid slide image");
        }
        const checked = validateEncodedImage(asset.base64, mimeType);
        if (!checked.ok) {
          throw new Error("Invalid or oversized slide image");
        }
        return { dataUrl: `data:${checked.mimeType};base64,${asset.base64}`, info: checked };
      });
      reads.set(digest, read);
    }
    return read;
  }

  // When `<style>` targets the `<image>` element type selector, first reserve the whole-slide
  // deduplicated byte budget across every image and `<feImage>` asset, then spend ONLY the
  // remaining surplus on direct `<image>` inlining so CSS fidelity never turns later valid
  // images into missing-asset placeholders (R61 P2-2).
  if (preserveImageTagForCss) {
    // Measure actual post-XMLSerializer base size (capturing attribute/text XML escaping expansion)
    // alongside raw `embeddedBytes`, and account for real `<defs>/<symbol>/<use>` markup overhead
    // so tiny repeated images are never misclassified as saving space when deduplicated (R62/R63 P2).
    let dedupTotalBytes = Math.max(embeddedBytes, utf8ByteLength(new XMLSerializer().serializeToString(root)));
    const seenExternalDigests = new Set<string>();
    const repeatedCandidates: Array<{ digest: string; extraBytes: number }> = [];
    for (const image of images) {
      const name = image.getAttribute("href") ?? image.getAttributeNS(XLINK_NS, "href");
      if (!name || /^data:/i.test(name)) continue;
      const digest = refs.get(name);
      if (!digest || !assetsDir || seenExternalDigests.has(digest)) continue;
      seenExternalDigests.add(digest);
      const resolved = await loadExternalAsset(name).catch(() => undefined);
      if (!resolved) continue;
      const dataUrlBytes = utf8ByteLength(resolved.dataUrl);
      const count = identityCounts.get(digest) ?? 1;
      if (count > 1) {
        const distinctAspects = aspectsByIdentity.get(digest)?.size ?? 1;
        const netSavings = estimateDedupNetSavings(dataUrlBytes, count, distinctAspects);
        if (netSavings <= 0) {
          // Direct inlining is smaller than `<defs>/<symbol>/<use>` markup -> always keep direct `<image>`.
          directInlineForCssAssets.add(digest);
          dedupTotalBytes += count * dataUrlBytes;
        } else {
          dedupTotalBytes += dataUrlBytes + estimateDedupMarkupOverhead(count, distinctAspects);
          repeatedCandidates.push({ digest, extraBytes: netSavings });
        }
      } else {
        dedupTotalBytes += dataUrlBytes;
      }
    }
    for (const el of Array.from(root.querySelectorAll("*"))) {
      if (el.localName.toLowerCase() !== "feimage") continue;
      const href = el.getAttribute("href") ?? el.getAttributeNS(XLINK_NS, "href") ?? "";
      if (!href || href.startsWith("#") || /^data:/i.test(href) || !refs.has(href) || !assetsDir) continue;
      const resolved = await loadExternalAsset(href).catch(() => undefined);
      if (resolved) {
        dedupTotalBytes += utf8ByteLength(resolved.dataUrl);
      }
    }
    let surplusBytes = MAX_EXPANDED_SVG_BYTES - dedupTotalBytes;
    if (surplusBytes >= 0) {
      allowInlineDataDirectForCss = true;
      repeatedCandidates.sort((a, b) => a.extraBytes - b.extraBytes);
      for (const candidate of repeatedCandidates) {
        if (candidate.extraBytes <= surplusBytes) {
          directInlineForCssAssets.add(candidate.digest);
          surplusBytes -= candidate.extraBytes;
        }
      }
    }
  }

  for (const image of images) {
    const name = image.getAttribute("href") ?? image.getAttributeNS(XLINK_NS, "href");
    if (!name) continue;
    const rawPreserveAspectRatio = image.getAttribute("preserveAspectRatio");
    const preserveAspectRatio = rawPreserveAspectRatio ?? "xMidYMid meet";

    if (/^data:/i.test(name)) {
      let checked = inlineValidationCache.get(name);
      if (!checked) {
        checked = validateDataImageUrl(name);
        inlineValidationCache.set(name, checked);
      }
      if (!checked.ok || totalPixels + checked.effectivePixels > maxPresentationPreviewSlidePixels) {
        if (placeholderOnMissingAsset) {
          replaceWithImagePlaceholder(doc, image);
          continue;
        }
        throw new Error("Invalid or oversized slide image");
      }
      totalPixels += checked.effectivePixels;
      const repeatCount = identityCounts.get(name) ?? 1;
      const netSavings = estimateDedupNetSavings(
        utf8ByteLength(name),
        repeatCount,
        aspectsByIdentity.get(name)?.size ?? 1,
      );
      const shouldDedupInline = repeatCount > 1 && !(allowInlineDataDirectForCss || (preserveImageTagForCss && netSavings <= 0));
      if (shouldDedupInline) {
        const alreadyDefined = definedImageIds.has(name);
        const symbolId = ensureSymbolDef(name, name, checked.width, checked.height, preserveAspectRatio);
        const useEl = replaceWithSymbolUse(doc, image, symbolId);
        if (mirroredHrefElements.has(image)) mirroredHrefElements.add(useEl);
        const defImageEl = definedImageEls.get(name);
        if (defImageEl) {
          const group = embeddedDefGroups.get(name) ?? {
            defImageEl,
            dataUrl: name,
            netDedupSavings: netSavings,
            symbols: definedSymbolElsByAsset.get(name) ?? [],
            uses: [],
          };
          group.symbols = definedSymbolElsByAsset.get(name) ?? group.symbols;
          group.uses.push({ el: useEl, origImage: image });
          embeddedDefGroups.set(name, group);
        }
        if (alreadyDefined) embeddedBytes = Math.max(0, embeddedBytes - utf8ByteLength(name));
      } else {
        validatedImageElements.add(image);
        embeddedDirectImages.push(image);
        if (repeatCount > 1 && netSavings > 0) {
          const existing = optionalCssDirectGroups.get(name) ?? {
            dataUrl: name,
            width: checked.width,
            height: checked.height,
            savingsBytes: netSavings,
            entries: [],
          };
          existing.entries.push({ el: image, preserveAspectRatio });
          optionalCssDirectGroups.set(name, existing);
        }
      }
      continue;
    }

    const digest = refs.get(name);
    if (!digest || !assetsDir) {
      if (placeholderOnMissingAsset) {
        replaceWithImagePlaceholder(doc, image);
        continue;
      }
      throw new Error(`Missing slide image: ${name}`);
    }
    let resolved: { dataUrl: string; info: ImageValidationSuccess };
    try {
      const loaded = await loadExternalAsset(name);
      if (!loaded) throw new Error(`Missing slide image: ${name}`);
      resolved = loaded;
    } catch (error) {
      if (placeholderOnMissingAsset) {
        replaceWithImagePlaceholder(doc, image);
        continue;
      }
      throw error;
    }
    if (totalPixels + resolved.info.effectivePixels > maxPresentationPreviewSlidePixels) {
      if (placeholderOnMissingAsset) {
        replaceWithImagePlaceholder(doc, image);
        continue;
      }
      throw new Error("Slide image pixel budget exceeded");
    }
    totalPixels += resolved.info.effectivePixels;

    const repeatCount = identityCounts.get(digest) ?? 1;
    const dataUrlBytes = utf8ByteLength(resolved.dataUrl);
    const netSavings = estimateDedupNetSavings(
      dataUrlBytes,
      repeatCount,
      aspectsByIdentity.get(digest)?.size ?? 1,
    );
    const repeated = repeatCount > 1 && !directInlineForCssAssets.has(digest);
    const alreadyDefined = repeated && definedImageIds.has(digest);
    const addedBytes = alreadyDefined ? 32 : Math.max(0, dataUrlBytes - utf8ByteLength(name));
    if (embeddedBytes + addedBytes > EMBED_LOOP_MEMORY_CEILING_BYTES) {
      if (placeholderOnMissingAsset) {
        replaceWithImagePlaceholder(doc, image);
        continue;
      }
      throw new Error("Expanded slide SVG exceeds preview budget");
    }
    embeddedBytes += addedBytes;
    if (repeated) {
      mirrorExternalHref(image);
      const symbolId = ensureSymbolDef(digest, resolved.dataUrl, resolved.info.width, resolved.info.height, preserveAspectRatio);
      const useEl = replaceWithSymbolUse(doc, image, symbolId);
      if (mirroredHrefElements.has(image)) mirroredHrefElements.add(useEl);
      const defImageEl = definedImageEls.get(digest);
      if (defImageEl) {
        const group = embeddedDefGroups.get(digest) ?? {
          defImageEl,
          dataUrl: resolved.dataUrl,
          netDedupSavings: netSavings,
          symbols: definedSymbolElsByAsset.get(digest) ?? [],
          uses: [],
        };
        group.symbols = definedSymbolElsByAsset.get(digest) ?? group.symbols;
        group.uses.push({ el: useEl, origImage: image });
        embeddedDefGroups.set(digest, group);
      }
    } else {
      mirrorExternalHref(image);
      setHrefPreservingNamespace(image, resolved.dataUrl);
      validatedImageElements.add(image);
      embeddedDirectImages.push(image);
      if (repeatCount > 1 && netSavings > 0) {
        const existing = optionalCssDirectGroups.get(digest) ?? {
          dataUrl: resolved.dataUrl,
          width: resolved.info.width,
          height: resolved.info.height,
          savingsBytes: netSavings,
          entries: [],
        };
        existing.entries.push({ el: image, preserveAspectRatio });
        optionalCssDirectGroups.set(digest, existing);
      }
    }
  }

  // Validate ALL elements INCLUDING the root <svg> and ALL non-href attributes on validated
  // <image>/<feImage> elements via the shared CSS Syntax L3 tokenizer so CSS url(...),
  // image-set() with string line continuations, <feImage>, or active elements cannot bypass limits.
  let extraImageRefs = images.length;
  function validateCssValue(cssText: string): boolean {
    const res = validateSvgCssResources(cssText, {
      initialPixels: totalPixels,
      initialUrlCount: extraImageRefs,
      maxSlidePixels: maxPresentationPreviewSlidePixels,
    });
    if (!res.ok) return false;
    totalPixels = res.totalPixels;
    extraImageRefs = res.urlCount;
    return true;
  }

  for (const el of [root, ...Array.from(root.querySelectorAll("*"))]) {
    const tag = el.localName.toLowerCase();
    if (el !== root && FORBIDDEN_SVG_ELEMENTS.has(tag)) {
      if (placeholderOnMissingAsset) {
        el.remove();
        continue;
      }
      throw new Error(`Unsupported SVG element: ${tag}`);
    }
    const isValidatedHrefEl = validatedImageElements.has(el) || tag === "feimage";
    if (tag === "feimage") {
      extraImageRefs += 1;
      const href = el.getAttribute("href") ?? el.getAttributeNS(XLINK_NS, "href") ?? "";
      let ok = false;
      if (extraImageRefs <= maxPresentationPreviewImageRefs) {
        if (href.startsWith("#")) {
          ok = true;
        } else if (/^data:/i.test(href)) {
          let checked = inlineValidationCache.get(href);
          if (!checked) {
            checked = validateDataImageUrl(href);
            inlineValidationCache.set(href, checked);
          }
          if (checked.ok && totalPixels + checked.effectivePixels <= maxPresentationPreviewSlidePixels) {
            totalPixels += checked.effectivePixels;
            embeddedFeImages.push(el);
            ok = true;
          }
        } else if (href && refs.has(href) && assetsDir) {
          try {
            const resolved = await loadExternalAsset(href);
            const addedBytes = resolved ? Math.max(0, utf8ByteLength(resolved.dataUrl) - utf8ByteLength(href)) : 0;
            if (
              resolved &&
              totalPixels + resolved.info.effectivePixels <= maxPresentationPreviewSlidePixels &&
              embeddedBytes + addedBytes <= EMBED_LOOP_MEMORY_CEILING_BYTES
            ) {
              totalPixels += resolved.info.effectivePixels;
              embeddedBytes += addedBytes;
              mirrorExternalHref(el);
              setHrefPreservingNamespace(el, resolved.dataUrl);
              embeddedFeImages.push(el);
              ok = true;
            }
          } catch {
            ok = false;
          }
        }
      }
      if (!ok) {
        if (placeholderOnMissingAsset) {
          el.remove();
          continue;
        }
        throw new Error("Invalid or oversized SVG filter image");
      }
    }

    for (const attr of Array.from(el.attributes)) {
      const attrLocal = attr.localName.toLowerCase();
      if (isValidatedHrefEl && attrLocal === "href") continue;
      if ((attrLocal === ORIG_HREF_CSS_ATTR || attrLocal === ORIG_XLINK_HREF_CSS_ATTR) && mirroredHrefElements.has(el)) continue;
      const val = attr.value;
      if (attrLocal === "style" || /[\\(]|data:|@import/i.test(val)) {
        if (!validateCssValue(val)) {
          if (placeholderOnMissingAsset) {
            el.removeAttribute(attr.name);
            continue;
          }
          throw new Error("Invalid or oversized SVG CSS image resource");
        }
      }
    }

    if (tag === "style" && el.textContent) {
      if (!validateCssValue(el.textContent)) {
        if (placeholderOnMissingAsset) {
          el.remove();
        } else {
          throw new Error("Invalid or oversized inline SVG style image");
        }
      }
    }
  }
  if (mirrorHrefForCss && (rewroteExternalPlainHref || rewroteExternalXlinkHref || removedDualXlinkHref)) {
    const rewriteOpts: HrefRewriteOptions = {
      rewrotePlain: rewroteExternalPlainHref,
      rewroteXlink: rewroteExternalXlinkHref,
      removedDualXlink: removedDualXlinkHref,
    };
    let needsLivePlainAttr = false;
    let needsLiveXlinkAttr = false;
    for (const styleEl of Array.from(root.querySelectorAll("style"))) {
      if (styleEl.textContent) {
        const nextCss = rewriteCssHrefAttrSelectors(styleEl.textContent, rewriteOpts);
        styleEl.textContent = nextCss;
        if (nextCss.includes(LIVE_HREF_CSS_ATTR)) needsLivePlainAttr = true;
        if (nextCss.includes(LIVE_XLINK_HREF_CSS_ATTR)) needsLiveXlinkAttr = true;
      }
    }
    if (needsLivePlainAttr || needsLiveXlinkAttr) {
      for (const el of [root, ...Array.from(root.querySelectorAll("*"))]) {
        if (needsLivePlainAttr && el.hasAttribute("href") && !el.hasAttribute(ORIG_HREF_CSS_ATTR)) {
          el.setAttribute(LIVE_HREF_CSS_ATTR, "");
        }
        if (needsLiveXlinkAttr && getXlinkHrefAttr(el) && !el.hasAttribute(ORIG_XLINK_HREF_CSS_ATTR)) {
          el.setAttribute(LIVE_XLINK_HREF_CSS_ATTR, "");
        }
      }
    }
  }
  const serializer = new XMLSerializer();
  let serialized = serializer.serializeToString(root);
  let serializedBytes = utf8ByteLength(serialized);
  if (serializedBytes > MAX_EXPANDED_SVG_BYTES && optionalCssDirectGroups.size > 0) {
    // Before dropping any valid <feImage>/<image> or failing the 5 MiB budget, try collapsing
    // optional CSS-fidelity direct `<image>` duplicates back into `<symbol>` + `<use>`, committing
    // ONLY when actual serialized UTF-8 byte length strictly decreases (R62/R64 P2).
    const sortedGroups = Array.from(optionalCssDirectGroups.entries())
      .sort(([, a], [, b]) => b.savingsBytes - a.savingsBytes);
    for (const [assetKey, group] of sortedGroups) {
      if (serializedBytes <= MAX_EXPANDED_SVG_BYTES) break;
      const connectedEntries = group.entries.filter(entry => entry.el.parentNode);
      if (connectedEntries.length <= 1) continue;
      const existingDefs = getCurrentDefs();
      const hadDefsBefore = Boolean(existingDefs && existingDefs.parentNode);
      const existingDefImage = definedImageEls.get(assetKey);
      const prevSymbolCount = definedSymbolElsByAsset.get(assetKey)?.length ?? 0;
      const createdUses: Array<{ orig: Element; useEl: Element }> = [];
      for (const entry of connectedEntries) {
        const symbolId = ensureSymbolDef(assetKey, group.dataUrl, group.width, group.height, entry.preserveAspectRatio);
        const useEl = replaceWithSymbolUse(doc, entry.el, symbolId);
        createdUses.push({ orig: entry.el, useEl });
      }
      const candidateSerialized = serializer.serializeToString(root);
      const candidateBytes = utf8ByteLength(candidateSerialized);
      if (candidateBytes < serializedBytes) {
        const defImageEl = definedImageEls.get(assetKey);
        if (defImageEl) {
          const defGroup = embeddedDefGroups.get(assetKey) ?? {
            defImageEl,
            dataUrl: group.dataUrl,
            netDedupSavings: serializedBytes - candidateBytes,
            symbols: definedSymbolElsByAsset.get(assetKey) ?? [],
            uses: [],
          };
          defGroup.symbols = definedSymbolElsByAsset.get(assetKey) ?? defGroup.symbols;
          for (const item of createdUses) {
            defGroup.uses.push({ el: item.useEl, origImage: item.orig });
          }
          embeddedDefGroups.set(assetKey, defGroup);
        }
        serialized = candidateSerialized;
        serializedBytes = candidateBytes;
      } else {
        for (const item of createdUses) {
          item.useEl.replaceWith(item.orig);
        }
        const allSymbols = definedSymbolElsByAsset.get(assetKey) ?? [];
        const addedSymbols = allSymbols.splice(prevSymbolCount);
        for (const symEl of addedSymbols) {
          const symId = symEl.getAttribute("id");
          symEl.remove();
          if (symId) {
            for (const [symKey, existingId] of definedSymbolIds.entries()) {
              if (existingId === symId) definedSymbolIds.delete(symKey);
            }
          }
        }
        if (!existingDefImage) {
          const addedDefImg = definedImageEls.get(assetKey);
          addedDefImg?.remove();
          definedImageEls.delete(assetKey);
          definedImageIds.delete(assetKey);
        }
        const currentDefs = getCurrentDefs();
        if (
          !hadDefsBefore &&
          isProgrammaticDefs(currentDefs) &&
          currentDefs &&
          currentDefs.parentNode &&
          currentDefs.childElementCount === 0 &&
          !(currentDefs.textContent ?? "").trim()
        ) {
          currentDefs.remove();
          resetDefs();
        }
      }
    }
  }
  const tryExpandDefGroup = (
    assetKey: string,
    group: {
      defImageEl: Element;
      dataUrl: string;
      netDedupSavings: number;
      symbols: Element[];
      uses: Array<{ el: Element; origImage: Element }>;
    },
    accept: (candidateBytes: number, currentBytes: number) => boolean,
  ): boolean => {
    // Restore the exact original `<image>` elements (preserving every original attribute such as
    // `decoding`, `crossorigin`, `preserveAspectRatio`, and `data-*`), and ONLY remove a `<defs>`
    // container that we programmatically created — never an author-authored `<defs>` needed by
    // sibling CSS selectors like `#marker + image.b` (R66 P2-2).
    const replacements: Array<{ useEl: Element; restored: Element }> = [];
    for (const useEntry of group.uses) {
      if (!useEntry.el.parentNode) continue;
      // Rebuild a clean `<image>` from the validated attributes still present on `<use>` PLUS safe
      // `<image>`-only attributes from `origImage` (`preserveAspectRatio`, `decoding`, `crossorigin`),
      // so sanitized/stripped attributes on `<use>` can NEVER be resurrected on expansion.
      const restored = doc.createElementNS(SVG_NS, "image");
      for (const attr of Array.from(useEntry.el.attributes)) {
        const local = attr.localName.toLowerCase();
        if (local === "href" || local.startsWith("on")) continue;
        if (attr.namespaceURI) {
          restored.setAttributeNS(attr.namespaceURI, attr.name, attr.value);
        } else {
          restored.setAttribute(attr.name, attr.value);
        }
      }
      for (const attr of Array.from(useEntry.origImage.attributes)) {
        const local = attr.localName.toLowerCase();
        if (local !== "preserveaspectratio" && local !== "decoding" && local !== "crossorigin") continue;
        if (/[\\(]|data:|@import/i.test(attr.value)) continue;
        if (attr.namespaceURI) {
          restored.setAttributeNS(attr.namespaceURI, attr.name, attr.value);
        } else {
          restored.setAttribute(attr.name, attr.value);
        }
      }
      setHrefPreservingNamespace(restored, group.dataUrl, useEntry.origImage);
      useEntry.el.replaceWith(restored);
      replacements.push({ useEl: useEntry.el, restored });
    }
    const symbolAnchors: Array<{ symEl: Element; parent: Node | null; next: ChildNode | null }> = [];
    for (const symEl of group.symbols) {
      symbolAnchors.push({ symEl, parent: symEl.parentNode, next: symEl.nextSibling });
      symEl.remove();
    }
    const parentDefs = group.defImageEl.parentElement;
    const defImageNextSibling = group.defImageEl.nextSibling;
    group.defImageEl.remove();
    let removedEmptyDefs = false;
    const defsParent = parentDefs?.parentNode ?? null;
    const defsNextSibling = parentDefs?.nextSibling ?? null;
    if (
      isProgrammaticDefs(parentDefs) &&
      parentDefs &&
      parentDefs.localName.toLowerCase() === "defs" &&
      parentDefs.childElementCount === 0 &&
      !(parentDefs.textContent ?? "").trim()
    ) {
      parentDefs.remove();
      removedEmptyDefs = true;
    }
    const candidateSerialized = serializer.serializeToString(root);
    const candidateBytes = utf8ByteLength(candidateSerialized);
    if (accept(candidateBytes, serializedBytes)) {
      for (const { restored } of replacements) {
        embeddedDirectImages.push(restored);
      }
      embeddedDefGroups.delete(assetKey);
      if (removedEmptyDefs) {
        resetDefs();
      }
      serialized = candidateSerialized;
      serializedBytes = candidateBytes;
      return true;
    }
    if (removedEmptyDefs && parentDefs && defsParent) {
      defsParent.insertBefore(parentDefs, defsNextSibling);
    }
    if (parentDefs) {
      parentDefs.insertBefore(group.defImageEl, defImageNextSibling);
    }
    for (let i = symbolAnchors.length - 1; i >= 0; i -= 1) {
      const anchor = symbolAnchors[i];
      anchor.parent?.insertBefore(anchor.symEl, anchor.next);
    }
    for (const { useEl, restored } of replacements) {
      restored.replaceWith(useEl);
    }
    return false;
  };
  if (serializedBytes > MAX_EXPANDED_SVG_BYTES && embeddedDefGroups.size > 0) {
    // Conversely, measure actual serialized UTF-8 bytes for any small deduplicated `<defs>` group
    // whose `<defs>/<symbol>/<use>` markup may exceed direct `<image>` inlining (e.g. repeated
    // 1x1 PNGs) and commit expansion whenever actual serialized size strictly decreases (R64 P2).
    for (const [assetKey, group] of Array.from(embeddedDefGroups.entries())) {
      if (serializedBytes <= MAX_EXPANDED_SVG_BYTES) break;
      if ((group.uses.length - 1) * utf8ByteLength(group.dataUrl) > 8192) continue;
      tryExpandDefGroup(assetKey, group, (cand, cur) => cand < cur);
    }
  }
  const expandDefsForCssFidelity = () => {
    if (!preserveImageTagForCss || serializedBytes > MAX_EXPANDED_SVG_BYTES || embeddedDefGroups.size === 0) return;
    // When `<style>` targets `<image>` tags or `<image>`-only attributes and the SVG fits under 5 MiB,
    // try expanding deduplicated `<defs>` groups back to direct `<image>` (smallest extra bytes first)
    // and commit whenever actual serialized UTF-8 size stays <= 5 MiB (R65/R67 P2-2).
    const cssExpandCandidates = Array.from(embeddedDefGroups.entries())
      .map(([assetKey, group]) => ({
        assetKey,
        group,
        extraBytes: (group.uses.length - 1) * utf8ByteLength(group.dataUrl),
      }))
      .sort((a, b) => a.extraBytes - b.extraBytes);
    for (const { assetKey, group, extraBytes } of cssExpandCandidates) {
      if (extraBytes > MAX_EXPANDED_SVG_BYTES - serializedBytes + 4096) continue;
      tryExpandDefGroup(assetKey, group, cand => cand <= MAX_EXPANDED_SVG_BYTES);
    }
  };
  expandDefsForCssFidelity();
  if (serializedBytes > MAX_EXPANDED_SVG_BYTES && placeholderOnMissingAsset) {
    // Resilient fallback pruning: ALWAYS perform lossless cleanup FIRST (bulky unstyled metadata
    // attributes and unreferenced empty `<defs>`), then re-check CSS fidelity expansion if lossless
    // cleanup brought the slide under 5 MiB; ONLY drop valid `<feImage>`/`<image>` nodes if the
    // slide STILL exceeds 5 MiB after all lossless cleanup (R67 P2-1).
    const cssReferencedAttrs = new Set<string>();
    for (const styleEl of Array.from(root.querySelectorAll("style"))) {
      const css = unescapeCssSelectorText(styleEl.textContent ?? "");
      for (const match of css.matchAll(/\[\s*(?:[^\s\]=~|^$*]*\|)?([^\s\]=~|^$*]+)/gu)) {
        cssReferencedAttrs.add(match[1].toLowerCase());
      }
    }
    let strippedAnyAttr = false;
    for (const el of [root, ...Array.from(root.querySelectorAll("*"))]) {
      for (const attr of Array.from(el.attributes)) {
        if (attr.value.length < 128) continue;
        if (
          isRemovableMetadataAttr(attr) &&
          !cssReferencedAttrs.has(attr.localName.toLowerCase()) &&
          !cssReferencedAttrs.has(attr.name.toLowerCase())
        ) {
          el.removeAttribute(attr.name);
          strippedAnyAttr = true;
        }
      }
    }
    if (strippedAnyAttr) {
      serialized = serializer.serializeToString(root);
      serializedBytes = utf8ByteLength(serialized);
    }
    if (serializedBytes > MAX_EXPANDED_SVG_BYTES && !preserveDefsForCss) {
      let removedAnyEmptyDefs = false;
      for (const defsEl of Array.from(root.querySelectorAll("defs"))) {
        if (
          defsEl.attributes.length === 0 &&
          defsEl.childElementCount === 0 &&
          !(defsEl.textContent ?? "").trim()
        ) {
          defsEl.remove();
          removedAnyEmptyDefs = true;
        }
      }
      if (removedAnyEmptyDefs) {
        serialized = serializer.serializeToString(root);
        serializedBytes = utf8ByteLength(serialized);
      }
    }
    if (serializedBytes <= MAX_EXPANDED_SVG_BYTES) {
      expandDefsForCssFidelity();
    }
    for (let idx = embeddedFeImages.length - 1; idx >= 0 && serializedBytes > MAX_EXPANDED_SVG_BYTES; idx -= 1) {
      embeddedFeImages[idx].remove();
      serialized = serializer.serializeToString(root);
      serializedBytes = utf8ByteLength(serialized);
    }
    for (let idx = embeddedDirectImages.length - 1; idx >= 0 && serializedBytes > MAX_EXPANDED_SVG_BYTES; idx -= 1) {
      const imgEl = embeddedDirectImages[idx];
      if (imgEl.parentNode) replaceWithImagePlaceholder(doc, imgEl);
      serialized = serializer.serializeToString(root);
      serializedBytes = utf8ByteLength(serialized);
    }
    if (serializedBytes > MAX_EXPANDED_SVG_BYTES) {
      const defGroups = Array.from(embeddedDefGroups.values());
      for (let idx = defGroups.length - 1; idx >= 0 && serializedBytes > MAX_EXPANDED_SVG_BYTES; idx -= 1) {
        const group = defGroups[idx];
        for (const useEntry of group.uses) {
          if (useEntry.el.parentNode) replaceWithImagePlaceholder(doc, useEntry.el);
        }
        for (const symEl of group.symbols) {
          symEl.remove();
        }
        const parentDefs = group.defImageEl.parentElement;
        group.defImageEl.remove();
        if (
          parentDefs &&
          parentDefs.localName.toLowerCase() === "defs" &&
          (isProgrammaticDefs(parentDefs) || (!preserveDefsForCss && parentDefs.attributes.length === 0)) &&
          parentDefs.childElementCount === 0 &&
          !(parentDefs.textContent ?? "").trim()
        ) {
          parentDefs.remove();
        }
        serialized = serializer.serializeToString(root);
        serializedBytes = utf8ByteLength(serialized);
      }
    }
    if (serializedBytes > MAX_EXPANDED_SVG_BYTES) {
      serialized = buildLightweightFallbackSvg(root);
      serializedBytes = utf8ByteLength(serialized);
    }
  }
  if (serializedBytes > MAX_EXPANDED_SVG_BYTES) {
    throw new Error("Expanded slide SVG exceeds preview budget");
  }
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(serialized)}`;
}

export function StreamingSlide({ page, api, onError, placeholderOnMissingAsset = false, renderKey, onImageReady, imageClass = "shell-streamed-slide" }: {
  page: NonNullable<ReturnType<typeof latestSlide>>;
  api: Pick<DesktopAPI, "readDrawingAsset">;
  onError: (message: string) => void;
  placeholderOnMissingAsset?: boolean;
  renderKey?: string;
  onImageReady?: (key: string) => void;
  imageClass?: string;
}) {
  const t = useT();
  const { op, assetsDir, slide } = page;
  const targetKey = renderKey ?? `${slide}:${op.svg?.length ?? 0}`;
  const [image, setImage] = useState<{ src: string; slide: number; key: string }>();
  const [error, setError] = useState("");
  const imgRef = useRef<HTMLImageElement>(null);
  const onImageReadyRef = useRef(onImageReady);
  onImageReadyRef.current = onImageReady;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  useEffect(() => {
    let active = true;
    setError("");
    renderSvg(op, assetsDir, api, placeholderOnMissingAsset).then(src => {
      if (active) {
        setImage(prev => (prev && prev.src === src && prev.slide === slide && prev.key === targetKey ? prev : { src, slide, key: targetKey }));
      }
    }).catch(reason => {
      if (!active) return;
      const message = reason instanceof Error ? reason.message : String(reason);
      setError(message);
      onErrorRef.current(message);
    });
    return () => { active = false; };
  }, [op, assetsDir, slide, api, placeholderOnMissingAsset, targetKey]);

  useLayoutEffect(() => {
    if (!image || error || image.key !== targetKey) return;
    const imgEl = imgRef.current;
    if (!imgEl) return;
    let active = true;
    const notify = () => {
      if (active) onImageReadyRef.current?.(targetKey);
    };
    const fail = (reason?: unknown) => {
      if (!active) return;
      const message = reason instanceof Error && reason.message ? reason.message : "Failed to decode slide preview image";
      setError(message);
      onErrorRef.current(message);
    };
    if (typeof imgEl.decode === "function") {
      void imgEl.decode().then(notify, fail);
    } else {
      notify();
    }
    return () => { active = false; };
  }, [error, image, targetKey]);

  return <div className="shell-live-deck">
    {error && <p role="alert">{error}</p>}
    {image && !error && <img
      ref={imgRef}
      className={imageClass}
      alt={t("pptx.stage.slideNumber", { slide: image.slide })}
      src={image.src}
      onError={() => {
        const message = "Failed to load slide preview image";
        setError(message);
        onErrorRef.current(message);
      }}
    />}
  </div>;
}
