import { fireEvent } from "@testing-library/react";

export function chooseWorkspaceValue(trigger: HTMLElement, value: string) {
  fireEvent.click(trigger);
  const list = document.getElementById(trigger.getAttribute("aria-controls")!);
  const option = list?.querySelector<HTMLElement>(`[role="option"][data-value="${value}"]`);
  if (!option) throw new Error(`Missing workspace choice: ${value}`);
  fireEvent.click(option);
}
