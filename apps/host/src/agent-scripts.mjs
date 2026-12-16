import { createHash } from "node:crypto";
import { approvedForSession, hasSessionGrant, turnApproval, withSessionOption } from "./turn-approval.mjs";
import { editPolicy } from "../../../packages/harness-core/src/edit-policy.ts";

const unavailable = "Script tools are unavailable for this project.";
const changed = "The script action or its project permissions changed. Request a new review.";
const rejectOption = "reject";
const normalTool = "script_run";
const fileTool = "script_run_with_file";
const networkTool = "script_run_with_network";
const scriptApprovalPrefix = "run-script-once-";
const scriptBinding = (folderId, snapshot) =>
  createHash("sha256").update(JSON.stringify([folderId, snapshot])).digest("hex");
const allowedArgs = new Map([
  [normalTool, ["runtime", "script"]],
  [fileTool, ["runtime", "script", "fileId", "access"]],
  [networkTool, ["runtime", "script", "purpose"]],
]);

function isPlainObject(value) {
  if (!value || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function recoverableArgError({ name, args }) {
  if (!allowedArgs.has(name)) return;
  if (!isPlainObject(args) || Object.keys(args).length === 0) {
    return `Invalid arguments for ${name}. Expected an object with runtime and script fields.`;
  }
  if (!Object.hasOwn(args, "runtime") || !["shell", "node", "python"].includes(args.runtime)) {
    return `Invalid runtime for ${name}. Expected one of: "shell", "node", "python".`;
  }
  const { script, purpose } = args;
  if (!Object.hasOwn(args, "script") || typeof script !== "string" || !script.trim() ||
      !script.isWellFormed() || script.includes("\0") || Buffer.byteLength(script) > 8192) {
    return `Invalid script for ${name}. Expected a non-empty string, at most 8192 UTF-8 bytes, with valid Unicode and no NUL characters.`;
  }
  if (name === networkTool && (typeof purpose !== "string" || !purpose.trim() || purpose.length > 240)) {
    return "Expected a non-empty purpose string (at most 240 characters) describing the network request.";
  }
}

export function isScriptReview({ kind, question }) {
  return kind === "sandbox_escalation" || (kind === "edit_review" &&
    question.options.some(option => option.id.startsWith(scriptApprovalPrefix)));
}

function sourceForReview(source) {
  return JSON.stringify(source).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, character =>
    `\\u{${character.codePointAt(0).toString(16)}}`);
}

export function createAgentScripts({ resolveFsGrant, resolveScriptFile, scriptToolDefinitions, createScriptTools }) {
  const base = scriptToolDefinitions.find(({ name }) => name === normalTool);
  const networkDefinition = {
    ...base, name: networkTool,
    description: "Request one reviewed execution with outbound network access for a project data operation. Prefer web_fetch for simple HTTP/JSON/text endpoints; if running Python, use only the standard library (e.g. urllib.request, not requests) or use Node 24 built-in fetch.",
    parameters: {
      ...base.parameters,
      properties: { ...base.parameters.properties, purpose: { type: "string", maxLength: 240,
        description: "Describe the user's task step and intended source in their language. Reuse the same description when retrying that step." } },
      required: [...(base.parameters.required ?? []), "purpose"],
    },
  };
  const scopedDefinition = resolveScriptFile && {
    name: fileTool, description: "Request access to one attached external project file for this script. " +
      "Use OFFICEDEX_INPUT_FILE (a shell variable, Node global, or Python global).",
    parameters: {
      ...base.parameters,
      properties: { ...base.parameters.properties, fileId: { type: "string", description: "The attached external file ID." },
        access: { type: "string", enum: ["read", "write"], description: "Defaults to read. Use write only to change the selected file." } },
      required: [...base.parameters.required, "fileId"],
    },
  };
  const attachmentIds = input => new Set((input?.attachments ?? []).map(({ fileId }) => fileId));
  function attachedFile(id, turn) {
    if (!resolveScriptFile || !attachmentIds(turn.input).has(id)) return;
    try {
      return resolveScriptFile(id, turn.folderId);
    } catch (error) {
      if ([400, 403, 404].includes(error.status) || ["ENOENT", "ENOTDIR"].includes(error.code)) return;
      throw error;
    }
  }

  function grantFor(folderId) {
    try {
      return resolveFsGrant(folderId);
    } catch (error) {
      if ([400, 403, 404].includes(error.status) || ["ENOENT", "ENOTDIR"].includes(error.code)) return;
      throw error;
    }
  }

  function canRun(input) {
    const { readOnly, copyOnly } = editPolicy(input?.text ?? "", "review");
    return !readOnly && !copyOnly;
  }

  function checkScope(call, turn, context) {
    context.signal.throwIfAborted();
    const grant = canRun(turn.input) && grantFor(turn.folderId);
    if (!grant) throw new Error(unavailable);
    let selected;
    let access;
    if (call.name === fileTool) {
      const { fileId, access: requestedAccess = "read" } = call.args ?? {};
      access = requestedAccess;
      if (!["read", "write"].includes(access)) throw new Error("Unknown file access.");
      selected = attachedFile(fileId, turn);
      if (!selected) throw new Error("Attach the external project file to this message.");
    }
    const allowed = allowedArgs.get(call.name);
    if (allowed && isPlainObject(call.args) && Object.keys(call.args).some(key => !allowed.includes(key))) {
      throw new Error("Invalid arguments for script_run.");
    }
    return { grant, selected, access };
  }

  async function prepare(call, turn, context, { grant, selected, access }) {
    let exception;
    let request = call;
    if (call.name === fileTool) {
      exception = access === "write" ? { writePaths: [selected.path] } : { readPaths: [selected.path] };
      request = { ...call, name: normalTool, args: { runtime: call.args.runtime, script: call.args.script } };
    } else if (call.name === networkTool) {
      exception = { network: true };
      request = { ...call, name: normalTool, args: { runtime: call.args.runtime, script: call.args.script } };
    }
    const snapshot = JSON.stringify(grant);
    function validateGrant() {
      context.signal.throwIfAborted();
      if (JSON.stringify(grantFor(turn.folderId)) !== snapshot ||
          (selected && attachedFile(selected.id, turn)?.path !== selected.path)) throw new Error(changed);
    }
    validateGrant();
    const mode = turnApproval(turn.input);
    const fullAccess = mode === "full" && !turn.input.offlineContinuation;
    const tools = await createScriptTools({ grant, exception, inputFile: selected?.path, fullAccess });
    const action = await tools.prepare(request, { signal: context.signal });
    if (exception && !action.escalation && !fullAccess) throw new Error("Explicit approval is required for this script action.");
    validateGrant();
    const automatic = fullAccess || (mode === "auto" && !action.escalation && !exception);
    if (automatic) return { action, tools, validateGrant, automatic };
    const metadata = mode === "ask" && !action.escalation && !exception && {
      scope: "local_scripts", grantKey: "local_scripts", grantBinding: scriptBinding(turn.folderId, snapshot),
    };
    const review = reviewBinding(call, turn, context, action, snapshot, metadata);
    return { action, tools, validateGrant, metadata, review,
      automatic: !review.requested && metadata && hasSessionGrant(turn.events, metadata) };
  }

  function reviewBinding(call, turn, context, action, snapshot, metadata) {
    const { sessionId, turnId, stepId } = context;
    const { events, folderId } = turn;
    const reply = events.findLast(event => event.type === "assistant.message" && event.payload.turnId === turnId);
    const index = reply?.payload.calls?.findIndex(item => item.callId === call.callId);
    if (index === undefined || index < 0) throw new Error("Cannot locate the script action under review.");
    const gateId = `${turnId}:${reply.seq}:${index}`;
    const requested = events.find(event => event.type === "gate.requested" && event.payload.gateId === gateId)?.payload;
    const resolved = events.find(event => event.type === "gate.resolved" && event.payload.gateId === gateId)?.payload;
    const kind = action.escalation ? "sandbox_escalation" : "edit_review";
    const review = action.escalation ?? {
      identity: "workspace-write",
      text: "Run this script with write access to the project?",
      details: [{ label: "Runtime", value: call.args.runtime },
        { label: "Script source", value: sourceForReview(call.args.script) }],
    };
    const { text, details, identity } = review;
    if (typeof identity !== "string" || !identity || typeof text !== "string" || !text ||
        !Array.isArray(details) || details.length === 0 ||
        details.some(item => typeof item?.label !== "string" || typeof item?.value !== "string") ||
        Buffer.byteLength(JSON.stringify([text, details])) > 64_000) {
      throw new Error("The script action cannot be reviewed.");
    }
    const binding = JSON.stringify([sessionId, turnId, stepId, gateId, folderId, snapshot, call, kind, identity, text, details]);
    const approveOption = `${scriptApprovalPrefix}${createHash("sha256").update(binding).digest("hex")}`;
    if (requested && (requested.kind !== kind || requested.turnId !== turnId ||
        !requested.question.options.some(option => option.id === approveOption))) {
      throw new Error(changed);
    }
    return { kind, approveOption, text, details, requested,
      authorized: !!requested && resolved?.turnId === turnId && (resolved.optionId === approveOption ||
        (metadata && approvedForSession(requested, resolved.optionId, approveOption))) };
  }

  return {
    isGrantCurrent(folderId, binding) {
      const grant = grantFor(folderId);
      return Boolean(grant && binding === scriptBinding(folderId, JSON.stringify(grant)));
    },
    names: [...scriptToolDefinitions.map(({ name }) => name), networkTool, ...(scopedDefinition ? [fileTool] : [])],
    available(turn) {
      if (!canRun(turn.input) || !grantFor(turn.folderId)) return { definitions: [], files: [] };
      const files = scopedDefinition ? [...attachmentIds(turn.input)].map(id => attachedFile(id, turn)).filter(Boolean) : [];
      return {
        definitions: [...scriptToolDefinitions, networkDefinition, ...(files.length ? [scopedDefinition] : [])],
        files: files.map(({ id, name }) => ({ id, name })),
      };
    },
    async review(call, turn, context) {
      const scope = checkScope(call, turn, context);
      if (recoverableArgError(call)) return;
      const { action, review, metadata, automatic } = await prepare(call, turn, context, scope);
      if (automatic) return;
      const { kind, approveOption, text, details } = review;
      const approvalScope = action.escalation?.approvalScope ?? {
        network: false,
        readPaths: [],
        writePaths: [],
        runtime: call.args.runtime,
      };
      return withSessionOption({
        kind, approveOption,
        question: {
          id: "", text, approvalScope, details: call.name === networkTool && call.args.purpose
            ? [{ label: "Purpose", value: call.args.purpose }, ...details] : details, allowFreeform: false,
          options: [{ id: approveOption, label: "Allow once" }, { id: rejectOption, label: "Reject" }],
        },
      }, metadata);
    },
    async execute(call, turn, context) {
      const scope = checkScope(call, turn, context);
      const argError = recoverableArgError(call);
      if (argError) return { failed: true, text: argError };
      const { action, tools, review, validateGrant, automatic } = await prepare(call, turn, context, scope);
      if (!automatic && !review.authorized) {
        throw new Error("Explicit approval is required for this script action.");
      }
      validateGrant();
      return tools.execute(action, { ...context, approved: true, validateGrant });
    },
  };
}
