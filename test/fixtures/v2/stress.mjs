import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { strToU8, unzipSync, zipSync } from "fflate";

const schemas = "http://schemas.openxmlformats.org";
const opc = `${schemas}/package/2006`;
const rel = `${schemas}/officeDocument/2006/relationships`;
const word = `${schemas}/wordprocessingml/2006/main`;
const presentation = `${schemas}/presentationml/2006/main`;
const spreadsheet = `${schemas}/spreadsheetml/2006/main`;
const drawing = `${schemas}/drawingml/2006`;
const officeType = "application/vnd.openxmlformats-officedocument";
const deckFixture = new URL("../../../e2e/fixtures/qa24/known-good.pptx", import.meta.url);

const xml = body => strToU8(`<?xml version="1.0" encoding="UTF-8"?>${body}`);
const range = (count, make) => Array.from({ length: count }, (_, i) => make(i + 1)).join("");
const relationships = entries => xml(`<Relationships xmlns="${opc}/relationships">${
  entries.map(([id, type, target]) =>
    `<Relationship Id="${id}" Type="${rel}/${type}" Target="${target}"/>`).join("")
}</Relationships>`);

function packageOffice(main, contentTypes, files) {
  const overrides = Object.entries(contentTypes).map(([name, type]) =>
    `<Override PartName="/${name}" ContentType="${officeType}.${type}+xml"/>`).join("");
  return zipSync({
    "[Content_Types].xml": xml(`<Types xmlns="${opc}/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      ${overrides}
    </Types>`),
    "_rels/.rels": relationships([["rId1", "officeDocument", main]]),
    ...files,
  }, { level: 6, mtime: new Date(2000, 0, 1) });
}

function makeDocx() {
  const main = "word/document.xml";
  const pages = range(100, page => {
    const heading = `<w:p><w:pPr>${page > 1 ? "<w:pageBreakBefore/>" : ""}
      <w:spacing w:after="240"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="36"/></w:rPr>
      <w:t>Stress test page ${page}</w:t></w:r></w:p>`;
    const paragraphs = range(12, paragraph => `<w:p>
      <w:pPr><w:spacing w:after="120" w:line="264" w:lineRule="auto"/></w:pPr>
      <w:r><w:rPr><w:sz w:val="24"/></w:rPr><w:t>Record ${page}.${paragraph}. The sample log records the batch, item count, and inspection result for this page.</w:t></w:r>
    </w:p>`);
    return heading + paragraphs;
  });
  return packageOffice(main, { [main]: "wordprocessingml.document.main" }, {
    [main]: xml(`<w:document xmlns:w="${word}"><w:body>${pages}
      <w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440"
        w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>
    </w:body></w:document>`),
  });
}

function textBox(id, name, text, y, size) {
  return `<p:sp>
    <p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>
    <p:spPr><a:xfrm><a:off x="914400" y="${y}"/><a:ext cx="10058400" cy="685800"/></a:xfrm>
      <a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>
    <p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="${size}">
      <a:latin typeface="Arial"/></a:rPr><a:t>${text}</a:t></a:r></a:p></p:txBody>
  </p:sp>`;
}

async function makePptx() {
  const main = "ppt/presentation.xml";
  const master = "ppt/slideMasters/slideMaster1.xml";
  const layout = "slideLayout7.xml";
  const theme = "ppt/theme/theme1.xml";
  const base = unzipSync(await readFile(deckFixture));
  const types = {
    [main]: "presentationml.presentation.main",
    [master]: "presentationml.slideMaster",
    [theme]: "theme",
  };
  const files = {
    [master]: base[master], [theme]: base[theme],
    "ppt/slideMasters/_rels/slideMaster1.xml.rels": base["ppt/slideMasters/_rels/slideMaster1.xml.rels"],
  };
  // Retain the master's complete layout set. Layout 7 is the blank layout.
  for (const [path, data] of Object.entries(base)) {
    if (!path.startsWith("ppt/slideLayouts/")) continue;
    files[path] = data;
    if (path.endsWith(".xml")) types[path] = "presentationml.slideLayout";
  }
  const slideLinks = [["rId1", "slideMaster", "slideMasters/slideMaster1.xml"]];
  for (let slide = 1; slide <= 50; slide++) {
    const part = `ppt/slides/slide${slide}.xml`;
    types[part] = "presentationml.slide";
    slideLinks.push([`rId${slide + 1}`, "slide", `slides/slide${slide}.xml`]);
    files[`ppt/slides/_rels/slide${slide}.xml.rels`] =
      relationships([["rId1", "slideLayout", `../slideLayouts/${layout}`]]);
    files[part] = xml(`<p:sld xmlns:p="${presentation}" xmlns:a="${drawing}/main"><p:cSld><p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr/>
      ${textBox(2, "Title", `Stress test slide ${slide}`, 914400, 3200)}
      ${textBox(3, "Batch", `Inspection batch ${1000 + slide}`, 2057400, 2000)}
      ${textBox(4, "Volume", `Sample items processed: ${slide * 24}`, 2971800, 2000)}
      ${textBox(5, "Queue", `Sample items queued: ${50 - slide}`, 3886200, 2000)}
    </p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`);
  }
  files[main] = xml(`<p:presentation xmlns:p="${presentation}" xmlns:r="${rel}">
    <p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>
    <p:sldIdLst>${range(50, slide => `<p:sldId id="${255 + slide}" r:id="rId${slide + 1}"/>`)}</p:sldIdLst>
    <p:sldSz cx="12192000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/>
  </p:presentation>`);
  files["ppt/_rels/presentation.xml.rels"] = relationships(slideLinks);
  return packageOffice(main, types, files);
}

