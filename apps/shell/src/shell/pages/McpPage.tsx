import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, Settings, RotateCw, Zap } from "lucide-react";
import { useT } from "@officedex/ui-shared/i18n";
import type { McpConfig, McpList, McpPort, McpSnapshot, McpTool } from "../../shared/uiPort";
import { Icon } from "../kit/Icon";
import { usePort } from "../port/PortContext";
import { openMenu } from "../kit/layers";
import { Toggle } from "./settings/kit";
import { McpFormView, Policy, blank } from "./mcp/McpFormView";
import { Directory, ImportView, Filters, SearchField } from "./mcp/Discovery";

type View = { kind: "list" | "directory" | "import" } | { kind: "detail"; id: string }
  | { kind: "form"; config: McpConfig; editing?: McpSnapshot };
type ErrorBanner = { message: string; configureServer?: McpSnapshot };
const memory = (s: McpSnapshot) => s.memoryBytes ? `${(s.memoryBytes / 1048576).toFixed(1)} MiB` : "–";
const startup = (s: McpSnapshot) => s.startupMs == null ? "–" : `${s.startupMs} ms`;

export function McpPage() {
  const t = useT();
  const { mcp } = usePort();
  return mcp ? <Workspace port={mcp} /> : <p role="alert">{t("mcp.loadFailed")}</p>;
}

