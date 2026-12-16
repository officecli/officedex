import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { Icon } from "./Icon";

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
