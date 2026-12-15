// Each row is ordered en, zh, ja, de, es, fr. Only captured data (never the
// surrounding engine message) is interpolated into the conversation language.
const locales = ["en", "zh", "ja", "de", "es", "fr"];
const stages = [
  ["plan_prepare brief", "Analyzing requirements", "分析需求", "要件を分析", "Anforderungen analysieren", "Analizando requisitos", "Analyse des besoins"],
  ["question plan_confirm plan.outline.gate", "Waiting for confirmation", "等待确认", "確認待ち", "Auf Bestätigung warten", "Esperando confirmación", "En attente de confirmation"],
  ["plan.research research", "Researching facts", "调研资料", "資料を調査", "Fakten recherchieren", "Investigando datos", "Recherche de sources"],
  ["plan.outline outline", "Planning outline", "规划大纲", "構成を計画", "Gliederung planen", "Planificando el esquema", "Préparation du plan"],
  ["plan.outline.repair", "Repairing outline", "修复大纲结构", "構成を修正", "Gliederung korrigieren", "Corrigiendo el esquema", "Correction du plan"],
  ["plan.style skill.design design", "Choosing visual style", "选择视觉风格", "スタイルを選択", "Stil auswählen", "Eligiendo el estilo visual", "Choix du style visuel"],
  ["plan.expand expand", "Writing slide content", "撰写各页内容", "スライドの内容を作成", "Folieninhalte schreiben", "Redactando las diapositivas", "Rédaction des diapositives"],
  ["skill.retrieve", "Matching slide layouts", "匹配版式模板", "レイアウトを選択", "Folienlayouts auswählen", "Buscando diseños de diapositiva", "Sélection des mises en page"],
  ["skill.plan", "Planning slide compositions", "规划页面布局", "スライドの配置を計画", "Folienaufbau planen", "Planificando la composición", "Composition des diapositives"],
  ["skill.images", "Preparing image assets", "准备配图素材", "画像素材を準備", "Bildmaterial vorbereiten", "Preparando imágenes", "Préparation des images"],
  ["skill.author", "Designing slides", "绘制演示页面", "スライドをデザイン", "Folien gestalten", "Diseñando diapositivas", "Conception des diapositives"],
  ["skill.execute", "Exporting slides", "导出与组装页面", "スライドを書き出す", "Folien exportieren", "Exportando diapositivas", "Exportation des diapositives"],
  ["generate_llm", "Creating content", "正在生成文档内容", "コンテンツを作成しています", "Inhalt wird erstellt", "Creando el contenido", "Création du contenu"],
  ["svg_design_brief", "Writing design brief", "制定设计规范", "デザイン方針を作成", "Gestaltungsvorgaben erstellen", "Redactando la guía de diseño", "Rédaction des consignes de création"],
  ["svg_design_draw", "Designing slides", "绘制演示页面", "スライドをデザイン", "Folien gestalten", "Diseñando diapositivas", "Conception des diapositives"],
  ["svg_design_assemble", "Compiling presentation", "编译并导出演示文稿", "プレゼンテーションを生成・書き出し", "Präsentation kompilieren und exportieren", "Compilando la presentación", "Compilation de la présentation"],
  ["assemble", "Assembling file", "组装文件", "ファイルを組み立てる", "Datei zusammenstellen", "Ensamblando el archivo", "Assemblage du fichier"],
  ["skill.review review_lint review_pdf review_visual", "Reviewing layout and visuals", "排版与视觉检查", "レイアウトと外観を確認", "Layout und Gestaltung prüfen", "Revisando diseño y maquetación", "Vérification de la mise en page"],
  ["write_file", "Saving file", "保存文件", "ファイルを保存", "Datei speichern", "Guardando el archivo", "Enregistrement du fichier"],
  ["modify_docx", "Editing document", "修改文档", "文書を編集", "Dokument bearbeiten", "Editando el documento", "Modification du document"],
  ["modify_pptx", "Editing presentation", "修改演示文稿", "プレゼンテーションを編集", "Präsentation bearbeiten", "Editando la presentación", "Modification de la présentation"],
  ["modify_xlsx", "Editing workbook", "修改表格", "ブックを編集", "Arbeitsmappe bearbeiten", "Editando el libro", "Modification du classeur"],
];
const labels = new Map(stages.flatMap(([keys, ...copy]) => keys.split(" ").map(key => [key, copy])));
const failed = ["Failed", "失败", "失敗", "Fehlgeschlagen", "Error", "Échec"];
const slide = ["Slide $1", "第 $1 页", "スライド $1", "Folie $1", "Diapositiva $1", "Diapositive $1"];
const sheet = ["Sheet: $1", "工作表：$1", "シート：$1", "Blatt: $1", "Hoja: $1", "Feuille : $1"];
const slideReady = ["Slide $1 content ready", "第 $1 页内容已就绪", "スライド $1 の内容が完成", "Inhalt für Folie $1 bereit", "Contenido listo para la diapositiva $1", "Contenu de la diapositive $1 prêt"];
const repair = ["Repairing slide $1", "正在修复第 $1 页", "スライド $1 を修正中", "Folie $1 wird korrigiert", "Corrigiendo la diapositiva $1", "Correction de la diapositive $1"];
const sheetWritten = ["Wrote sheet $1 ($2/$3)", "已写入工作表「$1」($2/$3)", "シート「$1」を保存 ($2/$3)", "Blatt „$1“ geschrieben ($2/$3)", "Hoja «$1» escrita ($2/$3)", "Feuille « $1 » écrite ($2/$3)"];
const sheetCount = ["Planned $1 sheets", "已规划 $1 个工作表", "シート数：$1", "Geplante Blätter: $1", "Hojas previstas: $1", "Feuilles prévues : $1"];
const svgBrief = /^Writing the deck's design brief/i;
const svgAssemble = /^(?:Compiling SVG pages through the presentation Host|SVG pages compiled and exported)/i;
const svgPage = /^Slide (\d+)\/(\d+) (generating|repairing|passed lint|accepted with typographic findings|fell back to a drawer)/i;
const svgPageDetail = {
  generating: ["Drawing slide $1/$2", "正在绘制第 $1/$2 页", "$1/$2 枚目を描画中", "Folie $1/$2 wird gezeichnet", "Dibujando diapositiva $1/$2", "Création de la diapositive $1/$2"],
  repairing: ["Reviewing slide $1/$2", "正在校对第 $1/$2 页", "$1/$2 枚目を修正中", "Folie $1/$2 wird korrigiert", "Revisando diapositiva $1/$2", "Correction de la diapositive $1/$2"],
  "passed lint": ["Slide $1/$2 passed review", "第 $1/$2 页通过检查", "$1/$2 枚目の確認完了", "Folie $1/$2 geprüft", "Diapositiva $1/$2 revisada", "Diapositive $1/$2 vérifiée"],
  "accepted with typographic findings": ["Slide $1/$2 accepted with typography notes", "第 $1/$2 页已保留排版提示", "$1/$2 枚目は組版の注意事項付きで確定", "Folie $1/$2 mit Typografiehinweisen angenommen", "Diapositiva $1/$2 aceptada con notas tipográficas", "Diapositive $1/$2 acceptée avec des remarques typographiques"],
  "fell back to a drawer": ["Slide $1/$2 uses a fallback layout", "第 $1/$2 页使用备用版式", "$1/$2 枚目は代替レイアウトを使用", "Folie $1/$2 verwendet ein Ersatzlayout", "La diapositiva $1/$2 usa un diseño alternativo", "La diapositiva $1/$2 utilise une mise en page de secours"],
};
const svgDone = ["$1/$2 slides ready", "已完成 $1/$2 页", "$1/$2 枚が完成", "$1/$2 Folien fertig", "$1/$2 diapositivas listas", "$1/$2 diapositives prêtes"];
const svgWorking = ["Drawing slides $1", "正在绘制第 $1 页", "$1 枚目を描画中", "Folien $1 werden gezeichnet", "Dibujando diapositivas $1", "Création des diapositives $1"];
const svgRepairing = ["Reviewing slides $1", "正在校对第 $1 页", "$1 枚目を修正中", "Folien $1 werden korrigiert", "Revisando diapositivas $1", "Correction des diapositives $1"];
const patterns = [
  [/^Planning the DOCX structure/i, ["Planning document structure", "规划文档结构", "文書構成を計画", "Dokumentstruktur planen", "Planificando la estructura del documento", "Planification du document"]],
  [/^DOCX structure planned: (\d+) sections/i, ["Planned $1 sections", "已规划 $1 节", "$1 セクションを計画", "$1 Abschnitte geplant", "$1 secciones previstas", "$1 sections prévues"]],
  [/^Writing the DOCX sections/i, ["Writing sections", "正在撰写各节", "セクションを執筆中", "Abschnitte schreiben", "Redactando secciones", "Rédaction des sections"]],
  [/^Wrote DOCX section (\d+)\/(\d+): (.+)/i, ["Wrote section $1/$2: $3", "已完成第 $1/$2 节：$3", "セクション $1/$2 完了：$3", "Abschnitt $1/$2 fertig: $3", "Sección $1/$2 lista: $3", "Section $1/$2 terminée : $3"]],
  [/^Planning the XLSX structure/i, ["Planning workbook structure", "规划工作簿结构", "ブック構成を計画", "Arbeitsmappe planen", "Planificando el libro", "Planification du classeur"]],
  [/^Writing (\d+) XLSX sheets in parallel/i, ["Writing $1 sheets in parallel", "正在并行写入 $1 张工作表", "$1 シートを並行作成中", "$1 Blätter parallel schreiben", "Escribiendo $1 hojas en paralelo", "Rédaction simultanée de $1 feuilles"]],
  [/^Grounded the deck in (\d+) web facts from (\d+) sources/i, ["Collected $1 facts from $2 sources", "已从 $2 个来源收集 $1 条事实", "$2 件の情報源から $1 件の事実を収集", "$1 Fakten aus $2 Quellen gesammelt", "$1 datos recopilados de $2 fuentes", "$1 faits recueillis auprès de $2 sources"]],
  [/^(?:Outlined\s+|Restored approved outline\s*\()?(\d+) slides\b/i, ["Outlined $1 slides", "已规划 $1 页大纲", "$1 枚の構成を作成", "$1 Folien geplant", "Esquema de $1 diapositivas listo", "Plan de $1 diapositives prêt"]],
  [/^Design system: preset ([^\s(]+)/i, ["Selected style: $1", "已选定视觉风格：$1", "選択したスタイル：$1", "Gewählter Stil: $1", "Estilo elegido: $1", "Style choisi : $1"]],
  [/^Writing (\d+) slides/i, ["Writing $1 slides", "正在撰写 $1 页内容", "$1 枚の内容を執筆中", "Inhalte für $1 Folien schreiben", "Redactando $1 diapositivas", "Rédaction de $1 diapositives"]],
  [/^Streaming (\d+) slides/i, ["Rendering $1 slides", "正在绘制 $1 页幻灯片", "$1 枚を描画中", "$1 Folien zeichnen", "Dibujando $1 diapositivas", "Rendu de $1 diapositives"]],
  [/^Slide (\d+) content ready/i, slideReady],
  [/^Repairing slide (\d+) \(attempt (\d+) of (\d+)(?:\)|;)/i, repair.map(s => `${s} ($2/$3)`)],
  [/^Repairing slide (\d+)/i, repair],
  [/^Generating image asset \((\d+)\/(\d+)\)/i, ["Generating image ($1/$2)", "正在生成配图 ($1/$2)", "画像を生成中 ($1/$2)", "Bild wird erstellt ($1/$2)", "Generando imagen ($1/$2)", "Création de l’image ($1/$2)"]],
  [/^Collecting prefetched image asset \((\d+)\/(\d+)\)/i, ["Preparing image ($1/$2)", "正在准备配图 ($1/$2)", "画像を準備中 ($1/$2)", "Bild vorbereiten ($1/$2)", "Preparando imagen ($1/$2)", "Préparation de l’image ($1/$2)"]],
  [/^Still waiting on image provider \(asset (\d+)\/(\d+), elapsed (\d+)s\)/i, ["Waiting for image ($1/$2 · $3s elapsed)", "等待配图生成 ($1/$2 · 已耗时 $3s)", "画像を待機中 ($1/$2 · $3秒経過)", "Warten auf Bild ($1/$2 · seit $3 s)", "Esperando imagen ($1/$2 · $3 s)", "En attente de l’image ($1/$2 · $3 s)"]],
  [/^Image asset (\d+)\/(\d+) ready/i, ["Image $1/$2 ready", "配图 $1/$2 已就绪", "画像 $1/$2 が完成", "Bild $1/$2 bereit", "Imagen $1/$2 lista", "Image $1/$2 prête"]],
  [/^Image asset (\d+)\/(\d+) failed/i, ["Image $1/$2 failed", "配图 $1/$2 生成失败", "画像 $1/$2 の生成に失敗", "Bild $1/$2 fehlgeschlagen", "Error en la imagen $1/$2", "Échec de l’image $1/$2"]],
  [/^Staged (\d+) resolved image/i, ["Prepared $1 images", "已准备 $1 张配图", "$1 枚の画像を準備", "$1 Bilder vorbereitet", "Imágenes preparadas: $1", "Images préparées : $1"]],
  [/^Authored (\d+) editable MOP objects \((\d+) image\(s\) placed\)/i, ["Created $1 editable objects ($2 images)", "已绘制 $1 个可编辑元素（含 $2 张配图）", "編集可能な要素 $1 個を作成（画像 $2 枚）", "$1 bearbeitbare Elemente erstellt ($2 Bilder)", "$1 elementos editables creados ($2 imágenes)", "$1 éléments modifiables créés ($2 images)"]],
  [/\bpassed review; (\d+) layout finding\(s\), (\d+) content-completeness finding\(s\)/i, ["Review passed ($1 layout notes, $2 content notes)", "排版检查完成（$1 项版式提示，$2 项内容提示）", "確認完了（配置 $1 件、内容 $2 件）", "Prüfung bestanden (Layout: $1, Inhalt: $2)", "Revisión superada (diseño: $1, contenido: $2)", "Vérification réussie (mise en page : $1, contenu : $2)"]],
  [/^XLSX structure planned: (\d+) sheets/i, sheetCount],
  [/^Wrote sheet (.+) \((\d+)\/(\d+)\)/i, sheetWritten],
  [/^(?:Packaging the PPTX file|Finalizing PPTX layout)/i, ["Packaging the presentation", "正在打包演示文稿", "プレゼンテーションをパッケージ化", "Präsentation verpacken", "Empaquetando la presentación", "Assemblage de la présentation"]],
];

export function generationProgressCopy({ chat = "en", activity = "Creating the file…" } = {}) {
  const i = Math.max(0, locales.indexOf(chat));
  const format = (copy, ...values) => copy[i].replace(/\$(\d)/g, (_, n) => String(values[n - 1]));
  return {
    label: key => labels.get(key)?.[i] ?? activity,
    final(label, didFail, detail) {
      return `${didFail ? `${failed[i]} · ` : ""}${label}${detail ? ` · ${detail}` : ""}`;
    },
    slide: n => format(slide, n),
    presentationProgress(outline, total) {
      const done = format(svgDone, outline.filter(page => page.state === "ready").length, total);
      const repairing = outline.filter(page => page.state === "repairing").map(page => page.slide);
      const working = repairing.length ? repairing : outline.filter(page => page.state === "generating").map(page => page.slide);
      return working.length ? `${done} · ${format(repairing.length ? svgRepairing : svgWorking, working.sort((a, b) => a - b).join(chat === "zh" || chat === "ja" ? "、" : ", "))}` : done;
    },
    presentationPhase(event) {
      for (const text of [event.activeContent, event.content]) {
        if (event.step === "generate_llm" && svgBrief.test(text)) return { key: "svg_design_brief" };
        if (event.step === "assemble" && svgAssemble.test(text)) return { key: "svg_design_assemble" };
        const page = event.step === "generate_llm" && svgPage.exec(text);
        if (page) return { key: "svg_design_draw", total: Number(page[2]) };
      }
    },
    sheet: n => format(sheet, n),
    scope(raw) {
      const s = /^Slide (\d+)$/i.exec(raw);
      if (s) return format(slide, s[1]);
      const h = /^Sheet:\s*(.+)$/i.exec(raw);
      return h ? format(sheet, h[1]) : "";
    },
    detail(event) {
      const texts = event.status === "completed" || event.status === "failed"
        ? [event.content, event.activeContent] : [event.activeContent, event.content];
      for (const text of texts) {
        if (!text) continue;
        if (svgBrief.test(text)) return format(labels.get("svg_design_brief"));
        if (/^SVG pages compiled and exported/i.test(text)) {
          return format(["Presentation exported", "演示文稿导出完成", "プレゼンテーションをエクスポートしました", "Präsentation exportiert", "Presentación exportada", "Présentation exportée"]);
        }
        if (svgAssemble.test(text)) return format(labels.get("svg_design_assemble"));
        const svgMatch = svgPage.exec(text);
        if (svgMatch) return format(svgPageDetail[svgMatch[3].toLowerCase()], svgMatch[1], svgMatch[2]);
        for (const [pattern, copy] of patterns) {
          const match = pattern.exec(text);
          if (match) return format(copy, ...match.slice(1));
        }
      }
      const page = event.slideState;
      if (Number.isSafeInteger(page?.slide) && page.slide > 0) {
        if (["ready", "completed", "written", "expanded", "rendered"].includes(page.state)) return format(slideReady, page.slide);
        if (page.state === "repairing") return format(repair, page.slide);
      }
      if (Array.isArray(event.sheetState) && event.sheetState.length) {
        const ready = event.sheetState.filter(s => ["ready", "written", "completed"].includes(s?.state));
        const last = ready.at(-1);
        return last?.name ? format(sheetWritten, last.name, ready.length, event.sheetState.length)
          : format(sheetCount, event.sheetState.length);
      }
      return "";
    },
  };
}
