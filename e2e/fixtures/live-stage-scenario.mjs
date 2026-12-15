export async function playLiveStageScenario(scenario, { signal, sleep, emit, output, checkpoint }) {
  const { steps } = scenario ?? {};
  if (!Array.isArray(steps) || steps.length > 1024) throw new Error("Expected at most 1024 scenario steps");
  let outputSent = false;
  let completed = false;
  for (const { kind, delayMs = 0, payload } of steps) {
    if (completed) throw new Error("No steps allowed after completed");
    if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 60_000) throw new Error("Invalid scenario delay");
    signal?.throwIfAborted();
    if (delayMs > 0) await sleep(delayMs);
    signal?.throwIfAborted();
    switch (kind) {
      case "vibe_outline":
        emit("task.vibe_outline", payload);
        break;
      case "deck.begin":
      case "slide.svg":
      case "slide.svg.draft":
      case "slide.repairing":
        emit("task.vibe_ops", { ops: [{ ...payload, op: kind }] });
        break;
      case "sheet_state":
      case "sheet_region":
      case "doc_block":
        emit("task.progress", { step: "generate_llm", status: "running", [kind]: payload });
        break;
      case "reset": {
        const property = { xlsx: "sheet_region", docx: "doc_block" }[payload?.suite];
        if (!property) throw new Error("Reset requires xlsx or docx");
        emit("task.progress", { step: "generate_llm", status: "running", [property]: { kind: "reset" } });
        break;
      }
      case "checkpoint":
        if (!/^[a-z0-9-]{1,40}$/.test(payload?.name ?? "")) throw new Error("Invalid checkpoint name");
        await checkpoint(payload.name);
        break;
      case "output":
        if (outputSent) throw new Error("Duplicate scenario output");
        emit("task.output", { ...output(), ...(payload?.warnings && { warnings: payload.warnings }) });
        outputSent = true;
        break;
      case "completed":
        if (!outputSent) throw new Error("Scenario requires output before completed");
        emit("task.completed", {});
        completed = true;
        break;
      default:
        throw new Error(`Unknown scenario step: ${kind}`);
    }
  }
  if (!completed) throw new Error("Scenario ended without completing");
}
