<div align="center">

<img src="docs/screenshots/officedex-logo.png" alt="OfficeDex" width="96" />

### The First AI-Native VibeOfficing Platform

**VibeCoding writes code. VibeOfficing writes documents. Powered by OfficeDex.**

<sub>OfficeDex is the official desktop app for the <a href="https://officecli.io/officecli/">OfficeCLI command-line tool</a>.</sub>

<br/>

<p>
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-37352f?style=flat-square" alt="Platform" />
  <img src="https://img.shields.io/github/v/release/officecli/officedex?style=flat-square&color=5645d4&label=version" alt="Version" />
  <img src="https://img.shields.io/badge/stack-Electron%20%2B%20React%2019-0075de?style=flat-square" alt="Stack" />
  <img src="https://img.shields.io/badge/license-GPL--3.0-1aae39?style=flat-square" alt="License" />
</p>

<p>
  <a href="https://officedex.ai/"><img src="https://img.shields.io/badge/website-officedex.ai-0f766e?style=flat-square" alt="OfficeDex website" /></a>
  <a href="https://github.com/officecli/officecli"><img src="https://img.shields.io/badge/GitHub-officecli%2Fofficecli-181717?style=flat-square&logo=github&logoColor=white" alt="GitHub officecli" /></a>
  <a href="https://discord.gg/ezAHMkdG"><img src="https://img.shields.io/badge/community-Discord-5865F2?style=flat-square&logo=discord&logoColor=white" alt="Discord" /></a>
  <a href="https://x.com/officecli"><img src="https://img.shields.io/badge/follow-%40officecli-000000?style=flat-square&logo=x&logoColor=white" alt="X" /></a>
</p>

</div>

---

## 💡 VibeOfficing

Developers already **VibeCode** — describe intent, AI writes the program.
**VibeOfficing** is the same paradigm for documents.

> Say what you need → OfficeDex produces native `.docx` / `.pptx` / `.xlsx` directly.

- **Understands OOXML** formats, templates, and layout conventions — the same way coding AI understands languages, frameworks, and design patterns
- **No intermediate HTML.** No copy-paste. No manual formatting.
- The output **is** the final file.

![VibeCoding = VibeOfficing](docs/screenshots/vibeofficing-analogy.png)

| Coding World                         | Office World                                                     | What AI Learns        |
| ------------------------------------ | ---------------------------------------------------------------- | --------------------- |
| Languages (Python / Go / TS)         | Formats (OOXML: .docx / .pptx / .xlsx)                           | **Syntax**            |
| Frameworks (React / Django / Spring) | Templates (quarterly reports, pitch decks, competitive analysis) | **Structure**         |
| Design patterns (MVC / Observer)     | Layout habits (heading hierarchy, color schemes, chart styles)   | **Style conventions** |

### Memory · Format · Agent

OfficeDex is not just "one prompt → one file." It's a **document workspace with memory**.

- **Memory** — Remembers your style and design language across sessions. Your 50th report inherits the same polish as your 1st.
- **Format** — Handles OOXML natively. No HTML rendering, no export-and-pray.
- **Agent** — Multiple AI agents collaborate: one plans structure, one writes content, one handles formatting.

> **OfficeDex remembers how your documents look — not just what they say.** Digitize your style into OfficeDex — never start from scratch again.

![OfficeDex Engine](docs/screenshots/vibeofficing-engine.png)

---

## ⚡ OfficeDex in 30 Seconds

<table>
<tr>
<td width="50%">

**Input**

> "Write a Q3 sales analysis report focused on the eastern region, include YoY and QoQ charts, target audience is the CFO."

</td>
<td width="50%">

**Output**

📄 `Q3-East-Sales.docx` (12 pages)
📊 4 data charts + 3 trend analyses
⏱ Typical generation: 45–90s
👁 One-click inline preview — no need to open Word

</td>
</tr>
</table>

<div align="center">

![30-second demo](docs/screenshots/quick-demo.gif)

<sub>↑ From one sentence to a finished Word doc in under a minute.</sub>

</div>

---

## 📑 Table of Contents

<table>
<tr>
<td>

