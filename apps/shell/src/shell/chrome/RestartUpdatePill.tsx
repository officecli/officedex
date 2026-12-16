import { useEffect, useRef } from "react";
import { ArrowRight } from "lucide-react";

import { useT } from "@officedex/ui-shared/i18n";
import { toast } from "@officedex/ui-shared/ui";
import { useAgent } from "../agent/AgentContext";
import { isRunning, runStateOf } from "../chat/runState";
import { closeModal, openModal } from "../kit/layers";
import { useShell } from "../state/ShellContext";
import { optionalUpdateVersion, useShellAppUpdate } from "./UpdateGate";
import "./restartUpdatePill.css";

/**
 * Quiet titlebar pill shown only after an optional update has been silently
 * downloaded and verified in the background.
 *
 * Clicking saves open documents (via `desktop:prepare-update`) and restarts
 * immediately. When a live streaming stage or Agent run is active, a confirm
 * modal warns before interrupting generation.
 */
export function RestartUpdatePill() {
  const t = useT();
  const update = useShellAppUpdate();
  const { chats } = useShell();
  const agent = useAgent();
  const installRequestedRef = useRef(false);

  const version = optionalUpdateVersion(update);
  const installing = update?.phase === "installing";
  const ready = Boolean(update && (update.phase === "downloaded" || update.status.downloadedPath));

  useEffect(() => {
    if (!installRequestedRef.current || !update) return;
    if (update.phase === "error" && update.error) {
      installRequestedRef.current = false;
      toast.error({ key: "shell-update-install-error", content: update.error, duration: 5000 });
    }
  }, [update?.phase, update?.error]);

  if (!update || !version || (!ready && !installing)) return null;

  const hasRunningTask = chats.some((chat) => chat.running) || isRunning(runStateOf(agent.task));

  const startInstall = () => {
    installRequestedRef.current = true;
    void update.install();
  };

  const onClick = () => {
    if (installing) return;
    if (!hasRunningTask) {
      startInstall();
      return;
    }
    openModal({
      title: t("shell.update.busyTitle"),
      render: () => (
        <>
          <p>{t("shell.update.busyBody")}</p>
          <div className="dx-form-actions">
            <button
              type="button"
              className="dx-btn"
              data-act="update-restart-anyway"
              onClick={() => {
                closeModal();
                startInstall();
              }}
            >
              {t("shell.update.restartAnyway")}
            </button>
            <button
              type="button"
              className="dx-btn dx-primary"
              data-act="modal-close"
              data-initial-focus
              onClick={closeModal}
            >
              {t("shell.update.waitUntilDone")}
            </button>
          </div>
        </>
      ),
    });
  };

  const tooltip = t("shell.update.ready", { version });

  return (
    <button
      type="button"
      className="dx-restart-update"
      data-act="restart-to-update"
      data-update-state={installing ? "installing" : "ready"}
      disabled={installing}
      aria-busy={installing || undefined}
      title={tooltip}
      data-tooltip={tooltip}
      onClick={onClick}
    >
      <span>{installing ? t("update.force.restarting") : t("shell.update.restartPill")}</span>
      {!installing && <ArrowRight size={13} strokeWidth={1.5} aria-hidden="true" />}
    </button>
  );
}
