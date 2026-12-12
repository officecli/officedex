import { ArrowUpRight, Image as ImageGlyph, RotateCcw } from "lucide-react";
import { Fragment, useState } from "react";

import { useT } from "@officedex/ui-shared/i18n";
import type { useAgentTask } from "../agent/useAgentTask";
import { useShell } from "../state/ShellContext";
import { aspectLabel } from "./imageFormat";
import { retryImageRun } from "./retryImageRun";
import { useImageBlobUrl } from "./useImageBlobUrl";
import { useImageSeries, type ImageVersion } from "./useImageSeries";
import "./imageTranscript.css";

/**
 * The conversation, when what is being made is a picture.
 *
 * It replaces the generic transcript rather than decorating it, because almost
 * nothing in the generic one applies: an image run has no steps to tick off, no
 * outline, and no suggestion to apply — it either produces a file or it does
 * not. What it has instead is a history of versions, and every message is about
 * one of them.
 *
 * A batch is one message. Asking for four pictures is four runs in the series
 * and one thing the user said, so the four arrive as four result cards under a
 * single bubble; `useImageSeries` does that folding, and this only draws it.
 */
export function ImageTranscript({
  agent,
  highlightedTurnId,
  latestOnly = false,
}: {
  agent: ReturnType<typeof useAgentTask>;
  highlightedTurnId?: string | null;
  latestOnly?: boolean;
}) {
  const { dispatch } = useShell();
  const t = useT();
  const series = useImageSeries(agent.task);
  const failure = series.failure;

  const open = (version: ImageVersion) =>
    dispatch({ type: "open-file", fileId: version.file.id });

  return (
    <>
      <div className="shell-image-context">
        <ImageGlyph size={14} strokeWidth={1.6} aria-hidden="true" />
        <span>{t("shell.imageWs.creation")}</span>
      </div>

      {(latestOnly ? series.batches.slice(-1) : series.batches).map((batch) => (
        <Fragment key={batch.id}>
          <div
            className={highlightedTurnId === batch.id ? "shell-task-user dx-timeline-target" : "shell-task-user"}
            data-turn-id={batch.id}
          >
            {batch.baseVersion !== null ? (
              <small className="shell-image-based-on">{t("shell.imageWs.basedOn", { version: batch.baseVersion })}</small>
            ) : null}
            {batch.prompt}
          </div>
          {batch.versions.map((version) => (
            <ImageResultCard key={version.file.id} version={version} onOpen={() => open(version)} />
          ))}
        </Fragment>
      ))}

      {series.busy ? (
        <div className="shell-image-progress" role="status">
          <span className="shell-task-spinner" aria-hidden="true" />
          {t("shell.imageWs.creatingEllipsis")}
        </div>
      ) : null}

      {!series.busy && series.versions.length > 0 ? (
        <p className="shell-image-hint">
          {t("shell.imageWs.changeHint")}
        </p>
      ) : null}

      {failure ? (
        <div
          className="shell-image-error"
          role={failure.status === "failed" ? "alert" : "status"}
        >
          {failure.status === "failed"
            ? t("shell.imageWs.failed")
            : t("shell.imageWs.stopped")}
          <button
            type="button"
            className="shell-task-button"
            onClick={() => void retryImageRun(agent, agent.task, failure.prompt, series.retryBaseFileId)}
          >
            <RotateCcw size={13} strokeWidth={1.8} aria-hidden="true" />
            {t("shell.imageWs.tryAgain")}
          </button>
        </div>
      ) : null}
    </>
  );
}

/**
 * The picture a batch produced, as one row of the conversation.
 *
 * It is a button because its whole purpose is to put that version on the
 * canvas: the transcript scrolls, versions accumulate, and scrolling back to a
 * card is how you return to a picture you have moved past.
 */
function ImageResultCard({ version, onOpen }: { version: ImageVersion; onOpen: () => void }) {
  const t = useT();
  const url = useImageBlobUrl(version.file.id);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const ratio = size ? aspectLabel(size.width, size.height) : null;

  return (
    <button type="button" className="shell-image-result" onClick={onOpen}>
      <img
        src={url ?? undefined}
        alt=""
        onLoad={(event) =>
          setSize({
            width: event.currentTarget.naturalWidth,
            height: event.currentTarget.naturalHeight,
          })
        }
      />
      <span>
        <strong>{version.file.name}</strong>
        <small>{[t("shell.imageWs.version", { version: version.version }), ratio].filter(Boolean).join(" · ")}</small>
      </span>
      <ArrowUpRight size={14} strokeWidth={1.8} aria-hidden="true" />
    </button>
  );
}
