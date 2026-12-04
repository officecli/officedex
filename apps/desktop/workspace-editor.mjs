import { randomUUID } from "node:crypto";
import path from "node:path";

export function recordId(value) {
  if (typeof value !== "string" || !value || value === "." || value === "..") throw new Error("Invalid record ID");
  return encodeURIComponent(value);
}

export async function libraryRecord(connection, fileId, route) {
  const response = await fetch(`${connection.origin}/v1/files/${recordId(fileId)}/${route}`, {
    headers: { Authorization: `Bearer ${connection.token}` }, redirect: "error", signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error(`Library file unavailable (HTTP ${response.status})`);
  return response.json();
}

export async function libraryPath(connection, fileId) {
  const file = await libraryRecord(connection, fileId, "path");
  if (typeof file !== "string" || !path.isAbsolute(file)) throw new Error("Expected an absolute library path");
  return file;
}

export function commandTimeout(method) {
  return method === "saveIntent" || method === "exportCopy" ? 120000 : 30000;
}

export function editorCommand(port, command, timeout = commandTimeout(command.method)) {
  if (!port) return Promise.reject(new Error("Editor port is disconnected"));
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const finish = (error, result) => {
      clearTimeout(timer);
      port.off("message", reply);
      port.off("close", closed);
      if (error) reject(error);
      else resolve(result);
    };
    const closed = () => finish(new Error("Editor port disconnected during command"));
    const reply = ({ data }) => {
      if (data?.id !== id || data.method) return;
      finish(data.ok === true ? null : new Error(data.error ?? "Editor rejected command"), data.result);
    };
    const timer = setTimeout(() => finish(new Error("Editor command timed out")), timeout);
    port.on("message", reply).once("close", closed);
    try { port.postMessage({ ...command, id }); }
    catch (error) { finish(error); }
  });
}
