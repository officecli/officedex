<div align="center">

<img src="build/icon.png" alt="OfficeDex — open-source AI Office desktop workspace logo" width="64" />

# OfficeDex

**Free, open-source Microsoft Office alternative.** An AI Office suite for Word (.docx), Excel (.xlsx), and PowerPoint (.pptx) on macOS and Windows. No Microsoft Office required.

The OfficeDex desktop workspace is licensed under GPL-3.0-only. The bundled OfficeCLI engine and built-in editor components are separately licensed (see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)).

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/github/license/officecli/officedex?label=license" alt="GPL-3.0" /></a>
  <a href="https://github.com/officecli/officedex/releases/latest"><img src="https://img.shields.io/github/v/release/officecli/officedex" alt="Download · GitHub Releases" /></a>
  <a href="https://github.com/officecli/officedex/releases"><img src="https://img.shields.io/github/downloads/officecli/officedex/total" alt="OfficeDex · GitHub Downloads" /></a>
  <a href="https://github.com/officecli/officedex/stargazers"><img src="https://img.shields.io/github/stars/officecli/officedex?style=flat" alt="OfficeDex · GitHub Stars" /></a>
  <a href="https://x.com/officecli"><img src="https://img.shields.io/badge/X-%40officecli-111111?logo=x" alt="@officecli on X" /></a>
</p>

<p align="center">
  <b>English</b> · <a href="docs/i18n/README.zh-CN.md">简体中文</a> · <a href="docs/i18n/README.zh-TW.md">繁體中文</a> · <a href="docs/i18n/README.ja.md">日本語</a> · <a href="docs/i18n/README.ko.md">한국어</a> · <a href="docs/i18n/README.de.md">Deutsch</a> · <a href="docs/i18n/README.fr.md">Français</a> · <a href="docs/i18n/README.es.md">Español</a> · <a href="docs/i18n/README.pt-BR.md">Português</a>
</p>

