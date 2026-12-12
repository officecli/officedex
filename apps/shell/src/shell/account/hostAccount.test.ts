import { expect, it, vi } from "vitest";
import { createHostAccount } from "../../services/hostAccount";
import { createHostHttp } from "../../services/hostHttp";

it("ignores an in-flight callback after cancellation and rejects the old verification link", async () => {
  vi.useFakeTimers();
  try {
    let finish!: (response: Response) => void;
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ url: "https://example.test/old" }))
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({ url: "https://example.test/new" }));
    const openExternal = vi.fn(async () => {});
    const account = createHostAccount(createHostHttp(async () => ({
      origin: "http://127.0.0.1:49321", token: "a".repeat(64),
    }), send), { openExternal });
    const receive = vi.fn();
    account.onVerification(receive);
    const old = await account.beginVerification({ flowId: "first" });
    await vi.advanceTimersByTimeAsync(1500);
    await account.cancelSignIn();
    const next = await account.beginVerification({ flowId: "second" });
    finish(Response.json({ type: "success", flowId: "first" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(receive).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(4);
    await expect(account.openVerification(old.url)).rejects.toThrow(/Invalid/);
    await account.openVerification(next.url);
    expect(openExternal.mock.calls).toEqual([[next.url]]);
  } finally {
    vi.clearAllTimers();
    vi.useRealTimers();
  }
});
