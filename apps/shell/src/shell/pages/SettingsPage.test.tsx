import { chooseWorkspaceValue } from "../test/chooseWorkspaceValue";
/**
 * Settings — OD-UI-1.2 §12, WORKSPACE-STANDARD §04.
 *
 * A page in the content region rather than a cover over the window, with eight
 * sections in a fixed order. A preference takes effect when it is changed;
 * there is no Save, so "it wrote through" is the whole contract for a control
 * that has a backend.
 *
 * The other half is the rule the shell states about controls with nothing behind
 * them: they keep their place and say so when pressed. A switch that reported
 * itself on after such a press would be claiming a preference nobody stored, so
 * these check the answer *and* that the switch stayed where it was.
 */
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { officecli } from "../../renderer/bridge";
import { createAccountService } from "../../services/account";
import { createSetupService } from "../../services/setup";
import { createPreferencesService } from "../../services/preferences";
import { createUpdateService } from "../../services/update";
import type { WhoAmIResult } from "../../shared/types";
import { toast } from "@officedex/ui-shared/ui";
import { resetLayers } from "../kit/layers";
import { renderShell } from "../test/renderShell";
import { AVATAR_IDS, SETTINGS_SECTIONS, type SettingsSectionId } from "../state/shellReducer";

afterEach(() => {
  toast.destroy();
  resetLayers();
  cleanup();
});

/** The shell on Settings, with one section showing. */
async function settings(section?: SettingsSectionId) {
  const harness = await renderShell({ account: createAccountService(officecli), setup: createSetupService(officecli),
    preferences: createPreferencesService(officecli), update: createUpdateService(officecli) });
  await harness.dispatch({ type: "go", page: "settings", ...(section ? { section } : {}) });
  const find = <T extends HTMLElement>(selector: string) => harness.view.container.querySelector<T>(selector);
  const all = (selector: string) => [...harness.view.container.querySelectorAll<HTMLElement>(selector)];
  // The sections read their own settings before they draw their rows.
  await waitFor(() => {
    if (!find(".dx-settings-content h2")) throw new Error("the section body is still loading");
  });
  return { ...harness, find, all };
}

const announced = () => document.body.textContent ?? "";

it("notifies once when a running task needs review", async () => {
  const notify = vi.fn().mockResolvedValue(undefined);
  const { port } = await renderShell({ fastAgent: true, system: { openExternal: vi.fn(), notify } });
  const folderId = (await port.folders.list()).find(folder => folder.isDefault)!.id;
  await act(async () => {
    await port.agent.send({ folderId, text: "Review the launch plan.", mentions: [], attachments: [],
      modelId: "gpt-6-astra", permission: "review", activeFileId: "file-plan" });
  });
  await waitFor(() => expect(notify).toHaveBeenCalledWith({ title: "OfficeDex", body: "Agent waiting for review" }));
  expect(notify).toHaveBeenCalledOnce();
});

it("guides the user to system permissions when notification delivery is unconfirmed", async () => {
  const notify = vi.fn().mockRejectedValue(new Error("Notification delivery unconfirmed"));
  const harness = await renderShell({ system: { openExternal: vi.fn(), notify } });
  await harness.dispatch({ type: "go", page: "settings", section: "notifications" });
  fireEvent.click(await harness.view.findByRole("button", { name: "Show preview" }));
  await untilAnnounced("Check that OfficeDex is allowed in your system notification settings");
  expect(notify).toHaveBeenCalledOnce();
});

it("offers file access and proxy settings without querying a deferred connector", async () => {
  const read = vi.spyOn(officecli, "getJiraConnection");
  try {
    const view = await settings("permissions");
    expect(view.find("[data-act=permissions]")).toBeTruthy();
    expect(view.find("[data-act=proxy]")).toBeTruthy();
    expect(view.find("[data-act=jira]")).toBeNull();
    expect(read).not.toHaveBeenCalled();
  } finally {
    read.mockRestore();
  }
});

const untilAnnounced = (needle: string) =>
  waitFor(() => {
    if (!announced().includes(needle)) throw new Error(`waiting for “${needle}”`);
  });

