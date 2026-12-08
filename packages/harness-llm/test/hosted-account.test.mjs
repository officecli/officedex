import assert from "node:assert/strict";
import { test } from "node:test";
import { createHostedAccount } from "../src/hosted-account.ts";

const ok = value => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
const failed = (stderr = "") => ({ code: 1, stdout: "", stderr });
const verify = "https://platform.officecli.io/api/cli/login/verify?user_code=TEST&invite=sample%2B1";
const receipt = { credit_amount: 10, new_balance: 10, redeemed_at: "2026-01-01T00:00:00Z" };
const cliReceipt = { code: "TEST-CODE", ...receipt };
const quota = balance => ({
  mode: "logged_in", access_mode: "hosted", hosted_credit_balance: balance, anonymous_credit: null, paid_entitlement: true,
  paid_key: null, reward_remaining: 5,
});

test("reports documented whoami modes and omits the session prefix from the identity", async () => {
  const values = [
    ok({ mode: "anonymous" }),
    ok({ mode: "logged_in", email: " reader@example.test ", user_id: " 42 ", session: "demo-prefix",
      expires_at: "2026-01-01T00:00:00Z" }),
    ok({ mode: "logged_in", user_id: "43" }),
    ok({ mode: "api_key", paid_key: { prefix: "demo-key-prefix" } }),
  ];
  const account = createHostedAccount(async (args, { env }) => {
    assert.deepEqual(args, ["whoami", "--json"]);
    assert.equal(env.OFFICECLI_SKIP_UPDATE_CHECK, "1");
    return values.shift();
  });
  assert.deepEqual(await account.whoami(), { mode: "anonymous" });
  assert.deepEqual(await account.whoami(), {
    mode: "logged_in", email: "reader@example.test", userId: "42", expiresAt: "2026-01-01T00:00:00Z",
  });
  assert.deepEqual(await account.whoami(), { mode: "logged_in", userId: "43" });
  assert.deepEqual(await account.whoami(), { mode: "api_key" });
  assert.equal("sessionToken" in account, false);
});

test("reports unverified and unavailable account status with a retry path", async () => {
  const runnerError = new Error("fixture process launch failure");
  const values = [
    ok({ mode: "logged_in" }),
    ok({ mode: "logged_in", session: "demo-prefix" }),
    { ...failed(), stdout: JSON.stringify({ mode: "anonymous" }) },
    { code: null, stdout: "", stderr: "" },
    runnerError,
    ok({ mode: "unexpected" }),
    ok({ mode: "anonymous" }),
  ];
  const account = createHostedAccount(async () => {
    const result = values.shift();
    if (result === runnerError) throw runnerError;
    return result;
  });
  await assert.rejects(account.whoami(), /could not verify the saved session.*retry/i);
  await assert.rejects(account.whoami(), /could not verify the saved session.*retry/i);
  await assert.rejects(account.whoami(), /account status is unavailable.*exited 1.*retry/i);
  await assert.rejects(account.whoami(), /account status check was interrupted.*retry/i);
  await assert.rejects(account.whoami(), /could not run OfficeCLI.*retry/i);
  await assert.rejects(account.whoami(), /Invalid officecli whoami JSON/);
  assert.deepEqual(await account.whoami(), { mode: "anonymous" });
});

test("queries live quota and preserves absent, exhausted and negative balances", async () => {
  const values = [
    ok({ mode: "anonymous", hosted_credit_balance: null, anonymous_credit: { available: 0, reserved: 3, balance: 3 } }),
    ok(quota(0)),
    ok(quota(-7)),
    ok({ mode: "api_key", paid_key: { prefix: "fixture", total: 8, used: 7, remaining: 1 } }),
    failed(), ok({ mode: "logged_in", hosted_credit_balance: "4" }), ok({ ...quota(10), mode: "future_mode" }),
  ];
  const account = createHostedAccount(async args => {
    assert.deepEqual(args, ["auth", "status", "--json"]);
    return values.shift();
  });
  const anonymous = await account.status();
  assert.deepEqual([
    anonymous.mode, anonymous.hostedCreditBalance, anonymous.anonymousCreditAvailable,
    anonymous.anonymousCreditReserved, anonymous.anonymousCreditBalance,
  ], ["anonymous", null, 0, 3, 3]);
  assert.equal((await account.status()).hostedCreditBalance, 0);
  assert.equal((await account.status()).hostedCreditBalance, -7);
  const paid = await account.status();
  assert.deepEqual([paid.mode, paid.paidEntitlement, paid.paidKeyPrefix, paid.paidKeyTotal, paid.paidKeyUsed, paid.paidKeyRemaining],
    ["api_key", false, "fixture", 8, 7, 1]);
  await assert.rejects(account.status(), /credit status is unavailable/);
  await assert.rejects(account.status(), /Invalid officecli auth status JSON/);
  await assert.rejects(account.status(), /Invalid officecli auth status JSON/);
});