[Download](#download--quick-start) · [Demo](#demo) · [Models & Privacy](#supported-ai-models--providers-byok--hosted) · [OfficeCLI & Skills](#works-with-officecli--built-in-skills) · [Guides](#practical-guides--discussions) · [FAQ](#faq) · [Website](https://officedex.ai/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_en_header) · [OfficeCLI](https://officecli.io/officecli/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_en_cli) · [Privacy](PRIVACY.md)

</div>

<img src="docs/screenshots/officedex-powerpoint-workspace.webp" alt="OfficeDex PowerPoint workspace with a nine-slide design system deck and Word and Excel tabs" width="100%" />

OfficeDex is a local-first desktop workspace powered by OfficeCLI. Start with an existing file or ask Dex to draft one. The result is a native OOXML file you can keep editing and share with colleagues.

- **One window:** switch between your brief, sales workbook and slide deck in tabs.
- **Targeted edits:** select a paragraph, slide or cell range and tell Dex what to change.
- **Model choice:** bring your own key, connect a local model or use the optional Hosted Runtime.

**[macOS](https://github.com/officecli/officedex/releases/latest) · [Windows](https://officedex.ai/download/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_en_download)**

## Demo

**Visual Context & Interactive Planning:** paste a screenshot or attach reference files. Watch steps stream in, answer clarifying questions and adjust the plan. These guided tours highlight real desktop screenshots.

### 1 · PowerPoint (.pptx) — Generate, restyle, and edit native slide decks

<table>
<tr>
<td width="62%">
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/screenshots/officedex-powerpoint-workspace.webp" />
  <img src="docs/screenshots/officedex-pptx-demo.webp" alt="Four-step tour of the nine-slide Design System PowerPoint (.pptx) deck open alongside Word and Excel tabs in OfficeDex" width="100%" />
</picture>
</td>
<td>

> Turn the brief into nine slides. Keep the template’s type and colors. Restyle the title slide.

Switch between source tabs and the deck, check slide order and refine the cover. Text and shapes remain editable in PowerPoint.

[View full-size screenshot](docs/screenshots/officedex-powerpoint-workspace.webp)

</td>
</tr>
</table>

### 2 · Word (.docx) — Targeted in-place edits with one-click Undo

<table>
<tr>
<td width="62%">
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/screenshots/officedex-word-ai-edit.webp" />
  <img src="docs/screenshots/officedex-word-demo.webp" alt="Dex turns the Next step paragraph into a four-item checklist in Word (.docx), with one-click Undo" width="100%" />
</picture>
</td>
<td>

> Turn the Next step sentence into a checklist. Leave the rest of the brief unchanged.

Dex writes four items in place. Decision, evidence and scope stay intact. Click **Undo** to revert.

[View full-size screenshot](docs/screenshots/officedex-word-ai-edit.webp)

</td>
</tr>
</table>

### 3 · Excel (.xlsx) — Built-in spreadsheet editing, analysis & live formulas

<table>
<tr>
<td width="62%">
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/screenshots/officedex-excel-ai-formulas.webp" />
  <img src="docs/screenshots/officedex-excel-demo.webp" alt="Dex calculates June’s $650 sales gap in Excel using =B2-C2 through =B7-C7 beside a monthly column chart" width="100%" />
</picture>
</td>
<td>

> Which month had the biggest gap between online and store sales? Add a Gap USD column in D1:D7 with formulas.

Select the sales range. June leads by **$650**. Check `=B2-C2` through `=B7-C7` beside the chart. Change a sale and the gap recalculates.

[View full-size screenshot](docs/screenshots/officedex-excel-ai-formulas.webp)

</td>
</tr>
</table>

## Download & Quick Start

| Platform | Installer | Installation |
| --- | --- | --- |
| [macOS 13+](https://github.com/officecli/officedex/releases/latest) | `OfficeDex-x.y.z-mac-arm64.dmg` (Apple Silicon) / `OfficeDex-x.y.z-mac-x64.dmg` (Intel) | Developer ID signed and Apple notarized. Drag OfficeDex to Applications. |
| Windows | [officedex.ai/download/](https://officedex.ai/download/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_en_download) | Check the download page for current Windows builds and installation instructions. |

Open a local file and choose a model in Settings for AI tasks. No official Linux installer is published. See [CONTRIBUTING.md](CONTRIBUTING.md) for desktop runtime requirements.

## Supported AI Models & Providers (BYOK + Hosted)

In Settings, enter your endpoint, key and model for BYOK. The optional Hosted Runtime needs no personal key; credits may apply. Routes below assume the app proxy is off.

| Connection | Chat & editing | OfficeCLI generation | Routing |
| --- | --- | --- | --- |
| Hosted Runtime | Yes | Yes | Official hosted proxy |
| OpenAI-compatible BYOK (OpenAI, DeepSeek, Kimi/Moonshot, Qwen, OpenRouter, Ollama, vLLM, LM Studio) | Yes | Yes (compatible endpoint) | Direct |
| OpenAI Responses profile | Yes | Yes (via compatible route) | Direct |
| Anthropic Messages (Claude) | Yes | No | Direct |
| Native Azure OpenAI profile | No | No | Not currently supported |

[Privacy](PRIVACY.md) · [FAQ](#faq)

## Works with OfficeCLI & Built-in Skills

[OfficeCLI](https://officecli.io/officecli/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_en_skills) is a separately distributed, closed-source command-line engine. OfficeDex bundles a compatible binary. Developers and coding agents such as Claude Code, Codex and Cursor can use the `officecli` CLI & Agent Skills to create .docx, .xlsx and .pptx files. Open the same files in OfficeDex, refine them visually and hand them back without converting.

Attach a brief in OfficeDex, choose [`/doc-to-deck`](skills/doc-to-deck/SKILL.md) and ask: “Make eight slides for leadership. Keep the original figures and end with next steps.”

Use `doc-to-deck` for slides from a brief, `research-report` for cited reports, `sheet-data-analysis` for formulas and charts, and `grill-me` to clarify requirements. Explore the PowerPoint design and animation workflows in [Skills](skills/).

For terminal use, install the standalone CLI separately from the binary bundled with OfficeDex: [officecli/officecli](https://github.com/officecli/officecli)

```bash
npm install -g officecli
officecli new pptx "Team kickoff" --prompt "Create four slides on goals, roles, milestones and next steps." --no-publish
```

## VibeOfficing

- **Format:** work with native headings, cells and slide objects.
- **Memory:** refer back to the document and earlier choices in the conversation.
- **Agent:** describe the outcome, review the steps and steer or stop the task.

## Practical Guides & Discussions

[OfficeDex Blog](https://officedex.ai/blog/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_en_blog) · [GitHub Discussions](https://github.com/officecli/officedex/discussions)

**Word**

- [Google Docs to Word: five layout checks before export](https://github.com/officecli/officedex/discussions/79)
- [Gemini to Word: export chats and Canvas drafts](https://github.com/officecli/officedex/discussions/78)
- [Claude to Word: preserve styles in chats, Artifacts and drafts](https://github.com/officecli/officedex/discussions/76)

**Excel**

- [Google Sheets to Excel: fix cloud formulas before export](https://github.com/officecli/officedex/discussions/77)

**PowerPoint**

- [PDF to PowerPoint with AI: build editable slides instead of flat images](https://github.com/officecli/officedex/discussions/75)
- [Canva to PowerPoint: prevent font shifts and flattened charts](https://github.com/officecli/officedex/discussions/74)
- [Gemini to PowerPoint: two-step Canvas export and review](https://github.com/officecli/officedex/discussions/73)
- [Claude Design to editable PowerPoint: handoff checklist](https://github.com/officecli/officedex/discussions/72)

## FAQ

<details>
<summary><b>Is OfficeDex free and open source?</b></summary>

Yes. The desktop workspace is licensed under GPL-3.0 only. Bundled components have separate terms. Your provider or hosted plan may charge for AI usage.

</details>

<details>
<summary><b>Can OfficeDex replace Microsoft Office for Word, Excel, and PowerPoint files?</b></summary>

For everyday writing, calculations and presentations, yes. You do not need Office installed. Check complex layouts and specialized features in the recipient’s app before delivery.

</details>

<details>
<summary><b>How does OfficeDex relate to OfficeCLI?</b></summary>

OfficeDex is the visual workspace. OfficeCLI is its closed-source generation engine and can be updated independently.

</details>

<details>
<summary><b>Is my data uploaded to the cloud?</b></summary>

Local edits stay on your device. AI requests can include prompts, selections and reference content. BYOK sends them directly to your endpoint; Hosted sends them through the hosted proxy.

</details>

<details>
<summary><b>Can I use my own OpenAI, Claude, Gemini, DeepSeek, or local Ollama model?</b></summary>

Yes, subject to protocol and task support. For Gemini, use a compatible OpenAI-style endpoint. Claude via Anthropic Messages is for chat and editing only.

</details>

<details>
<summary><b>Can I use OfficeDex with Claude Code, Codex, or Cursor?</b></summary>

Yes. Have the agent run OfficeCLI with Agent Skills, then review the native output in OfficeDex.

</details>

<details>
<summary><b>Which document formats are supported?</b></summary>

Create and edit Word (.docx), Excel (.xlsx) and PowerPoint (.pptx). A PDF can serve as reference material, not as an in-place editing target.

</details>

<details>
<summary><b>Can I use OfficeDex offline?</b></summary>

Open and edit local files on-device. AI needs a reachable model, which can be local. OfficeCLI performs a platform license check by default, even with BYOK, unless a verified offline configuration is provisioned.

</details>

<details>
<summary><b>Does OfficeDex collect any usage data or telemetry?</b></summary>

Usage reporting is on by default. Counts are tied to a random install ID and, after sign-in, your account ID. They exclude document content, file names, prompts and error messages. Switch off **Settings → About & support → Privacy** or choose **Turn off** on the first-run notice. [Privacy](PRIVACY.md)

</details>

<details>
<summary><b>How do I report a bug or request a feature?</b></summary>

Include your app version, OS and steps to reproduce or the workflow you need. Report security issues privately. [GitHub Issues](https://github.com/officecli/officedex/issues) · [support@officedex.ai](mailto:support@officedex.ai)

</details>

## Architecture & Development

```text
Local Workspace (.docx / .xlsx / .pptx)
    |
Electron Desktop Workbench (React 19, apps/shell) <--> Built-in Offline Kit Editor
    |
Local Host <--> Bundled OfficeCLI binary (JSON-RPC agent-bridge)
    |
    +--> BYOK (Direct to provider)
    |    OpenAI / Anthropic / OpenAI-compatible / Local Ollama
    +--> Optional Hosted Runtime
```

### Run from source

**Browser UI development** (Node.js 24): start the shell’s Vite server directly.

```bash
git clone https://github.com/officecli/officedex.git
cd officedex
npm ci
npm run dev:browser
```

**Full Electron desktop app:** after `npm ci`, set these four absolute paths in `.env.desktop.local` as described in [CONTRIBUTING.md](CONTRIBUTING.md), then run `npm run dev`:

```text
OFFICEDEX_ELECTRON_BINARY
OFFICEDEX_KIT_BINARY
OFFICEDEX_EDITOR_DIST
OFFICEDEX_DEV_USER_DATA_DIR
```

**Checks**

```bash
npm run lint
npm test
npm run test:e2e
```

### Build installers

```bash
npm run dist:mac  # macOS
npm run dist:win  # Windows
```

[Contributing](CONTRIBUTING.md) · [DEVELOPER_ONBOARDING.md](docs/DEVELOPER_ONBOARDING.md) · [CLAUDE.md](CLAUDE.md)

## Privacy, Security & License

[Privacy](PRIVACY.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [License (GPL-3.0)](LICENSE)

[X @officecli](https://x.com/officecli) · [GitHub Discussions](https://github.com/officecli/officedex/discussions) · [GitHub Issues](https://github.com/officecli/officedex/issues) · [support@officedex.ai](mailto:support@officedex.ai)
