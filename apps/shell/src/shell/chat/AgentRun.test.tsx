/**
 * One run, as the conversation shows it — AGENT-STATE-STANDARD §02, §03.
 *
 * The card is driven entirely from the task record, so these mount the shell
 * against the approved prototype's sample workspace with one run staged in each
 * of the eleven states its review pages show (`prototypeRun`). What is asserted
 * is what the user can act on: the state in words, and exactly which buttons
 * are valid right now.
 *
 * The negative half matters as much. An action offered in the wrong state is a
 * promise the runtime will refuse — Retry on a run that is still going, Review
 * with nothing to review — and an actions row with nothing in it still takes its
 * gap, which is why "complete" and "input" have to draw none at all.
 */
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLayers } from "../kit/layers";
import {
  PROTOTYPE_CHAT_IDS,
  PROTOTYPE_FOLDER_IDS,
  prototypeFiles,
  prototypeFolders,
  prototypeRun,
  prototypeTasks,
} from "../port/fake/prototypeSeed";
import { holdOnline } from "../state/useOnline";
import { renderShell } from "../test/renderShell";
import type { AgentEvent, AgentTask } from "../../shared/uiPort";

afterEach(() => {
  holdOnline(null);
  resetLayers();
  cleanup();
});

/** The prototype's workspace with one run staged, and its conversation open. */
async function stage(key: string, patch: (task: AgentTask) => AgentTask = (task) => task) {
  const now = Date.now();
  const staged = patch(prototypeRun(key, now)!);
  const tasks = prototypeTasks()
    .reverse()
    .map((task) => (task.conversationId === staged.conversationId ? staged : task));
  const shell = await renderShell({ folders: prototypeFolders(), files: prototypeFiles(now), tasks });
  await shell.dispatch({
    type: "open-chat",
    chat: { folderId: PROTOTYPE_FOLDER_IDS.launch, conversationId: PROTOTYPE_CHAT_IDS.plan },
  });

  const card = () => shell.view.container.querySelector<HTMLElement>(".dx-agent-run");
  await waitFor(() => {
    if (!card()) throw new Error(`the ${key} run card was never drawn`);
  });
  return {
    ...shell,
    card: () => card()!,
    status: () => card()!.querySelector(".dx-agent-status-label")?.textContent ?? "",
    /** The `data-act` of every button in the actions row, in the order drawn. */
    actions: () =>
      [...card()!.querySelectorAll<HTMLElement>(".dx-agent-run-actions [data-act]")].map(
        (button) => button.dataset.act ?? "",
      ),
    actionsRow: () => card()!.querySelector(".dx-agent-run-actions"),
    action: (act: string) => card()!.querySelector<HTMLButtonElement>(`[data-act=${act}]`),
    composer: () => shell.view.container.querySelector<HTMLElement & { value: string }>("#dx-conversation [data-draft]")!,
    stopButtons: () => shell.view.container.querySelectorAll<HTMLButtonElement>('#dx-conversation [data-act="task-stop"]'),
  };
}

describe("the state in words", () => {
  const titles: Array<[string, string, string]> = [
    ["planning", "Planning", "preparing"],
    ["reading", "Reading files", "running"],
    ["working", "Preparing changes", "running"],
    ["checking", "Checking results", "running"],
    ["input", "Needs input", "waiting"],
    ["review", "Ready for review", "review"],
    ["complete", "Complete", "completed"],
    ["stopped", "Stopped", "stopped"],
    ["failed", "Couldn’t finish", "failed"],
    ["partial", "Partly complete", "partial"],
    ["offline", "Connection lost", "interrupted"],
  ];

  for (const [key, title, dataStatus] of titles) {
    it(`says "${title}" for a ${key} run`, async () => {
      const run = await stage(key);
      const goals: Record<string, string> = {
        planning: "Preparing the plan", reading: "Read the selected files",
        working: "Prepare changes", checking: "Check the result",
      };
      expect(run.status()).toContain(key === "complete" ? "Worked for" : title);
      if (goals[key]) expect(run.card().querySelector(".dx-agent-timeline")).toHaveTextContent(goals[key]);
      expect(run.card().dataset.status).toBe(dataStatus);
      // The card names itself by state and title, for anyone not looking at it.
      expect(run.card().getAttribute("aria-label")).toBe(`${title}: Launch plan & copy`);
    });
  }
});

