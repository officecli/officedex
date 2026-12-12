import { translate } from "@officedex/ui-shared/i18n";

const DOCUMENT_ERROR = /not a valid zip|failed to open OOXML|invalid (?:docx|xlsx|pptx)|corrupt(?:ed)? (?:file|document|archive)/i;

/** The input file itself cannot be read: retrying with the same file fails again. */
export function isDocumentError(error: string): boolean {
  return DOCUMENT_ERROR.test(error);
}

export function agentResilienceErrorKey(error: string) {
  if (/Tool (?:web_search|web_fetch) failed \d+ consecutive times|Fetch failed with HTTP \d+|Search request failed with HTTP \d+|No source text was available to create the Word draft/i.test(error)) {
    return "shell.agent.error.sourceLookup";
  }
  if (/Tool \S+ failed \d+ consecutive times/i.test(error)) return "shell.agent.error.toolFailure";
  if (/Agent step limit reached/i.test(error)) return "shell.agent.error.stepLimit";
}

/** User-facing failures; the original diagnostic remains on the task's Details. */
export function agentErrorSummary(error: string, options: { resumable?: boolean } = {}): string {
  const cleaned = error.trim().replace(/^Error:\s*/i, "");
  const key = agentResilienceErrorKey(cleaned);
  if (key) return translate(key);
  if (/network|offline|econn|enotfound|socket|dns|\beof\b|connection (?:lost|reset|refused)|fetch failed/i.test(cleaned)) return translate("shell.agent.error.network");
  if (DOCUMENT_ERROR.test(cleaned)) return translate("shell.agent.error.document");
  if (/permission denied|eacces|eperm|read.only file system/i.test(cleaned)) return translate("shell.agent.error.access");
  if (/PPTX (?:expansion|rendering) is incomplete|PPTX content validation|retained completed pages|page_failed|requested exactly \d+ slides?, exported \d+/i.test(cleaned)) {
    // "Retry remaining" is a promise; it is made only when there is something to pick up from (UX30-06).
    return translate(options.resumable === false ? "shell.agent.error.slidesIncomplete" : "shell.agent.error.partialSlides");
  }
  if (/timed? ?out|timeout|deadline exceeded/i.test(cleaned)) return translate("shell.agent.error.timeout");
  if (/\n\s*at\s|thread .+panicked|stack backtrace|Traceback|HideLastTransition must be bool|\.wasm:|RuntimeError:|https?:\/\/|(?:\/Users\/|\/home\/|\/tmp\/|\/var\/|[A-Z]:\\)|OOXML|\b(?:zip|errno|ENOSPC|ENOENT)\b|content generation failed/i.test(cleaned) || cleaned.length > 600) return translate("shell.agent.technicalFailure");
  return cleaned;
}
