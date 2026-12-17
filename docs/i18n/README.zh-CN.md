<div align="center">

<img src="../../build/icon.png" alt="OfficeDex 开源 AI 办公桌面工作台标志" width="64" />

# OfficeDex

**免费、开源的 Microsoft Office 替代方案。** 在 macOS 和 Windows 上用 AI 办公套件处理 Word (.docx)、Excel (.xlsx) 和 PowerPoint (.pptx)，无需安装 Microsoft Office。

OfficeDex 桌面工作区采用 GPL-3.0-only 许可；随附的 OfficeCLI 引擎和内置编辑器组件另行授权，详见 [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md)。

<p align="center">
  <a href="../../LICENSE"><img src="https://img.shields.io/github/license/officecli/officedex?label=license" alt="GPL-3.0" /></a>
  <a href="https://github.com/officecli/officedex/releases/latest"><img src="https://img.shields.io/github/v/release/officecli/officedex" alt="下载 · GitHub Releases" /></a>
  <a href="https://github.com/officecli/officedex/releases"><img src="https://img.shields.io/github/downloads/officecli/officedex/total" alt="OfficeDex · GitHub Downloads" /></a>
  <a href="https://github.com/officecli/officedex/stargazers"><img src="https://img.shields.io/github/stars/officecli/officedex?style=flat" alt="OfficeDex · GitHub Stars" /></a>
  <a href="https://x.com/officecli"><img src="https://img.shields.io/badge/X-%40officecli-111111?logo=x" alt="@officecli on X" /></a>
</p>

<p align="center">
  <a href="../../README.md">English</a> · <b>简体中文</b> · <a href="./README.zh-TW.md">繁體中文</a> · <a href="./README.ja.md">日本語</a> · <a href="./README.ko.md">한국어</a> · <a href="./README.de.md">Deutsch</a> · <a href="./README.fr.md">Français</a> · <a href="./README.es.md">Español</a> · <a href="./README.pt-BR.md">Português</a>
</p>

