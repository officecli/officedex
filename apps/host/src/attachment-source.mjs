import { randomUUID } from "node:crypto";
import { attachmentSourceTimeoutMs } from "../../../packages/contracts/src/editor-bridge.ts";

export function createAttachmentSource(channel) {
  const pending = new Map();
  const receive = message => {
    if (message?.type !== "desktop:attachment-source") return;
    pending.get(message.id)?.(message.code);
  };
  channel.on("message", receive);
  function send(message, onError = () => {}) {
    try { channel.send(message, error => { if (error) onError(); }); }
    catch { onError(); }
  }
  return {
    async withCleanSource(fileId, filePath, action) {
      const id = randomUUID();
      try {
        const code = await new Promise(resolve => {
          const finish = code => {
            clearTimeout(timer);
            pending.delete(id);
            resolve(code);
          };
          const timer = setTimeout(() => finish("unavailable"), attachmentSourceTimeoutMs);
          pending.set(id, finish);
          send({ type: "host:attachment-source", id, fileId, filePath }, () => finish("unavailable"));
        });
        if (code !== "clean") {
          const message = code === "dirty" ? "Save or discard the open document's changes before applying this edit." :
            "OfficeDex could not verify the open document. Try again when the editor is ready.";
          throw Object.assign(new Error(message), { status: 409 });
        }
        return action();
      } finally {
        send({ type: "host:attachment-source-release", id });
      }
    },
    close() {
      channel.off("message", receive);
      for (const finish of pending.values()) finish("unavailable");
    },
  };
}
