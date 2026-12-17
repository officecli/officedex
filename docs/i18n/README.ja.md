<div align="center">

<img src="../../build/icon.png" alt="OfficeDex オープンソース AI ワークスペースのロゴ" width="64" />

# OfficeDex

**無料で使えるオープンソースの Microsoft Office 代替ソフト。** macOS と Windows で Word (.docx)、Excel (.xlsx)、PowerPoint (.pptx) を扱える AI オフィススイートです。Microsoft Office のインストールは不要です。

OfficeDex のデスクトップワークスペースには GPL-3.0-only が適用されます。同梱の OfficeCLI エンジンと内蔵エディターのコンポーネントには別のライセンスが適用されます（[THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md) 参照）。

<p align="center">
  <a href="../../LICENSE"><img src="https://img.shields.io/github/license/officecli/officedex?label=license" alt="GPL-3.0" /></a>
  <a href="https://github.com/officecli/officedex/releases/latest"><img src="https://img.shields.io/github/v/release/officecli/officedex" alt="ダウンロード · GitHub Releases" /></a>
  <a href="https://github.com/officecli/officedex/releases"><img src="https://img.shields.io/github/downloads/officecli/officedex/total" alt="OfficeDex · GitHub Downloads" /></a>
  <a href="https://github.com/officecli/officedex/stargazers"><img src="https://img.shields.io/github/stars/officecli/officedex?style=flat" alt="OfficeDex · GitHub Stars" /></a>
  <a href="https://x.com/officecli"><img src="https://img.shields.io/badge/X-%40officecli-111111?logo=x" alt="@officecli on X" /></a>
</p>

<p align="center">
  <a href="../../README.md">English</a> · <a href="./README.zh-CN.md">简体中文</a> · <a href="./README.zh-TW.md">繁體中文</a> · <b>日本語</b> · <a href="./README.ko.md">한국어</a> · <a href="./README.de.md">Deutsch</a> · <a href="./README.fr.md">Français</a> · <a href="./README.es.md">Español</a> · <a href="./README.pt-BR.md">Português</a>
</p>

