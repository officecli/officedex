import { editPolicy } from "../../../packages/harness-core/src/edit-policy.ts";
import { approveSessionOption } from "../../../packages/contracts/src/approval.ts";
import { deriveSessionGrants } from "../../../packages/harness-core/src/projection.ts";

export const routineEdits = { scope: "routine_edits", grantKey: "routine_edits" };

export function hasSessionGrant(events, { grantKey, grantBinding }) {
  return deriveSessionGrants(events).some(grant => grant.key === grantKey && grant.binding === grantBinding);
}

export function withSessionOption(gate, metadata) {
  if (!metadata) return gate;
  const { question, approveOption } = gate;
  const [once, reject] = question.options;
  return { ...gate, approveOptions: [approveOption, approveSessionOption],
    question: { ...question, approvalScope: { ...question.approvalScope, ...metadata },
      options: [once, { id: approveSessionOption, label: "Allow in this chat" }, reject] } };
}

// A resumed gate still needs its original call-specific approval fingerprint.
export function approvedForSession(requested, optionId, approveOption) {
  return optionId === approveSessionOption && requested?.question.options.some(o => o.id === approveSessionOption) &&
    requested.question.options.some(o => o.id === approveOption);
}

export function turnApproval(input) {
  if (editPolicy(input?.text ?? "", "full").review) return undefined;
  return input?.approvalMode;
}
