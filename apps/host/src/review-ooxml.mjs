import path from "node:path";
import { createHash } from "node:crypto";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { SaxesParser } from "saxes";

const maxExpanded = 128 * 1024 * 1024;
const word = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const drawing = "http://schemas.openxmlformats.org/drawingml/2006/main";
const slides = "http://schemas.openxmlformats.org/presentationml/2006/main";
const sheet = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const paragraphId = "http://schemas.microsoft.com/office/word/2010/wordml";
const attr = (node, local, uri = "") =>
  Object.values(node?.attributes ?? {}).find(a => a.local === local && a.uri === uri)?.value;
const is = (node, uri, local) => node.uri === uri && node.local === local;
const child = (node, uri, local) => node?.children.find(item => is(item, uri, local));
function* descendants(node, uri, local) {
  for (const item of node?.children ?? []) {
    if (is(item, uri, local)) yield item;
    yield* descendants(item, uri, local);
  }
}

function xml(source) {
  const parser = new SaxesParser({ xmlns: true });
  const stack = [];
  let root;
  let start;
  parser.on("doctype", () => { throw new Error("Unsupported document XML declaration"); });
  parser.on("opentagstart", () => { start = source.lastIndexOf("<", parser.position - 1); });
  parser.on("opentag", (tag) => {
    if (stack.length >= 128) throw new Error("Document XML is too deeply nested");
    const node = { ...tag, start, openEnd: parser.position, children: [], text: "", parent: stack.at(-1) };
    if (node.parent) node.parent.children.push(node);
    else root = node;
    stack.push(node);
  });
  const text = value => { if (stack.length) stack.at(-1).text += value; };
  parser.on("text", text);
  parser.on("cdata", text);
  parser.on("closetag", () => { stack.pop().end = parser.position; });
  parser.write(source).close();
  return root;
}

function archive(bytes, include = () => true) {
  let expanded = 0;
  return unzipSync(new Uint8Array(bytes), { filter: entry => {
    if (!include(entry.name)) return false;
    expanded += entry.originalSize;
    if (expanded > maxExpanded) throw new Error("Document is too large to review");
    return true;
  } });
}

function fragment(source, node) {
  return source.slice(node.start, node.end);
}

function canonical(node) {
  return [node.uri, node.local,
    Object.values(node.attributes).filter(a => a.uri !== "http://www.w3.org/2000/xmlns/")
      .map(a => [`${a.uri}:${a.local}`, a.value]).sort(),
    node.children.length && !node.text.trim() ? "" : node.text, node.children.map(canonical)];
}

function namespaces(node) {
  const bindings = {};
  for (let current = node; current; current = current.parent) {
    for (const [prefix, uri] of Object.entries(current.ns)) {
      if (!Object.hasOwn(bindings, prefix)) bindings[prefix] = uri;
    }
  }
  return bindings;
}

function related(parts, main, containerUri, local) {
  const rels = parts[path.posix.join(path.posix.dirname(main), "_rels", `${path.posix.basename(main)}.rels`)];
  if (!parts[main] || !rels) return [];
  const links = new Map(xml(strFromU8(rels)).children.filter(node => node.local === "Relationship" &&
    attr(node, "TargetMode") !== "External").map(node => [attr(node, "Id"), attr(node, "Target")]));
  return [...descendants(xml(strFromU8(parts[main])), containerUri, local)].flatMap((node, index) => {
    const target = links.get(attr(node, "id", rel));
    if (!target) return [];
    const part = target.startsWith("/") ? target.slice(1) : path.posix.join(path.posix.dirname(main), target);
    return parts[part] ? [{ part, index, id: attr(node, local === "sheet" ? "sheetId" : "id"), name: attr(node, "name") }] : [];
  });
}

const keyOf = (...parts) => JSON.stringify(parts);
const joinedText = (node, uri) => [...descendants(node, uri, "t")].map(t => t.text).join("");

