import { chooseWorkspaceValue } from "../../test/chooseWorkspaceValue";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createHostHttp } from "../../../services/hostHttp";
import { createHostMcp } from "../../../services/hostMcp";
import type { McpServerConfig } from "../../../shared/uiPort";
import { resetLayers } from "../../kit/layers";
import { renderShell } from "../../test/renderShell";

const origin = "http://127.0.0.1:12345";
const token = "a".repeat(64);
const collection = "/v1/mcp/servers";
const existing: McpServerConfig = {
  id: "13bd3b1e-f0eb-4cb7-8368-a67a90afca61", name: "Local index", enabled: false,
  transport: "stdio", command: "/bin/index", args: ["--name", "two words", ""],
};

afterEach(() => {
  resetLayers();
  cleanup();
});

function host(initial: McpServerConfig[] = []) {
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
    if (url.pathname === collection && method === "GET") return Response.json({ servers: [...servers.values()] });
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
  fireEvent.click(within(view.container.querySelector<HTMLElement>("#dx-sidebar")!).getByRole("button", { name: "Settings" }));
  expect(screen.getByRole("heading", { name: "Settings" })).toBeInTheDocument();
  expect(screen.queryByRole("region", { name: "MCP servers" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Connections & permissions" }));
  return within(await screen.findByRole("region", { name: "MCP servers" }));
}

it("manages Stdio and HTTP servers from the normal Settings navigation", async () => {
  const { mcp, requests, servers } = host([existing]);
  const section = await openSettings(mcp);
  const enabled = await section.findByRole("switch", { name: "Local index: Enabled" });
  expect(enabled).not.toBeChecked();
  fireEvent.click(enabled);
  await waitFor(() => expect(enabled).toBeChecked());
  expect(servers.get(existing.id)).toEqual({ ...existing, enabled: true });

  fireEvent.click(section.getByRole("button", { name: "Edit server: Local index" }));
  let dialog = within(await screen.findByRole("dialog", { name: "Edit server" }));
  expect(dialog.getByRole("textbox", { name: "Argument 2" })).toHaveValue("two words");
  expect(dialog.getByRole("textbox", { name: "Argument 3" })).toHaveValue("");
  fireEvent.click(dialog.getByRole("button", { name: "Remove argument 1" }));
  fireEvent.click(dialog.getByRole("button", { name: "Add argument" }));
  fireEvent.change(dialog.getByRole("textbox", { name: "Argument 3" }), { target: { value: "--quiet" } });
  fireEvent.click(dialog.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(servers.get(existing.id)).toEqual({ ...existing, enabled: true, args: ["two words", "", "--quiet"] });

  fireEvent.click(section.getByRole("button", { name: "Add server" }));
  dialog = within(await screen.findByRole("dialog", { name: "Add server" }));
  fireEvent.change(dialog.getByRole("textbox", { name: "Name" }), { target: { value: "Remote catalog" } });
  fireEvent.change(dialog.getByRole("textbox", { name: "Command" }), { target: { value: "unused-command" } });
  chooseWorkspaceValue(dialog.getByRole("combobox", { name: "Transport" }), "http");
  expect(dialog.queryByRole("textbox", { name: "Command" })).not.toBeInTheDocument();
  fireEvent.change(dialog.getByRole("textbox", { name: "Server URL" }), { target: { value: "https://example.test/mcp" } });
  fireEvent.click(dialog.getByRole("button", { name: "Save" }));
  expect(await section.findByRole("switch", { name: "Remote catalog: Enabled" })).not.toBeChecked();
  const remote = [...servers.values()].find((server) => server.name === "Remote catalog");
  expect(remote).toEqual({ id: expect.stringMatching(/^[0-9a-f-]{36}$/), name: "Remote catalog", enabled: false,
    transport: "http", url: "https://example.test/mcp" });
  expect(requests.at(-1)?.pathname).toBe(`${collection}/${remote!.id}`);

  fireEvent.click(section.getByRole("button", { name: "Delete server: Local index" }));
  dialog = within(await screen.findByRole("dialog", { name: "Delete server" }));
  fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  expect(servers.has(existing.id)).toBe(true);
  fireEvent.click(section.getByRole("button", { name: "Delete server: Local index" }));
  dialog = within(await screen.findByRole("dialog", { name: "Delete server" }));
  fireEvent.click(dialog.getByRole("button", { name: "Delete server" }));
  await waitFor(() => expect(section.queryByRole("switch", { name: "Local index: Enabled" })).not.toBeInTheDocument());
  expect(requests.at(-1)).toEqual({ method: "DELETE", pathname: `${collection}/${existing.id}` });
});

it("validates HTTP configuration and keeps the same draft and ID after a failed save", async () => {
  const { mcp, requests, servers, faults } = host();
  const section = await openSettings(mcp);
  await section.findByText("No MCP servers configured.");
  fireEvent.click(section.getByRole("button", { name: "Add server" }));
  const dialog = within(await screen.findByRole("dialog", { name: "Add server" }));
  fireEvent.change(dialog.getByRole("textbox", { name: "Name" }), { target: { value: "Index" } });
  chooseWorkspaceValue(dialog.getByRole("combobox", { name: "Transport" }), "http");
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
  expect(requests.at(-1)).toEqual(requests.at(-2));
});

it("offers a list retry and keeps a failed switch at its persisted value", async () => {
  const { mcp, faults, servers } = host([existing]);
  faults.add("GET");
  const section = await openSettings(mcp);
  expect(await section.findByRole("alert")).toHaveTextContent("Could not load");
  expect(section.getByRole("button", { name: "Add server" })).toBeDisabled();
  fireEvent.click(section.getByRole("button", { name: "Retry" }));
  const enabled = await section.findByRole("switch", { name: "Local index: Enabled" });
  faults.add("PUT");
  fireEvent.click(enabled);
  expect(await section.findByRole("alert")).toHaveTextContent("Could not save");
  expect(enabled).not.toBeChecked();
  expect(servers.get(existing.id)).toEqual(existing);
});
