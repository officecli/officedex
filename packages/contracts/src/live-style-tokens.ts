export type BorderToken = { style: "thin" | "medium" | "double"; color: string };
export type CellStyleToken = {
  fontFamily?: string; fontSizePt?: number; bold?: boolean; italic?: boolean;
  color?: string; fill?: string;
  align?: "left" | "center" | "right"; vertical?: "top" | "middle" | "bottom";
  border?: Partial<Record<"top" | "bottom" | "left" | "right", BorderToken>>;
  numberFormat?: string;
};
export type XlsxStyleTokens = {
  version: 1;
  defaultFont: { family: string; sizePt: number };
  title: CellStyleToken; subtitle: CellStyleToken;
  kpiLabel: CellStyleToken; kpiValue: CellStyleToken;
  header: CellStyleToken; body: CellStyleToken; zebraFill?: string; totals: CellStyleToken;
  resultLabel: CellStyleToken; resultValue: CellStyleToken;
  numberFormats: Record<"number" | "currency" | "percent" | "date", string>;
  columnWidth: { charToPx: number; minPx: number; maxPx: number; defaultChars: number };
  layout: { titleRows: number; subtitleRows: number; kpiRows: number; gapAfterTable: number };
  freezeHeader: boolean;
};
export type TextStyleToken = {
  styleName?: "Title" | "Subtitle" | "Heading1" | "Heading2" | "Heading3" | "Normal" | "Quote" | "Caption" | "ListParagraph";
  fontFamily?: string; eastAsiaFontFamily?: string; fontSizePt?: number;
  bold?: boolean; italic?: boolean; color?: string;
  spaceBeforePt?: number; spaceAfterPt?: number; lineSpacing?: number; leftIndentPt?: number;
};
export type DocxStyleTokens = {
  version: 1;
  page: { widthPt: number; heightPt: number; marginTopPt: number; marginRightPt: number; marginBottomPt: number; marginLeftPt: number };
  title: TextStyleToken; subtitle: TextStyleToken;
  heading: Record<1 | 2 | 3, TextStyleToken>;
  paragraph: TextStyleToken; source: TextStyleToken;
  list: {
    bullet: { indentPt: number; glyph: string; text: TextStyleToken };
    ordered: { indentPt: number; format: "decimal" | "lowerLetter" | "upperRoman"; text: TextStyleToken };
  };
  callout: Record<"info" | "accent" | "warning", { barColor: string; fill?: string; title: TextStyleToken; text: TextStyleToken }>;
  table: { caption: TextStyleToken; header: { fill: string; text: TextStyleToken }; body: { text: TextStyleToken };
    zebraFill?: string; borderColor: string; borderWidthPt: number };
};

type Check = (x: unknown) => boolean;
function shape(value: unknown, required: Record<string, Check>, optional: Record<string, Check> = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return Object.keys(record).every(key => Object.hasOwn(required, key) || Object.hasOwn(optional, key)) &&
    Object.entries(required).every(([key, check]) => check(record[key])) &&
    Object.entries(optional).every(([key, check]) => record[key] === undefined || check(record[key]));
}
const strings = (max: number): Check => x => typeof x === "string" && x.length > 0 && x.length <= max;
const font = strings(128);
const format = strings(256);
const color: Check = x => typeof x === "string" && /^#[0-9a-f]{6}$/i.test(x);
const bool: Check = x => typeof x === "boolean";
const range = (min: number, max: number): Check => x => typeof x === "number" && x >= min && x <= max;
const rows: Check = x => Number.isSafeInteger(x) && range(0, 100)(x);
const oneOf = (...options: unknown[]): Check => x => options.includes(x);
const commonFont = { fontFamily: font, fontSizePt: range(1, 400), bold: bool, italic: bool, color };
const border: Check = x => shape(x, { style: oneOf("thin", "medium", "double"), color });
const cell: Check = x => shape(x, {}, {
  ...commonFont, fill: color, align: oneOf("left", "center", "right"),
  vertical: oneOf("top", "middle", "bottom"),
  border: value => shape(value, {}, { top: border, bottom: border, left: border, right: border }),
  numberFormat: format,
});
const text: Check = x => shape(x, {}, {
  ...commonFont, eastAsiaFontFamily: font,
  styleName: oneOf("Title", "Subtitle", "Heading1", "Heading2", "Heading3", "Normal", "Quote", "Caption", "ListParagraph"),
  spaceBeforePt: range(0, 1_440), spaceAfterPt: range(0, 1_440), lineSpacing: range(0, 1_440), leftIndentPt: range(0, 1_440),
});

export function isXlsxStyleTokens(x: unknown): x is XlsxStyleTokens {
  return shape(x, {
    version: oneOf(1),
    defaultFont: value => shape(value, { family: font, sizePt: range(1, 400) }),
    title: cell, subtitle: cell, kpiLabel: cell, kpiValue: cell, header: cell, body: cell,
    totals: cell, resultLabel: cell, resultValue: cell,
    numberFormats: value => shape(value, { number: format, currency: format, percent: format, date: format }),
    columnWidth: value => shape(value, {
      charToPx: range(0.1, 100), minPx: range(1, 4_096), maxPx: range(1, 4_096), defaultChars: range(1, 256),
    }),
    layout: value => shape(value, { titleRows: rows, subtitleRows: rows, kpiRows: rows, gapAfterTable: rows }),
    freezeHeader: bool,
  }, { zebraFill: color }) && (x as XlsxStyleTokens).columnWidth.minPx <= (x as XlsxStyleTokens).columnWidth.maxPx;
}

export function isDocxStyleTokens(x: unknown): x is DocxStyleTokens {
  const margin = range(0, 1_440);
  const callout: Check = value => shape(value, { barColor: color, title: text, text }, { fill: color });
  return shape(x, {
    version: oneOf(1),
    page: value => shape(value, { widthPt: range(1, 3_168), heightPt: range(1, 3_168),
      marginTopPt: margin, marginRightPt: margin, marginBottomPt: margin, marginLeftPt: margin }),
    title: text, subtitle: text, heading: value => shape(value, { 1: text, 2: text, 3: text }),
    paragraph: text, source: text,
    list: value => shape(value, {
      bullet: token => shape(token, { indentPt: margin, glyph: strings(16), text }),
      ordered: token => shape(token, { indentPt: margin, format: oneOf("decimal", "lowerLetter", "upperRoman"), text }),
    }),
    callout: value => shape(value, { info: callout, accent: callout, warning: callout }),
    table: value => shape(value, {
      caption: text, header: token => shape(token, { fill: color, text }), body: token => shape(token, { text }),
      borderColor: color, borderWidthPt: range(0, 30),
    }, { zebraFill: color }),
  });
}
