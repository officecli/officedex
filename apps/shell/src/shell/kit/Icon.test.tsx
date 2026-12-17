import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { FileIcon, Icon } from "./Icon";
import { fileIconSvg, resolveFileFormat } from "./fileIcons";

afterEach(cleanup);

describe("Icon", () => {
  it("omits --dx-icon-size when size is not passed so contextual CSS rules govern", () => {
    const { container } = render(<Icon name="Folder" />);
    const svg = container.querySelector("svg")!;
    expect(svg.getAttribute("width")).toBe("16");
    expect(svg.getAttribute("height")).toBe("16");
    expect(svg.style.getPropertyValue("--dx-icon-size")).toBe("");
  });

  it("writes --dx-icon-size when size is passed explicitly", () => {
    const { container } = render(<Icon name="Folder" size={48} />);
    const svg = container.querySelector("svg")!;
    expect(svg.getAttribute("width")).toBe("48");
    expect(svg.getAttribute("height")).toBe("48");
    expect(svg.style.getPropertyValue("--dx-icon-size")).toBe("48px");
  });

  it("renders a solid left pane for PanelLeftFilled and a hollow outline for PanelLeft", () => {
    const filled = render(<Icon name="PanelLeftFilled" />);
    expect(filled.container.querySelector('path[fill="currentColor"]')).not.toBeNull();
    filled.unmount();

    const hollow = render(<Icon name="PanelLeft" />);
    expect(hollow.container.querySelector('path[fill="currentColor"]')).toBeNull();
  });
});

describe("FileIcon & fileIconSvg (Crisp pure-outline 24×24)", () => {
  const ALL_TYPES = [
    "docx",
    "xlsx",
    "pptx",
    "image",
    "pdf",
    "txt",
    "md",
    "rtf",
    "html",
    "folder",
    "folder-open",
    "audio",
    "video",
    "archive",
    "file",
    "unsupported",
  ] as const;

  it("renders every file and container type on a 24×24 pure-outline grid", () => {
    for (const kind of ALL_TYPES) {
      const svg = fileIconSvg(kind, { size: 20 });
      expect(svg, kind).toContain('viewBox="0 0 24 24"');
      expect(svg, kind).toContain('stroke-width="1.6"');
      expect(svg, kind).toContain('fill="none"');
    }
  });

  it("switches to compact 1.85px stroke weight at <=16px", () => {
    for (const kind of ["docx", "xlsx", "pptx", "image", "pdf"] as const) {
      const compact = fileIconSvg(kind, { size: 16 });
      expect(compact, kind).toContain('stroke-width="1.85"');
    }
  });

  it("uses Crisp theme CSS tokens by default and supports explicit light/dark/mono themes", () => {
    expect(fileIconSvg("docx", { size: 20 })).toContain("var(--dx-file-word, #3469CC)");
    expect(fileIconSvg("xlsx", { size: 20 })).toContain("var(--dx-file-sheet, #288052)");
    expect(fileIconSvg("pptx", { size: 20 })).toContain("var(--dx-file-slides, #C7543A)");
    expect(fileIconSvg("png", { size: 20 })).toContain("var(--dx-file-image, #1F828F)");

    expect(fileIconSvg("image", { size: 20, theme: "light" })).toContain('stroke="#1F828F"');
    expect(fileIconSvg("image", { size: 20, theme: "dark" })).toContain('stroke="#6ACCD8"');
    expect(fileIconSvg("docx", { size: 20, theme: "mono" })).toContain('stroke="#353B43"');
  });

  it("resolves common raster/vector image filenames to the Teal image icon with no AI sparkle", () => {
    for (const sample of ["banner.png", "photo.JPG", "hero.webp", "diagram.svg"]) {
      const format = resolveFileFormat(sample);
      expect(format.ext).toBe("image");
      expect(format.family).toBe("image");
    }

    const { container } = render(<FileIcon ext="png" size={20} />);
    const svg = container.querySelector("svg")!;
    expect(svg.getAttribute("viewBox")).toBe("0 0 24 24");
    expect(svg.querySelectorAll("rect")).toHaveLength(1);
    expect(svg.querySelectorAll("circle")).toHaveLength(1);
    // Only the mountain ridge path — no extra sparkle path.
    expect(svg.querySelectorAll("path")).toHaveLength(1);
  });
});
