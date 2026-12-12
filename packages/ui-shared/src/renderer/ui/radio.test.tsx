import { fireEvent, render, within } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { Radio, RadioGroup } from "./index";

describe("RadioGroup", () => {
  it("moves focus and selection together, skipping disabled options", () => {
    function Example() {
      const [value, setValue] = useState("a");
      return (
        <>
          <span id="mode-label">Mode</span>
          <RadioGroup aria-labelledby="mode-label" value={value} onValueChange={setValue}>
            <RadioGroup.Item value="a">A</RadioGroup.Item>
            <RadioGroup.Item value="b" disabled>B</RadioGroup.Item>
            <RadioGroup.Item value="c">C</RadioGroup.Item>
          </RadioGroup>
        </>
      );
    }
    const view = render(<Example />);
    const group = within(view.container).getByRole("radiogroup", { name: "Mode" });
    const [a, b, c] = within(group).getAllByRole("radio");
    expect(b).toBeDisabled();
    expect([a.tabIndex, b.tabIndex, c.tabIndex]).toEqual([0, -1, -1]);

    a.focus();
    for (const [key, option] of [
      ["ArrowRight", c], ["ArrowDown", a], ["ArrowLeft", c], ["ArrowUp", a], ["End", c], ["Home", a],
    ] as const) {
      fireEvent.keyDown(document.activeElement!, { key });
      expect(option).toHaveFocus();
      expect(option).toHaveAttribute("aria-checked", "true");
      expect([a, b, c].filter((item) => item.tabIndex === 0)).toEqual([option]);
    }
  });

  it("uses the first enabled option when selection is absent or disabled", () => {
    const onChange = vi.fn();
    const group = (value: string | null, disabled = false) => (
      <RadioGroup aria-label="Mode" value={value} onValueChange={onChange} disabled={disabled}>
        <RadioGroup.Item value="a" disabled>A</RadioGroup.Item>
        <RadioGroup.Item value="b">B</RadioGroup.Item>
      </RadioGroup>
    );
    const view = render(group(null));
    const renderedGroup = within(view.container).getByRole("radiogroup", { name: "Mode" });
    const [a, b] = within(renderedGroup).getAllByRole("radio");
    expect(a.tabIndex).toBe(-1);
    expect(b.tabIndex).toBe(0);
    expect(b).toHaveAttribute("aria-checked", "false");

    view.rerender(group("a"));
    expect(a).toHaveAttribute("aria-checked", "true");
    expect(b.tabIndex).toBe(0);
    fireEvent.click(b);
    expect(onChange).toHaveBeenCalledExactlyOnceWith("b");

    view.rerender(group("b", true));
    expect(renderedGroup).toHaveAttribute("aria-disabled", "true");
    expect(b).toBeDisabled();
    expect(b.tabIndex).toBe(-1);
    fireEvent.click(b);
    fireEvent.keyDown(b, { key: "ArrowRight" });
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});

describe("Radio.Group", () => {
  it("keeps its event API, input labels, and disabled state", () => {
    const options = [
      { value: "a", label: "A" },
      { value: "b", label: "B", disabled: true },
      { value: "c", label: "C" },
    ];
    const onChange = vi.fn();
    const group = (disabled = false) => (
      <Radio.Group aria-label="Mode" defaultValue="a" options={options} onChange={onChange} disabled={disabled} />
    );
    const view = render(group());
    const renderedGroup = within(view.container).getByRole("radiogroup", { name: "Mode" });
    const radios = within(renderedGroup);
    expect(radios.getByRole("radio", { name: "A" })).toBeChecked();
    expect(radios.getByRole("radio", { name: "B" })).toBeDisabled();
    fireEvent.click(radios.getByRole("radio", { name: "C" }));
    expect(radios.getByRole("radio", { name: "C" })).toBeChecked();
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ target: { value: "c" } });

    view.rerender(group(true));
    expect(renderedGroup).toHaveAttribute("aria-disabled", "true");
    for (const radio of radios.getAllByRole("radio")) expect(radio).toBeDisabled();
  });
});
