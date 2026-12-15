import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AppUpdateEvent, AppUpdateRelease, AppUpdateStatus, DesktopAPI } from "../../shared/types";
import { Modal } from "@officedex/ui-shared/ui";
import { UpdateButton } from "./UpdateButton";
import { UpdateGate } from "./UpdateGate";
import { createUpdateService } from "../../services/update";

// `globals: false` in vite.config means Testing Library never registers its own
// afterEach, so every suite in this repo unmounts explicitly.
afterEach(() => {
  act(() => Modal.destroyAll());
  cleanup();
});

const STATUS: AppUpdateStatus = {
  currentVersion: "9.9.9",
  latestVersion: "10.0.0",
  updateAvailable: true,
  mandatory: false,
  downloading: false,
  downloadedPath: null,
  lastCheckedAt: null,
  lastError: null,
};

const RELEASE: AppUpdateRelease = {
  version: "10.0.0",
  notes: "",
  minSupportedVersion: "",
  mandatory: false,
  assets: {},
};

/**
 * The button under a real `UpdateGate`, the way `main.tsx` mounts the shell,
 * with the updater's event stream in the test's hands. Only the updater
 * methods exist: the button must not reach for anything else.
 */
function renderButton() {
  let listener: (event: AppUpdateEvent) => void = () => {};
  const spies = {
    getAppUpdateStatus: vi.fn(async () => ({ ...STATUS, updateAvailable: false })),
    checkAppUpdate: vi.fn(async () => ({ status: { ...STATUS, updateAvailable: false }, release: null })),
    onAppUpdateEvent: vi.fn((next: (event: AppUpdateEvent) => void) => {
      listener = next;
      return () => {};
    }),
    downloadAppUpdate: vi.fn(async () => "/tmp/OfficeDex.zip"),
    installAppUpdate: vi.fn(async () => undefined),
    cancelAppUpdate: vi.fn(async () => undefined),
  };
  const view = render(
    <UpdateGate updates={createUpdateService(spies as unknown as DesktopAPI)}>
      <UpdateButton />
    </UpdateGate>,
  );
  return { view, spies, emit: (event: AppUpdateEvent) => act(() => listener(event)) };
}

