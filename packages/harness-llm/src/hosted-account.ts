import type { VerificationEvent } from "../../contracts/src/services";

export interface OfficeCliRunOptions {
  env?: Readonly<Record<string, string>>;
  signal?: AbortSignal;
  /** UTF-8 stdout chunks in order, delivered before the result settles. */
  onStdout?: (chunk: string) => void;
  /** Report the runner's selected platform before launching a non-default login. */
  onPlatformOrigin?: (origin: string) => void;
}

export type OfficeCliRunner = (args: string[], options?: OfficeCliRunOptions) => Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
}>;

type Mode = "anonymous" | "logged_in" | "api_key";
type Report = Record<string, unknown>;

export interface HostedIdentity {
  mode: Mode;
  userId?: string;
  email?: string;
  expiresAt?: string;
}

export interface HostedCreditStatus {
  mode: Mode;
  accessMode: string;
  planName: string;
  paidEntitlement: boolean;
  hostedCreditBalance: number | null;
  anonymousCreditAvailable: number | null;
  anonymousCreditReserved: number | null;
  anonymousCreditBalance: number | null;
  rewardRemaining: number;
  paidKeyPrefix: string;
  paidKeyTotal: number;
  paidKeyUsed: number;
  paidKeyRemaining: number;
}

export interface HostedRedeemResult {
  credit_amount: number;
  new_balance: number;
  redeemed_at: string;
  expires_at?: string | null;
}

const loginEnv = { OFFICECLI_NO_BROWSER: "1", OFFICECLI_LOGIN_CLIENT: "officedex" };
const defaultPlatformOrigin = "https://platform.officecli.io";
const devPlatformOrigin = "https://officecli.shimodev.com";
const creditStatusUnavailable = "OfficeCLI credit status is unavailable. Check your connection and retry.";
const redeemUnavailable = "OfficeCLI could not redeem the code. Check your connection and credit balance before retrying.";
const redeemErrors = new Set([
  "redemption code not found",
  "this redemption code is currently disabled",
  "this redemption code has expired",
  "this redemption code has been fully redeemed",
  "you have already redeemed this code",
  "redemption code is required",
  "you must log in first. Run: officecli login",
]);
const cliEnv = {
  OFFICECLI_SKIP_SKILL_PREFLIGHT: "1",
  OFFICECLI_SKIP_PUBLISH_SETUP: "1",
  OFFICECLI_SKIP_UPDATE_CHECK: "1",
};

function malformed(command: string) {
  return new Error(`Invalid officecli ${command} JSON response`);
}

function report(value: unknown, command: string): Report {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw malformed(command);
  return value as Report;
}

function parse(stdout: string, command: string) {
  let value: unknown;
  try { value = JSON.parse(stdout); }
  catch { throw malformed(command); }
  return report(value, command);
}

function optionalText(value: unknown, command: string): string | undefined {
  if (value == null) return undefined;
  if (typeof value !== "string") throw malformed(command);
  return value.trim() || undefined;
}

function integer(value: unknown, command: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw malformed(command);
  return value;
}

function mode(value: unknown, command: string): Mode {
  const name = optionalText(value, command);
  if (name === "anonymous" || name === "logged_in" || name === "api_key") return name;
  throw malformed(command);
}

function safeTextInteger(raw: string, command: string): number {
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) throw malformed(command);
  return value;
}

