import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { SupportPort } from "@officedex/contracts/services";
import { ReportIssueDialog } from "../../renderer/components/ReportIssueDialog";
import { PortProvider } from "../port/PortContext";
import { createFakePort } from "../port/fake/createFakePort";

afterEach(cleanup);

it("keeps the failed submission ID and description for a retry even when task context arrives late", async () => {
  let resolveContext!: (context: Awaited<ReturnType<SupportPort["context"]>>) => void;
  const context: SupportPort["context"] = () => new Promise(resolve => { resolveContext = resolve; });
  const report = vi.fn<SupportPort["report"]>()
    .mockResolvedValueOnce({ ok: false, requestId: "req-first", reason: "upload failed" })
    .mockResolvedValueOnce({ ok: true, ref: "ticket-2" });
  const support = { ...createFakePort().support, context, report };
  const onClose = vi.fn();
  render(<PortProvider port={createFakePort({ support })}>
    <ReportIssueDialog open taskId="task-1" onClose={onClose} />
  </PortProvider>);

  const description = "The document failed to save.";
  const input = screen.getByRole("textbox", { name: /description/i });
  const submit = screen.getByRole("button", { name: /submit/i });
  fireEvent.change(input, { target: { value: description } });
  fireEvent.click(submit);
  expect(await screen.findByText(/req-first/)).toBeTruthy();
  await act(async () => resolveContext({ requestId: "req-context", errorCode: "late-error", errorMessage: "" }));
  expect(screen.getByText(/late-error/)).toBeTruthy();
  expect(screen.getByText(/req-first/)).toBeTruthy();
  expect(screen.queryByText(/req-context/)).toBeNull();
  expect(screen.getByDisplayValue(description)).toBe(input);
  expect(onClose).not.toHaveBeenCalled();

  fireEvent.click(submit);
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  const payload = { message: description, taskId: "task-1", contactEmail: undefined };
  expect(report.mock.calls).toEqual([[payload], [payload]]);
});
