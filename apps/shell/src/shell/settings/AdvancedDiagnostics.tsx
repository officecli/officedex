import { useT } from "@officedex/ui-shared/i18n";
import { DiagnosticsControl, RuntimeRunsControl } from "./AdvancedControls";
import "./settings.css";

export function AdvancedDiagnostics({ onReport }: { onReport: () => void }) {
  const t = useT();
  return (
    <div className="shell-settings-block">
      <DiagnosticsControl onReport={onReport} />
      <h3 className="shell-settings-subhead">{t("tasks.runtime.title")}</h3>
      <RuntimeRunsControl />
    </div>
  );
}
