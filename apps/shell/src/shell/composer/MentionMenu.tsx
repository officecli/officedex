import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useT } from "@officedex/ui-shared/i18n";
import { FileIcon, extensionOf } from "../kit/Icon";
import type { FileMeta, Folder, Mention } from "../../shared/uiPort";

export interface MentionOption {
  id: string;
  kind: "upload-files" | "upload-folder" | "folder" | "file";
  label: string;
  mention?: Mention;
  file?: FileMeta;
}

/** How many files the list offers at once (prototype: `slice(0, 8)`). */
const LIMIT = 8;

/**
 * Files whose name contains what was typed after `@`, most recently updated
 * first. Mentions and the explicit "Task context" dialog produce the same
 * thing — a file reference on the message — so they offer the same files.
 */
export function buildMentionOptions(_folders: Folder[], files: FileMeta[], query: string): MentionOption[] {
  const needle = query.trim().toLowerCase();
  return [...files]
    .filter((file) => file.name.toLowerCase().includes(needle))
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .slice(0, LIMIT)
    .map((file) => ({
      id: `file:${file.id}`,
      kind: "file" as const,
      label: file.name,
      file,
      mention: { kind: "file" as const, id: file.id, label: file.name },
    }));
}

/** True while the key press belongs to an IME (candidate selection/confirm). */
export function isImeKeyEvent(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}

export interface MentionMenuProps {
  open: boolean;
  query: string;
  folders: Folder[];
  files: FileMeta[];
  onPick: (option: MentionOption) => void;
  onClose: () => void;
  /** The textarea the menu is attached to. */
  inputId: string;
}

/**
 * The `@` list.
 *
 * Keeps focus in the textarea while ArrowUp/ArrowDown highlight candidates,
 * Enter/Tab confirms the active option, and Escape closes the list.
 */
export function MentionMenu({ open, query, folders, files, onPick, onClose, inputId }: MentionMenuProps) {
  const t = useT();
  const options = useMemo(() => buildMentionOptions(folders, files, query), [folders, files, query]);
  const panel = useRef<HTMLDivElement>(null);
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    setActiveIndex(0);
  }, [open, query]);

  useLayoutEffect(() => {
    if (!open) return;
    const element = panel.current;
    const input = document.getElementById(inputId);
    if (!element || !input) return;
    const rect = input.getBoundingClientRect();
    element.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - element.offsetWidth - 8))}px`;
    element.style.top = `${Math.max(8, rect.top - element.offsetHeight - 12)}px`;
  }, [open, inputId, options.length, query]);

  useEffect(() => {
    if (!open) return;
    const input = document.getElementById(inputId);
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeKeyEvent(event)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        onClose();
        input?.focus();
        return;
      }
      if (event.target !== input && !panel.current?.contains(event.target as Node)) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        if (options.length === 0) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        setActiveIndex((current) => (current + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        if (options.length === 0) {
          if (event.key === "Enter") {
            event.preventDefault();
            event.stopImmediatePropagation();
          }
          return;
        }
        event.preventDefault();
        event.stopImmediatePropagation();
        const picked = options[Math.min(activeIndex, options.length - 1)];
        if (picked) onPick(picked);
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (panel.current?.contains(target) || input?.contains(target)) return;
      onClose();
    };
    // Capture: the composer's own Enter handler must not send the message.
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [open, inputId, onClose, onPick, options, activeIndex]);

  if (!open || typeof document === "undefined") return null;
  const host = document.getElementById("dx-layers");
  if (!host) return null;

  return createPortal(
    <div
      ref={panel}
      className="dx-menu dx-mention-menu"
      role="listbox"
      aria-label={t("dx.composer.mentionAria")}
    >
      {options.length > 0 ? (
        options.map((option, index) => (
          <button
            key={option.id}
            type="button"
            role="option"
            className={index === activeIndex ? "dx-option-active" : undefined}
            aria-selected={index === activeIndex}
            data-act="mention-file"
            data-id={option.file?.id}
            onMouseEnter={() => setActiveIndex(index)}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onPick(option)}
          >
            {option.file ? <FileIcon ext={extensionOf(option.file)} /> : null}
            <span className="dx-ellipsis">{option.label}</span>
          </button>
        ))
      ) : (
        <p>{t("dx.composer.mentionEmpty")}</p>
      )}
    </div>,
    host,
  );
}
