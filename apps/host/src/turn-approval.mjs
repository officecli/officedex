import { editPolicy } from "../../../packages/harness-core/src/edit-policy.ts";

export function turnApproval(input) {
  if (editPolicy(input?.text ?? "", "full").review) return undefined;
  return input?.approvalMode;
}
