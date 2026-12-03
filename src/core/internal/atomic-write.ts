import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fstatSync,
  fsyncSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
  type Stats,
} from "node:fs";

export interface AtomicWriteOptions {
  /** Permission bits of the new file, set with chmod so the umask cannot narrow them. */
  mode?: number;
  /** Runs once the new contents are on disk; returning false leaves `path` untouched. */
  shouldReplace?: () => boolean;
  /** Replaces the write or rename step, so tests can make either fail. */
  fs?: { writeFileSync?: typeof writeFileSync; renameSync?: typeof renameSync };
}

/**
 * Replaces `path` with `data` so a reader sees the old file or the new one, never part of either.
 * The data goes to a new sibling file (exclusive create, unique name), is flushed to disk, and
 * is renamed over `path`. The sibling is removed whenever the rename does not happen.
 * Returns the stats of the file written, or `undefined` when `shouldReplace` declined.
 */
export function writeFileAtomic(
  path: string,
  data: string,
  options: AtomicWriteOptions = {},
): Stats | undefined {
  const temporary = `${path}.vite-doctor-${process.pid}-${randomUUID()}.tmp`;
  const { mode, shouldReplace } = options;
  let fd: number | undefined;
  let renamed = false;
  try {
    (options.fs?.writeFileSync ?? writeFileSync)(temporary, data, { flag: "wx", mode });
    if (mode !== undefined) chmodSync(temporary, mode);
    fd = openSync(temporary, "r+");
    fsyncSync(fd);
    if (shouldReplace && !shouldReplace()) return undefined;
    (options.fs?.renameSync ?? renameSync)(temporary, path);
    renamed = true;
    return fstatSync(fd);
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (!renamed) rmSync(temporary, { force: true });
  }
}