describe("account status loading", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(["logged_in", "anonymous"] as const)("waits for whoami before showing %s", async (mode) => {
    const whoami = vi.spyOn(officecli, "whoami").mockResolvedValue({ mode: "logged_in", email: "user@example.com" });
    const harness = await renderShell({ account: createAccountService(officecli) });
    let resolve!: (result: WhoAmIResult) => void;
    whoami.mockReturnValue(new Promise<WhoAmIResult>((done) => { resolve = done; }));
    await harness.dispatch({ type: "go", page: "settings", section: "account" });
    const content = within(harness.view.container.querySelector<HTMLElement>(".dx-settings-content")!);

    expect(await content.findByRole("status")).toHaveTextContent("Checking sign-in status");
    expect(content.queryByText("Guest")).toBeNull();
    expect(content.queryByText("You’re using OfficeDex as a guest")).toBeNull();
    expect(content.queryByRole("button", { name: "Sign in" })).toBeNull();

    await act(async () => resolve({ mode, ...(mode === "logged_in" ? { email: "user@example.com" } : {}) }));
    expect(content.queryByRole("status")).toBeNull();
    expect(content.getByRole("button", { name: mode === "logged_in" ? "Manage account" : "Sign in" })).toBeTruthy();
    if (mode === "logged_in") expect(content.queryByText("Guest")).toBeNull();
    else expect(content.getByText("Guest")).toBeTruthy();
  });

  it("shows a retryable error instead of guest when whoami fails", async () => {
    const whoami = vi.spyOn(officecli, "whoami").mockRejectedValue(new Error("Account service unavailable"));
    const view = await settings("account");
    const content = within(view.find<HTMLElement>(".dx-settings-content")!);
    expect(await content.findByRole("alert")).toHaveTextContent("Couldn't check your sign-in status");
    expect(content.queryByText("Guest")).toBeNull();
    expect(content.queryByRole("button", { name: "Sign in" })).toBeNull();

    let resolve!: (result: WhoAmIResult) => void;
    whoami.mockReturnValue(new Promise<WhoAmIResult>((done) => { resolve = done; }));
    fireEvent.click(content.getByRole("button", { name: "Retry" }));
    expect(await content.findByRole("status")).toHaveTextContent("Checking sign-in status");
    expect(content.queryByRole("alert")).toBeNull();
    await act(async () => resolve({ mode: "logged_in", email: "user@example.com" }));
    expect(content.getByRole("button", { name: "Manage account" })).toBeTruthy();
  });
});

describe("reset tutorial", () => {
  afterEach(() => vi.restoreAllMocks());

  it("persists a fresh tutorial and immediately starts it without changing preferences", async () => {
    vi.spyOn(officecli, "getSetupState").mockResolvedValue({
      version: 1, status: "completed", step: "defaults", startMode: "local",
    });
    vi.spyOn(officecli, "whoami").mockResolvedValue({ mode: "logged_in" });
    const save = vi.spyOn(officecli, "saveSetupState");
    const update = vi.spyOn(officecli, "updateSettings");
    const view = await settings("general");
    fireEvent.click(view.find("[data-act=onboarding]")!);
    const dialog = within(document.querySelector<HTMLElement>("dialog#dx-modal")!);
    expect(save).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole("button", { name: "Reset and start" }));

    await waitFor(() => expect(save).toHaveBeenCalledWith({
      version: 1, status: "pending", step: "welcome", startMode: "agent",
    }));
    const setup = within(await view.view.findByRole("dialog", { name: "Get started" }));
    expect(setup.getByRole("heading", { name: "Welcome to OfficeDex" })).toBeTruthy();
    fireEvent.click(setup.getByRole("button", { name: "Log in" }));
    await setup.findByRole("button", { name: "Get started" });
    expect(save).toHaveBeenLastCalledWith({
      version: 1, status: "pending", step: "introduction", startMode: "agent",
    });
    expect(update).not.toHaveBeenCalled();
  });

  it("keeps tutorial progress when the confirmation is canceled", async () => {
    const save = vi.spyOn(officecli, "saveSetupState");
    const view = await settings("general");
    fireEvent.click(view.find("[data-act=onboarding]")!);
    const dialog = within(document.querySelector<HTMLElement>("dialog#dx-modal")!);
    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    expect(save).not.toHaveBeenCalled();
    expect(view.view.queryByRole("dialog", { name: "Get started" })).toBeNull();
  });

  it("reports a failed reset without opening the tutorial and allows retry", async () => {
    const save = vi.spyOn(officecli, "saveSetupState").mockRejectedValueOnce(new Error("Cannot save tutorial"));
    const view = await settings("general");
    fireEvent.click(view.find("[data-act=onboarding]")!);
    const dialog = within(document.querySelector<HTMLElement>("dialog#dx-modal")!);
    fireEvent.click(dialog.getByRole("button", { name: "Reset and start" }));
    expect(await dialog.findByRole("alert")).toHaveTextContent("Cannot save tutorial");
    expect(view.view.queryByRole("dialog", { name: "Get started" })).toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: "Reset and start" }));
    await view.view.findByRole("dialog", { name: "Get started" });
    expect(save).toHaveBeenCalledTimes(2);
  });
});

