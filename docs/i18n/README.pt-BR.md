<div align="center">

<img src="../../build/icon.png" alt="Logotipo do OfficeDex, espaço de trabalho de código aberto com IA" width="64" />

# OfficeDex

**Alternativa gratuita e de código aberto ao Microsoft Office.** Esta suíte de escritório com IA permite trabalhar com Word (.docx), Excel (.xlsx) e PowerPoint (.pptx) no macOS e no Windows sem instalar o Microsoft Office.

O espaço de trabalho do OfficeDex para desktop usa a licença GPL-3.0-only. O mecanismo OfficeCLI incluído e os componentes dos editores integrados têm licenças próprias (consulte [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md)).

<p align="center">
  <a href="../../LICENSE"><img src="https://img.shields.io/github/license/officecli/officedex?label=license" alt="GPL-3.0" /></a>
  <a href="https://github.com/officecli/officedex/releases/latest"><img src="https://img.shields.io/github/v/release/officecli/officedex" alt="Baixar · GitHub Releases" /></a>
  <a href="https://github.com/officecli/officedex/releases"><img src="https://img.shields.io/github/downloads/officecli/officedex/total" alt="OfficeDex · GitHub Downloads" /></a>
  <a href="https://github.com/officecli/officedex/stargazers"><img src="https://img.shields.io/github/stars/officecli/officedex?style=flat" alt="OfficeDex · GitHub Stars" /></a>
  <a href="https://x.com/officecli"><img src="https://img.shields.io/badge/X-%40officecli-111111?logo=x" alt="@officecli on X" /></a>
</p>

<p align="center">
  <a href="../../README.md">English</a> · <a href="./README.zh-CN.md">简体中文</a> · <a href="./README.zh-TW.md">繁體中文</a> · <a href="./README.ja.md">日本語</a> · <a href="./README.ko.md">한국어</a> · <a href="./README.de.md">Deutsch</a> · <a href="./README.fr.md">Français</a> · <a href="./README.es.md">Español</a> · <b>Português</b>
</p>

