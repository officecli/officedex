<div align="center">

<img src="../../build/icon.png" alt="OfficeDex 開放原始碼 AI 桌面工作區標誌" width="64" />

# OfficeDex

**免費、開放原始碼的 Microsoft Office 替代方案。** 這套 AI 辦公軟體可在 macOS 和 Windows 處理 Word (.docx)、Excel (.xlsx) 與 PowerPoint (.pptx)，不必安裝 Microsoft Office。

OfficeDex 桌面工作區採用 GPL-3.0-only 授權；隨附的 OfficeCLI 引擎與內建編輯器元件另行授權，詳見 [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md)。

<p align="center">
  <a href="../../LICENSE"><img src="https://img.shields.io/github/license/officecli/officedex?label=license" alt="GPL-3.0" /></a>
  <a href="https://github.com/officecli/officedex/releases/latest"><img src="https://img.shields.io/github/v/release/officecli/officedex" alt="下載 · GitHub Releases" /></a>
  <a href="https://github.com/officecli/officedex/releases"><img src="https://img.shields.io/github/downloads/officecli/officedex/total" alt="OfficeDex · GitHub Downloads" /></a>
  <a href="https://github.com/officecli/officedex/stargazers"><img src="https://img.shields.io/github/stars/officecli/officedex?style=flat" alt="OfficeDex · GitHub Stars" /></a>
  <a href="https://x.com/officecli"><img src="https://img.shields.io/badge/X-%40officecli-111111?logo=x" alt="@officecli on X" /></a>
</p>

<p align="center">
  <a href="../../README.md">English</a> · <a href="./README.zh-CN.md">简体中文</a> · <b>繁體中文</b> · <a href="./README.ja.md">日本語</a> · <a href="./README.ko.md">한국어</a> · <a href="./README.de.md">Deutsch</a> · <a href="./README.fr.md">Français</a> · <a href="./README.es.md">Español</a> · <a href="./README.pt-BR.md">Português</a>
</p>

