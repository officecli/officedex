export const JSON_LIMIT = 64 * 1024 * 1024;
export const STREAM_LIMIT = 256 * 1024 * 1024;

export function jsonFrame(value) {
  const text = JSON.stringify(value);
  const size = Buffer.byteLength(text);
  if (size > JSON_LIMIT) throw new Error("JSON frame too large");
  const frame = Buffer.allocUnsafe(4 + size);
  frame.writeUInt32BE(size);
  frame.write(text, 4);
  return frame;
}

export function streamHeader(id, size) {
  if (size > STREAM_LIMIT) throw new Error("binary frame too large");
  const header = Buffer.alloc(16);
  header.writeBigUInt64BE(id);
  header.writeBigUInt64BE(BigInt(size), 8);
  return header;
}

// Fill each frame in place. A fragmented large payload should only be copied once.
export function decoder(binary, receive) {
  const header = Buffer.alloc(binary ? 16 : 4);
  let used = 0;
  let payload;
  return (chunk) => {
    let offset = 0;
    while (offset < chunk.length) {
      const target = payload ?? header;
      const count = Math.min(target.length - used, chunk.length - offset);
      chunk.copy(target, used, offset, offset + count);
      used += count;
      offset += count;
      if (used !== target.length) continue;
      used = 0;
      if (!payload) {
        const length = binary ? header.readBigUInt64BE(8) : header.readUInt32BE();
        if (length > (binary ? STREAM_LIMIT : JSON_LIMIT)) throw new Error("frame too large");
        payload = Buffer.allocUnsafe(Number(length));
        if (payload.length) continue;
      }
      const completed = payload;
      payload = undefined;
      if (binary) receive(header.readBigUInt64BE(), completed);
      else receive(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(completed)));
    }
  };
}
