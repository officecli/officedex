const origin = "https://offline.shimo-office.local";
const frames = new Map();
const inputProbeSessions = new Set();
function previewLocale() {
  const tags = { en: "en-US", zh: "zh-CN", ja: "ja-JP", de: "de-DE", es: "es-ES", fr: "fr-FR" };
  const preferred = [localStorage.getItem("officedex.locale"), ...navigator.languages]
    .map(tag => tag?.split("-")[0]).find(tag => Object.hasOwn(tags, tag));
  return tags[preferred] ?? "en-US";
}
if (location.pathname === "/document-preview") {
  window.addEventListener("storage", event => {
    if (event.key !== "officedex.locale") return;
    for (const frame of frames.values()) {
      const url = new URL(frame.src);
      url.searchParams.set("locale", previewLocale());
      frame.src = url.href;
    }
  });
}
window.addEventListener("message", e => {
  if (e.origin === location.origin && e.source === window && e.data?.type === "host:port") {
    frames.get(e.data.id)?.contentWindow.postMessage({
      type: "kit:port", sessionId: e.data.id, inputProbe: inputProbeSessions.has(e.data.id),
    }, origin, e.ports);
  }
  if (e.origin === origin && e.data?.type === "kit:connect" && frames.get(e.data.id)?.contentWindow === e.source) {
    window.documents.connect(e.data.id);
  }
});
function addTab(doc) {
  if (frames.has(doc.id)) return;
  const tab = document.createElement("button");
  tab.textContent = doc.name;
  tab.setAttribute("role", "tab");
  const frame = document.createElement("iframe");
  if (location.pathname === "/document-preview") {
    document.title = doc.name;
  }
  frame.title = doc.name;
  frame.src = `${origin}/index.html?${new URLSearchParams({ session: doc.id, suite: doc.suite, locale: previewLocale() })}`;
  if (doc.suite === "sheet" && doc.probe === "input") inputProbeSessions.add(doc.id);
  frames.set(doc.id, frame);
  const select = () => {
    window.documents.activate(doc.id);
    for (const other of frames.values()) other.hidden = other !== frame;
    for (const other of document.querySelectorAll('[role="tab"]')) other.setAttribute("aria-selected", String(other === tab));
  };
  tab.onclick = select;
  frame.hidden = frames.size > 1;
  tab.setAttribute("aria-selected", String(!frame.hidden));
  if (!frame.hidden) window.documents.activate(doc.id);
  document.querySelector("nav").append(tab);
  document.querySelector("main").append(frame);
  tab.dataset.session = doc.id;
}
window.documents.onOpened(async id => {
  for (const doc of await window.documents.list()) addTab(doc);
  document.querySelector(`[role="tab"][data-session="${CSS.escape(id)}"]`)?.click();
});
for (const doc of await window.documents.list()) addTab(doc);
