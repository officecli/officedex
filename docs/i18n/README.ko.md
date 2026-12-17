<div align="center">

<img src="../../build/icon.png" alt="OfficeDex 오픈 소스 AI 데스크톱 작업 공간 로고" width="64" />

# OfficeDex

**Microsoft Office를 대신하는 무료 오픈 소스 AI 오피스 제품군입니다.** macOS와 Windows에서 Microsoft Office 설치 없이 Word (.docx), Excel (.xlsx), PowerPoint (.pptx) 파일을 다루세요.

OfficeDex 데스크톱 작업 공간에는 GPL-3.0-only 라이선스가 적용됩니다. 함께 배포되는 OfficeCLI 엔진과 내장 편집기 구성 요소에는 별도 라이선스가 적용됩니다([THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md) 참조).

<p align="center">
  <a href="../../LICENSE"><img src="https://img.shields.io/github/license/officecli/officedex?label=license" alt="GPL-3.0" /></a>
  <a href="https://github.com/officecli/officedex/releases/latest"><img src="https://img.shields.io/github/v/release/officecli/officedex" alt="다운로드 · GitHub Releases" /></a>
  <a href="https://github.com/officecli/officedex/releases"><img src="https://img.shields.io/github/downloads/officecli/officedex/total" alt="OfficeDex · GitHub Downloads" /></a>
  <a href="https://github.com/officecli/officedex/stargazers"><img src="https://img.shields.io/github/stars/officecli/officedex?style=flat" alt="OfficeDex · GitHub Stars" /></a>
  <a href="https://x.com/officecli"><img src="https://img.shields.io/badge/X-%40officecli-111111?logo=x" alt="@officecli on X" /></a>
</p>

<p align="center">
  <a href="../../README.md">English</a> · <a href="./README.zh-CN.md">简体中文</a> · <a href="./README.zh-TW.md">繁體中文</a> · <a href="./README.ja.md">日本語</a> · <b>한국어</b> · <a href="./README.de.md">Deutsch</a> · <a href="./README.fr.md">Français</a> · <a href="./README.es.md">Español</a> · <a href="./README.pt-BR.md">Português</a>
</p>