[ダウンロード](#ダウンロードと使い方) · [デモ](#デモ) · [モデルとプライバシー](#対応する-ai-モデルとプロバイダーbyok-とホスト型) · [OfficeCLI とスキル](#officecli-と組み込みスキルの連携) · [ガイド](#実践ガイドとディスカッション) · [よくある質問](#よくある質問) · [公式サイト](https://officedex.ai/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_ja_header) · [OfficeCLI](https://officecli.io/officecli/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_ja_cli) · [プライバシー](../../PRIVACY.md)

</div>

<img src="../screenshots/officedex-powerpoint-workspace.webp" alt="OfficeDex で開いた全9枚のデザインシステム資料と Word、Excel のタブ" width="100%" />

OfficeDex は OfficeCLI を搭載し、ローカルでの作業を基本とするデスクトップアプリです。既存のファイルを開くことも、Dex に下書きを頼むこともできます。同僚にはそのまま編集できる OOXML ファイルを渡せます。

- **ひとつのウィンドウ**で企画書、売上表、スライドのタブを切り替え。
- **選択範囲だけを編集**。段落、スライド、セル範囲を指定して Dex に依頼。
- **モデルを選択**。自分の API キー、ローカルモデル、ホスト型サービスに対応。

**[macOS](https://github.com/officecli/officedex/releases/latest) · [Windows](https://officedex.ai/download/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_ja_download)**

## デモ

**画像を使った対話型の計画作り**：スクリーンショットを貼り付けるか参考資料を添付します。手順をリアルタイムで確認し、質問に答えながら計画を調整できます。以下では実際のアプリ画面で要点を順に示します。

### 1 · PowerPoint (.pptx) — スライドの生成、デザイン変更、編集

<table>
<tr>
<td width="62%">
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="../screenshots/officedex-powerpoint-workspace.webp" />
  <img src="../screenshots/officedex-pptx-demo.webp" alt="全 9 枚の PowerPoint 資料「Design System」（.pptx）と Word、Excel のタブを OfficeDex で同時に開いた画面を 4 ステップで紹介" width="100%" />
</picture>
</td>
<td>

> 企画書を9枚のスライドにまとめて。テンプレートの書体と配色を保ち、表紙を作り直して。

資料とスライドをタブで切り替え、順序を確認して表紙を調整します。文字や図形は PowerPoint でも編集できます。

[原寸で表示](../screenshots/officedex-powerpoint-workspace.webp)

</td>
</tr>
</table>

### 2 · Word (.docx) — 指定箇所の書き換えとワンクリックでの取り消し

<table>
<tr>
<td width="62%">
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="../screenshots/officedex-word-ai-edit.webp" />
  <img src="../screenshots/officedex-word-demo.webp" alt="Dex が Word（.docx）の Next step 段落を 4 項目のチェックリストに変更。ワンクリックで元に戻せます" width="100%" />
</picture>
</td>
<td>

> Next step の一文をチェックリストにして。他の箇所は変えないで。

Dex が4項目に書き換えます。決定事項、根拠、対象範囲はそのままです。**Undo** で元に戻せます。

[原寸で表示](../screenshots/officedex-word-ai-edit.webp)

</td>
</tr>
</table>

### 3 · Excel (.xlsx) — 表計算、データ分析、自動再計算

<table>
<tr>
<td width="62%">
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="../screenshots/officedex-excel-ai-formulas.webp" />
  <img src="../screenshots/officedex-excel-demo.webp" alt="Dex が Excel の月別縦棒グラフの横で =B2-C2 から =B7-C7 を使って売上の差を計算。6 月は 650 ドル" width="100%" />
</picture>
</td>
<td>

> オンラインと店舗の売上の差が最大の月は？ D1:D7 に Gap USD 列を追加して数式を入れて。

売上範囲を選択します。最大は6月の **650ドル**。グラフの横で `=B2-C2` から `=B7-C7` までの数式を確認できます。売上を変えると差額も変わります。

[原寸で表示](../screenshots/officedex-excel-ai-formulas.webp)

</td>
</tr>
</table>

## ダウンロードと使い方

| 環境 | インストーラー | 手順 |
| --- | --- | --- |
| [macOS 13+](https://github.com/officecli/officedex/releases/latest) | `OfficeDex-x.y.z-mac-arm64.dmg` (Apple Silicon) / `OfficeDex-x.y.z-mac-x64.dmg` (Intel) | Developer ID で署名済み、Apple の公証済みです。OfficeDex を「アプリケーション」にドラッグします。 |
| Windows | [officedex.ai/download/](https://officedex.ai/download/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_ja_download) | 入手可能な Windows 版とインストール手順はダウンロードページでご確認ください。 |

ローカルファイルを開き、AI を使うときは設定でモデルを選びます。Linux 用の公式インストーラーはありません。デスクトップ版の動作要件は [CONTRIBUTING.md](../../CONTRIBUTING.md) をご覧ください。

## 対応する AI モデルとプロバイダー（BYOK とホスト型）

BYOK では設定でエンドポイント、キー、モデルを指定します。任意の Hosted Runtime は個人のキーが不要ですが、クレジットを消費する場合があります。以下はアプリのプロキシがオフの場合です。

| 接続方法 | チャットと編集 | OfficeCLI による生成 | 通信経路 |
| --- | --- | --- | --- |
| Hosted Runtime | 可 | 可 | 公式ホスト型プロキシ |
| OpenAI 互換 BYOK (OpenAI, DeepSeek, Kimi/Moonshot, Qwen, OpenRouter, Ollama, vLLM, LM Studio) | 可 | 可 (互換エンドポイントが必要) | 直接接続 |
| OpenAI Responses プロファイル | 可 | 可 (互換 API 経由) | 直接接続 |
| Anthropic Messages (Claude) | 可 | 不可 | 直接接続 |
| ネイティブ Azure OpenAI プロファイル | 不可 | 不可 | 現在未対応 |

[プライバシー](../../PRIVACY.md) · [FAQ](#よくある質問)

## OfficeCLI と組み込みスキルの連携

[OfficeCLI](https://officecli.io/officecli/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_ja_skills) は別途配布されるクローズドソースのコマンドラインエンジンで、OfficeDex にも互換版が同梱されます。開発者や Claude Code、Codex、Cursor などのエージェントは `officecli` CLI & Agent Skills で .docx、.xlsx、.pptx を作成できます。同じファイルを OfficeDex で開き、見た目を整えて変換せずに返せます。

OfficeDex に企画書を添付し、[`/doc-to-deck`](../../skills/doc-to-deck/SKILL.md) を選びます。例：「経営陣向けに 8 枚のスライドを作成。元の数値を維持し、最後に次の行動をまとめてください。」

資料をスライドにする `doc-to-deck`、出典付きの報告書を作る `research-report`、数式やグラフを扱う `sheet-data-analysis`、要件を整理する `grill-me` を利用できます。PowerPoint のデザインとアニメーションの手順は [Skills](../../skills/) をご覧ください。

ターミナルで使う場合は、OfficeDex 同梱のバイナリとは別に単体版 CLI をインストールします。 [officecli/officecli](https://github.com/officecli/officecli)

```bash
npm install -g officecli
officecli new pptx "Team kickoff" --prompt "Create four slides on goals, roles, milestones and next steps." --no-publish
```

## VibeOfficing

- **書式**：見出し、セル、スライドのオブジェクトを直接操作。
- **記憶**：文書の内容と会話での決定を次の編集に反映。
- **エージェント**：目的を伝え、手順を確認し、途中で方向転換や停止が可能。

## 実践ガイドとディスカッション

[OfficeDex ブログ](https://officedex.ai/blog/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_ja_blog) · [GitHub Discussions](https://github.com/officecli/officedex/discussions)

**Word**

- [Google ドキュメントから Word へ：出力前に確認する5つの設定](https://github.com/officecli/officedex/discussions/79)
- [Gemini から Word へ：チャットと Canvas の下書きを出力](https://github.com/officecli/officedex/discussions/78)
- [Claude から Word へ：チャット、Artifacts、下書きのスタイルを維持](https://github.com/officecli/officedex/discussions/76)

**Excel**

- [Google スプレッドシートから Excel へ：クラウド固有の数式を修正](https://github.com/officecli/officedex/discussions/77)

**PowerPoint**

- [AI で PDF を画像ではなく編集可能な PowerPoint に変換](https://github.com/officecli/officedex/discussions/75)
- [Canva から PowerPoint へ：フォントのずれやグラフの画像化を防ぐ](https://github.com/officecli/officedex/discussions/74)
- [Gemini から PowerPoint へ：Canvas の出力と確認の2ステップ](https://github.com/officecli/officedex/discussions/73)
- [Claude Design から編集可能な PowerPoint へ：引き渡しチェックリスト](https://github.com/officecli/officedex/discussions/72)

## よくある質問

<details>
<summary><b>OfficeDex は無料のオープンソースですか？</b></summary>

はい。デスクトップアプリは GPL-3.0 です。同梱品には別の条件があり、AI の利用料が発生する場合があります。

</details>

<details>
<summary><b>Word、Excel、PowerPoint の作業に Microsoft Office の代わりに使えますか？</b></summary>

日常の文書作成、計算、プレゼンには使えます。複雑なレイアウトや特殊機能は提出先のアプリでも確認してください。

</details>

<details>
<summary><b>OfficeDex と OfficeCLI の関係は？</b></summary>

OfficeDex は画面上で作業するアプリです。OfficeCLI は単独で更新できるクローズドソースの生成エンジンです。

</details>

<details>
<summary><b>データはクラウドに送られますか？</b></summary>

ローカル編集は端末内で行います。AI の指示、選択内容、参考資料は BYOK なら指定先に直接、Hosted なら公式プロキシ経由で送信される場合があります。

</details>

<details>
<summary><b>自分の OpenAI、Claude、Gemini、DeepSeek やローカルの Ollama を使えますか？</b></summary>

はい。用途と API によります。Gemini には OpenAI 互換の接続先が必要です。Claude の Anthropic Messages はチャットと編集専用です。

</details>

<details>
<summary><b>Claude Code、Codex、Cursor と一緒に使えますか？</b></summary>

はい。エージェントに Agent Skills で OfficeCLI を実行させ、成果物を OfficeDex で確認します。

</details>

<details>
<summary><b>対応する文書形式は？</b></summary>

Word (.docx)、Excel (.xlsx)、PowerPoint (.pptx) の作成と編集に対応します。PDF は参考資料として使えますが、直接編集はできません。

</details>

<details>
<summary><b>オフラインで使えますか？</b></summary>

ローカルファイルは端末上で開いて編集できます。AI にはローカルを含むモデルへの接続が必要です。検証済みのオフライン設定を導入しない限り、BYOK でも OfficeCLI は既定でプラットフォームのライセンス認証を行います。

</details>

<details>
<summary><b>利用データやテレメトリは収集されますか？</b></summary>

利用回数の共有は既定でオンです。集計値はランダムなインストール ID とログイン後のアカウント ID に紐づき、文書内容、ファイル名、プロンプト、エラー文は含みません。英語表示では **Settings → About & support → Privacy** をオフにするか、初回起動時の通知で **Turn off** を選びます。 [プライバシー](../../PRIVACY.md)

</details>

<details>
<summary><b>不具合の報告や機能の要望はどこから？</b></summary>

バージョン、OS、再現手順または希望する作業をお知らせください。脆弱性は非公開で報告してください。 [GitHub Issues](https://github.com/officecli/officedex/issues) · [support@officedex.ai](mailto:support@officedex.ai)

</details>

## アーキテクチャと開発

```text
ローカル作業領域 (.docx / .xlsx / .pptx)
    |
Electron デスクトップアプリ (React 19, apps/shell) <--> 内蔵 Offline Kit エディター
    |
ローカルホスト <--> 同梱 OfficeCLI バイナリ (JSON-RPC agent-bridge)
    |
    +--> BYOK (直接接続)
    |    OpenAI / Anthropic / OpenAI-compatible / Local Ollama
    +--> Hosted Runtime
```

### ソースから実行

**ブラウザー UI の開発**（Node.js 24）：シェルの Vite 開発サーバーを直接起動します。

```bash
git clone https://github.com/officecli/officedex.git
cd officedex
npm ci
npm run dev:browser
```

**Electron デスクトップ版**：`npm ci` の後、[CONTRIBUTING.md](../../CONTRIBUTING.md) に従い `.env.desktop.local` に次の 4 つの絶対パスを設定し、`npm run dev` を実行します。

```text
OFFICEDEX_ELECTRON_BINARY
OFFICEDEX_KIT_BINARY
OFFICEDEX_EDITOR_DIST
OFFICEDEX_DEV_USER_DATA_DIR
```

**チェックとテスト**

```bash
npm run lint
npm test
npm run test:e2e
```

### インストーラーの作成

```bash
npm run dist:mac  # macOS
npm run dist:win  # Windows
```

[貢献ガイド](../../CONTRIBUTING.md) · [DEVELOPER_ONBOARDING.md](../DEVELOPER_ONBOARDING.md) · [CLAUDE.md](../../CLAUDE.md)

## プライバシー、セキュリティ、ライセンス

[プライバシー](../../PRIVACY.md) · [セキュリティ](../../SECURITY.md) · [変更履歴](../../CHANGELOG.md) · [第三者の権利表記](../../THIRD_PARTY_NOTICES.md) · [ライセンス (GPL-3.0)](../../LICENSE)

[X @officecli](https://x.com/officecli) · [GitHub Discussions](https://github.com/officecli/officedex/discussions) · [GitHub Issues](https://github.com/officecli/officedex/issues) · [support@officedex.ai](mailto:support@officedex.ai)
