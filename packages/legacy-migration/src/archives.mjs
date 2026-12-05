import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, mkdtemp, open, readdir, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, normalize, resolve, win32 } from "node:path";

const journalName = "session.v1.jsonl";
const defaultFolderId = "folder:default";
const documentTypes = new Set(["docx", "xlsx", "pptx", "report", "img", "gif"]);
const archiveTables = ["conversations", "tasks", "task_events", "task_answers", "artifacts", "task_credit_records"];
const outcomes = new Map([
  ["completed", "completed"], ["failed", "failed"], ["cancelled", "stopped"],
  ["canceled", "stopped"], ["stopped", "stopped"], ["rejected", "rejected"],
]);

const text = value => typeof value === "string" && value.trim() ? value : undefined;
const digest = value => createHash("sha256").update(value).digest("hex");
const portableId = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value) &&
  !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(value);
const conversationId = value => portableId(value) && value.toLowerCase() !== "workspace-artifacts";
const object = value => value && typeof value === "object" && !Array.isArray(value) ? value : {};
const at = value => (typeof value === "string" ? Date.parse(value) : Number.isSafeInteger(value) ? value : NaN);
const time = (...values) => values.map(at).find(Number.isSafeInteger) ?? 0;
const order = (left, right) => left < right ? -1 : left > right ? 1 : 0;
const taskTime = task => time(task.created_at, task.updated_at);

function grouped(rows, key) {
  const groups = new Map();
  for (const row of rows) {
    const id = text(row[key]);
    if (!id) continue;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(row);
  }
  return groups;
}

function parsed(row) {
  try { return { ...row, data: object(JSON.parse(row.payload_json)) }; }
  catch { return { ...row, malformed: true, data: {} }; }
}

function filePath(data) {
  return text(data.file_path) ?? text(data.filePath) ?? text(data.output_file) ?? text(data.outputFile);
}

function questionText(data) {
  const questions = Array.isArray(data.questions) ? data.questions : [];
  return [text(data.question), ...questions.map(item => text(item?.question))].filter(Boolean).join("\n");
}

function unwrappedPrompt(prompt) {
  return prompt?.split("\n\n[Earlier in this conversation \u2014 for context only; do not redo these requests]")[0]
    .split("\n\nThis is one item of a batch.")[0];
}

function artifactPayload(data, documents, recent) {
  const path = filePath(data);
  if (!path) return;
  const key = normalize(path);
  const fileId = documents.get(key) ?? (recent.has(key) ? `legacy-file:${digest(key)}` : undefined) ??
    text(data.file_id) ?? text(data.fileID) ?? `legacy-file:${digest(key)}`;
  return { fileId, path, name: text(data.file_name) ?? text(data.fileName) ?? (win32.basename(path) || path) };
}

