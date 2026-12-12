const rows = 1_048_576;
const columns = 16_384;
const maxWriteCells = 10_000;
const maxFormatCells = 50_000;
const maxImageBytes = 4 * 1024 * 1024;

type Schema = {
  type?: "string" | "number" | "integer" | "boolean" | "null" | "array" | "object";
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: false;
  items?: Schema;
  anyOf?: Schema[];
  enum?: readonly string[];
  pattern?: string;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
};

const text = (maxLength = 32_767, minLength = 0): Schema => ({ type: "string", minLength, maxLength });
const integer = (minimum: number, maximum: number): Schema => ({ type: "integer", minimum, maximum });
const choice = (...values: string[]): Schema => ({ type: "string", enum: values });
const list = (items: Schema, maxItems: number, minItems = 0): Schema => ({ type: "array", items, minItems, maxItems });
const object = (required: Record<string, Schema>, optional: Record<string, Schema> = {}): Schema => ({
  type: "object", properties: { ...required, ...optional }, required: Object.keys(required), additionalProperties: false,
});
const bool: Schema = { type: "boolean" };
const color: Schema = { type: "string", pattern: "^#(?:[A-Fa-f0-9]{3}|[A-Fa-f0-9]{6})$" };
const row = integer(0, rows - 1);
const column = integer(0, columns - 1);
const sheetId = text(256, 1);
const sheetName: Schema = { ...text(31, 1), pattern: "^[^'\\\\/:?*\\[\\]\\x00-\\x1f](?:[^\\\\/:?*\\[\\]\\x00-\\x1f]*[^'\\\\/:?*\\[\\]\\x00-\\x1f])?$" };
const sheet = { sheet_id: sheetId, sheet_name: sheetName };
const cellRange = object({ start_row: row, start_column: column, row_count: integer(1, rows), column_count: integer(1, columns) });
const cellValue: Schema = { anyOf: [text(), { type: "number" }, bool, { type: "null" }] };
const writeMatrix = { start_row: row, start_column: column, values: list(list(cellValue, maxWriteCells, 1), maxWriteCells, 1) };
const writeOptions = { ...sheet, replace_formulas: bool, convert_identifiers: bool };
const imageSource = {
  file_id: { ...text(192, 1), pattern: "^[A-Za-z0-9_-]+$" },
  data_base64: { ...text(Math.ceil(maxImageBytes / 3) * 4, 16), pattern: "^[A-Za-z0-9+/]+={0,2}$" },
  mime: choice("image/png", "image/jpeg", "image/gif"),
};
const chartTypes = choice(
  "pie", "doughnut", "chinaMap", "funnel", "sunburst", "gauge", "gantt", "abstract",
  "columnClustered", "columnStacked", "columnStacked100", "barClustered", "barStacked", "barStacked100",
  "line", "lineStacked", "lineStacked100", "lineMarkers", "lineMarkersStacked", "lineMarkersStacked100",
  "area", "areaStacked", "areaStacked100", "stockOHLC", "xyScatter", "bubble", "histogram", "waterfall", "combination",
);
export const sheetBorderStyles = ["none", "thin", "medium", "dashed", "dotted", "thick", "double"] as const;
const border = object({}, { color, line_style: choice(...sheetBorderStyles) });
const styles = object({}, {
  background: color, color, bold: bool, italic: bool, underline: bool, strike: bool,
  font_family: text(128, 1), font_size: integer(1, 409), align: choice("left", "center", "right", "justify"),
  vertical: choice("top", "middle", "bottom"), wrap: choice("text-wrap", "text-no-wrap", "text-linebreak-overflow", "text-clip"),
  number_format: choice("auto", "text", "number", "percent", "currency", "accounting", "date", "time", "fraction", "scientific", "special"),
  precision: integer(0, 30), border, border_top: border, border_right: border, border_bottom: border, border_left: border,
});
const catalogColumns = {
  status: column, issues: column, cleanup: column, handle: column, sku: column, title: column, price: column,
};
const catalogRow = object({
  rowIndex: row, status: text(256),
  findings: list(object({ severity: text(32, 1), message: text(512) }), 16),
  cleanupActions: list(object({ safety: text(32, 1), before: text(256), after: text(256), message: text(512) }), 16),
  values: object({ handle: text(), sku: text(), title: text(), price: text() }),
});

