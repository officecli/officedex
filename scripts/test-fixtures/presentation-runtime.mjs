import { presentationHost, presentationSsrEntries } from "../presentation-runtime.mjs";

export async function writePresentationRuntime(put) {
  const names = ["engine", "editor-document", "mop-editor-host", "office-js", "svg-slide",
    "diagram-insert-template", "drawing-api", "smartart", "diagram-controller", "host-runtime", "editor-model"];
  const entryPoints = Object.fromEntries(presentationSsrEntries.map((entry, i) => [entry, names[i]]));
  await put("package.json", JSON.stringify({ type: "module" }));
  await put("dist-ssr/manifest.json", JSON.stringify({ entryPoints }));
  for (const name of names) await put(`dist-ssr/${name}.js`, "export {};");
  await put(presentationHost, "export {};");
  for (const kind of ["lo", "qs", "cs"]) {
    await put(`packages/presentation-app/public/presentation-assets/diagram/${kind}/sample.json`, "{}");
  }
  for (const [name, dependencies] of [["vite", { helper: "1.0.0" }], ["helper", { leaf: "1.0.0" }], ["leaf", {}]]) {
    await put(`node_modules/${name}/package.json`, JSON.stringify({
      name, version: "1.0.0", type: "module", main: "index.js", dependencies,
    }));
  }
  await put("node_modules/vite/LICENSE.md", "Vite license");
  await put("node_modules/vite/dist/node/index.js", 'export { createServer } from "./chunks/node.js";');
  await put("node_modules/vite/dist/node/chunks/node.js", `
    import { ready } from "helper";
    export const createServer = async () => {
      if (!ready) throw new Error("The transitive dependency did not load");
      return { close() {} };
    };
  `);
  await put("node_modules/helper/index.js", 'export { ready } from "leaf";');
  await put("node_modules/leaf/index.js", "export const ready = true;");
}
