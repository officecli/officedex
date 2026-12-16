import { createHash } from "node:crypto";
import path from "node:path";
import { approvedForSession, hasSessionGrant, routineEdits, turnApproval, withSessionOption } from "./turn-approval.mjs";
import { editPolicy } from "../../../packages/harness-core/src/edit-policy.ts";

const writeTool = "fs_write";
const unavailable = "The project folder is unavailable. Open a session in an available project.";
const grantChanged = "Project file permissions changed during review. Request the write again.";
const managedOfficeExtensions = new Set([".docx", ".xlsx", ".pptx"]);

export function createAgentFiles({ resolveFsGrant, fsToolDefinitions, createFsTools }) {
  const writeParameters = fsToolDefinitions.find(({ name }) => name === writeTool).parameters;

  function checkWriteIntent(input, args) {
    const { readOnly, copyOnly } = editPolicy(input?.text ?? "", "review");
    if (readOnly || (copyOnly && args?.overwrite === true)) {
      throw new Error("This request does not permit changes to the original file.");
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

  function approvalId(call, folderId, grant) {
    // Persist the binding in the selected option so it survives a Host restart.
    const revision = createHash("sha256").update(JSON.stringify([folderId, grant, call.callId])).digest("hex");
    return `approve-${revision}`;
  }

  function checkApproval(events, turnId, call, expected, mode, executing) {
    const reply = events.findLast(event => event.type === "assistant.message" && event.payload.turnId === turnId);
    const index = reply?.payload.calls?.findIndex(item => item.callId === call.callId);
    if (index === undefined || index < 0) throw new Error("Cannot locate the filesystem call under review.");
    const gateId = `${turnId}:${reply.seq}:${index}`;
    const prior = events.find(event => event.type === "gate.requested" && event.payload.gateId === gateId)?.payload;
    const resolved = events.find(event => event.type === "gate.resolved" && event.payload.gateId === gateId);
    const actual = resolved?.payload.optionId;
    const eligible = mode === "ask" && !call.args.overwrite;
    const automatic = !prior && (mode === "full" || (mode === "auto" && !call.args.overwrite) ||
      (eligible && hasSessionGrant(events, routineEdits)));
    if (((executing && !automatic) || actual?.startsWith("approve-")) && actual !== expected &&
        !(eligible && approvedForSession(prior, actual, expected))) throw new Error(grantChanged);
    return { automatic, eligible };
  }

  return {
    names: fsToolDefinitions.map(({ name }) => name),
    available({ input, folderId }) {
      if (!grantFor(folderId)) return [];
      return fsToolDefinitions.filter(({ name }) => name !== writeTool || !editPolicy(input?.text ?? "", "review").readOnly);
    },
    review(call, { input, folderId, events }, { turnId }) {
      const grant = grantFor(folderId);
      if (!grant) throw new Error(unavailable);
      if (call.name !== writeTool) return;
      checkWriteIntent(input, call.args);
      const args = call.args;
      if (!args || Object.keys(args).some(key => !Object.hasOwn(writeParameters.properties, key)) ||
          typeof args.content !== "string" || !args.content.isWellFormed() ||
          (args.overwrite !== undefined && typeof args.overwrite !== "boolean")) {
        throw new Error("Invalid filesystem write arguments.");
      }
      const relative = args.path;
      if (typeof relative !== "string" || !relative || path.isAbsolute(relative) ||
          /[:\\\x00-\x1f\x7f]/.test(relative) || relative.split("/").some(component => !component || component === ".." || component === ".")) {
        throw new Error("Expected a relative path inside the project folder.");
      }
      if (managedOfficeExtensions.has(path.posix.extname(relative).toLowerCase())) {
        throw new Error("Use the OfficeDex document tools to change Office documents.");
      }
      const candidate = path.resolve(grant.root, relative);
      const isAtOrBelow = root => {
        const key = value => value.normalize("NFC").toLowerCase();
        const subpath = path.relative(key(root), key(candidate));
        return subpath === "" || (!path.isAbsolute(subpath) && subpath !== ".." && !subpath.startsWith(`..${path.sep}`));
      };
      if (grant.excludedPaths.some(isAtOrBelow) || grant.protectedPaths.some(isAtOrBelow)) {
        throw new Error("This project does not grant write access to that file.");
      }
      const detail = JSON.stringify(args);
      if (detail.length > 64_000) throw new Error("This write is too large to review in one step.");
      const approveOption = approvalId(call, folderId, grant);
      const { automatic, eligible } = checkApproval(events, turnId, call, approveOption, turnApproval(input), false);
      if (automatic) return;
      return withSessionOption({
        kind: "edit_review", approveOption,
        question: {
          id: "", text: `Write ${relative} in this project?`, allowFreeform: false,
          approvalScope: {
            toolName: call.name,
            fileName: relative,
            writePaths: [relative],
            ...(args.overwrite === true && { highRisk: true }),
            editSummary: { action: "write_file", overwrite: args.overwrite === true },
          },
          details: [{ label: "Proposed write", value: detail }],
          options: [{ id: approveOption, label: "Apply" }, { id: "reject", label: "Reject" }],
        },
      }, eligible && routineEdits);
    },
    async execute(call, { input, folderId, events }, context) {
      const grant = grantFor(folderId);
      if (!grant) throw new Error(unavailable);
      if (call.name === writeTool) {
        checkWriteIntent(input, call.args);
        checkApproval(events, context.turnId, call, approvalId(call, folderId, grant), turnApproval(input), true);
      }
      const tools = await createFsTools(grant);
      if (JSON.stringify(grantFor(folderId)) !== JSON.stringify(grant)) throw new Error("Project file permissions changed. Request the operation again.");
      const tool = tools.get(call.name);
      if (!tool) throw new Error("This filesystem tool is unavailable.");
      const result = await tool.execute(call, context);
      if (call.name !== writeTool && JSON.stringify(grantFor(folderId)) !== JSON.stringify(grant)) {
        throw new Error("Project file permissions changed. Request the operation again.");
      }
      return result;
    },
  };
}
