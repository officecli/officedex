import { access, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { expect, type Page } from "@playwright/test";

type Scenario = {
  liveProtocol?: 2;
  steps: Array<{
    kind: "vibe_outline" | "deck.begin" | "slide.svg" | "slide.svg.draft" | "slide.repairing" | "sheet_state" | "sheet_region" | "doc_block" |
      "reset" | "checkpoint" | "output" | "completed";
    delayMs?: number;
    payload?: unknown;
  }>;
  artifact?: string;
  workbookRows?: Array<Array<string | number>>;
  workbookSheet?: string;
  firstWorksheet?: string;
};

export async function createLiveStageScenario(userData: string, scenario: Scenario) {
  const file = path.join(userData, `live-stage-${randomUUID()}.json`);
  await writeFile(file, JSON.stringify(scenario));
  return {
    promptFlag: `[live-stage-scenario:${file}]`,
    async atCheckpoint(name: string, action?: (sentAt: number) => Promise<void>) {
      if (!/^[a-z0-9-]{1,40}$/.test(name)) throw new Error("Invalid checkpoint name");
      const marker = `${file}.${name}`;
      await expect.poll(() => access(`${marker}.ready`).then(() => true, () => false),
        { timeout: 30_000, message: `Scenario did not reach checkpoint ${name}` }).toBe(true);
      await action?.((await stat(`${marker}.ready`)).mtimeMs);
      await writeFile(`${marker}.continue`, "");
    },
  };
}

/** Remove only the fixture's live stage iframe so its actual editor port disconnects. */
export async function disconnectFixtureStage(page: Page, suite: "deck" | "sheet" | "doc") {
  const frame = page.getByTestId(`shell-live-${suite}`).locator(".shell-live-deck-frame iframe").first();
  await expect(frame).toBeVisible();
  await frame.evaluate(element => element.remove());
}

/** Install after the live iframe is ready; pause the next Kit bootstrap until the test releases it. */
export async function holdFixtureArtifactOpen(page: Page) {
  await page.evaluate(() => {
    const root = document.documentElement;
    const hold = (event: MessageEvent) => {
      if (event.origin !== "https://offline.shimo-office.local" || event.data?.type !== "kit:connect") return;
      window.removeEventListener("message", hold, true);
      event.stopImmediatePropagation();
      window.addEventListener("officedex-test:release-artifact", () => {
        delete root.dataset.fixtureArtifactHeld;
        window.dispatchEvent(new MessageEvent("message", {
          data: event.data, origin: event.origin, source: event.source, ports: [...event.ports],
        }));
      }, { once: true });
      root.dataset.fixtureArtifactHeld = "true";
    };
    window.addEventListener("message", hold, true);
  });
  return {
    async waitUntilHeld() {
      await expect(page.locator("html")).toHaveAttribute("data-fixture-artifact-held", "true", { timeout: 15_000 });
    },
    async release() {
      if (!page.isClosed()) await page.evaluate(() => window.dispatchEvent(new Event("officedex-test:release-artifact")));
    },
  };
}
