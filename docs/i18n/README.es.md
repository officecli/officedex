<div align="center">

<img src="../../build/icon.png" alt="Logotipo de OfficeDex, entorno de escritorio de código abierto con IA" width="64" />

# OfficeDex

**Alternativa gratuita y de código abierto a Microsoft Office.** Esta suite ofimática con IA permite trabajar con Word (.docx), Excel (.xlsx) y PowerPoint (.pptx) en macOS y Windows sin instalar Microsoft Office.

El espacio de trabajo de escritorio de OfficeDex se distribuye bajo la licencia GPL-3.0-only. El motor OfficeCLI incluido y los componentes de los editores integrados tienen licencias independientes (consulta [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md)).

<p align="center">
  <a href="../../LICENSE"><img src="https://img.shields.io/github/license/officecli/officedex?label=license" alt="GPL-3.0" /></a>
  <a href="https://github.com/officecli/officedex/releases/latest"><img src="https://img.shields.io/github/v/release/officecli/officedex" alt="Descarga · GitHub Releases" /></a>
  <a href="https://github.com/officecli/officedex/releases"><img src="https://img.shields.io/github/downloads/officecli/officedex/total" alt="OfficeDex · GitHub Downloads" /></a>
  <a href="https://github.com/officecli/officedex/stargazers"><img src="https://img.shields.io/github/stars/officecli/officedex?style=flat" alt="OfficeDex · GitHub Stars" /></a>
  <a href="https://x.com/officecli"><img src="https://img.shields.io/badge/X-%40officecli-111111?logo=x" alt="@officecli on X" /></a>
</p>

<p align="center">
  <a href="../../README.md">English</a> · <a href="./README.zh-CN.md">简体中文</a> · <a href="./README.zh-TW.md">繁體中文</a> · <a href="./README.ja.md">日本語</a> · <a href="./README.ko.md">한국어</a> · <a href="./README.de.md">Deutsch</a> · <a href="./README.fr.md">Français</a> · <b>Español</b> · <a href="./README.pt-BR.md">Português</a>
</p>