describe("reviewed tools in the conversation", () => {
  const approvals = [
    { kind: "edit_review", title: "Run helper script?", optionId: "run-script-once-a", label: "Script source", value: '"console.log(42)"', expectedDisplay: "console.log(42)" },
    { kind: "sandbox_escalation", title: "Allow file access?", optionId: "run-script-once-b", label: "Allow writing", value: "/test data/input.csv", expectedDisplay: "/test data/input.csv" },
    { kind: "mcp_approval", title: "Use MCP?", optionId: "allow-mcp-c", label: "Arguments", value: '{"name":"Quarterly report"}', expectedDisplay: '{"name":"Quarterly report"}' },
  ];

  it.each(approvals)("shows plain intent with collapsed technical details for $title and submits in one click", async ({ kind, title, optionId, label, value, expectedDisplay }) => {
    const run = await stage("input", task => ({
      ...task,
      question: {
        id: "gate:1", kind, text: "Allow the requested action once?", allowFreeform: false,
        details: [{ label, value }],
        options: [{ id: optionId, label: "Allow once", recommended: true }, { id: "reject", label: "Reject" }],
      },
    }));
    let finish!: () => void;
    const answer = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    run.port.agent.answer = answer;
    const form = run.view.getByRole("group", { name: title });
    expect(form.closest(".dx-chat-composer-wrap")).not.toBeNull();
    expect(run.card()).not.toContainElement(form);
    const allow = within(form).getByRole("button", { name: "Allow" });
    const reject = within(form).getByRole("button", { name: "Don't allow" });
    const tech = form.querySelector(".dx-approval-details")!;
    expect(tech).not.toBeVisible();
    fireEvent.click(within(form).getByRole("button", { name: "Details" }));
    expect(tech).toBeVisible();
    expect(tech.querySelector("dt")?.textContent).toBe(label);
    expect(tech.querySelector("dd pre")?.textContent).toBe(expectedDisplay);
    const choice = kind === "mcp_approval" ? reject : allow;
    fireEvent.click(choice);
    fireEvent.click(choice);
    expect(allow).toBeDisabled();
    expect(reject).toBeDisabled();
    expect(form.querySelector(".dx-approval-spinner")).not.toBeNull();
    expect(answer).toHaveBeenCalledExactlyOnceWith({ optionId: kind === "mcp_approval" ? "reject" : optionId });
    finish();
    await waitFor(() => expect(allow).toBeEnabled());
  });

  it("does not report a verified source when the network script caught a certificate error", async () => {
    const run = await stage("complete", task => ({ ...task, id: "source-lookup", toolResults: [{
      callId: "lookup", kind: "script", name: "script_run_with_network",
      text: JSON.stringify({ stdout: "URL\nhttps://www.dota2.com/news/updates\nERR URLError(SSLCertVerificationError)", stderr: "", code: 0 }),
    }] }));
    const card = run.card().querySelector('[data-tool-result="script"]')!;
    expect(card.querySelector("summary")).toHaveTextContent("Source could not be verified");
    expect(card).not.toHaveAttribute("open");
    expect(run.card().querySelector(".dx-agent-summary")).toHaveTextContent("Couldn't verify the source at www.dota2.com.");
  });

  it.each(["Allow", "Don't allow"])("submits %s directly for network approval", async label => {
    const run = await stage("input", task => ({ ...task, question: {
      kind: "sandbox_escalation", id: "network", text: "Allow network access?", allowFreeform: false,
      approvalScope: { network: true },
      details: [{ label: "Outbound network", value: "Any reachable destination for this run." }],
      options: [{ id: "run-script-once-n", label: "Allow once" }, { id: "reject", label: "Reject" }],
    } }));
    const answer = vi.fn(async () => {});
    run.port.agent.answer = answer;
    const form = run.view.getByRole("group", { name: "Allow internet access?" });
    fireEvent.click(within(form).getByRole("button", { name: label }));
    await waitFor(() => expect(answer).toHaveBeenCalledExactlyOnceWith({
      optionId: label === "Don't allow" ? "reject" : "run-script-once-n",
    }));
  });

  it.each([
    ["MacIntel", "Enter", "run-script-once-n", "⌘↩", "Meta+Enter", { metaKey: true }],
    ["Win32", "Enter", "run-script-once-n", "Ctrl↩", "Control+Enter", { ctrlKey: true }],
    ["Win32", "Escape", "reject", "Ctrl↩", "Control+Enter", {}],
  ] as const)("%s: shows shortcut labels and handles %s only outside the input", async (
    platform, key, optionId, legend, shortcut, modifiers,
  ) => {
    const platformMock = vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    try {
      const run = await stage("input", task => ({ ...task, question: {
        kind: "sandbox_escalation", id: "network", text: "Allow internet access?", allowFreeform: false,
        approvalScope: { network: true },
        options: [{ id: "run-script-once-n", label: "Allow once" }, { id: "reject", label: "Reject" }],
      } }));
      const answer = vi.fn(async () => {});
      run.port.agent.answer = answer;
      const dock = run.view.getByRole("group", { name: "Allow internet access?" });
      const allow = within(dock).getByRole("button", { name: "Allow", exact: true });
      const reject = within(dock).getByRole("button", { name: "Don't allow", exact: true });
      expect(allow).toHaveAttribute("aria-keyshortcuts", shortcut);
      expect(reject).toHaveAttribute("aria-keyshortcuts", "Escape");
      expect(within(allow).getByText(legend)).toHaveAttribute("aria-hidden", "true");
      expect(within(reject).getByText("Esc")).toHaveAttribute("aria-hidden", "true");
      expect(dock).not.toContainElement(document.activeElement as HTMLElement);
      run.composer().focus();
      fireEvent.keyDown(run.composer(), { key, ...modifiers });
      expect(answer).not.toHaveBeenCalled();
      allow.focus();
      fireEvent.keyDown(allow, { key, ...modifiers });
      await waitFor(() => expect(answer).toHaveBeenCalledExactlyOnceWith({ optionId }));
    } finally {
      platformMock.mockRestore();
    }
  });

  it("shows restored approvals and the typed reply inside the original turn", async () => {
    const reason = "不用联网，用我粘贴的内容";
    const run = await stage("complete", task => ({
      ...task,
      networkDeclined: true,
      messages: [
        { id: "request", role: "user", text: "Check the news", createdAt: 1 },
        { id: "feedback", role: "user", text: reason, createdAt: 2 },
        { id: `${task.id}:3`, role: "agent", text: "Continuing with your instructions.", createdAt: 3 },
      ],
      sourceMessageId: "request",
      resolvedApprovals: [
        { gateId: "g1", kind: "sandbox_escalation", optionId: "run-script-once-1", resolvedAt: new Date(1).toISOString(),
          approvalScope: { network: true }, details: [{ label: "Purpose", value: "Check the update" }] },
        { gateId: "g2", kind: "sandbox_escalation", optionId: "reject", reason, replyMessageId: "feedback",
          resolvedAt: new Date(2).toISOString(), approvalScope: { network: true },
          details: [{ label: "Outbound network", value: "All websites for this run" }] },
      ],
    }));
    expect(run.view.container.querySelector("[data-approval]")).toBeNull();
    const allowed = run.card().querySelector('[data-approval-record="g1"] summary');
    expect(allowed).toHaveTextContent("Allowed internet access · Check the update");
    const rejection = run.card().querySelector<HTMLDetailsElement>('[data-approval-record="g2"]')!;
    expect(rejection.querySelector("summary")).toHaveTextContent(`Declined · “${reason}”`);
    expect(rejection.querySelector("dd")).not.toBeVisible();
    rejection.open = true;
    expect(rejection.querySelector("dd")).toBeVisible();
    expect(run.card().querySelector(".dx-message.dx-user")).toHaveTextContent(reason);
    expect(run.card()).toHaveTextContent("Continuing with your instructions.");
    expect(run.status()).not.toContain("Rejected");
  });

  it("renders each script attempt chronologically in the timeline without collapsing into Earlier attempts", async () => {
    const lookup = { kind: "script" as const, name: "script_run_with_network", purpose: "Read the official update" };
    const run = await stage("complete", task => ({ ...task, toolResults: [
      { ...lookup, callId: "first", text: "ERR CERTIFICATE_VERIFY_FAILED" },
      { ...lookup, callId: "second", text: JSON.stringify({ code: 0, stdout: "Update text", stderr: "" }) },
      { ...lookup, purpose: "Check release date", callId: "third", text: "Date" },
    ] }));
    const entries = [...run.card().querySelectorAll<HTMLDetailsElement>('[data-tool-result="script"]')];
    expect(entries).toHaveLength(3);
    expect(within(run.card()).queryByText(/Earlier attempts/)).toBeNull();
    expect(entries[0].open).toBe(false);
    expect(entries[0].closest("li")).toHaveAttribute("data-step-state", "failed");
    expect(entries[0].querySelector("summary")).toHaveTextContent("Run network script: Read the official update");
    expect(entries[0].querySelector("summary")).toHaveTextContent("Source could not be verified");
    expect(entries[0]).toHaveTextContent("Certificate verification failed");
    expect(entries[1].closest("li")).toHaveAttribute("data-step-state", "completed");
    expect(entries[1].querySelector("summary")?.textContent).not.toMatch(/Finished|Done/);
    expect(entries[1]).toHaveTextContent("Update text");
    expect(entries[2].querySelector("summary")).toHaveTextContent("Run network script: Check release date");
    expect(entries[2]).toHaveTextContent("Date");
    expect(run.status()).toContain("Worked for");
  });

  it("renders prior failed tool attempts above a subsequent pending sandbox approval", async () => {
    const run = await stage("input", task => ({
      ...task,
      toolResults: [{
        callId: "attempt-1",
        kind: "script",
        name: "script_run_with_network",
        purpose: "Check official patch notes",
        failed: true,
        text: JSON.stringify({ code: 1, stdout: "", stderr: "ModuleNotFoundError: No module named 'requests'" }),
      }],
      question: {
        kind: "sandbox_escalation",
        id: "attempt-2-gate",
        text: "Run this script with outbound network access once?",
        allowFreeform: false,
        details: [
          { label: "Purpose", value: "Check official patch notes" },
          { label: "Outbound network", value: "Any reachable destination for this run." },
          { label: "Script source", value: '"import urllib.request"' },
        ],
        options: [{ id: "run-script-once-retry", label: "Allow once" }, { id: "reject", label: "Reject" }],
      },
    }));
    const prior = run.card().querySelector('[data-tool-result="script"]')!;
    const approval = run.view.getByRole("group", { name: "Allow internet access?" });
    expect(prior.compareDocumentPosition(approval) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(approval).getByText("Purpose: Check official patch notes")).toBeVisible();
    expect(within(approval).getByText("This time only. The script can reach any website.")).toBeVisible();
  });

  it("groups three empty searches and focuses the draft so pasted material can be sent", async () => {
    const run = await stage("complete", task => ({
      ...task, id: "empty-search", sourceLookup: "empty",
      steps: [1, 2, 3].map(n => ({
        id: `step-${n}`, label: "Model request", state: "done",
        calls: [{ callId: `search-${n}`, name: "web_search", status: "done", sourceLookup: "empty", target: `Query ${n}` }],
      })),
    }));
    expect(run.status()).toBe("Source material needed");
    expect(run.card().querySelector(".dx-agent-summary")).toHaveTextContent("No sources found");
    const progress = run.card().querySelector<HTMLDetailsElement>("[data-agent-progress]")!;
    const lookups = progress.querySelector<HTMLDetailsElement>("[data-web-lookups]")!;
    expect(progress.open).toBe(false);
    expect(lookups.open).toBe(false);
    expect(progress.querySelectorAll("[data-web-lookups]")).toHaveLength(1);
    const summary = lookups.querySelector("summary")!;
    expect(summary).toHaveTextContent("3 searches");
    const heading = within(summary).getByText("Source lookups").parentElement!;
    expect(heading.firstElementChild?.matches("svg[aria-hidden='true']")).toBe(true);
    fireEvent.click(summary);
    expect(lookups.open).toBe(true);
    fireEvent.click(summary);
    expect(lookups.open).toBe(false);
    expect(within(lookups).getAllByText("No results")).toHaveLength(3);
    expect(run.card()).not.toHaveTextContent("0 results");
    fireEvent.change(run.composer(), { target: { value: "Source excerpt begins here" } });
    fireEvent.click(run.action("task-paste-source")!);
    expect(run.composer()).toHaveFocus();
    expect(run.composer()).toHaveValue("Source excerpt begins here");
    const send = vi.spyOn(run.port.agent, "send");
    fireEvent.click(run.view.getByTitle("Send message"));
    await waitFor(() => expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      text: "Source excerpt begins here", conversationId: PROTOTYPE_CHAT_IDS.plan,
    })));
  });

  it("lets both turn grids and the progress timeline shrink around single-line lookups", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const css = readFileSync(resolve(process.cwd(), "src/shell/styles/product.css"), "utf8");
    const column = /grid-template-columns:\s*minmax\(0,\s*1fr\)/;
    expect(/^\.dx-turn-agent\s*\{([^}]*)\}/m.exec(css)?.[1]).toMatch(column);
    expect(/^#dx-workspace \.dx-turn \.dx-agent-run\s*\{([^}]*)\}/m.exec(css)?.[1]).toMatch(column);
    expect(/^\.dx-agent-process,\s*\.dx-agent-timeline\s*\{([^}]*)\}/m.exec(css)?.[1]).toContain("min-width: 0");
  });

  it("prevents horizontal scrollbars on the chat scroller and running progress timeline", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const css = readFileSync(resolve(process.cwd(), "src/shell/styles/product.css"), "utf8");
    expect(/^\.dx-chat-scroll\s*\{([^}]*)\}/m.exec(css)?.[1]).toContain("overflow-x: hidden");
    expect(/^\.dx-agent-timeline\[aria-busy="true"\]\s*\{([^}]*)\}/m.exec(css)?.[1]).toContain("overflow-x: hidden");
    expect(/^\.dx-agent-timeline \.dx-agent-process > summary\s*\{([^}]*)\}/m.exec(css)?.[1]).toContain("margin-right: 0");
    expect(/^\.dx-agent-thought-live\s*\{([^}]*)\}/m.exec(css)?.[1]).toContain("overflow-x: hidden");
  });

  it("keeps mixed lookups in call order with concise counts and quiet successes", async () => {
    const url = `https://www.example.org/news/${"a".repeat(128)}#notes`;
    const run = await stage("complete", task => ({
      ...task, id: "mixed-lookups", steps: [{
        id: "s1", label: "Model request", state: "done", calls: [
          { callId: "q", name: "web_search", status: "done", target: "release notes", sourceLookup: "found", summary: "8 results" },
          { callId: "old", name: "web_search", status: "skipped", target: "superseded" },
          { callId: "p", name: "web_fetch", status: "done", target: url, sourceLookup: "found", summary: "  December update  " },
          { callId: "p2", name: "web_fetch", status: "done", target: "http://www.example.net/news", summary: "http://www.example.net/news" },
          { callId: "q2", name: "web_search", status: "done", target: "other notes", summary: "1 results" },
        ],
      }],
    }));
    const group = run.card().querySelector<HTMLElement>("[data-web-lookups]")!;
    expect(group.querySelector("summary")).toHaveTextContent("2 searches · 2 pages");
    expect([...group.querySelectorAll("li.dx-step-call .dx-lookup-label")].map(el => el.textContent))
      .toEqual(["release notes", "December update", "example.net/news", "other notes"]);
    expect(group).not.toHaveTextContent(/Web search:|Fetch webpage:|Results found|Finished|superseded/);
    expect(within(group).getByText("release notes")).toHaveAttribute("title", "release notes");
    expect(within(group).getByText("December update")).toHaveAttribute("title", url);
    expect([...group.querySelectorAll("li small")].map(el => el.textContent))
      .toEqual(["8 results", "example.org", "example.net", "1 result"]);
    const open = vi.spyOn(run.port.system, "openExternal").mockResolvedValue(undefined);
    fireEvent.click(within(group).getByText("December update"));
    expect(open).toHaveBeenCalledExactlyOnceWith(url);
  });

  it("opens blocked and failed HTTP(S) pages manually but never opens other targets", async () => {
    const blocked = "https://www.example.org/private";
    const failed = "http://example.net/missing";
    const run = await stage("complete", task => ({
      ...task, id: "blocked-pages", steps: [{
        id: "s1", label: "Model request", state: "done", calls: [
          { callId: "blocked", name: "web_fetch", status: "done", sourceLookup: "unavailable", target: blocked, summary: "403 Forbidden" },
          { callId: "failed", name: "web_fetch", status: "failed", target: failed, summary: "Request failed" },
          ...["file:///etc/hosts", "javascript:alert(1)", "https://", "not a URL"].map(target =>
            ({ callId: target, name: "web_fetch", status: "done" as const, target })),
        ],
      }],
    }));
    const group = run.card().querySelector<HTMLElement>("[data-web-lookups]")!;
    expect(group.querySelector("summary")).toHaveTextContent("6 pages");
    expect(group).not.toHaveTextContent(/403 Forbidden|Request failed/);
    expect(within(group).getAllByText("Unavailable")).toHaveLength(2);
    const open = vi.spyOn(run.port.system, "openExternal").mockRejectedValue(new Error("blocked"));
    expect(group.querySelectorAll("li button[type=button]")).toHaveLength(2);
    fireEvent.click(within(group).getByText("example.org/private"));
    fireEvent.click(within(group).getByText("example.net/missing"));
    expect(open.mock.calls).toEqual([[blocked], [failed]]);
  });

  it("shows the first eight lookups and reveals the remainder inline", async () => {
    const run = await stage("complete", task => ({
      ...task, id: "many-lookups", steps: [{
        id: "s1", label: "Model request", state: "done", calls: Array.from({ length: 10 }, (_, i) => ({
          callId: `q${i}`, name: "web_search", status: "done", target: `Query ${i + 1}`, summary: "0 results",
        })),
      }],
    }));
    const group = run.card().querySelector<HTMLElement>("[data-web-lookups]")!;
    fireEvent.click(group.querySelector("summary")!);
    expect(group.querySelector("summary")).toHaveTextContent("10 searches");
    expect(group.querySelectorAll("li.dx-step-call")).toHaveLength(8);
    expect(group).toHaveTextContent("Query 8");
    expect(group).not.toHaveTextContent(/Query 9|0 results/);
    fireEvent.click(within(group).getByText("Show 2 more"));
    expect(group.querySelectorAll("li.dx-step-call")).toHaveLength(10);
    expect(within(group).getAllByText("No results")).toHaveLength(10);
    expect(group).toHaveTextContent("Query 10");
    expect(group).not.toHaveTextContent("Show 2 more");
  });

  it("offers an explicit retry after refusing network access", async () => {
    const run = await stage("stopped", task => ({
      ...task, id: "declined-lookup", outcome: "rejected", networkDeclined: true,
    }));
    let finish!: () => void;
    const retry = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    run.port.agent.retry = retry;
    expect(run.card().querySelector(".dx-agent-summary")).toHaveTextContent("Network access declined");
    expect(run.action("task-paste-source")).toBeEnabled();
    expect(retry).not.toHaveBeenCalled();
    const button = within(run.card()).getByRole("button", { name: "Regenerate" });
    fireEvent.click(button);
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(retry).toHaveBeenCalledExactlyOnceWith("declined-lookup");
    await act(async () => finish());
    expect(button).toBeEnabled();
  });

  it("keeps an actual result complete even when an earlier lookup failed", async () => {
    const run = await stage("complete", task => ({
      ...task, sourceLookup: "unavailable",
    }));
    expect(run.status()).toContain("Worked for");
    expect(run.card().querySelector(".dx-agent-result")).toHaveTextContent("Ready to open");
    expect(run.action("task-paste-source")).toBeNull();
  });

  it("uses the running lookup goal in the status row and hides tool names in progress", async () => {
    const run = await stage("working", task => ({
      ...task, steps: [{ id: "lookup", label: "Model request", state: "active",
        calls: [{ callId: "search", name: "web_search", target: "Patch notes", status: "running" }],
      }],
    }));
    expect(run.status()).toBe("Looking for source material");
    expect(run.card().querySelector(".dx-agent-summary")).toBeNull();
    expect(run.card().querySelector(".dx-agent-step")).toHaveTextContent("Web search: Patch notes");
    expect(run.card().querySelector(".dx-turn-actions")).toBeNull();
  });

  it("renders script output and MCP previews as unified timeline step rows", async () => {
    const run = await stage("complete", task => ({
      ...task,
      toolResults: [
        { callId: "script-1", kind: "script", failed: true,
          text: JSON.stringify({ code: 7, stdout: "one record\n", stderr: "Permission denied", requiresApproval: true }) },
        { callId: "mcp-1", kind: "mcp", name: "List reports",
          text: JSON.stringify([{ type: "text", text: "<b>Annual report</b>" }, { type: "image", data: "encoded" }]) },
        { callId: "mcp-2", kind: "mcp", name: "Report preview", text: "Partial output", truncated: true },
      ],
    }));
    const script = run.card().querySelector<HTMLDetailsElement>('[data-tool-result="script"]')!;
    const [reports, preview] = run.card().querySelectorAll<HTMLDetailsElement>('[data-tool-result="mcp"]');
    expect(script.closest("li")).toHaveAttribute("data-step-state", "failed");
    expect(script.querySelector("summary")).toHaveTextContent("Run script");
    expect(script.querySelector("summary")).toHaveTextContent("Failed");
    expect(script.querySelector("summary")?.textContent).not.toContain("Helper step");
    expect(script).toHaveTextContent("Exit code: 7");
    expect(script).toHaveTextContent("Additional permission required.");
    expect([...script.querySelectorAll("pre")].map(block => block.textContent)).toEqual(["one record\n", "Permission denied"]);
    expect(reports.closest("li")).toHaveAttribute("data-step-state", "completed");
    expect(reports.querySelector("summary")).toHaveTextContent("External tool (List reports)");
    expect(reports.querySelector("summary")?.textContent).not.toMatch(/Done|Finished/);
    expect(reports.querySelector("pre")?.textContent).toBe("<b>Annual report</b>\n\nNon-text tool output");
    expect(reports.querySelector("b")).toBeNull();
    expect(preview).toHaveTextContent("Output preview");
    expect(preview).toHaveTextContent("Partial output");
    expect(preview).not.toHaveTextContent("Annual report");
  });

  it("formats mcp_call_tool rows as Server · tool: target and renders structured Arguments and Result", async () => {
    const run = await stage("complete", task => ({
      ...task,
      id: "mcp-lazy-timeline",
      steps: [
        {
          id: "s1",
          label: "Model request",
          state: "done",
          calls: [
            {
              callId: "c-obsidian",
              name: "mcp_call_tool",
              serverId: "builtin-obsidian",
              toolName: "obsidian_read_note",
              target: "Projects/Roadmap.md",
              status: "done",
              durationMs: 1200,
            },
            {
              callId: "c-notion",
              name: "mcp_call_tool",
              serverId: "mcp-notion",
              toolName: "notion-search",
              target: "Q3 roadmap",
              status: "done",
              durationMs: 2300,
            },
          ],
        },
      ],
      toolResults: [
        {
          callId: "c-obsidian",
          kind: "mcp",
          name: "mcp_call_tool",
          serverId: "builtin-obsidian",
          toolName: "obsidian_read_note",
          arguments: { path: "Projects/Roadmap.md" },
          text: JSON.stringify([{ type: "text", text: "# Q3 Roadmap" }]),
        },
        {
          callId: "c-notion",
          kind: "mcp",
          name: "mcp_call_tool",
          serverId: "mcp-notion",
          toolName: "notion-search",
          arguments: { query: "Q3 roadmap" },
          text: JSON.stringify([{ type: "text", text: "Found Q3 roadmap page" }]),
        },
      ],
    }));
    const [obsidian, notion] = run.card().querySelectorAll<HTMLDetailsElement>('[data-tool-result="mcp"]');
    expect(obsidian.querySelector("summary")).toHaveTextContent("Obsidian · read_note: Projects/Roadmap.md");
    expect(obsidian.querySelector("summary")?.textContent).not.toContain("call_tool");
    expect(obsidian).toHaveTextContent("Arguments");
    expect(obsidian).toHaveTextContent("Result");
    expect([...obsidian.querySelectorAll("pre")].map(el => el.textContent)).toEqual([
      JSON.stringify({ path: "Projects/Roadmap.md" }, null, 2),
      "# Q3 Roadmap",
    ]);
    expect(notion.querySelector("summary")).toHaveTextContent("Notion · search: Q3 roadmap");
    expect(notion.querySelector("summary")?.textContent).not.toContain("call_tool");
    expect([...notion.querySelectorAll("pre")].map(el => el.textContent)).toEqual([
      JSON.stringify({ query: "Q3 roadmap" }, null, 2),
      "Found Q3 roadmap page",
    ]);
  });

  it("merges matched script tool results into their chronological step rows without duplicate helper cards", async () => {
    const scriptPayload = JSON.stringify({ code: 0, signal: null, stdout: "/usr/bin/python3\n", stderr: "" });
    const failedFilePayload = JSON.stringify({ code: 1, signal: null, stdout: "", stderr: "boom" });
    const certPayload = JSON.stringify({
      code: 0,
      signal: null,
      stdout: "URL https://www.dota2.com/news/updates\nERR URLError(SSLCertVerificationError)",
      stderr: "",
    });
    const run = await stage("complete", task => ({
      ...task,
      id: "merged-script-timeline",
      steps: [
        {
          id: "s1",
          label: "Model request",
          state: "done",
          calls: [
            { callId: "c-list", name: "fs_list", target: ".", status: "done", durationMs: 144, summary: '{"entries":[]}' },
            { callId: "c-script", name: "script_run", status: "done", durationMs: 41, summary: scriptPayload },
            { callId: "c-file", name: "script_run_with_file", status: "failed", durationMs: 85, summary: failedFilePayload },
            { callId: "c-net", name: "script_run_with_network", target: "Check updates", status: "done", durationMs: 120, summary: certPayload },
            { callId: "c-plan", name: "plan_update", target: "Generate Excel", status: "done", durationMs: 7, summary: "1/3 steps" },
          ],
        },
        { id: "s2", label: "Model request", state: "active" },
      ],
      toolResults: [
        { callId: "c-script", kind: "script", name: "script_run", text: scriptPayload },
        { callId: "c-file", kind: "script", name: "script_run_with_file", failed: true, text: failedFilePayload },
        { callId: "c-net", kind: "script", name: "script_run_with_network", purpose: "Check updates", text: certPayload },
      ],
    }));

    const card = run.card();
    const steps = [...card.querySelectorAll<HTMLLIElement>(".dx-agent-steps > li.dx-agent-step")];
    expect(steps).toHaveLength(5);
    expect(card.querySelectorAll('[data-tool-result="script"]')).toHaveLength(3);
    expect(card.textContent).not.toContain("Helper step");
    expect(card.textContent).not.toContain("script_run");

    const scriptStep = steps[1];
    const scriptDetails = scriptStep.querySelector<HTMLDetailsElement>('[data-tool-result="script"]')!;
    expect(scriptStep).toHaveAttribute("data-step-state", "completed");
    expect(scriptDetails.open).toBe(false);
    expect(scriptDetails.querySelector("summary")).toHaveTextContent("Run script");
    expect(scriptDetails.querySelector("summary .dx-step-duration")).toHaveTextContent("41ms");
    expect(scriptDetails.querySelector("summary")?.textContent).not.toMatch(/Finished|Done/);
    expect(scriptDetails.querySelector("pre")?.textContent).toBe("/usr/bin/python3\n");
    expect(scriptDetails.textContent).not.toContain('"signal":null');

    const failedFileStep = steps[2];
    const failedFileDetails = failedFileStep.querySelector<HTMLDetailsElement>('[data-tool-result="script"]')!;
    expect(failedFileStep).toHaveAttribute("data-step-state", "failed");
    expect(failedFileDetails.querySelector("summary")).toHaveTextContent("Run script with files");
    expect(failedFileDetails.querySelector("summary .dx-step-duration")).toHaveTextContent("Failed · 85ms");
    expect(failedFileDetails).toHaveTextContent("Exit code: 1");
    expect(failedFileDetails.querySelector("pre")?.textContent).toBe("boom");

    const certStep = steps[3];
    const certDetails = certStep.querySelector<HTMLDetailsElement>('[data-tool-result="script"]')!;
    expect(certStep).toHaveAttribute("data-step-state", "failed");
    expect(certDetails.querySelector("summary")).toHaveTextContent("Run network script: Check updates");
    expect(certDetails.querySelector("summary .dx-step-duration")).toHaveTextContent("Source could not be verified · 120ms");
    expect(certDetails).toHaveTextContent("www.dota2.com · Certificate verification failed");

    // Chronological order: script runs before Update plan; no live thinking tail.
    expect(steps[4].textContent).toContain("Update plan: Generate Excel");
  });

  it("keeps each completed result with its run as the next turn arrives", async () => {
    const now = Date.now();
    const first: AgentTask = {
      ...prototypeRun("complete", now)!,
      id: "first-turn",
      toolResults: [
        { callId: "script", kind: "script", text: "First script output" },
        { callId: "mcp", kind: "mcp", text: "First MCP output" },
      ],
    };
    const next: AgentTask = {
      ...first, id: "second-turn", status: "working", outcome: undefined, finishedAt: undefined,
      toolResults: undefined, history: [first],
    };
    const listeners = new Set<(event: AgentEvent) => void>();
    const { view, dispatch } = await renderShell({
      folders: prototypeFolders(), files: prototypeFiles(now), tasks: [first],
      wrapAgent: agent => ({
        ...agent,
        subscribe(listener) {
          listeners.add(listener);
          const unsubscribe = agent.subscribe(listener);
          return () => { listeners.delete(listener); unsubscribe(); };
        },
      }),
    });
    await dispatch({
      type: "open-chat",
      chat: { folderId: PROTOTYPE_FOLDER_IDS.launch, conversationId: PROTOTYPE_CHAT_IDS.plan },
    });

    const conversation = view.container.querySelector("#dx-conversation")!;
    const card = (id: string) => conversation.querySelector(`[data-task="${id}"]`)!;
    const results = (node: Element) => [...node.querySelectorAll<HTMLDetailsElement>("[data-tool-result]")];
    const show = (task: AgentTask) => act(() => {
      for (const listener of listeners) listener({ kind: "task", task });
    });

    await waitFor(() => expect(card(first.id)).toBeInTheDocument());
    const [script, mcp] = results(card(first.id));
    script.open = true;
    mcp.open = true;

    show(next);
    expect(results(card(first.id))).toEqual([script, mcp]);
    expect(script).toHaveAttribute("open");
    expect(mcp).toHaveAttribute("open");
    expect(results(card(next.id))).toHaveLength(0);

    show({ ...next, status: "done", outcome: "completed", finishedAt: now + 1,
      toolResults: [{ callId: "mcp", kind: "mcp", text: "Second MCP output" }],
    });
    expect(results(conversation).map(node => node.querySelector("pre")?.textContent)).toEqual([
      "First script output", "First MCP output", "Second MCP output",
    ]);
    expect(results(card(first.id))).toEqual([script, mcp]);
    expect(results(card(next.id))[0]).toHaveTextContent("Second MCP output");
  });
});

