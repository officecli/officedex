import { Pencil, Trash2 } from "lucide-react";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useLocale } from "@officedex/ui-shared/i18n";
import type { McpPort, McpServerConfig } from "../../../shared/uiPort";
import { openConfirmDialog } from "../../kit/dialogs";
import { Icon } from "../../kit/Icon";
import { openModal } from "../../kit/layers";
import { Field, Row, Select, Toggle } from "./kit";

const copy = {
  en: {
    heading: "MCP servers", loading: "Loading servers…", empty: "No MCP servers configured.",
    add: "Add server", edit: "Edit server", remove: "Delete server", save: "Save", cancel: "Cancel", retry: "Retry",
    name: "Name", transport: "Transport", command: "Command", args: "Arguments", addArg: "Add argument",
    argument: "Argument", removeArg: "Remove argument", url: "Server URL", enabled: "Enabled",
    loadFailed: "Could not load MCP servers.", saveFailed: "Could not save the MCP server.",
    deleteFailed: "Could not delete the MCP server.",
    invalidUrl: "Enter an HTTPS or loopback HTTP URL without credentials, a query, or a fragment.",
    confirm: (name: string) => `Remove “${name}” from MCP servers?`,
  },
  zh: {
    heading: "MCP 服务器", loading: "正在加载服务器…", empty: "尚未配置 MCP 服务器。",
    add: "添加服务器", edit: "编辑服务器", remove: "删除服务器", save: "保存", cancel: "取消", retry: "重试",
    name: "名称", transport: "传输方式", command: "命令", args: "参数", addArg: "添加参数",
    argument: "参数", removeArg: "移除参数", url: "服务器 URL", enabled: "已启用",
    loadFailed: "无法加载 MCP 服务器。", saveFailed: "无法保存 MCP 服务器。",
    deleteFailed: "无法删除 MCP 服务器。",
    invalidUrl: "请输入不含凭据、查询参数或片段的 HTTPS 或本机 HTTP URL。",
    confirm: (name: string) => `从 MCP 服务器中移除“${name}”？`,
  },
};

