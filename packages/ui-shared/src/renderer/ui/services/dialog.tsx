import { useT } from "../../i18n";
import { useEffect, useId, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { overlayHost } from "../overlayHost";
import { useModalBehaviour } from "../useModalBehaviour";
import { Button } from "../components/Button";

export interface DialogRequest {
  readonly title: ReactNode;
  readonly content?: ReactNode;
  readonly okText?: string;
  readonly cancelText?: string;
  readonly tone?: "default" | "danger";
  readonly kind?: "confirm" | "info";
  readonly onOk?: () => unknown | Promise<unknown>;
  readonly onCancel?: () => void;
}

let request: DialogRequest | null = null;
const listeners = new Set<(next: DialogRequest | null) => void>();
let fallbackRoot: Root | null = null;
let fallbackContainer: HTMLDivElement | null = null;

function ensureFallbackHost() {
  if (listeners.size > 0 || typeof document === "undefined") return;
  if (!fallbackRoot || !fallbackContainer?.isConnected) {
    fallbackContainer = document.createElement("div");
    fallbackContainer.dataset.uiDialogFallback = "true";
    document.body.appendChild(fallbackContainer);
    fallbackRoot = createRoot(fallbackContainer);
    fallbackRoot.render(<DialogHost />);
  }
}

function emit(next: DialogRequest | null) {
  request = next;
  listeners.forEach((listener) => listener(next));
  if (next) ensureFallbackHost();
}

export const dialog = {
  confirm: (next: DialogRequest) => emit({ ...next, kind: "confirm" }),
  info: (next: DialogRequest) => emit({ ...next, kind: "info" }),
  destroy: () => emit(null),
};

export function DialogHost() {
  const t = useT();
  const [active, setActive] = useState<DialogRequest | null>(() => request);
  const [pending, setPending] = useState<DialogRequest | null>(null);
  const submitting = active !== null && active === pending;
  const titleId = useId();

  useEffect(() => {
    listeners.add(setActive);
    setActive(request);
    return () => {
      listeners.delete(setActive);
    };
  }, []);

  const cancel = () => {
    if (!active || submitting || request !== active) return;
    active.onCancel?.();
    emit(null);
  };

  const { panelRef, onMaskClick } = useModalBehaviour({
    open: active !== null,
    onDismiss: submitting ? undefined : cancel,
    keyboard: true,
  });

  if (!active) return null;

  const confirm = async () => {
    if (submitting || request !== active) return;
    setPending(active);
    try {
      await active.onOk?.();
      if (request === active) emit(null);
    } finally {
      setPending(current => current === active ? null : current);
    }
  };

  return createPortal(
    <div className="od-dialog-mask" role="presentation" onClick={onMaskClick}>
      <section ref={panelRef} aria-modal="true" aria-busy={submitting} aria-labelledby={titleId} className="od-dialog" role="dialog" tabIndex={-1}>
        <header className="od-dialog__header"><h2 id={titleId}>{active.title}</h2></header>
        {active.content ? <div className="od-dialog__content">{active.content}</div> : null}
        <footer className="od-dialog__footer">
          {active.kind !== "info" ? <Button disabled={submitting} onClick={cancel}>{active.cancelText ?? t("ui.text.Cancel")}</Button> : null}
          <Button variant={active.tone === "danger" ? "danger" : "primary"} loading={submitting} onClick={() => void confirm()}>
            {active.okText ?? t("ui.text.OK")}
          </Button>
        </footer>
      </section>
    </div>,
    overlayHost(),
  );
}