function decodeWhoamiText(stdout: string): HostedIdentity {
  const lines = stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const modeLine = lines.find(line => /^Mode:\s*/i.test(line));
  if (!modeLine) throw malformed("whoami");
  const rawMode = modeLine.replace(/^Mode:\s*/i, "").trim();
  if (/^logged in\s*\(unverified\b/i.test(rawMode)) {
    throw new Error("OfficeCLI could not verify the saved session. Check your connection and retry.");
  }
  if (/^api key$/i.test(rawMode)) return { mode: "api_key" };
  if (/^(?:anonymous\b|logged out\b)/i.test(rawMode)) return { mode: "anonymous" };
  if (/^logged in$/i.test(rawMode)) {
    const field = (prefix: RegExp) => lines.find(line => prefix.test(line))?.replace(prefix, "").trim() || undefined;
    const userId = field(/^User ID:\s*/i);
    if (!userId) {
      throw new Error("OfficeCLI could not verify the saved session. Check your connection and retry.");
    }
    const email = field(/^Email:\s*/i);
    const expiresAt = field(/^Expires at:\s*/i);
    return { mode: "logged_in", userId, ...(email && { email }), ...(expiresAt && { expiresAt }) };
  }
  throw malformed("whoami");
}

function decodeStatusText(stdout: string): HostedCreditStatus {
  const command = "auth status";
  const lines = stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const field = (prefix: RegExp) => lines.find(line => prefix.test(line))?.replace(prefix, "").trim();
  const accessMode = field(/^Current access mode:\s*/i);
  if (accessMode === undefined) throw malformed(command);
  const planName = field(/^Current plan:\s*/i) ?? "";
  const paidEntitlement = field(/^Paid entitlement:\s*/i)?.toLowerCase() === "true";
  const sessionConfigured = field(/^Account session configured:\s*/i)?.toLowerCase() === "true";
  const apiKeyConfigured = field(/^API key configured:\s*/i)?.toLowerCase() === "true";

  let hostedCreditBalance: number | null = null;
  const hostedLine = field(/^Account hosted credits:\s*/i);
  if (hostedLine !== undefined) {
    const match = hostedLine.match(/^(?:balance\s+)?(-?\d+)\b/i);
    if (!match) throw malformed(command);
    hostedCreditBalance = safeTextInteger(match[1], command);
  }

  let anonymousCreditAvailable: number | null = null;
  let anonymousCreditReserved: number | null = null;
  let anonymousCreditBalance: number | null = null;
  const anonLine = field(/^Anonymous credit balance(?:\s*\([^)]*\))?:\s*/i);
  if (anonLine !== undefined) {
    const match = anonLine.match(/^(-?\d+)\s+available\s*\/\s*(-?\d+)\s+reserved\s*\/\s*(-?\d+)\s+total\b/i);
    if (!match) throw malformed(command);
    anonymousCreditAvailable = safeTextInteger(match[1], command);
    anonymousCreditReserved = safeTextInteger(match[2], command);
    anonymousCreditBalance = safeTextInteger(match[3], command);
  }

  let rewardRemaining = 0;
  const rewardLine = field(/^Reward quota remaining:\s*/i);
  if (rewardLine !== undefined) {
    const match = rewardLine.match(/^(-?\d+)\b/);
    if (!match) throw malformed(command);
    rewardRemaining = safeTextInteger(match[1], command);
  }

  let paidKeyPrefix = "";
  let paidKeyTotal = 0;
  let paidKeyUsed = 0;
  let paidKeyRemaining = 0;
  const paidLine = lines.find(line => /^Paid quota on current key\s*\(/i.test(line));
  if (paidLine) {
    const match = paidLine.match(/^Paid quota on current key\s*\(([^)]+)\):\s*(\d+)\s+total\s*\/\s*(\d+)\s+used\s*\/\s*(\d+)\s+remaining\b/i);
    if (!match) throw malformed(command);
    paidKeyPrefix = match[1].trim();
    paidKeyTotal = safeTextInteger(match[2], command);
    paidKeyUsed = safeTextInteger(match[3], command);
    paidKeyRemaining = safeTextInteger(match[4], command);
  }

  return {
    mode: apiKeyConfigured ? "api_key" : sessionConfigured ? "logged_in" : "anonymous",
    accessMode,
    planName,
    paidEntitlement,
    hostedCreditBalance,
    anonymousCreditAvailable,
    anonymousCreditReserved,
    anonymousCreditBalance,
    rewardRemaining,
    paidKeyPrefix,
    paidKeyTotal,
    paidKeyUsed,
    paidKeyRemaining,
  };
}

function decodeStatus(stdout: string): HostedCreditStatus {
  const command = "auth status";
  if (!stdout.trimStart().startsWith("{")) return decodeStatusText(stdout);
  const value = parse(stdout, command);
  const anonymous = value.anonymous_credit == null ? {} : report(value.anonymous_credit, command);
  const paid = value.paid_key == null ? {} : report(value.paid_key, command);
  const count = (value: unknown) => value == null ? null : integer(value, command);
  if (value.paid_entitlement != null && typeof value.paid_entitlement !== "boolean") throw malformed(command);
  return {
    mode: mode(value.mode, command),
    accessMode: optionalText(value.access_mode, command) ?? "",
    planName: optionalText(value.plan_name, command) ?? "",
    paidEntitlement: value.paid_entitlement === true,
    hostedCreditBalance: count(value.hosted_credit_balance),
    anonymousCreditAvailable: count(anonymous.available),
    anonymousCreditReserved: count(anonymous.reserved),
    anonymousCreditBalance: count(anonymous.balance),
    rewardRemaining: count(value.reward_remaining) ?? 0,
    paidKeyPrefix: optionalText(paid.prefix, command) ?? "",
    paidKeyTotal: count(paid.total) ?? 0,
    paidKeyUsed: count(paid.used) ?? 0,
    paidKeyRemaining: count(paid.remaining) ?? 0,
  };
}

