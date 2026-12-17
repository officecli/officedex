<div align="center">

<img src="../../build/icon.png" alt="Logo de l’espace de travail libre OfficeDex avec IA" width="64" />

# OfficeDex

**Une alternative gratuite et libre à Microsoft Office.** Cette suite bureautique avec IA permet de travailler sur des fichiers Word (.docx), Excel (.xlsx) et PowerPoint (.pptx) sous macOS et Windows, sans installer Microsoft Office.

L’espace de travail de bureau OfficeDex est sous licence GPL-3.0-only. Le moteur OfficeCLI fourni et les composants des éditeurs intégrés ont leurs propres licences (voir [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md)).

<p align="center">
  <a href="../../LICENSE"><img src="https://img.shields.io/github/license/officecli/officedex?label=license" alt="GPL-3.0" /></a>
  <a href="https://github.com/officecli/officedex/releases/latest"><img src="https://img.shields.io/github/v/release/officecli/officedex" alt="Télécharger · GitHub Releases" /></a>
  <a href="https://github.com/officecli/officedex/releases"><img src="https://img.shields.io/github/downloads/officecli/officedex/total" alt="OfficeDex · GitHub Downloads" /></a>
  <a href="https://github.com/officecli/officedex/stargazers"><img src="https://img.shields.io/github/stars/officecli/officedex?style=flat" alt="OfficeDex · GitHub Stars" /></a>
  <a href="https://x.com/officecli"><img src="https://img.shields.io/badge/X-%40officecli-111111?logo=x" alt="@officecli on X" /></a>
</p>

<p align="center">
  <a href="../../README.md">English</a> · <a href="./README.zh-CN.md">简体中文</a> · <a href="./README.zh-TW.md">繁體中文</a> · <a href="./README.ja.md">日本語</a> · <a href="./README.ko.md">한국어</a> · <a href="./README.de.md">Deutsch</a> · <b>Français</b> · <a href="./README.es.md">Español</a> · <a href="./README.pt-BR.md">Português</a>
</p>

