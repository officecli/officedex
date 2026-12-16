import { checkSessionId } from "./session-store.ts";
import type { SessionDisk, SessionFile } from "./session-store.ts";

interface DiskFs {
  mkdirSync(path: string, options: { recursive: true; mode: number }): unknown;
  realpathSync(path: string): string;
  lstatSync(path: string, options: { throwIfNoEntry: false }): { isFile(): boolean; isDirectory(): boolean } | undefined;
  openSync(path: string, flags: string, mode: number): number;
  closeSync(fd: number): void;
  readFileSync(fd: number): Uint8Array;
  writeSync(fd: number, data: Uint8Array, offset: number, length: number): number;
  ftruncateSync(fd: number, size: number): void;
  fsyncSync(fd: number): void;
}
interface LockDatabase { exec(sql: string): void; close(): void }

/** The Host supplies its filesystem and the Node 24 built-in SQLite constructor. */
export function createSessionDisk(
  sessionsDirectory: string, fs: DiskFs, Database: new (path: string) => LockDatabase,
): SessionDisk {
  fs.mkdirSync(sessionsDirectory, { recursive: true, mode: 0o700 });
  const root = fs.realpathSync(sessionsDirectory);
  return {
    withLock<T>(id: string, action: (file: SessionFile) => T): T {
      checkSessionId(id);
      const dir = `${root}/${id}`;
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Error("Invalid session directory");
      const lock = `${dir}/session.lock.sqlite`;
      const log = `${dir}/session.v1.jsonl`;
      for (const file of [lock, log]) {
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if (stat && !stat.isFile()) throw new Error("Invalid session file");
      }
      // An OS-backed reservation is released even if the writer crashes. The
      // empty lock database carries no session data and is never unlinked.
      const db = new Database(lock);
      try {
        db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
        const fd = fs.openSync(log, "a+", 0o600);
        try {
          return action({
            read: () => fs.readFileSync(fd),
            truncate(length) {
              // Windows append handles lack FILE_WRITE_DATA. Repair under the
              // same session lock, keeping normal writes append-only.
              const repair = fs.openSync(log, "r+", 0o600);
              try { fs.ftruncateSync(repair, length); }
              finally { fs.closeSync(repair); }
            },
            append(bytes) {
              for (let offset = 0; offset < bytes.length;) {
                const count = fs.writeSync(fd, bytes, offset, bytes.length - offset);
                if (count === 0) throw new Error("Incomplete session write");
                offset += count;
              }
            },
            sync: () => fs.fsyncSync(fd),
          });
        } finally {
          fs.closeSync(fd);
        }
      } finally {
        db.close();
      }
    },
  };
}
