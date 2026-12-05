import { afterEach, expect, it, vi } from "vitest";
import { createRealE2EAPI } from "./realE2E";

afterEach(() => vi.unstubAllGlobals());

function setupRpc(results: Record<string, unknown>) {
  const request = vi.fn(async (url: string, init: RequestInit) => {
    expect(init.method).toBe("POST");
    const method = url.split("/").at(-1)!;
    expect(results).toHaveProperty(method);
    return Response.json({ result: results[method] });
  });
  vi.stubGlobal("fetch", request);
  const api = createRealE2EAPI("/__officedex_bridge");
  function body(index: number, method: string): unknown {
    const [url, init] = request.mock.calls[index];
    expect(url).toBe(`/__officedex_bridge/rpc/${method}`);
    return JSON.parse(String(init.body));
  }
  return { api, body };
}

it("preserves the DOCX agent lifecycle through the compatibility transport", async () => {
  const result = { summary: "Translated", edits: [{ query: "\u4f60\u597d", replacement: "Hello" }] };
  const run = { id: "run-1", status: "completed", result };
  const { api, body } = setupRpc({
    StartAgentRun: { id: "run-1", status: "running" },
    GetAgentRun: run,
    CancelAgentRun: null,
  });
  const input = {
    workflow: "office.docx.edit.v1",
    input: { parameters: { prompt: "Translate", text: "\u4f60\u597d", scope: "selection" } },
  };
  await expect(api.startAgentRun(input)).resolves.toMatchObject({ id: "run-1", status: "running" });
  expect(body(0, "StartAgentRun")).toMatchObject({
    ...input,
    metadata: { origin_client_id: expect.any(String) },
  });
  await expect(api.getAgentRun("run-1")).resolves.toEqual(run);
  expect(body(1, "GetAgentRun")).toBe("run-1");
  await api.cancelAgentRun("run-1");
  expect(body(2, "CancelAgentRun")).toBe("run-1");
});

it("carries the source baseline through modify and apply", async () => {
  const baseline = "a".repeat(64);
  const { api, body } = setupRpc({
    Modify: { taskId: "m", sessionId: "s", status: "running", sourceSHA256: baseline },
    ApplyArtifactSuggestion: null,
  });
  const input = { sourceFile: "/p/a.docx", documentType: "docx", prompt: "fix" } as const;
  const result = await api.modify(input);
  expect(body(0, "Modify")).toEqual(input);
  expect(result.sourceSHA256).toBe(baseline);
  const apply = {
    suggestionId: result.taskId,
    sourceFile: input.sourceFile,
    artifactFile: "/p/b.docx",
    expectedSourceSHA256: result.sourceSHA256,
  };
  await api.applyArtifactSuggestion!(apply);
  expect(body(1, "ApplyArtifactSuggestion")).toEqual(apply);
});
