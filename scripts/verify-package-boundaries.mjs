import fs from "node:fs";
import path from "node:path";
import { isBuiltin } from "node:module";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
const allows = {
  desktop: ["kit-host", "contracts"], editor: ["contracts"], shell: ["ui-shared", "contracts"],
  host: ["contracts", "harness-core", "harness-tools", "harness-llm", "sandbox", "legacy-migration"],
  contracts: [], "kit-host": ["contracts"], "harness-core": ["contracts"], "harness-llm": ["contracts"],
  sandbox: [], "harness-tools": ["contracts", "harness-core", "sandbox"],
  "legacy-migration": ["contracts"], "ui-shared": ["contracts"],
};
const { config, error } = ts.readConfigFile(path.join(root, "tsconfig.workspace.json"), ts.sys.readFile);
if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, "\n"));
const projectPaths = new Map(config.references.map(ref => [path.basename(ref.path), path.resolve(root, ref.path)]));
const issues = [];
for (const name of Object.keys(allows)) {
  if (!projectPaths.has(name)) issues.push(`Missing workspace project ${name}`);
}

function inspect(specifier, owner, file) {
  const first = specifier.split("/")[0];
  const browserOnly = ["shell", "ui-shared", "editor", "contracts", "harness-core"].includes(owner);
  if (browserOnly && (isBuiltin(specifier) || specifier.startsWith("node:") || first === "electron")) {
    issues.push(`${file}: ${owner} imports host module ${specifier}`);
  }
  if (["desktop", "editor"].includes(owner) && ["react", "react-dom"].includes(first)) {
    issues.push(`${file}: ${owner} imports ${specifier}`);
  }
  let target;
  if (specifier.startsWith("@officedex/")) target = specifier.split("/")[1];
  if (specifier.startsWith(".")) {
    const resolved = path.resolve(path.dirname(file), specifier);
    target = [...projectPaths].find(([, directory]) => resolved === directory || resolved.startsWith(directory + path.sep))?.[0];
    if (!target) issues.push(`${file}: ${specifier} leaves the workspace projects`);
  }
  if (target && target !== owner && !allows[owner].includes(target)) issues.push(`${file}: ${owner} imports ${target}`);
}

function inspectSource(owner, file) {
  const source = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  function visit(node) {
    let specifier;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) specifier = node.moduleSpecifier;
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        ts.isIdentifier(node.expression) && node.expression.text === "require")) {
      specifier = node.arguments[0];
    }
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      specifier = node.moduleReference.expression;
    }
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) specifier = node.argument.literal;
    if (specifier && ts.isStringLiteralLike(specifier)) inspect(specifier.text, owner, file);
    ts.forEachChild(node, visit);
  }
  visit(source);
}

for (const [owner, directory] of projectPaths) {
  if (!Object.hasOwn(allows, owner)) { issues.push(`Unexpected project ${directory}`); continue; }
  const manifestFile = path.join(directory, "package.json");
  const manifest = JSON.parse(fs.readFileSync(manifestFile));
  if (manifest.name !== `@officedex/${owner}`) issues.push(`Wrong package name in ${manifestFile}`);
  for (const deps of [manifest.dependencies, manifest.optionalDependencies, manifest.peerDependencies]) {
    for (const dep of Object.keys(deps || {})) inspect(dep, owner, manifestFile);
    if (owner === "contracts" && Object.keys(deps || {}).length) issues.push("Contracts must be dependency free");
  }
  const cfg = ts.readConfigFile(path.join(directory, "tsconfig.json"), ts.sys.readFile);
  if (cfg.error) throw new Error(`Invalid TypeScript config for ${owner}`);
  const parsed = ts.parseJsonConfigFileContent(cfg.config, ts.sys, directory);
  for (const error of parsed.errors) issues.push(`${owner}: ${ts.flattenDiagnosticMessageText(error.messageText, "\n")}`);
  for (const ref of parsed.projectReferences || []) {
    const referenced = path.normalize(ref.path);
    if (!allows[owner].some(dep => projectPaths.get(dep) === referenced)) issues.push(`${owner}: unexpected reference ${ref.path}`);
  }
  for (const file of parsed.fileNames) {
    if (/\.[cm]?[jt]sx?$/.test(file)) inspectSource(owner, file);
  }
}
if (issues.length) {
  console.error(issues.join("\n"));
  process.exitCode = 1;
} else console.log(`Verified ${projectPaths.size} workspace package boundaries.`);