describe("Stop", () => {
  for (const key of ["planning", "reading", "working", "checking"]) {
    it(`is only in the composer while a run is ${key}`, async () => {
      const run = await stage(key);
      expect(run.stopButtons()).toHaveLength(1);
      expect(run.stopButtons()[0].closest(".dx-chat-composer-wrap")).not.toBeNull();
      expect(run.actionsRow()).toBeNull();
      fireEvent.change(run.composer(), { target: { value: "Keep this draft" } });
      expect(run.stopButtons()).toHaveLength(0);
      fireEvent.change(run.composer(), { target: { value: "" } });
      expect(run.stopButtons()).toHaveLength(1);
    });
  }

  it("asks the port to finish the run it shows, by id", async () => {
    const run = await stage("working");
    const finish = vi.spyOn(run.port.agent, "finish");
    fireEvent.click(run.stopButtons()[0]);
    expect(finish).toHaveBeenCalledTimes(1);
    expect(finish).toHaveBeenCalledWith(run.card().dataset.task);
  });

  it("shows the messages waiting behind the run as queued", async () => {
    const run = await stage("working", (task) => ({
      ...task,
      queued: [{ id: "queued:1", text: "And a budget spreadsheet" }],
    }));
    const rows = [...run.card().querySelectorAll(".dx-agent-queued li")].map((row) => row.textContent ?? "");
    expect(rows).toEqual(["Queued · And a budget spreadsheetRemove"]);
    expect(run.stopButtons()).toHaveLength(1);
  });

  // A run that has ended cannot be stopped again.
  for (const key of ["complete", "stopped", "failed", "partial", "offline", "review"]) {
    it(`is not offered on a ${key} run`, async () => {
      const run = await stage(key);
      expect(run.stopButtons()).toHaveLength(0);
    });
  }
});

describe("the retry family", () => {
  for (const key of ["failed", "partial", "offline"]) {
    it(`offers a secondary Try again on a latest ${key} run`, async () => {
      const run = await stage(key);
      expect(run.action("task-try-again")).toHaveTextContent("Try again");
      expect(run.action("task-try-again")).not.toHaveClass("dx-primary");
      expect(run.action("task-retry")).toBeNull();
    });
  }

  for (const key of ["planning", "working", "checking", "input", "review", "complete", "stopped"]) {
    it(`is not offered on a ${key} run`, async () => {
      const run = await stage(key);
      expect(run.action("task-try-again")).toBeNull();
    });
  }
});

describe("Review", () => {
  it("loads concrete content differences and sends Reject to the agent", async () => {
    const run = await stage("review");
    const reject = vi.fn(async () => {});
    run.port.agent.rejectSuggestion = reject;
    run.port.agent.suggestionChanges = vi.fn(async () => [{ part: "word/document.xml", before: "Beta eighteen.", after: "Gamma eighteen." }]);
    fireEvent.click(run.action("review-task")!);
    const dialog = document.querySelector("dialog#dx-modal")!;
    await waitFor(() => expect(dialog.textContent).toContain("Beta eighteen."));
    expect(dialog.textContent).toContain("Gamma eighteen.");
    fireEvent.click(dialog.querySelector("[data-act=reject-change]")!);
    await waitFor(() => expect(reject).toHaveBeenCalledOnce());
    expect(document.querySelector("dialog#dx-modal[open]")).toBeNull();
  });

  it("is a secondary result outside the fold while changes are waiting", async () => {
    const run = await stage("review");
    expect(run.action("review-task")).not.toHaveClass("dx-primary");
    expect(run.action("review-task")?.closest(".dx-agent-results")).not.toBeNull();
  });

  // A partial run still has changes to look at, but retrying is the way forward.
  it("is a secondary action beside a retry", async () => {
    const run = await stage("partial");
    expect(run.actions()).toEqual(["task-try-again"]);
    expect(run.action("review-task")?.className).not.toContain("dx-primary");
  });

  it("opens the review dialog with the file it would change", async () => {
    const run = await stage("review");
    fireEvent.click(run.action("review-task")!);

    const dialog = document.querySelector("dialog#dx-modal")!;
    expect(dialog.querySelector("#dx-modal-title")?.textContent).toBe("Review proposed changes");
    expect(dialog.textContent).toContain("Project readme.md");
    expect(dialog.querySelector("[data-act=apply-change]")).not.toBeNull();
  });

  for (const key of ["planning", "reading", "working", "checking", "input", "complete", "stopped", "failed", "offline"]) {
    it(`is not offered on a ${key} run, which has nothing pending`, async () => {
      const run = await stage(key);
      expect(run.actions()).not.toContain("review-task");
    });
  }
});