/** Read text only, without extracting embedded media or following external links. */
export function referenceText(bytes, limit) {
  const parts = archive(bytes, name =>
    /^(word\/document|ppt\/(presentation|slides\/slide\d+)|xl\/(workbook|sharedStrings|worksheets\/sheet\d+))\.xml$/.test(name) ||
    name === "ppt/_rels/presentation.xml.rels" || name === "xl/_rels/workbook.xml.rels");
  const parse = part => xml(strFromU8(parts[part]));
  function* lines() {
    if (parts["word/document.xml"]) {
      for (const p of descendants(parse("word/document.xml"), word, "p")) yield joinedText(p, word);
    } else if (parts["ppt/presentation.xml"]) {
      for (const slide of related(parts, "ppt/presentation.xml", slides, "sldId")) {
        yield `Slide ${slide.index + 1}`;
        for (const p of descendants(parse(slide.part), drawing, "p")) yield joinedText(p, drawing);
      }
    } else if (parts["xl/workbook.xml"]) {
      const shared = parts["xl/sharedStrings.xml"] && [...descendants(parse("xl/sharedStrings.xml"), sheet, "si")];
      for (const tab of related(parts, "xl/workbook.xml", sheet, "sheet")) {
        yield tab.name;
        for (const cell of descendants(parse(tab.part), sheet, "c")) {
          const value = cellContent(cell, shared).display;
          if (value) yield `${attr(cell, "r")}: ${value}`;
        }
      }
    } else throw new Error("Unsupported reference document.");
  }
  let value = "";
  for (const line of lines()) {
    if (!line) continue;
    value += line + "\n";
    if (value.length > limit) return value.slice(0, limit) + "\n[truncated]";
  }
  return value.trim();
}
const simpleTree = (node, blocked) => !blocked.has(node.local) &&
  !Object.values(node.attributes).some(a => a.uri === rel) && node.children.every(c => simpleTree(c, blocked));
const wordComplex = new Set(["drawing", "object", "pict", "fldSimple", "fldChar", "instrText", "sdt", "ins", "del", "AlternateContent"]);
const slideComplex = new Set(["fld", "AlternateContent"]);

function collect(bytes, extension) {
  const parts = archive(bytes);
  const entries = new Map();
  const sheets = new Map();
  const add = (key, item) => entries.set(key, entries.has(key) ? null : item);
  if (extension === ".docx" && parts["word/document.xml"]) {
    const part = "word/document.xml";
    const source = strFromU8(parts[part]);
    const paragraphs = [...descendants(child(xml(source), word, "body"), word, "p")];
    paragraphs.forEach((node, index) => {
      const id = attr(node, "paraId", paragraphId);
      if (simpleTree(node, wordComplex)) add(keyOf(part, id ?? index), {
        part, source, node, display: joinedText(node, word),
        location: { kind: "word", paragraph: index + 1 }, paragraphCount: paragraphs.length, anchored: !!id,
      });
    });
  }
  if (extension === ".pptx") {
    for (const slide of related(parts, "ppt/presentation.xml", slides, "sldId")) {
      const source = strFromU8(parts[slide.part]);
      const root = xml(source);
      for (const shape of descendants(root, slides, "sp")) {
        const info = child(child(shape, slides, "nvSpPr"), slides, "cNvPr");
        const shapeId = attr(info, "id");
        const node = child(shape, slides, "txBody");
        if (!shapeId || !node || !simpleTree(node, slideComplex)) continue;
        add(keyOf(slide.id, slide.part, shapeId), {
          part: slide.part, node, source, display: [...descendants(node, drawing, "p")].map(p => joinedText(p, drawing)).join("\n"),
          location: { kind: "slides", slide: slide.index + 1, shapeId, shape: attr(info, "name") ?? "" },
        });
      }
    }
  }
  if (extension === ".xlsx") {
    const shared = parts["xl/sharedStrings.xml"] &&
      [...descendants(xml(strFromU8(parts["xl/sharedStrings.xml"])), sheet, "si")];
    for (const worksheet of related(parts, "xl/workbook.xml", sheet, "sheet")) {
      const source = strFromU8(parts[worksheet.part]);
      const root = xml(source);
      const rows = new Map();
      const cells = new Map();
      sheets.set(keyOf(worksheet.id, worksheet.part), { worksheet, source, rows, cells });
      for (const row of descendants(child(root, sheet, "sheetData"), sheet, "row")) {
        rows.set(attr(row, "r"), row);
        for (const node of row.children.filter(c => is(c, sheet, "c"))) {
          const address = attr(node, "r");
          if (!address || !/^[A-Z]{1,3}[1-9]\d{0,6}$/.test(address)) continue;
          const cellKey = keyOf(worksheet.id, worksheet.part, address);
          const entry = {
            part: worksheet.part, node, source, ...cellContent(node, shared),
            location: { kind: "sheet", sheet: worksheet.name, address },
            sheetKey: keyOf(worksheet.id, worksheet.part),
          };
          cells.set(address, entry);
          add(cellKey, entry);
        }
      }
    }
  }
  return { parts, entries, sheets };
}

