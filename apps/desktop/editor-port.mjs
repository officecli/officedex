export function attachEditorPort(port, service, doc, fontCatalog, probe, notify = () => {}) {
  const { sessionId, suite } = doc.opened;
  let seq = 0;
  let failed = false;
  let live = true;
  async function dispatch(data) {
    if (doc.preview && ["apply", "save", "store", "exportCopy"].includes(data.method)) throw new Error("Timeline snapshot is read-only");
    if (doc.liveStage && ["apply", "save", "exportCopy"].includes(data.method)) throw new Error("Live stage is ephemeral and cannot be saved");
    switch (data.method) {
      case "bootstrap": {
        const state = await service.content(sessionId);
        return { suite, content: state.content, nextChangeSetRevision: state.nextChangeSetRevision,
          unsaved: state.unsaved, ...(probe ? {} : { mode: state.blocked || doc.preview ? "readonly" : "edit", toolbar: doc.toolbar, zoom: doc.zoom,
            ...(doc.demo && { demo: true }), ...(doc.liveStage && { liveStage: true }) }) };
      }
      case "fontCatalog": return fontCatalog();
      case "store": {
        if (Object.prototype.toString.call(data.bytes) !== "[object ArrayBuffer]") throw new Error("Expected media ArrayBuffer");
        if (doc.liveStage && typeof doc.chargeLiveStageMedia === "function") {
          doc.chargeLiveStageMedia(data.bytes.byteLength);
        }
        const { reference } = await service.store(sessionId, data, new Uint8Array(data.bytes));
        return { reference };
      }
      case "apply":
        if (failed) throw new Error("Reopen the document to reconcile the failed edit");
        if (data.seq !== seq + 1) throw new Error("Unexpected edit sequence");
        seq++;
        try { return await service.change(sessionId, data.body); }
        catch (error) { failed = true; throw error; }
      case "save":
        const file = await doc.resolveFile?.();
        await service.save(sessionId, file);
        if (file) doc.file = file;
        return {};
      case "exportCopy": {
        const target = doc.copies?.get(data.copyToken);
        if (!target) throw new Error("Unknown copy request");
        doc.copies.delete(data.copyToken);
        return service.exportCopy(sessionId, target);
      }
      case "reportSelection":
        doc.selection = { hasSelection: data.hasSelection === true,
          summary: typeof data.summary === "string" ? data.summary.slice(0, 80) : "", revision: data.revision };
        notify({ ...doc.selection, sessionId, type: "selection" });
        return {};
      case "reportState":
        doc.state = { dirty: data.dirty === true, undoable: data.undoable === true, redoable: data.redoable === true, zoom: data.zoom };
        notify({ ...doc.state, sessionId, type: "state" });
        return {};
      case "reportFirstPaint":
        if (!doc.liveStage && !doc.demo) notify({ sessionId, type: "firstPaint" });
        return {};
      case "reportStageProgress": {
        if (!doc.liveStage) throw new Error("Stage progress is only valid for live stage sessions");
        const phase = data.phase === undefined ? "firstChunk" : data.phase;
        if (
          typeof data.drawId !== "string" ||
          !data.drawId.trim() ||
          data.drawId.length > 128 ||
          /[\u0000-\u001f\u007f]/.test(data.drawId) ||
          !Number.isInteger(data.slide) ||
          data.slide < 1 ||
          data.slide > 200 ||
          (phase !== "preparing" && phase !== "selected" && phase !== "firstChunk")
        ) {
          throw new Error("Invalid stage progress payload");
        }
        await notify({ sessionId, type: "stageProgress", drawId: data.drawId, slide: data.slide, phase });
        return {};
      }
      default: throw new Error("Unknown editor request");
    }
  }
  port.on("close", () => { live = false; });
  port.on("message", async ({ data }) => {
    if (typeof data?.id !== "string" || typeof data.method !== "string") return;
    let reply;
    try { reply = { id: data.id, ok: true, result: await dispatch(data) }; }
    catch (error) {
      reply = {
        id: data.id,
        ok: false,
        error: error?.message ?? String(error),
        ...(typeof error?.code === "string" && error.code ? { errorCode: error.code } : {}),
        ...(error?.untouched === true ? { untouched: true } : {}),
        ...(error?.coverAckTimeout === true ? { coverAckTimeout: true } : {}),
      };
    }
    if (live) port.postMessage(reply);
  });
  port.start();
}
