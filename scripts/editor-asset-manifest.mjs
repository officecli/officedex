import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
const editorOrigin = "https://offline.shimo-office.local";
// These two resources come from staged SDK/compiler artifacts, not app.asar.
const stagedResources = new Set(["/sdk.mjs", "/svg-slide.js"]);

function parseJs(file, source, visitor) {
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  function walk(node) {
    visitor(node);
    ts.forEachChild(node, walk);
  }
  walk(ast);
}

async function readDevRoutes(source) {
  const file = "apps/desktop/main.mjs";
  const routes = new Map();
  parseJs(file, source ?? await readFile(path.join(root, file), "utf8"), node => {
    if (!ts.isArrayLiteralExpression(node) || node.elements.length !== 2) return;
    const [key, value] = node.elements;
    if (!ts.isBinaryExpression(key) || key.left.getText() !== "editor" ||
        key.operatorToken.kind !== ts.SyntaxKind.PlusToken || !ts.isStringLiteral(key.right)) return;
    if (!ts.isCallExpression(value) || value.expression.getText() !== "path.join") return;
    const [base, ...segments] = value.arguments;
    if (base?.getText() !== "here" || !segments.every(arg => ts.isStringLiteral(arg))) return;
    routes.set(key.right.text, path.posix.join("apps/desktop", ...segments.map(arg => arg.text)));
  });
  return routes;
}

async function discover(routes) {
  const files = new Map();
  const visitedRoutes = new Set();
  async function walk(url, file) {
    if (visitedRoutes.has(url)) return;
    visitedRoutes.add(url);
    if (!files.has(file)) files.set(file, new Set());
    files.get(file).add(url);
    if (routes.get(url) !== file) throw new Error(`Missing editor dev route ${url} for ${file}`);
    const absolute = path.join(root, file);
    const source = await readFile(absolute);
    const refs = [];
    if (file.endsWith(".html")) {
      const dom = new JSDOM(source.toString());
      for (const el of dom.window.document.querySelectorAll("script[src], link[href], img[src], source[src]")) {
        refs.push(el.getAttribute("src") ?? el.getAttribute("href"));
      }
      dom.window.close();
    } else if (/\.(?:m?js)$/.test(file)) {
      const module = specifier => {
        if (!specifier || !ts.isStringLiteralLike(specifier)) return;
        if (/^[./]/.test(specifier.text)) refs.push(specifier.text);
      };
      parseJs(file, source.toString(), node => {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) module(node.moduleSpecifier);
        if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) module(node.arguments[0]);
        if (ts.isNewExpression(node) && node.expression.getText() === "URL" &&
            node.arguments?.[1]?.getText() === "import.meta.url") module(node.arguments[0]);
      });
    } else if (file.endsWith(".css")) {
      for (const m of source.toString().matchAll(/url\(\s*["']?([^"'()]+?)["']?\s*\)|@import\s+["']([^"']+)["']/g)) {
        refs.push(m[1] ?? m[2]);
      }
    }
    for (const ref of refs) {
      const target = new URL(ref, editorOrigin + url);
      if (target.origin !== editorOrigin || stagedResources.has(target.pathname)) continue;
      const direct = ref.startsWith("/") ? undefined : path.posix.join(path.posix.dirname(file), ref.split(/[?#]/)[0]);
      const destination = direct ?? routes.get(target.pathname) ?? `apps/editor${target.pathname}`;
      await walk(target.pathname, destination);
    }
  }
  await walk("/index.html", "apps/editor/index.html");
  // A dev-served asset may also be loaded dynamically by Kit outside the static import graph.
  for (const [url, file] of routes) if (file.startsWith("apps/editor/")) await walk(url, file);
  return files;
}

export async function editorAssets({ devSource } = {}) {
  return discover(await readDevRoutes(devSource));
}

export async function verifyEditorAssets({ assets, graph }) {
  const included = new Set(assets);
  for (const file of (graph ?? await editorAssets()).keys()) {
    if (!included.has(file)) throw new Error(`Missing editor asset in pack-v2-app.mjs: ${file}`);
  }
}
