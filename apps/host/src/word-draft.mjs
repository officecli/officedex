import { projectUiTask } from "../../../packages/harness-core/src/projection.ts";
import { setTimeout as delay } from "node:timers/promises";

const invalid = message => Object.assign(new Error(message), { status: 400 });
const conflict = message => Object.assign(new Error(message), { status: 409 });

// One lease per paragraph. Expiry also releases a turn after a renderer crash.
export function createWordEditors() {
  const edits = new Map();
  const key = (session, turn, id) => JSON.stringify([session, turn, id]);
  function release(k) {
    clearTimeout(edits.get(k)?.timer);
    edits.delete(k);
  }
  return {
    hold(session, turn, id, token) {
      if (typeof token !== "string" || !/^[\w-]{1,80}$/.test(token)) throw invalid("Invalid edit token.");
      const k = key(session, turn, id);
      const edit = edits.get(k);
      if (edit && edit.token !== token) throw conflict("This paragraph is already being edited.");
      release(k);
      edits.set(k, { session, turn, token, timer: setTimeout(() => release(k), 120_000).unref() });
    },
    release(session, turn, id, token) {
      const k = key(session, turn, id);
      if (edits.get(k)?.token === token) release(k);
    },
    owner(session, turn, id) { return edits.get(key(session, turn, id))?.token; },
    pending(session, turn) { return [...edits.values()].some(e => e.session === session && e.turn === turn); },
    async wait(session, turn, signal) {
      while (this.pending(session, turn)) await delay(100, undefined, { signal });
    },
  };
}

export const paragraphTool = {
  name: "write_draft_paragraph",
  description: "Add or revise a paragraph of the current Word draft. Use its stable ID on revision. " +
    "For removal set remove=true. User-edited paragraphs become proposals for the user. Continue the other paragraphs.",
  parameters: { type: "object", properties: {
    title: { type: "string", description: "The title of the whole document. Use the user's requested title when provided." },
    id: { type: "string" }, section: { type: "string", description: "The heading of this paragraph's section." }, text: { type: "string" },
    source: { type: "string", description: "The source URL or attribution supporting this paragraph, when relevant." },
    evidence: { type: "string", description: "For source-dependent requests, quote a short supporting passage verbatim from the user's source or a successful source lookup." },
    unverified: { type: "boolean", description: "Set to true ONLY after web source lookups were attempted and all external sources were unavailable/empty, to draft a clearly disclaimed best-effort paragraph from general knowledge without inventing external URLs or citations." },
    remove: { type: "boolean" },
  }, required: ["title", "id"], additionalProperties: false },
};

const certError = /SSLCertVerificationError|CERTIFICATE_VERIFY_FAILED/;
const disclaimer = /(?:未(?:能)?(?:实时)?核实|未联网|无法获取(?:最新|实时|外部)|知识截止|截至目前无法验证|仅供参考|unverified|could not be verified|live sources? (?:were )?unavailable|knowledge cutoff|not independently verified|without live verification)/i;
const sourceLookupToolNames = new Set(["web_search", "web_fetch", "script_run_with_network", "research_subagent"]);
const draftReceiptText = /^(?:Saved|Unchanged|Paragraph not saved\.|User decision pending;)/;