function appendTask(append, task, turnId, indexes) {
  const events = (indexes.events.get(task.id) ?? []).map(parsed)
    .sort((a, b) => time(a.created_at) - time(b.created_at));
  const start = events.find(event => event.type === "task.started");
  const input = events.find(event => event.type === "task.user_input" && text(event.data.prompt));
  const messageId = `legacy-message-${digest(task.id)}`;
  const prompt = unwrappedPrompt(text(input?.data.prompt));
  const kind = [task.document_type, start?.data.document_type, input?.data.document_type].find(value => documentTypes.has(value));
  const begin = time(task.created_at, start?.created_at, input?.created_at, task.updated_at);
  const add = (type, payload, date) => append(type, { turnId, ...payload }, date);
  if (prompt) append("user.message", { messageId, text: prompt }, time(input.created_at, begin));
  const baseTaskId = indexes.turnIds.get(task.parent_task_id);
  add("turn.start", { messageId, documentType: kind, baseTaskId }, begin);

  const answers = indexes.answers.get(task.id) ?? [];
  const artifacts = indexes.artifacts.get(task.id) ?? [];
  const artifactPaths = new Set(artifacts.map(filePath));
  const entries = [
    ...events.map(event => ({ date: time(event.created_at, begin), event })),
    ...answers.map(answer => ({ date: time(answer.updated_at, begin), answer })),
    ...artifacts.map(artifact => ({ date: time(artifact.synced_at, begin), artifact })),
  ].sort((left, right) => left.date - right.date);
  let currentStep;
  let terminal;
  let sequence = 0;
  for (const { date, event, answer, artifact } of entries) {
    if (answer) {
      const response = text(answer.answer) ?? text(answer.option_id);
      if (response) add("turn.intervene", { text: response }, date);
      continue;
    }
    if (artifact) {
      const payload = artifactPayload(artifact, indexes.documents, indexes.recent);
      if (payload) add("artifact.changed", payload, date);
      continue;
    }
    if (!event) continue;
    const data = event.data;
    if (event.malformed) {
      const detail = typeof event.payload_json === "string" ? event.payload_json.slice(0, 512) : "";
      add("assistant.message", { text: `Unreadable legacy event (${event.type}): ${detail}` }, date);
    } else if (event.type === "task.progress") {
      const label = text(data.stage) ?? text(data.message);
      if (!label || currentStep?.label === label) continue;
      if (currentStep) add("step.end", { stepId: currentStep.stepId }, date);
      currentStep = { stepId: `legacy-step-${++sequence}`, label };
      add("step.start", currentStep, date);
    } else if (event.type === "task.question" || event.type === "task.plan") {
      const message = event.type === "task.question" ? questionText(data) : text(data.markdown) ?? text(data.plan_markdown);
      if (message) add("assistant.message", { text: message }, date);
    } else if (event.type === "task.answers" && !answers.length && Array.isArray(data.answers)) {
      for (const item of data.answers) {
        const response = text(item?.answer) ?? text(item?.option_id) ?? text(item?.optionId);
        if (response) add("turn.intervene", { text: response }, date);
      }
    }
    const outcome = event.type.startsWith("task.") && outcomes.get(event.type.slice(5));
    if (outcome) terminal = { outcome, date, error: text(data.message) ?? text(data.error) };
    if (event.type === "task.output" || event.type === "task.completed") {
      const result = artifactPayload(object(data.result ?? data), indexes.documents, indexes.recent);
      if (result && !artifactPaths.has(result.path)) add("artifact.changed", result, date);
    }
  }
  const outcome = outcomes.get(task.status) ?? terminal?.outcome ?? "stopped";
  const end = Math.max(begin, time(task.updated_at, terminal?.date, begin), entries.at(-1)?.date ?? begin);
  if (currentStep && outcome === "completed") add("step.end", { stepId: currentStep.stepId }, end);
  add("turn.end", { outcome, error: outcome === "failed" && terminal?.outcome === "failed" ? terminal.error : undefined }, end);
}

async function entry(path) {
  return lstat(path).catch(error => { if (error.code !== "ENOENT") throw error; });
}