- [⚡ 30-Second Overview](#-officedex-in-30-seconds)
- [🎯 What is OfficeDex](#-what-is-officedex)
- [💡 VibeOfficing](#-vibeofficing)
- [🔥 Why OfficeDex](#-why-officedex)

</td>
<td>

- [✨ Core Capabilities](#-core-capabilities)
- [🚀 Quick Start](#-quick-start)
- [📦 Build & Release](#-build--release)

</td>
<td>

- [🧩 Architecture](#-architecture)
- [🎨 Design Language](#-design-language)
- [🗺 Roadmap](#-roadmap)

</td>
<td>

- [❓ FAQ](#-faq)
- [💬 Practical Guides & Discussions](#-practical-guides--discussions)
- [📚 Documentation](#-documentation)
- [🤝 Feedback & Contributing](#-feedback--contributing)

</td>
</tr>
</table>

---

## 🎯 What is OfficeDex

In one sentence: **Tell it what you want — it generates Word / PPT / Excel for you.**

- 📝 **Natural language to documents** — Type "write a Q3 sales analysis report" and get structure, sections, illustrations, and charts automatically
- 🎨 **Slides in one shot** — Project kickoffs, product launches, industry briefings: built-in templates plus custom prompts
- 📊 **Spreadsheets & analysis** — Competitive matrices, financial models, survey results — Excel ready out of the box
- 🖼️ **Image input supported** — Paste screenshots or upload reference images; the AI understands visual context
- ⚙️ **Run locally or hosted** — Bring your own LLM (OpenAI / Claude / self-hosted) or use the OfficeCLI hosted runtime

![Feature matrix](docs/screenshots/features-grid.png)

---

## 🔥 Why OfficeDex

| Dimension               | Web AI assistants  |   CLI tools    |                 **OfficeDex**                  |
| ----------------------- | :----------------: | :------------: | :--------------------------------------------: |
| 🖥 Native desktop feel   |     In-browser     |    Terminal    |             ✅ Electron desktop window         |
| 📂 Local-first files    |  Manual download   | ✅ Direct save |        ✅ Direct save + one-click open         |
| 👀 Inline preview       | Open Office needed |      None      |       ✅ DOCX/PPTX/XLSX rendered inline        |
| 🔌 Custom LLM           |   Vendor-locked    |     ✅ Any     |              ✅ Any + GUI config               |
| 🎨 UI & interaction     |      Generic       |   Plain text   |       ✅ Purpose-built interaction prototype       |
| 🔒 Data sovereignty     |    Cloud-first     |    ✅ Local    |           ✅ Local (hosted optional)           |
| 💬 Mid-task interaction |  Single-turn chat  |      None      | ✅ AI asks back in real time, streaming status |

> In a phrase: **Stop formatting. Start VibeOfficing.**

---

## ✨ Core Capabilities

### 1. Conversational generation — write docs like chatting

- Built-in scenarios (quarterly reports / kickoff slides / competitive analysis)
- Free-form prompts: control length, tone, target audience
- Continuous context: keep asking — "now add a page on risk assessment"

### 2. Live task stream — watch every step

- Streaming events → see what the AI is thinking and doing
- Mid-flight interaction: when the AI is unsure, it asks you to decide
- Cancel any time, restart any time

### 3. Inline preview — no need to open Office

<table>
<tr>
<td width="50%"><img src="docs/screenshots/preview-docx.png" alt="DOCX preview" /></td>
<td width="50%"><img src="docs/screenshots/preview-xlsx.png" alt="XLSX preview" /></td>
</tr>
<tr>
<td align="center"><sub>Word document</sub></td>
<td align="center"><sub>Spreadsheet</sub></td>
</tr>
</table>

Powered by `docx-preview` / `pdfjs-dist` / `xlsx` for inline rendering. DOCX / PPTX / XLSX / PDF all preview-able — **no Office install required**.

### 4. Configurable from Settings — no CLI required

![Settings page](docs/screenshots/settings-overview.png)

- Custom LLM: OpenAI / Anthropic / Azure / self-hosted vLLM
- Custom OfficeCLI binary path (for developers)
- One-click runtime check & upgrade; works offline with a local binary

---

## 🚀 Quick Start

### Users: download the installer

| Platform                         | Installer                                | Notes                                                                       |
| -------------------------------- | ---------------------------------------- | --------------------------------------------------------------------------- |
| 🍎 macOS (Apple Silicon / Intel) | `OfficeDex-x.y.z-arm64.dmg` / `-x64.dmg` | Double-click `.dmg` → drag to Applications                                  |
| 🪟 Windows 10/11                 | `OfficeDex-Setup-x.y.z.exe`              | Double-click to install. First launch auto-downloads the OfficeCLI runtime. |

Latest Release: **[github.com/officecli/officedex/releases/latest](https://github.com/officecli/officedex/releases/latest)**

> [!IMPORTANT]
>
> ### 🍎 macOS users — "OfficeDex.app" cannot be opened?
>
> Because the app is not yet Apple-notarized, Gatekeeper will block the first launch with a **"Apple could not verify..."** dialog.
>
> **Fix**: run the following command once in Terminal to strip the quarantine attribute, then you can double-click to open as usual:
>
> ```bash
> xattr -dr com.apple.quarantine /Applications/OfficeDex.app
> ```
>
> If the app lives elsewhere (e.g. `~/Downloads/OfficeDex.app`), substitute the actual path. This is a one-time operation and won't recur.

### Developers: run from source

```bash
# 1. Clone & install
git clone <your-repo-url>
cd officedex
npm install

# 2. Start the desktop app or browser renderer
npm run dev

# 3. Type-check / unit tests / E2E
npm run lint
npx vitest run
npm run test:e2e
```

The desktop end-to-end tests launch Electron and its local Host with an isolated
profile. The Shell package also has a Vite development server for UI work.

---

## 📦 Build & Release

```bash
npm run dist:mac      # macOS (auto-codesigns bundled officecli)
npm run dist:win      # Windows
```

`scripts/build-v2-desktop.mjs` writes the signed installers and update metadata
under the selected output directory. Publishing an update is a separate step.

---

## 🧩 Architecture

The Electron desktop runs the React workbench in `apps/shell`. A local Host
handles sessions, storage and document generation. The Host invokes OfficeCLI
through its JSON-RPC `agent-bridge`. A separately bundled Offline Kit runtime
opens and edits documents through the desktop's editor bridge.

---

## 🎨 Design Language

The single source of truth is the approved interaction prototype,
`OfficeDex-Final-Light-Preview-2026-09-17.html`. Its tokens are projected into
[`apps/shell/src/shell/tokens.css`](apps/shell/src/shell/tokens.css) — read that file before any UI work.

- **Ink** `#41464b` · **Chrome** `#f5f6f8` · **Accent** `#596f86`
- **Typography** platform UI stack, `"PingFang SC"` first; 12px body
- **Shape** radii from `--shell-radius-*` (5 / 6 / 10 / 14 / 20px); no pills
- **Motion** `cubic-bezier(.22, 1, .36, 1)`

---

## 🛠 OfficeCLI Runtime Management

OfficeDex ships a compatible OfficeCLI executable with the desktop application.
The independent OfficeCLI updater checks the version, binary digest and bridge
capabilities before selecting a replacement in the user's local data directory.

---

## 🗺 Roadmap

What's on the way (in priority order):

|     Status     | Capability                         | Notes                               |
| :------------: | ---------------------------------- | ----------------------------------- |
|   ✅ Shipped   | Document / PPT / Excel generation  | Three core formats                  |
|   ✅ Shipped   | Inline preview panel               | DOCX / PPTX / XLSX / PDF            |
|   ✅ Shipped   | Image input (visual understanding) | Paste or upload reference images    |
|   ✅ Shipped   | Notion-style UI                    | Customizable design tokens          |
| 🚧 In progress | Multilingual UI (EN / 日本語)      | Translation in preparation          |
| 🚧 In progress | Template marketplace               | Community-shared prompts and styles |
|   🔜 Planned   | Collaborative mode                 | Multi-user editing on the same task |
|   🔜 Planned   | Plugin system                      | Third-party generators              |
|   🔜 Planned   | Official Linux installers          | AppImage / deb                      |
|  💭 Exploring  | Mobile companion app               | iOS / Android: view and trigger     |

---

## ❓ FAQ

<details>
<summary><b>How does OfficeDex relate to OfficeCLI?</b></summary>

OfficeDex is the open-source desktop workspace. OfficeCLI is a separately
distributed, closed-source command-line engine that generates documents. The
desktop includes a compatible version and supports independent engine updates.

</details>

<details>
<summary><b>Is my data uploaded to the cloud?</b></summary>

By default, fully local:

- Document generation runs on your machine
- LLM calls go directly to the provider you configured (OpenAI / Anthropic / self-hosted) — OfficeDex never proxies them
- Generated files and document context live in a local workspace (default: `~/Library/Application Support/OfficeDex/workspace`; optionally choose another folder in Settings)

If you opt into "Hosted Runtime" (**Hosted Runtime** = OfficeCLI's official hosted proxy, so you don't have to configure your own LLM key), some calls route through the official proxy — the app displays a clear notice in that case.

</details>

<details>
<summary><b>Can I use my own OpenAI / Claude API key?</b></summary>

Yes. In **Settings → LLM Provider**, fill in `baseUrl` / `apiKey` / `model`. Supported:

- OpenAI official + compatible protocols (DeepSeek / Moonshot / self-hosted vLLM, etc.)
- Anthropic Claude
- Azure OpenAI

</details>

<details>
<summary><b>Which operating systems are supported?</b></summary>

- ✅ **macOS 12+** (Apple Silicon and Intel)
- ✅ **Windows 10 / 11** (x64)
- 🚧 **Linux** — binaries are built, but no official installer yet; run from source via `npm run dev`

</details>

<details>
<summary><b>Where are generated files stored?</b></summary>

Default workspace:

- macOS: `~/Library/Application Support/OfficeDex/workspace`
- Windows: `%APPDATA%/OfficeDex/workspace`

Leave the workspace setting empty to use the default app-data workspace, or choose another folder via **Settings → Workspace**. After each generation, click "Show in Folder" to jump straight there.

</details>

<details>
<summary><b>Which document formats are supported?</b></summary>

| Input                                              | Output                               | Preview                   |
| -------------------------------------------------- | ------------------------------------ | ------------------------- |
| Natural-language prompt                            | `.docx` / `.pptx` / `.xlsx` / `.pdf` | ✅ All inline-previewable |
| Upload `.docx` / `.pdf` / `.md` as source material | Same                                 | ✅                        |
| Paste / upload images as reference                 | Same                                 | ✅                        |

</details>

<details>
<summary><b>Can I use it offline?</b></summary>

The desktop shell and preview panel are **fully offline**. Document generation needs an LLM, so:

- Cloud APIs: requires internet
- Local models (Ollama / vLLM / LM Studio): fully offline — point `baseUrl` at e.g. `http://localhost:11434/v1`

The OfficeCLI runtime also supports a manually specified local path — no downloads required.

</details>

<details>
<summary><b>How do I report a bug?</b></summary>

In the app, click **"Report Issue"** in the top-right corner. It automatically collects:

- App version + platform info
- Recent OfficeCLI logs (sanitized)
- Current task state snapshot

Copy the generated markdown and paste it into a GitHub Issue.

</details>

---

## 💬 Practical Guides & Discussions

Workflow checklists and format-handoff discussions (full step-by-step guides live on the [OfficeDex Blog](https://officedex.ai/blog/)):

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

Browse all topics or start a new thread in **[GitHub Discussions](https://github.com/officecli/officedex/discussions)**.

---

## 📚 Documentation

- [`apps/shell/src/shell/tokens.css`](apps/shell/src/shell/tokens.css) — Design tokens, projected from the approved interaction prototype
- [`CLAUDE.md`](CLAUDE.md) — Project conventions & collaboration guidelines
- [`docs/README.zh-CN.md`](docs/README.zh-CN.md) — 简体中文版
- [`docs/aippt-jssdk-design-method.md`](docs/aippt-jssdk-design-method.md) — AI PPT JSSDK design, free composition, and layout acceptance method
- [`docs/aippt-jssdk-visual-gap-report.md`](docs/aippt-jssdk-visual-gap-report.md) — Visual gap analysis against Cheso examples and next-step roadmap
- [`docs/aippt-chart-authoring-plan.md`](docs/aippt-chart-authoring-plan.md) — Chart authoring API, OfficeDex data contract, and regression plan

---

## 🤝 Feedback & Contributing

- 🐛 Bugs / suggestions: click "Report Issue" in-app — diagnostics are bundled automatically
- 💬 Discussions: [GitHub Discussions](https://github.com/officecli/officedex/discussions) — PRs, guides, and issues welcome
- 📧 Email support: [support@officedex.ai](mailto:support@officedex.ai)
- ⭐ Like it? A star is the best encouragement for the team

<div align="center">

<sub>Made with 💜 by the OfficeDex team · Runs natively on macOS / Windows</sub>

</div>

## Star History

<a href="https://www.star-history.com/?repos=officecli%2Fofficedex&type=date&legend=bottom-right">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=officecli/officedex&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=officecli/officedex&type=date&legend=top-left" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=officecli/officedex&type=date&legend=top-left" />
 </picture>
</a>
