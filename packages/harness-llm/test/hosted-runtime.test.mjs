import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHostedRuntime, officeCliRunner } from "../src/hosted-runtime.mjs";

test("runner separates output streams, forwards stdout and reports the process exit", async () => {
  const run = officeCliRunner(process.execPath, {});
  const chunks = [];
  const reply = await run(["-e", 'process.stdout.write("ready"); process.stderr.write("detail"); process.exitCode=3'],
    { onStdout: chunk => chunks.push(chunk) });
  assert.deepEqual(reply, { code: 3, stdout: "ready", stderr: "detail" });
  assert.equal(chunks.join(""), "ready");
});

test("status and completion use the same authorized platform across profile changes", async t => {
  const dir = await mkdtemp(join(tmpdir(), "officedex-v2-dev-profile-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const binary = join(dir, "officecli");
  const configPath = join(dir, "config.json");
  const licenseStatePath = join(dir, "state.json");
  await writeFile(binary, `#!${process.execPath}\nconsole.log(JSON.stringify({mode:'logged_in',plan_name:process.env.OFFICE_CLI_LICENSE_BASE_URL}));`, { mode: 0o700 });
  await writeFile(licenseStatePath, JSON.stringify({ fingerprint_hash: "fixture-device" }));
  let calls = 0;
  const runtime = createHostedRuntime({ binary, configPath, licenseStatePath, env: {}, fetch(url, options) {
    calls++;
    assert.equal(options.headers.get("Authorization"), `Bearer ${new URL(url).hostname}`);
    assert.equal(new URL(url).pathname, "/api/llm/v1/responses");
    return Response.json({ id: "resp_profile", status: "completed", output: [
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
    ] });
  } });
  const request = { requestId: "fixture", messages: [{ role: "user", content: "Hello" }], stream: false };
  for (const host of ["officecli.shimodev.com", "platform.officecli.io", "invalid.example"]) {
    const baseUrl = `https://${host}`;
    await writeFile(configPath, JSON.stringify({ license: { session_token: host, base_url: baseUrl } }));
    if (host === "invalid.example") {
      await assert.rejects(runtime.complete(request), /Unsupported OfficeCLI Hosted platform/);
    } else {
      assert.equal((await runtime.account.status()).planName, baseUrl);
      assert.equal((await runtime.complete(request)).text, "ok");
    }
  }
  assert.equal(calls, 2);
});

test("runner rejects a missing executable and cancels a pending verification process", async () => {
  await assert.rejects(officeCliRunner("/nonexistent/officedex-test-cli", {})([]), /could not start/);
  const controller = new AbortController();
  await assert.rejects(officeCliRunner(process.execPath, {})(["-e", 'process.stdout.write("ready"); setInterval(()=>{},1000)'],
    { signal: controller.signal, onStdout: () => controller.abort() }), /cancelled/);
});
