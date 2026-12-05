import { expect, test } from "./support/v2-desktop";
import { attachArtifact, configureLiveGeneration, editorReady, generatedFile, partText, stagePresentationAssets, submitOffice } from "./support/v2-generation";

test.describe("new shell · real deck generation", () => {
  test("generates a deck from the shell composer and opens it in the canvas", async ({ page, hostRequest, userData }, info) => {
    test.setTimeout(12 * 60_000);
    await stagePresentationAssets(userData);
    await configureLiveGeneration(hostRequest);
    const session = await submitOffice(page, "pptx",
      "Create a new PowerPoint presentation with three slides covering product positioning, timeline and next steps, without images.");
    let captured = false;
    const artifact = await generatedFile(page, hostRequest, session, "pptx", async task => {
      expect(task.question?.kind).not.toBe("pptx_outline_gate");
      const preview = page.locator("img.shell-streamed-slide");
      if (!captured && await preview.isVisible() && await preview.evaluate(img =>
        (img as HTMLImageElement).naturalWidth > 0)) {
        captured = true;
        await info.attach("deck-being-drawn.png", { body: await page.screenshot(), contentType: "image/png" });
      }
      return false;
    });
    expect(captured, "the live slide never rendered during the run").toBe(true);
    expect((await partText(artifact.file.path, /^ppt\/slides\/slide\d+\.xml$/)).trim().length).toBeGreaterThan(40);
    await editorReady(page, artifact.file, "pptx");
    await expect(page.locator(".shell-canvas .shell-skeleton-paper, .shell-live-deck-lock, img.shell-streamed-slide")).toHaveCount(0);
    await expect(page.getByText(/Unable to open this presentation|did not produce native shapes/i)).toHaveCount(0);
    await attachArtifact(info, artifact);
  });
});
