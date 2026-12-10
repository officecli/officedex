import { WorkspaceSelect } from "../kit/WorkspaceSelect";
import { useEffect, useState } from "react";

import { translate, useT } from "@officedex/ui-shared/i18n";
import { formatDateTime } from "../kit/format";
import { FileIcon, extensionOf } from "../kit/Icon";
import { openModal, openPopover } from "../kit/layers";
import type { Attachment, FileMeta, FileType } from "../../shared/uiPort";

type OutputChoice = "auto" | FileType;

interface TaskContextRequest {
  anchor?: HTMLElement | null;
  files: FileMeta[];
  /** The document this composer sits beside, if any. */
  currentFile: FileMeta | null;
  /** File ids already referenced by the message. */
  selected: string[];
  attachments: Attachment[];
  output: OutputChoice;
  /** Who receives what is sent, as the model list names them. */
  provider: string;
  onChooseFromDisk: () => void;
  /** Where a file lives on disk, to tell same-named files apart. */
  pathOf?: (id: string) => Promise<string>;
  onApply: (next: { fileIds: string[]; output: OutputChoice }) => void;
}

/**
 * "Task context" — what this one message may use (OD-UI-1.2 §09).
 *
 * Rendered as a non-blocking anchored popover above the composer's `+` button
 * so users keep their draft and open document visible while choosing files or
 * switching output format.
 */
function TaskContextBody({ request, close }: { request: TaskContextRequest; close: () => void }) {
  const t = useT();
  const { files, currentFile, provider } = request;
  const [includeCurrent, setIncludeCurrent] = useState<boolean>(
    () => Boolean(currentFile && (request.selected.includes(currentFile.id) || request.selected.length === 0)),
  );
  const [picked, setPicked] = useState<Set<string>>(
    () => new Set(request.selected.filter((id) => id !== currentFile?.id)),
  );
  const [output, setOutput] = useState<OutputChoice>(request.output);
  const [filter, setFilter] = useState("");

  const toggle = (id: string, on: boolean) =>
    setPicked((current) => {
      const next = new Set(current);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  const collectFileIds = () => {
    const ids = new Set(picked);
    if (currentFile && includeCurrent) ids.add(currentFile.id);
    return [...ids];
  };

  const others = files.filter((file) => file.id !== currentFile?.id && file.type !== "image");
  const query = filter.trim().toLowerCase();
  const visibleOthers = query ? others.filter((file) => file.name.toLowerCase().includes(query)) : others;

  /*
   * Same-named files look identical as a name and an icon: an original and an
   * Agent result called UX28-review.docx were indistinguishable (UX28-06).
   * Those rows also say where the file came from, when it changed and which
   * folder it is in, so the one sent is the one meant.
   */
  const counts = new Map<string, number>();
  for (const file of currentFile ? [currentFile, ...others] : others) {
    const key = file.name.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const ambiguous = (file: FileMeta) => (counts.get(file.name.toLowerCase()) ?? 0) > 1;
  const [paths, setPaths] = useState<Record<string, string>>({});
  const ambiguousIds = others.filter(ambiguous).map((file) => file.id).join("\n");
  useEffect(() => {
    const pathOf = request.pathOf;
    if (!pathOf || !ambiguousIds) return;
    let live = true;
    for (const id of ambiguousIds.split("\n")) {
      void pathOf(id).then(
        (path) => { if (live) setPaths((current) => ({ ...current, [id]: path })); },
        () => undefined,
      );
    }
    return () => { live = false; };
  }, [ambiguousIds, request.pathOf]);
  const folderOf = (path: string | undefined) => path?.replace(/[\\/][^\\/]*$/, "") ?? "";

  return (
    <div className="dx-context-popover-body">
      <p className="dx-helper">{t("dx.context.intro")}</p>
      {others.length > 5 ? (
        <input
          type="search"
          className="dx-context-filter"
          value={filter}
          placeholder={t("dx.context.searchPlaceholder")}
          aria-label={t("dx.context.searchPlaceholder")}
          onChange={(event) => setFilter(event.target.value)}
        />
      ) : null}
      {currentFile ? (
        <label className="dx-row dx-context-current">
          <input
            type="checkbox"
            name="context-file"
            value={currentFile.id}
            checked={includeCurrent}
            onChange={(event) => setIncludeCurrent(event.target.checked)}
          />
          <FileIcon ext={extensionOf(currentFile)} />
          <span className="dx-ellipsis">{t("dx.context.current", { name: currentFile.name })}</span>
        </label>
      ) : null}
      {visibleOthers.length > 0 ? (
        <div className="dx-context-list">
          {visibleOthers.map((file) => (
            <label key={file.id} className="dx-row dx-context-file">
              <input
                type="checkbox"
                name="context-file"
                value={file.id}
                checked={picked.has(file.id)}
                onChange={(event) => toggle(file.id, event.target.checked)}
              />
              <FileIcon ext={extensionOf(file)} />
              {ambiguous(file) ? (
                <span className="dx-context-name" title={paths[file.id]}>
                  <span className="dx-ellipsis">{file.name}</span>
                  <small className="dx-metadata dx-ellipsis">
                    {[
                      t(file.artifactTaskId ? "dx.context.fromAgent" : "dx.context.fromFile"),
                      file.updatedAt ? t("dx.context.modified", { time: formatDateTime(file.updatedAt) }) : "",
                      folderOf(paths[file.id]),
                    ].filter(Boolean).join(" · ")}
                  </small>
                </span>
              ) : (
                <span className="dx-ellipsis">{file.name}</span>
              )}
            </label>
          ))}
        </div>
      ) : null}
      <div className="dx-actions dx-context-more">
        <button
          type="button"
          className="dx-btn"
          data-act="add-picker"
          onClick={() => {
            request.onApply({ fileIds: collectFileIds(), output });
            close();
            request.onChooseFromDisk();
          }}
        >
          {t("dx.context.chooseFromComputer")}
        </button>
        <label className="dx-context-output">
          <span>{t("dx.context.createAs")}</span>
          <WorkspaceSelect value={output} onValueChange={value => setOutput(value as OutputChoice)}>
            <option value="auto">{t(currentFile ? "dx.context.outputEdit" : "dx.context.outputAuto")}</option>
            <option value="doc">{t("dx.type.docx")}</option>
            <option value="sheet">{t("dx.type.xlsx")}</option>
            <option value="slides">{t("dx.type.pptx")}</option>
          </WorkspaceSelect>
        </label>
      </div>
      <p className="dx-helper dx-context-recipient">
        {t("dx.context.recipient", { provider: provider || t("dx.context.providerFallback") })}
      </p>
      <div className="dx-form-actions">
        <button type="button" className="dx-btn" data-act="popover-close" onClick={close}>
          {t("dx.action.cancel")}
        </button>
        <button
          type="button"
          className="dx-btn dx-primary"
          data-act="context-apply"
          onClick={() => {
            request.onApply({ fileIds: collectFileIds(), output });
            close();
          }}
        >
          {t("dx.context.apply")}
        </button>
      </div>
    </div>
  );
}

export function openTaskContext(request: TaskContextRequest) {
  const title = translate("dx.context.title");
  if (request.anchor?.isConnected) {
    openPopover({
      anchor: request.anchor,
      label: title,
      title,
      side: "above",
      className: "context-popover",
      render: (close) => <TaskContextBody request={request} close={close} />,
    });
    return;
  }
  openModal({
    title,
    render: (close) => <TaskContextBody request={request} close={close} />,
  });
}