[다운로드](#다운로드-및-시작하기) · [데모](#데모) · [모델과 개인정보](#지원하는-ai-모델과-제공업체-byok-및-호스팅) · [OfficeCLI 및 스킬](#officecli-및-내장-스킬-활용하기) · [가이드](#실전-가이드와-토론) · [자주 묻는 질문](#자주-묻는-질문) · [공식 사이트](https://officedex.ai/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_ko_header) · [OfficeCLI](https://officecli.io/officecli/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_ko_cli) · [개인정보 보호](../../PRIVACY.md)

</div>

<img src="../screenshots/officedex-powerpoint-workspace.webp" alt="OfficeDex에서 연 디자인 시스템 슬라이드 9장과 Word 및 Excel 탭" width="100%" />

OfficeDex는 OfficeCLI를 기반으로 로컬 작업을 우선하는 데스크톱 앱입니다. 기존 파일을 열거나 Dex에 초안을 요청하세요. 동료는 같은 OOXML 원본 파일에서 바로 편집을 이어 갈 수 있습니다.

- **한 창에서 작업**: 탭으로 기획서, 매출표, 슬라이드를 오갑니다.
- **선택 영역만 편집**: 문단, 슬라이드 또는 셀 범위를 선택하고 Dex에 변경 사항을 알려 주세요.
- **모델 선택**: 개인 키나 로컬 모델을 사용하거나 호스팅 서비스를 선택하세요.

**[macOS](https://github.com/officecli/officedex/releases/latest) · [Windows](https://officedex.ai/download/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_ko_download)**

## 데모

**시각 자료와 대화형 계획**: 스크린샷을 붙여 넣거나 참고 파일을 첨부하세요. 진행 단계를 실시간으로 보며 추가 질문에 답하고 계획을 조정할 수 있습니다. 아래 애니메이션은 실제 앱 화면에서 핵심 단계를 짚어 줍니다.

### 1 · PowerPoint (.pptx) — 슬라이드 생성, 디자인 변경 및 편집

<table>
<tr>
<td width="62%">
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="../screenshots/officedex-powerpoint-workspace.webp" />
  <img src="../screenshots/officedex-pptx-demo.webp" alt="OfficeDex에서 슬라이드 9장으로 구성된 Design System PowerPoint(.pptx) 자료와 Word 및 Excel 탭을 함께 보여 주는 4단계 데모" width="100%" />
</picture>
</td>
<td>

> 기획서를 슬라이드 9장으로 만들어 줘. 서식 파일의 글꼴과 색을 유지하고 표지만 새로 디자인해 줘.

자료와 슬라이드 탭을 오가며 순서를 확인하고 표지를 다듬습니다. 텍스트와 도형은 PowerPoint에서도 편집할 수 있습니다.

[스크린샷 원본 보기](../screenshots/officedex-powerpoint-workspace.webp)

</td>
</tr>
</table>

### 2 · Word (.docx) — 지정한 문장만 수정하고 클릭 한 번으로 실행 취소

<table>
<tr>
<td width="62%">
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="../screenshots/officedex-word-ai-edit.webp" />
  <img src="../screenshots/officedex-word-demo.webp" alt="Dex가 Word(.docx)의 Next step 문단을 항목 4개의 체크리스트로 바꾸고 한 번에 실행 취소할 수 있는 화면" width="100%" />
</picture>
</td>
<td>

> Next step 문장을 체크리스트로 바꾸고 나머지는 그대로 둬.

Dex가 해당 위치에 네 항목을 작성합니다. 결정 사항, 근거, 범위는 그대로입니다. **Undo**를 누르면 되돌릴 수 있습니다.

[스크린샷 원본 보기](../screenshots/officedex-word-ai-edit.webp)

</td>
</tr>
</table>

### 3 · Excel (.xlsx) — 내장 스프레드시트 편집, 분석 및 실시간 수식

<table>
<tr>
<td width="62%">
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="../screenshots/officedex-excel-ai-formulas.webp" />
  <img src="../screenshots/officedex-excel-demo.webp" alt="Dex가 Excel 월별 세로 막대 차트 옆에서 =B2-C2부터 =B7-C7까지의 수식으로 6월 매출 차이 650달러를 계산하는 화면" width="100%" />
</picture>
</td>
<td>

> 온라인과 매장 매출의 차이가 가장 큰 달은 언제야? D1:D7에 Gap USD 열과 수식을 넣어 줘.

매출 범위를 선택합니다. 6월이 **650달러**로 가장 큽니다. 차트 옆의 `=B2-C2`부터 `=B7-C7`까지 매출을 바꾸면 차액이 다시 계산됩니다.

[스크린샷 원본 보기](../screenshots/officedex-excel-ai-formulas.webp)

</td>
</tr>
</table>

## 다운로드 및 시작하기

| 플랫폼 | 설치 파일 | 설치 방법 |
| --- | --- | --- |
| [macOS 13+](https://github.com/officecli/officedex/releases/latest) | `OfficeDex-x.y.z-mac-arm64.dmg` (Apple Silicon) / `OfficeDex-x.y.z-mac-x64.dmg` (Intel) | Developer ID로 서명하고 Apple 공증을 받았습니다. OfficeDex를 응용 프로그램 폴더로 드래그하세요. |
| Windows | [officedex.ai/download/](https://officedex.ai/download/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_ko_download) | 다운로드 페이지에서 현재 제공되는 Windows 버전과 설치 방법을 확인하세요. |

로컬 파일을 열고 AI를 쓰려면 설정에서 모델을 선택하세요. 공식 Linux 설치 파일은 제공하지 않습니다. 데스크톱 실행 요건은 [CONTRIBUTING.md](../../CONTRIBUTING.md) 문서를 참고하세요.

## 지원하는 AI 모델과 제공업체 (BYOK 및 호스팅)

개인 키 사용 시(BYOK) 설정에서 엔드포인트, 키, 모델을 입력하세요. 선택 사항인 Hosted Runtime은 개인 키가 필요 없지만 크레딧이 차감될 수 있습니다. 아래 표는 앱 프록시를 끈 경우입니다.

| 연결 방식 | 채팅 및 편집 | OfficeCLI 문서 생성 | 요청 경로 |
| --- | --- | --- | --- |
| Hosted Runtime | 가능 | 가능 | 공식 호스팅 프록시 |
| OpenAI 호환 BYOK (OpenAI, DeepSeek, Kimi/Moonshot, Qwen, OpenRouter, Ollama, vLLM, LM Studio) | 가능 | 가능 (호환 엔드포인트 필요) | 직접 연결 |
| OpenAI Responses 프로필 | 가능 | 가능 (호환 경로 이용) | 직접 연결 |
| Anthropic Messages (Claude) | 가능 | 불가 | 직접 연결 |
| Azure OpenAI 기본 프로필 | 불가 | 불가 | 현재 미지원 |

[개인정보 보호](../../PRIVACY.md) · [FAQ](#자주-묻는-질문)

## OfficeCLI 및 내장 스킬 활용하기

[OfficeCLI](https://officecli.io/officecli/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_ko_skills)는 별도로 배포하는 비공개 소스 명령줄 엔진이며 OfficeDex에 호환 버전이 포함됩니다. 개발자와 Claude Code, Codex, Cursor 같은 코딩 에이전트는 `officecli` CLI & Agent Skills로 .docx, .xlsx, .pptx 파일을 만들 수 있습니다. 변환 없이 같은 파일을 OfficeDex에서 열어 눈으로 확인하고 다듬으세요.

OfficeDex에 기획서를 첨부하고 [`/doc-to-deck`](../../skills/doc-to-deck/SKILL.md) 명령을 선택한 뒤 “경영진용 슬라이드 8장을 만들어 주세요. 원본 수치를 유지하고 마지막에 다음 단계를 정리해 주세요.”라고 요청하세요.

문서로 슬라이드를 만드는 `doc-to-deck`, 출처를 밝힌 보고서를 쓰는 `research-report`, 수식과 차트를 만드는 `sheet-data-analysis`, 요구 사항을 정리하는 `grill-me`가 있습니다. PowerPoint 디자인 및 애니메이션 절차: [Skills](../../skills/)

터미널에서 사용하려면 OfficeDex에 포함된 실행 파일과 별개로 독립형 CLI를 설치하세요. [officecli/officecli](https://github.com/officecli/officecli)

```bash
npm install -g officecli
officecli new pptx "Team kickoff" --prompt "Create four slides on goals, roles, milestones and next steps." --no-publish
```

## VibeOfficing

- **형식**: 제목, 셀, 슬라이드 개체를 직접 다룹니다.
- **기억**: 문서 맥락과 대화에서 정한 내용을 다음 편집에 반영합니다.
- **에이전트**: 목표를 설명하고 단계를 보며 작업을 조정하거나 중지합니다.

## 실전 가이드와 토론

[OfficeDex 블로그](https://officedex.ai/blog/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_ko_blog) · [GitHub Discussions](https://github.com/officecli/officedex/discussions)

**Word**

- [Google Docs에서 Word로: 내보내기 전 레이아웃 점검 다섯 가지](https://github.com/officecli/officedex/discussions/79)
- [Gemini에서 Word로: 채팅과 Canvas 초안 내보내기](https://github.com/officecli/officedex/discussions/78)
- [Claude에서 Word로: 채팅, Artifacts, 초안의 스타일 유지](https://github.com/officecli/officedex/discussions/76)

**Excel**

- [Google Sheets에서 Excel로: 클라우드 전용 수식 수정](https://github.com/officecli/officedex/discussions/77)

**PowerPoint**

- [AI로 PDF를 이미지가 아닌 편집 가능한 PowerPoint로 변환](https://github.com/officecli/officedex/discussions/75)
- [Canva에서 PowerPoint로: 글꼴 밀림과 차트 이미지화 방지](https://github.com/officecli/officedex/discussions/74)
- [Gemini에서 PowerPoint로: Canvas 내보내기와 검토 두 단계](https://github.com/officecli/officedex/discussions/73)
- [Claude Design에서 편집 가능한 PowerPoint로: 인계 체크리스트](https://github.com/officecli/officedex/discussions/72)

## 자주 묻는 질문

<details>
<summary><b>OfficeDex는 무료 오픈 소스인가요?</b></summary>

네. 데스크톱 앱에는 GPL-3.0이 적용됩니다. 포함된 구성 요소는 별도 조건을 따르며 AI 사용료가 발생할 수 있습니다.

</details>

<details>
<summary><b>Word, Excel, PowerPoint 작업에서 Microsoft Office를 대신할 수 있나요?</b></summary>

일상적인 글쓰기, 계산, 발표에는 가능합니다. 복잡한 레이아웃과 특수 기능은 받는 사람의 앱에서도 확인하세요.

</details>

<details>
<summary><b>OfficeDex와 OfficeCLI는 어떤 관계인가요?</b></summary>

OfficeDex는 시각적 작업 공간입니다. OfficeCLI는 별도로 업데이트할 수 있는 비공개 소스 생성 엔진입니다.

</details>

<details>
<summary><b>데이터가 클라우드에 올라가나요?</b></summary>

로컬 편집은 기기에서 이루어집니다. 프롬프트, 선택 내용과 참고 자료가 BYOK에서는 지정한 서버로 직접, Hosted에서는 공식 프록시를 통해 전송될 수 있습니다.

</details>

<details>
<summary><b>개인 OpenAI, Claude, Gemini, DeepSeek 또는 로컬 Ollama 모델을 쓸 수 있나요?</b></summary>

네. 프로토콜과 작업에 따라 다릅니다. Gemini는 OpenAI 호환 엔드포인트가 필요합니다. Claude의 Anthropic Messages는 채팅과 편집 전용입니다.

</details>

<details>
<summary><b>Claude Code, Codex, Cursor와 함께 쓸 수 있나요?</b></summary>

네. 에이전트가 Agent Skills로 OfficeCLI를 실행한 뒤 OfficeDex에서 결과 파일을 확인하세요.

</details>

<details>
<summary><b>어떤 문서 형식을 지원하나요?</b></summary>

Word (.docx), Excel (.xlsx), PowerPoint (.pptx)를 만들고 편집합니다. PDF는 참고할 수 있지만 직접 편집할 수는 없습니다.

</details>

<details>
<summary><b>오프라인에서도 사용할 수 있나요?</b></summary>

로컬 파일은 기기에서 열고 편집합니다. AI는 로컬을 포함해 연결 가능한 모델이 필요합니다. 검증된 오프라인 구성이 없으면 BYOK에서도 OfficeCLI는 기본적으로 플랫폼 라이선스를 확인합니다.

</details>

<details>
<summary><b>사용 데이터나 원격 측정 정보를 수집하나요?</b></summary>

사용 통계 공유는 기본적으로 켜져 있습니다. 집계 횟수는 임의 설치 ID 및 로그인 후 계정 ID와 연결되며 문서 내용, 파일명, 프롬프트, 오류 메시지는 제외됩니다. 영어 UI에서 **Settings → About & support → Privacy** 스위치를 끄거나 첫 실행 안내에서 **Turn off** 버튼을 선택하세요. [개인정보 보호](../../PRIVACY.md)

</details>

<details>
<summary><b>버그 신고나 기능 요청은 어떻게 하나요?</b></summary>

앱 버전, OS, 재현 단계 또는 필요한 작업을 알려 주세요. 보안 취약점은 비공개로 신고하세요. [GitHub Issues](https://github.com/officecli/officedex/issues) · [support@officedex.ai](mailto:support@officedex.ai)

</details>

## 아키텍처 및 개발

```text
로컬 작업 공간 (.docx / .xlsx / .pptx)
    |
Electron 데스크톱 앱 (React 19, apps/shell) <--> 내장 Offline Kit 편집기
    |
로컬 호스트 <--> 포함된 OfficeCLI 실행 파일 (JSON-RPC agent-bridge)
    |
    +--> BYOK (제공업체에 직접 연결)
    |    OpenAI / Anthropic / OpenAI-compatible / Local Ollama
    +--> Hosted Runtime
```

### 소스에서 실행

**브라우저 UI 개발**(Node.js 24): 셸의 Vite 개발 서버를 직접 시작합니다.

```bash
git clone https://github.com/officecli/officedex.git
cd officedex
npm ci
npm run dev:browser
```

**Electron 데스크톱 앱**: `npm ci` 실행 후 [CONTRIBUTING.md](../../CONTRIBUTING.md) 안내에 따라 `.env.desktop.local`에 아래 절대 경로 4개를 설정한 뒤 `npm run dev`를 실행하세요.

```text
OFFICEDEX_ELECTRON_BINARY
OFFICEDEX_KIT_BINARY
OFFICEDEX_EDITOR_DIST
OFFICEDEX_DEV_USER_DATA_DIR
```

**검사 및 테스트**

```bash
npm run lint
npm test
npm run test:e2e
```

### 설치 파일 빌드

```bash
npm run dist:mac  # macOS
npm run dist:win  # Windows
```

[기여 안내](../../CONTRIBUTING.md) · [DEVELOPER_ONBOARDING.md](../DEVELOPER_ONBOARDING.md) · [CLAUDE.md](../../CLAUDE.md)

## 개인정보 보호와 보안 및 라이선스

[개인정보 보호](../../PRIVACY.md) · [보안](../../SECURITY.md) · [변경 기록](../../CHANGELOG.md) · [타사 고지](../../THIRD_PARTY_NOTICES.md) · [라이선스 (GPL-3.0)](../../LICENSE)

[X @officecli](https://x.com/officecli) · [GitHub Discussions](https://github.com/officecli/officedex/discussions) · [GitHub Issues](https://github.com/officecli/officedex/issues) · [support@officedex.ai](mailto:support@officedex.ai)
