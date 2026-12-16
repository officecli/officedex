import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Plug } from "lucide-react";

import { useT } from "@officedex/ui-shared/i18n";
import type { PptxTemplateAssetSummary } from "../../shared/pptxTemplates";
import type { McpSnapshot } from "../../shared/uiPort";
import { FileIcon, Icon } from "../kit/Icon";
import { isImeKeyEvent } from "./MentionMenu";

type SlashEntry =
  | { kind: "template"; name: string; template: PptxTemplateAssetSummary }
  | { kind: "skill"; name: string; skill: { name: string; description: string } }
  | { kind: "mcp"; name: string; mcp: McpSnapshot };

function categoryRank(entry: SlashEntry): number {
  if (entry.kind === "mcp" && entry.mcp.status === "ready") return 0;
  if (entry.kind === "template") return 1;
  if (entry.kind === "skill") return 2;
  return 3;
}

function renderHighlighted(text: string, needle: string) {
  if (!needle) return text;
  const idx = text.toLocaleLowerCase().indexOf(needle);
  if (idx < 0) return text;
  return (
    <>
      {text.slice(0, idx)}
      <span className="dx-slash-match">{text.slice(idx, idx + needle.length)}</span>
      {text.slice(idx + needle.length)}
    </>
  );
}

function SkillGlyph() {
  return (
    <svg
      className="dx-slash-icon"
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="m10 9-3 3 3 3" />
      <path d="m14 9 3 3-3 3" />
    </svg>
  );
}

/**
 * Antigravity-style compact single-line `/` command picker shared across
 * ready MCPs, PPT templates, skills, and auth-required MCPs.
 *
 * Keeps focus in the composer while ArrowUp/ArrowDown move the highlight,
 * Enter/Tab confirms the active row, and Escape dismisses the list.
 */
