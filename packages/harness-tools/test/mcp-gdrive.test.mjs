import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { createGoogleDriveMcp } from "../src/mcp-gdrive.mjs";

test("Drive query, metadata, exports, media, multipart create, update and authentication", async t => {
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, "Bearer fixture");
    const { pathname, searchParams } = new URL(req.url, base);
    if (pathname.endsWith("/expired")) return res.writeHead(401).end();
    if (req.method !== "GET") {
      let data = "";
      for await (const chunk of req) data += chunk;
      assert.match(data, /file bytes/);
      if (req.method === "POST") assert.match(data, /multipart|Content-Disposition|application\/json/i);
      else assert.equal(req.method, "PATCH");
      return res.end(JSON.stringify({ id: "written" }));
    }
    if (pathname === "/files") return res.end(JSON.stringify({ q: searchParams.get("q") }));
    if (pathname.endsWith("/export") || searchParams.get("alt") === "media") return res.end("export bytes");
    res.end(JSON.stringify({ name: "example", mimeType: "application/vnd.google-apps." + pathname.split("/").at(-1) }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const drive = createGoogleDriveMcp({ apiBaseUrl: base, uploadBaseUrl: base, getAccessToken: () => "fixture",
    workspaceBridge: {
      saveExportedFile({ buffer, fileName }) { assert.equal(buffer.toString(), "export bytes"); return { name: fileName }; },
      readWorkspaceFile: () => ({ name: "a.docx", buffer: Buffer.from("file bytes") }),
    } });
  const call = async (name, args) => JSON.parse((await drive.callTool("gdrive_" + name, args)).content[0].text);
  assert.equal((await drive.listTools()).filter(tool => tool.annotations.readOnlyHint).length, 4);
  assert.match((await call("search", { query: "book" })).q, /book/);
  assert.match((await call("list", {})).q, /parents/);
  assert.equal((await call("read_metadata", { fileId: "test" })).name, "example");
  for (const [fileId, suffix] of Object.entries({ document: ".docx", spreadsheet: ".xlsx", presentation: ".pptx", binary: "" })) {
    assert.equal((await call("export_to_workspace", { fileId })).name, "example" + suffix);
  }
  for (const name of ["upload_file", "update_file"]) {
    assert.equal((await call(name, { localFileId: "local", ...(name === "update_file" && { fileId: "id" }) })).id, "written");
  }
  await assert.rejects(call("read_metadata", { fileId: "expired" }), { code: "MCP_AUTH_REQUIRED" });
});
