import { open } from "node:fs/promises";

const cpuNames = new Map([[0x01000007, "x64"], [0x0100000c, "arm64"]]);

export function machoArchitectures(bytes) {
  if (bytes.length < 8) return [];
  const magic = bytes.readUInt32BE(0);
  if (magic === 0xfeedfacf) return [cpuNames.get(bytes.readUInt32BE(4))];
  if (magic === 0xcffaedfe) return [cpuNames.get(bytes.readUInt32LE(4))];
  if (magic !== 0xcafebabe && magic !== 0xcafebabf) return [];
  const stride = magic === 0xcafebabe ? 20 : 32;
  const count = bytes.readUInt32BE(4);
  if (count === 0 || bytes.length < 8 + count * stride) return [];
  return Array.from({ length: count }, (_, index) => cpuNames.get(bytes.readUInt32BE(8 + index * stride)));
}

export async function assertMacBinary(file, arch) {
  const handle = await open(file, "r");
  try {
    const bytes = Buffer.alloc(1024);
    const { bytesRead } = await handle.read(bytes);
    if (!machoArchitectures(bytes.subarray(0, bytesRead)).includes(arch)) {
      throw new Error(`Expected a Mach-O binary for ${arch}: ${file}`);
    }
  } finally {
    await handle.close();
  }
}