[下载](#下载与快速开始) · [演示](#功能演示) · [模型与隐私](#支持的-ai-模型与服务商byok-与托管服务) · [OfficeCLI 与技能](#搭配-officecli-与内置技能使用) · [指南](#实用指南与社区讨论) · [常见问题](#常见问题) · [官网](https://officedex.ai/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_zh-CN_header) · [OfficeCLI](https://officecli.io/officecli/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_zh-CN_cli) · [隐私](../../PRIVACY.md)

</div>

<img src="../screenshots/officedex-powerpoint-workspace.webp" alt="OfficeDex 同时打开九页设计规范演示文稿、Word 简报和 Excel 销售表" width="100%" />

OfficeDex 是由 OfficeCLI 驱动的本地优先桌面工作台。打开现有文件，或让 Dex 起草一份新文档，交给同事的都是能继续编辑的原生 OOXML 文件。

- **一个窗口**：在简报、销售表和幻灯片标签页间切换。
- **只改选区**：选中段落、幻灯片或单元格区域，告诉 Dex 要改什么。
- **自由选模型**：自带密钥、连接本地模型，或选用托管服务。

**[macOS](https://github.com/officecli/officedex/releases/latest) · [Windows](https://officedex.ai/download/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_zh-CN_download)**

## 功能演示

**视觉参考与交互式规划**：粘贴截图或附上参考文件，实时查看执行步骤，回答追问并调整计划。下方动图用真实桌面截图逐步标出操作要点。

### 1 · PowerPoint (.pptx) — 生成、换版式与编辑原生幻灯片

<table>
<tr>
<td width="62%">
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="../screenshots/officedex-powerpoint-workspace.webp" />
  <img src="../screenshots/officedex-pptx-demo.webp" alt="四步演示：OfficeDex 同时打开了 9 页的 Design System 演示文稿（.pptx）以及 Word 和 Excel 标签页" width="100%" />
</picture>
</td>
<td>

> 把简报做成九页幻灯片，沿用模板字体和配色，重新设计封面。

在素材和演示文稿之间切换，核对页序并微调封面。文字与形状仍可在 PowerPoint 中编辑。

[查看原图](../screenshots/officedex-powerpoint-workspace.webp)

</td>
</tr>
</table>

### 2 · Word (.docx) — 定点改写，一键撤销

<table>
<tr>
<td width="62%">
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="../screenshots/officedex-word-ai-edit.webp" />
  <img src="../screenshots/officedex-word-demo.webp" alt="Dex 将 Word（.docx）中的 Next step 段落改成四项清单，可一键撤销" width="100%" />
</picture>
</td>
<td>

> 把 Next step 这句话改成待办清单，简报其余部分不要动。

Dex 在原处列出四项待办，决策、依据和范围保持不变。点 **Undo** 即可撤销。

[查看原图](../screenshots/officedex-word-ai-edit.webp)

</td>
</tr>
</table>

### 3 · Excel (.xlsx) — 内置表格编辑、分析与实时公式

<table>
<tr>
<td width="62%">
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="../screenshots/officedex-excel-ai-formulas.webp" />
  <img src="../screenshots/officedex-excel-demo.webp" alt="Dex 在 Excel 月度柱状图旁用 =B2-C2 到 =B7-C7 计算销售额差值，6 月相差 650 美元" width="100%" />
</picture>
</td>
<td>

> 哪个月线上和门店销售额相差最多？在 D1:D7 添加 Gap USD 列并填入公式。

选中销售区域。六月差额最大，为 **650 美元**。图表旁的公式从 `=B2-C2` 到 `=B7-C7`，改动销售额后差额自动重算。

[查看原图](../screenshots/officedex-excel-ai-formulas.webp)

</td>
</tr>
</table>

## 下载与快速开始

| 平台 | 安装包 | 安装步骤 |
| --- | --- | --- |
| [macOS 13+](https://github.com/officecli/officedex/releases/latest) | `OfficeDex-x.y.z-mac-arm64.dmg` (Apple Silicon) / `OfficeDex-x.y.z-mac-x64.dmg` (Intel) | 已使用 Developer ID 签名并通过 Apple 公证。将 OfficeDex 拖入“应用程序”文件夹。 |
| Windows | [officedex.ai/download/](https://officedex.ai/download/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_zh-CN_download) | 请前往下载页查看当前可用的 Windows 版本和安装说明。 |

打开本地文件，需要 AI 时在设置中选择模型。暂未发布官方 Linux 安装包。桌面运行环境要求见 [CONTRIBUTING.md](../../CONTRIBUTING.md)。

## 支持的 AI 模型与服务商（BYOK 与托管服务）

自带密钥（BYOK）时，在设置中填写端点、密钥和模型。可选的托管服务无需自备密钥，可能消耗积分。下表以关闭应用代理为前提。

| 连接方式 | 对话与编辑 | OfficeCLI 生成文档 | 请求路径 |
| --- | --- | --- | --- |
| Hosted Runtime | 支持 | 支持 | 官方托管代理 |
| 兼容 OpenAI 的 BYOK (OpenAI, DeepSeek, Kimi/Moonshot, Qwen, OpenRouter, Ollama, vLLM, LM Studio) | 支持 | 支持 (需兼容端点) | 直连 |
| OpenAI Responses 配置 | 支持 | 支持 (经兼容接口) | 直连 |
| Anthropic Messages (Claude) | 支持 | 不支持 | 直连 |
| 原生 Azure OpenAI 配置 | 不支持 | 不支持 | 暂不支持 |

[隐私](../../PRIVACY.md) · [FAQ](#常见问题)

## 搭配 OfficeCLI 与内置技能使用

[OfficeCLI](https://officecli.io/officecli/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_zh-CN_skills) 是独立分发的闭源命令行引擎，OfficeDex 内置兼容版本。开发者或 Claude Code、Codex、Cursor 等编程助手可通过 `officecli` CLI & Agent Skills 批量创建 .docx、.xlsx 和 .pptx，再用 OfficeDex 打开同一份文件，直观调整后交回，无需转换格式。

在 OfficeDex 中附上项目简报，选择 [`/doc-to-deck`](../../skills/doc-to-deck/SKILL.md)，输入：“为管理层制作 8 页幻灯片，保留原始数据，最后列出下一步行动。”

用 `doc-to-deck` 将简报做成幻灯片，用 `research-report` 生成带引文的报告，用 `sheet-data-analysis` 分析表格并制作图表，用 `grill-me` 厘清需求。PowerPoint 设计与动画流程见 [Skills](../../skills/)。

如需在终端使用，可单独安装 CLI。它与 OfficeDex 内置的可执行文件相互独立： [officecli/officecli](https://github.com/officecli/officecli)

```bash
npm install -g officecli
officecli new pptx "Team kickoff" --prompt "Create four slides on goals, roles, milestones and next steps." --no-publish
```

## VibeOfficing

- **格式**：直接操作原生标题、单元格和幻灯片对象。
- **记忆**：在同一对话中沿用文档上下文和之前的决定。
- **智能体**：说明目标，查看步骤，随时调整或停止。

## 实用指南与社区讨论

[OfficeDex 博客](https://officedex.ai/blog/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_zh-CN_blog) · [GitHub Discussions](https://github.com/officecli/officedex/discussions)

**Word**

- [Google Docs 转 Word：导出前检查五项版式设置](https://github.com/officecli/officedex/discussions/79)
- [Gemini 转 Word：导出对话与 Canvas 草稿](https://github.com/officecli/officedex/discussions/78)
- [Claude 转 Word：保留对话、Artifacts 和草稿的样式](https://github.com/officecli/officedex/discussions/76)

**Excel**

- [Google Sheets 转 Excel：导出前修正云端公式](https://github.com/officecli/officedex/discussions/77)

**PowerPoint**

- [用 AI 把 PDF 转成可编辑的 PowerPoint，而非整页图片](https://github.com/officecli/officedex/discussions/75)
- [Canva 转 PowerPoint：避免字体错位和图表变成图片](https://github.com/officecli/officedex/discussions/74)
- [Gemini 转 PowerPoint：两步导出 Canvas 并检查](https://github.com/officecli/officedex/discussions/73)
- [Claude Design 转可编辑 PowerPoint：交付清单](https://github.com/officecli/officedex/discussions/72)

## 常见问题

<details>
<summary><b>OfficeDex 免费开源吗？</b></summary>

是的。桌面工作台采用 GPL-3.0 许可，捆绑组件另有许可。模型服务商或托管套餐可能收费。

</details>

<details>
<summary><b>处理 Word、Excel 和 PowerPoint 文件可以用它替代 Microsoft Office 吗？</b></summary>

日常写作、计算和演示无需安装 Office。交付前建议在收件人使用的软件中核对复杂排版和特殊功能。

</details>

<details>
<summary><b>OfficeDex 和 OfficeCLI 有什么关系？</b></summary>

OfficeDex 是可视化工作台，OfficeCLI 是可独立更新的闭源生成引擎。

</details>

<details>
<summary><b>我的数据会上传到云端吗？</b></summary>

本地编辑在设备上完成。AI 请求可能包含提示词、选区和参考内容。BYOK 直连指定接口，托管请求经过官方代理。

</details>

<details>
<summary><b>能用自己的 OpenAI、Claude、Gemini、DeepSeek 或本地 Ollama 模型吗？</b></summary>

可以，取决于协议和任务。Gemini 需通过 OpenAI 兼容接口接入。Claude 的 Anthropic Messages 仅支持对话和编辑。

</details>

<details>
<summary><b>能搭配 Claude Code、Codex 或 Cursor 使用吗？</b></summary>

可以。让编程助手通过 Agent Skills 调用 OfficeCLI，再到 OfficeDex 中检查原生文件。

</details>

<details>
<summary><b>支持哪些文档格式？</b></summary>

可创建和编辑 Word (.docx)、Excel (.xlsx) 和 PowerPoint (.pptx)。PDF 可用作参考，不能直接在原文件中编辑。

</details>

<details>
<summary><b>可以离线使用 OfficeDex 吗？</b></summary>

本地文件在设备上打开和编辑。AI 需要可访问的模型，也可以是本地模型。除非已部署经验证的离线配置，否则即使使用 BYOK，OfficeCLI 默认仍会执行平台授权校验。

</details>

<details>
<summary><b>OfficeDex 收集使用数据或遥测信息吗？</b></summary>

使用统计默认开启。计数关联随机安装 ID，登录后还关联账号 ID，不含文档内容、文件名、提示词或错误消息。可关闭 **设置 → 关于与支持 → 隐私** 下的开关，也可在首次启动的提示中选择 **关闭统计**。 [隐私](../../PRIVACY.md)

</details>

<details>
<summary><b>如何反馈问题或提出功能建议？</b></summary>

请附应用版本、系统和复现步骤，或描述想完成的工作。安全漏洞请私下报告。 [GitHub Issues](https://github.com/officecli/officedex/issues) · [support@officedex.ai](mailto:support@officedex.ai)

</details>

## 架构与开发

```text
本地工作区 (.docx / .xlsx / .pptx)
    |
Electron 桌面工作台 (React 19, apps/shell) <--> 内置 Offline Kit 编辑器
    |
本地主机 <--> 内置 OfficeCLI 二进制文件 (JSON-RPC agent-bridge)
    |
    +--> BYOK (直连服务商)
    |    OpenAI / Anthropic / OpenAI-compatible / Local Ollama
    +--> Hosted Runtime
```

### 从源码运行

**浏览器界面开发**（Node.js 24）：直接启动桌面外壳的 Vite 开发服务器。

```bash
git clone https://github.com/officecli/officedex.git
cd officedex
npm ci
npm run dev:browser
```

**完整的 Electron 桌面应用**：执行 `npm ci` 后，按 [CONTRIBUTING.md](../../CONTRIBUTING.md) 在 `.env.desktop.local` 中设置以下四个绝对路径，再运行 `npm run dev`：

```text
OFFICEDEX_ELECTRON_BINARY
OFFICEDEX_KIT_BINARY
OFFICEDEX_EDITOR_DIST
OFFICEDEX_DEV_USER_DATA_DIR
```

**检查与测试**

```bash
npm run lint
npm test
npm run test:e2e
```

### 构建安装包

```bash
npm run dist:mac  # macOS
npm run dist:win  # Windows
```

[贡献指南](../../CONTRIBUTING.md) · [DEVELOPER_ONBOARDING.md](../DEVELOPER_ONBOARDING.md) · [CLAUDE.md](../../CLAUDE.md)

## 隐私、安全与许可

[隐私](../../PRIVACY.md) · [安全](../../SECURITY.md) · [更新日志](../../CHANGELOG.md) · [第三方声明](../../THIRD_PARTY_NOTICES.md) · [许可 (GPL-3.0)](../../LICENSE)

[X @officecli](https://x.com/officecli) · [GitHub Discussions](https://github.com/officecli/officedex/discussions) · [GitHub Issues](https://github.com/officecli/officedex/issues) · [support@officedex.ai](mailto:support@officedex.ai)
