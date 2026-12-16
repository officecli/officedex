import { useEffect, useRef } from "react";
import { useT } from "@officedex/ui-shared/i18n";
import type { FilePort } from "../../shared/uiPort";
import { openModal } from "../kit/layers";
import { useLibraryActions } from "../nav/useLibraryActions";
import { usePort } from "../port/PortContext";
import { attempt } from "../port/reportPortFailure";
import { useShell } from "../state/ShellContext";

export function useDraftRecovery() {
  const t = useT();
  const { files } = usePort();
  const library = useLibraryActions();
  const { reload } = useShell();
  return (drafts: Awaited<ReturnType<FilePort["listDrafts"]>>) =>
    openModal({ title: t("dx.settings.recovery"), render: close => <>
      <p>{t(drafts.length ? "dx.settings.draftsSafe" : "dx.settings.noDrafts")}</p>
      {drafts.map(draft => <div className="dx-recovery-row" key={draft.id}>
        <span className="dx-grow dx-ellipsis" data-tooltip={draft.name}>{draft.name}</span>
        <span className="dx-metadata">{new Date(draft.updatedAt).toLocaleString()}</span>
        <button type="button" className="dx-btn" onClick={() => void attempt(async () => {
          const fileId = await files.restoreDraftCopy(draft.id);
          await reload();
          close();
          await library.openLocalFile(fileId);
        })}>{t("dx.menu.restore")}</button>
      </div>)}
    </> });
}

export function StartupDraftRecovery() {
  const { files } = usePort();
  const show = useDraftRecovery();
  const latest = useRef(show);
  latest.current = show;
  useEffect(() => {
    let active = true;
    void attempt(async () => {
      const drafts = await files.listDrafts();
      if (!active || !drafts.length) return;
      const revision = JSON.stringify(drafts.map(({ id, updatedAt }) => [id, updatedAt]).sort());
      const key = "officedex.recovery.presented";
      if (localStorage.getItem(key) === revision) return;
      latest.current(drafts);
      localStorage.setItem(key, revision);
    });
    return () => { active = false; };
  }, [files]);
  return null;
}