function cellContent(node, shared) {
  const formula = child(node, sheet, "f");
  const value = child(node, sheet, "v")?.text ?? "";
  const type = attr(node, "t") ?? "n";
  if ((formula && Object.keys(formula.attributes).length) ||
      node.children.some(c => !["f", "v", "is"].includes(c.local)) || attr(node, "cm") || attr(node, "vm")) return { unsupported: true };
  if (formula) return { payload: { type: "formula", value: formula.text }, display: `=${formula.text}` };
  if (type === "s" || type === "inlineStr" || type === "str") {
    const string = type === "s" ? shared?.[Number(value)] : child(node, sheet, "is");
    if (type !== "str" && (!string || string.children.some(c => !is(c, sheet, "t")))) return { unsupported: true };
    const content = type === "str" ? value : joinedText(string, sheet);
    return { payload: { type: "string", value: content }, display: content };
  }
  if (!["n", "b", "e", "d"].includes(type)) return { unsupported: true };
  return value ? { payload: { type, value }, display: type === "b" ? (value === "1" ? "TRUE" : "FALSE") : value } :
    { payload: null, display: "" };
}

const serial = value => JSON.stringify(value);
const same = (a, b) => serial(a) === serial(b);
const empty = { payload: null, display: "" };
const cellFingerprint = cell => cell?.payload && createHash("sha256").update(serial(cell.payload)).digest("hex");

function rowAnchors(document, item, changed) {
  const worksheet = document.sheets.get(item.sheetKey);
  const rowNumber = item.location.address.match(/\d+$/)[0];
  const row = worksheet.rows.get(rowNumber);
  return (row?.children ?? []).flatMap(node => {
    const address = attr(node, "r");
    if (!address || changed.has(keyOf(worksheet.worksheet.id, worksheet.worksheet.part, address))) return [];
    const fingerprint = cellFingerprint(worksheet.cells.get(address));
    return fingerprint ? [{ column: address.match(/^[A-Z]+/)[0], fingerprint }] : [];
  }).slice(0, 12);
}

function sheetRowStillMatches(document, item, requireUnique = false) {
  const worksheet = document.sheets.get(item.sheetKey);
  if (!worksheet) return false;
  const anchors = item.rowAnchors ?? [];
  if (!anchors.length) return !requireUnique;
  const rowNumber = item.location.address.match(/\d+$/)[0];
  const matching = anchors.filter(({ column, fingerprint }) =>
    cellFingerprint(worksheet.cells.get(column + rowNumber)) === fingerprint);
  if (!matching.length) return false;
  if (!requireUnique) return true;
  if (matching.length !== anchors.length) return false;
  return ![...worksheet.rows.keys()].some(row => row !== rowNumber && matching.every(({ column, fingerprint }) =>
    cellFingerprint(worksheet.cells.get(column + row)) === fingerprint));
}

function snapshot(entry) {
  if (!entry.node || entry.location.kind === "sheet") return { value: entry.payload, text: entry.display };
  return { value: canonical(entry.node), text: entry.display, fragment: fragment(entry.source, entry.node), namespaces: namespaces(entry.node) };
}

export function diffOffice(beforeBytes, afterBytes, extension, include = () => true) {
  const before = collect(beforeBytes, extension);
  const after = collect(afterBytes, extension);
  const result = [];
  for (const key of new Set([...before.entries.keys(), ...after.entries.keys()])) {
    let old = before.entries.get(key);
    let next = after.entries.get(key);
    if (old === null || next === null || old?.unsupported || next?.unsupported) continue;
    const entry = next ?? old;
    if (entry.location.kind === "sheet") {
      if (!before.sheets.has(entry.sheetKey) || !after.sheets.has(entry.sheetKey)) continue;
      old ??= { ...entry, ...empty };
      next ??= { ...entry, ...empty };
    }
    if (!old || !next || old.display === next.display || !include(old, next)) continue;
    if (entry.location.kind === "word" && !entry.anchored && old.paragraphCount !== next.paragraphCount) continue;
    if (Math.max(old.display.length, next.display.length) > 12_000 ||
        Math.max((old.node?.end ?? 0) - (old.node?.start ?? 0), (next.node?.end ?? 0) - (next.node?.start ?? 0)) > 65_536) continue;
    result.push({ key, location: entry.location, anchored: entry.anchored, sheetKey: entry.sheetKey,
      before: snapshot(old), after: snapshot(next) });
    if (result.length > 200) return [];
  }
  const changed = new Set(result.map(item => item.key));
  for (const item of result) {
    if (item.location.kind === "sheet") item.rowAnchors = rowAnchors(after, item, changed);
  }
  return result;
}

function findEntry(document, item, expected) {
  let entry = document.entries.get(item.key);
  if (item.location.kind === "word" && !item.anchored) {
    if (!expected) return;
    const matches = [...document.entries.values()].filter(candidate =>
      candidate && same(canonical(candidate.node), expected.value));
    entry = matches.length === 1 ? matches[0] : undefined;
  }
  if (entry?.location.kind === "slides" && entry.location.shape !== item.location.shape) return;
  return entry;
}

