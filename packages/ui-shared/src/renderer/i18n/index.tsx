import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { en } from "./en";
import { homeEn, homeZh } from "./home";
import { shellAgentEn, shellAgentZh } from "./shellAgent";
import { shellComposerEn, shellComposerZh } from "./shellComposer";
import { shellDocumentReviewEn, shellDocumentReviewZh } from "./shellDocumentReview";
import { shellImageHomeEn, shellImageHomeZh } from "./shellImageHome";
import { shellServicesEn, shellServicesZh } from "./shellServices";
import { shellWorkspaceEn, shellWorkspaceZh } from "./shellWorkspace";
import { shellSettingsPageEn, shellSettingsPageZh } from "./shellSettingsPage";
import { shellSidebarEn, shellSidebarZh } from "./shellSidebar";
import { zh } from "./zh";

import de from "./de.json" with { type: "json" };
import es from "./es.json" with { type: "json" };
import fr from "./fr.json" with { type: "json" };
import ja from "./ja.json" with { type: "json" };

export const localeNames = { zh: "简体中文", en: "English", ja: "日本語", de: "Deutsch", es: "Español", fr: "Français" } as const;
export type Locale = keyof typeof localeNames;
export const localeTags = { zh: "zh-CN", en: "en-US", ja: "ja-JP", de: "de-DE", es: "es-ES", fr: "fr-FR" } as const;
export function isLocale(value: string | null): value is Locale {
  return value !== null && Object.prototype.hasOwnProperty.call(localeNames, value);
}
type Dictionary = Record<string, string>;
const dictionaries: Record<Locale, Dictionary> = {
  de, es, fr, ja,
  en: { ...en, ...homeEn, ...shellComposerEn, ...shellImageHomeEn, ...shellAgentEn, ...shellServicesEn, ...shellWorkspaceEn, ...shellSettingsPageEn, ...shellSidebarEn, ...shellDocumentReviewEn },
  zh: { ...zh, ...homeZh, ...shellComposerZh, ...shellImageHomeZh, ...shellAgentZh, ...shellServicesZh, ...shellWorkspaceZh, ...shellSettingsPageZh, ...shellSidebarZh, ...shellDocumentReviewZh },
};

export const LOCALE_STORAGE_KEY = "officedex.locale";

export function detectLocale(preferences = typeof navigator === "undefined" ? [] : [...navigator.languages, navigator.language]): Locale {
  for (const tag of preferences) {
    const base = tag?.toLowerCase().split(/[-_]/)[0];
    if (isLocale(base)) return base;
  }
  return "en";
}

function readStoredLocale(): Locale | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const stored = localStorage.getItem(LOCALE_STORAGE_KEY);
    return isLocale(stored) ? stored : null;
  } catch {
    return null;
  }
}

function persistLocale(locale: Locale): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  } catch {
    // Ignore storage failures (private mode, quota): the in-memory choice still applies.
  }
}

type LocaleContextValue = {
  locale: Locale;
  setLocale: (next: Locale) => void;
};

const LocaleContext = createContext<LocaleContextValue>({ locale: detectLocale(), setLocale: () => {} });

export function LocaleProvider({ value, children }: { value?: Locale; children: ReactNode }) {
  const [stateLocale, setStateLocale] = useState<Locale>(() => readStoredLocale() ?? detectLocale());
  useEffect(() => {
    if (value) return;
    const sync = (event: StorageEvent) => {
      if (event.key === LOCALE_STORAGE_KEY || event.key === null) setStateLocale(readStoredLocale() ?? detectLocale());
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [value]);

  const setLocale = useCallback((next: Locale) => {
    setStateLocale(next);
    persistLocale(next);
  }, []);

  // `value` forces a fixed locale (used by tests/embeds) and disables switching.
  const locale = value ?? stateLocale;
  const contextValue = useMemo<LocaleContextValue>(() => ({ locale, setLocale }), [locale, setLocale]);

  return <LocaleContext.Provider value={contextValue}>{children}</LocaleContext.Provider>;
}

export function useLocale(): Locale {
  return useContext(LocaleContext).locale;
}

export function useSetLocale(): (next: Locale) => void {
  return useContext(LocaleContext).setLocale;
}

export function getCurrentLocale(): Locale {
  return readStoredLocale() ?? detectLocale();
}

export function translate(key: string, vars?: Record<string, string | number>, locale: Locale = getCurrentLocale()): string {
  const raw = dictionaries[locale][key] ?? dictionaries.en[key] ?? key;
  if (!vars) return raw;
  return Object.entries(vars).reduce((acc, [name, value]) => acc.replaceAll(`{${name}}`, String(value)), raw);
}

export function useT(): (key: string, vars?: Record<string, string | number>) => string {
  const locale = useLocale();
  return useMemo(() => (key: string, vars?: Record<string, string | number>) => translate(key, vars, locale), [locale]);
}

export { en, zh };
