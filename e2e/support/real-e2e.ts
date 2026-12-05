import { expect, type Locator, type Page } from "@playwright/test";

/** Home's composer: the one that starts new work (`pages/Home.tsx`). */
export function homeComposer(page: Page): Locator {
  return page.locator(".dx-home-composer textarea[data-draft=home]");
}

/**
 * The composer for an instruction about the document on screen, opening the Dex
 * panel first if it is closed — the way a person does, by pressing the bubble.
 *
 * This is the r10 stand-in for the old `agentComposer`: the collapsed agent mark
 * of Editor mode is now `button.dx-dex[data-act=dex]`, and the panel it opens
 * (`.dx-dex-panel`) carries the composer that is aimed at the open file. The
 * panel exists only while an editable document is in the content region, which
 * is exactly when these specs use it.
 */
export async function dexComposer(page: Page): Promise<Locator> {
  const composer = page.locator(".dx-dex-panel textarea[data-draft=dex]");
  if (!(await composer.isVisible().catch(() => false))) {
    await page.locator("button.dx-dex[data-act=dex]").click();
  }
  await expect(composer).toBeVisible({ timeout: 30_000 });
  return composer;
}

/** The run card in the conversation or the Dex panel (`chat/AgentRun.tsx`). */
export function runCard(page: Page): Locator {
  return page.locator(".dx-agent-run");
}

/**
 * A question the run is blocked on — not the outline gate, which is the same
 * element with an editable outline in it and is answered differently.
 */
export function questionCard(page: Page): Locator {
  return page.locator(".dx-agent-question:not([data-gate])");
}

/** The outline gate: the one blocking stop a deck run makes. */
export function outlineGate(page: Page): Locator {
  return page.locator(".dx-agent-question[data-gate=outline]");
}

/**
 * Answers the question on screen, if there is one, so a run can reach its end
 * without a person.
 *
 * Two steps, not one: in r10 picking a suggested answer fills the field and
 * nothing is sent until Continue (`AgentRun.Question`). A question with no
 * options at all is answered in the same field, which is freeform when the
 * runtime allowed it.
 *
 * The first option is taken rather than the recommended one because r10 draws no
 * mark for `option.recommended` — see the note in the final report.
 */
export async function answerPendingQuestion(page: Page): Promise<boolean> {
  const card = questionCard(page).first();
  if (!(await card.isVisible().catch(() => false))) return false;
  const options = card.locator("[data-act=agent-answer]");
  if ((await options.count()) > 0) {
    await options.first().click();
  } else {
    const field = card.locator("input[data-agent-answer]");
    await expect(field, "the question offers neither an option nor a field to answer in").toBeVisible();
    await field.fill("Use the recommended concise default.");
  }
  await card.locator("button[type=submit]").click();
  /*
   * The card goes away because the run took the answer, not because the page
   * happened to re-render. Without this, an answer the runtime did not
   * understand reads as "still waiting" and the caller loops until its own
   * deadline — the deadlock these specs exist to catch.
   */
  await expect(card).toBeHidden({ timeout: 60_000 });
  return true;
}

/**
 * Asking for something leaves Home: the canvas the run fills is behind it.
 *
 * `data-home` is gone — the page on screen is one attribute now (`data-page`),
 * and sending from Home opens a conversation, which can never leave the content
 * region on Home (`open-chat` in `state/shellReducer.ts`).
 */
export async function expectLeftHome(page: Page): Promise<void> {
  await expect(page.locator("#shell")).not.toHaveAttribute("data-page", "home", { timeout: 30_000 });
}
