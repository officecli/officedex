// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { fireEvent, render } from "@testing-library/react";
import { LocaleProvider } from "@officedex/ui-shared/i18n";
import { initialLiveStageCamera } from "../liveStageCamera";
import { draftModelFromTask } from "./draftModel";
import { DraftStage } from "./DraftStage";

it("shows themed document outlines and safe inline emphasis before native paint", () => {
  const model = draftModelFromTask({ documentType: "docx" }, { blocks: [
    { kind: "meta", title: "Plan", outline: ["First", "Next"] },
    { kind: "block", blockId: "s0-b1", index: 1, partial: true, block: { type: "paragraph", text: "**bold** `code`" } },
  ] })!;
  const { container } = render(<DraftStage model={model} concealed={false} camera={initialLiveStageCamera()} onInspectSheet={() => {}} />);
  expect(container.querySelector("strong")?.textContent).toBe("bold");
  expect(container.textContent).not.toContain("**");
  expect(container.querySelector("code")?.textContent).toBe("code");
  expect(container.querySelector("[data-pending-section]")?.textContent).toContain("Next");
});

it("shows worksheet coordinates", () => {
  const model = draftModelFromTask({ documentType: "xlsx" }, { regions: [
    { kind: "header", index: 0, sheet: "A", start: 0, rows: [["Name", "Cost", "Count"]] },
  ] })!;
  const { container } = render(<DraftStage model={model} concealed={false} camera={initialLiveStageCamera()} onInspectSheet={() => {}} />);
  expect(container.querySelector("thead tr")?.textContent).toBe("ABC");
  expect(container.querySelector('th[scope="row"]')?.textContent).toBe("1");
});

describe("DraftStage slides presentation", () => {
  const buildModel = () => draftModelFromTask({
    documentType: "pptx",
    statusText: "正在制定视觉规范",
    outlineTheme: {
      background: "#0F172A",
      surface: "#1E293B",
      primary: "#E63946",
      accent: "#F4A261",
      text: "#F8FAFC",
    },
    outline: [
      { slide: 1, title: "Dota 2 7.42a", role: "cover", takeaway: "40 英雄与机制同步微调", state: "generating" },
      { slide: 2, title: "补丁规模", role: "metrics", metrics: [{ label: "英雄改动", value: "40", note: "全面微调" }], state: "queued" },
      { slide: 3, title: "胜率曲线", role: "chart", chartTitle: "热门英雄胜率", chartKind: "line", bullets: ["胜率显著波动"], state: "queued" },
      { slide: 4, title: "四大焦点", sections: [{ heading: "矢量技能", detail: "反弹逻辑修正" }, { heading: "神杖调整", detail: "变体精灵重做" }], state: "queued" },
    ],
  }, {})!;

  it("renders themed layouts, 16:9 rail thumbnails, status bar, and Back to live navigation", () => {
    const model = buildModel();
    const { container } = render(
      <LocaleProvider initialLocale="zh">
        <DraftStage model={model} concealed={false} camera={initialLiveStageCamera()} onInspectSheet={() => {}} />
      </LocaleProvider>,
    );

    const layout = container.querySelector(".dx-draft-slide-layout") as HTMLElement;
    expect(layout.dataset.themed).toBe("dark");
    expect(layout.style.getPropertyValue("--draft-bg")).toBe("#0F172A");
    expect(layout.style.getPropertyValue("--draft-primary")).toBe("#E63946");

    // Starts on slide 1 (cover) with takeaway and no Back to live button yet.
    const slide = container.querySelector(".dx-draft-slide") as HTMLElement;
    expect(slide.dataset.layout).toBe("cover");
    expect(slide.textContent).toContain("Dota 2 7.42a");
    expect(slide.textContent).toContain("40 英雄与机制同步微调");
    expect(container.querySelector('[data-act="draft-back-live"]')).toBeNull();
    expect(container.querySelector(".dx-draft-status-bar")?.textContent).toContain("正在制定视觉规范");

    // Clicking slide 2 switches to metrics layout and surfaces the Back to live button.
    const thumbs = container.querySelectorAll<HTMLButtonElement>("[data-draft-slide]");
    expect(thumbs).toHaveLength(4);
    fireEvent.click(thumbs[1]!);
    expect((container.querySelector(".dx-draft-slide") as HTMLElement).dataset.layout).toBe("metrics");
    expect(container.querySelector(".dx-draft-metric-value")?.textContent).toBe("40");

    const backToLive = container.querySelector<HTMLButtonElement>('[data-act="draft-back-live"]');
    expect(backToLive).not.toBeNull();
    fireEvent.click(backToLive!);
    expect((container.querySelector(".dx-draft-slide") as HTMLElement).dataset.layout).toBe("cover");
    expect(container.querySelector('[data-act="draft-back-live"]')).toBeNull();

    // Keyboard ArrowDown steps forward to metrics, then chart, then sections; Escape returns to live.
    fireEvent.keyDown(layout, { key: "ArrowDown" });
    expect((container.querySelector(".dx-draft-slide") as HTMLElement).dataset.layout).toBe("metrics");
    fireEvent.keyDown(layout, { key: "ArrowDown" });
    expect((container.querySelector(".dx-draft-slide") as HTMLElement).dataset.layout).toBe("chart");
    expect(container.querySelector(".dx-draft-chart-title")?.textContent).toBe("热门英雄胜率");
    fireEvent.keyDown(layout, { key: "ArrowDown" });
    expect((container.querySelector(".dx-draft-slide") as HTMLElement).dataset.layout).toBe("sections");
    expect(container.querySelectorAll(".dx-draft-section-card")).toHaveLength(2);
    fireEvent.keyDown(layout, { key: "Escape" });
    expect((container.querySelector(".dx-draft-slide") as HTMLElement).dataset.layout).toBe("cover");
  });
});