function serverUrl(value: string) {
  const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1];
  if (!authority || authority.includes("@") || /[\\\s?#]/u.test(value)) return;
  try {
    const url = new URL(value);
    const loopback = ["localhost", "[::1]"].includes(url.hostname) || /^127(?:\.\d{1,3}){3}$/.test(url.hostname);
    if (url.protocol === "https:" || loopback) return url.href;
  } catch {
    return undefined;
  }
}

function McpForm({ initial, save, close }: {
  initial: McpServerConfig;
  save: (config: McpServerConfig) => Promise<void>;
  close: () => void;
}) {
  const text = copy[useLocale()];
  const [name, setName] = useState(initial.name);
  const [transport, setTransport] = useState(initial.transport);
  const [command, setCommand] = useState(initial.transport === "stdio" ? initial.command : "");
  const [args, setArgs] = useState(initial.transport === "stdio" ? initial.args : []);
  const [url, setUrl] = useState(initial.transport === "http" ? initial.url : "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const required = name.trim() && (transport === "stdio" ? command.trim() : url.trim());

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (saving.current || !required) return;
    const endpoint = transport === "http" ? serverUrl(url.trim()) : undefined;
    if (transport === "http" && !endpoint) {
      setError(text.invalidUrl);
      return;
    }
    const server = { id: initial.id, name: name.trim(), enabled: initial.enabled };
    saving.current = true;
    setBusy(true);
    setError("");
    try {
      await save(endpoint
        ? { ...server, transport: "http", url: endpoint }
        : { ...server, transport: "stdio", command: command.trim(), args });
      close();
    } catch {
      setError(text.saveFailed);
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }

  return (
    <form data-form="mcp-server" onSubmit={(event) => void submit(event)}>
      <Field label={text.name} value={name} required autoFocus disabled={busy} maxLength={128}
        onChange={(event) => setName(event.currentTarget.value)} />
      <label className="dx-form-field">
        <span>{text.transport}</span>
        <Select value={transport} disabled={busy} onChange={(event) => {
          setTransport(event.currentTarget.value === "http" ? "http" : "stdio");
          setError("");
        }}>
          <option value="stdio">Stdio</option>
          <option value="http">HTTP</option>
        </Select>
      </label>
      {transport === "http" ? (
        <Field label={text.url} value={url} required disabled={busy} inputMode="url" spellCheck={false} maxLength={2048}
          invalid={error === text.invalidUrl} onChange={(event) => {
            setUrl(event.currentTarget.value);
            setError("");
          }} />
      ) : (
        <>
          <Field label={text.command} value={command} required disabled={busy} spellCheck={false} maxLength={1024}
            onChange={(event) => setCommand(event.currentTarget.value)} />
          <fieldset className="dx-mcp-arguments" disabled={busy}>
            <legend>{text.args}</legend>
            {args.map((arg, index) => (
              <div className="dx-row" key={index}>
                <input className="dx-grow" aria-label={`${text.argument} ${index + 1}`} value={arg} spellCheck={false} maxLength={1024}
                  onChange={(event) => {
                    const next = event.currentTarget.value;
                    setArgs((values) => values.map((value, i) => i === index ? next : value));
                  }} />
                <button type="button" className="dx-ib" aria-label={`${text.removeArg} ${index + 1}`}
                  title={text.removeArg} onClick={() => setArgs((values) => values.filter((_, i) => i !== index))}>
                  <Icon name="X" />
                </button>
              </div>
            ))}
            <button type="button" className="dx-btn" disabled={args.length >= 32}
              onClick={() => setArgs((values) => [...values, ""])}>
              <Icon name="Plus" />{text.addArg}
            </button>
          </fieldset>
        </>
      )}
      {error ? <p className="dx-error" role="alert">{error}</p> : null}
      <div className="dx-form-actions">
        <button type="button" className="dx-btn" data-act="modal-close" disabled={busy} onClick={close}>{text.cancel}</button>
        <button type="submit" className="dx-btn dx-primary" disabled={busy || !required}>{text.save}</button>
      </div>
    </form>
  );
}

export function McpSettings({ port }: { port: McpPort }) {
  const text = copy[useLocale()];
  const heading = useId();
  const [servers, setServers] = useState<McpServerConfig[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [pending, setPending] = useState(false);
  const [mutationFailed, setMutationFailed] = useState(false);
  const writing = useRef(false);

  useEffect(() => {
    let active = true;
    setLoadFailed(false);
    setServers(null);
    void port.list().then((list) => {
      if (active) setServers(list);
    }).catch(() => {
      if (active) setLoadFailed(true);
    });
    return () => { active = false; };
  }, [port, retry]);

  async function change(operation: () => Promise<void>, update: (list: McpServerConfig[]) => McpServerConfig[]) {
    if (writing.current) throw new Error(text.saveFailed);
    writing.current = true;
    setPending(true);
    setMutationFailed(false);
    try {
      await operation();
      setServers((list) => list && update(list));
    } finally {
      writing.current = false;
      setPending(false);
    }
  }

  const save = (config: McpServerConfig) => change(() => port.save(config), (list) =>
    list.some(({ id }) => id === config.id) ? list.map((item) => item.id === config.id ? config : item) : [...list, config]);

  function edit(config?: McpServerConfig) {
    const initial = config ?? { id: crypto.randomUUID(), name: "", enabled: false, transport: "stdio", command: "", args: [] };
    openModal({ title: config ? text.edit : text.add, render: (close) => <McpForm initial={initial} save={save} close={close} /> });
  }

  function remove({ id, name }: McpServerConfig) {
    openConfirmDialog({
      title: text.remove,
      danger: true,
      body: <p>{text.confirm(name)}</p>,
      action: text.remove,
      async onConfirm() {
        try {
          await change(() => port.remove(id), (list) => list.filter((item) => item.id !== id));
        } catch {
          throw new Error(text.deleteFailed);
        }
      },
    });
  }

  return (
    <section className="dx-mcp-settings" aria-labelledby={heading}>
      <div className="dx-section-heading">
        <h3 id={heading}>{text.heading}</h3>
        <button type="button" className="dx-btn" onClick={() => edit()} disabled={servers === null || pending}>
          <Icon name="Plus" />{text.add}
        </button>
      </div>
      {loadFailed ? (
        <div className="dx-row">
          <p className="dx-error" role="alert">{text.loadFailed}</p>
          <button type="button" className="dx-btn" onClick={() => setRetry((value) => value + 1)}>{text.retry}</button>
        </div>
      ) : servers === null ? (
        <p className="dx-row" role="status"><span className="dx-spinner" aria-hidden="true" />{text.loading}</p>
      ) : servers.length === 0 ? <p className="dx-muted">{text.empty}</p> : servers.map((server) => (
        <Row key={server.id} title={server.name}
          desc={server.transport === "stdio" ? `Stdio · ${server.command}` : `HTTP · ${server.url}`}>
          <div className="dx-row">
            <Toggle id={`mcp-${server.id}`} label={`${server.name}: ${text.enabled}`} checked={server.enabled} disabled={pending}
              onChange={(enabled) => void save({ ...server, enabled }).catch(() => setMutationFailed(true))} />
            <button type="button" className="dx-ib" aria-label={`${text.edit}: ${server.name}`} title={text.edit}
              disabled={pending} onClick={() => edit(server)}><Pencil className="dx-icon" /></button>
            <button type="button" className="dx-ib" aria-label={`${text.remove}: ${server.name}`} title={text.remove}
              disabled={pending} onClick={() => remove(server)}><Trash2 className="dx-icon" /></button>
          </div>
        </Row>
      ))}
      {mutationFailed ? <p className="dx-error" role="alert">{text.saveFailed}</p> : null}
    </section>
  );
}