test("coalesces pending entitlement queries, retries a failure immediately and caches only successes", async () => {
  let clock = 0;
  let count = 0;
  const account = createHostedAccount(async () => ++count === 1 ? failed() : ok(quota(count)), { now: () => clock });
  const first = account.cachedStatus();
  assert.equal(account.cachedStatus(), first);
  await assert.rejects(first, /credit status is unavailable/);
  assert.equal((await account.cachedStatus()).hostedCreditBalance, 2);
  assert.equal((await account.status()).hostedCreditBalance, 3);
  clock = 59_999;
  assert.equal((await account.cachedStatus()).hostedCreditBalance, 2);
  assert.equal(count, 3);
  clock = 60_000;
  assert.equal((await account.cachedStatus()).hostedCreditBalance, 4);
  account.invalidate();
  assert.equal((await account.cachedStatus()).hostedCreditBalance, 5);
});

test("redeem and logout invalidate cached status only when the command succeeds", async () => {
  let balance = 0;
  let rejectMutation = true;
  const commands = [];
  const account = createHostedAccount(async args => {
    commands.push(args);
    if (args[0] === "auth") return ok(quota(balance));
    if (args[0] === "redeem") return rejectMutation
      ? failed("Redeem failed: this redemption code has expired\nignored")
      : ok({ ...cliReceipt, access_token: "unexpected-field" });
    if (args[0] === "invite") return ok({ invite_code: " FIXTURE " });
    return rejectMutation ? failed() : { code: 0, stdout: "", stderr: "" };
  });
  await account.cachedStatus();
  await assert.rejects(account.redeem(" "), /redemption code/);
  await assert.rejects(account.redeem(" TEST-CODE "), { message: "this redemption code has expired" });
  await assert.rejects(account.logout(), /logout failed/);
  assert.deepEqual(await account.invite(), { invite_code: "FIXTURE" });
  balance = 10;
  assert.equal((await account.cachedStatus()).hostedCreditBalance, 0);
  rejectMutation = false;
  assert.deepEqual(await account.redeem(" TEST-CODE "), receipt);
  assert.equal((await account.cachedStatus()).hostedCreditBalance, 10);
  balance = 0;
  await account.logout();
  assert.equal((await account.cachedStatus()).hostedCreditBalance, 0);
  assert.deepEqual(commands, [
    ["auth", "status", "--json"], ["redeem", "--json", "--source", "desktop", "TEST-CODE"], ["logout"], ["invite", "--json"],
    ["redeem", "--json", "--source", "desktop", "TEST-CODE"], ["auth", "status", "--json"], ["logout"],
    ["auth", "status", "--json"],
  ]);
});

test("sanitizes runner and CLI errors and validates redemption receipts", async () => {
  const raw = "test-private-diagnostic";
  const values = [
    new Error(raw), failed(raw), ok({ ...quota(10), hosted_credit_balance: raw }),
    new Error(raw), failed(`Redeem failed: ${raw}`), ok({ ...cliReceipt, code: raw }),
    ok({ ...cliReceipt, credit_amount: -1 }), ok({ ...cliReceipt, redeemed_at: raw }),
    ok({ ...cliReceipt, expires_at: raw }),
    ok({ ...cliReceipt, new_balance: -2, expires_at: null }),
  ];
  const account = createHostedAccount(async () => {
    const value = values.shift();
    if (value instanceof Error) throw value;
    return value;
  });
  await assert.rejects(account.status(), /credit status is unavailable.*retry/);
  await assert.rejects(account.status(), /credit status is unavailable.*retry/);
  await assert.rejects(account.status(), { message: "Invalid officecli auth status JSON response" });
  await assert.rejects(account.redeem("TEST-CODE"), /could not redeem the code.*before retrying/);
  await assert.rejects(account.redeem("TEST-CODE"), /could not redeem the code.*before retrying/);
  for (let i = 0; i < 4; i++) {
    await assert.rejects(account.redeem("TEST-CODE"), { message: "Invalid officecli redeem JSON response" });
  }
  assert.deepEqual(await account.redeem("test-code"), { ...receipt, new_balance: -2, expires_at: null });
});

