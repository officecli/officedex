<div align="center">

<img src="../../build/icon.png" alt="Logo der quelloffenen KI-Desktop-App OfficeDex" width="64" />

# OfficeDex

**Kostenlose, quelloffene Alternative zu Microsoft Office.** Die KI-Office-Suite für macOS und Windows bearbeitet Word (.docx), Excel (.xlsx) und PowerPoint (.pptx) ohne installiertes Microsoft Office.

Der OfficeDex-Desktop-Arbeitsbereich steht unter der GPL-3.0-only. Für die mitgelieferte OfficeCLI-Engine und die integrierten Editorkomponenten gelten eigene Lizenzen (siehe [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md)).

<p align="center">
  <a href="../../LICENSE"><img src="https://img.shields.io/github/license/officecli/officedex?label=license" alt="GPL-3.0" /></a>
  <a href="https://github.com/officecli/officedex/releases/latest"><img src="https://img.shields.io/github/v/release/officecli/officedex" alt="Download · GitHub Releases" /></a>
  <a href="https://github.com/officecli/officedex/releases"><img src="https://img.shields.io/github/downloads/officecli/officedex/total" alt="OfficeDex · GitHub Downloads" /></a>
  <a href="https://github.com/officecli/officedex/stargazers"><img src="https://img.shields.io/github/stars/officecli/officedex?style=flat" alt="OfficeDex · GitHub Stars" /></a>
  <a href="https://x.com/officecli"><img src="https://img.shields.io/badge/X-%40officecli-111111?logo=x" alt="@officecli on X" /></a>
</p>

<p align="center">
  <a href="../../README.md">English</a> · <a href="./README.zh-CN.md">简体中文</a> · <a href="./README.zh-TW.md">繁體中文</a> · <a href="./README.ja.md">日本語</a> · <a href="./README.ko.md">한국어</a> · <b>Deutsch</b> · <a href="./README.fr.md">Français</a> · <a href="./README.es.md">Español</a> · <a href="./README.pt-BR.md">Português</a>
</p>

