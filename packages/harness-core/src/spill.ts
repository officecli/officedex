import type { SessionPayloads } from "../../contracts/src/session-events";

export const SPILL_THRESHOLD_BYTES = 32 * 1024;
const PREVIEW_BYTES = 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

interface SpillEntry {
  isDirectory(): boolean;
  isFile(): boolean;
}

export interface SpillFs {
  constants: { O_DIRECTORY?: number };
  lstat(path: string): Promise<SpillEntry>;
  mkdir(path: string, options: { recursive: true; mode: number }): Promise<unknown>;
  mkdtemp(prefix: string): Promise<string>;
  writeFile(path: string, data: Uint8Array, options: { flag: "wx"; mode: number; flush: true }): Promise<void>;
  link(existingPath: string, newPath: string): Promise<void>;
  open(path: string, flags: number | "r+"): Promise<{ sync(): Promise<void>; close(): Promise<void> }>;
  unlink(path: string): Promise<void>;
  rm(path: string, options: { recursive: true; force: true }): Promise<void>;
  readFile(path: string): Promise<Uint8Array>;
}

export type SpillResult = Pick<SessionPayloads["tool.result"], "text" | "spill">;

export interface SpillStore {
  /** Prepare the text and optional reference for a tool.result event. */
  prepare(callId: string, text: string): Promise<SpillResult>;
  /** Load the original UTF-8 text using the event's callId and spill fields. */
  read(callId: string, spill: string): Promise<string>;
}

export function isSafeSpillCallId(id: string): boolean {
  return typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id) &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(id);
}

function spillReference(callId: string): string {
  if (!isSafeSpillCallId(callId)) throw new Error("Invalid spill call id");
  return `spill/${callId}.txt`;
}

function summarize(bytes: Uint8Array): string {
  let end = PREVIEW_BYTES;
  // End the preview before any UTF-8 sequence split by the byte limit.
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return `${decoder.decode(bytes.subarray(0, end))}\n[Tool result spilled: ${bytes.length} UTF-8 bytes]`;
}

/** The Host supplies an existing, private session directory and filesystem. */
export function createSpillStore(sessionDir: string, fs: SpillFs): SpillStore {
  const root = sessionDir.replace(/[/\\]+$/, "");
  if (!root) throw new Error("Invalid spill session directory");
  const directory = `${root}/spill`;

  async function checkDirectory(path: string): Promise<void> {
    if (!(await fs.lstat(path)).isDirectory()) throw new Error("Invalid spill directory");
  }

  async function syncDirectory(path: string): Promise<void> {
    // On Windows O_DIRECTORY is absent and FlushFileBuffers requires write access.
    const handle = await fs.open(path, fs.constants.O_DIRECTORY || "r+");
    try {
      await handle.sync();
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
    await handle.close();
  }

  return {
    async prepare(callId, text) {
      const bytes = encoder.encode(text);
      if (bytes.length <= SPILL_THRESHOLD_BYTES) return { text };

      const spill = spillReference(callId);
      await checkDirectory(root);
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      await checkDirectory(directory);

      const temporary = await fs.mkdtemp(`${directory}/.tmp-`);
      const published = `${root}/${spill}`;
      try {
        const file = `${temporary}/result`;
        await fs.writeFile(file, bytes, { flag: "wx", mode: 0o600, flush: true });
        // Publish the complete file atomically without replacing a prior result.
        await fs.link(file, published);
      } finally {
        // Cleanup must not mask the write error or invalidate a published result.
        await fs.rm(temporary, { recursive: true, force: true }).catch(() => {});
      }
      try {
        await syncDirectory(directory);
        // Another writer may have created spill/ without syncing its parent yet.
        await syncDirectory(root);
      } catch (error) {
        // The caller has not received a reference and can retry if cleanup succeeds.
        await fs.unlink(published).catch(() => {});
        throw error;
      }
      return { text: summarize(bytes), spill };
    },

    async read(callId, spill) {
      if (spill !== spillReference(callId)) throw new Error("Invalid spill reference");
      await checkDirectory(root);
      await checkDirectory(directory);
      const file = `${root}/${spill}`;
      if (!(await fs.lstat(file)).isFile()) throw new Error("Invalid spill file");
      return decoder.decode(await fs.readFile(file));
    },
  };
}