[Descarga](#descarga-y-primeros-pasos) · [Demos](#demostraciones) · [Modelos y privacidad](#modelos-y-proveedores-de-ia-compatibles-byok-y-servicio-alojado) · [OfficeCLI y habilidades](#officecli-y-habilidades-integradas) · [Guías](#guías-prácticas-y-debates) · [Preguntas frecuentes](#preguntas-frecuentes) · [Sitio web](https://officedex.ai/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_es_header) · [OfficeCLI](https://officecli.io/officecli/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_es_cli) · [Privacidad](../../PRIVACY.md)

</div>

<img src="../screenshots/officedex-powerpoint-workspace.webp" alt="OfficeDex con nueve diapositivas sobre un sistema de diseño y pestañas de Word y Excel" width="100%" />

OfficeDex es un entorno de escritorio que da prioridad al trabajo local y utiliza el motor OfficeCLI. Abre un archivo o pide a Dex un borrador. Tu equipo puede seguir editando el mismo archivo OOXML nativo.

- **Una ventana** para pasar del informe a la hoja de ventas o la presentación.
- **Cambios puntuales**: selecciona un párrafo, diapositiva o rango de celdas y dile a Dex qué modificar.
- **Elige el modelo**: usa tu clave, un modelo local o el servicio alojado opcional.

**[macOS](https://github.com/officecli/officedex/releases/latest) · [Windows](https://officedex.ai/download/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_es_download)**

## Demostraciones

**Contexto visual y planificación interactiva**: pega una captura o adjunta archivos de referencia. Sigue los pasos en directo, responde a las preguntas y ajusta el plan. Las animaciones destacan los pasos sobre capturas reales del escritorio.

### 1 · PowerPoint (.pptx) — Genera, rediseña y edita diapositivas nativas

<table>
<tr>
<td width="62%">
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="../screenshots/officedex-powerpoint-workspace.webp" />
  <img src="../screenshots/officedex-pptx-demo.webp" alt="Recorrido en cuatro pasos por las nueve diapositivas de Design System en PowerPoint (.pptx) junto a las pestañas de Word y Excel en OfficeDex" width="100%" />
</picture>
</td>
<td>

> Convierte el informe en nueve diapositivas. Conserva la tipografía y los colores de la plantilla y rediseña la portada.

Alterna entre las fuentes y la presentación, comprueba el orden y retoca la portada. El texto y las formas se pueden editar en PowerPoint.

[Ver captura a tamaño completo](../screenshots/officedex-powerpoint-workspace.webp)

</td>
</tr>
</table>

### 2 · Word (.docx) — Cambios puntuales que puedes deshacer en un clic

<table>
<tr>
<td width="62%">
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="../screenshots/officedex-word-ai-edit.webp" />
  <img src="../screenshots/officedex-word-demo.webp" alt="Dex convierte el párrafo Next step de Word (.docx) en una lista de cuatro tareas que se puede deshacer con un clic" width="100%" />
</picture>
</td>
<td>

> Convierte la frase de Next step en una lista de tareas sin cambiar el resto del informe.

Dex añade cuatro tareas sin alterar la decisión, las pruebas ni el alcance. Pulsa **Undo** para deshacer.

[Ver captura a tamaño completo](../screenshots/officedex-word-ai-edit.webp)

</td>
</tr>
</table>

### 3 · Excel (.xlsx) — Editor de hojas de cálculo, análisis y fórmulas dinámicas

<table>
<tr>
<td width="62%">
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="../screenshots/officedex-excel-ai-formulas.webp" />
  <img src="../screenshots/officedex-excel-demo.webp" alt="Dex calcula la diferencia de ventas de junio de 650 USD en Excel con las fórmulas =B2-C2 a =B7-C7 junto al gráfico mensual de columnas" width="100%" />
</picture>
</td>
<td>

> ¿En qué mes hubo más diferencia entre las ventas en línea y en tienda? Añade la columna Gap USD con fórmulas en D1:D7.

Selecciona el rango de ventas. Junio destaca con **650 USD**. Las fórmulas de `=B2-C2` a `=B7-C7` junto al gráfico se recalculan al cambiar una cifra.

[Ver captura a tamaño completo](../screenshots/officedex-excel-ai-formulas.webp)

</td>
</tr>
</table>

## Descarga y primeros pasos

| Plataforma | Instalador | Instalación |
| --- | --- | --- |
| [macOS 13+](https://github.com/officecli/officedex/releases/latest) | `OfficeDex-x.y.z-mac-arm64.dmg` (Apple Silicon) / `OfficeDex-x.y.z-mac-x64.dmg` (Intel) | Firma con Developer ID y notarización de Apple. Arrastra OfficeDex a Aplicaciones. |
| Windows | [officedex.ai/download/](https://officedex.ai/download/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_es_download) | Consulta las versiones disponibles para Windows y las instrucciones de instalación en la página de descargas. |

Abre un archivo local y elige un modelo en Ajustes para las tareas de IA. No se publica un instalador oficial para Linux. Consulta los requisitos de la aplicación de escritorio en [CONTRIBUTING.md](../../CONTRIBUTING.md).

## Modelos y proveedores de IA compatibles (BYOK y servicio alojado)

Para usar tu propia clave (BYOK), indica la URL del servicio, la clave y el modelo en Ajustes. El servicio opcional Hosted Runtime no requiere clave propia, pero puede consumir créditos. La tabla presupone que el proxy de la aplicación está desactivado.

| Conexión | Chat y edición | Generación con OfficeCLI | Ruta |
| --- | --- | --- | --- |
| Hosted Runtime | Sí | Sí | Proxy oficial del servicio alojado |
| BYOK compatible con OpenAI (OpenAI, DeepSeek, Kimi/Moonshot, Qwen, OpenRouter, Ollama, vLLM, LM Studio) | Sí | Sí (endpoint compatible) | Directa |
| Perfil de OpenAI Responses | Sí | Sí (por una ruta compatible) | Directa |
| Anthropic Messages (Claude) | Sí | No | Directa |
| Perfil nativo de Azure OpenAI | No | No | Aún no disponible |

[Privacidad](../../PRIVACY.md) · [FAQ](#preguntas-frecuentes)

## OfficeCLI y habilidades integradas

[OfficeCLI](https://officecli.io/officecli/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_es_skills) es un motor de línea de comandos de código cerrado que se distribuye por separado. OfficeDex incluye una versión compatible. Los desarrolladores y agentes como Claude Code, Codex y Cursor pueden automatizar la creación de archivos .docx, .xlsx y .pptx con la CLI `officecli` y Agent Skills. Abre los mismos archivos en OfficeDex y ajusta el diseño sin conversiones.

Adjunta un informe en OfficeDex, elige [`/doc-to-deck`](../../skills/doc-to-deck/SKILL.md) y pide: «Crea ocho diapositivas para la dirección. Conserva las cifras originales y termina con los próximos pasos».

Usa `doc-to-deck` para crear diapositivas, `research-report` para informes con fuentes, `sheet-data-analysis` para fórmulas y gráficos y `grill-me` para aclarar requisitos. Consulta también los flujos de diseño y animación de PowerPoint en [Skills](../../skills/).

Para usar la CLI independiente en la terminal, instálala por separado del binario incluido en OfficeDex: [officecli/officecli](https://github.com/officecli/officecli)

```bash
npm install -g officecli
officecli new pptx "Team kickoff" --prompt "Create four slides on goals, roles, milestones and next steps." --no-publish
```

## VibeOfficing

- **Formato**: trabaja directamente con títulos, celdas y objetos de las diapositivas.
- **Memoria**: retoma el contexto del documento y las decisiones de la conversación.
- **Agente**: indica el objetivo, revisa los pasos y reorienta o detén la tarea.

## Guías prácticas y debates

[Blog de OfficeDex](https://officedex.ai/blog/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_es_blog) · [GitHub Discussions](https://github.com/officecli/officedex/discussions)

**Word**

- [De Google Docs a Word: cinco ajustes de diseño antes de exportar](https://github.com/officecli/officedex/discussions/79)
- [De Gemini a Word: exporta chats y borradores de Canvas](https://github.com/officecli/officedex/discussions/78)
- [De Claude a Word: conserva los estilos de chats, Artifacts y borradores](https://github.com/officecli/officedex/discussions/76)

**Excel**

- [De Google Sheets a Excel: corrige las fórmulas de la nube antes de exportar](https://github.com/officecli/officedex/discussions/77)

**PowerPoint**

- [De PDF a PowerPoint con IA: crea diapositivas editables en lugar de imágenes](https://github.com/officecli/officedex/discussions/75)
- [De Canva a PowerPoint: evita cambios de fuente y gráficos convertidos en imágenes](https://github.com/officecli/officedex/discussions/74)
- [De Gemini a PowerPoint: exporta y revisa Canvas en dos pasos](https://github.com/officecli/officedex/discussions/73)
- [De Claude Design a PowerPoint editable: lista de comprobación para la entrega](https://github.com/officecli/officedex/discussions/72)

## Preguntas frecuentes

<details>
<summary><b>¿OfficeDex es gratuito y de código abierto?</b></summary>

Sí. El entorno de escritorio se distribuye bajo GPL-3.0. Los componentes incluidos tienen licencias propias. El proveedor de IA o el plan alojado pueden cobrar por el uso.

</details>

<details>
<summary><b>¿Puede sustituir a Microsoft Office para archivos de Word, Excel y PowerPoint?</b></summary>

Sí, para redacción, cálculos y presentaciones habituales. Comprueba los diseños complejos y funciones especiales en la aplicación del destinatario.

</details>

<details>
<summary><b>¿Cómo se relacionan OfficeDex y OfficeCLI?</b></summary>

OfficeDex es el entorno gráfico. OfficeCLI es el motor de generación de código cerrado y se actualiza por separado.

</details>

<details>
<summary><b>¿Se suben mis datos a la nube?</b></summary>

La edición local se realiza en tu dispositivo. Las solicitudes de IA pueden incluir instrucciones, selecciones y referencias. BYOK las envía directamente al servicio elegido y Hosted, a través del proxy oficial.

</details>

<details>
<summary><b>¿Puedo usar mi modelo de OpenAI, Claude, Gemini, DeepSeek u Ollama local?</b></summary>

Sí, según el protocolo y la tarea. Gemini necesita una interfaz compatible con OpenAI. Claude mediante Anthropic Messages se limita al chat y la edición.

</details>

<details>
<summary><b>¿Puedo usar OfficeDex con Claude Code, Codex o Cursor?</b></summary>

Sí. Pide al agente que ejecute OfficeCLI con Agent Skills y revisa el archivo nativo en OfficeDex.

</details>

<details>
<summary><b>¿Qué formatos admite?</b></summary>

Crea y edita Word (.docx), Excel (.xlsx) y PowerPoint (.pptx). Puedes usar un PDF como referencia, pero no editarlo directamente.

</details>

<details>
<summary><b>¿Puedo usar OfficeDex sin conexión?</b></summary>

Los archivos locales se abren y editan en el dispositivo. La IA necesita un modelo accesible, que puede ser local. Salvo que se haya instalado una configuración sin conexión verificada, OfficeCLI comprueba la licencia con la plataforma de forma predeterminada, incluso con BYOK.

</details>

<details>
<summary><b>¿Recoge OfficeDex datos de uso o telemetría?</b></summary>

Los recuentos están activos por defecto y se vinculan a un ID aleatorio de instalación y, al iniciar sesión, al ID de tu cuenta. No incluyen contenido de documentos, nombres de archivo, instrucciones ni mensajes de error. En la interfaz en inglés, desactiva **Settings → About & support → Privacy** o elige **Turn off** en el aviso inicial. [Privacidad](../../PRIVACY.md)

</details>

<details>
<summary><b>¿Cómo informo de un error o solicito una función?</b></summary>

Indica la versión, el sistema y los pasos para reproducir el problema o describe la función. Comunica las vulnerabilidades en privado. [GitHub Issues](https://github.com/officecli/officedex/issues) · [support@officedex.ai](mailto:support@officedex.ai)

</details>

## Arquitectura y desarrollo

```text
Espacio local (.docx / .xlsx / .pptx)
    |
Escritorio Electron (React 19, apps/shell) <--> Editor Offline Kit integrado
    |
Host local <--> Binario OfficeCLI incluido (JSON-RPC agent-bridge)
    |
    +--> BYOK (Conexión directa)
    |    OpenAI / Anthropic / OpenAI-compatible / Local Ollama
    +--> Hosted Runtime
```

### Ejecutar desde el código fuente

**Desarrollo de la interfaz en el navegador** (Node.js 24): inicia directamente el servidor Vite de la interfaz.

```bash
git clone https://github.com/officecli/officedex.git
cd officedex
npm ci
npm run dev:browser
```

**Aplicación de escritorio completa con Electron**: después de `npm ci`, configura estas cuatro rutas absolutas en `.env.desktop.local` según [CONTRIBUTING.md](../../CONTRIBUTING.md) y ejecuta `npm run dev`:

```text
OFFICEDEX_ELECTRON_BINARY
OFFICEDEX_KIT_BINARY
OFFICEDEX_EDITOR_DIST
OFFICEDEX_DEV_USER_DATA_DIR
```

**Comprobaciones**

```bash
npm run lint
npm test
npm run test:e2e
```

### Crear instaladores

```bash
npm run dist:mac  # macOS
npm run dist:win  # Windows
```

[Cómo contribuir](../../CONTRIBUTING.md) · [DEVELOPER_ONBOARDING.md](../DEVELOPER_ONBOARDING.md) · [CLAUDE.md](../../CLAUDE.md)

## Privacidad, seguridad y licencia

[Privacidad](../../PRIVACY.md) · [Seguridad](../../SECURITY.md) · [Historial de cambios](../../CHANGELOG.md) · [Avisos de terceros](../../THIRD_PARTY_NOTICES.md) · [Licencia (GPL-3.0)](../../LICENSE)

[X @officecli](https://x.com/officecli) · [GitHub Discussions](https://github.com/officecli/officedex/discussions) · [GitHub Issues](https://github.com/officecli/officedex/issues) · [support@officedex.ai](mailto:support@officedex.ai)
