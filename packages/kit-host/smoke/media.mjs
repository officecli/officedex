import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { KitClient } from "../src/client.mjs";

if (process.argv.length !== 3) throw new Error("usage: node smoke/media.mjs <offline-kit-runtime>");
const binary = await realpath(process.argv[2]);
const digest = createHash("sha256");
for await (const chunk of createReadStream(binary)) digest.update(chunk);
const work = await mkdtemp(path.join(tmpdir(), "officedex-v2-kit-media-"));
const client = KitClient.launch(binary, work);
try {
  const { protocolVersion, kitVersion } = await client.ready;
  const { documentId } = await client.request("new", { suite: "document" });
  const expected = Buffer.alloc(5 * 1024 * 1024);
  for (let i = 0; i < expected.length; i++) expected[i] = i % 251;
  const { reference } = await client.store({ documentId, extension: "png", kind: "image" }, expected);
  const read = { documentId, reference, purpose: "download" };
  const full = await client.request("open-media-read", read);
  assert.deepEqual(full.bytes, expected);
  const range = await client.request("open-media-read", { ...read, range: "bytes=130000-132999" });
  assert.equal(range.totalLength, expected.length);
  assert.equal(range.offset, 130000);
  assert.deepEqual(range.bytes, expected.subarray(130000, 133000));
  console.log(JSON.stringify({
    platform: process.platform, arch: process.arch, sha256: digest.digest("hex"),
    protocolVersion, kitVersion: kitVersion ?? null, fullBytes: full.length, rangeBytes: range.length,
  }));
} finally {
  client.close();
  await rm(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
