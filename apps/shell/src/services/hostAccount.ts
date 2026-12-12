import type { Account, AccountPort, Credit, SystemPort, VerificationEvent } from "@officedex/contracts/services";
import { hostResult, type HostRequest } from "./hostHttp";
import { isVerificationUrl } from "./account";

export function createHostAccount(request: HostRequest, system: SystemPort): AccountPort {
  const verification = new Set<(event: VerificationEvent) => void>();
  const accounts = new Set<(value: Account) => void>();
  let generation = 0;
  let flow: { id: string; url: string; expires: number; timer?: ReturnType<typeof setTimeout> } | undefined;
  async function current(): Promise<Account> {
    const { mode, email, userId } = await hostResult(request<Account>("GET", "/v1/auth/whoami"));
    if (!["anonymous", "account", "external"].includes(mode)) throw new Error("Invalid Host account mode");
    return { mode, ...(email && { email }), ...(userId && { userId }) };
  }
  function forget() {
    const previous = flow;
    flow = undefined;
    clearTimeout(previous?.timer);
    return previous;
  }
  function observe(active: NonNullable<typeof flow>) {
    active.timer = setTimeout(async () => {
      if (flow !== active) return;
      if (Date.now() >= active.expires) {
        forget();
        for (const listener of verification) listener({ type: "failure", flowId: active.id, message: "Sign-in expired" });
        return;
      }
      try {
        const event = await request<VerificationEvent | null>("GET", `/v1/auth/login/status?${new URLSearchParams({ flowId: active.id })}`);
        if (flow !== active) return;
        if (event && event.flowId === active.id) {
          if (event.type === "url") {
            if (!isVerificationUrl(event.url)) {
              forget();
              for (const listener of verification) listener({ type: "failure", flowId: active.id, message: "Invalid sign-in URL" });
              return;
            }
            active.url = event.url;
          } else if (event.type === "success") {
            const identity = await current();
            if (flow !== active) return;
            if (identity.mode !== "account") { observe(active); return; }
            forget();
            for (const listener of accounts) listener(identity);
          } else if (event.type === "failure" || (event.type === "exit" && event.code !== 0)) {
            forget();
          }
          for (const listener of verification) listener(event);
        }
      } catch {
        // A transient disconnect does not cancel a browser verification already in progress.
      }
      if (flow === active) observe(active);
    }, 1500);
  }
  async function cancelSignIn() {
    generation++;
    const previous = forget();
    if (previous) await request("POST", "/v1/auth/login/cancel", { flowId: previous.id });
  }
  const beginVerification: AccountPort["beginVerification"] = async (input = {}) => {
    const epoch = ++generation;
    const previous = forget();
    if (previous) await request("POST", "/v1/auth/login/cancel", { flowId: previous.id });
    if (generation !== epoch) throw new Error("Sign-in cancelled");
    const active = { id: input.flowId ?? crypto.randomUUID(), url: "", expires: Date.now() + 600_000 };
    flow = active;
    try {
      const result = await hostResult(request<{ url: string }>("POST", "/v1/auth/login", { ...input, flowId: active.id }));
      if (flow !== active) throw new Error("Sign-in cancelled");
      if (result.url && !isVerificationUrl(result.url)) throw new Error("Invalid sign-in URL");
      active.url = result.url;
      observe(active);
      return { url: result.url };
    } catch (reason) {
      if (flow === active) forget();
      throw reason;
    }
  };
  async function openVerification(url: string) {
    if (!url || flow?.url !== url || !isVerificationUrl(url)) throw new Error("Invalid sign-in URL");
    await system.openExternal(url);
  }
  return {
    current, beginVerification, openVerification, cancelSignIn,
    async signIn() {
      const result = await beginVerification();
      if (result.url) await openVerification(result.url);
    },
    async signOut() {
      await cancelSignIn();
      await request("POST", "/v1/auth/logout");
      const identity = await current();
      for (const listener of accounts) listener(identity);
    },
    onVerification(listener) { verification.add(listener); return () => { verification.delete(listener); }; },
    subscribe(listener) { accounts.add(listener); return () => { accounts.delete(listener); }; },
    credit: () => hostResult(request<Credit>("GET", "/v1/auth/credits")),
    redeem: code => hostResult(request<Awaited<ReturnType<AccountPort["redeem"]>>>("POST", "/v1/auth/redeem", { code })),
    invite: () => hostResult(request<Awaited<ReturnType<AccountPort["invite"]>>>("GET", "/v1/auth/invite")),
  };
}
