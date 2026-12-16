import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createHostHttp } from "../../services/hostHttp";
import { createHostMcp } from "../../services/hostMcp";
import type { McpConfig as McpServerConfig } from "../../shared/uiPort";
import { resetLayers } from "../kit/layers";
import { renderShell } from "../test/renderShell";

const origin = "http://127.0.0.1:12345";
const token = "a".repeat(64);
const collection = "/v1/mcp/servers";
const existing: McpServerConfig = {
  id: "13bd3b1e-f0eb-4cb7-8368-a67a90afca61", name: "Local index", enabled: false,
  transport: "stdio", command: "/bin/index", args: ["--name", "two words", ""],
  approvalPolicy: "follow", envKeys: [], envPassthrough: [],
};

afterEach(() => {
  resetLayers();
  cleanup();
});

function host(
  initial: McpServerConfig[] = [],
  options: {
    obsidianCandidates?: { name: string; path: string; open?: boolean }[];
    statusOf?: (config: McpServerConfig) => { status: string; needsAuth?: boolean; needsSetup?: boolean };
  } = {},
) {
  const servers = new Map(initial.map((server) => [server.id, server]));
  const requests: { method: string; pathname: string; body?: unknown }[] = [];
  const faults = new Set<string>();
  const send = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    expect(url.origin).toBe(origin);
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${token}`);
    requests.push({ method, pathname: url.pathname, ...(body !== undefined && { body }) });
    if (faults.delete(method)) return new Response("test failure", { status: 503 });
    if (url.pathname === "/v1/mcp/obsidian/vaults" && method === "GET") {
      return Response.json({ candidates: options.obsidianCandidates ?? [] });
    }
    if (url.pathname === collection && method === "GET") return Response.json({
      servers: [...servers.values()].map(config => {
        const custom = options.statusOf?.(config);
        const defaultStatus = !config.enabled ? "disabled"
          : config.transport === "builtin" && config.vaults.length === 0 ? "needs_setup"
          : "ready";
        return {
          config,
          status: custom?.status ?? defaultStatus,
          ...(custom?.needsAuth !== undefined && { needsAuth: custom.needsAuth }),
          ...(custom?.needsSetup !== undefined && { needsSetup: custom.needsSetup }),
          toolCount: 0,
        };
      }),
      summary: { lazyIndexTokens: 10, fullSchemaTokens: 80, savedTokens: 70 },
    });
    if (url.pathname.endsWith("/auth") && method === "POST") {
      return new Response("oauth failed", { status: 400 });
    }
    const id = decodeURIComponent(url.pathname.slice(collection.length + 1));
    expect(url.pathname).toBe(`${collection}/${encodeURIComponent(id)}`);
    if (method === "PUT") {
      expect(body.id).toBe(id);
      servers.set(id, body);
    } else if (method === "DELETE") {
      servers.delete(id);
    } else {
      throw new Error(`Unexpected request ${method} ${url.pathname}`);
    }
    return new Response(null, { status: 204 });
  });
  const mcp = createHostMcp(createHostHttp(async () => ({ origin, token }), send));
  return { mcp, requests, servers, faults };
}

async function openSettings(mcp: ReturnType<typeof host>["mcp"]) {
  const { view } = await renderShell({ mcp });
  fireEvent.click(within(view.container.querySelector<HTMLElement>("#dx-sidebar")!).getByRole("button", { name: "MCPs" }));
  return within(await screen.findByRole("region", { name: "MCPs" }));
}

async function add() {
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  fireEvent.click(await screen.findByText("Connect to a custom MCP"));
  return within(await screen.findByRole("form"));
}

it("opens the built-in inspector, directory presets and JSON preview", async () => {
  await renderShell({});
  fireEvent.click(screen.getByRole("button", { name: "MCPs" }));
  fireEvent.click(await screen.findByText("Obsidian"));
  expect(await screen.findByText("Discovered tools")).toBeVisible();
  expect(screen.getByRole("button", { name: "Select vault" })).toBeVisible();
  fireEvent.click(screen.getByText("Back"));
  fireEvent.click(screen.getByText("Browse directory"));
  fireEvent.click(screen.getAllByText("Configure")[0]);
  expect(screen.getByLabelText("Name")).toHaveValue("Notion");
  fireEvent.click(screen.getByText("Cancel"));
  fireEvent.click(screen.getByText("Add"));
  fireEvent.click(await screen.findByText("Import mcpServers JSON"));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: '{"mcpServers":{"fixture":{"command":"node"}}}' } });
  expect(screen.getByText("fixture")).toBeVisible();
});

it("configures Obsidian vaults from detected candidates and manual paths", async () => {
  const obsidian: McpServerConfig = {
    id: "builtin-obsidian", name: "Obsidian", enabled: true, transport: "builtin",
    builtinKind: "obsidian", approvalPolicy: "follow", vaults: [],
  };
  const { mcp, servers } = host([obsidian], {
    obsidianCandidates: [{ name: "Notes", path: "/vaults/Notes", open: true }],
  });
  const section = await openSettings(mcp);
  fireEvent.click(await section.findByRole("button", { name: "Select vault" }));
  const formEl = await screen.findByRole("form");
  const form = within(formEl);
  expect(await form.findByText("/vaults/Notes")).toBeVisible();
  const confirmBtn = formEl.querySelector<HTMLButtonElement>('[data-act="mcp-confirm-vault"]')!;
  fireEvent.click(confirmBtn);
  expect(confirmBtn).toBeDisabled();
  expect(confirmBtn).toHaveTextContent("Added");
  fireEvent.change(form.getByRole("textbox", { name: "Add vault" }), { target: { value: "/vaults/Work" } });
  fireEvent.click(formEl.querySelector<HTMLButtonElement>('[data-act="mcp-add-vault-path"]')!);
  fireEvent.click(form.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.queryByRole("form")).not.toBeInTheDocument());
  expect(servers.get("builtin-obsidian")).toMatchObject({
    id: "builtin-obsidian",
    transport: "builtin",
    builtinKind: "obsidian",
    vaults: [
      { name: "Notes", path: "/vaults/Notes" },
      { name: "Work", path: "/vaults/Work" },
    ],
  });
});

it("manages Stdio and HTTP servers from the top level", async () => {
  const { mcp, requests, servers } = host([existing]);
  const section = await openSettings(mcp);
  const enabled = await section.findByRole("switch", { name: "Local index: Enabled" });
  expect(enabled).not.toBeChecked();
  fireEvent.click(enabled);
  await waitFor(() => expect(enabled).toBeChecked());
  expect(servers.get(existing.id)).toEqual({ ...existing, enabled: true });

  fireEvent.click(section.getByRole("button", { name: "Edit config: Local index" }));
  let dialog = within(await screen.findByRole("form"));
  expect(dialog.getByRole("textbox", { name: "Argument 2" })).toHaveValue("two words");
  expect(dialog.getByRole("textbox", { name: "Argument 3" })).toHaveValue("");
  fireEvent.click(dialog.getByRole("button", { name: "Remove argument 1" }));
  fireEvent.click(dialog.getByRole("button", { name: "Add argument" }));
  fireEvent.change(dialog.getByRole("textbox", { name: "Argument 3" }), { target: { value: "--quiet" } });
  fireEvent.click(dialog.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.queryByRole("form")).not.toBeInTheDocument());
  expect(servers.get(existing.id)).toEqual({ ...existing, enabled: true, args: ["two words", "", "--quiet"] });

  dialog = await add();
  fireEvent.change(dialog.getByRole("textbox", { name: "Name" }), { target: { value: "Remote catalog" } });
  fireEvent.change(dialog.getByRole("textbox", { name: "Command" }), { target: { value: "unused-command" } });
  fireEvent.click(dialog.getByText("Streamable HTTP"));
  expect(dialog.queryByRole("textbox", { name: "Command" })).not.toBeInTheDocument();
  fireEvent.change(dialog.getByRole("textbox", { name: "Server URL" }), { target: { value: "https://example.test/mcp" } });
  fireEvent.click(dialog.getByRole("button", { name: "Save" }));
  expect(await section.findByRole("switch", { name: "Remote catalog: Enabled" })).toBeChecked();
  const remote = [...servers.values()].find((server) => server.name === "Remote catalog");
  expect(remote).toMatchObject({ id: expect.stringMatching(/^[0-9a-f-]{36}$/), name: "Remote catalog", enabled: true,
    transport: "http", url: "https://example.test/mcp" });
  expect(requests.filter(r => r.method === "PUT").at(-1)?.pathname).toBe(`${collection}/${remote!.id}`);

  fireEvent.click(section.getByRole("button", { name: "Edit config: Local index" }));
  fireEvent.click(section.getByText("Delete server"));
  dialog = within(await screen.findByRole("dialog", { name: "Delete server" }));
  fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  expect(servers.has(existing.id)).toBe(true);
  fireEvent.click(section.getByText("Delete server"));
  dialog = within(await screen.findByRole("dialog", { name: "Delete server" }));
  fireEvent.click(dialog.getByRole("button", { name: "Delete server" }));
  await waitFor(() => expect(servers.has(existing.id)).toBe(false));
  expect(requests).toContainEqual({ method: "DELETE", pathname: `${collection}/${existing.id}` });
});

it("validates HTTP configuration and keeps the same draft and ID after a failed save", async () => {
  const { mcp, requests, servers, faults } = host();
  const section = await openSettings(mcp);
  await section.findByText("No matches");
  const dialog = await add();
  fireEvent.change(dialog.getByRole("textbox", { name: "Name" }), { target: { value: "Index" } });
  fireEvent.click(dialog.getByText("Streamable HTTP"));
  const url = dialog.getByRole("textbox", { name: "Server URL" });
  for (const invalid of ["https://user:password@example.test/mcp", "https://example.test/mcp?token=test", "http://example.test/mcp"]) {
    fireEvent.change(url, { target: { value: invalid } });
    fireEvent.click(dialog.getByRole("button", { name: "Save" }));
    expect(await dialog.findByRole("alert")).toHaveTextContent("HTTPS or loopback HTTP");
  }
  expect(requests).toHaveLength(1);

  fireEvent.change(url, { target: { value: "http://127.0.0.1:7000/mcp" } });
  faults.add("PUT");
  fireEvent.click(dialog.getByRole("button", { name: "Save" }));
  expect(await dialog.findByRole("alert")).toHaveTextContent("Could not save");
  expect(url).toHaveValue("http://127.0.0.1:7000/mcp");
  expect(servers.size).toBe(0);
  fireEvent.click(dialog.getByRole("button", { name: "Save" }));
  await section.findByRole("switch", { name: "Index: Enabled" });
  const puts = requests.filter(r => r.method === "PUT");
  expect(puts[1]).toEqual(puts[0]);
});

it("offers a list retry and keeps a failed switch at its persisted value", async () => {
  const { mcp, faults, servers } = host([existing]);
  faults.add("GET");
  const section = await openSettings(mcp);
  expect(await section.findByRole("alert")).toHaveTextContent("Could not load");
  expect(section.getByRole("button", { name: "Add" })).toBeDisabled();
  fireEvent.click(section.getByRole("button", { name: "Retry" }));
  const enabled = await section.findByRole("switch", { name: "Local index: Enabled" });
  faults.add("PUT");
  fireEvent.click(enabled);
  expect(await section.findByRole("alert")).toHaveTextContent("Could not save");
  expect(enabled).not.toBeChecked();
  expect(servers.get(existing.id)).toEqual(existing);
});

it("offers an Edit config shortcut when OAuth authentication fails", async () => {
  const remoteOAuth: McpServerConfig = {
    id: "mcp-notion", name: "Notion", enabled: true, transport: "http",
    url: "https://mcp.notion.com/mcp", authMode: "oauth", headerKeys: [], approvalPolicy: "follow",
  };
  const { mcp } = host([remoteOAuth], {
    statusOf: () => ({ status: "auth_required", needsAuth: true }),
  });
  const section = await openSettings(mcp);
  const authBtn = await section.findByRole("button", { name: "Authenticate" });
  fireEvent.click(authBtn);
  const banner = await section.findByRole("alert");
  expect(banner).toHaveTextContent("OAuth");
  fireEvent.click(within(banner).getByRole("button", { name: "Edit config" }));
  expect(await screen.findByLabelText("Server URL")).toHaveValue("https://mcp.notion.com/mcp");
});

it("lists ready and auth-required MCP servers in the composer / menu", async () => {
  const { mcp } = host([{ ...existing, enabled: true, name: "Notion" }]);
  await renderShell({ mcp });
  const box = screen.getByRole("textbox");
  fireEvent.change(box, { target: { value: "/", selectionStart: 1, selectionEnd: 1 } });
  const allOptions = await screen.findAllByRole("option");
  // Ready MCP ranks first ahead of skills and auth-required MCPs.
  expect(allOptions[0]).toHaveAttribute("data-id", existing.id);
  fireEvent.change(box, { target: { value: "/No", selectionStart: 3, selectionEnd: 3 } });
  const option = await screen.findByRole("option", { name: /Notion/ });
  expect(option.querySelector(".dx-slash-match")?.textContent).toBe("No");
  fireEvent.click(option);
  const token = document.querySelector(`[data-mcp="${existing.id}"]`);
  expect(token).toHaveTextContent("Notion");
  expect(token).toHaveAttribute("data-token-kind", "mcp");
  expect(token?.querySelector("button")).toBeNull();
  fireEvent.keyDown(box, { key: "Backspace" });
  expect(document.querySelector(`[data-mcp="${existing.id}"]`)).toBeNull();
});

it("navigates to MCPs page when selecting an unconfigured MCP from the / menu", async () => {
  await renderShell({});
  const box = screen.getByRole("textbox");
  fireEvent.change(box, { target: { value: "/Obs", selectionStart: 4, selectionEnd: 4 } });
  const option = await screen.findByRole("option", { name: /Obsidian/ });
  expect(option).toHaveAttribute("data-mcp-inactive", "true");
  fireEvent.click(option);
  expect(await screen.findByRole("region", { name: "MCPs" })).toBeVisible();
});
