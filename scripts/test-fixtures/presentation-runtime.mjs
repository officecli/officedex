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
  await put("dist-ssr/chunk-SHARED.js", "export const ready = true;");
  await put("dist-ssr/svg-slide.js", `
    import { ready } from "./chunk-SHARED.js";
    export const lintSvg = svg => ({ ok: ready && svg.includes("<rect"), ir: { nodes: [{}] } });
  `);
  await put("tools/lib/mop-converter-client.mjs", "export {};");
  await put("tools/lib/svg-slide-host.mjs", `
    import * as compiler from "../../dist-ssr/svg-slide.js";
    export function createSvgSlideHost() {
      if (process.env.SVG_SLIDE_MEASURE !== "estimate") throw new Error("Unexpected SVG measurement");
      return { mode: process.env.SVG_SLIDE_RUNTIME, compiler, close() {} };
    }
  `);
}