function verificationUrl(output: string, origin: string, final = false) {
  // Wait for a delimiter so a URL split across stdout chunks cannot reach the browser truncated.
  const candidates = output.matchAll(/(?:^|[\s<>"'`])(https?:\/\/[^\s<>"'`]+)/gi);
  for (const match of candidates) {
    if (!final && match.index + match[0].length === output.length) continue;
    try {
      const url = new URL(match[1]);
      if (url.protocol !== "https:" || url.origin !== origin || url.username || url.password || url.hash ||
          url.pathname !== "/api/cli/login/verify" || !url.searchParams.get("user_code")?.trim()) continue;
      url.searchParams.set("client", "officedex");
      return url.href;
    } catch {
      continue;
    }
  }
}

function receiptDate(raw: unknown): string {
  if (typeof raw !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(raw) ||
      !Number.isFinite(Date.parse(raw))) throw malformed("redeem");
  return raw;
}

export function createHostedAccount(run: OfficeCliRunner, {
  now = Date.now, creditTtlMs = 60_000, loginUrlTimeoutMs = 30_000,
} = {}) {
  let cached: { expires: number; value: Promise<HostedCreditStatus> } | undefined;
  let login: {
    url: Promise<{ url: string }>;
    done: Promise<void>;
    cancel: () => void;
  } | undefined;
  const listeners = new Set<(event: VerificationEvent) => void>();

  function emit(event: VerificationEvent) {
    for (const listener of [...listeners]) {
      try { listener(event); }
      catch { /* An observer cannot interrupt the CLI lifecycle. */ }
    }
  }

  function invalidate() { cached = undefined; }

  async function whoami(): Promise<HostedIdentity> {
    let result;
    try {
      result = await run(["whoami", "--json"], { env: { ...cliEnv } });
    } catch {
      throw new Error("Could not run OfficeCLI to check account status. Make sure OfficeCLI is available and retry.");
    }
    if (result.code === null) throw new Error("OfficeCLI account status check was interrupted. Retry the check.");
    if (result.code !== 0) {
      throw new Error(`OfficeCLI account status is unavailable (whoami exited ${result.code}). Check your connection and retry.`);
    }
    if (!result.stdout.trimStart().startsWith("{")) return decodeWhoamiText(result.stdout);
    const value = parse(result.stdout, "whoami");
    const reportedMode = mode(value.mode, "whoami");
    if (reportedMode === "anonymous" || reportedMode === "api_key") return { mode: reportedMode };

    // OfficeCLI reports a bare logged_in mode when validation of the saved session fails.
    const userId = optionalText(value.user_id, "whoami");
    if (!userId) {
      throw new Error("OfficeCLI could not verify the saved session. Check your connection and retry.");
    }
    const email = optionalText(value.email, "whoami");
    const expiresAt = optionalText(value.expires_at, "whoami");
    return { mode: reportedMode, userId, ...(email && { email }), ...(expiresAt && { expiresAt }) };
  }

  async function status(): Promise<HostedCreditStatus> {
    let result;
    try {
      result = await run(["auth", "status", "--json"], { env: { ...cliEnv } });
    } catch {
      throw new Error(creditStatusUnavailable);
    }
    if (result.code !== 0) throw new Error(creditStatusUnavailable);
    return decodeStatus(result.stdout);
  }

  function cachedStatus() {
    if (cached && now() < cached.expires) return cached.value;
    const entry = {
      expires: Infinity,
      value: status().then(value => {
        entry.expires = now() + creditTtlMs;
        return value;
      }, error => {
        if (cached === entry) cached = undefined;
        throw error;
      }),
    };
    cached = entry;
    return entry.value;
  }

  function beginVerification({ inviteCode, flowId }: { inviteCode?: string; flowId?: string } = {}) {
    if (login) return login.url;
    const invite = inviteCode?.trim();
    if (invite?.startsWith("-")) return Promise.reject(new Error("Invalid invite code"));
    const controller = new AbortController();
    let resolveUrl!: (value: { url: string }) => void;
    let rejectUrl!: (error: Error) => void;
    const url = new Promise<{ url: string }>((resolve, reject) => {
      resolveUrl = resolve;
      rejectUrl = reject;
    });
    let published = false;
    let output = "";
    let platformOrigin = defaultPlatformOrigin;
    const notify = (event: VerificationEvent) => emit({ ...event, ...(flowId === undefined ? {} : { flowId }) });
    function publish(value?: string) {
      if (!value || published || controller.signal.aborted) return;
      published = true;
      clearTimeout(timer);
      resolveUrl({ url: value });
      notify({ type: "url", url: value });
    }
    function stop(error: Error, terminal: VerificationEvent) {
      if (controller.signal.aborted) return;
      clearTimeout(timer);
      rejectUrl(error);
      controller.abort(error);
      notify(terminal);
    }
    const timer = setTimeout(() => {
      const error = new Error("officecli login did not print a verification URL");
      stop(error, { type: "failure", message: error.message });
    }, loginUrlTimeoutMs);

    const done = Promise.resolve().then(async () => {
      let code: number | null = null;
      let failure: string | undefined;
      try {
        if (controller.signal.aborted) return;
        const result = await run(invite ? ["login", "--invite", invite] : ["login"], {
          env: { ...cliEnv, ...loginEnv },
          signal: controller.signal,
          onPlatformOrigin(origin) {
            if (output || published || (origin !== defaultPlatformOrigin && origin !== devPlatformOrigin)) {
              throw new Error("Invalid OfficeCLI login platform");
            }
            platformOrigin = origin;
          },
          onStdout(chunk) {
            if (published || controller.signal.aborted) return;
            output = (output + chunk).slice(-32_768);
            publish(verificationUrl(output, platformOrigin));
          },
        });
        code = result.code;
        if (controller.signal.aborted) return;
        publish(verificationUrl(result.stdout || output, platformOrigin, true));
        if (controller.signal.aborted) return;
        if (code !== 0) failure = "officecli login failed";
        else if (!published) failure = "officecli login exited without a verification URL";
        else invalidate();
      } catch {
        if (controller.signal.aborted) return;
        failure = "officecli login failed";
      } finally {
        clearTimeout(timer);
        login = undefined;
      }
      if (failure) rejectUrl(new Error(failure));
      notify({ type: "exit", code });
      notify(failure ? { type: "failure", message: failure } : { type: "success" });
    });
    login = { url, done, cancel: () => stop(new Error("officecli login canceled"), { type: "exit", code: null }) };
    return url;
  }

  async function cancelLogin() {
    const active = login;
    active?.cancel();
    await active?.done;
  }

  return {
    beginVerification,
    cancelLogin,
    onVerification(listener: (event: VerificationEvent) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    whoami,
    status,
    cachedStatus,
    invalidate,
    async logout() {
      await cancelLogin();
      const result = await run(["logout"], { env: { ...cliEnv } });
      if (result.code !== 0) throw new Error("officecli logout failed");
      invalidate();
    },
    async redeem(input: string): Promise<HostedRedeemResult> {
      const code = input.trim();
      if (!code) throw new Error("A redemption code is required");
      if (!/^[A-Za-z0-9_-]{4,64}$/.test(code) || code.startsWith("-")) throw new Error("Invalid redemption code format");
      let result;
      try {
        result = await run(["redeem", "--json", "--source", "desktop", code], { env: { ...cliEnv } });
      } catch {
        throw new Error(redeemUnavailable);
      }
      if (result.code !== 0) {
        const line = (result.stderr.trim() || result.stdout.trim()).split(/\r?\n/, 1)[0];
        const reason = line.replace(/^Redeem failed:\s*/, "").trim();
        throw new Error(redeemErrors.has(reason) ? reason : redeemUnavailable);
      }
      // The process has changed account state even if a newer CLI's report cannot be decoded.
      invalidate();
      const value = parse(result.stdout, "redeem");
      const resultCode = optionalText(value.code, "redeem");
      const amount = integer(value.credit_amount, "redeem");
      if (resultCode?.toUpperCase() !== code.toUpperCase() || amount <= 0) throw malformed("redeem");
      return {
        credit_amount: amount,
        new_balance: integer(value.new_balance, "redeem"),
        redeemed_at: receiptDate(value.redeemed_at),
        ...(value.expires_at === undefined ? {} :
          { expires_at: value.expires_at === null ? null : receiptDate(value.expires_at) }),
      };
    },
    async invite() {
      const result = await run(["invite", "--json"], { env: { ...cliEnv } });
      if (result.code !== 0) throw new Error("officecli invite unavailable");
      const code = optionalText(parse(result.stdout, "invite").invite_code, "invite");
      if (!code) throw malformed("invite");
      return { invite_code: code };
    },
  };
}
