<div align="center">

<img src="../build/icon.png" alt="" width="64" />

# OfficeDex

在 macOS 和 Windows 上，用 AI 创建和编辑 Word（DOCX）、Excel（XLSX）和 PowerPoint（PPTX）文档的开源桌面工作台。

**[下载](https://github.com/officecli/officedex/releases/latest)** · [officedex.ai](https://officedex.ai/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_zh_header) · [OfficeCLI](https://officecli.io/officecli/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_zh_header) · [Discord](https://discord.gg/ezAHMkdG) · [X](https://x.com/officecli) · [GPL-3.0](../LICENSE) · [English](../README.md)

</div>

![在 OfficeDex 中编辑 PowerPoint（.pptx）Design System 演示文稿，同时打开 Word（.docx）简报和 Excel（.xlsx）销售表格](screenshots/officedex-powerpoint-workspace.png)

---

## 核心能力

OfficeDex 是基于 [OfficeCLI 命令行引擎](https://officecli.io/officecli/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_zh_body) 打造的 GPL-3.0 开源桌面工作台，将原生 Word（`.docx`）、PowerPoint（`.pptx`）与 Excel（`.xlsx`）生成、内置编辑与选区 AI 协作整合在一个本地优先的桌面应用中，无需安装 Microsoft Office。

- **端到端原生 Office 文件** — 直接生成与编辑原生 OOXML（`.docx` / `.pptx` / `.xlsx`），不走 HTML 导出绕路，减少手动返工。
- **内置多标签页编辑器** — 在同一窗口中并行打开、查看和编辑 Word、PowerPoint 与 Excel 文档。
- **选区级 AI 协作（Dex）** — 选中任意段落、幻灯片或单元格区域，直接让 Dex 局部改写、重排或分析数据。
- **视觉上下文与实时任务流** — 支持粘贴截图或附带参考文档，实时查看执行步骤并在中途交互确认。
- **灵活的模型接入** — 可自带 LLM API Key（OpenAI、Anthropic、Azure 或 Ollama / vLLM 等 OpenAI 兼容服务），也可使用可选的托管运行时。

### Word（`.docx`）选区定向修改

直接让 Dex 在原文档中局部改写指定段落——OfficeDex 会把修改实时写入原生 `.docx` 并提供一键撤销（Undo），文档其余部分保持不变：

> 把 Next step 这一句改成一份待办清单，简报其他部分保持不变。

![OfficeDex 分栏对话将 Word（.docx）文档中的下一步原地改写为四项待办清单并支持一键撤销](screenshots/officedex-word-ai-edit.png)

### Excel（`.xlsx`）内置表格编辑与公式分析

无需打开 Excel，直接在 OfficeDex 中查看与编辑工作簿。选中销售数据区域，让 Dex 计算差额并在原表写入真实 Excel 公式，柱状图同步可见：

> 哪个月线上和门店的销售额差距最大？在 D1:D7 新增 Gap USD 列并填入公式。

![OfficeDex 分析 Excel（.xlsx）表格并在 D1:D7 写入真实公式，下方展示 Online USD 与 Store USD 柱状图](screenshots/officedex-excel-ai-formulas.png)

---

## 下载与快速开始

前往 **[github.com/officecli/officedex/releases/latest](https://github.com/officecli/officedex/releases/latest)** 下载最新版本。macOS 与 Windows 安装包均已内置兼容版本的 OfficeCLI 运行时。

| 平台 | 安装包 | 说明 |
| --- | --- | --- |
| macOS 12+（Apple Silicon / Intel） | `OfficeDex-x.y.z-mac-arm64.dmg` / `OfficeDex-x.y.z-mac-x64.dmg` | 已完成签名与 Apple 公证，打开 `.dmg` 拖入 Applications 即可。 |
| Windows 10/11（x64 / ARM64） | `OfficeDex-x.y.z-win-x64.exe` / `OfficeDex-x.y.z-win-arm64.exe` | 已完成 Authenticode 代码签名，双击运行安装。 |

Linux 官方安装包暂未发布，开发者可通过下方源码方式运行。

---

## VibeOfficing（AI 原生办公工作流）

开发者已经在用 **VibeCoding**——描述意图，让 AI 编写代码。**VibeOfficing** 将同样的工作流带入办公文档：

- **Format** — 直接面向原生 OOXML（`.docx` / `.pptx` / `.xlsx`）操作，遵循标题层级、模板结构与图表规范。
- **Memory** — 跨多轮迭代保留文档上下文与排版风格，后续修改保持一致。
- **Agent** — 流式展示任务进展，遇到歧义主动追问，随时可干预或取消。

---

## 开发与架构

### 从源码运行

```bash
git clone https://github.com/officecli/officedex.git
cd officedex
npm install

# 启动 Electron 桌面应用
npm run dev

# 类型检查、单元测试与桌面端 E2E
npm run lint
npm test
npm run test:e2e
```

如需单独调试前端界面，可运行 `npm run dev:browser` 启动 `apps/shell` 的 Vite 开发服务器。桌面端 E2E 测试会以隔离配置启动 Electron 与本地 Host。

### 构建安装包

```bash
npm run dist:mac   # macOS（需在 macOS 上执行）
npm run dist:win   # Windows（需在 Windows 上执行）
```

`scripts/build-v2-desktop.mjs` 会将签名后的安装包和更新元数据输出到指定目录。

### 架构说明

- **桌面端与界面** — Electron 应用托管位于 `apps/shell` 的 React 19 工作台。
- **本地 Host 与引擎** — 本地 Host 负责会话、工作区存储与文档生成，通过 JSON-RPC `agent-bridge` 调用内置的 `officecli` 可执行文件。
- **内置编辑器** — 独立打包的 Offline Kit 运行时通过桌面端编辑器桥接直接打开与编辑 Office 文档。
- **运行时更新** — 独立的 OfficeCLI 更新器会在启用用户本地数据目录中的新版本前，校验版本号、二进制摘要与 bridge 能力。

更多开发上手说明与仓库规范请见 [`DEVELOPER_ONBOARDING.md`](DEVELOPER_ONBOARDING.md) 与 [`../CLAUDE.md`](../CLAUDE.md)。

---

## 常见问题

<details>
<summary><b>OfficeDex 和 OfficeCLI 是什么关系？</b></summary>

OfficeDex 是采用 GPL-3.0 协议的开源可视化桌面工作台；OfficeCLI 是独立分发的闭源命令行文档生成引擎。OfficeDex 桌面端内置兼容版本的 OfficeCLI，并支持独立更新引擎。

</details>

<details>
<summary><b>数据会上传到云端吗？</b></summary>

默认情况下，你的文件保留在本地：

- 文档读取、编辑与生成均在本地机器完成。
- 使用自有 LLM Provider（OpenAI、Anthropic、Azure 或自部署接口）时，请求直连你配置的服务商，不经 OfficeDex 中转。
- 生成的文件存放在本地工作区（macOS 默认 `~/Library/Application Support/OfficeDex/workspace`，Windows 默认 `%APPDATA%/OfficeDex/workspace`，也可在设置中改为其他目录）。

如果主动启用 **Hosted Runtime（托管运行时）** 以免去自行配置 API Key，模型请求会经过官方托管代理，应用内会有明确提示。

</details>

<details>
<summary><b>可以使用自己的 OpenAI / Claude / 本地模型接口吗？</b></summary>

可以。在设置中填入 `baseUrl`、`apiKey` 和 `model` 即可，支持 OpenAI、Anthropic Claude、Azure OpenAI，以及 DeepSeek、Moonshot、Ollama、vLLM、LM Studio 等 OpenAI 兼容服务。

</details>

<details>
<summary><b>支持哪些文档格式？</b></summary>

| 输入 | 输出 | 内置编辑 / 预览 |
| --- | --- | --- |
| 自然语言指令 | `.docx` / `.pptx` / `.xlsx` / `.pdf` | 支持 |
| 参考文档（`.docx` / `.pdf` / `.md`） | 同上 | 支持 |
| 粘贴或上传参考图片 | 同上 | 支持 |

</details>

<details>
<summary><b>能离线使用吗？</b></summary>

在桌面工作台内打开和编辑本地文档不会上传你的文件。AI 文档生成需要配置 LLM 接口（云端 API 或本地 OpenAI 兼容服务）；此外，内置的 OfficeCLI 运行时默认会执行平台授权校验，除非配置了经验证的离线授权方案，不支持无条件纯离线运行。

你也可以在设置中手动指定本地 OfficeCLI 二进制路径。

</details>

<details>
<summary><b>遇到 Bug 怎么反馈？</b></summary>

可在应用内打开 **设置 → 高级 → 上报问题（Report Issue）** 提交带可选诊断信息的反馈，或直接提交 [GitHub Issue](https://github.com/officecli/officedex/issues) / 发送邮件至 [support@officedex.ai](mailto:support@officedex.ai)。

</details>

---

## 实用指南与社区讨论

常见格式转换与工作流排查清单（完整图文教程见 [OfficeDex 博客](https://officedex.ai/blog/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_zh_blog)）：

- **Word（`.docx`）**
  - [Google Docs 转 Word（`.docx`）：导出前修复 5 项版式设置](https://github.com/officecli/officedex/discussions/79)
  - [Gemini 导出 Word（`.docx`）：干净导出对话与 Canvas 草稿](https://github.com/officecli/officedex/discussions/78)
  - [Claude 导出 Word（`.docx`）：导出对话、Artifacts 与草稿不破坏样式](https://github.com/officecli/officedex/discussions/76)
- **Excel（`.xlsx`）**
  - [Google Sheets 转 Excel（`.xlsx`）：导出前修复云端公式兼容问题](https://github.com/officecli/officedex/discussions/77)
- **PowerPoint（`.pptx`）**
  - [AI 将 PDF 转为可编辑 PowerPoint（`.pptx`）：生成原生幻灯片而非扁平图片](https://github.com/officecli/officedex/discussions/75)
  - [Canva 导出 PowerPoint（`.pptx`）：避免字体偏移与图表被栅格化](https://github.com/officecli/officedex/discussions/74)
  - [Google Gemini 演示文稿转 PowerPoint（`.pptx`）：两步导出与检查清单](https://github.com/officecli/officedex/discussions/73)
  - [Claude Design 演示文稿转可编辑 PowerPoint（`.pptx`）：交付检查清单](https://github.com/officecli/officedex/discussions/72)

浏览全部主题或发起新讨论：**[GitHub Discussions](https://github.com/officecli/officedex/discussions)**。

---

## 反馈与贡献

- **Issue 与 PR**：[GitHub Issues](https://github.com/officecli/officedex/issues) · [GitHub Discussions](https://github.com/officecli/officedex/discussions)
- **社区与支持**：[Discord](https://discord.gg/ezAHMkdG) · [support@officedex.ai](mailto:support@officedex.ai)