export function SlashTemplateMenu({
  open,
  query,
  templates,
  skills,
  selectedSkills,
  onSkill,
  mcpServers = [],
  selectedMcpIds = [],
  onMcp,
  onOpenMcp,
  selectedId,
  inputId,
  onPick,
  onManage,
  onClose,
}: {
  open: boolean;
  query: string;
  templates: readonly PptxTemplateAssetSummary[];
  skills: readonly { name: string; description: string }[];
  selectedSkills: readonly string[];
  onSkill: (name: string) => void;
  mcpServers?: readonly McpSnapshot[];
  selectedMcpIds?: readonly string[];
  onMcp?: (server: McpSnapshot) => void;
  onOpenMcp?: (server: McpSnapshot) => void;
  selectedId: string | null;
  inputId: string;
  onPick: (template: PptxTemplateAssetSummary) => void;
  onManage: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const panel = useRef<HTMLDivElement>(null);
  const needle = query.trim().toLocaleLowerCase();
  const options = useMemo<SlashEntry[]>(() => {
    const raw: SlashEntry[] = [
      ...mcpServers
        .filter((server) => server.config.enabled && server.status !== "disabled")
        .map((mcp): SlashEntry => ({ kind: "mcp", name: mcp.config.name, mcp })),
      ...templates.map((template): SlashEntry => ({ kind: "template", name: template.name, template })),
      ...skills.map((skill): SlashEntry => {
        const key = `dx.skill.${skill.name}`;
        const description = t(key);
        return { kind: "skill", name: skill.name, skill: description === key ? skill : { ...skill, description } };
      }),
    ];
    const filtered = raw.filter(
      (entry) =>
        !needle ||
        entry.name.toLocaleLowerCase().includes(needle) ||
        (entry.kind === "skill" && entry.skill.description.toLocaleLowerCase().includes(needle)) ||
        (entry.kind === "mcp" && entry.mcp.config.id.toLocaleLowerCase().includes(needle)),
    );
    return filtered.sort((a, b) => {
      if (needle) {
        const aPrefix = a.name.toLocaleLowerCase().startsWith(needle) ? 0 : 1;
        const bPrefix = b.name.toLocaleLowerCase().startsWith(needle) ? 0 : 1;
        if (aPrefix !== bPrefix) return aPrefix - bPrefix;
      }
      return categoryRank(a) - categoryRank(b);
    });
  }, [templates, skills, mcpServers, needle, t]);
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    setActiveIndex(0);
  }, [open, query]);

  useLayoutEffect(() => {
    if (!open) return;
    const element = panel.current;
    const input = document.getElementById(inputId);
    const composer = input?.closest(".dx-composer") ?? input;
    if (!element || !composer) return;
    const rect = composer.getBoundingClientRect();
    const width = Math.min(Math.max(rect.width, 320), window.innerWidth - 24);
    element.style.width = `${width}px`;
    if (width < 420) element.setAttribute("data-narrow", "true");
    else element.removeAttribute("data-narrow");
    element.style.left = `${Math.max(12, Math.min(rect.left, window.innerWidth - element.offsetWidth - 12))}px`;
    const above = rect.top - element.offsetHeight - 8;
    element.style.top = `${above >= 8 ? above : Math.min(rect.bottom + 8, window.innerHeight - element.offsetHeight - 8)}px`;
  }, [open, inputId, options.length, query]);

  useEffect(() => {
    if (!open) return;
    panel.current?.querySelector<HTMLElement>(".dx-option-active")?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex]);

  const selectEntry = (picked: SlashEntry | undefined) => {
    if (!picked) return;
    if (picked.kind === "template") onPick(picked.template);
    else if (picked.kind === "skill") onSkill(picked.name);
    else if (picked.mcp.status === "ready") onMcp?.(picked.mcp);
    else onOpenMcp?.(picked.mcp);
  };

  useEffect(() => {
    if (!open) return;
    const input = document.getElementById(inputId);
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeKeyEvent(event)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        onClose();
        input?.focus();
        return;
      }
      if (event.target !== input && !panel.current?.contains(event.target as Node)) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        if (options.length === 0) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        setActiveIndex((current) => (current + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        if (options.length === 0) {
          if (event.key === "Enter") {
            event.preventDefault();
            event.stopImmediatePropagation();
          }
          return;
        }
        event.preventDefault();
        event.stopImmediatePropagation();
        selectEntry(options[Math.min(activeIndex, options.length - 1)]);
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (panel.current?.contains(target)) return;
      onClose();
    };
    // Capture: the composer's own Enter handler must not send the message.
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    // A click in the embedded editor moves focus into its own window.
    window.addEventListener("blur", onClose);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("blur", onClose);
    };
  }, [open, inputId, onClose, onPick, onSkill, onMcp, onOpenMcp, options, activeIndex]);

  if (!open || typeof document === "undefined") return null;
  const host = document.getElementById("dx-layers");
  if (!host) return null;

  const hasAny = templates.length || skills.length || mcpServers.some((s) => s.config.enabled && s.status !== "disabled");

  return createPortal(
    <div ref={panel} className="dx-menu dx-skill-command-menu" role="listbox" aria-label={t("dx.composer.slashAria")}>
      {options.length > 0 ? (
        options.map((entry, index) => {
          if (entry.kind === "template") {
            const { template } = entry;
            const checked = template.id === selectedId;
            return (
              <button
                key={`template:${template.id}`}
                type="button"
                role="option"
                aria-label={template.name}
                className={index === activeIndex ? "dx-option-active" : undefined}
                aria-selected={index === activeIndex || checked}
                data-act="skill-select"
                data-id={template.id}
                onMouseEnter={() => setActiveIndex(index)}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => onPick(template)}
              >
                <FileIcon ext="pptx" size={16} />
                <strong className="dx-slash-name">{renderHighlighted(template.name, needle)}</strong>
                <span className="dx-slash-desc">{t("dx.composer.createPresentation")}</span>
                {checked ? <Icon name="Check" size={14} /> : <span className="dx-slash-meta">PPT</span>}
              </button>
            );
          }
          if (entry.kind === "skill") {
            const { skill, name } = entry;
            const checked = selectedSkills.includes(name);
            return (
              <button
                key={`skill:${name}`}
                type="button"
                role="option"
                aria-label={name}
                data-act="agent-skill-select"
                data-id={name}
                className={index === activeIndex ? "dx-option-active" : undefined}
                aria-selected={checked}
                onMouseEnter={() => setActiveIndex(index)}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => onSkill(name)}
              >
                <SkillGlyph />
                <strong className="dx-slash-name">{renderHighlighted(name, needle)}</strong>
                <span className="dx-slash-desc" title={skill.description}>{renderHighlighted(skill.description, needle)}</span>
                {checked ? <Icon name="Check" size={14} /> : <span className="dx-slash-meta">Skill</span>}
              </button>
            );
          }
          const { mcp } = entry;
          const isReady = mcp.status === "ready";
          const checked = isReady && selectedMcpIds.includes(mcp.config.id);
          const desc =
            mcp.config.transport === "http"
              ? mcp.config.url
              : mcp.config.transport === "stdio"
                ? [mcp.config.command, ...mcp.config.args].join(" ")
                : (mcp.config.vaults.map((v) => v.name).join(", ") || t("mcp.builtin"));
          const meta = isReady ? `${mcp.toolCount} ${t("mcp.tools")}` : t(`mcp.${mcp.status}`);
          return (
            <button
              key={`mcp:${mcp.config.id}`}
              type="button"
              role="option"
              aria-label={mcp.config.name}
              data-act={isReady ? "mcp-slash-select" : "mcp-slash-open"}
              data-id={mcp.config.id}
              data-mcp-inactive={isReady ? undefined : "true"}
              className={index === activeIndex ? "dx-option-active" : undefined}
              aria-selected={checked}
              onMouseEnter={() => setActiveIndex(index)}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => selectEntry(entry)}
            >
              <Plug className="dx-slash-icon" size={15} strokeWidth={1.5} aria-hidden="true" />
              <strong className="dx-slash-name">{renderHighlighted(mcp.config.name, needle)}</strong>
              <span className="dx-slash-desc" title={desc}>{desc}</span>
              {checked ? <Icon name="Check" size={14} /> : <span className="dx-slash-meta">{meta}</span>}
            </button>
          );
        })
      ) : (
        <p>{t(hasAny ? "dx.composer.slashNoMatch" : "dx.composer.slashEmpty")}</p>
      )}
      <button type="button" className="dx-skill-manage" data-act="skill-manage" onClick={onManage}>
        <Icon name="Plus" size={14} />
        {t(templates.length ? "dx.composer.manageTemplates" : "dx.composer.addTemplate")}
      </button>
    </div>,
    host,
  );
}