[Télécharger](#téléchargement-et-prise-en-main) · [Démos](#démonstrations) · [Modèles et confidentialité](#modèles-et-fournisseurs-ia-compatibles-byok-et-hébergement) · [OfficeCLI et compétences](#officecli-et-compétences-intégrées) · [Guides](#guides-pratiques-et-discussions) · [FAQ](#questions-fréquentes) · [Site officiel](https://officedex.ai/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_fr_header) · [OfficeCLI](https://officecli.io/officecli/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_fr_cli) · [Confidentialité](../../PRIVACY.md)

</div>

<img src="../screenshots/officedex-powerpoint-workspace.webp" alt="Neuf diapositives sur un système de design et onglets Word et Excel dans OfficeDex" width="100%" />

OfficeDex privilégie le travail en local et s’appuie sur OfficeCLI. Ouvrez un fichier existant ou demandez un brouillon à Dex. Vos collègues peuvent reprendre le fichier OOXML natif tel quel.

- **Une seule fenêtre** pour passer de la note au tableau de ventes et aux diapositives.
- **Modifications ciblées** : sélectionnez un paragraphe, une diapositive ou une plage de cellules, puis précisez votre demande.
- **Choix du modèle** : utilisez votre clé, un modèle local ou le service hébergé facultatif.

**[macOS](https://github.com/officecli/officedex/releases/latest) · [Windows](https://officedex.ai/download/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_fr_download)**

## Démonstrations

**Contexte visuel et planification interactive** : collez une capture ou joignez des documents de référence. Suivez les étapes en direct, répondez aux questions et ajustez le plan. Les animations vous guident à partir de captures réelles de l’application.

### 1 · PowerPoint (.pptx) — Créer, remanier et modifier des diapositives natives

<table>
<tr>
<td width="62%">
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="../screenshots/officedex-powerpoint-workspace.webp" />
  <img src="../screenshots/officedex-pptx-demo.webp" alt="Visite en quatre étapes des neuf diapositives PowerPoint (.pptx) de Design System ouvertes dans OfficeDex à côté des onglets Word et Excel" width="100%" />
</picture>
</td>
<td>

> Prépare neuf diapositives à partir de la note. Garde les polices et les couleurs du modèle et revois la couverture.

Passez des sources au diaporama, vérifiez l’ordre et affinez la couverture. Le texte et les formes restent modifiables dans PowerPoint.

[Voir la capture en taille réelle](../screenshots/officedex-powerpoint-workspace.webp)

</td>
</tr>
</table>

### 2 · Word (.docx) — Réécrire un passage et annuler en un clic

<table>
<tr>
<td width="62%">
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="../screenshots/officedex-word-ai-edit.webp" />
  <img src="../screenshots/officedex-word-demo.webp" alt="Dex transforme le paragraphe Next step dans Word (.docx) en une liste de quatre cases à cocher, avec annulation en un clic" width="100%" />
</picture>
</td>
<td>

> Transforme la phrase sous Next step en liste à cocher sans toucher au reste de la note.

Dex insère quatre tâches. La décision, les éléments à l’appui et le périmètre restent intacts. Cliquez sur **Undo** pour annuler.

[Voir la capture en taille réelle](../screenshots/officedex-word-ai-edit.webp)

</td>
</tr>
</table>

### 3 · Excel (.xlsx) — Tableur intégré, analyse et formules dynamiques

<table>
<tr>
<td width="62%">
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="../screenshots/officedex-excel-ai-formulas.webp" />
  <img src="../screenshots/officedex-excel-demo.webp" alt="Dans Excel, Dex calcule l’écart de ventes de 650 $ en juin avec les formules =B2-C2 à =B7-C7 à côté du graphique mensuel en colonnes" width="100%" />
</picture>
</td>
<td>

> Quel mois présente le plus grand écart entre ventes en ligne et en magasin ? Ajoute une colonne Gap USD avec les formules en D1:D7.

Sélectionnez les ventes. Juin arrive en tête avec **650 $**. Les formules de `=B2-C2` à `=B7-C7` à côté du graphique recalculent les écarts dès que les ventes changent.

[Voir la capture en taille réelle](../screenshots/officedex-excel-ai-formulas.webp)

</td>
</tr>
</table>

## Téléchargement et prise en main

| Plateforme | Fichier | Installation |
| --- | --- | --- |
| [macOS 13+](https://github.com/officecli/officedex/releases/latest) | `OfficeDex-x.y.z-mac-arm64.dmg` (Apple Silicon) / `OfficeDex-x.y.z-mac-x64.dmg` (Intel) | Signature Developer ID et notarisation par Apple. Faites glisser OfficeDex dans Applications. |
| Windows | [officedex.ai/download/](https://officedex.ai/download/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_fr_download) | Consultez la page de téléchargement pour connaître les versions Windows disponibles et les instructions d’installation. |

Ouvrez un fichier local puis choisissez un modèle dans les paramètres pour utiliser l’IA. Aucun programme d’installation officiel pour Linux n’est publié. Consultez [CONTRIBUTING.md](../../CONTRIBUTING.md) pour les prérequis de l’application de bureau.

## Modèles et fournisseurs IA compatibles (BYOK et hébergement)

Pour utiliser votre clé (BYOK), indiquez l’URL du service, la clé et le modèle dans les paramètres. Le service Hosted Runtime facultatif ne nécessite pas de clé personnelle, mais peut consommer des crédits. Le tableau suppose que le proxy de l’application est désactivé.

| Connexion | Discussion et édition | Génération avec OfficeCLI | Routage |
| --- | --- | --- | --- |
| Hosted Runtime | Oui | Oui | Proxy officiel du service hébergé |
| BYOK compatible OpenAI (OpenAI, DeepSeek, Kimi/Moonshot, Qwen, OpenRouter, Ollama, vLLM, LM Studio) | Oui | Oui (point de terminaison compatible) | Direct |
| Profil OpenAI Responses | Oui | Oui (via une interface compatible) | Direct |
| Anthropic Messages (Claude) | Oui | Non | Direct |
| Profil Azure OpenAI natif | Non | Non | Non pris en charge actuellement |

[Confidentialité](../../PRIVACY.md) · [FAQ](#questions-fréquentes)

## OfficeCLI et compétences intégrées

[OfficeCLI](https://officecli.io/officecli/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_fr_skills) est un moteur propriétaire en ligne de commande distribué séparément. OfficeDex en inclut une version compatible. Les développeurs et agents comme Claude Code, Codex et Cursor peuvent automatiser la création de fichiers .docx, .xlsx et .pptx avec la CLI `officecli` et les Agent Skills. Peaufinez ces mêmes fichiers dans OfficeDex sans conversion.

Joignez une note dans OfficeDex, choisissez [`/doc-to-deck`](../../skills/doc-to-deck/SKILL.md) et demandez : « Crée huit diapositives pour la direction. Garde les chiffres d’origine et termine par les prochaines étapes. »

Utilisez `doc-to-deck` pour transformer une note en diaporama, `research-report` pour citer vos sources, `sheet-data-analysis` pour les formules et graphiques et `grill-me` pour préciser vos besoins. Pour la conception et l’animation PowerPoint, consultez les [Skills](../../skills/).

Pour utiliser le terminal, installez la CLI autonome séparément du binaire fourni avec OfficeDex : [officecli/officecli](https://github.com/officecli/officecli)

```bash
npm install -g officecli
officecli new pptx "Team kickoff" --prompt "Create four slides on goals, roles, milestones and next steps." --no-publish
```

## VibeOfficing

- **Format** : modifiez directement titres, cellules et objets des diapositives.
- **Mémoire** : réutilisez le contexte du document et les décisions prises au fil des échanges.
- **Agent** : décrivez le résultat, suivez les étapes et intervenez ou arrêtez la tâche.

## Guides pratiques et discussions

[Blog OfficeDex](https://officedex.ai/blog/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_fr_blog) · [GitHub Discussions](https://github.com/officecli/officedex/discussions)

**Word**

- [Google Docs vers Word : cinq réglages de mise en page à vérifier](https://github.com/officecli/officedex/discussions/79)
- [Gemini vers Word : exporter les conversations et brouillons Canvas](https://github.com/officecli/officedex/discussions/78)
- [Claude vers Word : conserver les styles des échanges, Artifacts et brouillons](https://github.com/officecli/officedex/discussions/76)

**Excel**

- [Google Sheets vers Excel : corriger les formules propres au cloud](https://github.com/officecli/officedex/discussions/77)

**PowerPoint**

- [Du PDF à PowerPoint avec l’IA : créer des diapositives modifiables plutôt que des images](https://github.com/officecli/officedex/discussions/75)
- [Canva vers PowerPoint : éviter le décalage des polices et les graphiques figés](https://github.com/officecli/officedex/discussions/74)
- [Gemini vers PowerPoint : exporter et vérifier Canvas en deux étapes](https://github.com/officecli/officedex/discussions/73)
- [Claude Design vers PowerPoint : points à vérifier avant de livrer des diapositives modifiables](https://github.com/officecli/officedex/discussions/72)

## Questions fréquentes

<details>
<summary><b>OfficeDex est-il gratuit et libre ?</b></summary>

Oui. L’application de bureau est sous GPL-3.0. Les composants fournis ont leurs propres licences. L’utilisation de l’IA peut être payante selon le fournisseur ou le forfait.

</details>

<details>
<summary><b>OfficeDex peut-il remplacer Microsoft Office pour les fichiers Word, Excel et PowerPoint ?</b></summary>

Oui, pour les textes, calculs et présentations du quotidien. Vérifiez les mises en page complexes et les fonctions particulières dans l’application du destinataire.

</details>

<details>
<summary><b>Quel est le lien entre OfficeDex et OfficeCLI ?</b></summary>

OfficeDex fournit l’interface graphique. OfficeCLI est le moteur propriétaire de génération, qui se met à jour séparément.

</details>

<details>
<summary><b>Mes données sont-elles envoyées dans le cloud ?</b></summary>

Les modifications locales restent sur votre appareil. Les requêtes IA peuvent inclure consignes, sélections et références. Elles vont directement au service choisi en BYOK ou transitent par le proxy en mode hébergé.

</details>

<details>
<summary><b>Puis-je utiliser mon modèle OpenAI, Claude, Gemini, DeepSeek ou Ollama en local ?</b></summary>

Oui, selon le protocole et la tâche. Gemini nécessite une interface compatible OpenAI. Claude via Anthropic Messages se limite aux échanges et à l’édition.

</details>

<details>
<summary><b>Puis-je utiliser OfficeDex avec Claude Code, Codex ou Cursor ?</b></summary>

Oui. Demandez à l’agent d’exécuter OfficeCLI avec les Agent Skills, puis vérifiez le fichier natif dans OfficeDex.

</details>

<details>
<summary><b>Quels formats de documents sont pris en charge ?</b></summary>

Créez et modifiez des fichiers Word (.docx), Excel (.xlsx) et PowerPoint (.pptx). Un PDF sert de référence mais ne se modifie pas directement.

</details>

<details>
<summary><b>Puis-je utiliser OfficeDex hors ligne ?</b></summary>

Les fichiers locaux s’ouvrent et se modifient sur l’appareil. L’IA nécessite un modèle accessible, éventuellement local. Sans configuration hors ligne vérifiée, OfficeCLI contrôle par défaut la licence auprès de la plateforme, même en BYOK.

</details>

<details>
<summary><b>OfficeDex collecte-t-il des statistiques ou des données de télémétrie ?</b></summary>

Activés par défaut, les compteurs sont associés à un identifiant aléatoire d’installation et, après connexion, à votre identifiant de compte. Ils excluent le contenu des documents, les noms de fichiers, les consignes et les messages d’erreur. Désactivez **Paramètres → A propos de & support → Vie privée** ou choisissez **Éteignez** au premier lancement. [Confidentialité](../../PRIVACY.md)

</details>

<details>
<summary><b>Comment signaler un problème ou proposer une fonctionnalité ?</b></summary>

Précisez la version, le système et les étapes pour reproduire le problème ou décrivez votre besoin. Signalez les failles en privé. [GitHub Issues](https://github.com/officecli/officedex/issues) · [support@officedex.ai](mailto:support@officedex.ai)

</details>

## Architecture et développement

```text
Espace local (.docx / .xlsx / .pptx)
    |
Bureau Electron (React 19, apps/shell) <--> Éditeur Offline Kit intégré
    |
Hôte local <--> Binaire OfficeCLI fourni (JSON-RPC agent-bridge)
    |
    +--> BYOK (Accès direct)
    |    OpenAI / Anthropic / OpenAI-compatible / Local Ollama
    +--> Hosted Runtime
```

### Exécuter depuis les sources

**Développement de l’interface web** (Node.js 24) : démarrez directement le serveur Vite de l’interface.

```bash
git clone https://github.com/officecli/officedex.git
cd officedex
npm ci
npm run dev:browser
```

**Application de bureau Electron complète** : après `npm ci`, définissez ces quatre chemins absolus dans `.env.desktop.local` selon [CONTRIBUTING.md](../../CONTRIBUTING.md), puis exécutez `npm run dev` :

```text
OFFICEDEX_ELECTRON_BINARY
OFFICEDEX_KIT_BINARY
OFFICEDEX_EDITOR_DIST
OFFICEDEX_DEV_USER_DATA_DIR
```

**Vérifications**

```bash
npm run lint
npm test
npm run test:e2e
```

### Créer les programmes d’installation

```bash
npm run dist:mac  # macOS
npm run dist:win  # Windows
```

[Contribuer](../../CONTRIBUTING.md) · [DEVELOPER_ONBOARDING.md](../DEVELOPER_ONBOARDING.md) · [CLAUDE.md](../../CLAUDE.md)

## Confidentialité, sécurité et licence

[Confidentialité](../../PRIVACY.md) · [Sécurité](../../SECURITY.md) · [Historique des versions](../../CHANGELOG.md) · [Mentions relatives aux tiers](../../THIRD_PARTY_NOTICES.md) · [Licence (GPL-3.0)](../../LICENSE)

[X @officecli](https://x.com/officecli) · [GitHub Discussions](https://github.com/officecli/officedex/discussions) · [GitHub Issues](https://github.com/officecli/officedex/issues) · [support@officedex.ai](mailto:support@officedex.ai)
