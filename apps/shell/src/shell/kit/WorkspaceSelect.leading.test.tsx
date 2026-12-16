import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { protocolIcon } from "./ProviderIcons";
import { WorkspaceSelect } from "./WorkspaceSelect";

afterEach(cleanup);

it("decorates the trigger and option children without changing their names or values", () => {
  const change = vi.fn();
  render(<WorkspaceSelect aria-label="Protocol" value="chat" renderLeading={protocolIcon} onValueChange={change}>
    <option value="chat">Chat</option><option value="anthropic">Messages</option>
  </WorkspaceSelect>);
  const trigger = screen.getByRole("combobox", { name: "Protocol" });
  expect(trigger.textContent).toBe("Chat");
  expect(trigger.querySelector('svg[data-brand="openai"]')).toBeTruthy();
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  const messages = screen.getByRole("option", { name: "Messages" });
  expect(messages.querySelector('.dx-menu-leading svg[data-brand="claude"]')).toBeTruthy();
  fireEvent.click(messages);
  expect(change).toHaveBeenCalledWith("anthropic");
  expect(document.activeElement).toBe(trigger);
});
