import { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Ellipsis, Eye, EyeOff, LoaderCircle, Pencil, PlugZap, Plus,
  RefreshCw, Search, Trash2, UserRound, X } from "lucide-react";
import { useT } from "@officedex/ui-shared/i18n";
import type { ModelPort, ProviderProtocol } from "../../../shared/uiPort";
import { Row, Select } from "./kit";
import { ModelIcon, ProviderIcon, protocolIcon, providerBrand } from "../../kit/ProviderIcons";
import { useComposerSettings } from "../../composer/useComposerSettings";
import { openModelPicker } from "../../composer/ModelPicker";
import { openConfirmDialog } from "../../kit/dialogs";
import { beginModalSubmission, openMenu, openModal, type MenuItem } from "../../kit/layers";

type Api = NonNullable<ModelPort["providers"]>;
type Health = Awaited<ReturnType<Api["check"]>>;
type Provider = { id: string; name: string; baseUrl: string; protocol: ProviderProtocol; models: string[] };
type Props = { api: Api; signedIn: boolean; onAccount: () => void; onOpenAccount: () => void };

export function ProviderSettings({ api, signedIn, onAccount, onOpenAccount }: Props) {
  const t = useT();
  const settings = useComposerSettings();
  const providers = useMemo(() => {
    const rows = new Map<string, Provider>();
    for (const model of settings.models) {
      const id = model.providerId;
      if (!id) continue;
      if (!rows.has(id)) rows.set(id, { id, name: model.provider, baseUrl: model.detail ?? "", protocol: model.protocol ?? "chat", models: [] });
      rows.get(id)!.models.push(model.name);
    }
    return [...rows.values()];
  }, [settings.models]);
  const current = settings.models.find(m => m.id === settings.value.selectedModelId);
  function edit(provider?: Provider) {
    if (!signedIn) {
      openConfirmDialog({ title: t("dx.provider.add"), body: <p>{t("dx.settings.modelSignIn")}</p>,
        action: t("dx.settings.signIn"), onConfirm: onOpenAccount });
      return;
    }
    openModal({ title: t(provider ? "dx.provider.edit" : "dx.provider.add"), className: "provider-dialog",
      render: close => <ProviderForm api={api} original={provider} close={close} /> });
  }
  return <>
    <div className="dx-row dx-models-heading">
      <h2 className="dx-grow">{t("dx.settings.section.models")}</h2>
      <button type="button" className="dx-btn dx-primary" data-act="add-model" onClick={() => edit()}>
        <Plus size={15} strokeWidth={1.5} />{t("dx.provider.add")}
      </button>
    </div>
    <Row title={t("dx.provider.default")} className="dx-provider-default">
      <button type="button" className="dx-btn" data-act="default-model" aria-haspopup={settings.models.length > 8 ? "dialog" : "menu"}
        data-tooltip={current?.custom ? `${current.name} · ${current.provider}` : current?.name}
        disabled={!settings.models.length} onClick={e => openModelPicker(e.currentTarget, {
          models: settings.models, selected: settings.value.selectedModelId, choose: settings.selectModel,
        })}>
        {current && <ModelIcon model={current} />}
        <span className="dx-ellipsis dx-grow">{current?.name ?? t(settings.models.length ? "dx.provider.unavailable" : "dx.settings.loading")}</span>
        {current?.custom && <small className="dx-ellipsis">{current.provider}</small>}<ChevronDown size={15} strokeWidth={1.5} />
      </button>
    </Row>
    <div className="dx-provider-list">
      <h3>{t("dx.provider.providers")}</h3>
      {providers.map(p => <ProviderRow key={p.id} provider={p} api={api} onAccount={onAccount}
        edit={() => edit(p)} />)}
    </div>
  </>;
}

