import { useEffect, useState, type FormEvent } from "react";
import { FolderOpen, Plus, X } from "lucide-react";
import { useT } from "@officedex/ui-shared/i18n";
import type { McpConfig, McpPolicy, McpPort, McpSnapshot, ObsidianVaultCandidate, ObsidianVaultEntry } from "../../../shared/uiPort";
import { openConfirmDialog } from "../../kit/dialogs";
import { desktopPreload } from "../../port/nativeWindow";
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
      <Plus size={15} strokeWidth={1.5} aria-hidden="true" />{t("mcp.add")}</button>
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

function vaultNameFromPath(rawPath: string) {
  const trimmed = rawPath.trim().replace(/[\\/]+$/, "");
  const segments = trimmed.split(/[\\/]/).filter(Boolean);
  return segments.at(-1) || trimmed;
}

export function McpFormView({ initial, editing, port, back }: {
  initial: McpConfig; editing?: McpSnapshot; port: McpPort; back: () => void;
}) {
  const t = useT();
  const local = initial.transport === "stdio" ? initial : undefined;
  const remote = initial.transport === "http" ? initial : undefined;
  const builtin = initial.transport === "builtin" ? initial : undefined;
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
  const [vaults, setVaults] = useState<ObsidianVaultEntry[]>(builtin?.vaults ?? []);
  const [candidates, setCandidates] = useState<ObsidianVaultCandidate[]>([]);
  const [manualVaultPath, setManualVaultPath] = useState("");
  const [approvalPolicy, setPolicy] = useState(initial.approvalPolicy);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const title = t(editing ? "mcp.edit" : "mcp.custom");

  useEffect(() => {
    if (transport !== "builtin" || !port.obsidianVaults) return;
    let active = true;
    port.obsidianVaults().then(items => { if (active) setCandidates(items); }, () => { if (active) setCandidates([]); });
    return () => { active = false; };
  }, [transport, port]);

  function addVault(path: string, customName?: string) {
    const clean = path.trim();
    if (!clean) return;
    setError("");
    setVaults(current => current.some(v => v.path === clean) ? current : [...current, { name: (customName || vaultNameFromPath(clean)).trim(), path: clean }]);
  }

  async function pickVaultFolder() {
    const picker = desktopPreload()?.pickDirectory;
    if (!picker) return;
    const picked = await picker();
    if (picked) addVault(picked);
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (transport === "http" && !validUrl(url.trim())) return setError(t("mcp.invalidUrl"));
    setBusy(true);
    const base = { id: initial.id, name: name.trim(), enabled, approvalPolicy };
    try {
      if (initial.transport === "builtin") {
        await port.save({ ...initial, ...base, vaults });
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
  const hasNativePicker = Boolean(desktopPreload()?.pickDirectory);
  return <form className="dx-mcp-form" aria-label={title} onSubmit={save}>
    <header className="dx-page-header">
      <div><h1>{transport === "builtin" ? initial.name : title}</h1></div>
    </header>
    {transport === "builtin" ? <>
      <p>{t("mcp.obsidian")}</p>
      <div className="dx-mcp-group">
        <strong>{t("mcp.vaults")}</strong>
        {vaults.length === 0 ? <p>{t("mcp.needs_setup")}</p> : vaults.map(vault => (
          <div key={vault.path} className="dx-mcp-line dx-mcp-vault-row" data-vault-path={vault.path}>
            <div className="dx-mcp-grow">
              <strong>{vault.name}</strong>
              <p>{vault.path}</p>
            </div>
            <button type="button" className="dx-ib" data-act="mcp-remove-vault"
              aria-label={`${t("mcp.remove")}: ${vault.name}`} title={t("mcp.remove")}
              onClick={() => setVaults(current => current.filter(item => item.path !== vault.path))}>
              <X className="dx-icon" size={16} aria-hidden="true" />
            </button>
          </div>
        ))}
        <div className="dx-mcp-line">
          {hasNativePicker && (
            <button type="button" className="dx-btn" data-act="mcp-pick-vault" onClick={() => void pickVaultFolder()}>
              <FolderOpen size={15} strokeWidth={1.5} aria-hidden="true" />{t("mcp.chooseFolder")}
            </button>
          )}
          <input
            aria-label={t("mcp.addVault")}
            className="dx-mcp-grow"
            placeholder={t("mcp.vaultPathPlaceholder")}
            value={manualVaultPath}
            onChange={e => setManualVaultPath(e.target.value)}
          />
          <button type="button" className="dx-btn" data-act="mcp-add-vault-path"
            disabled={!manualVaultPath.trim()}
            onClick={() => { addVault(manualVaultPath); setManualVaultPath(""); }}>
            <Plus size={15} strokeWidth={1.5} aria-hidden="true" />{t("mcp.addVault")}
          </button>
        </div>
      </div>
      <div className="dx-mcp-group">
        <strong>{t("mcp.detectedVaults")}</strong>
        {candidates.length === 0 ? <p>{t("mcp.noVaultsDetected")}</p> : candidates.map(candidate => {
          const added = vaults.some(v => v.path === candidate.path);
          return <div key={candidate.path} className="dx-mcp-line dx-mcp-vault-row" data-candidate-vault={candidate.path}>
            <div className="dx-mcp-grow">
              <strong>{candidate.name}</strong>
              <p>{candidate.path}</p>
            </div>
            <button type="button" className="dx-btn" data-act="mcp-confirm-vault" disabled={added}
              onClick={() => addVault(candidate.path, candidate.name)}>
              {t(added ? "mcp.added" : "mcp.addVault")}
            </button>
          </div>;
        })}
      </div>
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
          <button type="button" data-act="mcp-arg" className="dx-btn" onClick={() => setArgs([...args, ""])}><Plus size={15} strokeWidth={1.5} aria-hidden="true" />{t("mcp.addArg")}</button>
        </div>
        <Secrets label={t("mcp.env")} rows={env} change={setEnv} />
        <label className="dx-form-field"><span>{t("mcp.pass")}</span><input value={pass} onChange={e => setPass(e.target.value)} /></label>
        <label className="dx-form-field"><span>{t("mcp.cwd")}</span><input value={cwd} onChange={e => setCwd(e.target.value)} /></label>
      </> : <>
        <label className="dx-form-field"><span>{t("mcp.url")}</span><input required value={url} onChange={e => setUrl(e.target.value)} /></label>
        <div className="dx-mcp-line"><span className="dx-field-label">{t("mcp.authMode")}</span>
          <div className="dx-filters">
            {(["oauth", "headers", "none"] as const).map(key => <button key={key} type="button" data-act="mcp-auth-mode"
              className="dx-filter" aria-pressed={key === authMode} onClick={() => setAuth(key)}>
              {key === "oauth" ? "OAuth 2.1" : t(`mcp.${key}`)}</button>)}
          </div>
        </div>
        {authMode === "headers" && <Secrets label={t("mcp.headers")} rows={headers} change={setHeaders} />}
      </>}
    </>}
    <div className="dx-mcp-line"><span className="dx-field-label">{t("mcp.policy")}</span><Policy value={approvalPolicy} change={setPolicy} />
      <span className="dx-field-label">{t("mcp.enabled")}</span><Toggle id={initial.id} label={t("mcp.enabled")} checked={enabled} onChange={setEnabled} /></div>
    {error && <div className="dx-banner dx-error" role="alert">{error}</div>}
    <footer className="dx-mcp-line">
      {editing && transport !== "builtin" && <button type="button" className="dx-btn" data-act="mcp-remove" onClick={remove}>{t("mcp.remove")}</button>}
      <span className="dx-mcp-grow" />
      <button type="button" className="dx-btn" data-act="mcp-cancel" onClick={back}>{t("mcp.cancel")}</button>
      <button type="submit" className="dx-btn dx-primary" data-act="mcp-save" disabled={busy}>{t("mcp.save")}</button>
    </footer>
  </form>;
}