const headers = ["Batch", "East", "West", "North", "South", "Central", "Online", "Store", "Other", "Total"];
const column = index => String.fromCharCode(65 + index);
const sample = (row, index) => (row * (index + 3) + index * 17) % 1000;
const total = row => headers.slice(1, -1).reduce((sum, _, i) => sum + sample(row, i + 1), 0);

function chartSeries(cells, value) {
  return `<c:numRef><c:f>Stress!${cells}</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="12"/>
    ${range(12, point => `<c:pt idx="${point - 1}"><c:v>${value(point + 1)}</c:v></c:pt>`)}
  </c:numCache></c:numRef>`;
}

function makeXlsx() {
  const main = "xl/workbook.xml";
  const sheet = "xl/worksheets/sheet1.xml";
  const anchor = "xl/drawings/drawing1.xml";
  const chart = "xl/charts/chart1.xml";
  const heading = headers.map((label, i) =>
    `<c r="${column(i)}1" t="inlineStr"><is><t>${label}</t></is></c>`).join("");
  const rows = range(4999, batch => {
    const row = batch + 1;
    return `<row r="${row}"><c r="A${row}"><v>${batch}</v></c>` +
      range(8, i => `<c r="${column(i)}${row}"><v>${sample(row, i)}</v></c>`) +
      `<c r="J${row}"><f>SUM(B${row}:I${row})</f><v>${total(row)}</v></c></row>`;
  });
  const position = (name, col, row) => `<xdr:${name}><xdr:col>${col}</xdr:col><xdr:colOff>0</xdr:colOff>
    <xdr:row>${row}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:${name}>`;
  const axis = (id, opposite, side) => `<c:axId val="${id}"/>
    <c:scaling><c:orientation val="minMax"/></c:scaling><c:axPos val="${side}"/>
    <c:crossAx val="${opposite}"/><c:crosses val="autoZero"/>`;
  return packageOffice(main, {
    [main]: "spreadsheetml.sheet.main", [sheet]: "spreadsheetml.worksheet",
    [anchor]: "drawing", [chart]: "drawingml.chart",
  }, {
    [main]: xml(`<workbook xmlns="${spreadsheet}" xmlns:r="${rel}">
      <sheets><sheet name="Stress" sheetId="1" r:id="rId1"/></sheets>
    </workbook>`),
    "xl/_rels/workbook.xml.rels": relationships([["rId1", "worksheet", "worksheets/sheet1.xml"]]),
    [sheet]: xml(`<worksheet xmlns="${spreadsheet}" xmlns:r="${rel}">
      <dimension ref="A1:J5000"/><sheetData><row r="1">${heading}</row>${rows}</sheetData><drawing r:id="rId1"/>
    </worksheet>`),
    "xl/worksheets/_rels/sheet1.xml.rels": relationships([["rId1", "drawing", "../drawings/drawing1.xml"]]),
    [anchor]: xml(`<xdr:wsDr xmlns:xdr="${drawing}/spreadsheetDrawing" xmlns:a="${drawing}/main">
      <xdr:twoCellAnchor>${position("from", 11, 1)}${position("to", 21, 18)}
        <xdr:graphicFrame><xdr:nvGraphicFramePr><xdr:cNvPr id="1" name="Batch totals"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>
          <xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>
          <a:graphic><a:graphicData uri="${drawing}/chart">
            <c:chart xmlns:c="${drawing}/chart" xmlns:r="${rel}" r:id="rId1"/>
          </a:graphicData></a:graphic>
        </xdr:graphicFrame><xdr:clientData/>
      </xdr:twoCellAnchor>
    </xdr:wsDr>`),
    "xl/drawings/_rels/drawing1.xml.rels": relationships([["rId1", "chart", "../charts/chart1.xml"]]),
    [chart]: xml(`<c:chartSpace xmlns:c="${drawing}/chart"><c:chart><c:plotArea><c:layout/>
      <c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>
        <c:ser><c:idx val="0"/><c:order val="0"/><c:tx><c:v>Total items</c:v></c:tx>
          <c:cat>${chartSeries("$A$2:$A$13", row => row - 1)}</c:cat>
          <c:val>${chartSeries("$J$2:$J$13", total)}</c:val>
        </c:ser><c:axId val="101"/><c:axId val="102"/>
      </c:barChart>
      <c:catAx>${axis(101, 102, "b")}</c:catAx>
      <c:valAx>${axis(102, 101, "l")}<c:crossBetween val="between"/></c:valAx>
    </c:plotArea><c:legend><c:legendPos val="b"/><c:layout/></c:legend><c:plotVisOnly val="1"/></c:chart></c:chartSpace>`),
  });
}

/** Write three synthetic Office packages and return their paths keyed by extension. */
export async function generateStress(root) {
  await mkdir(root, { recursive: true });
  const docx = join(root, "stress.docx");
  const pptx = join(root, "stress.pptx");
  const xlsx = join(root, "stress.xlsx");
  const deck = await makePptx();
  await Promise.all([writeFile(docx, makeDocx()), writeFile(pptx, deck), writeFile(xlsx, makeXlsx())]);
  return { docx, pptx, xlsx };
}
