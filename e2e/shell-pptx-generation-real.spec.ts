import { expect, test } from "./support/v2-desktop";
import { attachArtifact, configureLiveGeneration, editorReady, generatedFile, partText, stagePresentationAssets, submitOffice } from "./support/v2-generation";

test.describe("new shell · real deck generation", () => {
  test("generates a deck from the shell composer and opens it in the canvas", async ({ page, hostRequest, userData }, info) => {
    test.setTimeout(12 * 60_000);
    await stagePresentationAssets(userData);
    await configureLiveGeneration(hostRequest);
    const session = await submitOffice(page, "pptx",
      process.env.OFFICEDEX_E2E_DECK_PROMPT ?? "Create a new PowerPoint presentation with three slides covering product positioning, timeline and next steps, without images.");
    const captured = new Set<number>();
    const diagnostics = new Set<string>();
    const artifact = await generatedFile(page, hostRequest, session, "pptx", async task => {
      expect(task.question?.kind).not.toBe("pptx_outline_gate");
      if (task.outcome || task.artifact) return false;
      const stage = page.getByTestId("shell-live-deck");
      const status = await page.locator('[data-testid="shell-live-deck-warning"], [data-testid="shell-static-deck-warning"]').allTextContents();
      status.forEach(message => diagnostics.add(message));
      if (await stage.isVisible()) {
        const count = Number(await stage.getAttribute("data-drawn-slides", { timeout: 1000 }).catch(() => null));
        if (count > 0 && !captured.has(count)) {
          captured.add(count);
          await info.attach(`deck-being-drawn-${count}.png`, { body: await page.screenshot(), contentType: "image/png" });
        }
      }
      return false;
    });
    expect(captured.size, `Expected successive native slide draws before handoff. ${[...diagnostics].join(" | ")}`).toBeGreaterThanOrEqual(2);
    expect((await partText(artifact.file.path, /^ppt\/slides\/slide\d+\.xml$/)).trim().length).toBeGreaterThan(40);
    await editorReady(page, artifact.file, "pptx");
    await expect(page.locator(".shell-canvas .shell-skeleton-paper, .shell-live-deck-lock, img.shell-streamed-slide")).toHaveCount(0);
    await expect(page.getByText(/Unable to open this presentation|did not produce native shapes/i)).toHaveCount(0);
    await attachArtifact(info, artifact);
  });
});
