import { useState } from "react";
import { useT } from "@officedex/ui-shared/i18n";
import type { McpConfig, McpPort } from "../../../shared/uiPort";
import { blank } from "./McpFormView";

const presets = [
  ["Notion", "work", "https://mcp.notion.com/mcp"],
  ["Slack", "work", "https://mcp.slack.com/mcp"],
  ["Linear", "work", "https://mcp.linear.app/mcp"],
  ["GitHub", "dev", "https://api.githubcopilot.com/mcp/"],
  ["SQLite", "data", "uvx", "mcp-server-sqlite", "--db-path", "database.db"],
  ["PostgreSQL", "data", "npx", "-y", "@modelcontextprotocol/server-postgres", "postgresql://localhost/database"],
  ["Chrome DevTools", "dev", "npx", "-y", "chrome-devtools-mcp"],
];

export function Filters({ options, value, change, search, query }: {
  options: string[]; value: string; change: (v: string) => void; search: string; query: (v: string) => void;
}) {
  const t = useT();
  return <div className="dx-mcp-line">
    {options.map(key => <button type="button" data-act="mcp-filter" className="dx-btn" key={key}
      aria-pressed={key === value} onClick={() => change(key)}>{t(`mcp.${key}`)}</button>)}
    <span className="dx-mcp-grow" />
    <input type="search" aria-label={t("mcp.search")} placeholder={t("mcp.search")} value={search} onChange={e => query(e.target.value)} />
  </div>;
}

export function Directory({ configure }: { configure: (config: McpConfig) => void }) {
  const t = useT();
  const [filter, setFilter] = useState("all");
  const [search, setSearch] = useState("");
  const items = presets.filter(([name, category]) => (filter === "all" || category === filter) &&
    name.toLowerCase().includes(search.toLowerCase()));
  return <>
    <h1>{t("mcp.directory")}</h1>
    <Filters options={["all", "work", "dev", "data"]} value={filter} change={setFilter} search={search} query={setSearch} />
    <div>{!items.length && <p>{t("mcp.noResults")}</p>}
      {items.map(([name, category, endpoint, ...args]) =>
        <div key={name} className="dx-mcp-row dx-mcp-line">
          <div className="dx-mcp-grow"><strong>{name}</strong><p>{t(`mcp.${category}`)} · {endpoint}</p></div>
          <button type="button" className="dx-btn" data-act="mcp-preset" onClick={() => {
            const base = { id: blank().id, name, approvalPolicy: "follow" as const, enabled: false };
            configure(endpoint.startsWith("https:") ?
              { ...base, transport: "http", url: endpoint, authMode: name === "GitHub" ? "headers" : "oauth", headerKeys: [] } :
              { ...base, transport: "stdio", command: endpoint, args, envKeys: [], envPassthrough: [] });
          }}>{t("mcp.configure")}</button>
        </div>)}
    </div>
  </>;
}

export function ImportView({ port, back }: { port: McpPort; back: () => void }) {
  const t = useT();
  const [json, setJson] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  let names: string[] = [];
  try {
    const servers = JSON.parse(json).mcpServers;
    if (servers && typeof servers === "object" && !Array.isArray(servers)) names = Object.keys(servers);
  } catch { /* Show validation while typing. */ }
  async function submit() {
    setBusy(true);
    try {
      const { imported, skipped } = await port.importJson(json);
      if (!skipped.length) return back();
      setJson("");
      setNotice(`${t("mcp.imported")}: ${imported.length} · ${t("mcp.skipped")}: ${skipped.map(s => s.name).join(", ")}`);
    } catch { setNotice(t("mcp.saveFailed")); }
    finally { setBusy(false); }
  }
  return <>
    <h1>{t("mcp.import")}</h1>
    <p>{t("mcp.trust")}</p>
    <textarea aria-label={t("mcp.import")} value={json} rows={10} spellCheck={false} onChange={e => setJson(e.target.value)} />
    {json && !names.length && <p role="alert">{t("mcp.invalid")}</p>}
    {notice && <p role="status">{notice}</p>}
    <div>{names.map(name => <p key={name}>{name}</p>)}</div>
    <div className="dx-mcp-line">
      <button type="button" data-act="mcp-import" className="dx-btn dx-primary" disabled={busy || !names.length}
        onClick={() => void submit()}>{t("mcp.import")}</button>
      <button type="button" data-act="mcp-cancel" className="dx-btn" onClick={back}>{t("mcp.cancel")}</button>
    </div>
  </>;
}
