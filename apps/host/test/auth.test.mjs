import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { createHostedAccount } from "../../../packages/harness-llm/src/hosted-account.ts";
import { createHostAuth } from "../src/auth.mjs";
import { startGateway } from "../src/gateway.mjs";
import { createHostSystem } from "../src/system.mjs";

const okJson = value => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
const verifyUrl = "https://platform.officecli.io/api/cli/login/verify?user_code=TEST";

test("serves /v1/auth/* endpoints with mapped account, credit, login, redeem, invite, and logout semantics", async () => {
  const loginExit = Promise.withResolvers();
  let signedIn = false;
  let balance = 100;
  const account = createHostedAccount(async (args, options) => {
    if (args[0] === "whoami") {
      return signedIn
        ? okJson({ mode: "logged_in", user_id: "84", email: "user@example.test", session: "secret-prefix" })
        : okJson({ mode: "anonymous" });
    }
    if (args[0] === "auth" && args[1] === "status") {
      return okJson({
        mode: signedIn ? "logged_in" : "anonymous",
        access_mode: "hosted",
        plan_name: "Pro",
        paid_entitlement: true,
        hosted_credit_balance: balance,
        anonymous_credit: null,
        reward_remaining: 2,
        paid_key: null,
      });
    }
    if (args[0] === "login") {
      options.onStdout(`Open ${verifyUrl}\n`);
      return loginExit.promise;
    }
    if (args[0] === "redeem") {
      if (args.at(-1) === "EXPIRED") return { code: 1, stdout: "", stderr: "Redeem failed: this redemption code has expired\n" };
      balance += 50;
      return okJson({ code: "PROMO50", credit_amount: 50, new_balance: balance, redeemed_at: "2026-12-08T00:00:00Z" });
    }
    if (args[0] === "invite") return okJson({ invite_code: "INVITE123" });
    if (args[0] === "logout") {
      signedIn = false;
      return { code: 0, stdout: "", stderr: "" };
    }
    throw new Error(`Unexpected args: ${args.join(" ")}`);
  });

  const auth = createHostAuth({ account });
  const token = "b".repeat(64);
  const gateway = await startGateway({ token, routes: [request => auth.route(request)] });
  const send = async (method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${gateway.port}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return {
      status: response.status,
      body: response.status === 204 || !response.headers.get("content-type")?.includes("application/json")
        ? undefined
        : await response.json(),
    };
  };

  try {
    assert.deepEqual(await send("GET", "/v1/auth/whoami"), { status: 200, body: { mode: "anonymous" } });
    assert.deepEqual(await send("GET", "/v1/auth/credits"), {
      status: 200,
      body: {
        displayMode: "balance",
        used: 0,
        total: 100,
        planLabel: "Pro",
        balance: 100,
        available: 100,
        rewardRemaining: 2,
        paidEntitlement: true,
        exhausted: false,
      },
    });

    const started = await send("POST", "/v1/auth/login", { flowId: "flow-1" });
    assert.equal(started.status, 200);
    assert.equal(started.body.url, `${verifyUrl}&client=officedex`);
    assert.deepEqual(await send("GET", "/v1/auth/login/status?flowId=flow-1"), { status: 200, body: null });

    signedIn = true;
    loginExit.resolve({ code: 0, stdout: "", stderr: "" });
    await new Promise(resolve => setTimeout(resolve, 10));

    assert.deepEqual(await send("GET", "/v1/auth/login/status?flowId=flow-1"), {
      status: 200,
      body: { type: "success", flowId: "flow-1" },
    });
    assert.deepEqual(await send("GET", "/v1/auth/whoami"), {
      status: 200,
      body: { mode: "account", email: "user@example.test", userId: "84" },
    });

    assert.deepEqual(await send("POST", "/v1/auth/redeem", { code: "EXPIRED" }), {
      status: 200,
      body: { ok: false, message: "this redemption code has expired" },
    });
    assert.deepEqual(await send("POST", "/v1/auth/redeem", { code: "PROMO50" }), {
      status: 200,
      body: { ok: true, amount: 50 },
    });
    assert.equal((await send("GET", "/v1/auth/credits")).body.balance, 150);

    assert.deepEqual(await send("GET", "/v1/auth/invite"), { status: 200, body: { code: "INVITE123" } });
    assert.deepEqual(await send("POST", "/v1/auth/logout"), { status: 204, body: undefined });
    assert.deepEqual(await send("GET", "/v1/auth/whoami"), { status: 200, body: { mode: "anonymous" } });

    assert.equal((await send("POST", "/v1/auth/whoami")).status, 405);
    assert.equal((await send("GET", "/v1/auth/login/status")).status, 400);
    assert.equal((await send("POST", "/v1/auth/redeem", {})).status, 400);
  } finally {
    await auth.close();
    await gateway.close();
  }
});

test("forwards validated external URLs over desktop IPC and rejects unsafe schemes", async () => {
  const channel = new EventEmitter();
  const opened = [];
  channel.connected = true;
  channel.send = (message, callback) => {
    opened.push(message.url);
    callback?.(null);
    queueMicrotask(() => channel.emit("message", { type: "desktop:open-external", id: message.id, ok: true }));
  };

  const system = createHostSystem(channel);
  try {
    assert.deepEqual(
      await system.route({ method: "POST", pathname: "/v1/system/open-external", body: { url: "https://platform.officecli.io/app/billing" } }),
      { status: 204 },
    );
    assert.deepEqual(
      await system.route({ method: "POST", pathname: "/v1/system/open-external", body: { url: "mailto:support@officecli.io" } }),
      { status: 204 },
    );
    assert.deepEqual(opened, ["https://platform.officecli.io/app/billing", "mailto:support@officecli.io"]);

    for (const bad of ["http://example.com", "javascript:alert(1)", "file:///etc/passwd", "https://user:pass@example.com"]) {
      assert.deepEqual(
        await system.route({ method: "POST", pathname: "/v1/system/open-external", body: { url: bad } }),
        { status: 400 },
      );
    }
    assert.deepEqual(await system.route({ method: "GET", pathname: "/v1/system/open-external" }), { status: 405 });
  } finally {
    system.close();
  }
});
