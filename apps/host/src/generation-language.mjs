const copy = {
  en: ["English", "Creating the file…", "Created {name}."],
  zh: ["Simplified Chinese", "正在生成文件…", "已创建《{name}》。"],
  ja: ["Japanese", "ファイルを作成しています…", "「{name}」を作成しました。"],
  de: ["German", "Datei wird erstellt…", "„{name}“ wurde erstellt."],
  es: ["Spanish", "Creando el archivo…", "Se ha creado «{name}»."],
  fr: ["French", "Création du fichier…", "Le fichier « {name} » a été créé."],
};

const imageCreditNotice = {
  en: "Some images were skipped because guest credits ran out. Sign in to use account credits.",
  zh: "游客配图额度已用完，未能生成全部配图。登录后可使用账户额度。",
  ja: "ゲストの画像生成枠を使い切ったため、一部の画像を生成できませんでした。ログインするとアカウントのクレジットを利用できます。",
  de: "Das Gastguthaben ist aufgebraucht. Nicht alle Bilder konnten erstellt werden. Melde dich an, um dein Kontoguthaben zu nutzen.",
  es: "Se agotaron los créditos de invitado y no se generaron todas las imágenes. Inicia sesión para usar los créditos de tu cuenta.",
  fr: "Les crédits invités sont épuisés. Certaines images n’ont pas pu être générées. Connectez-vous pour utiliser les crédits de votre compte.",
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
    created: (name, imageCreditsExhausted) => copy[chat][2].replace("{name}", () => name) +
      (imageCreditsExhausted ? `\n\n${imageCreditNotice[chat]}` : ""),
  };
}