function normalizeForMatch(text) {
  return text
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function inspectLookupState(messages) {
  const current = messages.slice(messages.findLastIndex(message => message.role === "user") + 1);
  const names = new Map(current.flatMap(message => (message.role === "assistant" ? message.calls ?? [] : [])
    .map(call => [call.callId, call.name])));
  let attemptedLookup = false;
  let hasCertError = false;
  let hasUsableSource = false;
  for (const message of current) {
    if (message.role !== "tool") continue;
    const name = message.name ?? names.get(message.callId);
    if (name && !sourceLookupToolNames.has(name)) continue;
    let output;
    try {
      output = JSON.parse(message.content);
    } catch {
      const trimmed = message.content.trim();
      if (!message.failed && trimmed && !draftReceiptText.test(trimmed)) hasUsableSource = true;
      continue;
    }
    const isSearch = Array.isArray(output?.results) || (typeof output?.query === "string" && output.unavailable === true);
    const isFetch = typeof output?.url === "string" && (typeof output.text === "string" || output.unavailable === true);
    const isScript = typeof output?.stdout === "string" && Object.hasOwn(output, "code");
    const isResearch = name === "research_subagent" && typeof output?.summary === "string";
    if ((isSearch && (!name || name === "web_search")) || (isFetch && (!name || name === "web_fetch")) ||
        (isScript && (!name || name === "script_run_with_network")) || isResearch) attemptedLookup = true;
    const failedCert = (isScript && certError.test(`${output.stdout} ${output.stderr ?? ""}`)) ||
      (isFetch && certError.test(output.error ?? ""));
    if (failedCert) hasCertError = true;
    if (message.failed || output?.unavailable || failedCert) continue;
    if ((isSearch && output.results?.length > 0) || (isFetch && output.text?.trim()) ||
        (isScript && output.code === 0 && !output.interrupted && output.stdout.trim()) ||
        (isResearch && output.summary.trim())) hasUsableSource = true;
  }
  return { attemptedLookup, hasCertError, hasUsableSource };
}

export function checkDraftSource(args, input, messages) {
  if (args.remove === true) return;
  const body = args.text?.trim();
  if (!body || [args.title?.trim(), args.section?.trim()].includes(body) ||
      /^(?:#{1,6}\s+[^\n]+|TBD|TODO|待补充|待填写|待核实)[.。…]*$/i.test(body)) {
    return "This is a heading or placeholder. Supply a substantive paragraph before opening the draft.";
  }
  if (args.unverified === true) {
    const { attemptedLookup, hasCertError, hasUsableSource } = inspectLookupState(messages);
    if (!attemptedLookup) return "Attempt a web source lookup before drafting an unverified fallback paragraph.";
    if (hasCertError) return "External source verification failed due to a certificate error. Report the issue or ask the user for the source.";
    if (hasUsableSource) return "Verified sources were retrieved in this turn. Cite the retrieved source with a verbatim supporting passage instead of marking the paragraph unverified.";
    if ([args.source, args.evidence, args.text].some(value => /https?:\/\//i.test(value ?? ""))) {
      return "Do not cite unverified URLs in an unverified fallback paragraph. Omit external URLs and clearly note that live sources were unavailable.";
    }
    if (!disclaimer.test(body) && !disclaimer.test(args.source ?? "")) {
      return "Include a clear note in the paragraph or source field stating that live external sources were unavailable and the content is unverified.";
    }
    return;
  }
  if (!/(?:最新|最新版本|官方公告|有出处|核实|cite sources|verify the source|latest|official (?:source|update))/i.test(input.text)) return;
  const quote = args.evidence?.trim();
  const normalizedQuote = normalizeForMatch(quote ?? "");
  if (!args.source?.trim() || !quote || normalizedQuote.length < 4 || quote.length < 4 || quote.length > 1200) {
    return "Supply the source and a short verbatim supporting passage, or ask the user for the source.";
  }
  const supported = messages.some(message => {
    if (message.role === "user") return normalizeForMatch(message.content).includes(normalizedQuote);
    if (message.role !== "tool") return false;
    let content = message.content;
    try {
      const output = JSON.parse(content);
      if (output?.unavailable === true) return false;
      if (typeof output?.stdout === "string") {
        if (output.code !== 0 || output.interrupted || certError.test(`${output.stdout} ${output.stderr ?? ""}`)) return false;
        content = output.stdout;
      } else if (typeof output?.text === "string" || Array.isArray(output?.results)) {
        const parts = [];
        if (typeof output.title === "string") parts.push(output.title);
        if (typeof output.text === "string") parts.push(output.text);
        if (typeof output.answer === "string") parts.push(output.answer);
        if (typeof output.summary === "string") parts.push(output.summary);
        if (Array.isArray(output.results)) {
          for (const item of output.results) {
            if (!item || typeof item !== "object") continue;
            for (const key of ["title", "snippet", "content", "text", "url"]) {
              if (typeof item[key] === "string") parts.push(item[key]);
            }
          }
        }
        content = parts.join("\n");
      }
    } catch { /* Plain text source receipts are also supported. */ }
    return normalizeForMatch(content).includes(normalizedQuote);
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

export function changeParagraph(store, sessionId, turnId, args, actor, editors) {
  const { task, revision } = draftTask(store, sessionId, turnId);
  if (task.finishedAt !== undefined || task.artifact) throw conflict("This draft has already closed.");
  const draft = task.wordDraft;
  const id = field(args.id, 80);
  if (!/^[\w-]+$/.test(id)) throw invalid("Invalid paragraph ID.");
  const current = draft?.paragraphs.find(p => p.id === id);
  const owner = editors?.owner(sessionId, turnId, id);
  let title = draft?.title;
  let paragraph;
  if (actor === "agent") {
    const suppliedTitle = field(args.title, 240);
    const next = args.remove === true ? null : {
      section: field(args.section, 240, true), text: field(args.text, 12_000),
      ...(args.source && { source: field(args.source, 1500) }),
    };
    // A later paragraph may correct the document title, but not by echoing its section heading.
    if (next && (!draft || suppliedTitle !== next.section)) title = suppliedTitle;
    if (!current && !next) throw invalid("Unknown paragraph to remove.");
    if (!current && (draft?.paragraphs.length ?? 0) >= 400) throw invalid("The draft has reached its paragraph limit.");
    if (current && (current.edited || owner)) {
      if (next?.text === current.text && next.section === current.section && next.source === current.source) return "Unchanged";
      paragraph = { ...current, proposal: next };
    } else paragraph = next && { ...next, id, edited: false };
  } else {
    if ((owner && owner !== args.token) || !current || (args.revision !== current.revision && !(owner && actor === "edit"))) {
      throw conflict("The paragraph changed. Review its current text.");
    }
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