type Definition = { access: "read" | "edit" | "save"; description: string; parameters: Schema };
const definitions = {
  "workbook.snapshot": {
    access: "read", description: "Read visible worksheets or a specific sheet ID. Returns displayed values and worksheet IDs.",
    parameters: object({}, { sheet_id: sheetId, max_rows: integer(1, 1_000), max_columns: integer(1, 256) }),
  },
  "workbook.read_selection": {
    access: "read", description: "Read the selected cells in the active worksheet.",
    parameters: object({}),
  },
  "workbook.write_cells": {
    access: "edit", description: "Write typed cell values (number, boolean, literal string, or null to clear) to one worksheet. Use zero-based indices. Set replace_formulas only after the user explicitly agrees to replace formulas with fixed values.",
    parameters: object(writeMatrix, writeOptions),
  },
  "workbook.review_write": {
    access: "read", description: "Inspect the target cells before presenting a write for approval.",
    parameters: object({ ...writeMatrix, review_id: text(512, 1) }, writeOptions),
  },
  "workbook.format_cells": {
    access: "edit", description: "Apply styles to one or more ranges on one worksheet without replacing their values or formulas.",
    parameters: object({ style: styles }, { ...sheet, ranges: list(cellRange, 64, 1), range: cellRange }),
  },
  "workbook.stage_media": {
    access: "edit", description: "Insert supplied image bytes or a granted image file ID into a named worksheet and optionally mark its row complete.",
    parameters: object({ row, column }, { ...sheet, ...imageSource, status_column: integer(-1, columns - 1) }),
  },
  "workbook.add_chart": {
    access: "edit", description: "Create a chart with the specified type from a worksheet range containing headers.",
    parameters: object({ range: cellRange, chart_type: chartTypes }, {
      ...sheet, title: text(256), legend_visible: bool, width: integer(80, 2_000), height: integer(80, 2_000),
      orientation: choice("auto", "horizontal", "vertical"), first_as: choice("auto", "seriesLabel", "categoryLabel", "none"),
    }),
  },
  "workbook.save": {
    access: "save", description: "Save the open workbook using its existing disk-save policy.",
    parameters: object({}),
  },
  "workbook.catalog_cleanup.apply": {
    access: "edit", description: "Write a catalog cleanup batch to its designated worksheet and result columns.",
    parameters: object({ batch: object({
      sheetId, headerRowIndex: row, existingColumnCount: integer(0, columns - 7),
      resultColumns: object(catalogColumns), rows: list(catalogRow, 1_000),
    }, { sheetName }) }),
  },
  "workbook.insert_image": {
    access: "edit", description: "Insert supplied image bytes or a granted image file ID in the batch's image column.",
    parameters: object({
      batch: object({ sheetId, outputColumn: column }, { sheetName, statusColumn: integer(-1, columns - 1) }),
      row_index: row,
    }, imageSource),
  },
  "workbook.set_status": {
    access: "edit", description: "Update the given row in the batch's status column and verify its displayed value.",
    parameters: object({
      batch: object({ sheetId, statusColumn: column }, { sheetName }), row_index: row, status: text(256, 1),
    }),
  },
  "workbook.write_managed_sheet": {
    access: "edit", description: "Replace a named managed worksheet. Preserve specified columns by matching row keys.",
    parameters: object({
      sheet_name: sheetName, headers: list(text(256, 1), 256, 1),
      rows: list(list(text(), 256), maxWriteCells),
    }, { key_column: text(256, 1), preserve_columns: list(text(256, 1), 256) }),
  },
} as const satisfies Record<`workbook.${string}`, Definition>;

export type WorkbookToolName = keyof typeof definitions;
export type WorkbookTool = { tool: WorkbookToolName; args: Record<string, unknown> };

export const workbookToolDefinitions = (Object.keys(definitions) as WorkbookToolName[]).filter(tool => tool !== "workbook.review_write").map(tool => ({
  tool, access: definitions[tool].access,
  definition: { name: tool.replaceAll(".", "_"), description: definitions[tool].description, parameters: definitions[tool].parameters },
}));

export function workbookToolAccess(tool: unknown): Definition["access"] | undefined {
  return typeof tool === "string" && Object.hasOwn(definitions, tool) ? definitions[tool as WorkbookToolName].access : undefined;
}

