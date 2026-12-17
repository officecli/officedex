import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import type { PptxTemplateAssetSummary } from "../../shared/pptxTemplates";
import { resetComposerDrafts } from "../composer/Composer";
import { resetLayers } from "../kit/layers";
import { createFakePptxTemplates, type FakePptxTemplates } from "../port/fake/fakePptxTemplates";
import { renderShell } from "../test/renderShell";

afterEach(() => {
  resetLayers();
  resetComposerDrafts();
  cleanup();
});

const quarterly: PptxTemplateAssetSummary = {
  id: "tpl-quarterly",
  name: "Quarterly review",
  sourceFileName: "Quarterly review.pptx",
  localAssetDir: "/templates/quarterly",
  status: "ready",
  version: 3,
  pageCount: 12,
  supportedPageTypes: [],
  assetCounts: { logo: 1, icons: 2, images: 3, decorative: 1 },
  warnings: [],
  createdAt: "2026-10-14T00:00:00.000Z",
  updatedAt: "2026-10-14T00:00:00.000Z",
};

const brandMinimal: PptxTemplateAssetSummary = {
  ...quarterly,
  id: "tpl-brand",
  name: "Brand minimal",
  sourceFileName: "Brand minimal.pptx",
  localAssetDir: "/templates/brand",
};

async function mountHome(templates: FakePptxTemplates = createFakePptxTemplates()) {
  const harness = await renderShell({ fastAgent: true, pptxTemplates: templates });
  const find = <T extends HTMLElement>(selector: string) => harness.view.container.querySelector<T>(selector);
  const homeInput = () =>
    find<HTMLElement & { value: string; selectionStart: number; selectionEnd: number }>(".dx-composer [data-draft=home]")!;
  return { ...harness, find, homeInput };
}

const press = async (element: Element | null) => {
  await act(async () => {
    fireEvent.click(element!);
  });
};

describe("Home starter workflows (FeatureHighlights)", () => {
  it("renders four clickable workflow cards with SVG previews and excludes grill-me", async () => {
    const view = await mountHome();
    const cards = [...view.view.container.querySelectorAll<HTMLButtonElement>("#dx-feature-highlights .dx-workflow-card")];
    expect(cards.map((card) => card.dataset.id)).toEqual([
      "research-report",
      "doc-to-deck",
      "sheet-data-analysis",
      "ppt-template",
    ]);
    for (const card of cards) {
      expect(card.tagName).toBe("BUTTON");
      expect(card.querySelector("svg.dx-workflow-svg")).not.toBeNull();
      expect(card.querySelector("img")).toBeNull();
    }
  });

  it("fills the /skill token + editable starter prompt, selects its placeholder, and switches cleanly between cards", async () => {
    const view = await mountHome();

    await press(view.find('[data-act="workflow-card"][data-id="research-report"]'));
    const input = view.homeInput();
    expect(input.querySelector('[data-token-kind="skill"][data-skill="research-report"]')).not.toBeNull();
    expect(input.value).toContain("[topic or competitors]");
    expect(input.value.slice(input.selectionStart, input.selectionEnd)).toBe("[topic or competitors]");

    // Clicking a different starter before editing replaces the untouched starter cleanly.
    await press(view.find('[data-act="workflow-card"][data-id="doc-to-deck"]'));
    expect(input.querySelector('[data-token-kind="skill"][data-skill="research-report"]')).toBeNull();
    expect(input.querySelector('[data-token-kind="skill"][data-skill="doc-to-deck"]')).not.toBeNull();
    expect(input.value).toContain("[@source document or notes]");
    expect(input.value.slice(input.selectionStart, input.selectionEnd)).toBe("[@source document or notes]");
  });

  it("preserves user-typed draft text and avoids duplicating an already inserted skill token", async () => {
    const view = await mountHome();
    const input = view.homeInput();
    await act(async () => {
      input.value = "Analyze Q3 revenue by region";
      fireEvent(input, new Event("change", { bubbles: true }));
    });

    await press(view.find('[data-act="workflow-card"][data-id="sheet-data-analysis"]'));
    expect(input.querySelectorAll('[data-token-kind="skill"][data-skill="sheet-data-analysis"]')).toHaveLength(1);
    expect(input.value).toContain("Analyze Q3 revenue by region");
    expect(input.value).not.toContain("[@spreadsheet or dataset]");

    // Clicking again does not duplicate the skill token.
    await press(view.find('[data-act="workflow-card"][data-id="sheet-data-analysis"]'));
    expect(input.querySelectorAll('[data-token-kind="skill"][data-skill="sheet-data-analysis"]')).toHaveLength(1);
  });

  it("opens My PPT templates when no learned templates exist", async () => {
    const view = await mountHome(createFakePptxTemplates([]));
    await press(view.find('[data-act="workflow-card"][data-id="ppt-template"]'));
    expect(view.state().page).toBe("skills");
    expect(view.state().skillsSection).toBe("ppt-templates");
  });

  it("inserts the single ready PPT template directly into the Home composer", async () => {
    const view = await mountHome(createFakePptxTemplates([quarterly]));
    await waitFor(() =>
      expect(view.find('[data-act="workflow-card"][data-id="ppt-template"]')?.textContent).toContain("1 ready"),
    );

    await press(view.find('[data-act="workflow-card"][data-id="ppt-template"]'));
    const input = view.homeInput();
    expect(input.querySelector('[data-token-kind="template"][data-template="tpl-quarterly"]')).not.toBeNull();
    expect(input.value).toContain("[presentation topic]");
    expect(input.value.slice(input.selectionStart, input.selectionEnd)).toBe("[presentation topic]");
  });

  it("opens an anchored template picker when multiple templates are ready", async () => {
    const view = await mountHome(createFakePptxTemplates([quarterly, brandMinimal]));
    await waitFor(() =>
      expect(view.find('[data-act="workflow-card"][data-id="ppt-template"]')?.textContent).toContain("2 ready"),
    );

    await press(view.find('[data-act="workflow-card"][data-id="ppt-template"]'));
    const menu = screen.getByRole("menu", { name: "Choose a PPT template" });
    expect(menu.textContent).toContain("Quarterly review");
    expect(menu.textContent).toContain("Brand minimal");

    await press(screen.getByRole("menuitem", { name: "Brand minimal" }));
    const input = view.homeInput();
    expect(input.querySelector('[data-token-kind="template"][data-template="tpl-brand"]')).not.toBeNull();
    expect(input.value).toContain("[presentation topic]");
  });

  it("folds inline on Home without creating any sidebar dock toggle or flyout", async () => {
    const view = await mountHome();
    await press(view.find('#dx-feature-highlights [data-act="hide-features"]'));

    expect(view.state().featuresVisible).toBe(false);
    expect(view.find('#dx-feature-highlights[data-collapsed="true"]')).not.toBeNull();
    expect(view.find("#dx-feature-highlights .dx-workflow-card")).toBeNull();
    expect(view.find("#dx-features-toggle")).toBeNull();
    expect(view.find("#dx-feature-flyout")).toBeNull();

    await press(view.find('#dx-feature-highlights [data-act="toggle-features"]'));
    expect(view.state().featuresVisible).toBe(true);
    expect(view.find('#dx-feature-highlights[data-collapsed="false"]')).not.toBeNull();
    expect(view.view.container.querySelectorAll("#dx-feature-highlights .dx-workflow-card")).toHaveLength(4);
  });
});