describe("Undo", () => {
  const applied = (task: AgentTask): AgentTask => ({
    ...task,
    suggestion: { id: "s", targetFileId: "readme", summary: "Clarify the next step.", applied: true, undoable: true },
  });

  it("is offered once the changes are in the file, in place of Review", async () => {
    const run = await stage("complete", applied);
    expect(run.actions()).toEqual(["undo-task"]);
    expect(run.action("undo-task")?.textContent).toBe("Undo");
  });

  it("opens historical text changes even after the legacy edit was applied", async () => {
    const run = await stage("complete", applied);
    run.port.agent.suggestionChanges = vi.fn(async () => [
      { part: "Document", before: "Original wording", after: "Revised wording" },
    ]);
    fireEvent.click(run.card().querySelector<HTMLButtonElement>('[data-act="review-history"]')!);
    const dialog = document.querySelector("dialog#dx-modal")!;
    await waitFor(() => expect(dialog.textContent).toContain("Original wording"));
    expect(dialog.textContent).toContain("Revised wording");
  });

  // Nothing to put back: the button stays where the design drew it and says so
  // by being unavailable, rather than disappearing.
  it("is unavailable when the change cannot be reversed", async () => {
    const run = await stage("complete", (task) => ({
      ...applied(task),
      suggestion: { ...applied(task).suggestion!, undoable: false },
    }));
    expect(run.action("undo-task")?.disabled).toBe(true);
  });

  it("is not offered while the changes are still only proposed", async () => {
    const run = await stage("review");
    expect(run.actions()).not.toContain("undo-task");
  });
});

// 1.0.34 N34-05: "the changes you approved" only when the user approved them.
describe("the applied summary", () => {
  const applied = (confirmed?: boolean) => (task: AgentTask): AgentTask => ({
    ...task,
    suggestion: { id: "s", targetFileId: "readme", summary: "Clarify.", applied: true, undoable: true, ...(confirmed === undefined ? {} : { confirmed }) },
  });

  it("does not credit the user with a change applied without asking", async () => {
    const run = await stage("complete", applied());
    expect(run.card().textContent).toContain("Changes applied.");
    expect(run.card().textContent).not.toContain("Your approved changes");
  });

  it("says so when the user approved it", async () => {
    const run = await stage("complete", applied(true));
    expect(run.card().textContent).toContain("Your approved changes have been applied.");
  });
});

describe("Models", () => {
  // Only a failure Settings → Models can actually fix offers the trip there.
  it("is offered for a model failure", async () => {
    const run = await stage("failed", (task) => ({ ...task, failureKind: "model" }));
    expect(run.actions()).toEqual(["task-try-again", "settings"]);
    expect(run.action("settings")?.textContent).toBe("Models");
  });

  it("takes the user to the models section", async () => {
    const run = await stage("failed", (task) => ({ ...task, failureKind: "model" }));
    fireEvent.click(run.action("settings")!);
    expect(run.state().page).toBe("settings");
    expect(run.state().settingsSection).toBe("models");
  });

  it("is not offered for a timeout, which no setting fixes", async () => {
    const run = await stage("failed");
    expect(run.actions()).toEqual(["task-try-again"]);
    fireEvent.click(run.card().querySelector<HTMLButtonElement>('[data-act="task-details"]')!);
    const details = await waitFor(() => within(document.body).getByText("Task details"));
    expect(details.closest("#dx-popover")?.querySelector('[data-act="settings"]')).toBeNull();
  });

  it("links to settings for a missing OfficeCLI provider in a replayed turn", async () => {
    const run = await stage("failed", task => ({ ...task, failureKind: undefined,
      error: "A configured provider is required.",
      errorDetail: "Error: OfficeCLI needs a configured generation provider. Check your provider settings. (configuration_missing)" }));
    expect(run.actions()).toContain("settings");
    fireEvent.click(run.card().querySelector<HTMLButtonElement>('[data-act="task-details"]')!);
    expect(await within(document.body).findByText("Check model settings")).toBeTruthy();
  });

  it("shows the repeated-tool summary inline and keeps only the raw failure in Details", async () => {
    const summary = "A tool failed repeatedly while running this task. Retry, or open Details to see what happened.";
    const detail = "Tool script_run failed 5 consecutive times: exit code 126";
    const run = await stage("failed", task => ({ ...task, error: summary, errorDetail: detail }));
    expect(run.card().querySelector(".dx-agent-error-summary")?.textContent).toBe(summary);
    expect(run.card().querySelector("[data-run-error] details[open]")).toBeNull();
    fireEvent.click(run.card().querySelector<HTMLButtonElement>('[data-act="task-details"]')!);
    const technical = await waitFor(() => {
      const pre = document.querySelector("#dx-popover [data-run-error] pre");
      if (!pre) throw new Error("no technical details");
      return pre;
    });
    expect(technical.textContent).toBe(detail);
  });

  it("is not offered for a lost connection", async () => {
    const run = await stage("offline");
    expect(run.actions()).not.toContain("settings");
  });
});

describe("Reconnect", () => {
  it("is offered when the run lost its connection and there is still none", async () => {
    holdOnline(false);
    const run = await stage("offline");
    expect(run.actions()).toEqual(["task-try-again", "reconnect"]);
  });

  // With a connection back, retrying is the whole story; there is nothing to reconnect.
  it("is not offered once the workspace is online again", async () => {
    const run = await stage("offline");
    expect(run.actions()).toEqual(["task-try-again"]);
  });

  it("is not offered for a failure that was not about the connection", async () => {
    holdOnline(false);
    const run = await stage("failed");
    expect(run.actions()).not.toContain("reconnect");
  });
});

describe("the actions row itself", () => {
  // An empty row still takes its gap, so it is not drawn at all.
  for (const key of ["complete", "input", "planning"]) {
    it(`is absent on a ${key} run, which has no valid action`, async () => {
      const run = await stage(key);
      expect(run.actionsRow()).toBeNull();
    });
  }

  it("is present wherever there is something to press", async () => {
    for (const key of ["failed", "partial", "offline"]) {
      const run = await stage(key);
      expect(run.actionsRow(), key).not.toBeNull();
      cleanup();
    }
  });

  it("puts Details in the icon bar, not the recovery row", async () => {
    const run = await stage("review");
    expect(run.actions()).not.toContain("task-details");
    expect(run.card().querySelector(".dx-turn-actions [data-act=task-details]")).not.toBeNull();
  });
});

describe("a run that needs input", () => {
  const options = [{ id: "team", label: "Team", recommended: true }, { id: "board", label: "Board" }];
  const audience = { id: "audience", text: "Who?", allowFreeform: true, options };

  it("marks a recommendation and submits a single choice immediately", async () => {
    const run = await stage("input", task => ({ ...task, question: { ...audience, kind: "question", items: [audience] } }));
    const answer = vi.fn(async () => {});
    run.port.agent.answer = answer;
    const form = within(run.card().querySelector<HTMLElement>("[data-form=task-input]")!);
    const button = form.getByRole("button", { name: /Team/ });
    expect(within(button).getByText("Recommended")).toBeTruthy();
    expect(form.getByRole("textbox")).toBeTruthy();
    fireEvent.click(button);
    await waitFor(() => expect(answer).toHaveBeenCalledExactlyOnceWith({ optionId: "team" }));
  });

  it("requires every item and submits toggles and custom answers together", async () => {
    const items = [{ ...audience, multiSelect: true }, { ...audience, id: "owner", text: "Owner?" }];
    const run = await stage("input", task => ({ ...task, question: { ...audience, options: [], kind: "question", items } }));
    const answer = vi.fn(async () => {});
    run.port.agent.answer = answer;
    const form = run.card().querySelector<HTMLFormElement>("[data-form=task-input]")!;
    const first = within(within(form).getByRole("group", { name: "1. Who?" }));
    const second = within(within(form).getByRole("group", { name: "2. Owner?" }));
    const submit = form.querySelector<HTMLButtonElement>("button[type=submit]")!;
    expect(submit.disabled).toBe(true);
    const team = first.getByRole("button", { name: /Team/ });
    fireEvent.click(team);
    fireEvent.click(first.getByRole("button", { name: "Board" }));
    expect(team.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(team);
    expect(team.getAttribute("aria-pressed")).toBe("false");
    fireEvent.change(first.getByRole("textbox"), { target: { value: "Customers" } });
    fireEvent.change(second.getByRole("textbox"), { target: { value: "  " } });
    expect(submit.disabled).toBe(true);
    fireEvent.submit(form);
    expect(answer).not.toHaveBeenCalled();
    const owner = second.getByRole("button", { name: /Team/ });
    fireEvent.click(owner);
    const board = second.getByRole("button", { name: "Board" });
    fireEvent.click(board);
    expect(owner.getAttribute("aria-pressed")).toBe("false");
    fireEvent.change(second.getByRole("textbox"), { target: { value: " Sales " } });
    expect(board.getAttribute("aria-pressed")).toBe("false");
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(answer).toHaveBeenCalledExactlyOnceWith({ text: JSON.stringify([
      { id: "audience", optionIds: ["board"], text: "Customers" }, { id: "owner", optionIds: [], text: "Sales" },
    ]) }));
  });

  it("asks its one question, with the answers it suggests", async () => {
    const run = await stage("input");
    const form = run.card().querySelector<HTMLFormElement>("[data-form=task-input]")!;

    expect(form.textContent).toContain("Who is this document for?");
    expect([...form.querySelectorAll("[data-act=agent-answer]")].map((option) => option.textContent)).toEqual([
      "Project team",
      "Leadership",
      "Customers",
    ]);
    expect(form.querySelector("input[name=answer]")).not.toBeNull();
    expect(form.querySelector("button[type=submit]")?.textContent).toBe("Continue");
  });

  it("submits a suggested answer in one click while keeping freeform input available", async () => {
    const run = await stage("input");
    const answer = vi.fn(async () => {});
    run.port.agent.answer = answer;
    const form = run.card().querySelector<HTMLFormElement>("[data-form=task-input]")!;
    const leadership = form.querySelectorAll<HTMLButtonElement>("[data-act=agent-answer]")[1];

    fireEvent.click(leadership);
    await waitFor(() => expect(answer).toHaveBeenCalledExactlyOnceWith({ optionId: "leadership" }));
    expect(form.querySelector<HTMLInputElement>("input[name=answer]")).not.toBeNull();
  });

  it("submits fixed-choice questions in one click without rendering a Continue button", async () => {
    const run = await stage("input", (task) => ({
      ...task,
      question: {
        id: "brief-1",
        kind: "pptx_brief",
        text: "Confirm the presentation brief.",
        allowFreeform: false,
        details: [{ label: "Audience", value: "Design team" }],
        options: [{ id: "approve", label: "Start generating", recommended: true }],
      },
    }));
    const answer = vi.fn(async () => {});
    run.port.agent.answer = answer;
    const form = run.card().querySelector<HTMLFormElement>("[data-form=task-input]")!;
    expect(form.querySelector('button[type="submit"]')).toBeNull();
    expect(form.querySelector("input")).toBeNull();
    fireEvent.click(within(form).getByRole("button", { name: "Start generating" }));
    await waitFor(() => expect(answer).toHaveBeenCalledExactlyOnceWith({ optionId: "approve" }));
  });

  it("renders edit approvals with humanized summary, collapsed formatted JSON, one-click buttons, and Waiting for approval status", async () => {
    const rawJson = JSON.stringify({
      sheet_id: "AXNiC",
      range: { start_row: 28, start_column: 6, row_count: 1, column_count: 1 },
      style: { number_format: "number", precision: 2, align: "right" },
    });
    const run = await stage("input", (task) => ({
      ...task,
      question: {
        id: "edit-gate-1",
        kind: "edit_review",
        text: "Apply this edit to Sales_Demo.xlsx?",
        allowFreeform: false,
        approvalScope: {
          toolName: "workbook.format_cells",
          fileName: "Sales_Demo.xlsx",
          target: "G29",
          editSummary: {
            action: "format_cells",
            styleKeys: ["number_format", "precision", "align"],
            styleDetails: { numberFormat: "number", precision: 2, align: "right" },
          },
        },
        details: [{ label: "Apply styles to one or more ranges on one worksheet.", value: rawJson }],
        options: [
          { id: "approve", label: "Apply" },
          { id: "approve-session", label: "Allow in this chat" },
          { id: "reject", label: "Reject" },
        ],
      },
    }));
    const answer = vi.fn(async () => {});
    run.port.agent.answer = answer;

    expect(run.status()).toContain("Waiting for approval");
    expect(run.card().querySelector(".dx-agent-summary")).toBeNull();

    const form = run.view.getByRole("group", { name: "Apply this edit to Sales_Demo.xlsx?" });
    expect(form.querySelector('button[type="submit"]')).toBeNull();
    expect(form.querySelector(".dx-approval-summary")?.textContent).toBe("Format G29: number (2 decimals), right-aligned");

    const tech = form.querySelector(".dx-approval-details")!;
    expect(tech).not.toBeVisible();
    fireEvent.click(within(form).getByRole("button", { name: "Details" }));
    expect(tech.querySelector("dd pre")?.textContent).toContain('\n  "sheet_id": "AXNiC"');

    const split = within(form).getByRole("button", { name: "Allow routine edits in this chat" });
    fireEvent.click(split);
    const menuItem = run.view.getByRole("menuitem", { name: "Allow routine edits in this chat" });
    expect(run.view.getAllByRole("menuitem")).toHaveLength(1);
    expect(menuItem).toHaveFocus();
    fireEvent.keyDown(menuItem, { key: "ArrowDown" });
    fireEvent.keyDown(menuItem, { key: "Escape" });
    expect(split).toHaveFocus();
    expect(split).toHaveAttribute("aria-expanded", "false");
    expect(answer).not.toHaveBeenCalled();
    fireEvent.click(split);
    fireEvent.click(run.view.getByRole("menuitem", { name: "Allow routine edits in this chat" }));
    await waitFor(() => expect(answer).toHaveBeenCalledExactlyOnceWith({ optionId: "approve-session" }));
  });

  it("renders high-impact edit approvals with risk badge, diff/examples, and no turn-skip button", async () => {
    const run = await stage("input", (task) => ({
      ...task,
      question: {
        id: "edit-gate-risk",
        kind: "edit_review",
        text: "Apply this edit to Sales_Demo.xlsx · Sales!A1:B30?",
        allowFreeform: false,
        approvalScope: {
          toolName: "workbook.write_cells",
          fileName: "Sales_Demo.xlsx",
          target: "Sales!A1:B30",
          highRisk: true,
          editSummary: {
            action: "replace_formulas",
            cells: 60,
            formulas: 12,
            examples: ["B3: =SUM(B2:B10) → 1200"],
          },
        },
        details: [{ label: "Write typed cell values", value: '{"replace_formulas":true}' }],
        options: [
          { id: "approve", label: "Apply" },
          { id: "reject", label: "Reject" },
        ],
      },
    }));
    const answer = vi.fn(async () => {});
    run.port.agent.answer = answer;

    const form = run.view.getByRole("group", { name: "Apply this edit to Sales_Demo.xlsx?" });
    expect(form.classList.contains("dx-approval-high-risk")).toBe(true);
    expect(form.querySelector(".dx-approval-risk-badge")?.textContent).toBe("High impact");
    expect(form.querySelector(".dx-approval-summary")?.textContent).toBe("Replace formulas in Sales!A1:B30 (60 cells, 12 formulas)");
    expect(form.querySelector(".dx-approval-examples")?.textContent).toContain("B3: =SUM(B2:B10) → 1200");
    expect(form.querySelector('[data-act="approval-more"]')).toBeNull();
    expect(form.querySelector('button[type="submit"]')).toBeNull();

    fireEvent.click(within(form).getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(answer).toHaveBeenCalledExactlyOnceWith({ optionId: "approve" }));
  });

  it("refuses an empty answer and says what is missing", async () => {
    const run = await stage("input");
    const form = run.card().querySelector<HTMLFormElement>("[data-form=task-input]")!;

    fireEvent.submit(form);
    expect(form.querySelector("[role=alert]")?.textContent).toBe("Add the information needed to continue.");
    expect(form.querySelector<HTMLInputElement>("input[name=answer]")?.getAttribute("aria-invalid")).toBe("true");
  });

  // Stopping is offered inside the question, where the choice is being made,
  // rather than in an actions row of its own.
  it("keeps Stop in the composer while Continue is available", async () => {
    const run = await stage("input");
    const form = run.card().querySelector<HTMLFormElement>("[data-form=task-input]")!;
    expect(form.querySelector("[data-act=task-stop]")).toBeNull();
    expect(run.stopButtons()).toHaveLength(1);
  });
});

