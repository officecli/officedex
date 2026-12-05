import { expect, test } from "./support/v2-desktop";
import { outlineGate } from "./support/real-e2e";
import { attachArtifact, configureLiveGeneration, editorReady, generatedFile, partText, stagePresentationAssets, submitOffice, waitForRun } from "./support/v2-generation";

test.describe("new shell · the outline gate, for real", () => {
  test("stops at the outline, takes an edit, and draws what was approved", async ({ page, hostRequest, userData }, info) => {
    test.setTimeout(22 * 60_000);
    await stagePresentationAssets(userData);
    await configureLiveGeneration(hostRequest);
    await page.evaluate(() => localStorage.setItem("officedex.planMode", "1"));
    const id = await submitOffice(page, "pptx",
      "Create a new PowerPoint presentation with three slides covering product positioning, timeline and next steps, without images.", { plan: true });
    const waiting = await waitForRun(page, hostRequest, id, async task => task.question?.kind === "pptx_outline_gate");
    expect(waiting).toMatchObject({ status: "awaiting-review", question: { kind: "pptx_outline_gate" } });
    const gate = outlineGate(page);
    const titles = gate.locator("ol.dx-agent-outline input");
    await expect(titles.first()).toBeVisible();
    expect(await titles.count()).toBeGreaterThan(1);
    await info.attach("gate.png", { body: await page.screenshot(), contentType: "image/png" });

    const renamed = "Renamed by the gate";
    await titles.nth(1).fill(renamed);
    const answered = page.waitForResponse(response => response.request().method() === "POST" &&
      new URL(response.url()).pathname.startsWith(`/v1/sessions/${id}/gates/`));
    await gate.locator("button[type=submit]").click();
    const response = await answered;
    expect(response.status()).toBe(202);
    expect(response.request().postDataJSON().outline).toContainEqual(expect.objectContaining({ title: renamed }));
    await expect(gate).toBeHidden();

    const artifact = await generatedFile(page, hostRequest, id, "pptx");
    await editorReady(page, artifact.file, "pptx");
    expect(await partText(artifact.file.path, /^ppt\/slides\/slide\d+\.xml$/)).toContain(renamed);
    await expect(page.getByText(/Unable to open this presentation/i)).toHaveCount(0);
    await attachArtifact(info, artifact);
  });
});
