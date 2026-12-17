import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { JSDOM } from "jsdom";
import { marked } from "marked";

const root = new URL("../", import.meta.url);
const read = file => readFileSync(new URL(file, root), "utf8");
export const languages = {
  en: "English", "zh-CN": "简体中文", "zh-TW": "繁體中文", ja: "日本語", ko: "한국어",
  de: "Deutsch", fr: "Français", es: "Español", "pt-BR": "Português",
};
export const readme = locale => locale === "en" ? "README.md" : `docs/i18n/README.${locale}.md`;
export const pages = Object.keys(languages).map(locale => [locale, readme(locale)]);
pages.push(["zh-CN", "docs/README.zh-CN.md"]);

export function render(file, source = read(file)) {
  const { document } = new JSDOM(marked.parse(source), { url: new URL(file, root).href }).window;
  // GitHub keeps each space (including spaces on both sides of a removed '&').
  const used = new Set();
  for (const h of document.querySelectorAll("h1,h2,h3,h4,h5,h6")) {
    const base = h.textContent.toLowerCase().replace(/[^\p{L}\p{M}\p{N} _-]/gu, "").replaceAll(" ", "-");
    let id = base;
    for (let i = 1; used.has(id); i++) id = `${base}-${i}`;
    used.add(id);
    h.id = id;
  }
  return document;
}

export function checkClaims(text) {
  assert.doesNotMatch(text, /open[- ]source\s+(?:the\s+)?OfficeCLI\b|\bOfficeCLI(?:\s+(?:engine|binary|runtime))?\s+(?:(?:is|remains)\s+)?(?:an?\s+)?open[- ]source/i);
  assert.doesNotMatch(text, /OfficeCLI(?:\s+engine)?\s+(?:(?:is|as|provides|runs as)\s+(?:an?\s+)?)?MCP\b|\bMCP\s+server\s+for\s+OfficeCLI\b/i);
  assert.doesNotMatch(text, /air[- ]gapped|(?:fully|completely|100%) offline|OfficeCLI (?:runs|works) offline/i);
  assert.doesNotMatch(text, /(?:开源|開源)的?\s*OfficeCLI|OfficeCLI\s*(?:是|为|為)(?:一个|一個)?开源|OfficeCLI (?:est|ist|es|é) (?:libre|quelloffen|de código abierto|de código aberto)/iu);
}

export function checkMetadata({ description, topics } = JSON.parse(read(".github/repo-metadata.json"))) {
  assert.ok(description.length <= 195, "Keep the description within the GitHub preview");
  assert.match(description, /\w[.!?]$/);
  assert.doesNotMatch(description, /…|\.{3}/);
  for (const term of ["Free, open-source AI Office workspace for macOS & Windows", "Microsoft Office alternative",
    "Word (.docx), Excel (.xlsx) & PowerPoint (.pptx)", "BYOK", "OfficeCLI & Agent Skills"]) {
    assert.ok(description.includes(term), term);
  }
  checkClaims(description);
  assert.ok(topics.length >= 15 && topics.length <= 20);
  assert.equal(new Set(topics).size, topics.length);
  for (const topic of topics) assert.match(topic, /^[a-z0-9][a-z0-9-]{0,49}$/);
}

function chunks(data) {
  const result = [];
  for (let p = 0; p < data.length;) {
    const size = data.readUInt32LE(p + 4);
    const end = p + 8 + size;
    assert.ok(end + size % 2 <= data.length, "Truncated WebP chunk");
    result.push({ tag: data.toString("ascii", p, p + 4), bytes: data.subarray(p + 8, end) });
    p = end + size % 2;
  }
  return result;
}

export function checkWebP(name) {
  const data = readFileSync(new URL(`docs/screenshots/officedex-${name}.webp`, root));
  const animated = name.endsWith("-demo");
  assert.ok(data.length <= (animated ? 900_000 : 200_000), name);
  assert.equal(data.toString("ascii", 0, 4), "RIFF");
  assert.equal(data.readUInt32LE(4), data.length - 8);
  assert.equal(data.toString("ascii", 8, 12), "WEBP");
  const parts = chunks(data.subarray(12));
  const payload = list => list.some(({ tag, bytes }) => ["VP8 ", "VP8L"].includes(tag) && bytes.length > 5);
  if (!animated) {
    assert.ok(payload(parts) && !parts.some(c => ["ANIM", "ANMF"].includes(c.tag)));
    return;
  }
  const header = parts.find(c => c.tag === "VP8X").bytes;
  assert.ok(header[0] & 2);
  assert.equal(header.readUIntLE(4, 3) + 1, 1280);
  assert.equal(header.readUIntLE(7, 3) + 1, 820);
  const anim = parts.find(c => c.tag === "ANIM").bytes;
  assert.equal(anim.length, 6);
  assert.equal(anim.readUInt16LE(4), 0, "Loop indefinitely");
  const frames = parts.filter(c => c.tag === "ANMF");
  assert.ok(frames.length > 1);
  for (const { bytes } of frames) {
    assert.ok(bytes.readUIntLE(12, 3) > 0 && payload(chunks(bytes.subarray(16))), name);
  }
}