[下載](#下載與快速入門) · [示範](#功能示範) · [模型與隱私權](#支援的-ai-模型與服務供應商byok-與代管服務) · [OfficeCLI 與技能](#搭配-officecli-與內建技能) · [指南](#實用指南與社群討論) · [常見問題](#常見問題) · [官方網站](https://officedex.ai/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_zh-TW_header) · [OfficeCLI](https://officecli.io/officecli/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_zh-TW_cli) · [隱私權](../../PRIVACY.md)

</div>

<img src="../screenshots/officedex-powerpoint-workspace.webp" alt="OfficeDex 顯示九頁設計系統簡報及 Word、Excel 分頁" width="100%" />

OfficeDex 是以本機作業為主的桌面工作區，由 OfficeCLI 驅動。開啟既有檔案或請 Dex 擬稿，再把原生 OOXML 檔案交給同事接手編輯。

- **單一視窗**：切換分頁，對照摘要、銷售報表和簡報。
- **精準編輯**：選取段落、投影片或儲存格範圍，告訴 Dex 要調整哪裡。
- **自由選擇模型**：自備金鑰、連接本機模型，或使用代管服務。

**[macOS](https://github.com/officecli/officedex/releases/latest) · [Windows](https://officedex.ai/download/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_zh-TW_download)**

## 功能示範

**視覺參考與互動式規劃**：貼上螢幕擷取畫面或附加參考檔案，即時查看進度、回答問題並調整計畫。下列動圖以實際桌面畫面逐步標示操作重點。

### 1 · PowerPoint (.pptx) — 產生、重新設計與編輯原生投影片

<table>
<tr>
<td width="62%">
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="../screenshots/officedex-powerpoint-workspace.webp" />
  <img src="../screenshots/officedex-pptx-demo.webp" alt="四步驟示範：OfficeDex 同時開啟含 9 張投影片的 Design System 簡報（.pptx）及 Word 和 Excel 分頁" width="100%" />
</picture>
</td>
<td>

> 將摘要製成九頁簡報，沿用範本的字型及配色，重新設計封面。

切換素材和簡報分頁，確認順序並微調封面。在 PowerPoint 仍可編輯文字及圖案。

[查看原尺寸截圖](../screenshots/officedex-powerpoint-workspace.webp)

</td>
</tr>
</table>

### 2 · Word (.docx) — 只改指定段落，按一下即可復原

<table>
<tr>
<td width="62%">
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="../screenshots/officedex-word-ai-edit.webp" />
  <img src="../screenshots/officedex-word-demo.webp" alt="Dex 將 Word（.docx）的 Next step 段落改成四項核對清單，可一鍵復原" width="100%" />
</picture>
</td>
<td>

> 將 Next step 這句話改成待辦清單，保留摘要的其他內容。

Dex 直接列出四項待辦事項，不更動決策、依據及範圍。按一下 **Undo** 即可復原。

[查看原尺寸截圖](../screenshots/officedex-word-ai-edit.webp)

</td>
</tr>
</table>

### 3 · Excel (.xlsx) — 內建試算表編輯、分析與即時公式

<table>
<tr>
<td width="62%">
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="../screenshots/officedex-excel-ai-formulas.webp" />
  <img src="../screenshots/officedex-excel-demo.webp" alt="Dex 在 Excel 每月直條圖旁以 =B2-C2 到 =B7-C7 計算銷售額差距，6 月相差 650 美元" width="100%" />
</picture>
</td>
<td>

> 哪個月的線上與門市銷售額差距最大？請在 D1:D7 新增 Gap USD 欄並填入公式。

選取銷售資料範圍。六月差額最大，達 **650 美元**。圖表旁的公式從 `=B2-C2` 到 `=B7-C7`，更改銷售額就會重新計算。

[查看原尺寸截圖](../screenshots/officedex-excel-ai-formulas.webp)

</td>
</tr>
</table>

## 下載與快速入門

| 平台 | 安裝檔 | 安裝方式 |
| --- | --- | --- |
| [macOS 13+](https://github.com/officecli/officedex/releases/latest) | `OfficeDex-x.y.z-mac-arm64.dmg` (Apple Silicon) / `OfficeDex-x.y.z-mac-x64.dmg` (Intel) | 已使用 Developer ID 簽署並通過 Apple 公證。將 OfficeDex 拖曳至「應用程式」資料夾。 |
| Windows | [officedex.ai/download/](https://officedex.ai/download/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_zh-TW_download) | 請至下載頁面查看目前可用的 Windows 版本與安裝說明。 |

開啟本機檔案，需要 AI 時在設定中選取模型。目前未提供官方 Linux 安裝檔。桌面執行環境需求請參閱 [CONTRIBUTING.md](../../CONTRIBUTING.md)。

## 支援的 AI 模型與服務供應商（BYOK 與代管服務）

自備金鑰（BYOK）時，請在設定中填入端點、金鑰和模型。選用託管服務不需自備金鑰，但可能扣除點數。下表假設已關閉應用程式的代理伺服器設定。

| 連線方式 | 對話與編輯 | OfficeCLI 產生文件 | 請求路徑 |
| --- | --- | --- | --- |
| Hosted Runtime | 支援 | 支援 | 官方託管代理伺服器 |
| 相容於 OpenAI 的 BYOK (OpenAI, DeepSeek, Kimi/Moonshot, Qwen, OpenRouter, Ollama, vLLM, LM Studio) | 支援 | 支援 (需相容端點) | 直接連線 |
| OpenAI Responses 設定檔 | 支援 | 支援 (透過相容介面) | 直接連線 |
| Anthropic Messages (Claude) | 支援 | 不支援 | 直接連線 |
| 原生 Azure OpenAI 設定檔 | 不支援 | 不支援 | 目前不支援 |

[隱私權](../../PRIVACY.md) · [FAQ](#常見問題)

## 搭配 OfficeCLI 與內建技能

[OfficeCLI](https://officecli.io/officecli/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_zh-TW_skills) 是獨立發行的閉源命令列引擎，OfficeDex 已內附相容版本。開發人員及 Claude Code、Codex、Cursor 等程式設計助理可運用 `officecli` CLI & Agent Skills 建立 .docx、.xlsx、.pptx，再用 OfficeDex 開啟同一份檔案調整版面，無須轉檔。

在 OfficeDex 附上專案摘要，選擇 [`/doc-to-deck`](../../skills/doc-to-deck/SKILL.md)，輸入：「為主管製作 8 張投影片，保留原始數據，最後列出下一步行動。」

用 `doc-to-deck` 將文件製成簡報、`research-report` 撰寫附引用來源的報告、`sheet-data-analysis` 製作公式與圖表、`grill-me` 釐清需求。PowerPoint 設計與動畫流程請參閱 [Skills](../../skills/)。

若要在終端機使用，可另行安裝獨立版 CLI，與 OfficeDex 內建的執行檔分開： [officecli/officecli](https://github.com/officecli/officecli)

```bash
npm install -g officecli
officecli new pptx "Team kickoff" --prompt "Create four slides on goals, roles, milestones and next steps." --no-publish
```

## VibeOfficing

- **格式**：直接編輯原生標題、儲存格與投影片物件。
- **記憶**：在對話中沿用文件脈絡和先前的決定。
- **代理程式**：說明目標、檢視步驟，隨時調整或停止工作。

## 實用指南與社群討論

[OfficeDex 部落格](https://officedex.ai/blog/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_zh-TW_blog) · [GitHub Discussions](https://github.com/officecli/officedex/discussions)

**Word**

- [Google 文件轉 Word：匯出前檢查五項版面設定](https://github.com/officecli/officedex/discussions/79)
- [Gemini 轉 Word：匯出對話與 Canvas 草稿](https://github.com/officecli/officedex/discussions/78)
- [Claude 轉 Word：保留對話、Artifacts 與草稿的樣式](https://github.com/officecli/officedex/discussions/76)

**Excel**

- [Google 試算表轉 Excel：匯出前修正雲端公式](https://github.com/officecli/officedex/discussions/77)

**PowerPoint**

- [用 AI 把 PDF 製成可編輯的 PowerPoint 投影片，而非整頁圖片](https://github.com/officecli/officedex/discussions/75)
- [Canva 轉 PowerPoint：避免字型跑版及圖表轉成圖片](https://github.com/officecli/officedex/discussions/74)
- [Gemini 轉 PowerPoint：兩步匯出 Canvas 並檢查](https://github.com/officecli/officedex/discussions/73)
- [Claude Design 轉可編輯 PowerPoint：交接清單](https://github.com/officecli/officedex/discussions/72)

## 常見問題

<details>
<summary><b>OfficeDex 可以免費使用且開放原始碼嗎？</b></summary>

可以。桌面工作區採 GPL-3.0 授權，內附元件另有授權條款。模型供應商或代管方案可能收費。

</details>

<details>
<summary><b>處理 Word、Excel 和 PowerPoint 檔案時能取代 Microsoft Office 嗎？</b></summary>

日常寫作、計算和簡報不必安裝 Office。交付前請在收件人的軟體中確認複雜版面與特殊功能。

</details>

<details>
<summary><b>OfficeDex 和 OfficeCLI 有何關係？</b></summary>

OfficeDex 提供圖形介面，OfficeCLI 是可獨立更新的閉源文件產生引擎。

</details>

<details>
<summary><b>資料會上傳至雲端嗎？</b></summary>

本機編輯在裝置上完成。AI 要求可能包含提示詞、選取範圍及參考內容。BYOK 直連指定端點，代管要求則透過官方代理伺服器。

</details>

<details>
<summary><b>可以使用自己的 OpenAI、Claude、Gemini、DeepSeek 或本機 Ollama 模型嗎？</b></summary>

可以，視通訊協定與工作而定。Gemini 須透過 OpenAI 相容端點。Claude 的 Anthropic Messages 僅支援對話與編輯。

</details>

<details>
<summary><b>可以搭配 Claude Code、Codex 或 Cursor 嗎？</b></summary>

可以。讓助理透過 Agent Skills 執行 OfficeCLI，再到 OfficeDex 檢查原生檔案。

</details>

<details>
<summary><b>支援哪些文件格式？</b></summary>

可建立及編輯 Word (.docx)、Excel (.xlsx) 與 PowerPoint (.pptx)。PDF 可作參考，無法直接編輯原檔。

</details>

<details>
<summary><b>可以離線使用 OfficeDex 嗎？</b></summary>

在裝置上開啟和編輯本機檔案。AI 須能連上模型，也可以是本機模型。除非已部署經驗證的離線設定，否則即使使用 BYOK，OfficeCLI 預設仍會向平台查驗授權。

</details>

<details>
<summary><b>OfficeDex 會收集使用資料或遙測資訊嗎？</b></summary>

使用統計預設開啟。計數與隨機安裝 ID 及登入後的帳號 ID 關聯，不含文件內容、檔名、提示詞或錯誤訊息。英文介面可關閉 **Settings → About & support → Privacy** 下的開關，或在首次啟動的提示中選擇 **Turn off**。 [隱私權](../../PRIVACY.md)

</details>

<details>
<summary><b>如何回報問題或建議新功能？</b></summary>

請提供應用程式版本、作業系統及重現步驟，或描述所需的工作流程。安全性漏洞請私下通報。 [GitHub Issues](https://github.com/officecli/officedex/issues) · [support@officedex.ai](mailto:support@officedex.ai)

</details>

## 架構與開發

```text
本機工作區 (.docx / .xlsx / .pptx)
    |
Electron 桌面工作區 (React 19, apps/shell) <--> 內建 Offline Kit 編輯器
    |
本機主機 <--> 內附 OfficeCLI 執行檔 (JSON-RPC agent-bridge)
    |
    +--> BYOK (直連供應商)
    |    OpenAI / Anthropic / OpenAI-compatible / Local Ollama
    +--> Hosted Runtime
```

### 從原始碼執行

**瀏覽器介面開發**（Node.js 24）：直接啟動應用程式外殼的 Vite 開發伺服器。

```bash
git clone https://github.com/officecli/officedex.git
cd officedex
npm ci
npm run dev:browser
```

**完整的 Electron 桌面應用程式**：執行 `npm ci` 後，依照 [CONTRIBUTING.md](../../CONTRIBUTING.md) 在 `.env.desktop.local` 設定以下四個絕對路徑，再執行 `npm run dev`：

```text
OFFICEDEX_ELECTRON_BINARY
OFFICEDEX_KIT_BINARY
OFFICEDEX_EDITOR_DIST
OFFICEDEX_DEV_USER_DATA_DIR
```

**檢查與測試**

```bash
npm run lint
npm test
npm run test:e2e
```

### 建置安裝程式

```bash
npm run dist:mac  # macOS
npm run dist:win  # Windows
```

[貢獻指南](../../CONTRIBUTING.md) · [DEVELOPER_ONBOARDING.md](../DEVELOPER_ONBOARDING.md) · [CLAUDE.md](../../CLAUDE.md)

## 隱私權、安全性與授權

[隱私權](../../PRIVACY.md) · [安全性](../../SECURITY.md) · [更新紀錄](../../CHANGELOG.md) · [第三方聲明](../../THIRD_PARTY_NOTICES.md) · [授權 (GPL-3.0)](../../LICENSE)

[X @officecli](https://x.com/officecli) · [GitHub Discussions](https://github.com/officecli/officedex/discussions) · [GitHub Issues](https://github.com/officecli/officedex/issues) · [support@officedex.ai](mailto:support@officedex.ai)
