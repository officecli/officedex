const { lstatSync, realpathSync } = require("node:fs");
const { createServer } = require("node:http");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { WebSocketServer } = require("ws");

process.once("message", boot => {
  const origin = "https://workspace.officedex.local";
  const suppliedWork = path.dirname(boot.userData);
  const work = realpathSync(suppliedWork);
  if (path.dirname(work) !== realpathSync(tmpdir())) throw new Error("Expected an isolated test workspace");
  const grants = new Map();

  function fixtureFile(file) {
    if (typeof file !== "string" || !path.isAbsolute(file)) throw new Error("Invalid file path");
    const parent = path.dirname(file);
    if (parent !== work && parent !== suppliedWork) throw new Error("File is outside the test workspace");
    const candidate = path.join(work, path.basename(file));
    if (!lstatSync(candidate).isFile() || realpathSync(candidate) !== candidate) {
      throw new Error("Expected a regular fixture file");
    }
    return candidate;
  }

  process.on("message", message => {
    if (message?.type !== "desktop:file-grant" ||
        typeof message.id !== "string" || !message.id || message.id.length > 128) return;
    const reply = { type: "host:file-granted", id: message.id };
    try {
      if (message.templateFingerprint !== undefined) throw new Error("Template grants are unsupported by this fixture");
      const file = fixtureFile(message.path);
      const now = Date.now();
      for (const [key, expiry] of grants) if (expiry <= now) grants.delete(key);
      grants.set(file, now + 60_000);
      process.send({ ...reply, path: file });
    } catch {
      process.send({ ...reply, error: "File is unavailable" });
    }
  });

  const fixtures = new Map();
  fixtures.set("chat.pptx", path.join(work, "chat.pptx"));
  const task = { id: "drawing", conversationId: "slide-session", title: "Quarterly slides", folderId: "default",
    documentType: "pptx", status: "writing", phase: "Drawing", steps: [], messages: [], suggestion: null, question: null };
  const completed = { ...task, id: "exported", conversationId: "review-session", status: "done",
    title: "Review finished deck", outcome: "completed", artifact: { path: fixtures.get("chat.pptx"), name: "chat.pptx" } };
  const server = createServer(async (req, res) => {
    const send = (code, body) => {
      res.writeHead(code, { "Content-Type": "application/json", "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Allow-Methods": "GET, POST, PATCH, PUT, OPTIONS" });
      res.end(JSON.stringify(body));
    };
    if (req.headers.origin && req.headers.origin !== origin) return send(403);
    if (req.method === "OPTIONS") return send(204);
    if (req.headers.authorization !== `Bearer ${boot.HOST_AUTH_TOKEN}`) return send(401);
    const record = name => ({ id: name, name, type: { ".docx": "doc", ".xlsx": "sheet", ".pptx": "slides", ".png": "image" }[path.extname(name)],
      folderId: "default", createdAt: 1, updatedAt: 1, lastOpenedAt: 1, dirty: false, pinned: false,
      ...(name === "chat.pptx" && { artifactTaskId: completed.id }) });
    switch (new URL(req.url, origin).pathname) {
      case "/v1/sessions": {
        const folder = new URL(req.url, origin).searchParams.get("folderId");
        return send(200, !folder || folder === task.folderId ? [task, completed] : []);
      }
      case "/v1/sessions/slide-session/projection": return send(200, task);
      case "/v1/sessions/review-session/projection": return send(200, completed);
      case "/v1/update/status":
      case "/v1/update/check": return send(200, { currentVersion: "2.0.0", mandatory: false, updateAvailable: false });
      case "/v1/setup": return send(200, { version: 1, status: "completed", step: "defaults", startMode: "editor" });
      case "/v1/setup/window": return send(204);
      case "/v1/settings": return send(200, { defaults: {}, llmProvider: {}, workspaceDir: boot.userData, usageAnalyticsEnabled: false });
      case "/v1/files": return send(200, Array.from(fixtures.keys(), record));
      case "/v1/files/sample.pptx/timeline": return send(200, [{ id: "node-1", label: "First draft" }]);
      case "/v1/files/sample.pptx/timeline/node-1/path": return send(200, path.join(boot.userData, "timeline", "draft.pptx"));
      case "/v1/folders": return send(200, [{ id: "default", name: "Local", isDefault: true }]);
      case "/v1/files/drafts":
      case "/v1/models": return send(200, []);
      case "/v1/files/import-dropped": {
        if (req.method !== "POST") return send(405);
        const parts = [];
        for await (const part of req) parts.push(part);
        let file;
        try { file = JSON.parse(Buffer.concat(parts))?.path; }
        catch { return send(400); }
        // Match Host: the desktop submits the canonical path from the IPC reply.
        const expiry = grants.get(file);
        grants.delete(file);
        if (expiry === undefined || expiry <= Date.now()) return send(403);
        try {
          const canonical = fixtureFile(file);
          const name = path.basename(canonical);
          fixtures.set(name, canonical);
          return send(200, record(name));
        } catch { return send(403); }
      }
      default: {
        const match = /^\/v1\/files\/([^/]+)(?:\/(path|open))?$/.exec(req.url);
        if (!match || !fixtures.has(match[1])) return send(404);
        if (match[2] !== "path") return send(200, record(match[1]));
        try { return send(200, fixtureFile(fixtures.get(match[1]))); }
        catch { return send(403); }
      }
    }
  });
  const stream = new WebSocketServer({ noServer: true, handleProtocols: () => "officedex" });
  server.on("upgrade", (req, socket, head) => {
    if (req.url !== "/v1/stream" || req.headers.origin !== origin ||
        req.headers.host !== `127.0.0.1:${server.address().port}`) return socket.destroy();
    const offered = req.headers["sec-websocket-protocol"]?.split(",").map(name => name.trim());
    if (offered?.length !== 2 || offered[0] !== "officedex" || offered[1] !== boot.HOST_AUTH_TOKEN) {
      return socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    }
    stream.handleUpgrade(req, socket, head, client => {
      client.on("message", bytes => {
        let message;
        try { message = JSON.parse(bytes); } catch { return client.close(1003); }
        if (message.type === "session.subscribe" && message.sessionId === task.conversationId) {
          client.send(JSON.stringify({ type: "pptx.vibe_ops", sessionId: task.conversationId, taskId: task.id,
            attemptId: "audit-drawing", liveProtocol: 2, seq: 2, revision: 1, slideIndex: 1, phase: "ready",
            svg: '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#107940"/></svg>' }));
        }
      });
    });
  });
  server.listen(0, "127.0.0.1", () => process.send({ type: "host:ready", port: server.address().port }));
});