[Download](#download-und-erste-schritte) · [Demos](#demos) · [Modelle und Datenschutz](#unterstützte-ki-modelle-und-anbieter-byok-und-hosting) · [OfficeCLI und Skills](#officecli-und-integrierte-skills) · [Anleitungen](#praxisleitfäden-und-diskussionen) · [FAQ](#häufige-fragen) · [Website](https://officedex.ai/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_de_header) · [OfficeCLI](https://officecli.io/officecli/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_de_cli) · [Datenschutz](../../PRIVACY.md)

</div>

<img src="../screenshots/officedex-powerpoint-workspace.webp" alt="OfficeDex mit neun Folien zum Designsystem und offenen Word- und Excel-Tabs" width="100%" />

Mit OfficeDex arbeiten Sie vorrangig lokal. Die Desktop-App nutzt OfficeCLI. Öffnen Sie eine vorhandene Datei oder lassen Sie Dex einen Entwurf erstellen. Ihr Team kann die OOXML-Datei direkt weiterbearbeiten.

- **Ein Fenster:** Wechseln Sie zwischen Briefing, Umsatztabelle und Präsentation.
- **Gezielt ändern:** Markieren Sie einen Absatz, eine Folie oder einen Zellbereich und beschreiben Sie die Änderung.
- **Modellwahl:** Nutzen Sie eigene Schlüssel, lokale Modelle oder den optionalen Hostingdienst.

**[macOS](https://github.com/officecli/officedex/releases/latest) · [Windows](https://officedex.ai/download/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_de_download)**

## Demos

**Visueller Kontext und interaktive Planung:** Fügen Sie Screenshots ein oder hängen Sie Unterlagen an. Verfolgen Sie die Schritte live, beantworten Sie Rückfragen und passen Sie den Plan an. Die Animationen zeigen die einzelnen Schritte anhand echter Bildschirmaufnahmen.

### 1 · PowerPoint (.pptx) — Präsentationen erstellen, umgestalten und bearbeiten

<table>
<tr>
<td width="62%">
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="../screenshots/officedex-powerpoint-workspace.webp" />
  <img src="../screenshots/officedex-pptx-demo.webp" alt="Vier Schritte durch die neun PowerPoint-Folien von Design System (.pptx) mit geöffneten Word- und Excel-Tabs in OfficeDex" width="100%" />
</picture>
</td>
<td>

> Erstelle neun Folien aus dem Briefing. Behalte Schrift und Farben der Vorlage bei und gestalte die Titelfolie neu.

Wechseln Sie zwischen Quellen und Präsentation, prüfen Sie die Reihenfolge und verfeinern Sie die Titelfolie. Text und Formen bleiben in PowerPoint bearbeitbar.

[Screenshot in Originalgröße](../screenshots/officedex-powerpoint-workspace.webp)

</td>
</tr>
</table>

### 2 · Word (.docx) — Einzelne Stellen ändern und per Klick zurücksetzen

<table>
<tr>
<td width="62%">
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="../screenshots/officedex-word-ai-edit.webp" />
  <img src="../screenshots/officedex-word-demo.webp" alt="Dex macht aus dem Absatz Next step in Word (.docx) eine Checkliste mit vier Punkten. Ein Klick macht die Änderung rückgängig" width="100%" />
</picture>
</td>
<td>

> Ersetze den Satz unter Next step durch eine Checkliste. Lass das übrige Briefing unverändert.

Dex trägt vier Punkte ein. Entscheidung, Begründung und Umfang bleiben erhalten. **Undo** macht die Änderung rückgängig.

[Screenshot in Originalgröße](../screenshots/officedex-word-ai-edit.webp)

</td>
</tr>
</table>

### 3 · Excel (.xlsx) — Tabellen bearbeiten, Daten analysieren und Formeln nutzen

<table>
<tr>
<td width="62%">
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="../screenshots/officedex-excel-ai-formulas.webp" />
  <img src="../screenshots/officedex-excel-demo.webp" alt="Dex berechnet neben dem monatlichen Säulendiagramm in Excel mit =B2-C2 bis =B7-C7 die Umsatzdifferenz von 650 US-Dollar im Juni" width="100%" />
</picture>
</td>
<td>

> In welchem Monat war der Umsatzunterschied zwischen Onlineshop und Filiale am größten? Ergänze D1:D7 um die Spalte Gap USD mit Formeln.

Markieren Sie den Umsatzbereich. Im Juni beträgt die Differenz **650 US-Dollar**. Die Formeln `=B2-C2` bis `=B7-C7` neben dem Diagramm rechnen bei Änderungen neu.

[Screenshot in Originalgröße](../screenshots/officedex-excel-ai-formulas.webp)

</td>
</tr>
</table>

## Download und erste Schritte

| Plattform | Installationsdatei | Installation |
| --- | --- | --- |
| [macOS 13+](https://github.com/officecli/officedex/releases/latest) | `OfficeDex-x.y.z-mac-arm64.dmg` (Apple Silicon) / `OfficeDex-x.y.z-mac-x64.dmg` (Intel) | Mit Developer ID signiert und von Apple notarisiert. Ziehen Sie OfficeDex in den Ordner „Programme“. |
| Windows | [officedex.ai/download/](https://officedex.ai/download/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_de_download) | Aktuell verfügbare Windows-Versionen und Installationshinweise finden Sie auf der Downloadseite. |

Öffnen Sie eine lokale Datei und wählen Sie für KI-Aufgaben in den Einstellungen ein Modell. Es gibt kein offizielles Linux-Installationspaket. Die Laufzeitvoraussetzungen der Desktop-App stehen in [CONTRIBUTING.md](../../CONTRIBUTING.md).

## Unterstützte KI-Modelle und Anbieter (BYOK und Hosting)

Für BYOK geben Sie Endpunkt, Schlüssel und Modell in den Einstellungen an. Die optionale Hosted Runtime erfordert keinen eigenen Schlüssel, kann aber Guthaben verbrauchen. Die Tabelle gilt bei deaktiviertem App-Proxy.

| Verbindung | Chat und Bearbeitung | Generierung mit OfficeCLI | Verbindungspfad |
| --- | --- | --- | --- |
| Hosted Runtime | Ja | Ja | Offizieller Hosting-Proxy |
| OpenAI-kompatibel mit BYOK (OpenAI, DeepSeek, Kimi/Moonshot, Qwen, OpenRouter, Ollama, vLLM, LM Studio) | Ja | Ja (kompatibler Endpunkt) | Direkt |
| OpenAI Responses-Profil | Ja | Ja (über kompatible Schnittstelle) | Direkt |
| Anthropic Messages (Claude) | Ja | Nein | Direkt |
| Natives Azure OpenAI-Profil | Nein | Nein | Derzeit nicht unterstützt |

[Datenschutz](../../PRIVACY.md) · [FAQ](#häufige-fragen)

## OfficeCLI und integrierte Skills

[OfficeCLI](https://officecli.io/officecli/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_de_skills) ist eine separat vertriebene, proprietäre Kommandozeilen-Engine. OfficeDex liefert eine kompatible Version mit. Entwickler und Programmierassistenten wie Claude Code, Codex und Cursor erstellen mit der `officecli` CLI und Agent Skills .docx-, .xlsx- und .pptx-Dateien. Bearbeiten Sie dieselben Dateien anschließend in OfficeDex ohne Konvertierung.

Hängen Sie in OfficeDex ein Briefing an, wählen Sie [`/doc-to-deck`](../../skills/doc-to-deck/SKILL.md) und schreiben Sie: „Erstelle acht Folien für die Geschäftsleitung. Behalte alle Zahlen bei und schließe mit den nächsten Schritten.“

Mit `doc-to-deck` entstehen Folien aus Vorlagen, mit `research-report` Berichte mit Quellenangaben und mit `sheet-data-analysis` Formeln und Diagramme. `grill-me` klärt Anforderungen. Anleitungen für PowerPoint-Design und Animation: [Skills](../../skills/)

Für das Terminal installieren Sie die eigenständige CLI separat von der mitgelieferten OfficeDex-Version des Programms: [officecli/officecli](https://github.com/officecli/officecli)

```bash
npm install -g officecli
officecli new pptx "Team kickoff" --prompt "Create four slides on goals, roles, milestones and next steps." --no-publish
```

## VibeOfficing

- **Format:** Überschriften, Zellen und Folienobjekte direkt bearbeiten.
- **Gedächtnis:** Auf den Dokumentkontext und frühere Entscheidungen im Gespräch zurückgreifen.
- **Agent:** Ziel nennen, Schritte prüfen und bei Bedarf eingreifen oder stoppen.

## Praxisleitfäden und Diskussionen

[OfficeDex-Blog](https://officedex.ai/blog/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_de_blog) · [GitHub Discussions](https://github.com/officecli/officedex/discussions)

**Word**

- [Google Docs nach Word: fünf Layoutprüfungen vor dem Export](https://github.com/officecli/officedex/discussions/79)
- [Gemini nach Word: Chats und Canvas-Entwürfe exportieren](https://github.com/officecli/officedex/discussions/78)
- [Claude nach Word: Stile von Chats, Artifacts und Entwürfen erhalten](https://github.com/officecli/officedex/discussions/76)

**Excel**

- [Google Sheets nach Excel: Cloud-Formeln vor dem Export korrigieren](https://github.com/officecli/officedex/discussions/77)

**PowerPoint**

- [PDF mit KI in bearbeitbare PowerPoint-Folien statt Bilder umwandeln](https://github.com/officecli/officedex/discussions/75)
- [Canva nach PowerPoint: Schriftverschiebungen und gerasterte Diagramme vermeiden](https://github.com/officecli/officedex/discussions/74)
- [Gemini nach PowerPoint: Canvas in zwei Schritten exportieren und prüfen](https://github.com/officecli/officedex/discussions/73)
- [Claude Design nach PowerPoint: Checkliste für die Übergabe bearbeitbarer Folien](https://github.com/officecli/officedex/discussions/72)

## Häufige Fragen

<details>
<summary><b>Ist OfficeDex kostenlos und quelloffen?</b></summary>

Ja. Die Desktop-App steht unter der GPL-3.0. Für mitgelieferte Komponenten gelten eigene Bedingungen. KI-Anbieter und Hostingdienste können Gebühren erheben.

</details>

<details>
<summary><b>Ersetzt OfficeDex Microsoft Office für Word-, Excel- und PowerPoint-Dateien?</b></summary>

Für alltägliche Texte, Berechnungen und Präsentationen ja. Prüfen Sie komplexe Layouts und Spezialfunktionen vor der Übergabe in der Zielanwendung.

</details>

<details>
<summary><b>Wie hängen OfficeDex und OfficeCLI zusammen?</b></summary>

OfficeDex ist die grafische Arbeitsumgebung. Die proprietäre Engine OfficeCLI erzeugt Dokumente und lässt sich separat aktualisieren.

</details>

<details>
<summary><b>Werden meine Daten in die Cloud hochgeladen?</b></summary>

Lokale Bearbeitung erfolgt auf Ihrem Gerät. KI-Anfragen können Anweisungen, Auszüge und Referenzmaterial enthalten. BYOK sendet sie direkt an den Endpunkt, Hosted über den offiziellen Proxy.

</details>

<details>
<summary><b>Kann ich eigene Modelle von OpenAI, Claude, Gemini, DeepSeek oder lokal Ollama nutzen?</b></summary>

Ja, abhängig von Protokoll und Aufgabe. Gemini braucht einen OpenAI-kompatiblen Endpunkt. Claude über Anthropic Messages unterstützt nur Chat und Bearbeitung.

</details>

<details>
<summary><b>Kann ich OfficeDex mit Claude Code, Codex oder Cursor verwenden?</b></summary>

Ja. Lassen Sie den Agenten OfficeCLI mit Agent Skills aufrufen und prüfen Sie die Datei in OfficeDex.

</details>

<details>
<summary><b>Welche Dateiformate werden unterstützt?</b></summary>

Word (.docx), Excel (.xlsx) und PowerPoint (.pptx) lassen sich erstellen und bearbeiten. PDFs dienen als Referenz und sind nicht direkt bearbeitbar.

</details>

<details>
<summary><b>Funktioniert OfficeDex offline?</b></summary>

Lokale Dateien öffnen und bearbeiten Sie auf dem Gerät. KI braucht ein erreichbares, gegebenenfalls lokales Modell. Ohne geprüfte Offline-Konfiguration prüft OfficeCLI die Lizenz standardmäßig auch bei BYOK über die Plattform.

</details>

<details>
<summary><b>Erfasst OfficeDex Nutzungsdaten oder Telemetrie?</b></summary>

Nutzungsstatistiken sind standardmäßig aktiv und mit einer zufälligen Installations-ID sowie nach Anmeldung der Konto-ID verknüpft. Dokumentinhalte, Dateinamen, Prompts und Fehlermeldungen sind ausgeschlossen. Deaktivieren Sie **Einstellungen → Über & Support → Datenschutz** oder wählen Sie beim ersten Start **Abschalten**. [Datenschutz](../../PRIVACY.md)

</details>

<details>
<summary><b>Wie melde ich Fehler oder wünsche mir Funktionen?</b></summary>

Nennen Sie App-Version, Betriebssystem und Schritte zur Reproduktion oder den gewünschten Ablauf. Melden Sie Sicherheitslücken vertraulich. [GitHub Issues](https://github.com/officecli/officedex/issues) · [support@officedex.ai](mailto:support@officedex.ai)

</details>

## Architektur und Entwicklung

```text
Lokaler Arbeitsbereich (.docx / .xlsx / .pptx)
    |
Electron-Desktop-App (React 19, apps/shell) <--> Integrierter Offline Kit Editor
    |
Lokaler Host <--> Mitgelieferte OfficeCLI-Binärdatei (JSON-RPC agent-bridge)
    |
    +--> BYOK (Direkt zum Anbieter)
    |    OpenAI / Anthropic / OpenAI-compatible / Local Ollama
    +--> Hosted Runtime
```

### Aus dem Quellcode starten

**Browser-Oberfläche entwickeln** (Node.js 24): Starten Sie den Vite-Entwicklungsserver der Shell direkt.

```bash
git clone https://github.com/officecli/officedex.git
cd officedex
npm ci
npm run dev:browser
```

**Vollständige Electron-Desktop-App:** Legen Sie nach `npm ci` wie in [CONTRIBUTING.md](../../CONTRIBUTING.md) beschrieben diese vier absoluten Pfade in `.env.desktop.local` fest und starten Sie dann `npm run dev`:

```text
OFFICEDEX_ELECTRON_BINARY
OFFICEDEX_KIT_BINARY
OFFICEDEX_EDITOR_DIST
OFFICEDEX_DEV_USER_DATA_DIR
```

**Prüfungen**

```bash
npm run lint
npm test
npm run test:e2e
```

### Installationspakete bauen

```bash
npm run dist:mac  # macOS
npm run dist:win  # Windows
```

[Mitwirken](../../CONTRIBUTING.md) · [DEVELOPER_ONBOARDING.md](../DEVELOPER_ONBOARDING.md) · [CLAUDE.md](../../CLAUDE.md)

## Datenschutz, Sicherheit und Lizenz

[Datenschutz](../../PRIVACY.md) · [Sicherheit](../../SECURITY.md) · [Änderungsprotokoll](../../CHANGELOG.md) · [Drittanbieterhinweise](../../THIRD_PARTY_NOTICES.md) · [Lizenz (GPL-3.0)](../../LICENSE)

[X @officecli](https://x.com/officecli) · [GitHub Discussions](https://github.com/officecli/officedex/discussions) · [GitHub Issues](https://github.com/officecli/officedex/issues) · [support@officedex.ai](mailto:support@officedex.ai)
