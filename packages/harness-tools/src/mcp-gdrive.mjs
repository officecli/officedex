import { randomUUID } from "node:crypto";
import { McpAuthRequiredError } from "./mcp-client.mjs";

const native = { docx: "document", xlsx: "spreadsheet", pptx: "presentation" };
const google = type => `application/vnd.google-apps.${type}`;
const office = type => `application/vnd.openxmlformats-officedocument.${type}`;
export const mime = { docx: office("wordprocessingml.document"), xlsx: office("spreadsheetml.sheet"),
  pptx: office("presentationml.presentation"), pdf: "application/pdf" };
const fields = "id,name,mimeType,modifiedTime,size,webViewLink,parents";
const string = { type: "string", minLength: 1 };
const paging = { pageSize: { type: "integer", minimum: 1, maximum: 1000 }, pageToken: string };
const tools = [
  ["search", "Find Drive files by name.", { query: string, mimeType: string, ...paging }, ["query"]],
  ["list", "List a Drive folder, defaulting to root.", { folderId: string, ...paging }, []],
  ["read_metadata", "Get Drive file properties.", { fileId: string }, ["fileId"]],
  ["export_to_workspace", "Download or export a Drive file into the current OfficeDex project.",
    { fileId: string, targetFormat: { enum: Object.keys(mime), type: "string" }, folderId: string, fileName: string }, ["fileId"]],
  ["upload_file", "Upload an OfficeDex file to Drive.", { localFileId: string, name: string, parentFolderId: string,
    convertToGoogleFormat: { type: "boolean" } }, ["localFileId"]],
  ["update_file", "Replace a Drive file with an OfficeDex file.", { fileId: string, localFileId: string }, ["fileId", "localFileId"]],
].map(([name, description, properties, required]) => {
  const tool = { name: `gdrive_${name}`, description, inputSchema: { type: "object", properties, required, additionalProperties: false },
    annotations: { readOnlyHint: !["upload_file", "update_file"].includes(name) } };
  return { ...tool, estimatedTokens: Math.ceil(Buffer.byteLength(JSON.stringify(tool)) / 4) };
});
const quote = value => `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;

export function createGoogleDriveMcp({ getAccessToken, workspaceBridge, fetchImpl = fetch,
  apiBaseUrl = process.env.OFFICEDEX_GDRIVE_API_BASE_URL || "https://www.googleapis.com/drive/v3",
  uploadBaseUrl = process.env.OFFICEDEX_GDRIVE_UPLOAD_BASE_URL || "https://www.googleapis.com/upload/drive/v3" }) {
  const controller = new AbortController();
  async function run(name, args, { signal, folderId } = {}) {
    const tool = tools.find(item => item.name === name);
    if (!tool || tool.inputSchema.required.some(key => !args[key]) || Object.entries(args).some(([key, value]) => {
      const field = tool.inputSchema.properties[key];
      return !field || (field.type === "integer" ? !Number.isInteger(value) || value < 1 || value > 1000 :
        typeof value !== field.type || (field.enum && !field.enum.includes(value)));
    })) throw new Error("Invalid Drive tool arguments");
    if (args.fileId && !/^[\w-]+$/.test(args.fileId)) throw new Error("Invalid Drive ID");
    const path = `/files/${args.fileId}`;
    const token = await getAccessToken();
    async function request(route, query, { method = "GET", body, type, binary } = {}) {
      const url = new URL((method === "GET" ? apiBaseUrl : uploadBaseUrl) + route);
      for (const [key, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(key, value);
      const response = await fetchImpl(url, { method, body, redirect: "error",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(60000), ...(signal ? [signal] : [])]),
        headers: { Authorization: `Bearer ${token}`, ...(type && { "Content-Type": type }) } });
      if (response.status === 401) throw new McpAuthRequiredError();
      if (!response.ok) throw new Error(`Drive request failed (${response.status})`);
      if (!binary) return response.json();
      let size = 0;
      const chunks = [];
      for await (const chunk of response.body) {
        if ((size += chunk.length) > 64 * 1024 * 1024) throw new Error("Drive file exceeds 64 MiB");
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    }
    if (name === "gdrive_search" || name === "gdrive_list") {
      let q = args.query ? `name contains ${quote(args.query)}` : `${quote(args.folderId || "root")} in parents`;
      if (args.mimeType) q += ` and mimeType = ${quote(args.mimeType)}`;
      return request("/files", { q: `${q} and trashed = false`, pageToken: args.pageToken, pageSize: args.pageSize,
        fields: `nextPageToken,files(${fields})` });
    }
    if (name === "gdrive_read_metadata") return request(path, { fields });
    if (name === "gdrive_export_to_workspace") {
      if (folderId && args.folderId && args.folderId !== folderId) throw new Error("Wrong workspace");
      const file = await request(path, { fields });
      const format = Object.keys(native).find(key => google(native[key]) === file.mimeType);
      const ext = format && (args.targetFormat || format);
      const buffer = ext ? await request(`${path}/export`, { mimeType: mime[ext] }, { binary: true }) :
        await request(path, { alt: "media" }, { binary: true });
      let fileName = args.fileName || file.name;
      if (ext && !fileName.toLowerCase().endsWith(`.${ext}`)) fileName += `.${ext}`;
      signal?.throwIfAborted();
      const saved = await workspaceBridge.saveExportedFile({ folderId: folderId ?? args.folderId, fileName, buffer });
      return { ...saved, size: buffer.length };
    }
    const file = await workspaceBridge.readWorkspaceFile(args.localFileId, folderId);
    const ext = file.name.split(".").at(-1).toLowerCase();
    const type = file.mimeType || mime[ext] || "application/octet-stream";
    if (name === "gdrive_update_file") {
      return request(path, { uploadType: "media", fields }, { method: "PATCH", type, body: file.buffer });
    }
    const metadata = { name: args.name || file.name };
    if (args.parentFolderId) metadata.parents = [args.parentFolderId];
    if (args.convertToGoogleFormat && native[ext]) metadata.mimeType = google(native[ext]);
    const boundary = randomUUID();
    const body = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: ${type}\r\n\r\n`), file.buffer, Buffer.from(`\r\n--${boundary}--\r\n`)]);
    return request("/files", { uploadType: "multipart", fields }, { method: "POST", type: `multipart/related; boundary=${boundary}`, body });
  }
  return { listTools: async () => structuredClone(tools), close: () => controller.abort(),
    async callTool(name, args = {}, context) {
      return { content: [{ type: "text", text: JSON.stringify(await run(name, args, context)) }] };
    } };
}