describe("the sections", () => {
  it("are the eight the design files, in order", async () => {
    const view = await settings();
    const nav = view.all(".dx-settings-nav button");

    expect(nav.map((button) => button.dataset.id)).toEqual([...SETTINGS_SECTIONS]);
    expect(nav.map((button) => button.textContent)).toEqual([
      "General",
      "Files & storage",
      "Models",
      "Connections & permissions",
      "Notifications",
      "Account & usage",
      "Commercial license",
      "About & support",
    ]);
  });

  it("opens on General, and says which one is showing", async () => {
    const view = await settings();
    expect(view.find(".dx-settings-content h2")?.textContent).toBe("General");
    expect(view.find(".dx-settings-nav [data-id=general]")?.getAttribute("aria-current")).toBe("page");
  });

  it("shows the section that was chosen", async () => {
    const view = await settings();
    fireEvent.click(view.find(".dx-settings-nav [data-id=notifications]")!);

    expect(view.find(".dx-settings-content h2")?.textContent).toBe("Notifications");
    expect(view.find(".dx-settings-nav [data-id=notifications]")?.getAttribute("aria-current")).toBe("page");
    expect(view.find(".dx-settings-nav [data-id=general]")?.getAttribute("aria-current")).toBeNull();
    expect(view.state().settingsSection).toBe("notifications");
  });

  // The sidebar's account row is a shortcut to the section that is about the
  // account, not a second sign-in flow.
  it("is reachable at Account & usage from the sidebar's account row", async () => {
    const harness = await renderShell();
    fireEvent.click(harness.view.container.querySelector<HTMLElement>("#dx-sidebar [data-act=account]")!);

    expect(harness.state().page).toBe("settings");
    expect(harness.state().settingsSection).toBe("account");
    await waitFor(() => {
      const heading = harness.view.container.querySelector(".dx-settings-content h2");
      if (heading?.textContent !== "Account & usage") throw new Error(`saw ${heading?.textContent}`);
    });
  });
});

describe("a preference that has a backend", () => {
  it("writes Enter to send through the port", async () => {
    const view = await settings("general");
    const toggle = view.find<HTMLButtonElement>("[data-act=preference-toggle][data-id=enterSends]")!;
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(toggle);

    await waitFor(async () => {
      if ((await view.port.settings.get()).enterToSend !== false) throw new Error("the port still says true");
    });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });

  it("writes Reduce motion through the port, and the shell follows it", async () => {
    const view = await settings("general");
    const toggle = view.find<HTMLButtonElement>("[data-act=preference-toggle][data-id=reduced]")!;
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(toggle);

    await waitFor(async () => {
      if ((await view.port.settings.get()).reduceMotion !== true) throw new Error("the port still says false");
    });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    // Reduced motion is a property of the whole workspace, not of this row.
    expect(view.find("#shell")?.className).toContain("dx-reduced");
  });

  it("hides Appearance and displays light without overwriting a saved dark preference", async () => {
    const view = await settings("general");
    expect(view.find("[data-pref=theme]")).toBeNull();
    expect(view.view.queryByText("Appearance")).toBeNull();
    expect(view.find("#shell")?.dataset.theme).toBe("light");

    await view.dispatch({ type: "set-theme", theme: "dark" });
    view.view.unmount();
    const restored = await renderShell({ keepStorage: true });
    expect(restored.state().theme).toBe("dark");
    expect(restored.view.container.querySelector("#shell")).toHaveAttribute("data-theme", "light");
  });

  // UX30-09: each General select sits in the styled box (36px, shared chevron)
  // rather than drawing as the system pop-up button, and opens the workspace list.
  it("draws the General selects in the styled control", async () => {
    const view = await settings("general");
    for (const pref of ["language", "defaultType"]) {
      const select = view.find<HTMLButtonElement>(`[data-pref=${pref}]`)!;
      expect(select.tagName).toBe("BUTTON");
      expect(select.parentElement?.className).toBe("dx-setting-select");
      expect(select.parentElement?.querySelector(".dx-icon")).not.toBeNull();
    }
  });
});

describe("unimplemented stubs stay hidden", () => {
  it("omits unbuilt switches and dead buttons from General, Files, and Notifications", async () => {
    const general = await settings("general");
    expect(general.find("[data-act=preference-toggle][data-id=quickEntry]")).toBeNull();

    const files = await settings("files");
    expect(files.find("[data-act=storage-folder]")).toBeNull();
    expect(files.find("[data-act=trash]")).toBeNull();

    const notifications = await settings("notifications");
    expect(notifications.find("[data-act=preference-toggle][data-id=sound]")).toBeNull();
    expect(notifications.find("[data-act=preference-toggle][data-id=quietActive]")).toBeNull();
  });

  it("opens the external license link when Request a license is pressed", async () => {
    const view = await settings("license");
    const openExternal = vi.spyOn(view.port.system, "openExternal").mockResolvedValue();
    fireEvent.click(view.find("[data-act=license-form]")!);

    await waitFor(() => expect(openExternal).toHaveBeenCalledOnce());
    expect(document.querySelector("dialog#dx-modal")).toBeNull();
  });
});

