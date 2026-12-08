import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
} from "react";

interface RadioGroupContextValue {
  value?: string | null;
  disabled?: boolean;
  unstyled?: boolean;
  onValueChange?: (value: string) => void;
}

const RadioGroupContext = createContext<RadioGroupContextValue>({});

export interface RadioGroupProps extends Omit<HTMLAttributes<HTMLDivElement>, "defaultValue" | "onChange"> {
  readonly value?: string | null;
  readonly onValueChange?: (value: string) => void;
  readonly ariaLabel?: string;
  readonly disabled?: boolean;
  readonly unstyled?: boolean;
  readonly children?: ReactNode;
}

export interface RadioGroupItemProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "value" | "tabIndex"> {
  readonly value: string;
}

function getRadios(group: HTMLElement) {
  return Array.from(group.querySelectorAll<HTMLButtonElement>('button[role="radio"]'))
    .filter((item) => item.closest('[role="radiogroup"]') === group);
}

function RadioGroupRoot({
  value, onValueChange, ariaLabel, disabled, unstyled, children, className, onKeyDown,
  "aria-label": label = ariaLabel, ...props
}: RadioGroupProps) {
  const root = useRef<HTMLDivElement>(null);

  // Read the rendered order so fragments and wrappers do not change the tab stop.
  useLayoutEffect(() => {
    if (!root.current) return;
    const radios = getRadios(root.current);
    const enabled = radios.filter((item) => !item.matches(":disabled"));
    const entry = enabled.find((item) => item.getAttribute("aria-checked") === "true") ?? enabled[0];
    for (const item of radios) item.tabIndex = item === entry ? 0 : -1;
  });

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    onKeyDown?.(event);
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    if (!step && event.key !== "Home" && event.key !== "End") return;
    const group = event.currentTarget;
    const target = event.target instanceof Element ? event.target.closest('button[role="radio"]') : null;
    const enabled = getRadios(group).filter((item) => !item.matches(":disabled"));
    const index = enabled.findIndex((item) => item === target);
    if (index < 0) return;

    const next = event.key === "Home" ? enabled[0]
      : event.key === "End" ? enabled[enabled.length - 1]
      : step ? enabled[(index + step + enabled.length) % enabled.length]
      : undefined;
    if (!next) return;
    event.preventDefault();
    next.focus();
    next.click();
  }

  return (
    <RadioGroupContext.Provider value={{ value, disabled, unstyled, onValueChange }}>
      <div
        {...props}
        ref={root}
        aria-label={label}
        aria-disabled={disabled || undefined}
        className={[!unstyled && "od-radio-group", className].filter(Boolean).join(" ") || undefined}
        role="radiogroup"
        onKeyDown={navigate}
      >
        {children}
      </div>
    </RadioGroupContext.Provider>
  );
}

function RadioGroupItem({ value, children, disabled, className, onClick, ...props }: RadioGroupItemProps) {
  const group = useContext(RadioGroupContext);
  const checked = group.value === value;
  return (
    <button
      {...props}
      aria-checked={checked}
      className={[!group.unstyled && "od-radio-group__item", className].filter(Boolean).join(" ") || undefined}
      data-selected={checked ? "true" : "false"}
      disabled={disabled || group.disabled}
      role="radio"
      tabIndex={-1}
      type="button"
      onClick={(event) => {
        onClick?.(event);
        if (!event.defaultPrevented && !checked) group.onValueChange?.(value);
      }}
    >
      {children}
    </button>
  );
}

export const RadioGroup = Object.assign(RadioGroupRoot, { Item: RadioGroupItem });
