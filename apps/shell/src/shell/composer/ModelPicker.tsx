import { Check, Search, Settings2 } from "lucide-react";
import { useState } from "react";
import { useT, translate } from "@officedex/ui-shared/i18n";
import type { Model } from "../../shared/uiPort";
import { ModelIcon } from "../kit/ProviderIcons";
import { openMenu, openPopover, type MenuItem } from "../kit/layers";

interface Picker {
  models: Model[];
  selected: string;
  choose: (id: string) => void;
  manage?: () => void;
}

export function openModelPicker(anchor: HTMLElement, options: Picker) {
  if (options.models.length <= 8) {
    const items: MenuItem[] = options.models.map(m => ({
      label: m.name, leading: <ModelIcon model={m} />, checked: options.selected === m.id, trailingLabel: m.custom ? m.provider : undefined,
      onSelect: () => { if (options.selected !== m.id) options.choose(m.id); },
    }));
    if (options.manage) items.push("-", { label: translate("dx.provider.manage"), leading: <Settings2 size={15} strokeWidth={1.5} />, onSelect: options.manage });
    openMenu(anchor, items, { side: options.manage ? "above" : "below", heading: translate("dx.composer.model"), className: "dx-model-menu" });
    return;
  }
  openPopover({
    anchor, label: translate("dx.composer.model"), className: "model-pop", align: "end",
    side: options.manage ? "above" : "below",
    render: close => <ModelPicker {...options} close={close} />,
  });
}

function ModelPicker({ models, selected, choose, manage, close }: Picker & { close: () => void }) {
  const t = useT();
  const [query, setQuery] = useState("");
  const items = models.filter(m => `${m.name} ${m.provider}`.toLowerCase().includes(query.trim().toLowerCase()));
  return <div className="dx-model-options" onKeyDown={event => {
    const rows = Array.from(event.currentTarget.querySelectorAll("button"));
    const index = rows.indexOf(event.target as HTMLButtonElement);
    if (event.key === "Enter" && index < 0 && items.length) rows[0]?.click();
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    rows[(index + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length]?.focus();
  }}>
    <label className="dx-provider-search"><Search size={15} strokeWidth={1.5} />
      <input autoFocus type="search" aria-label={t("dx.provider.search")} placeholder={t("dx.provider.search")}
        value={query} onChange={event => setQuery(event.target.value)} /></label>
    <div className="dx-model-choices" role="menu" aria-label={t("dx.composer.model")}>
      {items.map(m => <button type="button" key={m.id} data-act="pick-model" role="menuitemradio"
        aria-checked={selected === m.id} data-tooltip={m.custom ? `${m.name} · ${m.provider}` : m.name}
        onClick={() => { close(); if (m.id !== selected) choose(m.id); }}>
        <ModelIcon model={m} />
        <span className="dx-grow dx-ellipsis">{m.name}</span>
        {m.custom && <small className="dx-ellipsis">{m.provider}</small>}
        <Check size={15} strokeWidth={1.5} visibility={selected === m.id ? "visible" : "hidden"} />
      </button>)}
      {!items.length && <p className="dx-muted">{t("dx.provider.empty")}</p>}
    </div>
    {manage && <button type="button" data-act="manage-providers" onClick={() => { close(); manage(); }}>
      <Settings2 size={15} strokeWidth={1.5} />{t("dx.provider.manage")}</button>}
  </div>;
}