function ProviderRow({ provider: p, api, edit, onAccount }: Pick<Props, "api" | "onAccount"> & {
  provider: Provider; edit: () => void;
}) {
  const t = useT();
  const official = p.id === "official";
  const [result, setResult] = useState<Health>();
  const seq = useRef(0);
  function check(force: boolean) {
    const token = ++seq.current;
    if (force) setResult(undefined);
    void api.check(p.id, force).catch(() => ({ ok: false, checkedAt: Date.now() }))
      .then(next => { if (token === seq.current) setResult(next); });
  }
  // Catalog writes can change a credential without changing the provider ID.
  useEffect(() => { check(false); return () => { seq.current++; }; }, [p, api]);
  const unknown = result?.reason === "unsupported" || result?.reason === "proxy";
  const status = t(!result ? "dx.provider.checking" : unknown ? "dx.provider.unknown" : result.ok ? "dx.provider.connected" : "dx.provider.failed");
  const reason = result?.reason === "proxy" ? t("dx.provider.proxy") : result?.status ? `HTTP ${result.status}` :
    result?.reason === "timeout" ? t("dx.provider.timeout") : t("dx.settings.modelTestFailed");
  const hint = result ? `${new Date(result.checkedAt).toLocaleTimeString()} · ${result.ok ? t("dx.settings.modelTestPassed") : reason}` : status;
  function menu(anchor: HTMLElement) {
    const items: MenuItem[] = [];
    if (!official) items.push({ label: t("dx.provider.edit"), leading: <Pencil size={15} strokeWidth={1.5} />, onSelect: edit });
    items.push({ label: t("dx.provider.test"), leading: <PlugZap size={15} strokeWidth={1.5} />, onSelect: () => check(true) });
    if (official) items.push({ label: t("dx.settings.modelAccount"), leading: <UserRound size={15} strokeWidth={1.5} />, onSelect: onAccount });
    else items.push("-", { label: t("dx.settings.modelRemove"), leading: <Trash2 size={15} strokeWidth={1.5} />,
      onSelect: () => openConfirmDialog({
        title: t("dx.provider.remove", { name: p.name }), body: <p>{t("dx.provider.removeBody")}</p>,
        action: t("dx.settings.modelRemove"), danger: true, onConfirm: () => api.remove(p.id),
      }) });
    openMenu(anchor, items);
  }
  return <div className="dx-provider-row" data-id={p.id}>
    <span className="dx-provider-mark">
      <ProviderIcon size={20} brand={official ? "officedex" : providerBrand([p.name, p.baseUrl, ...p.models], p.protocol)} />
    </span>
    <div className="dx-grow">
      <strong className="dx-ellipsis" data-tooltip={official ? p.name : p.baseUrl}>{p.name}</strong>
      <small>{official ? t("dx.provider.builtin") : t(p.models.length === 1 ? "dx.provider.one" : "dx.provider.count", { count: p.models.length })}</small>
    </div>
    <span role="status" data-tooltip={hint} className="dx-provider-health" data-state={!result ? "checking" : unknown ? "unknown" : result.ok ? "ok" : "failed"}>
      {!result && <LoaderCircle size={14} strokeWidth={1.5} />}{status}
    </span>
    <button type="button" className="dx-ib" data-act="provider-menu" aria-haspopup="menu"
      aria-label={t("dx.provider.actions", { name: p.name })} data-tooltip={t("dx.provider.actions", { name: p.name })}
      onClick={e => menu(e.currentTarget)}><Ellipsis size={16} strokeWidth={1.5} /></button>
  </div>;
}

