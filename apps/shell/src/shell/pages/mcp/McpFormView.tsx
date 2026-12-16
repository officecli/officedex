import { useState, type FormEvent } from "react";
import { Plus, X } from "lucide-react";
import { useT } from "@officedex/ui-shared/i18n";
import type { McpConfig, McpPolicy, McpPort, McpSnapshot } from "../../../shared/uiPort";
import { openConfirmDialog } from "../../kit/dialogs";
import { Select, Toggle } from "../settings/kit";

export function blank(): McpConfig {
  return { id: crypto.randomUUID(), name: "", enabled: true, approvalPolicy: "follow", transport: "stdio",
    command: "", args: [], envKeys: [], envPassthrough: [] };
}

export function Policy({ value, change }: { value: McpPolicy; change: (value: McpPolicy) => void }) {
  const t = useT();
  return <Select aria-label={t("mcp.policy")} value={value} onValueChange={v => change(v as McpPolicy)}>
    {["follow", "ask", "auto"].map(key => <option key={key} value={key}>{t(`mcp.${key}`)}</option>)}
  </Select>;
}

type Pair = { key: string; value: string; existing?: boolean };
const pairs = (keys: string[]) => keys.map(key => ({ key, value: "", existing: true }));
function updates(old: string[], rows: Pair[]) {
  const result: Record<string, string | null> = Object.create(null);
  for (const key of old) if (!rows.some(r => r.key === key)) result[key] = null;
  for (const row of rows) {
    if (!row.key || rows.filter(r => r.key === row.key).length !== 1) throw new Error();
    if (!row.existing || row.value) result[row.key] = row.value;
  }
  return Object.keys(result).length ? result : undefined;
}

function Secrets({ rows, change, label }: { rows: Pair[]; change: (rows: Pair[]) => void; label: string }) {
  const t = useT();
  return <div className="dx-mcp-group"><strong>{label}</strong><p>{t("mcp.encrypted")}</p>
    {rows.map((row, i) => <div key={i} className="dx-mcp-line">
      <input aria-label={`${t("mcp.key")} ${i + 1}`} readOnly={row.existing} placeholder={t("mcp.key")} value={row.key}
        onChange={e => change(rows.map((r, j) => i === j ? { ...row, key: e.target.value } : r))} />
      <input aria-label={`${t("mcp.value")} ${i + 1}`} className="dx-mcp-grow" type="password" autoComplete="new-password"
        placeholder={t(row.existing ? "mcp.keep" : "mcp.value")} value={row.value}
        onChange={e => change(rows.map((r, j) => i === j ? { ...row, value: e.target.value } : r))} />
      <button type="button" className="dx-ib" data-act="mcp-clear" title={t("mcp.clear")} aria-label={t("mcp.clear")}
        onClick={() => change(rows.filter(r => r !== row))}><X className="dx-icon" size={16} aria-hidden="true" /></button>
    </div>)}
    <button type="button" className="dx-btn" data-act="mcp-secret" onClick={() => change([...rows, { key: "", value: "" }])}>
      <Plus size={15} aria-hidden="true" />{t("mcp.add")}</button>
  </div>;
}

function validUrl(value: string) {
  const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1];
  if (!authority || authority.includes("@") || /[\\\s?#]/u.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || ["localhost", "[::1]"].includes(url.hostname) || /^127(?:\.\d{1,3}){3}$/.test(url.hostname);
  } catch { return false; }
}