[Baixar](#download-e-primeiros-passos) · [Demonstrações](#demonstrações) · [Modelos e privacidade](#modelos-e-provedores-de-ia-compatíveis-byok-e-hospedagem) · [OfficeCLI e habilidades](#officecli-e-habilidades-integradas) · [Guias](#guias-práticos-e-discussões) · [Perguntas frequentes](#perguntas-frequentes) · [Site](https://officedex.ai/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_pt-BR_header) · [OfficeCLI](https://officecli.io/officecli/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_pt-BR_cli) · [Privacidade](../../PRIVACY.md)

</div>

<img src="../screenshots/officedex-powerpoint-workspace.webp" alt="OfficeDex com nove slides sobre um sistema de design e abas do Word e Excel" width="100%" />

O OfficeDex prioriza o trabalho local e usa o mecanismo OfficeCLI. Abra um arquivo ou peça um rascunho ao Dex. Sua equipe pode continuar a edição no mesmo arquivo OOXML nativo.

- **Uma janela** para alternar entre o resumo, a planilha de vendas e a apresentação.
- **Edições pontuais**: selecione um parágrafo, slide ou intervalo de células e diga ao Dex o que alterar.
- **Escolha do modelo**: use sua chave, um modelo local ou o serviço hospedado opcional.

**[macOS](https://github.com/officecli/officedex/releases/latest) · [Windows](https://officedex.ai/download/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_pt-BR_download)**

## Demonstrações

**Contexto visual e planejamento interativo**: cole uma captura de tela ou anexe arquivos de referência. Acompanhe as etapas em tempo real, responda às perguntas e ajuste o plano. As animações destacam os passos em capturas reais do aplicativo.

### 1 · PowerPoint (.pptx) — Crie, reformule e edite slides nativos

<table>
<tr>
<td width="62%">
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="../screenshots/officedex-powerpoint-workspace.webp" />
  <img src="../screenshots/officedex-pptx-demo.webp" alt="Demonstração em quatro etapas dos nove slides de Design System no PowerPoint (.pptx) ao lado das abas do Word e do Excel no OfficeDex" width="100%" />
</picture>
</td>
<td>

> Transforme o resumo em nove slides. Mantenha as fontes e as cores do modelo e refaça a capa.

Alterne entre as fontes e a apresentação, confira a ordem e ajuste a capa. Textos e formas continuam editáveis no PowerPoint.

[Ver captura em tamanho original](../screenshots/officedex-powerpoint-workspace.webp)

</td>
</tr>
</table>

### 2 · Word (.docx) — Altere só o trecho escolhido e desfaça com um clique

<table>
<tr>
<td width="62%">
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="../screenshots/officedex-word-ai-edit.webp" />
  <img src="../screenshots/officedex-word-demo.webp" alt="O Dex transforma o parágrafo Next step no Word (.docx) em uma lista de quatro tarefas, com opção de desfazer em um clique" width="100%" />
</picture>
</td>
<td>

> Transforme a frase em Next step em uma lista de tarefas sem mexer no restante do resumo.

O Dex insere quatro itens e preserva a decisão, as evidências e o escopo. Clique em **Undo** para desfazer.

[Ver captura em tamanho original](../screenshots/officedex-word-ai-edit.webp)

</td>
</tr>
</table>

### 3 · Excel (.xlsx) — Edição de planilhas, análise e fórmulas dinâmicas

<table>
<tr>
<td width="62%">
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="../screenshots/officedex-excel-ai-formulas.webp" />
  <img src="../screenshots/officedex-excel-demo.webp" alt="O Dex calcula a diferença de vendas de US$ 650 em junho no Excel com as fórmulas de =B2-C2 a =B7-C7 ao lado do gráfico mensal de colunas" width="100%" />
</picture>
</td>
<td>

> Em qual mês houve a maior diferença entre vendas on-line e na loja física? Adicione a coluna Gap USD com fórmulas em D1:D7.

Selecione o intervalo de vendas. Junho lidera com **US$ 650**. As fórmulas de `=B2-C2` a `=B7-C7` ao lado do gráfico recalculam a diferença quando as vendas mudam.

[Ver captura em tamanho original](../screenshots/officedex-excel-ai-formulas.webp)

</td>
</tr>
</table>

## Download e primeiros passos

| Plataforma | Instalador | Instalação |
| --- | --- | --- |
| [macOS 13+](https://github.com/officecli/officedex/releases/latest) | `OfficeDex-x.y.z-mac-arm64.dmg` (Apple Silicon) / `OfficeDex-x.y.z-mac-x64.dmg` (Intel) | Assinado com Developer ID e autenticado pela Apple. Arraste o OfficeDex para Aplicativos. |
| Windows | [officedex.ai/download/](https://officedex.ai/download/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_pt-BR_download) | Consulte as versões disponíveis para Windows e as instruções de instalação na página de downloads. |

Abra um arquivo local e escolha um modelo nas configurações para usar a IA. Não há instalador oficial para Linux. Consulte os requisitos de execução do aplicativo para desktop em [CONTRIBUTING.md](../../CONTRIBUTING.md).

## Modelos e provedores de IA compatíveis (BYOK e hospedagem)

Para usar sua própria chave (BYOK), informe o endpoint, a chave e o modelo nas configurações. O Hosted Runtime é opcional e dispensa chave própria, mas pode consumir créditos. A tabela considera o proxy do aplicativo desativado.

| Conexão | Conversa e edição | Geração com OfficeCLI | Rota |
| --- | --- | --- | --- |
| Hosted Runtime | Sim | Sim | Proxy oficial do serviço hospedado |
| BYOK compatível com OpenAI (OpenAI, DeepSeek, Kimi/Moonshot, Qwen, OpenRouter, Ollama, vLLM, LM Studio) | Sim | Sim (endpoint compatível) | Direta |
| Perfil OpenAI Responses | Sim | Sim (via rota compatível) | Direta |
| Anthropic Messages (Claude) | Sim | Não | Direta |
| Perfil nativo do Azure OpenAI | Não | Não | Ainda sem suporte |

[Privacidade](../../PRIVACY.md) · [FAQ](#perguntas-frequentes)

## OfficeCLI e habilidades integradas

O [OfficeCLI](https://officecli.io/officecli/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_pt-BR_skills) é um mecanismo de linha de comando de código fechado distribuído separadamente. O OfficeDex inclui uma versão compatível. Desenvolvedores e agentes como Claude Code, Codex e Cursor podem automatizar a criação de arquivos .docx, .xlsx e .pptx com a CLI `officecli` e Agent Skills. Abra os mesmos arquivos no OfficeDex para ajustar o visual sem conversão.

Anexe um resumo no OfficeDex, selecione [`/doc-to-deck`](../../skills/doc-to-deck/SKILL.md) e peça: “Crie oito slides para a diretoria. Mantenha os números originais e termine com os próximos passos.”

Use `doc-to-deck` para transformar documentos em slides, `research-report` para relatórios com fontes, `sheet-data-analysis` para fórmulas e gráficos e `grill-me` para esclarecer requisitos. Confira também os fluxos de design e animação do PowerPoint em [Skills](../../skills/).

Para usar a CLI independente no terminal, instale-a separadamente do binário incluído no OfficeDex: [officecli/officecli](https://github.com/officecli/officecli)

```bash
npm install -g officecli
officecli new pptx "Team kickoff" --prompt "Create four slides on goals, roles, milestones and next steps." --no-publish
```

## VibeOfficing

- **Formato**: trabalhe diretamente com títulos, células e objetos dos slides.
- **Memória**: retome o contexto do documento e as decisões tomadas na conversa.
- **Agente**: descreva o objetivo, confira as etapas e redirecione ou interrompa a tarefa.

## Guias práticos e discussões

[Blog do OfficeDex](https://officedex.ai/blog/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_pt-BR_blog) · [GitHub Discussions](https://github.com/officecli/officedex/discussions)

**Word**

- [Do Google Docs para o Word: cinco ajustes de layout antes de exportar](https://github.com/officecli/officedex/discussions/79)
- [Do Gemini para o Word: exporte conversas e rascunhos do Canvas](https://github.com/officecli/officedex/discussions/78)
- [Do Claude para o Word: preserve os estilos de conversas, Artifacts e rascunhos](https://github.com/officecli/officedex/discussions/76)

**Excel**

- [Do Google Sheets para o Excel: corrija fórmulas da nuvem antes de exportar](https://github.com/officecli/officedex/discussions/77)

**PowerPoint**

- [De PDF para PowerPoint com IA: crie slides editáveis em vez de imagens](https://github.com/officecli/officedex/discussions/75)
- [Do Canva para o PowerPoint: evite deslocamentos de fontes e gráficos convertidos em imagens](https://github.com/officecli/officedex/discussions/74)
- [Do Gemini para o PowerPoint: exporte e revise o Canvas em duas etapas](https://github.com/officecli/officedex/discussions/73)
- [Do Claude Design para o PowerPoint editável: lista de verificação para entrega](https://github.com/officecli/officedex/discussions/72)

## Perguntas frequentes

<details>
<summary><b>O OfficeDex é gratuito e de código aberto?</b></summary>

Sim. O aplicativo de desktop usa a GPL-3.0. Os componentes incluídos têm licenças próprias. Pode haver cobrança pelo uso da IA conforme o provedor ou plano.

</details>

<details>
<summary><b>O OfficeDex pode substituir o Microsoft Office para arquivos do Word, Excel e PowerPoint?</b></summary>

Sim, para textos, cálculos e apresentações do dia a dia. Confira layouts complexos e recursos específicos no aplicativo do destinatário.

</details>

<details>
<summary><b>Qual é a relação entre OfficeDex e OfficeCLI?</b></summary>

O OfficeDex é o ambiente gráfico. O OfficeCLI é o mecanismo de geração de código fechado e pode ser atualizado separadamente.

</details>

<details>
<summary><b>Meus dados são enviados para a nuvem?</b></summary>

A edição local ocorre no dispositivo. Solicitações de IA podem incluir instruções, seleções e referências. Com BYOK, vão direto ao serviço escolhido. Com Hosted, passam pelo proxy oficial.

</details>

<details>
<summary><b>Posso usar meu modelo da OpenAI, Claude, Gemini, DeepSeek ou Ollama local?</b></summary>

Sim, conforme o protocolo e a tarefa. O Gemini precisa de um endpoint compatível com OpenAI. O Claude via Anthropic Messages só permite conversa e edição.

</details>

<details>
<summary><b>Posso usar o OfficeDex com Claude Code, Codex ou Cursor?</b></summary>

Sim. Peça ao agente que execute o OfficeCLI com Agent Skills e confira o arquivo nativo no OfficeDex.

</details>

<details>
<summary><b>Quais formatos são compatíveis?</b></summary>

Crie e edite arquivos do Word (.docx), Excel (.xlsx) e PowerPoint (.pptx). Um PDF pode servir de referência, mas não pode ser editado diretamente.

</details>

<details>
<summary><b>Posso usar o OfficeDex sem internet?</b></summary>

Arquivos locais são abertos e editados no dispositivo. A IA exige um modelo acessível, que pode ser local. Sem uma configuração offline verificada, o OfficeCLI consulta a plataforma por padrão para validar a licença, mesmo com BYOK.

</details>

<details>
<summary><b>O OfficeDex coleta dados de uso ou telemetria?</b></summary>

As contagens vêm ativadas e são vinculadas a um ID aleatório de instalação e, após o login, ao ID da sua conta. Não incluem conteúdo dos documentos, nomes de arquivos, instruções nem mensagens de erro. Na interface em inglês, desative **Settings → About & support → Privacy** ou selecione **Turn off** no aviso inicial. [Privacidade](../../PRIVACY.md)

</details>

<details>
<summary><b>Como relato um problema ou sugiro um recurso?</b></summary>

Informe a versão, o sistema e os passos para reproduzir o problema ou descreva o fluxo desejado. Comunique vulnerabilidades em particular. [GitHub Issues](https://github.com/officecli/officedex/issues) · [support@officedex.ai](mailto:support@officedex.ai)

</details>

## Arquitetura e desenvolvimento

```text
Espaço local (.docx / .xlsx / .pptx)
    |
Aplicativo Electron (React 19, apps/shell) <--> Editor Offline Kit integrado
    |
Host local <--> Binário OfficeCLI incluído (JSON-RPC agent-bridge)
    |
    +--> BYOK (Conexão direta)
    |    OpenAI / Anthropic / OpenAI-compatible / Local Ollama
    +--> Hosted Runtime
```

### Executar a partir do código-fonte

**Desenvolvimento da interface no navegador** (Node.js 24): inicie diretamente o servidor Vite da interface.

```bash
git clone https://github.com/officecli/officedex.git
cd officedex
npm ci
npm run dev:browser
```

**Aplicativo Electron completo para desktop**: após `npm ci`, configure estes quatro caminhos absolutos em `.env.desktop.local` conforme [CONTRIBUTING.md](../../CONTRIBUTING.md) e execute `npm run dev`:

```text
OFFICEDEX_ELECTRON_BINARY
OFFICEDEX_KIT_BINARY
OFFICEDEX_EDITOR_DIST
OFFICEDEX_DEV_USER_DATA_DIR
```

**Verificações**

```bash
npm run lint
npm test
npm run test:e2e
```

### Gerar instaladores

```bash
npm run dist:mac  # macOS
npm run dist:win  # Windows
```

[Como contribuir](../../CONTRIBUTING.md) · [DEVELOPER_ONBOARDING.md](../DEVELOPER_ONBOARDING.md) · [CLAUDE.md](../../CLAUDE.md)

## Privacidade, segurança e licença

[Privacidade](../../PRIVACY.md) · [Segurança](../../SECURITY.md) · [Histórico de alterações](../../CHANGELOG.md) · [Avisos de terceiros](../../THIRD_PARTY_NOTICES.md) · [Licença (GPL-3.0)](../../LICENSE)

[X @officecli](https://x.com/officecli) · [GitHub Discussions](https://github.com/officecli/officedex/discussions) · [GitHub Issues](https://github.com/officecli/officedex/issues) · [support@officedex.ai](mailto:support@officedex.ai)
