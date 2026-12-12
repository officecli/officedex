import { expect, it, vi } from "vitest";
import { createAccountService } from "../../services/account";
import { createBrowserPreviewAPI } from "../../renderer/bridge/browserPreview";
import type { AuthEvent } from "../../shared/types";

it("surfaces a redemption rejection without a success receipt", async () => {
  const api = createBrowserPreviewAPI();
  api.redeem = vi.fn().mockRejectedValue(new Error("Code expired"));
  expect(await createAccountService(api).redeem("expired")).toEqual({ ok: false, message: "Code expired" });
});

it("never hands an expired verification URL to the browser", async () => {
  const api = createBrowserPreviewAPI();
  let emit!: (event: AuthEvent) => void;
  const late = Promise.withResolvers<{ url: string }>();
  api.onAuthEvent = listener => { emit = listener; return () => {}; };
  api.login = vi.fn().mockReturnValueOnce(late.promise).mockResolvedValue({ url: "https://example.test/current" });
  api.cancelLogin = vi.fn();
  api.openExternal = vi.fn();
  const account = createAccountService(api);
  const events = vi.fn();
  account.onVerification(events);
  const retired = account.beginVerification({ flowId: "old" });
  await account.cancelSignIn();
  const { url } = await account.beginVerification({ flowId: "new" });
  late.resolve({ url: "https://example.test/old" });
  await expect(retired).rejects.toThrow("cancelled");
  emit({ type: "url", flowId: "old", url: "https://example.test/old" });
  expect(events).not.toHaveBeenCalled();
  await expect(account.openVerification("https://example.test/old")).rejects.toThrow("Invalid");
  await account.openVerification(url);
  expect(api.openExternal).toHaveBeenCalledExactlyOnceWith(url);
});

it("only returns identity fields intended for display", async () => {
  const api = createBrowserPreviewAPI();
  api.whoami = async () => ({ mode: "logged_in", userId: "user", session: "test-session" });
  expect(await createAccountService(api).current()).toEqual({ mode: "account", userId: "user" });
});
