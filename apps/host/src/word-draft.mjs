import { projectUiTask } from "../../../packages/harness-core/src/projection.ts";

const invalid = message => Object.assign(new Error(message), { status: 400 });
const conflict = message => Object.assign(new Error(message), { status: 409 });

export const paragraphTool = {
  name: "write_draft_paragraph",
  description: "Add or revise a paragraph of the current Word draft. Use its stable ID on revision. " +
    "For removal set remove=true. User-edited paragraphs become proposals for the user. Continue the other paragraphs.",
  parameters: { type: "object", properties: {
    title: { type: "string" }, id: { type: "string" }, section: { type: "string" }, text: { type: "string" },
    source: { type: "string", description: "The source URL or attribution supporting this paragraph, when relevant." },
    evidence: { type: "string", description: "For source-dependent requests, quote a short supporting passage verbatim from the user's source or a successful source lookup." },
    remove: { type: "boolean" },
  }, required: ["title", "id"], additionalProperties: false },
};

export function checkDraftSource(args, input, messages) {
  if (args.remove === true) return;
  const body = args.text?.trim();
  if (!body || [args.title?.trim(), args.section?.trim()].includes(body) ||
      /^(?:#{1,6}\s+[^\n]+|TBD|TODO|待补充|待填写|待核实)[.。…]*$/i.test(body)) {
    return "This is a heading or placeholder. Supply a substantive paragraph before opening the draft.";
  }
  if (!/(?:最新|最新版本|官方公告|有出处|核实|cite sources|verify the source|latest|official (?:source|update))/i.test(input.text)) return;
  const quote = args.evidence?.trim();
  if (!args.source?.trim() || !quote || quote.length < 4 || quote.length > 1200) {
    return "Supply the source and a short verbatim supporting passage, or ask the user for the source.";
  }
  const supported = messages.some(message => {
    if (message.role === "user") return message.content.includes(quote);
    if (message.role !== "tool") return false;
    let content = message.content;
    try {
      const output = JSON.parse(content);
      if (typeof output?.stdout === "string") {
        if (output.code !== 0 || output.interrupted || /SSLCertVerificationError|CERTIFICATE_VERIFY_FAILED/.test(output.stdout + output.stderr)) return false;
        content = output.stdout;
      }
    } catch { /* Plain text source receipts are also supported. */ }
    return content.includes(quote);
  });
  if (!supported) return "The quoted passage was not found in the supplied or retrieved source. Check the source before adding this paragraph.";
}

function field(value, max, optional = false) {
  if ((value === undefined || value === "") && optional) return "";
  if (typeof value !== "string" || !value.trim() || value.length > max || value.includes("\0")) {
    throw invalid("Invalid Word draft paragraph.");
  }
  return value.trim();
}

export function draftTask(store, sessionId, turnId) {
  const events = store.read(sessionId);
  const task = projectUiTask(events);
  if (task.id !== turnId) throw conflict("This draft is no longer the active turn.");
  return { task, revision: events.length };
}

export function changeParagraph(store, sessionId, turnId, args, actor) {
  const { task, revision } = draftTask(store, sessionId, turnId);
  if (task.finishedAt !== undefined || task.artifact) throw conflict("This draft has already closed.");
  const draft = task.wordDraft;
  const id = field(args.id, 80);
  if (!/^[\w-]+$/.test(id)) throw invalid("Invalid paragraph ID.");
  const current = draft?.paragraphs.find(p => p.id === id);
  const title = actor === "agent" ? field(args.title, 240) : draft?.title;
  let paragraph;
  if (actor === "agent") {
    const next = args.remove === true ? null : {
      section: field(args.section, 240, true), text: field(args.text, 12_000),
      ...(args.source && { source: field(args.source, 1500) }),
    };
    if (!current && !next) throw invalid("Unknown paragraph to remove.");
    if (!current && (draft?.paragraphs.length ?? 0) >= 400) throw invalid("The draft has reached its paragraph limit.");
    if (current?.edited) {
      if (next?.text === current.text && next.section === current.section && next.source === current.source) return "Unchanged";
      paragraph = { ...current, proposal: next };
    } else paragraph = next && { ...next, id, edited: false };
  } else {
    if (!current || args.revision !== current.revision) throw conflict("The paragraph changed. Review its current text.");
    if (actor === "edit") paragraph = { ...current, text: field(args.text, 12_000), edited: true };
    else {
      const { proposal, ...original } = current;
      if (proposal === undefined) throw conflict("The paragraph has no pending proposal.");
      paragraph = actor === "keep" ? original : proposal && { ...proposal, id, edited: true };
    }
  }
  store.append(sessionId, { type: "draft.paragraph", payload: { turnId, title, id,
    paragraph: paragraph && { ...paragraph, revision: revision + 1 } } }, revision);
  return paragraph?.proposal !== undefined ? "User decision pending; continue the other paragraphs." : "Saved";
}

export function wordPayload(draft) {
  if (!draft) throw invalid("No Word draft to render.");
  const sections = [];
  for (const { section, text, source } of draft.paragraphs) {
    if (!sections.length || sections.at(-1).heading !== section) sections.push({ heading: section, level: 1, paragraphs: [] });
    sections.at(-1).paragraphs.push(source ? `${text}\n${source}` : text);
  }
  return { title: draft.title, sections };
}