describe("what the run produced", () => {
  it("offers the finished file to open", async () => {
    const run = await stage("complete");
    const result = run.card().querySelector<HTMLElement>(".dx-agent-results [data-act=open-file]")!;
    expect(result.textContent).toContain("MO launch plan.docx");
    expect(result.textContent).toContain("Ready to open");
  });

  it("offers the file whose changes are waiting", async () => {
    const run = await stage("review");
    const results = run.card().querySelector(".dx-agent-results")!;
    expect(results.textContent).toContain("Project readme.md");
    expect(results.textContent).toContain("Changes ready for review");
  });
});

it("opens a batch proposal in Review with a real diff and apply/reject actions", async () => {
  const staged = prototypeRun("review", Date.now())!;
  const proposal = staged.suggestion!;
  const run = await stage("partial", task => ({ ...task, suggestion: null, batch: [
    { fileId: proposal.targetFileId, name: "QA.docx", taskId: proposal.id, status: "completed", suggestion: proposal },
    { fileId: "bad", name: "Broken.docx", status: "failed", error: "Could not read file", suggestion: null },
  ] }));
  const changes = vi.fn().mockResolvedValue([{ part: "word/document.xml", before: "Beta nineteen.", after: "Beta revised." }]);
  Object.assign(run.port.agent, { suggestionChanges: changes });
  const results = run.card().querySelector('[aria-label="Batch results"]') ?? run.card().querySelector(".dx-agent-results");
  const review = [...results!.querySelectorAll("button")].find(button => button.textContent === "Review");
  expect(review).toBeDefined();
  fireEvent.click(review!);
  await waitFor(() => expect(changes).toHaveBeenCalledWith(proposal.id));
  await waitFor(() => expect(document.body.textContent).toContain("Beta revised."));
  expect(document.querySelector('[data-act="apply-change"]')).not.toBeNull();
  expect(document.querySelector('[data-act="reject-change"]')).not.toBeNull();
});

it("shows raw per-file failures only after opening Details", async () => {
  const raw = "failed to open OOXML zip at /Users/testuser/workspace/broken.docx";
  const run = await stage("partial", task => ({ ...task, error: "A file could not be read. Choose a valid copy and retry.", errorDetail: undefined, batch: [
    { fileId: "bad", name: "Broken.docx", status: "failed", error: "This file could not be read.", errorDetail: raw, suggestion: null },
    { fileId: "good", name: "Ready.docx", status: "completed", suggestion: null },
  ] }));
  expect(run.card().querySelector(".dx-agent-results")?.textContent).not.toContain(raw);
  expect(run.card().querySelector<HTMLDetailsElement>("[data-agent-progress]")?.open).toBe(false);
  const details = run.card().querySelector<HTMLButtonElement>('[data-act="task-details"]')!;
  expect(details.getAttribute("aria-label")).toBe("Details");
  fireEvent.click(details);
  await waitFor(() => expect(document.querySelector(".dx-dialog")?.textContent ?? document.body.textContent).toContain(raw));
  expect(run.card().querySelector(".dx-agent-results")?.textContent).not.toContain(raw);
});

it("offers one retry for the unfinished part of a batch (UX28-14)", async () => {
  const run = await stage("partial", task => ({ ...task, batch: [
    { fileId: "bad", name: "Broken.docx", status: "failed", error: "This file could not be read.", suggestion: null },
    { fileId: "good", name: "Ready.docx", status: "completed", suggestion: null },
  ] }));
  const retries = [...run.card().querySelectorAll("button")].filter(button => button.textContent === "Try again");
  expect(retries).toHaveLength(1);
});

it("asks for another file when the input itself could not be read (UX28-05)", async () => {
  const run = await stage("failed", task => ({ ...task, failureKind: "input" }));
  expect(run.card().querySelector('[data-act="task-replace-file"]')?.textContent).toBe("Choose another file");
  expect(run.action("task-try-again")).toBeNull();
});

it("groups attempts in one turn and keeps earlier artifacts below the final reply", async () => {
  const run = await stage("complete", task => {
    const user = task.messages[0];
    return { ...task, sourceMessageId: user.id, logicalTaskId: "first-attempt", attempt: 2,
      messages: [user,
        { id: "first-attempt:2", role: "agent", phase: "preamble", text: "I will check the source.", createdAt: user.createdAt },
        { id: `${task.id}:5`, role: "agent", phase: "reply", text: "Here is the final answer.", createdAt: task.finishedAt! },
      ],
      history: [{ ...task, id: "first-attempt", sourceMessageId: user.id, logicalTaskId: "first-attempt",
        attempt: 1, artifact: { path: "/fixture/First.docx" } }],
    };
  });
  const root = run.view.container.querySelector("#dx-conversation .dx-turn")!;
  expect(run.view.container.querySelectorAll("#dx-conversation .dx-turn")).toHaveLength(1);
  expect(root.querySelectorAll("[data-task]")).toHaveLength(2);
  expect(root.querySelector(".dx-agent-attempt")).toHaveTextContent("Attempt 2");
  expect(root.querySelector(".dx-author, .dx-agent-run-heading")).toBeNull();
  expect(root.textContent).toMatch(/I will check the source\..*Worked for.*Here is the final answer\..*First\.docx/s);
  expect(root.querySelector(".dx-agent-result")?.closest("details")).toBeNull();
});

it("keeps the previous failure reason and Regenerate without offering Try again", async () => {
  const shell = await stage("complete", task => ({
    ...task, sourceMessageId: task.messages[0].id,
    messages: [{ id: "old-user", role: "user", text: "Create a deck", createdAt: 1 }, ...task.messages],
    history: [{ ...prototypeRun("failed", Date.now())!, id: "old-failed", sourceMessageId: "old-user",
      title: "OD21-long.pptx", error: "Tool web_fetch failed 3 consecutive times: HTTP 403 for https://example.org/updates",
      recovery: { readyPages: 13, totalPages: 24 } }],
  }));
  const old = shell.view.container.querySelector('[data-task="old-failed"]')!;
  const error = old.querySelector(".dx-agent-error-summary");
  expect(error).toHaveTextContent("Couldn't reach example.org (HTTP 403) after 3 attempts.");
  expect(error?.closest("details")).toBeNull();
  expect(old).not.toHaveTextContent("Tool web_fetch failed");
  expect(old.querySelector('[data-act="task-try-again"]')).toBeNull();
  expect(shell.view.container.querySelectorAll(".dx-agent-run")).toHaveLength(2);
  const retry = vi.fn().mockResolvedValue(undefined);
  shell.port.agent.retry = retry;
  fireEvent.click(old.querySelector<HTMLButtonElement>('[data-act="regenerate-message"]')!);
  await waitFor(() => expect(retry).toHaveBeenCalledWith("old-failed"));
});

it("keeps every completed and active stage in order without duplicating the active label", async () => {
  const run = await stage("working", task => ({
    ...task,
    steps: ["Read notes", "Check dates", "Group milestones", "Confirm owners", "Find supporting sources"]
      .map((label, index) => ({ id: `live-${index}`, label, state: index === 4 ? "active" : "done" })),
  }));
  expect(run.status()).not.toBe("Find supporting sources");
  const rows = run.card().querySelectorAll(".dx-agent-step-row");
  expect(Array.from(rows, row => row.textContent)).toEqual(["Read notes", "Check dates", "Group milestones", "Confirm owners", "Find supporting sources"]);
  expect(run.card().querySelector(".dx-agent-earlier")).toBeNull();
});
it("does not claim files are ready when the editor applied no changes", async () => {
  const run = await stage("complete",task=>({...task,noChanges:true,suggestion:null,artifact:null}));
  expect(run.status()).toContain("No changes were made");
  expect(run.card().textContent).not.toContain("Your files are ready");
});

it("shows and opens a worker artifact even when it is absent from the library page", async () => {
  const run = await stage("complete", task => ({ ...task, id: "unlisted-result", artifact: { path: "/external/OD23-single.modified.docx", name: "OD23-single.modified.docx" } }));
  expect(run.card().textContent).toContain("Ready to open");
  expect(run.card().textContent).not.toContain("without a new file");
  const open = vi.spyOn(run.port.files, "openDropped").mockResolvedValue(prototypeFiles(Date.now())[0]);
  fireEvent.click(run.card().querySelector<HTMLButtonElement>('[data-act="open-file"]')!);
  await waitFor(() => expect(open).toHaveBeenCalledWith("/external/OD23-single.modified.docx"));
});

it("keeps the source review visible even before the imported file appears in the library", async () => {
  const run = await stage("review", task => ({ ...task, targetFileName: "OD23-single.docx", suggestion: { ...task.suggestion!, targetFileId: "not-in-library" } }));
  expect(run.status()).toBe("Ready for review");
  expect(run.card().querySelector(".dx-agent-results")?.textContent).toContain("OD23-single.docx");
  expect(run.action("review-task")).toBeTruthy();
});

it("N24-02 displays Before/After with a dedicated Apply and no Continue", async () => {
  const run = await stage("input", task => ({ ...task, question: {
    id: "review-24", kind: "document_edit_review", text: "Proposed replacement", options: [], allowFreeform: false,
    changes: [{ before: "The status is final.", after: "The status is approved." }],
  }}));
  const card = run.card();
  expect(card.querySelector('[data-review="document-edit"]')?.textContent).toContain("The status is final.");
  expect(card.querySelector('[data-review="document-edit"]')?.textContent).toContain("The status is approved.");
  expect(card.querySelector('form[data-form="task-input"]')).toBeNull();
  const answer = vi.spyOn(run.port.agent, "answer");
  fireEvent.click(card.querySelector('[data-act="apply-reviewed-edit"]')!);
  expect(answer).toHaveBeenCalledWith(expect.objectContaining({optionId:"review-apply"}));
});

// N27-01: the library can still contain a legacy staging record. The edit is
// one result regardless of whether that older record has been reconciled.
for (const applied of [false, true]) it(`N27-01 shows one ${applied ? "saved" : "review"} result for an in-place edit`, async () => {
  const run = await stage("complete", task => ({ ...task,
    artifact: { path: "/p/.officedex-proposal-123/OD27-attachment.modified.docx", name: "OD27-attachment.modified.docx" },
    targetFileName: "OD27-attachment.docx",
    suggestion: { id: task.id, targetFileId: "readme", summary: "Edit original", applied, undoable: applied },
  }));
  expect(run.card().querySelectorAll(".dx-agent-results .dx-agent-result")).toHaveLength(1);
  expect(run.card().querySelector(".dx-agent-results")?.textContent).not.toContain("Ready to open");
  expect(run.card().querySelector(".dx-agent-results")?.textContent).toContain(applied ? "Changes applied" : "Changes ready for review");
  const result = run.card().querySelector<HTMLButtonElement>(".dx-agent-result")!;
  expect(result.dataset.act).toBe(applied ? "open-file" : "review-task");
  if (applied) {
    const open = vi.spyOn(run.port.files, "open");
    fireEvent.click(result);
    await waitFor(() => expect(open).toHaveBeenCalledWith("readme"));
    expect(run.actions()).toContain("undo-task");
  }
});