test("does not repopulate cache from a quota result still outstanding at redemption", async () => {
  const old = Promise.withResolvers();
  let queries = 0;
  const account = createHostedAccount(async args =>
    args[0] === "redeem" ? ok(cliReceipt) : ++queries === 1 ? old.promise : ok(quota(10)));
  const before = account.cachedStatus();
  await account.redeem("TEST-CODE");
  assert.equal((await account.cachedStatus()).hostedCreditBalance, 10);
  old.resolve(ok(quota(0)));
  assert.equal((await before).hostedCreditBalance, 0);
  assert.equal((await account.cachedStatus()).hostedCreditBalance, 10);
  assert.equal(queries, 2);
});

test("publishes a complete OAuth URL before the CLI finishes and invalidates on success", async () => {
  const exit = Promise.withResolvers();
  const success = Promise.withResolvers();
  const events = [];
  let options;
  let balance = 0;
  const account = createHostedAccount(async (args, opts) => {
    if (args[0] === "auth") return ok(quota(balance));
    assert.deepEqual(args, ["login", "--invite", "TEST-INVITE"]);
    options = opts;
    return exit.promise;
  });
  account.onVerification(event => {
    events.push(event);
    if (event.type === "success") success.resolve();
  });
  await account.cachedStatus();
  const started = account.beginVerification({ flowId: "flow", inviteCode: " TEST-INVITE " });
  assert.equal(account.beginVerification(), started);
  await Promise.resolve();
  assert.equal(options.env.OFFICECLI_NO_BROWSER, "1");
  assert.equal(options.env.OFFICECLI_LOGIN_CLIENT, "officedex");
  options.onStdout(`Verify at ${verify.slice(0, -2)}`);
  assert.deepEqual(events, []);
  options.onStdout(`${verify.slice(-2)}\n`);
  const { url } = await started;
  assert.deepEqual(Object.fromEntries(new URL(url).searchParams), { user_code: "TEST", invite: "sample+1", client: "officedex" });
  assert.deepEqual(events, [{ flowId: "flow", type: "url", url }]);
  balance = 12;
  assert.equal((await account.cachedStatus()).hostedCreditBalance, 0);
  exit.resolve({ code: 0, stdout: "", stderr: "" });
  await success.promise;
  assert.deepEqual(events.slice(1), [{ flowId: "flow", type: "exit", code: 0 }, { flowId: "flow", type: "success" }]);
  assert.equal((await account.cachedStatus()).hostedCreditBalance, 12);
});

test("uses only the selected platform's HTTPS device verification URL", async () => {
  const unrelated = [
    verify,
    "http://officecli.shimodev.com/api/cli/login/verify?user_code=TEST",
    "https://other.example.test/api/cli/login/verify?user_code=TEST",
    "https://officecli.shimodev.com/app/login?return_to=/api/cli/login/complete",
    "https://officecli.shimodev.com/api/cli/login/verify",
    "https://officecli.shimodev.com:8443/api/cli/login/verify?user_code=TEST",
    "http://other.example.test/?next=https://officecli.shimodev.com/api/cli/login/verify?user_code=TEST",
  ].join("\n") + "\n";
  const selected = "https://officecli.shimodev.com/api/cli/login/verify?user_code=DEV&client=cli";
  let accepted = false;
  const events = [];
  const account = createHostedAccount(async (_args, { onPlatformOrigin, onStdout }) => {
    onPlatformOrigin("https://officecli.shimodev.com");
    onStdout(unrelated);
    assert.ok(events.every(event => event.type !== "url"));
    return { code: 0, stdout: unrelated + (accepted ? selected : ""), stderr: "" };
  });
  account.onVerification(event => events.push(event));
  await assert.rejects(account.beginVerification(), /exited without a verification URL/);
  assert.deepEqual(events.splice(0).map(event => event.type), ["exit", "failure"]);
  accepted = true;
  assert.deepEqual(await account.beginVerification(), { url: selected.replace("client=cli", "client=officedex") });
  assert.deepEqual(events.map(event => event.type), ["url", "exit", "success"]);
});

test("handles OAuth failures, cancellation, and a retry after the child exits", async () => {
  let runCount = 0;
  const events = [];
  const account = createHostedAccount(async (args, { signal }) => {
    assert.deepEqual(args, ["login"]);
    if (++runCount === 1) return failed("do not return raw output");
    if (runCount === 2) {
      return new Promise(resolve => signal.addEventListener("abort", () => resolve(failed()), { once: true }));
    }
    return { code: 0, stdout: `Visit ${verify}`, stderr: "" };
  });
  account.onVerification(event => events.push(event));
  await assert.rejects(account.beginVerification(), /officecli login failed/);
  assert.deepEqual(events.map(event => event.type), ["exit", "failure"]);

  const canceled = assert.rejects(account.beginVerification({ flowId: "cancel" }), /canceled/);
  await Promise.resolve();
  await Promise.all([account.cancelLogin(), account.cancelLogin()]);
  await canceled;
  assert.deepEqual(events.slice(2), [{ type: "exit", code: null, flowId: "cancel" }]);

  assert.match((await account.beginVerification()).url, /client=officedex/);
  assert.deepEqual(events.map(event => event.type), ["exit", "failure", "exit", "url", "exit", "success"]);
});

