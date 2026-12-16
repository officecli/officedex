import { test, expect } from "./support/v2-desktop";
import { editingModel, journal, realEditor, sendEditorPrompt } from "./support/v2-editing";

test.describe("in-place edit approval UX and policy", () => {
  test("auto mode runs routine spreadsheet edits directly and still gates high-risk deletes with humanized one-click approval", async ({ page, hostRequest, openFixture, userData }, info) => {
    const file = await openFixture("qa26/original.xlsx");
    await realEditor(page, file.name, "sheet");

    let phase: "routine" | "high-risk" = "routine";
    let routineStep = 0;
    let riskStep = 0;
    const model = await editingModel(hostRequest, () => {
      if (phase === "routine") {
        routineStep++;
        if (routineStep === 1) {
          return {
            name: "workbook_write_cells",
            args: { sheet_name: "Numbers", start_row: 4, start_column: 0, values: [["Average", 12.0555]] },
          };
        }
        if (routineStep === 2) {
          return {
            name: "workbook_format_cells",
            args: {
              sheet_name: "Numbers",
              range: { start_row: 4, start_column: 1, row_count: 1, column_count: 1 },
              style: { number_format: "number", precision: 2, align: "right" },
            },
          };
        }
        return undefined;
      }
      riskStep++;
      if (riskStep === 1) {
        return {
          name: "sheet_editRows",
          args: { action: "delete", index: 1, count: 3 },
        };
      }
      return undefined;
    });

    try {
      // 1) Default "Approve for me" (auto) mode executes routine write + format with zero gates.
      await sendEditorPrompt(page, "Add an average row and format B5");
      await expect.poll(async () => {
        const events = await journal(userData);
        return events.find(event => event.type === "turn.end")?.payload.outcome;
      }, { timeout: 25_000 }).toBe("completed");
      const afterRoutine = await journal(userData);
      expect(afterRoutine.filter(event => event.type === "gate.requested")).toHaveLength(0);
      expect(afterRoutine.filter(event => event.type === "client_tool.requested").map(event => event.payload.name)).toEqual([
        "workbook.write_cells",
        "workbook.format_cells",
      ]);

      // 2) High-risk delete in the same auto mode MUST gate with Waiting for approval + High-impact badge + 1-click Reject.
      phase = "high-risk";
      await sendEditorPrompt(page, "Delete rows 2 to 4");
      const card = page.locator(".dx-agent-run:visible").last();
      const gate = page.locator('[data-approval="editApproval"]:visible');
      await expect(gate).toBeVisible({ timeout: 15_000 });
      await expect(card.locator(".dx-agent-status-label")).toContainText("Waiting for approval");
      await expect(card.locator(".dx-agent-summary")).toHaveCount(0);
      await expect(gate.locator(".dx-approval-risk-badge")).toHaveText("High impact");
      await expect(gate.locator(".dx-approval-summary")).toContainText("Delete row 2–4 (3 rows)");
      await expect(gate.locator('button[type="submit"]')).toHaveCount(0);
      await expect(gate.locator('[data-act="approval-more"]')).toHaveCount(0);
      await expect(gate.locator(".dx-approval-details")).toBeHidden();
      await page.screenshot({ path: info.outputPath("high-risk-approval-card.png") });

      await gate.getByRole("button", { name: "Don't allow", exact: true }).click();
      await expect.poll(async () => {
        const events = await journal(userData);
        return events.filter(event => event.type === "turn.end").at(-1)?.payload.outcome;
      }, { timeout: 15_000 }).toBe("rejected");
      expect(model.errors).toEqual([]);
    } finally {
      await model.close();
    }
  });

  test("ask mode grants routine edits across turns, gates deletes and asks again after revocation", async ({ page, hostRequest, openFixture, userData }, info) => {
    test.setTimeout(90_000);
    const file = await openFixture("qa26/original.xlsx");
    await realEditor(page, file.name, "sheet");

    let step = 0;
    const model = await editingModel(hostRequest, () => {
      step++;
      if (step === 1 || step === 8) {
        return {
          name: "workbook_format_cells",
          args: {
            sheet_name: "Numbers",
            range: { start_row: 28, start_column: 6, row_count: 1, column_count: 1 },
            style: { number_format: "number", precision: 2, align: "right" },
          },
        };
      }
      if (step === 2) {
        return {
          name: "workbook_write_cells",
          args: { sheet_name: "Numbers", start_row: 4, start_column: 0, values: [["Done"]] },
        };
      }
      if (step === 4) return {
        name: "workbook_write_cells",
        args: { sheet_name: "Numbers", start_row: 21, start_column: 0, values: [["Maximum"]] },
      };
      if (step === 6) {
        return {
          name: "sheet_editRows",
          args: { action: "delete", index: 5, count: 2 },
        };
      }
      return undefined;
    });

    try {
      const waitForTurns = async (count: number) => {
        await expect.poll(async () => (await journal(userData)).filter(e => e.type === "turn.end")
          .map(e => e.payload.outcome), { timeout: 20_000 }).toEqual(Array(count).fill("completed"));
      };
      await sendEditorPrompt(page, "Format G29 and write A5", { approvalMode: "Ask for approval" });
      const card = page.locator(".dx-agent-run:visible").last();
      const gate = page.locator('[data-approval="editApproval"]:visible');
      await expect(gate).toBeVisible({ timeout: 15_000 });
      await expect(card.locator(".dx-agent-status-label")).toContainText("Waiting for approval");
      await expect(card.locator(".dx-agent-summary")).toHaveCount(0);
      await expect(gate).toContainText(`Apply this edit to ${file.name}?`);
      await expect(gate.locator(".dx-approval-summary")).toHaveText("Format Numbers!G29: number (2 decimals), right-aligned");
      await expect(gate.locator('button[type="submit"]')).toHaveCount(0);
      await expect(gate.getByRole("button", { name: "Apply", exact: true })).toBeVisible();
      const split = gate.getByRole("button", { name: "Allow routine edits in this chat", exact: true });
      await expect(split).toBeVisible();
      await expect(gate.getByRole("button", { name: "Don't allow", exact: true })).toBeVisible();

      const tech = gate.locator(".dx-approval-details");
      await expect(tech).toBeHidden();
      await gate.getByRole("button", { name: "Details", exact: true }).click();
      await expect(tech).toBeVisible();
      await expect(tech.locator("pre")).toContainText('"number_format": "number"');
      await page.screenshot({ path: info.outputPath("ask-format-approval-card.png") });

      await split.press("Enter");
      const menuItem = page.getByRole("menuitem", { name: "Allow routine edits in this chat", exact: true });
      await expect(menuItem).toBeFocused();
      const menu = page.getByRole("menu", { name: "Allow routine edits in this chat" });
      await expect(menu.getByRole("menuitem")).toHaveCount(1);
      const heading = (await gate.locator(".dx-approval-heading").boundingBox())!;
      const anchor = (await split.boundingBox())!;
      const bounds = (await menu.boundingBox())!;
      expect(bounds.y).toBeGreaterThanOrEqual(heading.y + heading.height);
      expect(bounds.y).toBeGreaterThanOrEqual(anchor.y + anchor.height - 1);
      await page.screenshot({ path: info.outputPath("chat-approval-dropdown.png") });
      await menuItem.press("Escape");
      await expect(split).toBeFocused();
      await expect(split).toHaveAttribute("aria-expanded", "false");
      await split.press("Space");
      await menuItem.press("ArrowDown");
      await menuItem.press("Enter");
      await waitForTurns(1);
      const picker = page.locator('.dx-dex-panel [data-act="approval-picker"]:visible');
      await expect(picker).toHaveAttribute("data-has-session-grants", "true");
      await expect(picker).toHaveAttribute("data-approval-mode", "ask");
      expect(await picker.evaluate(el => el.closest(".dx-composer")!.clientWidth)).toBeLessThan(410);
      await expect(picker.locator(".dx-permission-short")).toBeVisible();
      await expect(picker.locator(".dx-permission-short")).toHaveText("Ask");
      expect(await picker.evaluate(el => getComputedStyle(el, "::after").width)).toBe("6px");
      await sendEditorPrompt(page, "Add the maximum on row 22");
      await waitForTurns(2);
      const routine = await journal(userData);
      expect(routine.filter(e => e.type === "gate.requested")).toHaveLength(1);
      expect(routine.filter(e => e.type === "gate.resolved").map(e => e.payload.optionId)).toEqual(["approve-session"]);
      expect(new Set(routine.filter(e => e.type === "turn.start").map(e => e.sessionId)).size).toBe(1);

      await sendEditorPrompt(page, "Delete rows 6-7");
      await expect(gate.locator(".dx-approval-risk-badge")).toHaveText("High impact", { timeout: 20_000 });
      await expect(gate.locator(".dx-approval-summary")).toContainText("Delete row 6–7 (2 rows)");
      await expect(gate.locator('[data-act="approval-more"]')).toHaveCount(0);

      await gate.getByRole("button", { name: "Apply", exact: true }).click();
      await waitForTurns(3);

      const events = await journal(userData);
      expect(events.filter(event => event.type === "gate.requested")).toHaveLength(2);
      expect(events.filter(event => event.type === "client_tool.requested").map(event => event.payload.name)).toEqual([
        "workbook.format_cells",
        "workbook.write_cells",
        "workbook.write_cells",
        "sheet.editRows",
      ]);
      await picker.click();
      const permissions = page.locator("#dx-layers .dx-approval-menu");
      await expect(permissions.locator(".dx-menu-heading")).toHaveText("Allowed in this chat");
      await expect(permissions.getByRole("menuitemradio")).toHaveCount(3);
      await expect(permissions.getByRole("menuitem", { name: "Reset all chat approvals" })).toBeVisible();
      await page.screenshot({ path: info.outputPath("chat-permissions.png") });
      await permissions.getByRole("menuitem", { name: /Routine edits.*Revoke/ }).click();
      await expect(picker).not.toHaveAttribute("data-has-session-grants", "true");
      await expect(picker).toHaveAttribute("data-approval-mode", "ask");
      expect((await journal(userData)).find(e => e.type === "approval.revoked")?.payload.grantKey).toBe("routine_edits");
      await sendEditorPrompt(page, "Format G29 again");
      await expect(split).toBeVisible({ timeout: 15_000 });
      await split.click();
      await menuItem.click();
      await waitForTurns(4);
      await expect(picker).toHaveAttribute("data-has-session-grants", "true");
      await picker.click();
      await permissions.getByRole("menuitem", { name: "Reset all chat approvals" }).click();
      await expect(picker).not.toHaveAttribute("data-has-session-grants", "true");
      expect((await journal(userData)).filter(e => e.type === "approval.revoked").map(e => e.payload.grantKey))
        .toEqual(["routine_edits", undefined]);
      expect(model.errors).toEqual([]);
    } finally {
      await model.close();
    }
  });
});