describe("UX30 — 1.0.30 interaction review", () => {
  it("UX30-02: a rejected proposal says so, in the card and in Details, and offers no Resume", async () => {
    const run = await stage("stopped", (task) => ({ ...task, outcome: "rejected", suggestion: null, error: undefined }));
    expect(run.status()).toContain("Changes rejected");
    expect(run.card().textContent).not.toContain("Stopped");
    // Asking again is a new, named action; "Resume" would reuse the decision just made.
    expect(run.action("task-try-again")).toBeNull();
    expect(run.action("regenerate-message")).toHaveAccessibleName("Regenerate");
    fireEvent.click(run.card().querySelector<HTMLButtonElement>('[data-act="task-details"]')!);
    await waitFor(() => expect(document.querySelector("#dx-popover")?.textContent).toContain("Changes rejected"));
    expect(document.querySelector("#dx-modal")).toBeNull();
  });

  it("UX30-03: Choose another file is bound to the failed task and retries it in one action", async () => {
    const run = await stage("failed", (task) => ({ ...task, failureKind: "input", inputFile: { name: "Broken.docx", fileId: "missing" } }));
    const retryWithFile = vi.fn().mockResolvedValue(undefined);
    run.port.agent.retryWithFile = retryWithFile;
    fireEvent.click(run.card().querySelector<HTMLButtonElement>('[data-act="task-replace-file"]')!);
    const modal = () => document.querySelector<HTMLElement>("#dx-modal")!;
    await waitFor(() => expect(modal().textContent).toContain("Retry with another file"));
    // The old file is named; nothing is chosen yet, so nothing can be retried.
    expect(modal().querySelector("[data-replace-change]")?.textContent).toContain("Broken.docx");
    const retry = () => modal().querySelector<HTMLButtonElement>('[data-act="replace-retry"]')!;
    expect(retry().disabled).toBe(true);
    const first = modal().querySelector<HTMLInputElement>('input[name="replacement-file"]')!;
    fireEvent.click(first);
    expect(retry().disabled).toBe(false);
    fireEvent.click(retry());
    await waitFor(() => expect(retryWithFile).toHaveBeenCalledWith(run.card().dataset.task, { fileId: first.value }));
  });

  it("UX30-03: cancelling leaves the failed task alone, and the unreadable file cannot be chosen again", async () => {
    const now = Date.now();
    const same = prototypeFiles(now).find((file) => file.type !== "image")!;
    const run = await stage("failed", (task) => ({ ...task, failureKind: "input", inputFile: { name: same.name, fileId: same.id } }));
    const retryWithFile = vi.fn().mockResolvedValue(undefined);
    run.port.agent.retryWithFile = retryWithFile;
    fireEvent.click(run.card().querySelector<HTMLButtonElement>('[data-act="task-replace-file"]')!);
    const modal = () => document.querySelector<HTMLElement>("#dx-modal")!;
    await waitFor(() => expect(modal().querySelector(`input[value="${same.id}"]`)).not.toBeNull());
    fireEvent.click(modal().querySelector<HTMLInputElement>(`input[value="${same.id}"]`)!);
    expect(modal().querySelector("[data-replace-same]")?.textContent).toContain(same.name);
    expect(modal().querySelector<HTMLButtonElement>('[data-act="replace-retry"]')!.disabled).toBe(true);
    fireEvent.click(modal().querySelector<HTMLButtonElement>('[data-act="modal-close"]')!);
    expect(retryWithFile).not.toHaveBeenCalled();
    expect(run.status()).toContain("Couldn’t finish");
  });

  it("UX30-05: a confirmation lists what is being confirmed", async () => {
    const run = await stage("input", (task) => ({
      ...task,
      question: {
        id: "q", kind: "pptx_brief", text: "This is what I understood from your request.", allowFreeform: true,
        options: [{ id: "Start", label: "Confirm and draft the outline" }],
        details: [{ label: "Audience", value: "Design team" }, { label: "Length", value: "3 slides" }],
      },
    }));
    const details = run.card().querySelector("[data-question-details]")!;
    expect([...details.querySelectorAll("dt")].map((node) => node.textContent)).toEqual(["Audience", "Length"]);
    expect([...details.querySelectorAll("dd")].map((node) => node.textContent)).toEqual(["Design team", "3 slides"]);
  });

  it("UX30-06: a deck with nothing to pick up from is generated again, not 'retried remaining'", async () => {
    const pages = [{ slide: 1, title: "One", state: "canceled" as const }];
    const run = await stage("failed", (task) => ({ ...task, documentType: "pptx", outline: pages, recovery: undefined }));
    const retry = vi.fn().mockResolvedValue(undefined);
    run.port.agent.retry = retry;
    fireEvent.click(run.action("task-try-again")!);
    await waitFor(() => expect(retry).toHaveBeenCalled());
    cleanup();
    const resumable = await stage("failed", (task) => ({ ...task, documentType: "pptx", outline: pages, recovery: { readyPages: 1, totalPages: 3 } }));
    const resume = vi.spyOn(resumable.port.agent, "resumeFailed").mockResolvedValue();
    fireEvent.click(resumable.action("task-try-again")!);
    await waitFor(() => expect(resume).toHaveBeenCalled());
  });

  it("UX30-08: Details gives the summary first and the full technical text, wrapped and copyable", async () => {
    const raw = "PPTX content validation failed: requested exactly 3 slides, exported 1";
    const run = await stage("failed", (task) => ({ ...task, error: "The deck came out with fewer slides than requested.", errorDetail: raw }));
    fireEvent.click(run.card().querySelector<HTMLButtonElement>('[data-act="task-details"]')!);
    const section = await waitFor(() => {
      const found = document.querySelector<HTMLElement>("#dx-popover [data-run-error]");
      if (!found) throw new Error("no error section");
      return found;
    });
    expect(section.querySelector("p")?.textContent).toBe("Couldn't finish this request.");
    expect(section.querySelector("details summary")?.textContent).toBe("Technical details");
    // The whole message is in the document, not a clipped line of it.
    expect(section.querySelector("pre")?.textContent).toContain(raw);
    expect(section.querySelector('[data-act="copy-error"]')?.textContent).toBe("Copy details");
  });

  it("keeps the completed step label inside collapsed progress", async () => {
    const run = await stage("complete", (task) => ({
      ...task,
      steps: [{ id: "draft", label: "Draft slides", state: "done" }],
    }));
    const progress = run.card().querySelector<HTMLDetailsElement>("[data-agent-progress]")!;
    expect(progress.open).toBe(false);
    expect(progress.querySelector("summary")).toHaveTextContent("1 action");
    expect(progress.querySelector("[data-agent-step]")).toHaveTextContent("Draft slides");
  });

  it("renders icon-only, accessible copy and regenerate actions on the latest turn", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const run = await stage("complete", (task) => ({
      ...task,
      messages: [
        { id: "m1", role: "user", text: "Write an 8-slide outline", createdAt: 1 },
        { id: "m2", role: "agent", text: "Here is the 8-slide outline.", createdAt: 2 },
      ],
    }));
    const copyBtn = document.querySelector<HTMLButtonElement>('[data-act="copy-message"]');
    const regenBtn = document.querySelector<HTMLButtonElement>('[data-act="regenerate-message"]');
    expect(copyBtn).toHaveAccessibleName("Copy");
    expect(regenBtn).toHaveAccessibleName("Regenerate");
    expect(copyBtn?.textContent).toBe("");
    expect(regenBtn?.textContent).toBe("");
    fireEvent.click(copyBtn!);
    expect(writeText).toHaveBeenCalledWith("Here is the 8-slide outline.");
    await waitFor(() => expect(copyBtn).toHaveAccessibleName("Copied"));
    void run;
  });

  it("renders semantic action labels, tool call details, and thinking fallback instead of raw Model request", async () => {
    await stage("working", (task) => ({
      ...task,
      steps: [
        {
          id: "s1",
          label: "Model request",
          state: "done",
          durationMs: 1200,
          calls: [
            { callId: "c1", name: "web_search", target: "DoTA2 7.42a", status: "done", summary: "5 results", durationMs: 800 },
          ],
        },
        {
          id: "s2",
          label: "Model request",
          state: "done",
          durationMs: 600,
          calls: [
            { callId: "c2", name: "fs_read", target: "notes.md", status: "done", summary: "Read 120 lines", durationMs: 120 },
            { callId: "c3", name: "web_fetch", target: "https://example.com", status: "done", summary: "Patch notes", durationMs: 400 },
          ],
        },
        { id: "s3", label: "Model request", state: "active" },
      ],
    }));
    const progress = document.querySelector<HTMLDetailsElement>("[data-agent-progress]");
    expect(progress).not.toBeNull();
    expect(progress!.querySelectorAll(".dx-agent-step")).toHaveLength(4);
    expect(progress!.textContent).toContain("Thinking…");
    expect(progress!.textContent).toContain("Web search: DoTA2 7.42a");
    expect(progress!.textContent).toContain("Read file: notes.md");
    expect(progress!.textContent).toContain("Fetch webpage: https://example.com");
    expect(progress!.textContent).not.toContain("5 results");
    expect(progress!.textContent).not.toContain("Read 120 lines");
    expect(progress!.textContent).not.toContain("Model request");
  });

  it("renders a single clean status line with no empty disclosure or Model request leak while waiting on first token", async () => {
    const run = await stage("planning", (task) => ({
      ...task,
      id: "empty-model-wait",
      phase: "Model request",
      steps: [{ id: "t1:1", label: "Model request", state: "active" }],
    }));
    expect(run.status()).toBe("Planning");
    expect(run.card().querySelector("[data-agent-progress]")).toBeNull();
    expect(run.card().querySelectorAll(".dx-spinner")).toHaveLength(1);
    expect(run.card().textContent).not.toContain("Model request");
    expect(run.card().textContent).not.toContain("0 of 1 steps");
  });

  it("auto-expands live reasoning while running, auto-collapses when complete, and respects manual toggles", async () => {
    const run = await stage("planning", (task) => ({
      ...task,
      id: "live-reasoning-run",
      phase: "",
      steps: [{
        id: "t1:1",
        label: "Model request",
        state: "active",
        reasoning: "Checking the Q3 metrics table before drafting the summary.",
      }],
    }));
    const progress = run.card().querySelector<HTMLDetailsElement>("[data-agent-progress]")!;
    expect(progress.tagName).toBe("DIV");
    expect(run.status()).toBe("Thinking…");
    expect(progress.querySelector('[data-agent-thought="live"]')).toHaveTextContent(
      "Checking the Q3 metrics table before drafting the summary.",
    );

    expect(progress.querySelector(":scope > summary")).toBeNull();

    // A completed run with persisted reasoning defaults to collapsed with model step thought duration.
    const finished = await stage("complete", (task) => ({
      ...task,
      id: "finished-reasoning-run",
      startedAt: Date.now() - 45_000,
      finishedAt: Date.now(),
      steps: [{
        id: "t2:1",
        label: "Model request",
        state: "done",
        durationMs: 15_000,
        reasoning: "Verified all totals across sheets.",
      }],
    }));
    const doneProgress = finished.card().querySelector<HTMLDetailsElement>("[data-agent-progress]")!;
    expect(doneProgress.open).toBe(false);
    expect(doneProgress.querySelector("summary")).toHaveTextContent("Worked for");
    expect(doneProgress.querySelector('[data-agent-thought="folded"]')).toHaveTextContent(
      "Verified all totals across sheets.",
    );
    expect(doneProgress.querySelector('[data-agent-thought="folded"] .dx-step-duration')).toHaveTextContent("15.0s");

    fireEvent.click(doneProgress.querySelector("summary")!);
    expect(doneProgress.open).toBe(true);
    expect(doneProgress.querySelector<HTMLDetailsElement>('[data-agent-thought="folded"]')?.open).toBe(true);

    // Long persisted reasoning with a surrogate pair spanning the 140-char cutoff truncates safely.
    const longReasoning = `${"a".repeat(139)}🚀${"b".repeat(100)}`;
    const folded = await stage("complete", (task) => ({
      ...task,
      id: "folded-surrogate-run",
      startedAt: Date.now() - 20_000,
      finishedAt: Date.now(),
      steps: [{
        id: "t3:1",
        label: "Model request",
        state: "done",
        durationMs: 5_000,
        reasoning: longReasoning,
      }],
    }));
    const foldedBlock = folded.card().querySelector<HTMLDetailsElement>('[data-agent-thought="folded"]')!;
    expect(foldedBlock).not.toBeNull();
    expect(foldedBlock.open).toBe(false);
    expect(foldedBlock.querySelector(".dx-step-duration")).toHaveTextContent("5.0s");
    const previewText = foldedBlock.querySelector(".dx-agent-thought-preview")?.textContent ?? "";
    expect(previewText).toBe(`${"a".repeat(139)}…`);
    expect(previewText.isWellFormed()).toBe(true);
    expect(previewText).not.toContain("\uFFFD");
  });

  it("marks awaiting-token status before first CoT/action and keeps the latest step reasoning expanded during tool calls", async () => {
    const waiting = await stage("planning", (task) => ({
      ...task,
      id: "awaiting-first-token",
      phase: "Model request",
      steps: [{ id: "t1:1", label: "Model request", state: "active" }],
    }));
    expect(waiting.card().querySelector(".dx-agent-status-live")?.getAttribute("data-awaiting-token")).toBe("true");

    const mediumReasoning = "Gathering the latest figures from Q1 and Q2 reports before drafting the two-page briefing. ".repeat(3).trim();
    const withTool = await stage("working", (task) => ({
      ...task,
      id: "latest-thought-during-tool",
      phase: "",
      steps: [
        {
          id: "t1:1",
          label: "Model request",
          state: "done",
          reasoning: `${"Earlier long thought. ".repeat(15)}`,
          calls: [{ callId: "c0", name: "fs_list", status: "done" }],
        },
        {
          id: "t1:2",
          label: "Model request",
          state: "active",
          reasoning: mediumReasoning,
          calls: [{ callId: "c1", name: "plan_update", status: "running" }],
        },
      ],
    }));
    expect(withTool.card().querySelector(".dx-agent-status-live")?.getAttribute("data-awaiting-token")).toBeNull();
    // The current step alone stays live while tools run.
    const earlierFold = withTool.card().querySelector<HTMLDetailsElement>('[data-agent-thought="folded"]');
    expect(earlierFold).not.toBeNull();
    expect(earlierFold?.open).toBe(false);
    expect(withTool.card().querySelector('[data-agent-thought="live"]')).toHaveTextContent(mediumReasoning);
  });

  it("preserves focus on status row when cancellation clears ephemeral live reasoning disclosure", async () => {
    const now = Date.now();
    const base = prototypeRun("planning", now)!;
    const runningTask: AgentTask = {
      ...base,
      id: "cancel-focus-run",
      status: "working",
      steps: [{ id: "t1:1", label: "Model request", state: "active", reasoning: "Thinking..." }],
    };
    const tasks = prototypeTasks()
      .reverse()
      .map((task) => (task.conversationId === runningTask.conversationId ? runningTask : task));
    const listeners = new Set<(event: AgentEvent) => void>();
    const shell = await renderShell({ folders: prototypeFolders(), files: prototypeFiles(now), tasks });
    const originalSubscribe = shell.port.agent.subscribe.bind(shell.port.agent);
    shell.port.agent.subscribe = (listener) => {
      listeners.add(listener);
      const off = originalSubscribe(listener);
      return () => {
        listeners.delete(listener);
        off();
      };
    };
    await shell.dispatch({
      type: "open-chat",
      chat: { folderId: PROTOTYPE_FOLDER_IDS.launch, conversationId: PROTOTYPE_CHAT_IDS.plan },
    });

    const summary = await waitFor(() => {
      const el = shell.view.container.querySelector<HTMLElement>('[data-agent-progress="cancel-focus-run"] > .dx-agent-process-summary');
      if (!el) throw new Error("summary not mounted");
      return el;
    });
    summary.focus();
    expect(document.activeElement).toBe(summary);

    const stoppedTask: AgentTask = {
      ...runningTask,
      status: "done",
      outcome: "stopped",
      finishedAt: now + 2_000,
      steps: [{ id: "t1:1", label: "Model request", state: "active" }],
    };
    act(() => {
      for (const listener of listeners) listener({ kind: "task", task: stoppedTask, focused: true });
    });
    await waitFor(() => {
      expect(shell.view.container.querySelector('[data-agent-progress="cancel-focus-run"]')).toBeNull();
    });
    const statusRow = shell.view.container.querySelector<HTMLElement>(".dx-agent-process-summary")!;
    expect(document.activeElement).toBe(statusRow);
  });

  it("announces Needs input rather than Stopped for active plan steps while waiting on approval", async () => {
    const run = await stage("input", (task) => ({
      ...task,
      id: "plan-approval-wait",
      plan: [
        { title: "Collect metrics", status: "done" },
        { title: "Apply edits", status: "in_progress" },
      ],
    }));
    const items = [...run.card().querySelectorAll<HTMLLIElement>(".dx-agent-plan-item")];
    expect(items[1].dataset.stepState).toBe("waiting");
    expect(items[1].textContent).toContain("Needs input: Apply edits");
    expect(items[1].textContent).not.toContain("Stopped");
  });

  it("transitions the same mounted AgentRun from idle to working without hook-order errors", async () => {
    const now = Date.now();
    const base = prototypeRun("planning", now)!;
    const idleTask: AgentTask = { ...base, id: "idle-to-working", status: "idle", steps: [] };
    const tasks = prototypeTasks()
      .reverse()
      .map((task) => (task.conversationId === idleTask.conversationId ? idleTask : task));
    const listeners = new Set<(event: AgentEvent) => void>();
    const shell = await renderShell({ folders: prototypeFolders(), files: prototypeFiles(now), tasks });
    const originalSubscribe = shell.port.agent.subscribe.bind(shell.port.agent);
    shell.port.agent.subscribe = (listener) => {
      listeners.add(listener);
      const off = originalSubscribe(listener);
      return () => {
        listeners.delete(listener);
        off();
      };
    };
    await shell.dispatch({
      type: "open-chat",
      chat: { folderId: PROTOTYPE_FOLDER_IDS.launch, conversationId: PROTOTYPE_CHAT_IDS.plan },
    });
    expect(shell.view.container.querySelector(".dx-agent-run")).toBeNull();

    const activeTask: AgentTask = {
      ...idleTask,
      status: "working",
      steps: [{ id: "t1:1", label: "Model request", state: "active", reasoning: "Starting work" }],
    };
    act(() => {
      for (const listener of listeners) listener({ kind: "task", task: activeTask, focused: true });
    });
    await waitFor(() => {
      const card = shell.view.container.querySelector(".dx-agent-run");
      expect(card).not.toBeNull();
      expect(card?.textContent).toContain("Starting work");
    });
  });

  it("immediately collapses activity when a running turn completes", async () => {
    const now = Date.now();
    const base = prototypeRun("working", now)!;
    const runningTask: AgentTask = {
      ...base,
      id: "focus-transition-run",
      status: "working",
      steps: [{
        id: "t1:1",
        label: "Model request",
        state: "active",
        calls: [
          { callId: "c1", name: "fs_read", target: "notes.md", status: "done", summary: "Read 42 lines", durationMs: 90 },
        ],
      }],
    };
    const tasks = prototypeTasks()
      .reverse()
      .map((task) => (task.conversationId === runningTask.conversationId ? runningTask : task));
    const listeners = new Set<(event: AgentEvent) => void>();
    const shell = await renderShell({ folders: prototypeFolders(), files: prototypeFiles(now), tasks });
    const originalSubscribe = shell.port.agent.subscribe.bind(shell.port.agent);
    shell.port.agent.subscribe = (listener) => {
      listeners.add(listener);
      const off = originalSubscribe(listener);
      return () => {
        listeners.delete(listener);
        off();
      };
    };
    await shell.dispatch({
      type: "open-chat",
      chat: { folderId: PROTOTYPE_FOLDER_IDS.launch, conversationId: PROTOTYPE_CHAT_IDS.plan },
    });

    const progress = await waitFor(() => {
      const el = shell.view.container.querySelector<HTMLDetailsElement>('[data-agent-progress="focus-transition-run"]');
      if (!el) throw new Error("progress not mounted");
      return el;
    });
    expect(progress.tagName).toBe("DIV");

    // Transition the same mounted run to completed while focus stays inside.
    const completedTask: AgentTask = {
      ...runningTask,
      status: "done",
      outcome: "completed",
      finishedAt: now + 5_000,
      steps: [{ ...runningTask.steps[0], state: "done" }],
    };
    act(() => {
      for (const listener of listeners) listener({ kind: "task", task: completedTask, focused: true });
    });
    await waitFor(() => expect(shell.view.container.querySelector(".dx-agent-run")?.getAttribute("data-status")).toBe("completed"));
    const finished = shell.view.container.querySelector<HTMLDetailsElement>('details[data-agent-progress="focus-transition-run"]')!;
    expect(finished.open).toBe(false);
    fireEvent.click(finished.querySelector("summary")!);
    expect(finished.open).toBe(true);
  });

  it("renders task.plan as a dedicated checklist with accessible statuses including skipped and avoids empty nested disclosures", async () => {
    const run = await stage("input", (task) => ({
      ...task,
      id: "plan-and-flat-calls",
      plan: [
        { title: "Inspect quarterly sheet", status: "done" },
        { title: "Update forecast cells", status: "in_progress" },
        { title: "Rebuild legacy chart", status: "skipped" },
        { title: "Verify totals", status: "pending" },
      ],
      steps: [{
        id: "t1:1",
        label: "Model request",
        state: "active",
        calls: [
          { callId: "c1", name: "workbook_snapshot", target: "Q3.xlsx", status: "done", durationMs: 240 },
          { callId: "c2", name: "fs_read", target: "notes.md", status: "done", summary: "Read 42 lines", durationMs: 90 },
        ],
      }],
    }));
    const plan = run.card().querySelector<HTMLDetailsElement>("[data-agent-plan]")!;
    expect(plan).not.toBeNull();
    expect(plan.open).toBe(true);
    expect(plan.closest<HTMLDetailsElement>("[data-agent-progress]")?.open).toBe(false);
    expect(plan.querySelector("summary")).toHaveTextContent("Plan");
    expect(plan.querySelector("summary")).toHaveTextContent("1 of 4");
    const items = [...plan.querySelectorAll<HTMLLIElement>(".dx-agent-plan-item")];
    expect(items.map(item => item.dataset.stepState)).toEqual(["completed", "waiting", "skipped", "pending"]);
    expect(items[0].textContent).toContain("Complete: Inspect quarterly sheet");
    expect(items[1].textContent).toContain("Needs input: Update forecast cells");
    expect(items[2].textContent).toContain("Skipped: Rebuild legacy chart");
    expect(items[3].textContent).toContain("Pending: Verify totals");

    // c1 has no summary -> plain non-expandable row, not a <details>
    const c1 = run.card().querySelector('[data-agent-step="plan-and-flat-calls-t1:1-c1"]')!;
    expect(c1.tagName).toBe("DIV");
    // c2 has summary -> expandable <details>
    const c2 = run.card().querySelector('[data-agent-step="plan-and-flat-calls-t1:1-c2"]')!;
    expect(c2.tagName).toBe("DETAILS");
  });

  it("keeps an in-flight tool call in progress and marks active plan item paused when paused, then updates on resume and stop", async () => {
    const paused = await stage("working", (task) => ({
      ...task,
      id: "paused-during-tool",
      status: "paused",
      plan: [
        { title: "Inspect quarterly sheet", status: "done" },
        { title: "Update forecast cells", status: "in_progress" },
      ],
      steps: [{
        id: "t1:1",
        label: "Model request",
        state: "active",
        calls: [{ callId: "c-run", name: "workbook_snapshot", target: "Q3.xlsx", status: "running" }],
      }],
    }));
    const pausedRow = paused.card().querySelector<HTMLLIElement>('.dx-agent-step[data-step-state="running"]');
    expect(pausedRow).not.toBeNull();
    expect(pausedRow?.querySelector(".dx-spinner")).not.toBeNull();
    expect(pausedRow?.textContent).toContain("In progress");
    expect(pausedRow?.textContent).not.toContain("Stopped");

    const pausedPlanItem = paused.card().querySelector<HTMLLIElement>('.dx-agent-plan-item[data-step-state="paused"]');
    expect(pausedPlanItem).not.toBeNull();
    expect(pausedPlanItem?.textContent).toContain("Paused: Update forecast cells");
    expect(pausedPlanItem?.textContent).not.toContain("Stopped");

    const resumed = await stage("working", (task) => ({
      ...task,
      id: "resumed-during-tool",
      status: "working",
      plan: [
        { title: "Inspect quarterly sheet", status: "done" },
        { title: "Update forecast cells", status: "in_progress" },
      ],
      steps: [{
        id: "t1:1",
        label: "Model request",
        state: "active",
        calls: [{ callId: "c-run", name: "workbook_snapshot", target: "Q3.xlsx", status: "running" }],
      }],
    }));
    expect(resumed.status()).toContain("Update forecast cells");
    expect(resumed.card().querySelector('[data-act="task-details"]')).toBeNull();

    const stopped = await stage("stopped", (task) => ({
      ...task,
      id: "stopped-during-tool",
      plan: [
        { title: "Inspect quarterly sheet", status: "done" },
        { title: "Update forecast cells", status: "in_progress" },
      ],
      steps: [{
        id: "t1:1",
        label: "Model request",
        state: "active",
        calls: [{ callId: "c-stop", name: "workbook_snapshot", target: "Q3.xlsx", status: "running" }],
      }],
    }));
    const stoppedRow = stopped.card().querySelector<HTMLLIElement>('.dx-agent-step[data-step-state="stopped"]');
    expect(stoppedRow).not.toBeNull();
    expect(stoppedRow?.querySelector(".dx-spinner")).toBeNull();
    expect(stoppedRow?.textContent).toContain("Stopped");
    const stoppedPlanItem = stopped.card().querySelector<HTMLLIElement>('.dx-agent-plan-item[data-step-state="stopped"]');
    expect(stoppedPlanItem).not.toBeNull();
    expect(stoppedPlanItem?.textContent).toContain("Stopped: Update forecast cells");
  });

  it("allows summary-less flat tool rows with long shared-prefix targets to wrap instead of truncating irreversibly", async () => {
    const prefix = "workspace/finance/2026/quarterly-board-review-consolidated-metrics";
    const run = await stage("input", (task) => ({
      ...task,
      id: "long-flat-targets",
      plan: [
        { title: `${prefix}/unbroken_super_long_plan_item_identifier_target.xlsx`, status: "in_progress" },
      ],
      steps: [{
        id: "t1:1",
        label: "Model request",
        state: "active",
        calls: [
          { callId: "c1", name: "fs_read", target: `${prefix}/sheet-a-final.xlsx`, status: "done" },
          { callId: "c2", name: "fs_read", target: `${prefix}/sheet-b-final.xlsx`, status: "done" },
          { callId: "c3", name: "fs_read", target: `${prefix}/unbroken_super_long_identifier_for_expandable_tool_row.xlsx`, status: "done", durationMs: 320, summary: "Read 18 rows" },
        ],
      }],
    }));
    const row1 = run.card().querySelector('[data-agent-step="long-flat-targets-t1:1-c1"]')!;
    const row2 = run.card().querySelector('[data-agent-step="long-flat-targets-t1:1-c2"]')!;
    const row3 = run.card().querySelector('[data-agent-step="long-flat-targets-t1:1-c3"]')!;
    const planItem = run.card().querySelector(".dx-agent-plan-item")!;
    expect(row1.tagName).toBe("DIV");
    expect(row2.tagName).toBe("DIV");
    expect(row3.tagName).toBe("DETAILS");
    expect(row1.textContent).toContain("sheet-a-final.xlsx");
    expect(row2.textContent).toContain("sheet-b-final.xlsx");
    expect(row3.querySelector("summary")?.textContent).toContain("unbroken_super_long_identifier_for_expandable_tool_row.xlsx");
    expect(row3.querySelector("summary .dx-step-duration")).toHaveTextContent("320ms");
    expect(planItem.textContent).toContain("unbroken_super_long_plan_item_identifier_target.xlsx");

    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const css = readFileSync(resolve(process.cwd(), "src/shell/styles/workspace-v12.css"), "utf8");
    const flatRule = /\.dx-agent-step-row\s*>\s*span\s*\{([^}]*)\}/.exec(css);
    expect(flatRule).not.toBeNull();
    expect(flatRule![1]).toContain("overflow-wrap: anywhere");
    expect(flatRule![1]).not.toContain("white-space: nowrap");
    expect(flatRule![1]).not.toContain("text-overflow: ellipsis");

    const toolRule = /\.dx-agent-tool>summary>span\s*\{([^}]*)\}/.exec(css);
    expect(toolRule).not.toBeNull();
    expect(toolRule![1]).toContain("overflow-wrap: anywhere");
    const thoughtPreviewRule = /\.dx-agent-tool>summary>\.dx-agent-thought-preview\s*\{([^}]*)\}/.exec(css);
    expect(thoughtPreviewRule).not.toBeNull();
    expect(thoughtPreviewRule![1]).toContain("text-overflow: ellipsis");
    expect(thoughtPreviewRule![1]).toContain("white-space: nowrap");
    const planTitleRule = /\.dx-agent-plan-item\s*>\s*span:not\(\.dx-step-indicator\):not\(\.dx-sr-only\)\s*\{([^}]*)\}/.exec(css);
    expect(planTitleRule).not.toBeNull();
    expect(planTitleRule![1]).toContain("min-width: 0");
    expect(planTitleRule![1]).toContain("overflow-wrap: anywhere");
  });

  it("keeps Details hidden while running, including after the first reasoning chunk", async () => {
    const now = Date.now();
    const base = prototypeRun("planning", now)!;
    const waitingTask: AgentTask = {
      ...base,
      id: "details-focus-run",
      status: "working",
      phase: "",
      steps: [{ id: "t1:1", label: "Model request", state: "active" }],
    };
    const { render } = await import("@testing-library/react");
    const { PortProvider } = await import("../port/PortContext");
    const { ShellProvider } = await import("../state/ShellContext");
    const { createFakePort } = await import("../port/fake/createFakePort");
    const { AgentRun } = await import("./AgentRun");
    const port = createFakePort({ folders: prototypeFolders(), files: prototypeFiles(now), tasks: [waitingTask] });
    const wrap = (task: AgentTask) => (
      <PortProvider port={port}>
        <ShellProvider>
          <AgentRun task={task} agent={{ busy: true } as never} />
        </ShellProvider>
      </PortProvider>
    );
    const view = render(wrap(waitingTask));
    expect(view.container.querySelector('[data-act="task-details"]')).toBeNull();
    expect(view.container.querySelector("[data-agent-progress]")).toBeNull();
    const withReasoning: AgentTask = {
      ...waitingTask,
      steps: [{ id: "t1:1", label: "Model request", state: "active", reasoning: "First reasoning chunk" }],
    };
    view.rerender(wrap(withReasoning));
    expect(view.container.querySelector("[data-agent-progress]")).not.toBeNull();
    expect(view.container.querySelector('[data-act="task-details"], .dx-agent-run-heading')).toBeNull();
  });

  it("maps unfinished web lookup rows to Stopped on cancelled runs while keeping them In progress when paused", async () => {
    const now = Date.now();
    const base = prototypeRun("planning", now)!;
    const { render } = await import("@testing-library/react");
    const { PortProvider } = await import("../port/PortContext");
    const { ShellProvider } = await import("../state/ShellContext");
    const { createFakePort } = await import("../port/fake/createFakePort");
    const { AgentRun } = await import("./AgentRun");
    const renderTask = (task: AgentTask) => {
      const port = createFakePort({ folders: prototypeFolders(), files: prototypeFiles(now), tasks: [task] });
      return render(
        <PortProvider port={port}>
          <ShellProvider>
            <AgentRun task={task} agent={{ busy: task.status !== "done" && task.status !== "paused" } as never} />
          </ShellProvider>
        </PortProvider>,
      );
    };
    const stoppedWebTask: AgentTask = {
      ...base,
      id: "web-lookup-stopped",
      status: "done",
      outcome: "stopped",
      phase: "",
      steps: [{
        id: "t1:1",
        label: "Model request",
        state: "active",
        calls: [{ callId: "c-web-1", name: "web_search", target: "officedex docs", status: "running" }],
      }],
    };
    const stoppedView = renderTask(stoppedWebTask);
    const stoppedRow = stoppedView.container.querySelector('[data-web-lookups] li.dx-step-call');
    expect(stoppedRow?.getAttribute("data-call-status")).toBe("stopped");
    expect(stoppedRow?.textContent).toContain("Stopped");
    expect(stoppedRow?.textContent).not.toContain("In progress");

    const pausedWebTask: AgentTask = {
      ...stoppedWebTask,
      id: "web-lookup-paused",
      status: "paused",
      outcome: undefined,
    };
    const pausedView = renderTask(pausedWebTask);
    const pausedRow = pausedView.container.querySelector('[data-web-lookups] li.dx-step-call');
    expect(pausedRow?.getAttribute("data-call-status")).toBe("running");
    expect(pausedRow?.textContent).toContain("In progress");
    expect(pausedRow?.textContent).not.toContain("Stopped");
  });

  async function renderGenerationRun(initial: AgentTask) {
    const { render } = await import("@testing-library/react");
    const { PortProvider } = await import("../port/PortContext");
    const { ShellProvider } = await import("../state/ShellContext");
    const { createFakePort } = await import("../port/fake/createFakePort");
    const { AgentRun } = await import("./AgentRun");
    const port = createFakePort({ folders: prototypeFolders(), files: prototypeFiles(Date.now()), tasks: [initial] });
    const wrap = (task: AgentTask) => (
      <PortProvider port={port}>
        <ShellProvider>
          <AgentRun task={task} agent={{ busy: true } as never} />
        </ShellProvider>
      </PortProvider>
    );
    const view = render(wrap(initial));
    return { view, update: (task: AgentTask) => view.rerender(wrap(task)) };
  }

  it("remembers the lookup disclosure per task across updates and remounts", async () => {
    const task: AgentTask = {
      ...prototypeRun("complete", Date.now())!, id: "lookup-choice",
      steps: [{ id: "s1", label: "Model request", state: "done", calls: [
        { callId: "q", name: "web_search", status: "done", target: "release notes" },
        { callId: "p", name: "web_fetch", status: "done", target: "https://www.example.org/notes" },
      ] }],
    };
    const other = { ...task, id: "other-lookup-choice" };
    const { view, update } = await renderGenerationRun(task);
    const group = () => view.container.querySelector<HTMLDetailsElement>("[data-web-lookups]")!;
    expect(group().open).toBe(false);
    expect(group().querySelector("summary")).toHaveTextContent("1 search · 1 page");
    expect(group().querySelector("button")).toHaveTextContent("example.org/notes");
    fireEvent.click(group().querySelector("summary")!);
    update({ ...task });
    expect(group().open).toBe(true);
    update(other);
    expect(group().open).toBe(false);
    update(task);
    expect(group().open).toBe(true);
    fireEvent.click(group().querySelector("summary")!);
    update(other);
    update(task);
    expect(group().open).toBe(false);
  });

  it("follows new steps and reasoning only while the running timeline is pinned", async () => {
    const task: AgentTask = {
      ...prototypeRun("working", Date.now())!,
      steps: [{ id: "brief", label: "Analyzing requirements", state: "done" }],
    };
    const { view, update } = await renderGenerationRun(task);
    const timeline = view.container.querySelector<HTMLElement>('.dx-agent-timeline[aria-busy="true"]')!;
    let height = 600;
    Object.defineProperties(timeline, {
      scrollHeight: { get: () => height },
      clientHeight: { value: 460 },
    });
    const active = { id: "expand", label: "Writing slides", state: "active" } as const;
    const stream = (reasoning: string) => update({ ...task, steps: [...task.steps, { ...active, reasoning }] });
    const scrollFromBottom = (distance: number) => {
      timeline.scrollTop = height - timeline.clientHeight - distance;
      fireEvent.scroll(timeline);
    };

    stream("");
    expect(timeline.scrollTop).toBe(600);
    scrollFromBottom(25);
    height = 640;
    stream("First thought");
    expect(timeline.scrollTop).toBe(115);
    scrollFromBottom(24);
    height = 680;
    stream("First thought, continued");
    expect(timeline.scrollTop).toBe(680);
    scrollFromBottom(100);
    update({ ...task, id: "next-run" });
    expect(timeline.scrollTop).toBe(680);
  });

  it("renders the latest named generation stages with verbatim live detail and stage-scoped CoT", async () => {
    const base = prototypeRun("planning", Date.now())!;
    const genTask: AgentTask = {
      ...base,
      id: "pptx-gen-live",
      documentType: "pptx",
      status: "working",
      phase: "Expanding slides",
      outline: [
        { slide: 1, title: "Patch 7.39 Overview", state: "ready" },
        { slide: 2, title: "Hero Balance Shifts", state: "generating" },
      ],
      steps: [
        { id: "t1:1", label: "Model request", state: "done" },
        {
          id: "t1:1:gen:1",
          label: "Writing the deck's design brief",
          state: "done",
          durationMs: 1200,
          reasoning: "**Defining exact JSON schema requirements****Planning slide structure and content details**",
        },
        {
          id: "t1:1:gen:2",
          label: "Expanding slides",
          detail: "Still waiting on image provider (asset 1/2, elapsed 25s)",
          state: "active",
          reasoning: "[Slide 2]\n**Reconciling chart data****Evaluating `hero_stats` layout**",
        },
      ],
    };
    const { view, update } = await renderGenerationRun(genTask);
    const waiting = "Still waiting on image provider (asset 1/2, elapsed 25s)";
    expect(view.container.querySelector(".dx-agent-status-live")).toHaveTextContent(waiting);
    expect(view.container.querySelector(".dx-agent-steps")).not.toHaveTextContent(waiting);
    expect(view.container.querySelector(".dx-agent-earlier")).toBeNull();
    expect(view.container.textContent).toContain("Defining exact JSON schema requirements");
    expect(view.container.textContent).toContain("Slide 2");
    expect(view.container.textContent).toContain("Reconciling chart data");
    expect(view.container.textContent).toContain("hero_stats");
    const pages = view.container.querySelector<HTMLDetailsElement>(".dx-agent-pages")!;
    expect(pages.open).toBe(true);
    expect(pages).toHaveTextContent("Patch 7.39 Overview");
    expect(pages.querySelector('[data-step-state="running"] .dx-spinner')).not.toBeNull();
    expect(view.container.textContent).not.toContain("Model request");
    expect(view.container.textContent).not.toContain("**");
    const items = [...view.container.querySelectorAll(".dx-agent-timeline > ol > li.dx-agent-step")];
    expect(items).toHaveLength(4);
    expect(items[0]).toHaveTextContent("Writing the deck's design brief");
    expect(items[0]).toHaveTextContent("1.2s");
    const doneThought = items[1].querySelector('[data-agent-thought="folded"]');
    expect(doneThought).not.toBeNull();
    expect(doneThought?.querySelector(".dx-agent-thought-preview")?.textContent).toBe(
      "Defining exact JSON schema requirements · Planning slide structure and content details",
    );
    expect(doneThought?.querySelector(".dx-step-duration")).toBeNull();
    expect(items[2].textContent).toContain("Expanding slides");
    const liveThought = items[3].querySelector('[data-agent-thought="live"]');
    expect(liveThought).not.toBeNull();
    expect(liveThought?.querySelector(".dx-thought-scope")?.textContent).toBe("Slide 2");
    expect(liveThought?.querySelectorAll(".dx-thought-strong").length).toBe(2);
    expect(liveThought?.querySelector(".dx-thought-code")?.textContent).toBe("hero_stats");
    update({ ...genTask, steps: [
      ...genTask.steps.map(step => ({ ...step, state: "done" as const })),
      { id: "t1:1:gen:3", label: "Saving file", state: "active" },
    ] });
    expect(view.container.querySelector('[data-agent-thought="live"]')).toBeNull();
    expect(view.container.querySelectorAll('details[data-agent-thought="folded"]:not([open])')).toHaveLength(2);
  });
});
