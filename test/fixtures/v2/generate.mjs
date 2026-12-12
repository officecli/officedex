import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateLegacy } from "./legacy.mjs";
import { generateManifest } from "./manifest.mjs";
import { generateStress } from "./stress.mjs";

const root = await mkdtemp(join(tmpdir(), "officedex-v2-dev-fixtures-"));
await generateLegacy(root);
await generateManifest(root);
await generateStress(root);
console.log(root);