const demos = ["pptx-demo", "word-demo", "excel-demo"];
const stills = ["powerpoint-workspace", "word-ai-edit", "excel-ai-formulas"];
export function checkAssets() {
  for (const file of [...demos, ...stills]) checkWebP(file);
}

function checkDownloads(locale, links) {
  const latest = "https://github.com/officecli/officedex/releases/latest";
  const windows = `https://officedex.ai/download/?utm_source=github&utm_medium=readme&utm_campaign=officedex_readme_${locale}_download`;
  const quick = links.filter(a => !a.closest("table"));
  assert.equal(quick.find(a => a.textContent === "macOS")?.href, latest);
  assert.equal(quick.find(a => a.textContent === "Windows")?.href, windows);
  const mac = links.find(a => a.closest("tr")?.textContent.includes("macOS 13+"));
  assert.equal(mac?.href, latest);
  const row = mac.closest("tr").textContent;
  for (const term of ["mac-arm64.dmg", "Apple Silicon", "mac-x64.dmg", "Intel", "Developer ID", "Apple"]) {
    assert.ok(row.includes(term), term);
  }
  const win = links.find(a => a.closest("tr")?.textContent.includes("Windows"));
  assert.equal(win?.href, windows);
  assert.doesNotMatch(win.closest("tr").textContent, /\.exe\b|Authenticode/i);
}

function checkProviders(doc, locale) {
  const rows = [...doc.querySelectorAll("tbody tr")];
  const support = {
    en: ["Yes", "No"], "zh-CN": ["支持", "不支持"], "zh-TW": ["支援", "不支援"],
    ja: ["可", "不可"], ko: ["가능", "불가"], de: ["Ja", "Nein"],
    fr: ["Oui", "Non"], es: ["Sí", "No"], "pt-BR": ["Sim", "Não"],
  };
  const [yes, no] = support[locale];
  for (const [name, chat, generation] of [
    ["Hosted Runtime", yes, yes], ["BYOK", yes, yes], ["OpenAI Responses", yes, yes],
    ["Anthropic Messages", yes, no], ["Azure OpenAI", no, no],
  ]) {
    const row = rows.find(r => r.cells[0].textContent.includes(name));
    assert.equal(row?.cells[1]?.textContent.trim(), chat, `${name} chat`);
    assert.equal(row.cells[2]?.textContent.trim().split(/\s/)[0], generation, `${name} generation`);
    assert.ok(row.cells[3]?.textContent.trim(), `${name} routing`);
  }
}

