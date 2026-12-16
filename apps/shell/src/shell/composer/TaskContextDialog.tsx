import { Check, ChevronDown, ChevronRight, Paperclip, Search, Shield, Sparkles, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { translate, useT } from "@officedex/ui-shared/i18n";
import { formatDateTime } from "../kit/format";
import { FileIcon, FileTypeGlyph, extensionOf } from "../kit/Icon";
import { notice, openModal, openPopover } from "../kit/layers";
import type { Attachment, FileMeta, FileType } from "../../shared/uiPort";

const PREVIEW_SIZE = 8;
const OUTPUTS = ["auto", "doc", "sheet", "slides"] as const;
type OutputChoice = "auto" | FileType;

export function outputLabel(output: OutputChoice, includeCurrent = false) {
  if (output === "auto") return includeCurrent ? "dx.context.outputEdit" : "dx.context.outputAuto";
  return {
    doc: "dx.context.newWord",
    sheet: "dx.context.newExcel",
    slides: "dx.context.newPowerPoint",
    image: "shell.cx.output.newFile",
  }[output];
}

function OutputIcon({ output }: { output: OutputChoice }) {
  return output === "auto" ? <Sparkles size={15} strokeWidth={1.5} aria-hidden /> : <FileTypeGlyph type={output} size={15} />;
}

interface TaskContext {
  includeCurrent: boolean;
  fileIds: string[];
  attachments: Attachment[];
  output: OutputChoice;
}

interface TaskContextRequest {
  anchor?: HTMLElement | null;
  files: FileMeta[];
  currentFile: FileMeta | null;
  initial: TaskContext;
  provider: string;
  folderNameOf: (file: FileMeta) => string | undefined;
  pathOf?: (id: string) => Promise<string>;
  onChange: (next: TaskContext) => void;
  onChooseFromDisk: () => Promise<boolean>;
  focusComposer: () => void;
}

function TaskContextBody({ request, upload }: { request: TaskContextRequest; upload: () => void }) {
  const t = useT();
  const { files, currentFile, folderNameOf, pathOf } = request;
  // The layer renders outside Composer. Mirror each change here and in its draft.
  const [context, setContext] = useState(request.initial);
  const { includeCurrent, fileIds, attachments, output } = context;
  const count = fileIds.length + attachments.length + Number(includeCurrent);
  const [filter, setFilter] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [showOutputs, setShowOutputs] = useState(false);
  const outputToggle = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);

  function change(patch: Partial<TaskContext>) {
    const next = { ...context, ...patch };
    setContext(next);
    request.onChange(next);
  }

  // Selection never participates in sorting or deciding which rows to show.
  const others = useMemo(() => files
    .filter((file) => file.id !== currentFile?.id && file.type !== "image")
    .sort((a, b) => (b.lastOpenedAt ?? b.updatedAt) - (a.lastOpenedAt ?? a.updatedAt)), [files, currentFile]);
  const query = filter.trim().toLowerCase();
  const matches = (name: string) => name.toLowerCase().includes(query);
  const showCurrent = currentFile && matches(currentFile.name);
  const local = attachments.filter((item) => matches(item.name));
  const visible = query
    ? others.filter((file) => matches(file.name) || matches(folderNameOf(file) ?? ""))
    : expanded ? others : others.slice(0, PREVIEW_SIZE);

  // Check names across the whole library, even if a duplicate is outside the preview.
  const duplicates = useMemo(() => {
    const seen = new Set<string>();
    const repeated = new Set<string>();
    if (currentFile) seen.add(currentFile.name.toLowerCase());
    for (const file of others) {
      const name = file.name.toLowerCase();
      if (seen.has(name)) repeated.add(name);
      seen.add(name);
    }
    return repeated;
  }, [others, currentFile]);
  const [paths, setPaths] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!pathOf) return;
    let live = true;
    for (const file of others) {
      if (!duplicates.has(file.name.toLowerCase())) continue;
      void pathOf(file.id).then(
        (path) => { if (live) setPaths((current) => ({ ...current, [file.id]: path })); },
        () => undefined,
      );
    }
    return () => { live = false; };
  }, [others, duplicates, pathOf]);

  const recipient = t("dx.context.recipient", { provider: request.provider || t("dx.context.providerFallback") });
  return (
    <div className="dx-context-popover-body">
      <div className="dx-context-commands">
        <button type="button" data-act="add-picker" onClick={upload}>
          <Paperclip size={15} strokeWidth={1.5} aria-hidden />
          {t("dx.context.chooseFromComputer")}
        </button>
        <button type="button" ref={outputToggle} data-act="context-output-toggle" aria-expanded={showOutputs}
          onClick={() => setShowOutputs(!showOutputs)}>
          <OutputIcon output={output} />
          {t("dx.context.outputFormat")}
          <span className="dx-context-value dx-ellipsis">{t(outputLabel(output, includeCurrent))}</span>
          {showOutputs ? <ChevronDown size={15} strokeWidth={1.5} aria-hidden /> : <ChevronRight size={15} strokeWidth={1.5} aria-hidden />}
        </button>
        {showOutputs && OUTPUTS.map((value) => (
          <button key={value} type="button" data-act="context-output" data-output={value}
            aria-pressed={value === output} onClick={() => {
              change({ output: value });
              setShowOutputs(false);
              outputToggle.current?.focus();
            }}>
            <OutputIcon output={value} />
            {t(outputLabel(value, includeCurrent))}
            {value === output && <Check size={15} strokeWidth={1.5} aria-hidden />}
          </button>
        ))}
      </div>
      <div className="dx-context-search">
        <Search size={15} strokeWidth={1.5} aria-hidden />
        <input ref={search} type="search" className="dx-context-filter" value={filter}
          placeholder={t("dx.context.searchPlaceholder")} aria-label={t("dx.context.searchPlaceholder")}
          onChange={(event) => {
            setFilter(event.target.value);
            if (list.current) list.current.scrollTop = 0;
          }} />
        {count > 0 && (
          <button type="button" data-act="context-clear" onClick={() => {
            change({ fileIds: [], attachments: [], includeCurrent: false });
            search.current?.focus();
          }}>{t("dx.context.clear", { count })}</button>
        )}
      </div>
      <div ref={list} className="dx-context-list">
        {!showCurrent && local.length === 0 && visible.length === 0 && (query || !currentFile) && (
          <div className="dx-context-empty">{t("dx.local.noMatch")}</div>
        )}
        {showCurrent && (
          <>
            <h4>{t("dx.context.currentHeading")}</h4>
            <label className="dx-context-current">
              <input type="checkbox" name="context-file" value={currentFile.id} checked={includeCurrent}
                onChange={(event) => change({ includeCurrent: event.target.checked })} />
              <FileIcon ext={extensionOf(currentFile)} size={16} />
              <span className="dx-ellipsis" title={currentFile.name}>{currentFile.name}</span>
              <span className="dx-context-value">{t("dx.context.current")}</span>
            </label>
          </>
        )}
        {local.length > 0 && <h4>{t("dx.context.local", { count: local.length })}</h4>}
        {local.map((item) => {
          const remove = () => change({ attachments: attachments.filter((entry) => entry.id !== item.id) });
          const label = t("shell.cx.chip.remove", { name: item.name });
          return (
            <div key={item.id} className="dx-context-local">
              <label>
                <input type="checkbox" checked onChange={remove} />
                <FileIcon ext={item.fileCount ? "folder" : item.name} size={16} />
                <span className="dx-ellipsis" title={item.path || item.name}>{item.name}</span>
              </label>
              <button type="button" data-act="context-remove-attachment" aria-label={label} title={label} onClick={remove}>
                <X size={14} strokeWidth={1.5} aria-hidden />
              </button>
            </div>
          );
        })}
        {visible.length > 0 && <h4>{query
          ? t("dx.context.matches", { count: visible.length })
          : t("dx.context.workspace", { shown: visible.length, total: others.length })}</h4>}
        {visible.map((file) => {
          const folder = folderNameOf(file);
          const ambiguous = duplicates.has(file.name.toLowerCase());
          return (
            <label key={file.id} className="dx-context-file">
              <input type="checkbox" name="context-file" value={file.id} checked={fileIds.includes(file.id)}
                onChange={(event) => change({
                  fileIds: event.target.checked ? [...fileIds, file.id] : fileIds.filter((id) => id !== file.id),
                })} />
              <FileIcon ext={extensionOf(file)} size={16} />
              <span className="dx-context-name" title={paths[file.id] || file.name}>
                <span className="dx-ellipsis">{file.name}</span>
                {ambiguous && (
                  <small className="dx-ellipsis">
                    {[
                      t(file.artifactTaskId ? "dx.context.fromAgent" : "dx.context.fromFile"),
                      file.updatedAt ? t("dx.context.modified", { time: formatDateTime(file.updatedAt) }) : "",
                      paths[file.id]?.replace(/[\\/][^\\/]*$/, "") || folder,
                    ].filter(Boolean).join(" · ")}
                  </small>
                )}
              </span>
              {!ambiguous && folder && <span className="dx-context-value dx-ellipsis" title={folder}>{folder}</span>}
            </label>
          );
        })}
        {!query && !expanded && others.length > PREVIEW_SIZE && (
          <button type="button" data-act="context-show-more" onClick={() => setExpanded(true)}>
            {t("dx.context.showMore", { count: others.length - PREVIEW_SIZE })}
          </button>
        )}
      </div>
      <footer className="dx-context-footer">
        <Shield size={14} strokeWidth={1.5} aria-hidden />
        <span className="dx-ellipsis" title={recipient}>{recipient}</span>
        <span aria-live="polite">{t("dx.context.selected", { count })}</span>
      </footer>
    </div>
  );
}

export function openTaskContext(request: TaskContextRequest) {
  const title = translate("dx.context.title");
  let picking = false;
  let closed = false;
  const onClose = () => { closed = true; };
  const render = (close: () => void) => {
    async function upload() {
      if (picking) return;
      picking = true;
      try {
        if (await request.onChooseFromDisk() && !closed) {
          close();
          request.focusComposer();
        }
      } catch (error) {
        notice(String(error));
      } finally {
        picking = false;
      }
    }
    return <TaskContextBody request={request} upload={upload} />;
  };
  if (request.anchor?.isConnected) {
    openPopover({
      anchor: request.anchor,
      label: title,
      side: "roomier",
      className: "context-popover",
      keepOnBlur: () => picking,
      render,
      onClose,
    });
  } else {
    openModal({ title, render, onClose });
  }
}
