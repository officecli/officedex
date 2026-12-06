import { sha256 } from "./release-font-inventory.mjs";

// Only normalize signing metadata on formats we can validate. The digest
// still covers load commands, code, resources and all non-signature data.
export function artifactDigest(bytes, file) {
  const invalid = () => { throw new Error(`Invalid native signature layout: ${file}`); };
  if (bytes.length < 64) return sha256(bytes);
  if (bytes.readUInt32LE(0) === 0xfeedfacf) {
    const end = 32 + bytes.readUInt32LE(20);
    if (end > bytes.length) invalid();
    let signature;
    let linkedit;
    let pos = 32;
    for (let i = 0; i < bytes.readUInt32LE(16); i++) {
      if (pos + 8 > end) invalid();
      const cmd = bytes.readUInt32LE(pos);
      const size = bytes.readUInt32LE(pos + 4);
      if (size < 8 || size % 8 || pos + size > end) invalid();
      if (cmd === 0x1d) {
        if (size !== 16 || signature) invalid();
        signature = { pos, off: bytes.readUInt32LE(pos + 8), size: bytes.readUInt32LE(pos + 12) };
      } else if (cmd === 0x19 && size >= 72 && bytes.toString("ascii", pos + 8, pos + 18) === "__LINKEDIT") {
        if (linkedit) invalid();
        linkedit = pos;
      }
      pos += size;
    }
    if (pos !== end) invalid();
    if (linkedit) {
      const off = signature?.off ?? bytes.length;
      if (signature && (signature.pos + 16 !== end || off < end || signature.size < 12 ||
          off + signature.size !== bytes.length || bytes.readUInt32BE(off) !== 0xfade0cc0)) invalid();
      const fileoff = bytes.readBigUInt64LE(linkedit + 40);
      if (fileoff < BigInt(end) || fileoff > BigInt(off) ||
          fileoff + bytes.readBigUInt64LE(linkedit + 48) !== BigInt(bytes.length)) invalid();
      // Adding an LC_CODE_SIGNATURE to an unsigned image uses zero header
      // padding and may align the end of __LINKEDIT before appending it.
      let contentEnd = off;
      while (contentEnd > Number(fileoff) && bytes[contentEnd - 1] === 0) contentEnd--;
      const code = Buffer.from(bytes.subarray(0, contentEnd));
      if (signature) {
        code.fill(0, signature.pos, signature.pos + 16);
        code.writeUInt32LE(bytes.readUInt32LE(16) - 1, 16);
        code.writeUInt32LE(bytes.readUInt32LE(20) - 16, 20);
      }
      code.fill(0, linkedit + 32, linkedit + 40);
      code.writeBigUInt64LE(BigInt(contentEnd) - fileoff, linkedit + 48);
      return sha256(code);
    }
    if (signature) invalid();
  }
  if (bytes.readUInt16LE(0) === 0x5a4d) {
    const pe = bytes.readUInt32LE(60);
    if (pe < 64 || pe + 26 > bytes.length || bytes.readUInt32LE(pe) !== 0x4550) invalid();
    const optional = pe + 24;
    const magic = bytes.readUInt16LE(optional);
    if (magic !== 0x20b && magic !== 0x10b) invalid();
    const directories = optional + (magic === 0x20b ? 112 : 96);
    const certificate = directories + 32;
    if (certificate + 8 > bytes.length || certificate + 8 > optional + bytes.readUInt16LE(pe + 20) ||
        bytes.readUInt32LE(directories - 4) < 5) invalid();
    const off = bytes.readUInt32LE(certificate);
    const size = bytes.readUInt32LE(certificate + 4);
    const sections = pe + 24 + bytes.readUInt16LE(pe + 20);
    const count = bytes.readUInt16LE(pe + 6);
    const sectionEnd = sections + count * 40;
    if (!count || sectionEnd > bytes.length) invalid();
    let protectedEnd = sectionEnd;
    for (let section = sections; section < sectionEnd; section += 40) {
      const length = bytes.readUInt32LE(section + 16);
      const start = bytes.readUInt32LE(section + 20);
      if (length && (!start || start + length > bytes.length)) invalid();
      protectedEnd = Math.max(protectedEnd, start + length);
    }
    if (off && (off % 8 || off < certificate + 8 || size < 8 || off + size !== bytes.length)) invalid();
    if (!off && size) invalid();
    if (off) {
      if (off < protectedEnd) invalid();
      let at = off;
      while (at < bytes.length) {
        if (at + 8 > bytes.length) invalid();
        const length = bytes.readUInt32LE(at);
        if (length < 8 || bytes.readUInt16LE(at + 6) !== 2) invalid();
        at += Math.ceil(length / 8) * 8;
      }
      if (at !== bytes.length) invalid();
    }
    const length = off || bytes.length;
    const code = Buffer.alloc(Math.ceil(length / 8) * 8);
    bytes.copy(code, 0, 0, length);
    code.fill(0, optional + 64, optional + 68);
    code.fill(0, certificate, certificate + 8);
    return sha256(code);
  }
  return sha256(bytes);
}
