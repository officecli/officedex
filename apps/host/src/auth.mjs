import { createHostedAccount } from "../../../packages/harness-llm/src/hosted-account.ts";
import { officeCliRunner } from "../../../packages/harness-llm/src/hosted-runtime.mjs";
import { resolveHostOfficeCli } from "./hosted-model.mjs";

const accountModes = {
  anonymous: "anonymous",
  logged_in: "account",
  api_key: "external",
};

const authRoutes = new Map([
  ["/v1/auth/whoami", "GET"],
  ["/v1/auth/credits", "GET"],
  ["/v1/auth/login", "POST"],
  ["/v1/auth/login/status", "GET"],
  ["/v1/auth/login/cancel", "POST"],
  ["/v1/auth/logout", "POST"],
  ["/v1/auth/redeem", "POST"],
  ["/v1/auth/invite", "GET"],
]);

function mapCredit(status) {
  const balance = status.hostedCreditBalance ?? status.anonymousCreditBalance;
  const available = status.hostedCreditBalance ?? status.anonymousCreditAvailable;
  return {
    displayMode: balance === null ? "quota" : "balance",
    used: balance === null ? status.paidKeyUsed : 0,
    total: balance ?? status.paidKeyTotal,
    planLabel: status.planName,
    balance,
    available,
    rewardRemaining: status.rewardRemaining,
    paidEntitlement: status.paidEntitlement,
    exhausted: available !== null && available <= 0 && status.rewardRemaining <= 0 && status.paidKeyRemaining <= 0,
  };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function createHostAuth({ account: providedAccount, env = process.env } = {}) {
  let cachedAccount = providedAccount;
  let cachedIdentity;
  let detachVerification;
  let activeFlowId;
  const flowOutcomes = new Map();

  function rememberOutcome(flowId, event) {
    if (!flowId) return;
    // Prefer terminal success/failure over the preceding exit event emitted on the same tick.
    const existing = flowOutcomes.get(flowId);
    if (existing && (existing.type === "success" || existing.type === "failure") && event.type === "exit") return;
    flowOutcomes.delete(flowId);
    flowOutcomes.set(flowId, event);
    if (flowOutcomes.size > 16) flowOutcomes.delete(flowOutcomes.keys().next().value);
  }

  function attach(account) {
    detachVerification?.();
    detachVerification = account.onVerification(event => {
      const flowId = event.flowId ?? activeFlowId;
      if (!flowId) return;
      if (event.type === "success" || event.type === "failure") {
        rememberOutcome(flowId, { ...event, flowId });
        if (activeFlowId === flowId) activeFlowId = undefined;
      } else if (event.type === "exit" && event.code !== 0) {
        rememberOutcome(flowId, { ...event, flowId });
        if (activeFlowId === flowId) activeFlowId = undefined;
      }
    });
  }

  if (cachedAccount) attach(cachedAccount);

  function resolveAccount() {
    if (providedAccount) return providedAccount;
    const location = resolveHostOfficeCli(env);
    const nextIdentity = JSON.stringify([location.binary, location.configPath, location.baseUrl]);
    if (nextIdentity !== cachedIdentity || !cachedAccount) {
      const launch = officeCliRunner(location.binary, {
        ...location.cliEnv,
        OFFICE_CLI_CONFIG: location.configPath,
        OFFICE_CLI_LICENSE_BASE_URL: location.baseUrl,
      });
      cachedAccount = createHostedAccount(async (args, options) => {
        options?.onPlatformOrigin?.(location.baseUrl);
        return launch(args, options);
      });
      cachedIdentity = nextIdentity;
      attach(cachedAccount);
    }
    return cachedAccount;
  }

  return {
    invalidate() {
      cachedAccount?.invalidate?.();
    },
    async close() {
      detachVerification?.();
      detachVerification = undefined;
      activeFlowId = undefined;
      await cachedAccount?.cancelLogin?.().catch(() => {});
    },
    async route({ method, pathname, searchParams, body }) {
      const expectedMethod = authRoutes.get(pathname);
      if (!expectedMethod) return;
      if (method !== expectedMethod) return { status: 405 };

      if (pathname === "/v1/auth/login/status") {
        const flowId = searchParams?.get("flowId")?.trim();
        if (!flowId) return { status: 400 };
        return { status: 200, body: flowOutcomes.get(flowId) ?? null };
      }

      if (pathname === "/v1/auth/login") {
        if (body !== undefined && !isPlainObject(body)) return { status: 400 };
        const rawFlowId = body?.flowId;
        const rawInvite = body?.inviteCode;
        if (rawFlowId !== undefined && (typeof rawFlowId !== "string" || !rawFlowId.trim())) return { status: 400 };
        if (rawInvite !== undefined && typeof rawInvite !== "string") return { status: 400 };
        const flowId = rawFlowId?.trim();
        try {
          const account = resolveAccount();
          if (activeFlowId && activeFlowId !== flowId) await account.cancelLogin();
          if (flowId) {
            flowOutcomes.delete(flowId);
            activeFlowId = flowId;
          }
          const result = await account.beginVerification({
            ...(flowId && { flowId }),
            ...(rawInvite !== undefined && { inviteCode: rawInvite }),
          });
          return { status: 200, body: { url: result.url } };
        } catch (error) {
          if (flowId && activeFlowId === flowId) activeFlowId = undefined;
          return { status: error?.message === "Invalid invite code" ? 400 : 503 };
        }
      }

      if (pathname === "/v1/auth/login/cancel") {
        if (body !== undefined && !isPlainObject(body)) return { status: 400 };
        const flowId = typeof body?.flowId === "string" ? body.flowId.trim() : undefined;
        try {
          if (cachedAccount) await cachedAccount.cancelLogin();
          if (!flowId || activeFlowId === flowId) activeFlowId = undefined;
          if (flowId) flowOutcomes.delete(flowId);
          return { status: 204 };
        } catch {
          return { status: 503 };
        }
      }

      if (pathname === "/v1/auth/whoami") {
        try {
          const identity = await resolveAccount().whoami();
          const mode = accountModes[identity.mode];
          if (!mode) return { status: 503 };
          return {
            status: 200,
            body: {
              mode,
              ...(identity.email && { email: identity.email }),
              ...(identity.userId && { userId: identity.userId }),
            },
          };
        } catch {
          return { status: 503 };
        }
      }

      if (pathname === "/v1/auth/credits") {
        try {
          return { status: 200, body: mapCredit(await resolveAccount().cachedStatus()) };
        } catch {
          return { status: 503 };
        }
      }

      if (pathname === "/v1/auth/logout") {
        try {
          await resolveAccount().logout();
          activeFlowId = undefined;
          flowOutcomes.clear();
          return { status: 204 };
        } catch {
          return { status: 503 };
        }
      }

      if (pathname === "/v1/auth/redeem") {
        if (!isPlainObject(body) || typeof body.code !== "string") return { status: 400 };
        try {
          const receipt = await resolveAccount().redeem(body.code);
          return { status: 200, body: { ok: true, amount: receipt.credit_amount } };
        } catch (error) {
          return { status: 200, body: { ok: false, message: error instanceof Error ? error.message : String(error) } };
        }
      }

      if (pathname === "/v1/auth/invite") {
        try {
          const { invite_code } = await resolveAccount().invite();
          return { status: 200, body: { code: invite_code } };
        } catch {
          return { status: 503 };
        }
      }
    },
  };
}
