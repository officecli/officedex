import { expect, test } from "./support/v2-desktop";
import { attachArtifact, configureLiveGeneration, editorReady, generatedFile, partText, submitOffice } from "./support/v2-generation";

test.describe("new shell · real generation", () => {
  test("generates a workbook from the shell composer and opens it in the canvas", async ({ page, hostRequest }, info) => {
    test.setTimeout(12 * 60_000);
    await configureLiveGeneration(hostRequest);
    const session = await submitOffice(page, "xlsx",
      "Create an Excel workbook with a small OfficeDex shell demo project budget table and a totals row.");
    const artifact = await generatedFile(page, hostRequest, session, "xlsx");
    expect(await partText(artifact.file.path, /^xl\/(?:sharedStrings|worksheets\/sheet\d+)\.xml$/)).toMatch(/budget|total/i);
    const frame = await editorReady(page, artifact.file, "xlsx");
    await expect(frame.locator("canvas:visible").first()).toBeVisible();
    await expect(page.locator(".shell-canvas .shell-skeleton-paper")).toHaveCount(0);
    await expect(page.locator('[data-act="save"] span')).toHaveText("Saved");
    await attachArtifact(info, artifact);
  });
});