function Workspace({ port }: { port: McpPort }) {
  const t = useT();
  const [view, go] = useState<View>({ kind: "list" });
  const [data, setData] = useState<McpList>();
  const [error, setError] = useState<ErrorBanner | null>(null);
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState("all");
  const [search, setSearch] = useState("");
  const seq = useRef(0);
  const refresh = useCallback(async (sample = true) => {
    const id = ++seq.current;
    try {
      const result = await port.snapshot(sample);
      if (id === seq.current) {
        setData(result);
        setError(old => old?.message === t("mcp.loadFailed") ? null : old);
      }
    } catch { if (id === seq.current) setError({ message: t("mcp.loadFailed") }); }
  }, [port, t]);
  useEffect(() => {
    if (view.kind !== "list" && view.kind !== "detail") return;
    void refresh();
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(view.kind === "detail"); }, 2500);
    return () => { seq.current++; window.clearInterval(timer); };
  }, [refresh, view]);
  function back() { setError(null); go({ kind: "list" }); }
  function edit(s: McpSnapshot) { setError(null); go({ kind: "form", config: s.config, editing: s }); }
  async function change(action: () => Promise<unknown>, message = t("mcp.saveFailed"), configureServer?: McpSnapshot) {
    setBusy(true);
    setError(null);
    try { await action(); await refresh(); }
    catch { setError({ message, configureServer }); }
    finally { setBusy(false); }
  }
  const editButton = (s: McpSnapshot, icon = false) => {
    const label = `${t("mcp.edit")}: ${s.config.name}`;
    return <button type="button" className={icon ? "dx-ib" : "dx-btn"} title={label} aria-label={icon ? label : undefined}
      data-act="mcp-edit" onClick={() => edit(s)}><Settings className="dx-icon" size={16} aria-hidden="true" />{!icon && t("mcp.edit")}</button>;
  };
  const auth = (s: McpSnapshot) => {
    if (s.status === "needs_setup" && s.config.transport === "builtin") {
      return <button type="button" className="dx-btn" data-act="mcp-select-vault" disabled={busy}
        onClick={() => edit(s)}>{t("mcp.selectVault")}</button>;
    }
    if (s.needsAuth && s.config.transport === "http" && s.config.authMode === "oauth") {
      return <button type="button" className="dx-btn" data-act="mcp-auth" disabled={busy}
        onClick={() => void change(() => port.authenticate(s.config.id), t("mcp.authError"), s)}>{t("mcp.auth")}</button>;
    }
    return null;
  };
  const selected = view.kind === "detail" ? data?.servers.find(s => s.config.id === view.id) : undefined;
  const rows = data?.servers.filter(({ config: c, status }) =>
    (filter === "all" || (filter === "attention" ? ["auth_required", "needs_setup", "failed"].includes(status) : status === filter)) &&
    `${c.name} ${c.transport === "http" ? c.url : c.transport === "stdio" ? c.command : c.vaults.map(v => `${v.name} ${v.path}`).join(" ")}`.toLowerCase().includes(search.toLowerCase()));
  const crumbTitle = view.kind === "directory" ? t("mcp.directory")
    : view.kind === "import" ? t("mcp.import")
    : view.kind === "detail" ? (selected?.config.name ?? t("mcp.title"))
    : view.kind === "form" ? (view.editing ? view.config.name : t("mcp.custom"))
    : "";
  const errorBanner = error ? (
    <div className="dx-banner dx-error" role="alert">
      <span className="dx-mcp-grow">{error.message}</span>
      <div className="dx-actions">
        {error.configureServer ? (
          <button type="button" className="dx-btn" data-act="mcp-configure-error"
            onClick={() => edit(error.configureServer!)}>{t("mcp.edit")}</button>
        ) : (
          <button type="button" className="dx-btn" data-act="mcp-retry"
            onClick={() => { setError(null); void refresh(); }}>{t("mcp.retry")}</button>
        )}
      </div>
    </div>
  ) : null;
  return <section className="dx-page-scroll dx-mcp" data-ui-scope="officedex" aria-label={t("mcp.title")}>
    <div className="dx-page-inner" key={view.kind}>
      {view.kind !== "list" && <nav className="dx-skills-breadcrumb" aria-label={t("mcp.title")}>
        <button type="button" data-act="mcp-back" onClick={back}>
          <Icon name="ArrowLeft" />{t("mcp.back")}
        </button>
        <Icon name="ChevronRight" size={14} />
        <span aria-current="page">{crumbTitle}</span>
      </nav>}
      {view.kind === "list" && <>
        <header className="dx-page-header">
          <div className="dx-mcp-grow"><h1>{t("mcp.title")}</h1><p>{t("mcp.subtitle")}</p></div>
          <div className="dx-actions">
            <button type="button" className="dx-btn" data-act="mcp-directory" onClick={() => go({ kind: "directory" })}>{t("mcp.directory")}</button>
            <button type="button" className="dx-btn dx-primary" data-act="mcp-add" disabled={!data} aria-haspopup="menu"
              onClick={e => openMenu(e.currentTarget, [
                { label: t("mcp.custom"), onSelect: () => go({ kind: "form", config: blank() }) },
                { label: t("mcp.import"), onSelect: () => go({ kind: "import" }) },
              ])}>{t("mcp.add")}<ChevronDown size={14} strokeWidth={1.5} aria-hidden="true" /></button>
          </div>
        </header>
        {errorBanner}
        <Filters options={["all", "ready", "attention"]} value={filter} change={setFilter} search={search} query={setSearch} />
        {data && <div className="dx-mcp-band dx-mcp-line"><Zap className="dx-icon" size={16} aria-hidden="true" /><strong>{t("mcp.lazy")}</strong>
          <span className="dx-mcp-grow">{t("mcp.index")} {data.summary.lazyIndexTokens} / {t("mcp.full")} {data.summary.fullSchemaTokens}</span>
          <strong>{t("mcp.saved")} ≈ {data.summary.savedTokens} tokens</strong></div>}
        <div><h2>{t("mcp.heading")} {rows?.length}</h2>
          {!data && !error && <p>{t("mcp.loading")}</p>}
          {rows?.length === 0 && <p>{t("mcp.noResults")}</p>}
          {rows?.map(s => {
            const c = s.config;
            return <div className="dx-mcp-line dx-mcp-row" key={c.id} data-server={c.id} data-status={s.status}>
              <button type="button" data-act="mcp-detail" className="dx-mcp-grow" onClick={() => go({ kind: "detail", id: c.id })}>
                <span className="dx-mcp-title"><strong>{c.name}</strong> {c.transport === "builtin" && <span className="dx-pill">{t("mcp.builtin")}</span>}</span>
                <span className="dx-mcp-meta"><span data-status={s.status}>{t(`mcp.${s.status}`)}</span>
                  {s.status === "ready" && ` · ${startup(s)}${s.memoryBytes ? ` · ${memory(s)}` : ""} · ${s.toolCount} ${t("mcp.tools")} · ${s.fullSchemaTokens} tokens`}
                </span>
              </button>
              <Policy value={c.approvalPolicy} change={approvalPolicy => void change(() => port.save({ ...c, approvalPolicy }))} />
              {auth(s)}{editButton(s, true)}
              <Toggle id={c.id} checked={c.enabled} label={`${c.name}: ${t("mcp.enabled")}`} disabled={busy}
                onChange={enabled => void change(() => port.save({ ...c, enabled }))} />
            </div>;
          })}
        </div>
      </>}
      {selected && <>
        <header className="dx-page-header">
          <div className="dx-mcp-grow"><h1>{selected.config.name}</h1>
            <p><span data-status={selected.status}>{t(`mcp.${selected.status}`)}</span></p></div>
          <div className="dx-actions">
            {auth(selected)}
            {selected.authenticated && <button type="button" className="dx-btn" data-act="mcp-logout"
              onClick={() => void change(() => port.logout(selected.config.id))}>{t("mcp.logout")}</button>}
            <button type="button" className="dx-btn" data-act="mcp-reconnect" disabled={busy || !selected.config.enabled}
              onClick={() => void change(() => port.reconnect(selected.config.id))}><RotateCw size={14} strokeWidth={1.5} aria-hidden="true" />{t("mcp.reconnect")}</button>
            {editButton(selected)}
          </div>
        </header>
        {errorBanner}
        <div className="dx-mcp-metrics">{[["startup", startup(selected)], ["memory", memory(selected)],
          ["tools", `${selected.toolCount} · ${selected.fullSchemaTokens} tokens`], ["policy", t(`mcp.${selected.config.approvalPolicy}`)]]
          .map(([key, value]) => <div key={key}><p>{t(`mcp.${key}`)}</p><strong>{value}</strong></div>)}</div>
        {selected.lastError && <pre className="dx-banner dx-error" role="alert">{selected.lastError}</pre>}
        <Inspector server={selected} port={port} />
      </>}
      {view.kind === "directory" && <Directory configure={config => go({ kind: "form", config })} />}
      {view.kind === "import" && <ImportView port={port} back={back} />}
      {view.kind === "form" && <McpFormView initial={view.config} editing={view.editing} port={port} back={back} />}
    </div>
  </section>;
}

