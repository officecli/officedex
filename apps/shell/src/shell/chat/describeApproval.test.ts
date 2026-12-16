import { describe, expect, it } from "vitest";
import { translate } from "@officedex/ui-shared/i18n";
import { approvalNodeKind, describeApproval } from "./describeApproval";

describe("describeApproval", () => {
  const t = (key: string, vars?: Record<string, string | number>) => translate(key, vars, "en");
  const base = { id: "gate", text: "", allowFreeform: false, options: [{ id: "approve", label: "" }] };

  it("separates network purpose from scope and deduplicates files", () => {
    const question = { ...base, kind: "sandbox_escalation", approvalScope: { network: true, readPaths: ["/tmp/source"] },
      details: [{ label: "Purpose", value: "Read the update" }, { label: "Allow reading", value: "/tmp/source" }] };
    expect(describeApproval(approvalNodeKind(question)!, question, "en", t)).toMatchObject({
      icon: "Globe", type: "network", title: "Allow internet access?", purpose: "Read the update",
      scope: "This time only. The script can reach any website and read the files below.", files: ["/tmp/source"], highRisk: false,
    });
  });

  it("describes file access, local scripts and MCP with no invented purpose", () => {
    const files = { ...base, kind: "sandbox_escalation" };
    const script = { ...base, kind: "edit_review", options: [{ id: "run-script-once-1", label: "" }],
      details: [{ label: "Script source", value: '"console.log(42)"' }] };
    const mcp = { ...base, kind: "mcp_approval", approvalScope: { toolName: "lookup" } };
    expect(describeApproval(approvalNodeKind(files)!, files, "en", t)).toMatchObject({
      title: "Allow file access?", purpose: undefined, verb: "Allow", sessionLabel: undefined,
    });
    expect(describeApproval(approvalNodeKind(script)!, script, "en", t)).toMatchObject({
      title: "Run helper script?", details: [{ label: "Script source", value: "console.log(42)" }],
      sessionLabel: "Allow local scripts in this chat",
    });
    expect(describeApproval(approvalNodeKind(mcp)!, mcp, "en", t)).toMatchObject({
      title: "Use lookup?", scope: "This time only. Sends data to an external tool.",
      sessionLabel: "Allow lookup in this chat",
    });
  });

  it("marks overwrite as high impact even without the explicit risk flag", () => {
    const question = { ...base, kind: "edit_review", approvalScope: { fileName: "report.docx",
      editSummary: { action: "write_file" as const, overwrite: true } } };
    expect(describeApproval(approvalNodeKind(question)!, question, "en", t)).toMatchObject({
      title: "Overwrite report.docx?", verb: "Overwrite", highRisk: true, sessionLabel: undefined,
    });
    expect(approvalNodeKind({ ...question, allowFreeform: true })).toBeUndefined();
  });
});