test("emits one terminal failure when verification times out and the CLI subsequently exits", async () => {
  const finish = Promise.withResolvers();
  let signal;
  const events = [];
  const account = createHostedAccount(async (_args, options) => {
    signal = options.signal;
    options.onStdout("https://other.example.test/api/cli/login/verify?user_code=TEST\n");
    return finish.promise;
  }, { loginUrlTimeoutMs: 10 });
  account.onVerification(event => events.push(event));
  await assert.rejects(account.beginVerification({ flowId: "timeout" }), /did not print a verification URL/);
  assert.ok(signal.aborted);
  const cancel = account.cancelLogin();
  finish.resolve({ code: 0, stdout: verify, stderr: "" });
  await cancel;
  assert.deepEqual(events, [{ type: "failure", message: "officecli login did not print a verification URL", flowId: "timeout" }]);
});

test("decodes prose whoami and auth status outputs from older OfficeCLI binaries", async () => {
  const outputs = [
    {
      code: 0,
      stdout: [
        "Mode: logged in",
        "User ID: 84",
        "Email: reader@example.test",
        "Session: ocli_sess_demo",
        "Expires at: 2027-05-29T10:32:36Z",
      ].join("\n"),
      stderr: "",
    },
    { code: 0, stdout: "Mode: logged in (unverified, session validation failed)\n", stderr: "" },
    { code: 0, stdout: "Mode: logged out (saved CLI session is invalid or expired)\n", stderr: "" },
    { code: 0, stdout: "Mode: anonymous credit\n", stderr: "" },
    { code: 0, stdout: "Mode: API key\nCurrent access mode: external\n", stderr: "" },
    { code: 0, stdout: "unrecognized output\n", stderr: "" },
    {
      code: 0,
      stdout: [
        "Current access mode: hosted",
        "Current plan: Pro",
        "Paid entitlement: false",
        "",
        "Quota summary",
        "Account hosted credits: 9624",
        "Reward quota remaining: 3",
        "API key: none configured",
        "Access checks enabled: true",
        "Account session configured: true",
        "API key configured: false",
      ].join("\n"),
      stderr: "",
    },
    {
      code: 0,
      stdout: [
        "Current access mode: hosted",
        "Paid entitlement: true",
        "Account hosted credits: balance -7; 7 outstanding",
        "Anonymous credit balance (this device): 10 available / 2 reserved / 12 total",
        "Reward quota remaining: 0",
        "Paid quota on current key (ocli_paid): 100 total / 15 used / 85 remaining",
        "Account session configured: false",
        "API key configured: true",
      ].join("\n"),
      stderr: "",
    },
    { code: 0, stdout: "not a status report\n", stderr: "" },
  ];
  const account = createHostedAccount(async () => outputs.shift());
  assert.deepEqual(await account.whoami(), {
    mode: "logged_in", userId: "84", email: "reader@example.test", expiresAt: "2027-05-29T10:32:36Z",
  });
  await assert.rejects(account.whoami(), /could not verify the saved session.*retry/i);
  assert.deepEqual(await account.whoami(), { mode: "anonymous" });
  assert.deepEqual(await account.whoami(), { mode: "anonymous" });
  assert.deepEqual(await account.whoami(), { mode: "api_key" });
  await assert.rejects(account.whoami(), /Invalid officecli whoami JSON/);

  const hosted = await account.status();
  assert.deepEqual(hosted, {
    mode: "logged_in",
    accessMode: "hosted",
    planName: "Pro",
    paidEntitlement: false,
    hostedCreditBalance: 9624,
    anonymousCreditAvailable: null,
    anonymousCreditReserved: null,
    anonymousCreditBalance: null,
    rewardRemaining: 3,
    paidKeyPrefix: "",
    paidKeyTotal: 0,
    paidKeyUsed: 0,
    paidKeyRemaining: 0,
  });

  const paid = await account.status();
  assert.deepEqual(paid, {
    mode: "api_key",
    accessMode: "hosted",
    planName: "",
    paidEntitlement: true,
    hostedCreditBalance: -7,
    anonymousCreditAvailable: 10,
    anonymousCreditReserved: 2,
    anonymousCreditBalance: 12,
    rewardRemaining: 0,
    paidKeyPrefix: "ocli_paid",
    paidKeyTotal: 100,
    paidKeyUsed: 15,
    paidKeyRemaining: 85,
  });

  await assert.rejects(account.status(), /Invalid officecli auth status JSON/);
});
