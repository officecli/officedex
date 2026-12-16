import { Children, isValidElement, useCallback, useId, useMemo, useRef, useState, type ButtonHTMLAttributes, type OptionHTMLAttributes, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { MenuLayer } from "./layers";

export interface WorkspaceSelectProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "value" | "onChange"> {
  value: string;
  onValueChange: (value: string) => void;
  renderLeading?: (value: string) => ReactNode;
}

export function WorkspaceSelect({ children, value, onValueChange, renderLeading, className, disabled, ...props }: WorkspaceSelectProps) {
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const [keyboard, setKeyboard] = useState<boolean | null>(null);
  const dismiss = useCallback((returnFocus = false) => {
    setKeyboard(null);
    if (returnFocus) trigger.current?.focus({ preventScroll: true });
  }, []);
  const options = useMemo(() => Children.toArray(children).flatMap(child => {
    if (!isValidElement<OptionHTMLAttributes<HTMLOptionElement>>(child) || child.type !== "option") return [];
    const label = String(child.props.children ?? "");
    return [{ value: String(child.props.value ?? label), label, disabled: child.props.disabled }];
  }), [children]);
  const anchor = trigger.current;
  const request = useMemo(() => {
    if (!anchor || keyboard === null || disabled) return null;
    return {
      anchor, role: "listbox" as const, side: "below" as const, takeFocus: true, initialKeyboardNav: keyboard,
      label: props["aria-label"] ?? anchor.labels?.[0]?.textContent ?? undefined,
      items: options.map(option => ({
        ...option, checked: value === option.value, leading: renderLeading?.(option.value),
        onSelect: () => { if (option.value !== value) onValueChange(option.value); },
      })),
    };
  }, [anchor, keyboard, disabled, props["aria-label"], value, options, onValueChange, renderLeading]);
  const host = anchor?.closest('dialog,[role="dialog"]') ?? document.getElementById("dx-layers") ?? anchor?.parentElement;
  return <>
    <button {...props} type="button" className={["dx-select-trigger", className].filter(Boolean).join(" ")}
      ref={trigger} role="combobox" value={value} disabled={disabled} aria-haspopup="listbox"
      aria-expanded={!!request} aria-controls={id}
      onClick={event => setKeyboard(current => current === null ? event.detail === 0 : null)}
      onKeyDown={event => {
        if (["ArrowDown", "ArrowUp", "F4"].includes(event.key)) {
          event.preventDefault();
          setKeyboard(true);
        }
      }}>
      {renderLeading?.(value)}
      <span className="dx-ellipsis">{options.find(option => option.value === value)?.label}</span>
    </button>
    {request && host && createPortal(<MenuLayer request={request} id={id} dismiss={dismiss} />, host)}
  </>;
}
