import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import type { DesktopTask } from "../../../shared/types";
import { fixtureGenerationTask } from "./generationTaskFixtures";
import { GeneratingStage, SlidesGenerating } from "./SlidesGenerating";

afterEach(cleanup);

const task = (status: DesktopTask["status"], documentType: DesktopTask["documentType"] = "pptx"): DesktopTask => ({
  id: "run",
  conversationId: "run",
  documentType,
  topic: "Deck",
  status,
  events: [],
});

/*
 * UX30-05. While the run is stopped at a confirmation the card says "waiting";
 * the canvas beside it used to go on saying "Drafting the outline", moving.
 */
describe("the generating canvas while a run waits", () => {
  it("says the run is waiting and holds still", () => {
    for (const status of ["question", "plan_review"] as const) {
      const view = render(<SlidesGenerating task={task(status)} />);
      const root = view.container.querySelector<HTMLElement>(".shell-gen")!;
      expect(root.dataset.waiting).toBe("true");
      expect(root.dataset.quiet).toBe("true");
      expect(view.container.querySelector("[role=status]")?.textContent).toBe("Waiting for you to confirm");
      view.unmount();
    }
  });

  it("says what it is doing while the run is going", () => {
    const view = render(<SlidesGenerating task={task("running")} />);
    const root = view.container.querySelector<HTMLElement>(".shell-gen")!;
    expect(root.dataset.waiting).toBeUndefined();
    expect(view.container.querySelector("[role=status]")?.textContent).not.toBe("Waiting for you to confirm");
  });

  it("renders dedicated doc and sheet skeletons with type-specific stage kinds", () => {
    const docView = render(<GeneratingStage task={task("running", "docx")} />);
    const docRoot = docView.container.querySelector<HTMLElement>(".shell-gen")!;
    expect(docRoot.dataset.stageKind).toBe("doc");
    expect(docView.container.querySelector(".shell-gen-doc-outline")).not.toBeNull();
    expect(docView.container.querySelector(".shell-gen-doc-paper")).not.toBeNull();
    expect(docView.container.querySelector("[role=status]")?.textContent).toBe("Structuring the document");
    docView.unmount();

    const sheetView = render(<GeneratingStage task={task("running", "xlsx")} />);
    const sheetRoot = sheetView.container.querySelector<HTMLElement>(".shell-gen")!;
    expect(sheetRoot.dataset.stageKind).toBe("sheet");
    expect(sheetView.container.querySelector(".shell-gen-sheet-paper")).not.toBeNull();
    expect(sheetView.container.querySelector(".shell-gen-sheet-tabs")).not.toBeNull();
    expect(sheetView.container.querySelector("[role=status]")?.textContent).toBe("Designing the workbook");
    sheetView.unmount();
  });

  it("shows a single status label with an inline OdMark and keeps the inner attention ring during paper phases", () => {
    for (const documentType of ["pptx", "docx", "xlsx"] as const) {
      const view = render(<GeneratingStage task={task("running", documentType)} />);
      expect(view.container.querySelector(".shell-gen-cursor .label")).toBeNull();
      expect(view.container.querySelector(".shell-gen-rider")).toBeNull();
      const pillMark = view.container.querySelector<HTMLElement>(".shell-gen-pill .od-mark");
      expect(pillMark).not.toBeNull();
      expect(pillMark?.style.getPropertyValue("--mark-size")).toBe("20px");
      const innerAttention = view.container.querySelector<SVGSVGElement>("[data-shell-attention]");
      expect(innerAttention?.style.display).toBe("block");
      view.unmount();
    }
  });

  it("keeps the large gaze-tracking OdMark alongside the search panel during research", () => {
    const view = render(<GeneratingStage task={fixtureGenerationTask("research", "pptx")} />);
    const root = view.container.querySelector<HTMLElement>(".shell-gen")!;
    expect(root.dataset.phase).toBe("research");
    expect(view.container.querySelector(".shell-gen-rider .od-mark")).not.toBeNull();
    expect(view.container.querySelector(".shell-gen-pill .od-mark")).toBeNull();
    expect(view.container.querySelector(".shell-gen-cursor .label")).toBeNull();
    view.unmount();
  });
});
