import { useT } from "@officedex/ui-shared/i18n";
import type { PptxTemplateAssetSummary } from "../../shared/pptxTemplates";
import type { WorkflowStarterFill } from "../composer/Composer";
import { templateReferenceOf } from "../composer/templateReference";
import { Icon } from "../kit/Icon";
import { openMenu } from "../kit/layers";
import { usePort } from "../port/PortContext";
import { openSkills, readyTemplates, useTemplateLibrary } from "../skills/templateLibrary";
import { useShell } from "../state/ShellContext";

type WorkflowId = "research-report" | "doc-to-deck" | "sheet-data-analysis" | "ppt-template";

interface SkillWorkflowCard {
  id: Exclude<WorkflowId, "ppt-template">;
  kind: "skill";
  skillName: string;
  titleKey: string;
  descKey: string;
  promptKey: string;
  placeholderKey: string;
}

const SKILL_WORKFLOWS: readonly SkillWorkflowCard[] = [
  {
    id: "research-report",
    kind: "skill",
    skillName: "research-report",
    titleKey: "dx.workflow.research.title",
    descKey: "dx.workflow.research.desc",
    promptKey: "dx.workflow.research.prompt",
    placeholderKey: "dx.workflow.research.placeholder",
  },
  {
    id: "doc-to-deck",
    kind: "skill",
    skillName: "doc-to-deck",
    titleKey: "dx.workflow.deck.title",
    descKey: "dx.workflow.deck.desc",
    promptKey: "dx.workflow.deck.prompt",
    placeholderKey: "dx.workflow.deck.placeholder",
  },
  {
    id: "sheet-data-analysis",
    kind: "skill",
    skillName: "sheet-data-analysis",
    titleKey: "dx.workflow.sheet.title",
    descKey: "dx.workflow.sheet.desc",
    promptKey: "dx.workflow.sheet.prompt",
    placeholderKey: "dx.workflow.sheet.placeholder",
  },
];

function HoverArrow() {
  return (
    <svg
      className="dx-workflow-arrow"
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M7 17 17 7" />
      <path d="M7 7h10v10" />
    </svg>
  );
}

/**
 * Full-bleed editorial paper miniatures — low-saturation neutral surfaces with
 * restrained single-hue accents so the four cards feel native to OfficeDex.
 */
