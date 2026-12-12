const copy = {
  en: ["English", "Creating the file…", "Created {name}."],
  zh: ["Simplified Chinese", "正在生成文件…", "已创建《{name}》。"],
  ja: ["Japanese", "ファイルを作成しています…", "「{name}」を作成しました。"],
  de: ["German", "Datei wird erstellt…", "„{name}“ wurde erstellt."],
  es: ["Spanish", "Creando el archivo…", "Se ha creado «{name}»."],
  fr: ["French", "Création du fichier…", "Le fichier « {name} » a été créé."],
};

export async function generationLanguage(complete, history, requestId, signal) {
  const turns = history.filter(m => m.role === "user").slice(-3).map(m => m.content.slice(0, 4000));
  let chat;
  let document;
  if (complete) {
    try {
      const reply = await complete({ requestId: `${requestId}:language`, signal, reasoningEffort: "low", tools: [], messages: [
        { role: "system", content: "Identify the chat reply language and the new document language, independently. Both default to the latest user request language. A short ambiguous acknowledgement continues the previous language. Explicit instructions override defaults separately. A template's language does not determine the new file language. Return exactly two space-separated ISO codes, chat first, document second. Supported: en zh ja de es fr. The following JSON array contains user messages, oldest first. Do not perform the task." },
        { role: "user", content: JSON.stringify(turns) },
      ] });
      const codes = /^\s*(en|zh|ja|de|es|fr)\s+(en|zh|ja|de|es|fr)\s*$/i.exec(reply.text);
      if (codes) [, chat, document] = codes.map(s => s.toLowerCase());
    } catch {
      signal.throwIfAborted();
    }
  }
  if (!chat) {
    const text = turns.findLast(t => t.length > 3) ?? "";
    chat = /\p{Script=Kana}|\p{Script=Hiragana}/u.test(text) ? "ja" : /\p{Script=Han}/u.test(text) ? "zh"
      : /\b(erstelle|eine|bitte|und|mit)\b/i.test(text) ? "de"
      : /\b(crea|una|con|para)\b/i.test(text) ? "es"
      : /\b(crée|avec|une|pour|les)\b/i.test(text) ? "fr" : "en";
  }
  return {
    chat,
    document: copy[document ?? chat][0],
    activity: copy[chat][1],
    created: name => copy[chat][2].replace("{name}", () => name),
  };
}
