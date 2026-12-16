import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, ChevronDown, Settings, RotateCw, Zap } from "lucide-react";
import { useT } from "@officedex/ui-shared/i18n";
import type { McpConfig, McpList, McpPort, McpSnapshot, McpTool } from "../../shared/uiPort";
import { usePort } from "../port/PortContext";
import { openMenu } from "../kit/layers";
import { Toggle } from "./settings/kit";
import { McpFormView, Policy, blank } from "./mcp/McpFormView";
import { Directory, ImportView, Filters } from "./mcp/Discovery";

type View = { kind: "list" | "directory" | "import" } | { kind: "detail"; id: string }
  | { kind: "form"; config: McpConfig; editing?: McpSnapshot };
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
  const [error, setError] = useState("");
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
        setError(old => old === t("mcp.loadFailed") ? "" : old);
      }
    } catch { if (id === seq.current) setError(t("mcp.loadFailed")); }
  }, [port, t]);
  useEffect(() => {
    if (view.kind !== "list" && view.kind !== "detail") return;
    void refresh();
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(view.kind === "detail"); }, 2500);
    return () => { seq.current++; window.clearInterval(timer); };
  }, [refresh, view]);
  function back() { setError(""); go({ kind: "list" }); }
  function edit(s: McpSnapshot) { setError(""); go({ kind: "form", config: s.config, editing: s }); }
  async function change(action: () => Promise<unknown>, message = t("mcp.saveFailed")) {
    setBusy(true);
    setError("");
    try { await action(); await refresh(); }
    catch { setError(message); }
    finally { setBusy(false); }
  }
  const editButton = (s: McpSnapshot, icon = false) => {
    const label = `${t("mcp.edit")}: ${s.config.name}`;
    return <button type="button" className="dx-btn" title={label} aria-label={icon ? label : undefined}
      data-act="mcp-edit" onClick={() => edit(s)}><Settings size={16} />{!icon && t("mcp.edit")}</button>;
  };
  const auth = (s: McpSnapshot) => s.needsAuth && (s.config.transport === "builtin" ||
    (s.config.transport === "http" && s.config.authMode === "oauth")) ?
    <button type="button" className="dx-btn" data-act="mcp-auth" disabled={busy}
      onClick={() => void change(() => port.authenticate(s.config.id), t("mcp.authError"))}>{t("mcp.auth")}</button> : null;
  const selected = view.kind === "detail" ? data?.servers.find(s => s.config.id === view.id) : undefined;
  const rows = data?.servers.filter(({ config: c, status }) =>
    (filter === "all" || (filter === "attention" ? ["auth_required", "failed"].includes(status) : status === filter)) &&
    `${c.name} ${c.transport === "http" ? c.url : c.transport === "stdio" ? c.command : ""}`.toLowerCase().includes(search.toLowerCase()));
  return <section className="dx-page-scroll dx-mcp" data-ui-scope="officedex" aria-label={t("mcp.title")}>
    <div className="dx-page-inner" key={view.kind}>
      {view.kind !== "list" && <button type="button" data-act="mcp-back" className="dx-btn" onClick={back}>
        <ArrowLeft size={15} />{t("mcp.back")}</button>}
      {error && <div role="alert">{error} <button type="button" className="dx-btn" data-act="mcp-retry"
        onClick={() => { setError(""); void refresh(); }}>{t("mcp.retry")}</button></div>}
      {view.kind === "list" && <>
        <header className="dx-mcp-line">
          <div className="dx-mcp-grow"><h1>{t("mcp.title")}</h1><p>{t("mcp.subtitle")}</p></div>
          <button type="button" className="dx-btn" data-act="mcp-directory" onClick={() => go({ kind: "directory" })}>{t("mcp.directory")}</button>
          <button type="button" className="dx-btn dx-primary" data-act="mcp-add" disabled={!data} aria-haspopup="menu"
            onClick={e => openMenu(e.currentTarget, [
              { label: t("mcp.custom"), onSelect: () => go({ kind: "form", config: blank() }) },
              { label: t("mcp.import"), onSelect: () => go({ kind: "import" }) },
            ])}>{t("mcp.add")}<ChevronDown size={14} /></button>
        </header>
        <Filters options={["all", "ready", "attention"]} value={filter} change={setFilter} search={search} query={setSearch} />
        {data && <div className="dx-mcp-band dx-mcp-line"><Zap size={16} /><strong>{t("mcp.lazy")}</strong>
          <span className="dx-mcp-grow">{t("mcp.index")} {data.summary.lazyIndexTokens} / {t("mcp.full")} {data.summary.fullSchemaTokens}</span>
          <strong>{t("mcp.saved")} ≈ {data.summary.savedTokens} tokens</strong></div>}
        <div><h2>{t("mcp.heading")} {rows?.length}</h2>
          {!data && !error && <p>{t("mcp.loading")}</p>}
          {rows?.length === 0 && <p>{t("mcp.noResults")}</p>}
          {rows?.map(s => {
            const c = s.config;
            return <div className="dx-mcp-line dx-mcp-row" key={c.id} data-server={c.id} data-status={s.status}>
              <button type="button" data-act="mcp-detail" className="dx-mcp-grow" onClick={() => go({ kind: "detail", id: c.id })}>
                <strong>{c.name}</strong> {c.transport === "builtin" && <small>{t("mcp.builtin")}</small>}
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
        <header className="dx-mcp-line"><div className="dx-mcp-grow"><h1>{selected.config.name}</h1>
          <span data-status={selected.status}>{t(`mcp.${selected.status}`)}</span></div>
          {auth(selected)}
          {selected.authenticated && <button type="button" className="dx-btn" data-act="mcp-logout"
            onClick={() => void change(() => port.logout(selected.config.id))}>{t("mcp.logout")}</button>}
          <button type="button" className="dx-btn" data-act="mcp-reconnect" disabled={busy || !selected.config.enabled}
            onClick={() => void change(() => port.reconnect(selected.config.id))}><RotateCw size={14} />{t("mcp.reconnect")}</button>
          {editButton(selected)}
        </header>
        <div className="dx-mcp-metrics">{[["startup", startup(selected)], ["memory", memory(selected)],
          ["tools", `${selected.toolCount} · ${selected.fullSchemaTokens} tokens`], ["policy", t(`mcp.${selected.config.approvalPolicy}`)]]
          .map(([key, value]) => <div key={key}><p>{t(`mcp.${key}`)}</p><strong>{value}</strong></div>)}</div>
        {selected.lastError && <pre role="alert">{selected.lastError}</pre>}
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
    <div className="dx-mcp-line"><h2 className="dx-mcp-grow">{t("mcp.discovered")}</h2>
      <input type="search" aria-label={t("mcp.search")} placeholder={t("mcp.search")} value={search} onChange={e => setSearch(e.target.value)} /></div>
    {failed && <p role="alert">{t("mcp.loadFailed")}</p>}
    {tools.filter(item => `${item.name} ${item.description}`.toLowerCase().includes(search.toLowerCase())).map(item =>
      <details key={item.name} className="dx-mcp-row">
        <summary><strong>{item.name}</strong> <small>{t(item.readOnly ? "mcp.read" : "mcp.action")}</small> {item.estimatedTokens} tokens
          <p>{item.description}</p></summary>
        <pre>{JSON.stringify(item.inputSchema, null, 2)}</pre>
      </details>)}
  </div>;
}