function ProviderForm({ api, original, close }: { api: Api; original?: Provider; close: () => void }) {
  const t = useT();
  const [name, setName] = useState(original?.name ?? "");
  const [protocol, setProtocol] = useState<ProviderProtocol>(original?.protocol ?? "chat");
  const [url, setUrl] = useState(original?.baseUrl ?? "");
  const [key, setKey] = useState("");
  const [visible, show] = useState(false);
  const [available, setAvailable] = useState<string[]>([]);
  const [manual, setManual] = useState<string[]>([]);
  const [enabled, setEnabled] = useState(new Set(original?.models));
  const [query, search] = useState("");
  const [custom, setCustom] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const request = useRef<AbortController | null>(null);
  const baseUrl = url.trim().replace(/\/+$/, "");
  const same = baseUrl === original?.baseUrl;
  const validUrl = /^https?:\/\/\S+$/i.test(baseUrl);
  const canFetch = validUrl && Boolean(same || key.trim());
  const [submitted, setSubmitted] = useState(false);
  const invalid = !name.trim() ? "name" : !validUrl ? "url" : !canFetch ? "key" : !enabled.size ? "models" : null;
  const validation = submitted && invalid ? {
    name: t("dx.provider.nameRequired"),
    url: t(baseUrl ? "dx.settings.modelUrlInvalid" : "dx.settings.modelUrlRequired"),
    key: t("dx.settings.modelKeyRequired"),
    models: t("dx.provider.modelsRequired"),
  }[invalid] : "";
  const ids = [...new Set([...manual, ...available, ...(same ? original?.models ?? [] : [])])];
  const matches = ids.filter(id => id.toLowerCase().includes(query.trim().toLowerCase()));
  const all = matches.length > 0 && matches.every(id => enabled.has(id));
  const toggle = (items: string[], include: boolean) => setEnabled(before => {
    const next = new Set(before);
    for (const id of items) { if (include) next.add(id); else next.delete(id); }
    return next;
  });
  function invalidate() {
    request.current?.abort();
    setPending(false);
    setMessage("");
  }
  async function discover(selectedProtocol = protocol) {
    if (!canFetch) return;
    invalidate();
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    try {
      const found = await api.discover({ id: original?.id, baseUrl, protocol: selectedProtocol, apiKey: key.trim() }, controller.signal);
      if (!controller.signal.aborted) setAvailable([...new Set([...found, ...enabled])]);
    } catch {
      if (!controller.signal.aborted) setMessage(t("dx.provider.fetchFailed"));
    } finally {
      if (!controller.signal.aborted) setPending(false);
    }
  }
  useEffect(() => {
    if (original) void discover();
    return () => request.current?.abort();
  }, []);
  function insert() {
    const id = custom?.trim();
    if (!id) return;
    setManual(prev => [id, ...prev]); toggle([id], true); search(""); setCustom(null);
  }
  async function save(form: HTMLFormElement) {
    if (busy || pending) return;
    setSubmitted(true);
    if (invalid) {
      const target = { name: "[name=providerName]", url: "[name=endpoint]", key: "[name=key]", models: "[data-act=manual-model]" };
      form.querySelector<HTMLElement>(target[invalid])?.focus();
      return;
    }
    const finish = beginModalSubmission();
    if (!finish) return;
    setBusy(true);
    try {
      await api.save({ id: original?.id, name: name.trim(), baseUrl, protocol, apiKey: key.trim(), models: [...enabled] });
      finish(true);
    } catch {
      setMessage(t("dx.provider.saveFailed")); setBusy(false); finish(false);
    }
  }
  return <form className="dx-provider-form" data-form="model" noValidate onSubmit={event => {
    event.preventDefault(); if (custom !== null) insert(); else void save(event.currentTarget);
  }}>
    <div className="dx-provider-identity">
      <label className="dx-form-field"><span>{t("dx.provider.name")}</span>
        <input name="providerName" required aria-invalid={submitted && invalid === "name"} autoFocus value={name} maxLength={128} onChange={e => setName(e.target.value)} /></label>
      <div className="dx-form-field">
        <label htmlFor="dx-provider-protocol">{t("dx.provider.protocol")}</label>
        <Select id="dx-provider-protocol" data-act="provider-protocol" aria-label={t("dx.provider.protocol")} renderLeading={protocolIcon}
          value={protocol} disabled={busy} onValueChange={value => {
            if (value !== "chat" && value !== "responses" && value !== "anthropic") return;
            invalidate(); setProtocol(value); setAvailable([...enabled]); search("");
            if (canFetch) void discover(value);
          }}>
          <option value="chat">OpenAI Chat Completions</option>
          <option value="responses">OpenAI Responses</option>
          <option value="anthropic">Anthropic Messages</option>
        </Select>
      </div>
    </div>
    <label className="dx-form-field"><span>{t("dx.settings.modelUrl")}</span>
      <input name="endpoint" type="url" required aria-invalid={submitted && invalid === "url"} value={url} placeholder="https://api.example.com/v1" spellCheck={false}
        onChange={e => {
          invalidate(); setUrl(e.target.value); setKey(""); setAvailable([]); show(false);
          setManual([]); setEnabled(new Set(e.target.value.trim().replace(/\/+$/, "") === original?.baseUrl ? original.models : []));
        }}
        onBlur={() => { if (same && !key) void discover(); }} /></label>
    <div className="dx-form-field">
      <label htmlFor="dx-provider-key">{t("dx.settings.modelKey")}</label>
      <div className="dx-provider-key">
        <input id="dx-provider-key" name="key" required={!same} aria-invalid={submitted && invalid === "key"} autoComplete="new-password" spellCheck={false}
          type={visible ? "text" : "password"} value={key} placeholder={same ? t("dx.settings.modelKeyKept") : undefined}
          onChange={e => { invalidate(); setKey(e.target.value); }} onBlur={e => {
            if (e.relatedTarget !== e.currentTarget.form?.querySelector('[data-act="refresh-models"]') && key.trim()) void discover();
          }} />
        <button className="dx-ib" type="button" data-act="show-key" aria-pressed={visible} aria-label={t("dx.settings.modelShowKey")}
          data-tooltip={t("dx.settings.modelShowKey")} onClick={() => show(!visible)}>{visible ? <EyeOff size={16} strokeWidth={1.5} /> : <Eye size={16} strokeWidth={1.5} />}</button>
      </div>
    </div>
    <div className="dx-row">
      <span className="dx-field-label">{t("dx.settings.section.models")}</span>
      <small className="dx-grow" role="status">{pending ? t("dx.provider.fetching") : t("dx.provider.selected", { count: enabled.size })}</small>
      <button className="dx-ib" type="button" data-act="refresh-models" aria-label={t("dx.provider.refresh")}
        data-tooltip={t("dx.provider.refresh")} disabled={!canFetch || pending} onClick={() => void discover()}><RefreshCw size={15} strokeWidth={1.5} /></button>
    </div>
    <div className="dx-provider-catalog">
      <label className="dx-provider-search"><Search size={15} strokeWidth={1.5} /><input type="search" value={query}
        aria-label={t("dx.provider.search")} placeholder={t("dx.provider.search")} onChange={e => search(e.target.value)} /></label>
      <div className="dx-provider-items">
        {matches.length ? <label><input type="checkbox" checked={all}
          ref={input => { if (input) input.indeterminate = !all && matches.some(id => enabled.has(id)); }}
          onChange={() => toggle(matches, !all)} />{t("dx.provider.all")} ({matches.length})</label>
          : <small>{t(pending ? "dx.provider.fetching" : "dx.provider.empty")}</small>}
        {matches.map(id => <label key={id}><input type="checkbox" checked={enabled.has(id)}
          onChange={e => toggle([id], e.target.checked)} />{id}</label>)}
      </div>
    </div>
    {custom === null ? <button type="button" className="dx-provider-manual" data-act="manual-model"
      onClick={() => setCustom("")}><Plus size={14} strokeWidth={1.5} />{t("dx.provider.manual")}</button> :
      <div className="dx-row">
        <input autoFocus className="dx-grow" value={custom} maxLength={256} onChange={e => setCustom(e.target.value)}
          onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); insert(); } }}
          aria-label={t("dx.settings.modelId")} placeholder={t("dx.settings.modelId")} />
        <button type="button" className="dx-ib" data-act="insert-model" aria-label={t("dx.settings.addModel")} disabled={!custom.trim()}
          onClick={insert}><Check size={16} strokeWidth={1.5} /></button>
        <button type="button" className="dx-ib" data-act="cancel-insert" aria-label={t("dx.action.cancel")}
          onClick={() => setCustom(null)}><X size={16} strokeWidth={1.5} /></button>
      </div>}
    {(validation || message) && <p role="alert" className="dx-error">{validation || message}</p>}
    <div className="dx-form-actions">
      <button type="button" className="dx-btn" data-act="modal-close" onClick={close} disabled={busy}>{t("dx.action.cancel")}</button>
      <button type="submit" className="dx-btn dx-primary" disabled={busy || pending || custom !== null}>{t("dx.settings.modelSave")}</button>
    </div>
  </form>;
}