function WorkflowIllustration({ id }: { id: WorkflowId }) {
  if (id === "research-report") {
    return (
      <svg className="dx-workflow-svg" viewBox="0 0 220 118" aria-hidden="true">
        <rect x="46" y="22" width="132" height="106" rx="7" fill="var(--dx-shade-07)" />
        <rect x="44" y="18" width="132" height="108" rx="7" fill="var(--dx-surface)" stroke="var(--dx-line)" strokeWidth="0.9" />
        <rect x="58" y="31" width="30" height="3.5" rx="1.75" fill="var(--dx-workflow-word)" fillOpacity="0.72" />
        <rect x="58" y="40" width="76" height="5" rx="2.5" fill="var(--dx-text)" fillOpacity="0.72" />
        <rect x="58" y="50" width="98" height="3" rx="1.5" fill="var(--dx-muted)" fillOpacity="0.3" />
        <rect x="58" y="57" width="84" height="3" rx="1.5" fill="var(--dx-muted)" fillOpacity="0.22" />
        <rect x="58" y="69" width="104" height="38" rx="4" fill="var(--dx-canvas)" stroke="var(--dx-line)" strokeWidth="0.75" />
        <rect x="58" y="69" width="104" height="11" rx="4" fill="var(--dx-workflow-word)" fillOpacity="0.08" />
        <line x1="58" y1="80" x2="162" y2="80" stroke="var(--dx-line)" strokeWidth="0.7" />
        <line x1="58" y1="93" x2="162" y2="93" stroke="var(--dx-line)" strokeWidth="0.6" />
        <line x1="94" y1="69" x2="94" y2="107" stroke="var(--dx-line)" strokeWidth="0.6" />
        <line x1="128" y1="69" x2="128" y2="107" stroke="var(--dx-line)" strokeWidth="0.6" />
        <rect x="64" y="73" width="22" height="3" rx="1.5" fill="var(--dx-workflow-word)" fillOpacity="0.55" />
        <rect x="100" y="73" width="20" height="3" rx="1.5" fill="var(--dx-muted)" fillOpacity="0.35" />
        <rect x="134" y="73" width="20" height="3" rx="1.5" fill="var(--dx-muted)" fillOpacity="0.35" />
        <rect x="64" y="85" width="18" height="3" rx="1.5" fill="var(--dx-muted)" fillOpacity="0.32" />
        <rect x="100" y="85" width="22" height="3" rx="1.5" fill="var(--dx-workflow-word)" fillOpacity="0.45" />
        <rect x="134" y="85" width="16" height="3" rx="1.5" fill="var(--dx-muted)" fillOpacity="0.26" />
        <rect x="64" y="98" width="20" height="3" rx="1.5" fill="var(--dx-muted)" fillOpacity="0.28" />
        <rect x="100" y="98" width="14" height="3" rx="1.5" fill="var(--dx-muted)" fillOpacity="0.24" />
        <rect x="134" y="98" width="21" height="3" rx="1.5" fill="var(--dx-workflow-word)" fillOpacity="0.35" />
        <rect x="150" y="27" width="38" height="16" rx="8" fill="var(--dx-shade-07)" />
        <rect x="148" y="25" width="38" height="16" rx="8" fill="var(--dx-surface)" stroke="var(--dx-line)" strokeWidth="0.8" />
        <circle cx="157" cy="33" r="2.6" fill="var(--dx-workflow-word)" fillOpacity="0.78" />
        <rect x="163" y="31.5" width="16" height="3" rx="1.5" fill="var(--dx-muted)" fillOpacity="0.45" />
      </svg>
    );
  }
  if (id === "doc-to-deck") {
    return (
      <svg className="dx-workflow-svg" viewBox="0 0 220 118" aria-hidden="true">
        <g transform="rotate(-4 52 72)" opacity="0.85">
          <rect x="26" y="24" width="66" height="82" rx="6" fill="var(--dx-surface)" stroke="var(--dx-line)" strokeWidth="0.9" />
          <rect x="35" y="35" width="32" height="3.5" rx="1.75" fill="var(--dx-muted)" fillOpacity="0.42" />
          <rect x="35" y="44" width="46" height="2.5" rx="1.25" fill="var(--dx-muted)" fillOpacity="0.24" />
          <rect x="35" y="51" width="40" height="2.5" rx="1.25" fill="var(--dx-muted)" fillOpacity="0.2" />
          <rect x="35" y="60" width="46" height="22" rx="3" fill="var(--dx-canvas)" stroke="var(--dx-line)" strokeWidth="0.6" />
        </g>
        <rect x="66" y="22" width="128" height="76" rx="7" fill="var(--dx-shade-07)" />
        <rect x="64" y="18" width="128" height="76" rx="7" fill="var(--dx-surface)" stroke="var(--dx-line)" strokeWidth="0.95" />
        <rect x="76" y="30" width="24" height="3" rx="1.5" fill="var(--dx-workflow-slides)" fillOpacity="0.78" />
        <rect x="76" y="38" width="70" height="5" rx="2.5" fill="var(--dx-text)" fillOpacity="0.72" />
        <rect x="76" y="50" width="48" height="34" rx="4" fill="var(--dx-workflow-slides)" fillOpacity="0.07" stroke="var(--dx-workflow-slides)" strokeOpacity="0.22" strokeWidth="0.75" />
        <rect x="84" y="68" width="7" height="10" rx="1.5" fill="var(--dx-workflow-slides)" fillOpacity="0.45" />
        <rect x="95" y="61" width="7" height="17" rx="1.5" fill="var(--dx-workflow-slides)" fillOpacity="0.65" />
        <rect x="106" y="56" width="7" height="22" rx="1.5" fill="var(--dx-workflow-slides)" fillOpacity="0.82" />
        <rect x="132" y="52" width="46" height="4" rx="2" fill="var(--dx-muted)" fillOpacity="0.36" />
        <rect x="132" y="61" width="40" height="3" rx="1.5" fill="var(--dx-muted)" fillOpacity="0.24" />
        <rect x="132" y="69" width="44" height="3" rx="1.5" fill="var(--dx-muted)" fillOpacity="0.24" />
        <rect x="132" y="77" width="30" height="3" rx="1.5" fill="var(--dx-muted)" fillOpacity="0.18" />
        <rect x="84" y="100" width="24" height="10" rx="2.5" fill="var(--dx-surface)" stroke="var(--dx-workflow-slides)" strokeOpacity="0.55" strokeWidth="0.9" />
        <rect x="114" y="100" width="24" height="10" rx="2.5" fill="var(--dx-surface)" stroke="var(--dx-line)" strokeWidth="0.8" />
        <rect x="144" y="100" width="24" height="10" rx="2.5" fill="var(--dx-surface)" stroke="var(--dx-line)" strokeWidth="0.8" />
      </svg>
    );
  }
  if (id === "sheet-data-analysis") {
    return (
      <svg className="dx-workflow-svg" viewBox="0 0 220 118" aria-hidden="true">
        <rect x="28" y="20" width="168" height="92" rx="7" fill="var(--dx-shade-07)" />
        <rect x="26" y="16" width="168" height="92" rx="7" fill="var(--dx-surface)" stroke="var(--dx-line)" strokeWidth="0.9" />
        <rect x="38" y="27" width="44" height="22" rx="4" fill="var(--dx-workflow-sheet)" fillOpacity="0.08" stroke="var(--dx-workflow-sheet)" strokeOpacity="0.24" strokeWidth="0.75" />
        <rect x="44" y="33" width="16" height="2.5" rx="1.25" fill="var(--dx-muted)" fillOpacity="0.4" />
        <rect x="44" y="39.5" width="26" height="4.5" rx="2" fill="var(--dx-workflow-sheet)" fillOpacity="0.78" />
        <rect x="88" y="27" width="44" height="22" rx="4" fill="var(--dx-canvas)" stroke="var(--dx-line)" strokeWidth="0.7" />
        <rect x="94" y="33" width="18" height="2.5" rx="1.25" fill="var(--dx-muted)" fillOpacity="0.35" />
        <rect x="94" y="39.5" width="24" height="4.5" rx="2" fill="var(--dx-text)" fillOpacity="0.55" />
        <rect x="138" y="27" width="44" height="22" rx="4" fill="var(--dx-canvas)" stroke="var(--dx-line)" strokeWidth="0.7" />
        <rect x="144" y="33" width="14" height="2.5" rx="1.25" fill="var(--dx-muted)" fillOpacity="0.35" />
        <rect x="144" y="39.5" width="28" height="4.5" rx="2" fill="var(--dx-text)" fillOpacity="0.45" />
        <rect x="38" y="57" width="68" height="40" rx="4" fill="var(--dx-canvas)" stroke="var(--dx-line)" strokeWidth="0.7" />
        <line x1="38" y1="70" x2="106" y2="70" stroke="var(--dx-line)" strokeWidth="0.65" />
        <line x1="38" y1="83" x2="106" y2="83" stroke="var(--dx-line)" strokeWidth="0.65" />
        <line x1="72" y1="57" x2="72" y2="97" stroke="var(--dx-line)" strokeWidth="0.65" />
        <rect x="44" y="62.5" width="20" height="2.5" rx="1.25" fill="var(--dx-muted)" fillOpacity="0.38" />
        <rect x="78" y="62.5" width="20" height="2.5" rx="1.25" fill="var(--dx-muted)" fillOpacity="0.3" />
        <rect x="44" y="75.5" width="16" height="2.5" rx="1.25" fill="var(--dx-muted)" fillOpacity="0.3" />
        <rect x="78" y="75.5" width="22" height="2.5" rx="1.25" fill="var(--dx-workflow-sheet)" fillOpacity="0.55" />
        <rect x="44" y="88.5" width="18" height="2.5" rx="1.25" fill="var(--dx-muted)" fillOpacity="0.28" />
        <rect x="78" y="88.5" width="16" height="2.5" rx="1.25" fill="var(--dx-muted)" fillOpacity="0.26" />
        <rect x="114" y="57" width="68" height="40" rx="4" fill="var(--dx-canvas)" stroke="var(--dx-line)" strokeWidth="0.7" />
        <path d="M122 89 L136 81 L150 84 L164 69 L175 65" fill="none" stroke="var(--dx-workflow-sheet)" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M122 89 L136 81 L150 84 L164 69 L175 65 L175 92 L122 92 Z" fill="var(--dx-workflow-sheet)" fillOpacity="0.1" />
        <circle cx="164" cy="69" r="2.6" fill="var(--dx-surface)" stroke="var(--dx-workflow-sheet)" strokeWidth="1.5" />
      </svg>
    );
  }
  return (
    <svg className="dx-workflow-svg" viewBox="0 0 220 118" aria-hidden="true">
      <g transform="rotate(3.5 128 66)">
        <rect x="52" y="20" width="128" height="78" rx="7" fill="var(--dx-surface)" stroke="var(--dx-line)" strokeWidth="0.9" opacity="0.88" />
        <rect x="52" y="20" width="128" height="14" rx="7" fill="var(--dx-workflow-template)" fillOpacity="0.12" />
      </g>
      <rect x="40" y="26" width="132" height="80" rx="7" fill="var(--dx-shade-07)" />
      <rect x="38" y="22" width="132" height="80" rx="7" fill="var(--dx-surface)" stroke="var(--dx-line)" strokeWidth="0.95" />
      <rect x="50" y="33" width="10" height="10" rx="2.5" fill="var(--dx-workflow-template)" fillOpacity="0.22" />
      <circle cx="55" cy="38" r="2.2" fill="var(--dx-workflow-template)" fillOpacity="0.85" />
      <rect x="66" y="36" width="44" height="4" rx="2" fill="var(--dx-text)" fillOpacity="0.65" />
      <rect x="50" y="51" width="52" height="39" rx="4" fill="var(--dx-workflow-template)" fillOpacity="0.08" stroke="var(--dx-workflow-template)" strokeOpacity="0.26" strokeWidth="0.8" strokeDasharray="3 2.5" />
      <rect x="110" y="52" width="48" height="5" rx="2.5" fill="var(--dx-text)" fillOpacity="0.55" />
      <rect x="110" y="63" width="44" height="3" rx="1.5" fill="var(--dx-muted)" fillOpacity="0.32" />
      <rect x="110" y="71" width="38" height="3" rx="1.5" fill="var(--dx-muted)" fillOpacity="0.24" />
      <rect x="110" y="81" width="24" height="7" rx="3.5" fill="var(--dx-workflow-template)" fillOpacity="0.18" />
    </svg>
  );
}