function matches(schema: Schema, value: unknown): boolean {
  if (schema.anyOf) return schema.anyOf.some(option => matches(option, value));
  switch (schema.type) {
    case "object": {
      if (!value || typeof value !== "object" || ![null, Object.prototype].includes(Object.getPrototypeOf(value))) return false;
      if (!schema.required?.every(key => Object.hasOwn(value, key))) return false;
      return Reflect.ownKeys(value).every(key => {
        if (typeof key !== "string" || !schema.properties || !Object.hasOwn(schema.properties, key)) return false;
        const field = Object.getOwnPropertyDescriptor(value, key);
        return Boolean(field?.enumerable && "value" in field && matches(schema.properties[key], field.value));
      });
    }
    case "array": {
      if (!Array.isArray(value) || value.length < (schema.minItems ?? 0) ||
          value.length > (schema.maxItems ?? Infinity) || Reflect.ownKeys(value).length !== value.length + 1 || !schema.items) return false;
      for (let index = 0; index < value.length; index++) {
        const item = Object.getOwnPropertyDescriptor(value, index);
        if (!item?.enumerable || !("value" in item) || !matches(schema.items, item.value)) return false;
      }
      return true;
    }
    case "string":
      return typeof value === "string" && value.length >= (schema.minLength ?? 0) && value.length <= (schema.maxLength ?? Infinity) &&
        (!schema.enum || schema.enum.includes(value)) && (!schema.pattern || new RegExp(schema.pattern).test(value));
    case "integer":
    case "number":
      return typeof value === "number" && Number.isFinite(value) && (schema.type !== "integer" || Number.isInteger(value)) &&
        value >= (schema.minimum ?? -Infinity) && value <= (schema.maximum ?? Infinity);
    case "boolean": return typeof value === "boolean";
    case "null": return value === null;
    default: return false;
  }
}

type Range = { start_row: number; start_column: number; row_count: number; column_count: number };
const withinSheet = (range: Range) => range.start_row + range.row_count <= rows && range.start_column + range.column_count <= columns;
const distinct = (values: unknown[]) => new Set(values).size === values.length;

export function parseWorkbookTool(name: unknown, input: unknown): WorkbookTool | undefined {
  if (!workbookToolAccess(name)) return;
  const tool = name as WorkbookToolName;
  const parameters = tool === "workbook.write_cells" ? object(writeMatrix, { ...writeOptions, review_id: text(512, 1) }) : definitions[tool].parameters;
  if (!matches(parameters, input)) return;
  const args = input as Record<string, unknown>;

  if (["workbook.write_cells", "workbook.review_write", "workbook.format_cells", "workbook.stage_media", "workbook.add_chart"].includes(tool)) {
    if (Boolean(args.sheet_id) === Boolean(args.sheet_name) || (typeof args.sheet_name === "string" && !args.sheet_name.trim())) return;
  }
  if (tool === "workbook.write_cells" || tool === "workbook.review_write") {
    const values = args.values as unknown[][];
    if (values.length * values[0].length > maxWriteCells || values.some(line => line.length !== values[0].length) ||
        !withinSheet({ start_row: args.start_row as number, start_column: args.start_column as number,
          row_count: values.length, column_count: values[0].length })) return;
  }
  if (tool === "workbook.format_cells") {
    if (Boolean(args.ranges) === Boolean(args.range) || !Object.keys(args.style as object).length) return;
    const ranges = (args.ranges ?? [args.range]) as Range[];
    if (ranges.some(range => !withinSheet(range)) || ranges.reduce((sum, range) => sum + range.row_count * range.column_count, 0) > maxFormatCells) return;
  }
  if (tool === "workbook.add_chart") {
    const range = args.range as Range;
    if (range.row_count < 2 || range.column_count < 2 || !withinSheet(range)) return;
  }
  if (tool === "workbook.stage_media" || tool === "workbook.insert_image") {
    if (Boolean(args.file_id) === Boolean(args.data_base64)) return;
    if (typeof args.data_base64 === "string") {
      const data = args.data_base64;
      const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
      if (!args.mime || data.length % 4 || /\s/.test(data) || data.length / 4 * 3 - padding > maxImageBytes) return;
    } else if (args.mime) return;
    const batch = args.batch as { outputColumn?: number; statusColumn?: number } | undefined;
    if (tool === "workbook.stage_media" && args.column === args.status_column ||
        batch?.statusColumn !== undefined && batch.statusColumn === batch.outputColumn) return;
  }
  if (tool === "workbook.catalog_cleanup.apply") {
    const batch = args.batch as { existingColumnCount: number; resultColumns: Record<string, number>;
      headerRowIndex: number; rows: { rowIndex: number }[] };
    const targetColumns = Object.values(batch.resultColumns);
    const targetRows = [batch.headerRowIndex, ...batch.rows.map(item => item.rowIndex)];
    if (!distinct(targetColumns) || !distinct(targetRows) || targetColumns.some(index => index < batch.existingColumnCount)) return;
  }
  if (tool === "workbook.write_managed_sheet") {
    const headers = args.headers as string[];
    const inputRows = args.rows as string[][];
    const preserve = args.preserve_columns as string[] | undefined;
    if (!(args.sheet_name as string).trim() || !distinct(headers) || headers.some(header => !header.trim()) ||
        (inputRows.length + 1) * headers.length > maxWriteCells || inputRows.some(line => line.length > headers.length) ||
        (args.key_column !== undefined && !headers.includes(args.key_column as string)) ||
        (preserve?.length && (!args.key_column || !distinct(preserve) || preserve.some(header => header === args.key_column || !headers.includes(header))))) return;
  }
  return { tool, args };
}
