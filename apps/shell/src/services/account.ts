import type { Account, AccountPort } from "@officedex/contracts/services";
import type { DesktopAPI } from "../shared/types";

type AccountBackend = Pick<DesktopAPI, "whoami" | "login" | "logout" | "cancelLogin" | "openExternal" |
  "onAuthEvent" | "getCreditStatus" | "redeem" | "getInviteInfo">;

export function isVerificationUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch { return false; }
}

export function createAccountService(api: AccountBackend): AccountPort {
  let verificationUrl = "";
  let activeFlow: string | undefined;
  let generation = 0;
  const current = async (): Promise<Account> => {
    const identity = await api.whoami();
    const mode = { anonymous: "anonymous", logged_in: "account", api_key: "external" } as const;
    return { mode: mode[identity.mode], ...(identity.email && { email: identity.email }),
      ...(identity.userId && { userId: identity.userId }) };
  };
  const beginVerification: AccountPort["beginVerification"] = async (input = {}) => {
    const request = ++generation;
    verificationUrl = "";
    activeFlow = input.flowId ?? crypto.randomUUID();
    let url: string;
    try { ({ url } = await api.login({ ...input, flowId: activeFlow })); }
    catch (error) {
      if (request === generation) { verificationUrl = ""; activeFlow = undefined; }
      throw error;
    }
    if (request !== generation) throw new Error("Sign-in cancelled");
    verificationUrl ||= url;
    if (verificationUrl && !isVerificationUrl(verificationUrl)) {
      verificationUrl = "";
      activeFlow = undefined;
      throw new Error("Invalid sign-in URL");
    }
    return { url: verificationUrl };
  };
  const openVerification = async (url: string) => {
    if (!url || url !== verificationUrl || !isVerificationUrl(url)) {
      throw new Error("Invalid sign-in URL");
    }
    await api.openExternal(url);
  };
  return {
    current, beginVerification, openVerification,
    async signIn() { const { url } = await beginVerification(); if (url) await openVerification(url); },
    async cancelSignIn() { generation++; activeFlow = undefined; verificationUrl = ""; await api.cancelLogin(); },
    async signOut() { generation++; activeFlow = undefined; verificationUrl = ""; await api.logout(); },
    onVerification(listener) {
      return api.onAuthEvent(event => {
        if (activeFlow && event.flowId && event.flowId !== activeFlow) return;
        if (!activeFlow && event.type !== "success") return;
        if (event.type === "url") {
          if (!isVerificationUrl(event.url)) {
            verificationUrl = "";
            listener({ type: "failure", flowId: event.flowId, message: "Invalid sign-in URL" });
            return;
          }
          verificationUrl = event.url;
        }
        listener(event);
      });
    },
    subscribe(listener) {
      let live = true;
      const off = api.onAuthEvent(event => {
        if (event.type === "success") void current().then(identity => { if (live) listener(identity); }).catch(() => {});
      });
      return () => { live = false; off(); };
    },
    async credit() {
      const status = await api.getCreditStatus();
      const balance = status.hostedCreditBalance ?? status.anonymousCreditBalance;
      const available = status.hostedCreditBalance ?? status.anonymousCreditAvailable;
      return { displayMode: balance === null ? "quota" : "balance", used: balance === null ? status.paidKeyUsed : 0,
        total: balance ?? status.paidKeyTotal, planLabel: status.planName,
        balance, available, rewardRemaining: status.rewardRemaining, paidEntitlement: status.paidEntitlement,
        exhausted: available !== null && available <= 0 && status.rewardRemaining <= 0 && status.paidKeyRemaining <= 0 };
    },
    async redeem(code) {
      try {
        const receipt = await api.redeem(code);
        if (!receipt.code || !Number.isFinite(receipt.credit_amount)) return { ok: false, message: "Invalid redemption receipt" };
        return { ok: true, amount: receipt.credit_amount };
      } catch (reason) {
        return { ok: false, message: reason instanceof Error ? reason.message : String(reason) };
      }
    },
    async invite() { return { code: (await api.getInviteInfo()).invite_code }; },
  };
}