function Inspector({ server, port }: { server: McpSnapshot; port: McpPort }) {
  const t = useT();
  const [tools, setTools] = useState<McpTool[]>([]);
  const [search, setSearch] = useState("");
  const [failed, setFailed] = useState(false);
  const id = server.config.id;
  useEffect(() => {
    let active = true;
    setTools([]);
    setFailed(false);
    if (server.status === "ready") void port.tools(id).then(items => { if (active) setTools(items); })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [port, id, server.status, server.updatedAt]);
  return <div>
    <div className="dx-toolbar"><h2 className="dx-mcp-grow">{t("mcp.discovered")}</h2>
      <SearchField value={search} onChange={setSearch} label={t("mcp.search")} /></div>
    {failed && <div className="dx-banner dx-error" role="alert">{t("mcp.loadFailed")}</div>}
    {tools.filter(item => `${item.name} ${item.description}`.toLowerCase().includes(search.toLowerCase())).map(item =>
      <details key={item.name} className="dx-mcp-row">
        <summary><strong>{item.name}</strong> <span className="dx-pill">{t(item.readOnly ? "mcp.read" : "mcp.action")}</span> {item.estimatedTokens} tokens
          <p>{item.description}</p></summary>
        <pre>{JSON.stringify(item.inputSchema, null, 2)}</pre>
      </details>)}
  </div>;
}