export function checkPage(locale, file, source = read(file)) {
  assert.doesNotMatch(source, /ezAHMkdG|macOS\s*12\b|Azure\*|Share usage counts|共享使用次数|分享使用次數/i);
  const doc = render(file, source);
  const all = selector => [...doc.querySelectorAll(selector)];
  const text = doc.body.textContent;
  checkClaims(text);
  assert.doesNotMatch(text, /\*/, `Unparsed Markdown in ${file}`);
  const links = all("a[href]");
  const urls = new Set(links.map(a => a.href));
  const local = path => new URL(path, root).href;
  checkDownloads(locale, links);
  checkProviders(doc, locale);
  for (const el of all("[rel]")) assert.doesNotMatch(el.rel, /\b(noreferrer|nofollow)\b/i);
  for (const el of all("a[href], img, source")) {
    const raw = el.getAttribute("href") ?? el.getAttribute("src") ?? el.getAttribute("srcset");
    assert.ok(raw?.trim(), el.outerHTML);
    const url = new URL(raw, doc.URL);
    if (url.protocol === "file:") {
      assert.ok(url.href.startsWith(root.href), raw);
      const stat = statSync(url);
      assert.ok(stat.isFile() || (el.tagName === "A" && stat.isDirectory()), raw);
      if (url.hash) {
        const target = url.pathname === new URL(doc.URL).pathname ? doc : render(url);
        assert.match(target.getElementById(decodeURIComponent(url.hash.slice(1)))?.tagName ?? "", /^H[1-6]$/, raw);
      }
    } else if (["officedex.ai", "officecli.io"].includes(url.hostname)) {
      assert.equal(url.protocol, "https:");
      assert.ok(url.pathname.endsWith("/"), raw);
      const params = url.searchParams;
      assert.equal(params.size, 3, raw);
      assert.equal(params.get("utm_source"), "github");
      assert.equal(params.get("utm_medium"), "readme");
      assert.match(params.get("utm_campaign"), new RegExp(`^officedex_readme_${locale}_[a-z]+$`));
    }
  }
  for (const img of doc.images) assert.ok(img.alt.trim().length >= 4, img.outerHTML);
  const stars = doc.querySelector("img[src^='https://img.shields.io/github/stars/officecli/officedex?']");
  assert.ok(stars, "Missing stars badge");
  assert.equal(new URL(stars.src).searchParams.get("style"), "flat");
  assert.ok(all("img").some(img => img.src === local("build/icon.png")));
  const media = name => local(`docs/screenshots/officedex-${name}.webp`);
  for (const [index, demo] of demos.entries()) {
    const img = all("picture img").find(i => i.src === media(demo));
    assert.ok(img, demo);
    const heading = all("h3").filter(h => h.compareDocumentPosition(img) & h.DOCUMENT_POSITION_FOLLOWING).at(-1);
    assert.ok(heading, demo);
    // Ignore the numbered prefix so a verbatim copy of the title still fails.
    const title = heading.textContent.replace(/^\s*\d+\s*[·.)-]\s*/, "").trim();
    assert.notEqual(img.alt.trim(), title, demo);
    assert.notEqual(img.alt.trim(), heading.textContent.trim(), demo);
    const still = media(stills[index]);
    const reduced = img.closest("picture").querySelector("source[media='(prefers-reduced-motion: reduce)']");
    assert.equal(new URL(reduced.srcset, doc.URL).href, still);
    assert.ok([...img.closest("table").querySelectorAll("a")].some(a => a.href === still), still);
  }
  const bar = doc.querySelector("p[align=center] > b")?.parentElement;
  assert.equal(bar?.querySelector("b").textContent, languages[locale]);
  assert.equal(bar.querySelectorAll("a").length, Object.keys(languages).length - 1);
  for (const [key, label] of Object.entries(languages)) {
    if (key === locale) continue;
    const link = [...bar.querySelectorAll("a")].find(a => a.textContent === label);
    assert.equal(link?.href, local(readme(key)), label);
  }
  for (const path of ["PRIVACY.md", "SECURITY.md", "CONTRIBUTING.md", "CHANGELOG.md",
    "THIRD_PARTY_NOTICES.md", "LICENSE", "skills/doc-to-deck/SKILL.md", "docs/DEVELOPER_ONBOARDING.md", "CLAUDE.md"]) {
    assert.ok(urls.has(local(path)), path);
  }
  for (const url of ["https://github.com/officecli/officecli", "https://github.com/officecli/officedex/discussions",
    "https://github.com/officecli/officedex/issues", "https://x.com/officecli", "mailto:support@officedex.ai"]) {
    assert.ok(urls.has(url), url);
  }
  for (const path of ["https://officedex.ai/?", "https://officedex.ai/blog/?", "https://officecli.io/officecli/?"]) {
    assert.ok(links.some(a => a.href.startsWith(path)), path);
  }
  assert.ok(doc.querySelector("a[href^='#']"), "Missing section links");
  for (const d of all("details")) {
    assert.ok(d.querySelector("p")?.textContent.trim(), d.outerHTML);
    const summary = d.querySelector("summary");
    summary.click();
    assert.ok(d.open, summary.textContent);
    summary.click();
    assert.ok(!d.open, summary.textContent);
  }
  const answers = all("details").map(d => d.textContent);
  assert.ok(answers.some(a => a.includes("OfficeCLI") && a.includes("BYOK") &&
    /licen[csç]|Lizenz|授权|授權|ライセンス|라이선스/iu.test(a) &&
    /verifi|vérifi|verific|geprüft|验证|驗證|検証|검증/iu.test(a)), "Missing OfficeCLI licensing FAQ");
  const [path, optOut] = ({
    "zh-CN": ["设置 → 关于与支持 → 隐私", "关闭统计"],
    de: ["Einstellungen → Über & Support → Datenschutz", "Abschalten"],
    fr: ["Paramètres → A propos de & support → Vie privée", "Éteignez"],
  })[locale] ?? ["Settings → About & support → Privacy", "Turn off"];
  assert.ok(answers.some(a => a.includes(path) && a.includes(optOut)), "Missing usage reporting opt-out");
  for (const term of ["GPL-3.0-only", "agent-bridge", "Agent Skills", "OpenRouter", "LM Studio", "/doc-to-deck",
    "officecli new pptx", "npm run dev:browser", "OFFICEDEX_ELECTRON_BINARY", "OFFICEDEX_KIT_BINARY",
    "OFFICEDEX_EDITOR_DIST", "OFFICEDEX_DEV_USER_DATA_DIR"]) {
    assert.ok(text.includes(term), term);
  }
  assert.ok(all("code").some(c => /^npm run dev$/m.test(c.textContent)), "Missing desktop launch command");
}

if (import.meta.main) {
  checkMetadata();
  checkAssets();
  for (const [locale, file] of pages) {
    checkPage(locale, file);
    console.log(`OK ${file}`);
  }
}
