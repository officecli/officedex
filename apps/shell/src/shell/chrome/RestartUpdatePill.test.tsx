import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AppUpdateEvent, AppUpdateRelease, AppUpdateStatus, DesktopAPI } from "../../shared/types";
import { ToastHost } from "@officedex/ui-shared/ui";
import { AgentProvider } from "../agent/AgentContext";
import { Layers, resetLayers } from "../kit/layers";
import { createFakePort } from "../port/fake/createFakePort";
import { PortProvider } from "../port/PortContext";
import { ShellProvider, useShell } from "../state/ShellContext";
import { createUpdateService } from "../../services/update";
import { RestartUpdatePill } from "./RestartUpdatePill";
import { UpdateGate } from "./UpdateGate";

afterEach(() => {
  act(() => resetLayers());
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

function ShellProbe() {
  const { loaded, chats } = useShell();
  return <span data-testid="shell-probe" data-loaded={String(loaded)} data-running={String(chats.some((c) => c.running))} />;
}

function renderPill({ runningChat = false }: { runningChat?: boolean } = {}) {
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
  const port = createFakePort();
  if (runningChat) {
    const baseList = port.agent.list.bind(port.agent);
    port.agent.list = async (opts) => {
      const items = await baseList(opts);
      const now = Date.now();
      return items.length
        ? items.map((chat, index) => (index === 0 ? { ...chat, status: "working" as const } : chat))
        : [{
          id: "chat-live",
          folderId: "folder-1",
          title: "Live stage",
          createdAt: now,
          updatedAt: now,
          status: "working" as const,
          turnCount: 1,
        }];
    };
  }
  const view = render(
    <div id="shell">
      <UpdateGate updates={createUpdateService(spies as unknown as DesktopAPI)}>
        <PortProvider port={port}>
          <ShellProvider>
            <AgentProvider>
              <ShellProbe />
              <RestartUpdatePill />
              <Layers />
              <ToastHost />
            </AgentProvider>
          </ShellProvider>
        </PortProvider>
      </UpdateGate>
    </div>,
  );
  return { view, spies, emit: (event: AppUpdateEvent) => act(() => listener(event)) };
}

describe("RestartUpdatePill", () => {
  it("renders the workspace immediately during startup and switches to a cached mandatory release once read", async () => {
    const base = createUpdateService({ onAppUpdateEvent: () => () => {} } as unknown as DesktopAPI);
    let finish!: (snapshot: Awaited<ReturnType<typeof base.status>>) => void;
    const status = vi.fn(() => new Promise<Awaited<ReturnType<typeof base.status>>>((done) => { finish = done; }));
    const Workspace = vi.fn(() => <main>Workspace</main>);
    render(<UpdateGate updates={{ ...base, status }}><Workspace /></UpdateGate>);
    expect(status).toHaveBeenCalled();
    expect(screen.getByText("Workspace")).toBeTruthy();
    await act(async () => finish({
      ...STATUS,
      mandatory: true,
      available: true,
      phase: "idle",
      release: { ...RELEASE, mandatory: true },
    }));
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

  it("silently downloads optional updates and only shows the pill once ready, then restarts directly", async () => {
    const { view, spies, emit } = renderPill();
    expect(view.container.querySelector(".dx-restart-update")).toBeNull();

    emit({ type: "status", status: STATUS, release: RELEASE });
    await waitFor(() => expect(spies.downloadAppUpdate).toHaveBeenCalledTimes(1));
    expect(view.container.querySelector(".dx-restart-update")).toBeNull();

    emit({ type: "progress", bytesDone: 40, bytesTotal: 100 });
    expect(view.container.querySelector(".dx-restart-update")).toBeNull();

    emit({ type: "downloaded", downloadedPath: "/tmp/OfficeDex.zip" });
    const pill = screen.getByRole("button", { name: "Restart to Update" });
    expect(pill).toHaveAttribute("title", "OfficeDex 10.0.0 is ready — click to restart and update");

    fireEvent.click(pill);
    await waitFor(() => expect(spies.installAppUpdate).toHaveBeenCalledTimes(1));
  });

  it("stays silent on background download failure", async () => {
    const { view, spies, emit } = renderPill();
    emit({ type: "status", status: STATUS, release: RELEASE });
    await waitFor(() => expect(spies.downloadAppUpdate).toHaveBeenCalledTimes(1));

    emit({ type: "error", message: "checksum mismatch" });
    expect(view.container.querySelector(".dx-restart-update")).toBeNull();
    // Does not loop endlessly retrying a failed download.
    expect(spies.downloadAppUpdate).toHaveBeenCalledTimes(1);
  });

  it("shows an error toast and keeps the pill if install fails (e.g., save conflict)", async () => {
    const { spies, emit } = renderPill();
    spies.installAppUpdate.mockRejectedValueOnce(new Error("target.docx: Modified on disk"));
    emit({ type: "status", status: STATUS, release: RELEASE });
    emit({ type: "downloaded", downloadedPath: "/tmp/OfficeDex.zip" });

    fireEvent.click(screen.getByRole("button", { name: "Restart to Update" }));
    await waitFor(() => expect(spies.installAppUpdate).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/target\.docx: Modified on disk/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Restart to Update" })).toBeEnabled();
  });

  it("asks before interrupting a running generation task", async () => {
    const { spies, emit } = renderPill({ runningChat: true });
    await waitFor(() => expect(screen.getByTestId("shell-probe")).toHaveAttribute("data-running", "true"));
    emit({ type: "status", status: STATUS, release: RELEASE });
    emit({ type: "downloaded", downloadedPath: "/tmp/OfficeDex.zip" });

    fireEvent.click(screen.getByRole("button", { name: "Restart to Update" }));
    expect(await screen.findByText("Restart while generating?")).toBeTruthy();
    expect(spies.installAppUpdate).not.toHaveBeenCalled();

    // Recommended action keeps the running task alive.
    fireEvent.click(screen.getByRole("button", { name: "Wait until done" }));
    await waitFor(() => expect(screen.queryByText("Restart while generating?")).toBeNull());
    expect(spies.installAppUpdate).not.toHaveBeenCalled();

    // Explicit override proceeds with install.
    fireEvent.click(screen.getByRole("button", { name: "Restart to Update" }));
    fireEvent.click(await screen.findByRole("button", { name: "Restart anyway" }));
    await waitFor(() => expect(spies.installAppUpdate).toHaveBeenCalledTimes(1));
  });

  it("stays out of the way of a mandatory update, which owns the window instead", () => {
    const { view, emit } = renderPill();
    emit({
      type: "status",
      status: { ...STATUS, mandatory: true },
      release: { ...RELEASE, mandatory: true },
    });
    expect(view.container.querySelector(".dx-restart-update")).toBeNull();
  });

  it("renders nothing outside the desktop app, where there is no updater", () => {
    const port = createFakePort();
    const view = render(
      <UpdateGate updates={null}>
        <PortProvider port={port}>
          <ShellProvider>
            <AgentProvider>
              <RestartUpdatePill />
            </AgentProvider>
          </ShellProvider>
        </PortProvider>
      </UpdateGate>,
    );
    expect(view.container.querySelector(".dx-restart-update")).toBeNull();
  });
});
