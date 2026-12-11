import type { Page, TestInfo } from "@playwright/test";
import type { LiveStageTaskTrace } from "../../apps/shell/src/shell/editor/liveStageTrace";

export async function readLiveStageTrace(page: Page): Promise<LiveStageTaskTrace[]> {
  return page.evaluate(() => JSON.parse(document.documentElement.dataset.liveStageTrace ?? "[]"));
}

export async function attachLiveStageTrace(page: Page, testInfo: TestInfo) {
  const trace = await readLiveStageTrace(page);
  if (trace.length) {
    await testInfo.attach("live-stage-trace", {
      body: JSON.stringify(trace, null, 2),
      contentType: "application/json",
    });
  }
}
