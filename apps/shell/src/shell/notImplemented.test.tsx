import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { ToastHost } from "@officedex/ui-shared/ui";
import { NotImplementedError } from "../shared/notImplemented";
import { resetLayers } from "./kit/layers";
import { SEED_ACTIVE_FILE_ID } from "./port/fake/seed";
import { notBuiltYet, reportPortFailure } from "./port/reportPortFailure";
import { renderShell } from "./test/renderShell";

/**
 * The rule these guard: **a control the user can press always answers.**
 *
 * This shell was built against a fake port that implements all of `UiPort`, so
 * every button worked during design. Against the real service layer several do
 * not — some because the service layer has not caught up, some because they
 * were drawn for a capability that has no port method at all. The rule the
 * project settled on is that those controls keep their place and say so when
 * pressed: not hidden, and above all not silent, because a click that vanishes
 * is indistinguishable from a bug in the user's own document.
 *
 * Toasts are portalled, so the tests query the whole document.
 */

afterEach(() => {
  cleanup();
  resetLayers();
});

describe("reportPortFailure", () => {
  it("distinguishes missing features from failures in one toast host", async () => {
    render(<ToastHost />);
    reportPortFailure(new NotImplementedError("files.create", "Creating a blank document is not built yet."));
    const info = (await screen.findByText("Creating a blank document is not built yet.")).closest(".od-toast");
    expect(info).toHaveAttribute("data-tone", "info");

    reportPortFailure(new Error("the disk is full"));
    const error = (await screen.findByText("That did not work")).closest(".od-toast");
    expect(error).toHaveAttribute("data-tone", "error");
    expect(error).toHaveTextContent("the disk is full");
    expect(error?.closest(".od-toast-host")).toBe(info?.closest(".od-toast-host"));
  });

  it("survives something thrown that is not an Error", async () => {
    render(<ToastHost />);
    reportPortFailure("just a string");
    await screen.findByText("just a string");
  });
});

describe("Share a copy", () => {
  async function shellWithShareDialog() {
    const shell = await renderShell();
    await shell.dispatch({ type: "open-file", fileId: SEED_ACTIVE_FILE_ID });

    const share = shell.view.container.querySelector<HTMLElement>(".dx-source-share");
    expect(share, "the Share button is still in the UI").not.toBeNull();
    fireEvent.click(share!);

    const dialog = await waitFor(() => {
      const node = shell.view.container.querySelector<HTMLElement>("#dx-modal");
      if (!node?.textContent?.includes("Share a copy")) {
        throw new Error(`waiting for the share dialog — saw: ${node?.textContent?.slice(0, 200) ?? "nothing"}`);
      }
      return node;
    });
    const exportCopy = dialog.querySelector<HTMLElement>("[data-act=export]");
    expect(exportCopy, "Export file copy is still in the dialog").not.toBeNull();
    return { shell, exportCopy: exportCopy! };
  }

  it("exports the copy and confirms it in the shared toast", async () => {
    const { shell, exportCopy } = await shellWithShareDialog();
    const before = await shell.port.files.list();

    fireEvent.click(exportCopy);

    const saved = await screen.findByText(/Copy saved/);
    expect(saved.closest(".od-toast")).toHaveAttribute("data-tone", "info");
    expect(document.querySelector("#dx-modal")).toBeNull();
    const after = await shell.port.files.list();
    expect(after).toHaveLength(before.length + 1);
    const copy = after.find((file) => !before.some(({ id }) => id === file.id));
    expect(saved).toHaveTextContent(copy!.name);
  });
});

describe("unavailable feature feedback", () => {
  // Repeated notBuiltYet calls leave one notice on screen, not three.
  it("does not stack one notice per call", async () => {
    render(<ToastHost />);

    notBuiltYet("test.stub", "Feature is not available yet.");
    notBuiltYet("test.stub", "Feature is not available yet.");
    notBuiltYet("test.stub", "Feature is not available yet.");
    await screen.findByText("Feature is not available yet.");

    expect(screen.getAllByRole("status")).toHaveLength(1);
  });
});