async function directory(path) {
  await mkdir(path, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
  if (!(await entry(path))?.isDirectory()) throw new Error("Invalid legacy archive directory");
}

async function syncDirectory(path) {
  if (process.platform === "win32") return;
  const handle = await open(path, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

async function readOwn(path) {
  if (!(await entry(path))?.isFile()) return;
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { return await handle.readFile("utf8"); } finally { await handle.close(); }
}

async function publish(stage, target, value) {
  await writeFile(stage, value, { flag: "wx", mode: 0o600, flush: true });
  try {
    // A hard link publishes a complete file and fails if another writer won.
    await link(stage, target);
    return true;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    return false;
  } finally { await rm(stage, { force: true }); }
}

function ownsJournal(bytes, id, legacyId) {
  try {
    const head = JSON.parse(bytes?.split("\n", 1)[0]);
    return head.type === "session.created" && head.seq === 1 && head.schemaVersion === 1 &&
      head.sessionId === id && head.payload.origin === "legacy-v1" && head.legacyConversationId === legacyId;
  } catch { return false; }
}

function archivedJson(value) {
  return JSON.stringify(value, function (key, item) {
    const original = this[key];
    if (typeof original === "bigint") return { sqliteType: "integer", decimal: String(original) };
    if (original instanceof Uint8Array) return { sqliteType: "blob", base64: Buffer.from(original).toString("base64") };
    return item;
  }) + "\n";
}

/** Import historical turns once. The separate archive keeps original rows out of live model context. */
export async function importArchives(userData, tables) {
  const raw = Object.fromEntries(archiveTables.map(name => [name, tables[name] ?? []]));
  if (!Object.values(raw).some(rows => rows.length)) return { conversations: [], tasks: [] };
  const groups = new Map();
  for (const row of raw.conversations) if (text(row.id)) groups.set(row.id, { row, tasks: [] });
  const tasks = new Map(raw.tasks.filter(row => text(row.id)).map(row => [row.id, row]));
  for (const row of [...raw.task_events, ...raw.task_answers, ...raw.artifacts, ...raw.task_credit_records]) {
    const id = text(row.task_id);
    if (id && !tasks.has(id)) tasks.set(id, { id });
  }
  for (const task of tasks.values()) {
    const id = text(task.conversation_id) ?? task.id;
    if (!groups.has(id)) groups.set(id, { tasks: [] });
    groups.get(id).tasks.push(task);
  }
  const workspaces = new Map((tables.workspaces ?? []).filter(row =>
    typeof row.id === "string" && /^[A-Za-z0-9_:-]{1,128}$/.test(row.id) && text(row.path) && isAbsolute(row.path))
    .map(row => [row.id, row.path]));
  const defaultFolder = [...workspaces].find(([, path]) => resolve(path) === resolve(userData, "workspace"))?.[0] ?? defaultFolderId;
  const indexes = {
    events: grouped(raw.task_events, "task_id"),
    answers: grouped(raw.task_answers, "task_id"),
    artifacts: grouped(raw.artifacts, "task_id"),
    documents: new Map((tables.documents ?? []).filter(row => text(row.file_path) && text(row.id))
      .map(row => [normalize(row.file_path), row.id])),
    recent: new Set((tables.recent_files ?? []).filter(row => text(row.file_path)).map(row => normalize(row.file_path))),
    turnIds: new Map([...tasks.keys()].map(id => [id, portableId(id) ? id : `legacy-turn-${digest(id)}`])),
  };
  const versioned = join(userData, "v2");
  const sessions = join(versioned, "sessions");
  await directory(userData);
  await directory(versioned);
  await directory(sessions);
  const scratch = await mkdtemp(join(versioned, ".legacy-archives-"));
  const stage = join(scratch, "archive");
  const routes = { conversations: [], tasks: [] };
  try {
    const existing = new Map((await readdir(sessions)).map(id => [id.toLowerCase(), id]));
    for (const [legacyId, group] of [...groups].sort(([a], [b]) => order(a, b))) {
      const { row, tasks: turns } = group;
      turns.sort((a, b) => taskTime(a) - taskTime(b) || order(a.id, b.id));
      const first = turns[0];
      const title = text(row?.title) ?? text(first?.topic) ?? legacyId;
      const workspace = text(row?.workspace_id) ?? text(first?.workspace_id);
      const folderId = workspaces.has(workspace) ? workspace : defaultFolder;
      const original = conversationId(legacyId) ? legacyId : `legacy-${digest(legacyId)}`;
      let candidate = original;
      for (let collision = 0;; collision++) {
        const id = existing.get(candidate.toLowerCase()) ?? candidate;
        const dir = join(sessions, id);
        const path = join(dir, journalName);
        const found = await entry(dir);
        let imported = false;
        if (found?.isDirectory()) {
          imported = ownsJournal(await readOwn(path), id, legacyId);
        }
        // An empty directory can be left by an interrupted publish. A
        // directory with any other state belongs to a different writer.
        if (!imported && (!found || (found.isDirectory() && !(await readdir(dir)).length))) {
          await directory(dir);
          const lines = [];
          const append = (type, payload, at) => lines.push(JSON.stringify({
            schemaVersion: 1, sessionId: id, seq: lines.length + 1, at, type, payload,
            ...(type === "session.created" && { legacyConversationId: legacyId }),
          }));
          append("session.created", { title, folderId, origin: "legacy-v1" },
            time(row?.created_at, first?.created_at, row?.updated_at));
          for (const turn of turns) appendTask(append, turn, indexes.turnIds.get(turn.id), indexes);
          imported = await publish(stage, path, lines.join("\n") + "\n") ||
            ownsJournal(await readOwn(path), id, legacyId);
          if (imported) {
            await syncDirectory(dir);
            await syncDirectory(sessions);
          }
        }
        if (imported) {
          existing.set(id.toLowerCase(), id);
          routes.conversations.push({ legacyId, sessionId: id });
          for (const turn of turns) routes.tasks.push({ legacyId: turn.id, sessionId: id, turnId: indexes.turnIds.get(turn.id) });
          break;
        }
        candidate = `legacy-${digest(JSON.stringify([legacyId, collision]))}`;
      }
    }
    const target = join(versioned, "legacy-v1-archive.json");
    const archive = archivedJson({ schemaVersion: 1, ...routes, tables: raw });
    if (!await publish(stage, target, archive) && await readOwn(target) !== archive) {
      throw new Error("Existing legacy archive does not match the imported rows");
    }
    await syncDirectory(versioned);
    return routes;
  } finally { await rm(scratch, { recursive: true, force: true }); }
}
