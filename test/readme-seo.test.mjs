import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { checkAssets, checkClaims, checkMetadata, checkPage, pages, render } from "../scripts/verify-readme-seo.mjs";

const read = file => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

test("GitHub preview and topic limits", () => {
  const metadata = JSON.parse(read(".github/repo-metadata.json"));
  checkMetadata(metadata);
  checkMetadata({ ...metadata, topics: metadata.topics.slice(0, 15) });
  assert.throws(() => checkMetadata({ ...metadata, topics: metadata.topics.slice(0, 14) }));
  assert.throws(() => checkMetadata({ ...metadata, topics: Array(15).fill("byok") }));
  assert.throws(() => checkMetadata({ ...metadata, description: metadata.description.slice(0, -1) }));
  assert.throws(() => checkMetadata({ ...metadata, description: metadata.description + " Extra words." }));
});
test("WebP containers, frame payloads and byte budgets", checkAssets);
test("reject misleading engine claims", () => {
  for (const claim of ["OfficeCLI is open source", "open-source OfficeCLI engine", "OfficeCLI MCP server",
    "OfficeCLI is an MCP server", "MCP server for OfficeCLI", "OfficeCLI works offline",
    "air-gapped by default"]) assert.throws(() => checkClaims(claim));
  checkClaims("OfficeDex can connect to user-configured external MCP servers.");
});
test("catch unparsed Korean emphasis in rendered text", () => {
  const file = "docs/i18n/README.ko.md";
  const broken = read(file) + "\n**호스팅 서비스(Hosted Runtime, 선택 사항)**는";
  assert.throws(() => checkPage("ko", file, broken), /Unparsed Markdown/);
});
test("reject stale downloads, duplicate alt text and broken badge or link contracts", () => {
  const source = read("README.md");
  const heading = render("README.md").querySelector("h3").textContent.replace(/^1 · /, "");
  for (const broken of [
    source + "\n[Discord](https://discord.gg/ezAHMkdG)",
    source.replace("macOS 13+", "macOS 12+"),
    source.replace(/\[Windows\]\([^)]+\)/, "[Windows](https://github.com/officecli/officedex/releases/latest)"),
    source.replace(/(pptx-demo\.webp" alt=")[^"]+/, `$1${heading}`),
    source.replace("?style=flat", ""),
    source.replace("utm_medium=readme", "utm_medium=readme&tracking=extra"),
    source.replace("href=\"LICENSE\"", "href=\"LICENSE\" rel=\"noreferrer\""),
    source + "\n[Bad anchor](#not-a-real-section)",
  ]) {
    assert.notEqual(broken, source);
    assert.throws(() => checkPage("en", "README.md", broken));
  }
});
test("usage disclosure and local storage", () => {
  const doc = render("PRIVACY.md");
  checkClaims(doc.body.textContent);
  assert.doesNotMatch(doc.body.textContent, /Share usage counts/);
  for (const term of ["usageAnalyticsEnabled: true", "Settings → About & support → Privacy", "Anonymous usage events",
    "Turn off", "random install ID", "account ID", "external MCP servers", "approval policies", "tool arguments",
    "rejects both BYOK and Hosted chat and editing", "platform for a license check",
    "document content, file names, prompts or error messages", "support@officedex.ai", "verified offline configuration",
    "~/Library/Application Support/OfficeDex/workspace", "%APPDATA%/OfficeDex/workspace"]) {
    assert.ok(doc.body.textContent.includes(term), term);
  }
  assert.ok(doc.querySelector('a[href="SECURITY.md"]'));
});
for (const [locale, file] of pages) test(file, () => checkPage(locale, file));
