const object = (properties, required) => ({ type: "object", properties, required, additionalProperties: false });
const option = object({
  label: { type: "string", minLength: 1, maxLength: 200 },
  description: { type: "string", maxLength: 300 },
  recommended: { type: "boolean" },
}, ["label"]);
const item = object({
  question: { type: "string", minLength: 1, maxLength: 500 },
  options: { type: "array", minItems: 2, maxItems: 6, items: option },
  is_multi_select: { type: "boolean" },
}, ["question", "options"]);

export const askQuestionTool = {
  name: "ask_question",
  description: "Ask the user one or more structured multiple-choice questions to clarify requirements or align on decisions before acting. Put the recommended option first with recommended: true. Use only for genuine decisions that cannot be inferred from open documents or project files; avoid trivial yes/no questions.",
  parameters: object({ questions: { type: "array", minItems: 1, maxItems: 6, items: item } }, ["questions"]),
};

function checkFields(value, schema) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(key => !Object.hasOwn(schema.properties, key))) {
    throw new Error("Invalid ask_question object or unknown field.");
  }
  for (const [key, field] of Object.entries(schema.properties)) {
    const v = value[key];
    if (v === undefined && !schema.required.includes(key)) continue;
    if (field.type === "array" ? !Array.isArray(v) || v.length < field.minItems || v.length > field.maxItems :
        typeof v !== field.type || (field.type === "string" &&
          (v.includes("\0") || (field.minLength && !v.trim()) || [...v].length > field.maxLength))) {
      throw new Error(`Invalid ask_question field: ${key}.`);
    }
  }
}

export function questionGate(args) {
  checkFields(args, askQuestionTool.parameters);
  const items = args.questions.map((q, i) => {
    checkFields(q, item);
    const id = `q${i + 1}`;
    const options = q.options.map((raw, j) => {
      const value = typeof raw === "string" ? { label: raw } : raw;
      checkFields(value, option);
      return { ...value, id: `${id}-${j + 1}`, label: value.label.trim() };
    });
    if (new Set(options.map(o => o.label)).size !== options.length) throw new Error("Use distinct option labels.");
    return { id, text: q.question.trim(), options, multiSelect: q.is_multi_select ?? false, allowFreeform: true };
  });
  const single = items.length === 1 && !items[0].multiSelect;
  return { kind: "question", question: {
    text: items[0].text, options: single ? items[0].options : [], allowFreeform: true, items,
  } };
}

// Decode against the original gate, never against labels supplied by the client.
export function questionAnswers(items, { optionId, text }) {
  const single = items.length === 1 && !items[0].multiSelect;
  const rows = single ? [{ id: items[0].id, optionIds: optionId ? [optionId] : [], text }] : JSON.parse(text);
  if (!Array.isArray(rows) || rows.length !== items.length || (!single && optionId)) throw new Error("Invalid form.");
  return items.map((item, i) => {
    const { id, optionIds, text = "" } = rows[i];
    if (id !== item.id || !Array.isArray(optionIds) || typeof text !== "string" || text.includes("\0") ||
        text.length > 500 || (!item.allowFreeform && text.trim()) ||
        (!optionIds.length && !text.trim()) || (!item.multiSelect && optionIds.length + Number(Boolean(text.trim())) > 1)) {
      throw new Error("Expected an answer for each question.");
    }
    const selected = item.options.filter(o => optionIds.includes(o.id)).map(o => o.label);
    if (selected.length !== optionIds.length) throw new Error("Invalid option IDs.");
    return { question: item.text, selected, ...(text.trim() && { text: text.trim() }) };
  });
}