describe("UpdateButton", () => {
  it("renders the workspace immediately during startup and switches to a cached mandatory release once read", async () => {
    const base = createUpdateService({ onAppUpdateEvent: () => () => {} } as unknown as DesktopAPI);
    let finish!: (snapshot: Awaited<ReturnType<typeof base.status>>) => void;
    const status = vi.fn(() => new Promise<Awaited<ReturnType<typeof base.status>>>(done => { finish = done; }));
    const child = vi.fn(() => <main>Workspace</main>);
    const Workspace = child;
    render(<UpdateGate updates={{ ...base, status }}><Workspace /></UpdateGate>);
    expect(status).toHaveBeenCalled();
    expect(screen.getByText("Workspace")).toBeTruthy();
    await act(async () => finish({ ...STATUS, mandatory: true, available: true,
      phase: "idle", release: { ...RELEASE, mandatory: true } }));
    expect(screen.getByText(/10\.0\.0/, { exact: false })).toBeTruthy();
    expect(screen.queryByText("Workspace")).toBeNull();
  });

  it("stays silent on offline startup and rechecks when the network comes back online", async () => {
    const base = createUpdateService({ onAppUpdateEvent: () => () => {} } as unknown as DesktopAPI);
    const status = vi.fn(async () => ({
      ...STATUS,
      latestVersion: null,
      updateAvailable: false,
      available: false,
      phase: "idle" as const,
      release: null,
    }));
    const check = vi.fn()
      .mockResolvedValueOnce({
        ...STATUS,
        latestVersion: null,
        updateAvailable: false,
        available: false,
        lastError: "Unable to refresh verified update status",
        phase: "failed" as const,
        release: null,
      })
      .mockResolvedValueOnce({
        ...STATUS,
        mandatory: true,
        available: true,
        lastCheckedAt: new Date().toISOString(),
        lastError: null,
        phase: "idle" as const,
        release: { ...RELEASE, mandatory: true },
      });
    render(<UpdateGate updates={{ ...base, status, check }}><main>Workspace</main></UpdateGate>);
    await waitFor(() => expect(status).toHaveBeenCalledTimes(1));
    expect(screen.getByText("Workspace")).toBeTruthy();

    await act(async () => { window.dispatchEvent(new Event("online")); });
    await waitFor(() => expect(check).toHaveBeenCalledTimes(1));
    expect(screen.getByText("Workspace")).toBeTruthy();

    await act(async () => { window.dispatchEvent(new Event("online")); });
    await waitFor(() => expect(check).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("alertdialog")).toHaveTextContent("10.0.0");
    expect(screen.queryByText("Workspace")).toBeNull();
  });
  it("is absent until an optional update is reported", () => {
    const { view, emit } = renderButton();
    expect(view.container.querySelector(".shell-update-button")).toBeNull();

    emit({ type: "status", status: STATUS, release: RELEASE });
    const button = screen.getByRole("button", {
      name: "OfficeDex 10.0.0 is available — click to download and update",
    });
    expect(button.querySelector(".shell-update-dot")).not.toBeNull();
  });

  it("downloads on press, shows progress, then restarts only after a confirm", async () => {
    const { spies, emit } = renderButton();
    emit({ type: "status", status: STATUS, release: RELEASE });

    fireEvent.click(screen.getByRole("button", { name: /is available/ }));
    await waitFor(() => expect(spies.downloadAppUpdate).toHaveBeenCalledTimes(1));

    emit({ type: "progress", bytesDone: 40, bytesTotal: 100 });
    const busy = screen.getByRole("button", { name: "Downloading OfficeDex 10.0.0… 40%" });
    expect(busy.querySelector(".shell-update-ring")).not.toBeNull();
    expect(busy.querySelector(".shell-update-dot")).toBeNull();
    fireEvent.click(busy);
    expect(spies.downloadAppUpdate).toHaveBeenCalledTimes(1);

    emit({ type: "downloaded", downloadedPath: "/tmp/OfficeDex.zip" });
    const ready = screen.getByRole("button", {
      name: "OfficeDex 10.0.0 is ready — click to restart and update",
    });
    expect(ready.querySelector(".shell-update-dot")).not.toBeNull();

    // "Later" leaves everything where it was.
    fireEvent.click(ready);
    // The shared dialog host gives its panel no accessible name, so the title is
    // checked as text.
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Restart to install OfficeDex 10.0.0?");
    expect(dialog).toHaveTextContent("Save anything you're editing first.");
    fireEvent.click(screen.getByRole("button", { name: "Later" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(spies.installAppUpdate).not.toHaveBeenCalled();

    // Confirming is what installs.
    fireEvent.click(ready);
    fireEvent.click(await screen.findByRole("button", { name: "Restart and update" }));
    await waitFor(() => expect(spies.installAppUpdate).toHaveBeenCalledTimes(1));
  });

  it("offers a retry after a failed download", async () => {
    const { spies, emit } = renderButton();
    emit({ type: "status", status: STATUS, release: RELEASE });
    fireEvent.click(screen.getByRole("button", { name: /is available/ }));
    await waitFor(() => expect(spies.downloadAppUpdate).toHaveBeenCalledTimes(1));

    emit({ type: "error", message: "checksum mismatch" });
    const retry = screen.getByRole("button", {
      name: "Couldn't update to OfficeDex 10.0.0 — click to try again",
    });
    expect(retry.querySelector(".shell-update-dot")).not.toBeNull();
    fireEvent.click(retry);
    await waitFor(() => expect(spies.downloadAppUpdate).toHaveBeenCalledTimes(2));
  });

  it("stays out of the way of a mandatory update, which owns the window instead", () => {
    const { view, emit } = renderButton();
    emit({
      type: "status",
      status: { ...STATUS, mandatory: true },
      release: { ...RELEASE, mandatory: true },
    });
    expect(view.container.querySelector(".shell-update-button")).toBeNull();
  });

  it("renders nothing outside the desktop app, where there is no updater", () => {
    const view = render(
      <UpdateGate updates={null}>
        <UpdateButton />
      </UpdateGate>,
    );
    expect(view.container.querySelector(".shell-update-button")).toBeNull();
  });
});
