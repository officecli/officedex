import { readFileSync } from "node:fs";
import { crc32 } from "node:zlib";

const packageNs = "http://schemas.openxmlformats.org/package/2006";
const officeNs = "http://schemas.openxmlformats.org/officeDocument/2006";
const relationships = (id, type, target) =>
  `<Relationships xmlns="${packageNs}/relationships"><Relationship Id="${id}" Type="${officeNs}/relationships/${type}" Target="${target}"/></Relationships>`;

function officePackage(main, contentType, entries) {
  const overrides = [[main, contentType], ...entries.flatMap(([name, , type]) => type ? [[name, type]] : [])];
  return storedZip([
    ["[Content_Types].xml", `<Types xmlns="${packageNs}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>${overrides.map(([name, type]) =>
      `<Override PartName="/${name}" ContentType="application/vnd.openxmlformats-officedocument.${type}+xml"/>`).join("")}</Types>`],
    ["_rels/.rels", relationships("rId1", "officeDocument", main)],
    ...entries,
  ]);
}

// The XML for a blank document is small enough for uncompressed ZIP entries.
function storedZip(entries) {
  let offset = 0;
  const files = [];
  const directory = [];
  for (const [name, xml] of entries) {
    const filename = Buffer.from(name);
    const data = Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>${xml}`);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(33, 12);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(filename.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    local.copy(central, 6, 4, 30);
    central.writeUInt32LE(offset, 42);
    files.push(local, filename, data);
    directory.push(central, filename);
    offset += local.length + filename.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.reduce((sum, chunk) => sum + chunk.length, 0), 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, ...directory, end]);
}

export function blankOfficeFile(type) {
  switch (type) {
    case "doc":
      return officePackage("word/document.xml", "wordprocessingml.document.main", [
        ["word/document.xml", `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p/><w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>`],
      ]);
    case "sheet":
      return officePackage("xl/workbook.xml", "spreadsheetml.sheet.main", [
        ["xl/workbook.xml", `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${officeNs}/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`],
        ["xl/_rels/workbook.xml.rels", relationships("rId1", "worksheet", "worksheets/sheet1.xml")],
        ["xl/worksheets/sheet1.xml", '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>', "spreadsheetml.worksheet"],
      ]);
    case "slides":
      return readFileSync(new URL("../../../internal/pptxeditor/assets/blank.pptx", import.meta.url));
    default:
      throw new Error("Unsupported blank document type");
  }
}
