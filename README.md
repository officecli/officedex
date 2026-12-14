<div align="center">

<img src="build/icon.png" alt="" width="64" />

# OfficeDex

Open-source AI desktop workspace for creating and editing Word (DOCX), Excel (XLSX), and PowerPoint (PPTX) files on macOS and Windows.

**[Download](https://github.com/officecli/officedex/releases/latest)** · [officedex.ai](https://officedex.ai/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_header) · [OfficeCLI](https://officecli.io/officecli/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_header) · [Discord](https://discord.gg/ezAHMkdG) · [X](https://x.com/officecli) · [GPL-3.0](LICENSE) · [简体中文](docs/README.zh-CN.md)

</div>

![OfficeDex editing a PowerPoint (.pptx) Design System presentation with Word (.docx) and Excel (.xlsx) tabs open](docs/screenshots/officedex-powerpoint-workspace.png)

---

## What OfficeDex Does

OfficeDex is the GPL-3.0 open-source desktop workspace powered by the [OfficeCLI command-line engine](https://officecli.io/officecli/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_body). It brings native Word (`.docx`), PowerPoint (`.pptx`), and Excel (`.xlsx`) creation, built-in editing, and selection-aware AI workflows into one local-first desktop app — no Microsoft Office installation required.

- **Native Office files, end to end** — Generate and edit Word (`.docx`), PowerPoint (`.pptx`), and Excel (`.xlsx`) directly in OOXML without HTML export detours or manual reformatting.
- **Built-in multi-tab editor** — Open, inspect, and edit Word documents, PowerPoint decks, and Excel spreadsheets side by side in the same window.
- **Selection-aware AI (Dex)** — Highlight a sentence, slide, or cell range and ask Dex to rewrite, restructure, or analyze it in place.
- **Visual context & live task stream** — Paste screenshots or attach reference files, watch streaming progress, and answer clarifying questions mid-run.
- **Flexible model setup** — Bring your own LLM API key (OpenAI, Anthropic, Azure, or OpenAI-compatible servers such as Ollama / vLLM) or use the optional hosted runtime.

### Targeted Word (`.docx`) edits

Ask Dex to revise a specific section in place — OfficeDex applies the change directly to the native `.docx` file with one-click Undo, leaving the rest of the brief untouched:

> Turn the Next step sentence into a checklist. Leave the rest of the brief unchanged.

![OfficeDex AI editing a Word (.docx) document in place to turn Next step into a four-item checklist with Undo](docs/screenshots/officedex-word-ai-edit.png)

### Built-in Excel (`.xlsx`) editing & formulas

Open and edit Excel workbooks directly inside OfficeDex. Select a sales range and ask Dex to analyze the numbers and write live Excel formulas alongside the chart:

> Which month had the biggest gap between online and store sales? Add a Gap USD column in D1:D7 with formulas.

![OfficeDex AI analyzing an Excel (.xlsx) workbook and inserting live formulas in D1:D7 beside a column chart](docs/screenshots/officedex-excel-ai-formulas.png)

---

## Download & Quick Start

Download the latest release from **[github.com/officecli/officedex/releases/latest](https://github.com/officecli/officedex/releases/latest)**. Both macOS and Windows packages ship with a compatible OfficeCLI runtime bundled.

| Platform | Installer | Notes |
| --- | --- | --- |
| macOS 12+ (Apple Silicon / Intel) | `OfficeDex-x.y.z-mac-arm64.dmg` / `OfficeDex-x.y.z-mac-x64.dmg` | Signed and Apple-notarized. Open `.dmg` and drag to Applications. |
| Windows 10/11 (x64 / ARM64) | `OfficeDex-x.y.z-win-x64.exe` / `OfficeDex-x.y.z-win-arm64.exe` | Authenticode-signed installer. Double-click to install. |

Linux official installers are not published yet; developers can run from source below.

---

## VibeOfficing

Developers already **VibeCode** — describe intent and let AI write code. **VibeOfficing** brings the same loop to office documents:

- **Format** — Operates directly on native OOXML (`.docx` / `.pptx` / `.xlsx`), respecting heading hierarchy, templates, tables, and charts.
- **Memory** — Keeps document context and layout conventions across iterations so follow-up edits stay consistent.
- **Agent** — Streams progress, asks when requirements are ambiguous, and lets you steer or cancel at any step.

---

## Development & Architecture

### Run from source

```bash
git clone https://github.com/officecli/officedex.git
cd officedex
npm install

# Start the Electron desktop app
npm run dev

# Type-check, unit tests, and desktop E2E
npm run lint
npm test
npm run test:e2e
```

`npm run dev:browser` starts the `apps/shell` Vite dev server for isolated UI work. Desktop E2E tests launch Electron and its local Host with an isolated profile.

### Build installers

```bash
npm run dist:mac   # macOS (run on macOS)
npm run dist:win   # Windows (run on Windows)
```

`scripts/build-v2-desktop.mjs` builds signed installers and update metadata into the selected output directory.

### Architecture

- **Desktop & UI** — Electron app hosting the React 19 workbench in `apps/shell`.
- **Local Host & Engine** — A local Host manages sessions, workspace storage, and document generation, communicating with the bundled `officecli` binary over its JSON-RPC `agent-bridge`.
- **Built-in Editor** — A separately bundled Offline Kit runtime opens and edits Office documents through the desktop's editor bridge.
- **Runtime Updates** — The independent OfficeCLI updater verifies version, binary digest, and bridge capabilities before activating an updated binary in the user's local data directory.

For contributor setup and codebase conventions, see [`docs/DEVELOPER_ONBOARDING.md`](docs/DEVELOPER_ONBOARDING.md) and [`CLAUDE.md`](CLAUDE.md).

---

## FAQ

<details>
<summary><b>How does OfficeDex relate to OfficeCLI?</b></summary>

OfficeDex is the GPL-3.0 open-source visual desktop workspace. OfficeCLI is a separately distributed, closed-source command-line engine that powers document generation. OfficeDex bundles a compatible OfficeCLI binary and supports independent runtime updates.

</details>

<details>
<summary><b>Is my data uploaded to the cloud?</b></summary>

By default, your files stay local:

- Document reading, editing, and generation run on your machine.
- When you configure your own LLM provider (OpenAI, Anthropic, Azure, or a self-hosted endpoint), requests go directly to that provider without being proxied by OfficeDex.
- Generated files live in your local workspace (`~/Library/Application Support/OfficeDex/workspace` on macOS, `%APPDATA%/OfficeDex/workspace` on Windows, or any folder you choose in Settings).

If you opt into **Hosted Runtime** (so you don't need to configure your own API key), model requests route through the official hosted proxy with a clear in-app indicator.

</details>

<details>
<summary><b>Can I use my own OpenAI / Claude / local model endpoint?</b></summary>

Yes. Configure `baseUrl`, `apiKey`, and `model` in Settings for OpenAI, Anthropic Claude, Azure OpenAI, or any OpenAI-compatible server (DeepSeek, Moonshot, Ollama, vLLM, LM Studio, etc.).

</details>

<details>
<summary><b>Which document formats are supported?</b></summary>

| Input | Output | Built-in Editor / Preview |
| --- | --- | --- |
| Natural-language prompts | `.docx` / `.pptx` / `.xlsx` / `.pdf` | Yes |
| Reference `.docx` / `.pdf` / `.md` files | Same | Yes |
| Pasted or uploaded reference images | Same | Yes |

</details>

<details>
<summary><b>Can I use OfficeDex offline?</b></summary>

Opening and editing local documents in the desktop workspace keeps your files on your machine. AI generation requires an LLM endpoint (cloud API or a local OpenAI-compatible server), and the bundled OfficeCLI runtime performs a standard platform license check by default unless a verified offline configuration is provisioned.

You can also point OfficeDex at a local OfficeCLI binary path in Settings.

</details>

<details>
<summary><b>How do I report a bug?</b></summary>

Open **Settings → Advanced → Report Issue** in the app to submit a report with optional diagnostics, open a [GitHub Issue](https://github.com/officecli/officedex/issues), or email [support@officedex.ai](mailto:support@officedex.ai).

</details>

---

## Practical Guides & Discussions

Workflow checklists and format-handoff guides (full step-by-step walkthroughs live on the [OfficeDex Blog](https://officedex.ai/blog/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_blog)):

- **Word (`.docx`)**
  - [Google Docs to Word (`.docx`): Fixing 5 Layout Settings Before Export](https://github.com/officecli/officedex/discussions/79)
  - [Gemini to Word (`.docx`): Exporting Chats & Canvas Drafts Cleanly](https://github.com/officecli/officedex/discussions/78)
  - [Claude to Word (`.docx`): Exporting Chats, Artifacts & Drafts Without Broken Styles](https://github.com/officecli/officedex/discussions/76)
- **Excel (`.xlsx`)**
  - [Google Sheets to Excel (`.xlsx`): Fixing Cloud Formulas Before Export](https://github.com/officecli/officedex/discussions/77)
- **PowerPoint (`.pptx`)**
  - [PDF to PowerPoint with AI: Building Editable Slides Instead of Flat Images](https://github.com/officecli/officedex/discussions/75)
  - [Canva to PowerPoint (`.pptx`) Export: Preventing Font Shifts & Flattened Charts](https://github.com/officecli/officedex/discussions/74)
  - [Google Gemini Slide Deck to PowerPoint (`.pptx`): Two-Step Canvas Export & Checks](https://github.com/officecli/officedex/discussions/73)
  - [Claude Design Slide Decks to Editable PowerPoint (`.pptx`): Handoff Checklist](https://github.com/officecli/officedex/discussions/72)

Browse all topics or start a thread in **[GitHub Discussions](https://github.com/officecli/officedex/discussions)**.

---

## Feedback & Contributing

- **Issues & PRs**: [GitHub Issues](https://github.com/officecli/officedex/issues) · [GitHub Discussions](https://github.com/officecli/officedex/discussions)
- **Community & Support**: [Discord](https://discord.gg/ezAHMkdG) · [support@officedex.ai](mailto:support@officedex.ai)
