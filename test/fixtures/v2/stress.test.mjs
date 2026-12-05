import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { after, before, test } from "node:test";
import { strFromU8, unzipSync } from "fflate";
import { JSDOM } from "jsdom";
import xlsx from "xlsx";
import { generateStress } from "./stress.mjs";

const dom = new JSDOM();
const parser = new dom.window.DOMParser();
let directory;
let fixtures;

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "officedex-stress-"));
  fixtures = await generateStress(join(directory, "office"));
});

after(async () => {
  dom.window.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

const elements = (node, name) => Array.from(node.getElementsByTagNameNS("*", name));

function parse(parts, path) {
  assert.ok(parts[path], `${path} must exist`);
  const doc = parser.parseFromString(strFromU8(parts[path]), "application/xml");
  assert.equal(elements(doc, "parsererror").length, 0, `${path} must contain valid XML`);
  return doc;
}

function relationships(parts, path) {
  const items = elements(parse(parts, path), "Relationship");
  const links = new Map(items.map(item => {
    const id = item.getAttribute("Id");
    const directory = path === "_rels/.rels" ? "" : posix.dirname(posix.dirname(path));
    const target = posix.normalize(posix.join(directory, item.getAttribute("Target")));
    assert.notEqual(item.getAttribute("TargetMode"), "External");
    assert.ok(parts[target], `${path} points to missing ${target}`);
    return [id, { type: item.getAttribute("Type").split("/").at(-1), target }];
  }));
  assert.equal(links.size, items.length, `${path} must use distinct relationship IDs`);
  return links;
}

function assertPackage(parts, main) {
  const knownParts = new Set(elements(parse(parts, "[Content_Types].xml"), "Override")
    .map(item => item.getAttribute("PartName").slice(1)));
  for (const path of Object.keys(parts)) {
    if (path.endsWith(".rels")) relationships(parts, path);
    else if (path !== "[Content_Types].xml") assert.ok(knownParts.has(path), `${path} has no content type`);
  }
  assert.deepEqual(relationships(parts, "_rels/.rels").get("rId1"), { type: "officeDocument", target: main });
}

function linkedPart(parts, node, path, type) {
  const rel = Array.from(node.attributes).find(attr =>
    attr.localName === "id" && attr.namespaceURI?.endsWith("/relationships"));
  assert.ok(rel, `${node.localName} must link to a ${type} part`);
  const link = relationships(parts, path).get(rel.value);
  assert.equal(link?.type, type);
  return link.target;
}

test("the DOCX has 100 nonempty pages defined by native page breaks", async () => {
  const parts = unzipSync(await readFile(fixtures.docx));
  const main = "word/document.xml";
  assertPackage(parts, main);
  const doc = parse(parts, main);
  const markers = elements(doc, "pageBreakBefore");
  assert.equal(markers.length, 99);
  assert.equal(elements(doc, "sectPr").length, 1);
  const paragraphs = elements(doc, "p");
  assert.equal(paragraphs.length, 1300);
  for (let page = 1; page <= 100; page++) {
    const block = paragraphs.slice((page - 1) * 13, page * 13);
    const [heading, ...body] = block;
    assert.equal(elements(heading, "pageBreakBefore").length, page === 1 ? 0 : 1);
    assert.equal(elements(heading, "t")[0].textContent, `Stress test page ${page}`);
    body.forEach((paragraph, i) => assert.ok(elements(paragraph, "t")[0].textContent.startsWith(`Record ${page}.${i + 1}. `)));
  }
});

test("the PPTX has 50 distinct slides with editable text and a valid layout chain", async () => {
  const parts = unzipSync(await readFile(fixtures.pptx));
  const main = "ppt/presentation.xml";
  assertPackage(parts, main);
  const doc = parse(parts, main);
  const [master] = elements(doc, "sldMasterId");
  const masterPath = linkedPart(parts, master, "ppt/_rels/presentation.xml.rels", "slideMaster");
  const layoutPath = "ppt/slideLayouts/slideLayout7.xml";
  assert.equal(parse(parts, layoutPath).documentElement.getAttribute("type"), "blank");
  assert.deepEqual(relationships(parts, "ppt/slideLayouts/_rels/slideLayout7.xml.rels").get("rId1"), {
    type: "slideMaster", target: masterPath,
  });
  const slides = elements(doc, "sldId");
  assert.equal(slides.length, 50);
  assert.equal(new Set(slides.map(slide => slide.getAttribute("id"))).size, 50);
  const slideParts = new Set();
  for (const [index, slide] of slides.entries()) {
    const path = linkedPart(parts, slide, "ppt/_rels/presentation.xml.rels", "slide");
    slideParts.add(path);
    const slideDoc = parse(parts, path);
    assert.equal(slideDoc.documentElement.localName, "sld");
    const text = elements(slideDoc, "t").map(item => item.textContent);
    assert.equal(text.length, 4);
    assert.equal(text[0], `Stress test slide ${index + 1}`);
    const slideRels = posix.join(posix.dirname(path), "_rels", `${posix.basename(path)}.rels`);
    assert.deepEqual(relationships(parts, slideRels).get("rId1"), {
      type: "slideLayout", target: layoutPath,
    });
  }
  assert.equal(slideParts.size, 50);
  assert.equal(Object.keys(parts).filter(path => /^ppt\/slides\/slide\d+\.xml$/.test(path)).length, 50);
});

test("the XLSX has 50,000 populated cells with valid formulas and a linked native chart", async () => {
  const bytes = await readFile(fixtures.xlsx);
  const parts = unzipSync(bytes);
  const main = "xl/workbook.xml";
  assertPackage(parts, main);
  const doc = parse(parts, main);
  const [sheetNode] = elements(doc, "sheet");
  const sheetPath = linkedPart(parts, sheetNode, "xl/_rels/workbook.xml.rels", "worksheet");

  const book = xlsx.read(bytes, { type: "buffer", cellFormula: true });
  assert.deepEqual(book.SheetNames, ["Stress"]);
  const sheet = book.Sheets.Stress;
  assert.equal(sheet["!ref"], "A1:J5000");
  assert.equal(Object.keys(sheet).filter(key => !key.startsWith("!")).length, 50_000);
  for (let row = 1; row <= 5000; row++) {
    let sum = 0;
    for (const column of "ABCDEFGHIJ") {
      const cell = sheet[`${column}${row}`];
      if (row === 1) assert.ok(typeof cell.v === "string" && cell.v.length > 0);
      else assert.ok(Number.isFinite(cell.v));
      if (row > 1 && "BCDEFGHI".includes(column)) sum += cell.v;
    }
    if (row > 1) {
      assert.equal(sheet[`J${row}`].f, `SUM(B${row}:I${row})`);
      assert.equal(sheet[`J${row}`].v, sum);
    }
  }

  const [drawing] = elements(parse(parts, sheetPath), "drawing");
  const drawingPath = linkedPart(parts, drawing, "xl/worksheets/_rels/sheet1.xml.rels", "drawing");
  const anchors = elements(parse(parts, drawingPath), "twoCellAnchor");
  assert.equal(anchors.length, 1);
  const [chartLink] = elements(anchors[0], "chart");
  const chartPath = linkedPart(parts, chartLink, "xl/drawings/_rels/drawing1.xml.rels", "chart");
  const chart = parse(parts, chartPath);
  const [series] = elements(chart, "ser");
  assert.equal(elements(chart, "barChart").length, 1);
  assert.deepEqual(elements(series, "f").map(node => node.textContent), ["Stress!$A$2:$A$13", "Stress!$J$2:$J$13"]);
  const caches = elements(series, "numCache");
  assert.equal(caches.length, 2);
  for (const [i, column] of ["A", "J"].entries()) {
    assert.deepEqual(elements(caches[i], "pt").map(point => Number(elements(point, "v")[0].textContent)),
      Array.from({ length: 12 }, (_, i) => sheet[`${column}${i + 2}`].v));
  }
});