/**
 * Home starter workflows — four clickable workflow cards backed by the real
 * built-in Office skills (`research-report`, `doc-to-deck`, `sheet-data-analysis`)
 * and the user's learned PPT template library.
 *
 * Collapses inline into a slim single-row bar on Home (persisted via
 * `featuresVisible`), keeping the sidebar footer free of global flyout chrome.
 */
export function FeatureHighlights({
  collapsed,
  onToggle,
  onFillWorkflow,
}: {
  collapsed: boolean;
  onToggle: () => void;
  onFillWorkflow: (starter: WorkflowStarterFill) => void;
}) {
  const t = useT();
  const port = usePort();
  const { state, dispatch } = useShell();
  const { snapshot } = useTemplateLibrary(port);
  const ready = readyTemplates(snapshot);

  const fillTemplate = (template: PptxTemplateAssetSummary) => {
    const reference = templateReferenceOf(template);
    onFillWorkflow({
      token: {
        kind: "template",
        id: reference.id,
        label: reference.name,
        version: reference.version,
        localAssetDir: reference.localAssetDir,
      },
      prompt: t("dx.workflow.template.prompt"),
      selectSubstring: t("dx.workflow.template.placeholder"),
    });
  };

  if (collapsed) {
    return (
      <section
        className="dx-home-section dx-feature-highlights dx-feature-highlights--collapsed"
        id="dx-feature-highlights"
        data-collapsed="true"
        aria-label={t("dx.features.title")}
      >
        <div className="dx-workflow-collapsed-bar">
          <div className="dx-workflow-collapsed-copy">
            <h2>{t("dx.features.title")}</h2>
            <span className="dx-workflow-collapsed-summary">{t("dx.features.collapsedSummary")}</span>
          </div>
          <button
            type="button"
            className="dx-workflow-toggle"
            aria-expanded="false"
            aria-controls="dx-workflow-grid"
            aria-label={t("dx.features.expand")}
            data-act="toggle-features"
            onClick={onToggle}
          >
            <span>{t("dx.features.expand")}</span>
            <Icon name="ChevronDown" size={14} />
          </button>
        </div>
      </section>
    );
  }

  const templateTitle = t("dx.workflow.template.title");
  const templateDesc = ready.length > 0
    ? t("dx.workflow.template.descReady", { count: ready.length })
    : t("dx.workflow.template.descEmpty");

  return (
    <section
      className="dx-home-section dx-feature-highlights"
      id="dx-feature-highlights"
      data-collapsed="false"
      aria-label={t("dx.features.title")}
    >
      <div className="dx-section-heading">
        <h2>{t("dx.features.title")}</h2>
        <button
          type="button"
          className="dx-workflow-toggle"
          aria-expanded="true"
          aria-controls="dx-workflow-grid"
          aria-label={t("dx.features.collapse")}
          title={t("dx.features.collapse")}
          data-act="hide-features"
          onClick={onToggle}
        >
          <span>{t("dx.features.collapse")}</span>
          <Icon name="ChevronUp" size={14} />
        </button>
      </div>
      <div className="dx-highlights" id="dx-workflow-grid">
        {SKILL_WORKFLOWS.map((card) => {
          const title = t(card.titleKey);
          const desc = t(card.descKey);
          return (
            <button
              key={card.id}
              type="button"
              className="dx-highlight dx-workflow-card"
              data-act="workflow-card"
              data-id={card.id}
              onClick={() =>
                onFillWorkflow({
                  token: { kind: "skill", id: card.skillName, label: card.skillName },
                  prompt: t(card.promptKey),
                  selectSubstring: t(card.placeholderKey),
                })
              }
            >
              <span className="dx-thumb dx-workflow-thumb">
                <WorkflowIllustration id={card.id} />
              </span>
              <span className="dx-workflow-body">
                <span className="dx-workflow-head">
                  <span className="dx-title" title={title}>
                    {title}
                  </span>
                  <HoverArrow />
                </span>
                <span className="dx-subtitle dx-workflow-desc">{desc}</span>
              </span>
            </button>
          );
        })}

        <button
          type="button"
          className="dx-highlight dx-workflow-card"
          data-act="workflow-card"
          data-id="ppt-template"
          aria-haspopup={ready.length > 1 ? "menu" : undefined}
          onClick={(event) => {
            if (ready.length === 0) {
              openSkills(state, dispatch, "ppt-templates");
              return;
            }
            if (ready.length === 1) {
              fillTemplate(ready[0]!);
              return;
            }
            openMenu(
              event.currentTarget,
              [
                ...ready.map((template) => ({
                  label: template.name,
                  onSelect: () => fillTemplate(template),
                })),
                "-",
                {
                  label: t("dx.workflow.template.manage"),
                  onSelect: () => openSkills(state, dispatch, "ppt-templates"),
                },
              ],
              {
                label: t("dx.workflow.template.menuAria"),
                heading: t("home.localTemplates"),
              },
            );
          }}
        >
          <span className="dx-thumb dx-workflow-thumb">
            <WorkflowIllustration id="ppt-template" />
          </span>
          <span className="dx-workflow-body">
            <span className="dx-workflow-head">
              <span className="dx-title" title={templateTitle}>
                {templateTitle}
              </span>
              <HoverArrow />
            </span>
            <span className="dx-subtitle dx-workflow-desc">{templateDesc}</span>
          </span>
        </button>
      </div>
    </section>
  );
}
