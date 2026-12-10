import { useEffect, useState } from "react";
import { Download, RefreshCw } from "lucide-react";
import { useT } from "@officedex/ui-shared/i18n";
import { useShell } from "../state/ShellContext";
import { optionalUpdateVersion, useShellAppUpdate } from "./UpdateGate";
import type { UseAppUpdateValue } from "../../renderer/useAppUpdate";
import "./updateBanner.css";

const day = 24 * 60 * 60 * 1000;

export function UpdateBanner() {
  const update = useShellAppUpdate();
  const version = optionalUpdateVersion(update);
  if (!update || !version) return null;
  const identity = `${update.status.updateChannel ?? "stable"}:${version}`;
  return <ReleaseBanner key={identity} storageKey={`officedex.update.remind:${identity}`} version={version} update={update} />;
}

function ReleaseBanner({ storageKey, version, update }: {
  storageKey: string; version: string; update: UseAppUpdateValue;
}) {
  const t = useT();
  const { files } = useShell();
  const [until, setUntil] = useState(() => {
    try { return Math.min(Number(localStorage.getItem(storageKey)) || 0, Date.now() + day); }
    catch { return 0; }
  });
  const [hiddenPhase, setHiddenPhase] = useState("");
  const { phase, progress, error, status } = update;
  const ready = phase === "downloaded" || Boolean(status.downloadedPath);
  const busy = phase === "installing" || phase === "downloading";
  const view = busy ? phase : ready ? "ready" : phase === "error" ? "error" : "available";
  useEffect(() => {
    if (until <= Date.now()) return;
    const timer = setTimeout(() => setUntil(0), until - Date.now());
    return () => clearTimeout(timer);
  }, [until]);
  if ((view === "available" && until > Date.now()) || hiddenPhase === view) return null;
  function later() {
    if (view !== "available") { setHiddenPhase(view); return; }
    const next = Date.now() + day;
    setUntil(next);
    try { localStorage.setItem(storageKey, String(next)); } catch { /* Snoozed for this session. */ }
  }
  const timeout = /timed out|timeout|deadline exceeded/i.test(error ?? "");
  const headlineKey = { ready: "dx.settings.updatesReady", downloading: "dx.settings.update.downloading",
    installing: "update.force.restarting", error: timeout ? "update.banner.timeout" : "update.banner.failed",
    available: "update.banner.title" }[view];
  const highlight = update.release?.notes?.split(/\r?\n/).map(line => line.replace(/^[\s#*>-]+/, "").trim()).find(Boolean);
  const percent = progress.bytesTotal > 0 ? Math.min(100, Math.floor(100 * progress.bytesDone / progress.bytesTotal)) : null;
  const installKey = files.some(file => file.dirty) ? "update.banner.saveRestart" : "shell.update.confirmOk";
  const buttonKey = ready ? installKey : view === "error" ? "update.banner.retryDownload" : "dx.settings.update.download";
  return <section className="dx-update-banner" data-update-state={view} aria-label={t("dx.settings.updates")}>
    {ready ? <RefreshCw size={17} aria-hidden="true" /> : <Download size={17} aria-hidden="true" />}
    <div className="dx-update-copy">
      <strong role="status">{t(headlineKey, { version })}</strong>
      {view === "available" && highlight && <span title={highlight}>{highlight}</span>}
      {error && (view === "ready" || (view === "error" && !timeout)) && <span role="alert">{error}</span>}
      {view === "downloading" && <><progress aria-label={t(headlineKey)} max={100} value={percent ?? undefined} />
        {percent !== null && <span>{percent}%</span>}</>}
    </div>
    {!busy && <div className="dx-update-actions">
      <button type="button" className="dx-btn dx-primary" data-act="banner-update" onClick={() => {
        setHiddenPhase("");
        if (ready) void update.install();
        else void update.download();
      }}>{t(buttonKey)}</button>
      <button type="button" className="dx-update-later" data-act="banner-later" onClick={later}>
        {t(view === "available" ? "update.banner.tomorrow" : "dx.settings.update.later")}
      </button>
    </div>}
  </section>;
}
