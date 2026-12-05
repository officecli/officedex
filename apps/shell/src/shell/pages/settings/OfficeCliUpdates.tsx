import { useEffect, useRef, useState } from "react";
import { useT } from "@officedex/ui-shared/i18n";
import type { OfficeCliUpdatePort, OfficeCliUpdateStatus } from "../../../services/hostOfficeCliUpdates";
import { Row } from "./kit";

export function OfficeCliUpdates({ updates }: { updates: OfficeCliUpdatePort }) {
  const t = useT();
  const [status, setStatus] = useState<OfficeCliUpdateStatus>();
  const [request, setRequest] = useState<"check" | "apply" | "cancel">();
  const [failed, setFailed] = useState(false);
  const sequence = useRef(0);
  const busy = status?.supported && (status.phase === "checking" || status.phase === "applying");
  const needsStatus = status === undefined;

  useEffect(() => {
    if (request) return;
    let mounted = true;
    const refresh = () => {
      const id = sequence.current;
      void updates.status().then(result => {
        if (mounted && id === sequence.current) {
          setStatus(result);
          setFailed(false);
        }
      }).catch(() => {
        if (mounted && id === sequence.current) setFailed(true);
      });
    };
    if (needsStatus || busy) refresh();
    const timer = busy ? setInterval(refresh, 1_000) : undefined;
    return () => {
      mounted = false;
      clearInterval(timer);
    };
  }, [busy, needsStatus, request, updates]);

  async function act(action: "check" | "apply" | "cancel") {
    let execute: () => Promise<OfficeCliUpdateStatus>;
    if (action === "apply") {
      const version = status?.supported ? status.latestVersion : undefined;
      if (!version) return;
      execute = () => updates.apply(version);
    } else {
      execute = updates[action];
    }
    const id = ++sequence.current;
    setRequest(action);
    setFailed(false);
    try {
      const result = await execute();
      if (id === sequence.current) setStatus(result);
    } catch {
      if (id === sequence.current) setFailed(true);
    } finally {
      if (id === sequence.current) setRequest(undefined);
    }
  }

  if (status?.supported === false || (!status && !failed)) return null;
  const current = status?.supported ? status : undefined;
  const phase = request === "apply" ? "applying" : request === "check" ? "checking" : failed ? "failed" : current?.phase;
  const detail = phase && phase !== "idle"
    ? t(`dx.settings.officecli.${phase}`, { version: phase === "available" ? current?.latestVersion ?? "" : current?.version ?? "" })
    : "";

  return (
    <Row title={t("dx.settings.officecli.title")} desc={
      <span aria-live="polite">
        {current?.version && t("dx.settings.version", { version: current.version })}
        {current?.version && detail ? " · " : null}
        {detail}
      </span>
    }>
      {request || busy ? (
        <button type="button" className="dx-btn" disabled={request === "cancel"} onClick={() => void act("cancel")}>
          {t(request === "cancel" ? "dx.settings.officecli.cancelling" : "dx.settings.officecli.cancel")}
        </button>
      ) : current?.phase === "available" && current.latestVersion && !failed ? (
        <button type="button" className="dx-btn dx-primary" onClick={() => void act("apply")}>
          {t("dx.settings.officecli.apply")}
        </button>
      ) : (
        <button type="button" className="dx-btn" onClick={() => void act("check")}>
          {t(failed || phase === "failed" ? "dx.settings.update.retry" : "dx.settings.checkUpdates")}
        </button>
      )}
    </Row>
  );
}