export function inspectOfficeChange(bytes, extension, item, expected) {
  const document = collect(bytes, extension);
  if (item.location.kind === "sheet" && !sheetRowStillMatches(document, item, !expected)) return;
  const entry = findEntry(document, item, expected);
  if (entry?.unsupported) return;
  if (entry) return { ...snapshot(entry), location: entry.location };
  if (item.location.kind !== "sheet" || document.entries.has(item.key)) return;
  const worksheet = document.sheets.get(item.sheetKey);
  if (!worksheet) return;
  const row = worksheet.rows.get(item.location.address.match(/\d+$/)[0]);
  if (row && !row.isSelfClosing) return { value: null, text: "", location: { ...item.location, sheet: worksheet.worksheet.name } };
}

const escapeXml = text => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\r", "&#13;");

function transplant(snapshot, node) {
  const inherited = namespaces(node.parent);
  const own = xml(`<root ${Object.entries(snapshot.namespaces).filter(([prefix]) => prefix !== "xml")
    .map(([prefix, uri]) => `${prefix ? `xmlns:${prefix}` : "xmlns"}="${escapeXml(uri).replaceAll('"', "&quot;")}"`).join(" ")}>${snapshot.fragment}</root>`);
  const element = own.children[0];
  const declarations = Object.entries(snapshot.namespaces).filter(([prefix, uri]) =>
    prefix !== "xml" && inherited[prefix] !== uri && !Object.hasOwn(element.ns, prefix))
    .map(([prefix, uri]) => ` ${prefix ? `xmlns:${prefix}` : "xmlns"}="${escapeXml(uri).replaceAll('"', "&quot;")}"`).join("");
  if (!declarations) return snapshot.fragment;
  const offset = element.openEnd - element.start - (element.isSelfClosing ? 2 : 1);
  return snapshot.fragment.slice(0, offset) + declarations + snapshot.fragment.slice(offset);
}

function replaceCell(document, item, entry, value) {
  const worksheet = document.sheets.get(item.sheetKey);
  if (!worksheet) return;
  const { address } = item.location;
  const [column, rowNumber] = address.match(/^([A-Z]+)(\d+)$/).slice(1);
  const row = worksheet.rows.get(rowNumber);
  if (!row) return;
  const node = entry?.node;
  const prefix = (node?.prefix ?? row.prefix) ? `${node?.prefix ?? row.prefix}:` : "";
  const tag = `${prefix}c`;
  const opening = node ? worksheet.source.slice(node.start, node.openEnd).replace(/\s+t\s*=\s*(?:"[^"]*"|'[^']*')/, "")
    .replace(/\/?>$/, "") : `<${tag} r="${address}"`;
  const text = value ? escapeXml(value.value) : "";
  const content = !value ? "" : value.type === "formula" ? `<${prefix}f>${text}</${prefix}f>` :
    value.type === "string" ? `<${prefix}is><${prefix}t xml:space="preserve">${text}</${prefix}t></${prefix}is>` :
    `<${prefix}v>${text}</${prefix}v>`;
  const type = !value || value.type === "formula" || value.type === "n" ? "" : ` t="${value.type === "string" ? "inlineStr" : value.type}"`;
  const replacement = content ? `${opening}${type}>${content}</${tag}>` : `${opening}/>`;
  if (!node && row.isSelfClosing) return;
  const following = row.children.find(c => {
    const letters = attr(c, "r")?.match(/^[A-Z]+/)?.[0];
    return letters && (letters.length > column.length || (letters.length === column.length && letters > column));
  });
  const start = node?.start ?? following?.start ?? worksheet.source.lastIndexOf("</", row.end - 1);
  return { part: worksheet.worksheet.part, source: worksheet.source, start, end: node?.end ?? start, replacement };
}

export function patchOffice(bytes, extension, item, from, to) {
  const document = collect(bytes, extension);
  if (item.location.kind === "sheet" && !sheetRowStillMatches(document, item)) return;
  const current = findEntry(document, item, from);
  if (current?.unsupported || (!current && (item.location.kind !== "sheet" || document.entries.has(item.key))) ||
      !same(current ? snapshot(current).value : null, from.value)) return;
  if (same(from.value, to.value)) return bytes;
  let change;
  if (item.location.kind === "sheet") {
    change = replaceCell(document, item, current, to.value);
  } else {
    change = { ...current, start: current.node.start, end: current.node.end, replacement: transplant(to, current.node) };
  }
  if (!change) return;
  const { part, source, start, end, replacement } = change;
  const updated = source.slice(0, start) + replacement + source.slice(end);
  xml(updated);
  document.parts[part] = strToU8(updated);
  return zipSync(document.parts);
}