export function McpFormView({ initial, editing, port, back }: {
  initial: McpConfig; editing?: McpSnapshot; port: McpPort; back: () => void;
}) {
  const t = useT();
  const local = initial.transport === "stdio" ? initial : undefined;
  const remote = initial.transport === "http" ? initial : undefined;
  const [name, setName] = useState(initial.name);
  const [transport, setTransport] = useState(initial.transport);
  const [enabled, setEnabled] = useState(initial.enabled);
  const [command, setCommand] = useState(local?.command ?? "");
  const [args, setArgs] = useState(local?.args ?? []);
  const [env, setEnv] = useState<Pair[]>(pairs(local?.envKeys ?? []));
  const [pass, setPass] = useState(local?.envPassthrough.join(", ") ?? "");
  const [cwd, setCwd] = useState(local?.cwd ?? "");
  const [url, setUrl] = useState(remote?.url ?? "");
  const [authMode, setAuth] = useState(remote?.authMode ?? "none");
  const [headers, setHeaders] = useState<Pair[]>(pairs(remote?.headerKeys ?? []));
  const [client, setClient] = useState(initial.transport === "builtin" ? initial.customOAuthClientId ?? "" : "");
  const [secret, setSecret] = useState<string | null>("");
  const [approvalPolicy, setPolicy] = useState(initial.approvalPolicy);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const title = t(editing ? "mcp.edit" : "mcp.custom");
  async function save(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (transport === "http" && !validUrl(url.trim())) return setError(t("mcp.invalidUrl"));
    setBusy(true);
    const base = { id: initial.id, name: name.trim(), enabled, approvalPolicy };
    try {
      if (initial.transport === "builtin") {
        await port.save({ ...initial, ...base, customOAuthClientId: client.trim() || undefined,
          customOAuthSecret: secret === "" ? undefined : secret });
      } else if (transport === "http") {
        const headerKeys = remote?.headerKeys ?? [];
        await port.save({ ...base, transport, url: url.trim(), authMode, headerKeys,
          headerUpdates: authMode === "headers" ? updates(headerKeys, headers) : undefined });
      } else {
        const envKeys = local?.envKeys ?? [];
        await port.save({ ...base, transport: "stdio", command: command.trim(), args, cwd: cwd || undefined,
          envPassthrough: pass.split(/[\s,]+/).filter(Boolean), envKeys, envUpdates: updates(envKeys, env) });
      }
      back();
    } catch { setError(t("mcp.saveFailed")); setBusy(false); }
  }
  function remove() {
    openConfirmDialog({ title: t("mcp.remove"), action: t("mcp.remove"), body: <p>{initial.name}</p>, danger: true,
      async onConfirm() {
        try { await port.remove(initial.id); back(); }
        catch { throw new Error(t("mcp.deleteFailed")); }
      } });
  }
  return <form className="dx-mcp-form" aria-label={title} onSubmit={save}>
    <header className="dx-page-header">
      <div><h1>{transport === "builtin" ? initial.name : title}</h1></div>
    </header>
    {transport === "builtin" ? <>
      <p>{t("mcp.drive")}</p>
      <label className="dx-form-field"><span>{t("mcp.client")}</span><input value={client} onChange={e => setClient(e.target.value)} /></label>
      <label className="dx-form-field"><span>{t("mcp.secret")}</span><input type="password" autoComplete="new-password" placeholder={editing?.hasCustomOAuthSecret && secret !== null ? t("mcp.keep") : ""}
        value={secret ?? ""} onChange={e => setSecret(e.target.value)} /></label>
      <div className="dx-mcp-line"><p>{t("mcp.encrypted")}</p>
        {editing?.hasCustomOAuthSecret && <button type="button" className="dx-btn" data-act="mcp-clear" onClick={() => setSecret(null)}>{t("mcp.clear")}</button>}</div>
    </> : <>
      <label className="dx-form-field"><span>{t("mcp.name")}</span><input required value={name} onChange={e => setName(e.target.value)} /></label>
      <div className="dx-filters" aria-label={t("mcp.transport")}>
        {(["stdio", "http"] as const).map(key => <button key={key} type="button" data-act="mcp-transport" className="dx-filter"
          aria-pressed={transport === key} onClick={() => setTransport(key)}>{key === "stdio" ? "STDIO" : "Streamable HTTP"}</button>)}
      </div>
      {transport === "stdio" ? <>
        <label className="dx-form-field"><span>{t("mcp.command")}</span><input required value={command} onChange={e => setCommand(e.target.value)} /></label>
        <div className="dx-mcp-group"><strong>{t("mcp.args")}</strong>
          {args.map((arg, i) => <div key={i} className="dx-mcp-line">
            <input className="dx-mcp-grow" aria-label={`${t("mcp.argument")} ${i + 1}`} value={arg}
              onChange={e => setArgs(args.map((v, j) => i === j ? e.target.value : v))} />
            <button type="button" data-act="mcp-remove-arg" className="dx-ib" title={t("mcp.removeArg")}
              aria-label={`${t("mcp.removeArg")} ${i + 1}`} onClick={() => setArgs(args.filter((_, j) => i !== j))}><X className="dx-icon" size={16} aria-hidden="true" /></button>
          </div>)}
          <button type="button" data-act="mcp-arg" className="dx-btn" onClick={() => setArgs([...args, ""])}><Plus size={15} aria-hidden="true" />{t("mcp.addArg")}</button>
        </div>
        <Secrets label={t("mcp.env")} rows={env} change={setEnv} />
        <label className="dx-form-field"><span>{t("mcp.pass")}</span><input value={pass} onChange={e => setPass(e.target.value)} /></label>
        <label className="dx-form-field"><span>{t("mcp.cwd")}</span><input value={cwd} onChange={e => setCwd(e.target.value)} /></label>
      </> : <>
        <label className="dx-form-field"><span>{t("mcp.url")}</span><input required value={url} onChange={e => setUrl(e.target.value)} /></label>
        <div className="dx-mcp-line"><span>{t("mcp.authMode")}</span>
          <div className="dx-filters">
            {(["oauth", "headers", "none"] as const).map(key => <button key={key} type="button" data-act="mcp-auth-mode"
              className="dx-filter" aria-pressed={key === authMode} onClick={() => setAuth(key)}>
              {key === "oauth" ? "OAuth 2.1" : t(`mcp.${key}`)}</button>)}
          </div>
        </div>
        {authMode === "headers" && <Secrets label={t("mcp.headers")} rows={headers} change={setHeaders} />}
      </>}
    </>}
    <div className="dx-mcp-line"><span>{t("mcp.policy")}</span><Policy value={approvalPolicy} change={setPolicy} />
      <span>{t("mcp.enabled")}</span><Toggle id={initial.id} label={t("mcp.enabled")} checked={enabled} onChange={setEnabled} /></div>
    {error && <div className="dx-banner dx-error" role="alert">{error}</div>}
    <footer className="dx-mcp-line">
      {editing && transport !== "builtin" && <button type="button" className="dx-btn" data-act="mcp-remove" onClick={remove}>{t("mcp.remove")}</button>}
      <span className="dx-mcp-grow" />
      <button type="button" className="dx-btn" data-act="mcp-cancel" onClick={back}>{t("mcp.cancel")}</button>
      <button type="submit" className="dx-btn dx-primary" data-act="mcp-save" disabled={busy}>{t("mcp.save")}</button>
    </footer>
  </form>;
}
