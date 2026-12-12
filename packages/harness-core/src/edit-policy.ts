import { instructionText, requestsCopyOnly, reviewRequestedBy } from "./request-intent.ts";

export function editPolicy(prompt: string, permission: string) {
  const instruction = instructionText(prompt);
  const explicitRead = /\bread[- ]only\b|只读|\b(?:reply|answer)\s+(?:exactly|only)\b/i.test(instruction);
  const noWrite = /不要(?:修改|编辑|保存|创建)(?:任何)?(?:文件|文档)|不(?:修改|编辑)(?:文件|文档)|(?:do not|don't|never)\s+(?:create\s+or\s+)?(?:edit|modify|change|write|save)\s+(?:(?:any|the|this)\s+)?(?:file|document)s?\b/i;
  const negativeClauses = instruction.split(/[.!?。！？;\n]/).filter(clause => noWrite.test(clause));
  const deferred = /\b(?:until|before approval|yet)\b|批准后|确认后/i;
  const readOnly = explicitRead || negativeClauses.some(clause => !deferred.test(clause));
  const review = permission !== "full" || negativeClauses.some(clause => deferred.test(clause)) || reviewRequestedBy(prompt);
  return { readOnly, review, copyOnly: requestsCopyOnly(prompt) };
}

export function modifiedName(filename: string) {
  if (!filename || /[/\\\0]/.test(filename)) throw new Error("Expected a document name");
  const i = filename.lastIndexOf(".");
  return i > 0 ? `${filename.slice(0, i)}.modified${filename.slice(i)}` : `${filename}.modified`;
}

export interface EditIO {
  sourceDigest(): Promise<string>;
  prepare(): Promise<{ applied: number; editorChanged: boolean }>;
  retainDraft(): Promise<string>;
  // The Host owns staging, atomic replacement, and the conflict check adjacent
  // to the rename. It also owns restoration of its prior backup on failure.
  publish(options: { copyOnly: boolean; expectedSourceSHA256: string }): Promise<{ path: string; sha256: string }>;
}

export type EditReceipt =
  | { status: "read-only" | "needs-review" | "no-changes" }
  | { status: "conflict"; draft?: string; draftError?: string; editorChanged?: boolean }
  | { status: "unsaved"; editorChanged: boolean; reason: string; draft?: string; draftError?: string }
  | { status: "saved"; path: string; sha256: string };

export async function deliverEdit(
  io: EditIO, options: { prompt: string; permission: string; approved: boolean; expectedSourceSHA256: string },
): Promise<EditReceipt> {
  const policy = editPolicy(options.prompt, options.permission);
  if (policy.readOnly) return { status: "read-only" };
  if (policy.review && !options.approved) return { status: "needs-review" };
  if (await io.sourceDigest() !== options.expectedSourceSHA256) return { status: "conflict" };
  const edit = await io.prepare();
  if (edit.applied === 0) return { status: "no-changes" };
  let conflict = false;
  try {
    conflict = await io.sourceDigest() !== options.expectedSourceSHA256;
    if (conflict) return { status: "conflict", draft: await io.retainDraft() };
    const receipt = await io.publish({ copyOnly: policy.copyOnly, expectedSourceSHA256: options.expectedSourceSHA256 });
    return { status: "saved", ...receipt };
  } catch (error) {
    const receipt = { status: "unsaved" as const, editorChanged: edit.editorChanged, reason: String(error) };
    if (conflict) return { status: "conflict", editorChanged: edit.editorChanged, draftError: String(error) };
    if (!edit.editorChanged) return receipt;
    try {
      return { ...receipt, draft: await io.retainDraft() };
    } catch (draftError) {
      return { ...receipt, draftError: String(draftError) };
    }
  }
}

export async function undoEdit(
  appliedSHA256: string, sourceDigest: () => Promise<string>, restore: (expectedDigest: string) => Promise<void>,
) {
  if (await sourceDigest() !== appliedSHA256) throw new Error("Undo conflicts with a newer document");
  await restore(appliedSHA256);
}
