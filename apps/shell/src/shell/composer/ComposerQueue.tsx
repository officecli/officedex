import { ArrowDown, ArrowRight, ArrowUp, Pencil, X } from "lucide-react";
import { useRef, useState } from "react";
import { useT } from "@officedex/ui-shared/i18n";
import type { AgentTask } from "../../shared/uiPort";
import { isImeKeyEvent } from "./MentionMenu";

export interface QueueControls {
  change(id: string, command: { text: string; operationId: string } |
    { beforeId: string | null; operationId: string } | { send: true; turnId?: string }): Promise<boolean>;
  remove(id: string): Promise<boolean>;
}

export function ComposerQueue({ task, controls, running }: { task: AgentTask; controls: QueueControls; running: boolean }) {
  const t = useT();
  const items = task.queued ?? [];
  const active = running || task.status === "awaiting-review";
  const [edit, setEdit] = useState<{ id: string; text: string }>();
  const [pending, setPending] = useState(false);
  const operating = useRef(false);
  const composing = useRef(false);
  const operation = useRef<{ key: string; id: string } | undefined>(undefined);
  if (!items.length) return null;
  const act = async (action: () => Promise<boolean>) => {
    if (operating.current) return false;
    operating.current = true;
    setPending(true);
    try { return await action(); }
    finally { operating.current = false; setPending(false); }
  };
  const update = (id: string, change: { text: string } | { beforeId: string | null }) => act(async () => {
    const key = JSON.stringify([id, change]);
    if (operation.current?.key !== key) operation.current = { key, id: crypto.randomUUID() };
    const success = await controls.change(id, { ...change, operationId: operation.current.id });
    if (success) operation.current = undefined;
    return success;
  });
  return (
    <ol className="dx-compose-queue" aria-label={t("shell.cx.queued")}>
      {items.map((item, index) => {
        const canSend = !active || (task.acceptsSteering && item.canSteer);
        const editing = edit?.id === item.id ? edit : undefined;
        const save = async () => {
          if (editing?.text.trim() && await update(item.id, { text: editing.text.trim() })) setEdit(undefined);
        };
        return <li key={item.id}>
          {editing ? (
            <form className="dx-compose-queue-edit" onSubmit={event => { event.preventDefault(); if (!composing.current) void save(); }}>
              <textarea
                rows={2} autoFocus value={editing.text} aria-label={t("shell.cx.editQueued")} disabled={pending}
                onCompositionStart={() => { composing.current = true; }}
                onCompositionEnd={() => { composing.current = false; }}
                onChange={event => setEdit({ ...editing, text: event.target.value })}
                onKeyDown={event => {
                  if (composing.current || isImeKeyEvent(event.nativeEvent)) return;
                  if (event.key === "Escape" && !pending) setEdit(undefined);
                  if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void save(); }
                }}
              />
              <div>
                <button type="button" disabled={pending} onClick={() => setEdit(undefined)}>{t("dx.action.cancel")}</button>
                <button type="submit" disabled={pending || !editing.text.trim()}>{t("shell.cx.saveQueued")}</button>
              </div>
            </form>
          ) : <>
            <span title={item.text}>{item.text}</span>
            <div className="dx-compose-queue-actions">
              <button type="button" data-act="queue-edit" title={t("shell.cx.editQueued")} aria-label={t("shell.cx.editQueued")}
                disabled={pending} onClick={() => { composing.current = false; setEdit({ id: item.id, text: item.text }); }}><Pencil size={14} strokeWidth={1.5} /></button>
              <button type="button" data-act="queue-up" title={t("shell.cx.moveUp")} aria-label={t("shell.cx.moveUp")}
                disabled={pending || index === 0} onClick={() => void update(item.id, { beforeId: items[index - 1].id })}><ArrowUp size={14} strokeWidth={1.5} /></button>
              <button type="button" data-act="queue-down" title={t("shell.cx.moveDown")} aria-label={t("shell.cx.moveDown")}
                disabled={pending || index === items.length - 1} onClick={() => void update(item.id, { beforeId: items[index + 2]?.id ?? null })}><ArrowDown size={14} strokeWidth={1.5} /></button>
              <button type="button" data-act="queue-send-now" title={t(canSend ? "shell.cx.sendNow" : "shell.cx.queueOnly")}
                aria-label={t("shell.cx.sendNow")} disabled={pending || !canSend}
                onClick={() => void act(() => controls.change(item.id, { send: true, ...(active && { turnId: task.id }) }))}><ArrowRight size={14} strokeWidth={1.5} /></button>
              <button type="button" data-act="queue-remove" title={t("dx.menu.remove")} aria-label={t("dx.menu.remove")}
                disabled={pending} onClick={() => void act(() => controls.remove(item.id))}><X size={14} strokeWidth={1.5} /></button>
            </div>
          </>}
        </li>;
      })}
    </ol>
  );
}
