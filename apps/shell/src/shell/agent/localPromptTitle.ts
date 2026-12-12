import type { AgentTask } from "../../shared/uiPort";
import type { ChatMeta } from "../state/libraryMeta";

export function localPromptTitle(task: AgentTask, meta?: ChatMeta): string | undefined {
  if (!task.legacyPromptTitle || meta?.name || meta?.localPromptTitle) return;
  const prompt = task.messages.find(message => message.role === "user")?.text.trim();
  if (!prompt) return;
  const title = prompt.split(/\r?\n/, 1)[0]
    .replace(/^\d{1,3}[.)、]?\s+(?=(?:请|帮我|给我|创建|生成|please\b))/iu, "")
    .replace(/^(?:(?:请你?|麻烦你?|帮我|给我)\s*)+/u, "")
    .replace(/^(创建|制作|生成)(?:一个|一份|一张)\s*/u, "$1")
    .replace(/^(?:(?:please\s+|(?:can|could|would) you\s+))+/iu, "")
    .replace(/\s+demo\s*表格/iu, "示例表")
    .trim();
  return title && title !== task.title && Array.from(title).length <= 56 ? title : undefined;
}
