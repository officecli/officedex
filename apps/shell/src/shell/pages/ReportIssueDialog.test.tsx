import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { SupportPort } from "@officedex/contracts/services";
import { translate } from "@officedex/ui-shared/i18n";
import { Layers, resetLayers } from "../kit/layers";
import { openReportIssue } from "./settings/dialogs";
import { PortProvider } from "../port/PortContext";
import { createFakePort } from "../port/fake/createFakePort";

afterEach(() => { cleanup(); resetLayers(); });

it("validates in the native shell dialog and cancels a standalone report", () => {
  render(<PortProvider port={createFakePort()}><Layers /></PortProvider>);
  act(() => openReportIssue(translate));
  const dialog = screen.getByRole("dialog");
  expect(dialog.id).toBe("dx-modal");
  expect(dialog.querySelector("form[novalidate] .dx-form-actions .dx-primary")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /submit/i }));
  expect(screen.getByRole("alert").textContent).toBe(translate("report.dialog.description.required"));
  fireEvent.click(screen.getByRole("button", { name: /cancel/i }));
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("keeps the failed submission ID and description for a retry even when task context arrives late", async () => {
  let resolveContext!: (context: Awaited<ReturnType<SupportPort["context"]>>) => void;
  const context: SupportPort["context"] = () => new Promise(resolve => { resolveContext = resolve; });
  const report = vi.fn<SupportPort["report"]>()
    .mockResolvedValueOnce({ ok: false, requestId: "req-first", reason: "upload failed" })
    .mockResolvedValueOnce({ ok: true, ref: "ticket-2" });
  const support = { ...createFakePort().support, context, report };
  render(<PortProvider port={createFakePort({ support })}><Layers /></PortProvider>);
  act(() => openReportIssue(translate, { taskId: "task-1" }));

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
  expect(screen.getByRole("alert").textContent).toBe("upload failed");

  fireEvent.click(submit);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  const payload = { message: description, taskId: "task-1", contactEmail: undefined };
  expect(report.mock.calls).toEqual([[payload], [payload]]);
});