describe("the avatar picker", () => {
  const openPicker = async () => {
    const view = await settings("account");
    fireEvent.click(view.find("[data-act=avatar-picker]")!);
    const dialog = document.querySelector<HTMLElement>("dialog#dx-modal")!;
    return { view, dialog, group: dialog.querySelector<HTMLElement>("[role=radiogroup]")! };
  };

  it("offers the six static avatars as one radio group", async () => {
    const { dialog, group } = await openPicker();

    expect(dialog.querySelector("#dx-modal-title")?.textContent).toBe("Choose your avatar");
    expect(group.getAttribute("aria-label")).toBe("Dex avatars");
    const choices = [...group.querySelectorAll<HTMLElement>("[data-act=avatar-select]")];
    expect(choices.map((choice) => choice.dataset.id)).toEqual([...AVATAR_IDS]);
    expect(choices.every((choice) => choice.getAttribute("role") === "radio")).toBe(true);
    // The one in use is the one checked, and the only tab stop.
    expect(choices[0].getAttribute("aria-checked")).toBe("true");
    expect(choices.filter((choice) => choice.tabIndex === 0)).toHaveLength(1);
  });

  it("moves the selection with the arrow keys, and with Home and End", async () => {
    const { group } = await openPicker();
    const checked = () => group.querySelector<HTMLElement>("[aria-checked=true]")!;

    expect(checked().dataset.id).toBe("ready");
    for (const [key, id] of [
      ["ArrowRight", "hover"],
      ["ArrowDown", "done"],
      ["ArrowLeft", "hover"],
      ["End", "celebrate"],
      ["Home", "ready"],
      ["ArrowLeft", "celebrate"],
    ]) {
      fireEvent.keyDown(checked(), { key });
      expect(checked().dataset.id).toBe(id);
      expect(checked()).toHaveFocus();
    }
  });

  // Choosing only changes the temporary selection; Save is what commits it.
  it("keeps the change until Save", async () => {
    const { view, dialog, group } = await openPicker();
    fireEvent.keyDown(group.querySelector("[aria-checked=true]")!, { key: "ArrowRight" });
    expect(view.state().avatar).toBe("ready");

    fireEvent.click(dialog.querySelector<HTMLElement>("[data-act=avatar-save]")!);

    expect(view.state().avatar).toBe("hover");
    expect(document.querySelector("dialog#dx-modal")).toBeNull();
    expect(document.querySelector('.od-toast[data-tone="info"]')).toHaveTextContent("Avatar updated");
  });

  it("discards the change on Cancel", async () => {
    const { view, dialog, group } = await openPicker();
    fireEvent.click(group.querySelector<HTMLElement>("[data-act=avatar-select][data-id=think]")!);
    fireEvent.click(dialog.querySelector<HTMLElement>(".dx-form-actions [data-act=modal-close]")!);

    expect(document.querySelector("dialog#dx-modal")).toBeNull();
    expect(view.state().avatar).toBe("ready");
  });

  it("opens again on the avatar that is in use", async () => {
    const { view, dialog, group } = await openPicker();
    fireEvent.click(group.querySelector<HTMLElement>("[data-act=avatar-select][data-id=write]")!);
    fireEvent.click(dialog.querySelector<HTMLElement>("[data-act=avatar-save]")!);
    expect(view.state().avatar).toBe("write");

    fireEvent.click(view.find("[data-act=avatar-picker]")!);
    const reopened = document.querySelector<HTMLElement>("dialog#dx-modal [role=radiogroup]")!;
    expect(reopened.querySelector<HTMLElement>("[aria-checked=true]")?.dataset.id).toBe("write");
  });
});


it("persists a channel selection and checks the selected feed", async () => {
  const original = officecli.updateSettings;
  const update = vi.spyOn(officecli, "updateSettings");
  const check = vi.spyOn(officecli, "checkAppUpdate");
  try {
    const view = await settings("about");
    const select = view.find<HTMLButtonElement>("[data-act=update-channel]")!;
    expect(select.value).toBe("stable");
    chooseWorkspaceValue(select, "beta");
    await waitFor(() => expect(update).toHaveBeenCalledWith({updateChannel: "beta"}));
    await waitFor(() => expect(select.value).toBe("beta"));
    expect(check).toHaveBeenCalled();
    expect(announced()).toContain("does not downgrade");
    // The browser-preview bridge retains settings across mounts in this test suite.
    await original({updateChannel: "stable"});
  } finally { update.mockRestore(); check.mockRestore(); }
});
