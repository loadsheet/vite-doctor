import { randomUUID } from "node:crypto";
import {
  closeSync,
  lstatSync,
  openSync,
  readdirSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { resolve } from "pathe";
import { errorCode } from "./utils.js";

// Where the Doctor cache may live, and the claim a process holds while it writes the store.

const STORE_LOCK_PREFIX = ".store-lock-";

// Claims written where /proc/self/ns/pid is missing (macOS, Windows) carry no PID namespace,
// so Doctor cannot tell a live writer from an exited one and never reclaims them.
export class UnrecognizedStoreLockError extends Error {
  constructor() {
    super(
      "Doctor cache persistence is blocked by a store lock whose owner Doctor cannot check; stop all Doctor processes sharing this cache, then run `vite-doctor cache clean` with the same cache configuration to rebuild it.",
    );
  }
}

export function acquireStoreLock(root: string, dir: string): { fd: number; path: string } {
  const namespace = pidNamespaceIdentity();
  const name = `${STORE_LOCK_PREFIX}${process.pid}-${namespace ?? "unknown"}-${randomUUID()}`;
  const path = resolve(dir, name);
  assertCachePath(root, path);
  const lock = { fd: openSync(path, "wx", 0o600), path };
  try {
    writeFileSync(path, JSON.stringify({ pid: process.pid, namespace }), { flag: "w" });
    // Publish ownership atomically in the name, then check for other writers.
    // Unique claims let concurrent reclaimers remove only a dead owner's file.
    for (const entry of readdirSync(dir)) {
      if (entry === name || !entry.startsWith(STORE_LOCK_PREFIX)) continue;
      const claim = entry.slice(STORE_LOCK_PREFIX.length).split("-");
      const owner = Number(claim.at(0));
      const ownerNamespace = claim.at(1);
      if (
        !Number.isSafeInteger(owner) ||
        owner <= 0 ||
        namespace === undefined ||
        ownerNamespace === undefined ||
        !/^\d+$/.test(ownerNamespace) ||
        ownerNamespace !== namespace ||
        processIsAlive(owner)
      ) {
        if (
          !Number.isSafeInteger(owner) ||
          owner <= 0 ||
          ownerNamespace === undefined ||
          !/^\d+$/.test(ownerNamespace)
        ) {
          throw new UnrecognizedStoreLockError();
        }
        throw new Error("Doctor cache store has an active writer.");
      }
      try {
        unlinkSync(resolve(dir, entry));
      } catch (error) {
        if (errorCode(error) !== "ENOENT") throw error;
      }
    }
    return lock;
  } catch (error) {
    releaseStoreLock(lock);
    throw error;
  }
}

function pidNamespaceIdentity(): string | undefined {
  try {
    return String(statSync("/proc/self/ns/pid").ino);
  } catch {
    return undefined;
  }
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) !== "ESRCH";
  }
}

// Release is best-effort: a writer reclaims a claim left behind once its owner has exited.
export function releaseStoreLock(lock: { fd: number; path: string }): void {
  try {
    closeSync(lock.fd);
  } catch {
    // Already closed; still remove the claim below.
  }
  try {
    unlinkSync(lock.path);
  } catch {
    // Another writer already reclaimed it.
  }
}

export function assertCacheDirectory(root: string, dir: string): void {
  const relativeDir = relative(root, dir);
  if (
    !relativeDir ||
    isAbsolute(relativeDir) ||
    relativeDir === ".." ||
    relativeDir.startsWith(`..${sep}`)
  ) {
    throw new Error("Doctor cache directory must be inside the project root.");
  }
}

function assertCacheInside(root: string, path: string): void {
  const relativePath = relative(root, path);
  if (isAbsolute(relativePath) || relativePath === ".." || relativePath.startsWith(`..${sep}`)) {
    throw new Error("Doctor cache directory must be inside the project root.");
  }
}

export function assertCachePath(root: string, path: string): void {
  assertCacheDirectory(root, path);
  const canonicalRoot = realpathSync(root);
  let current = path;
  for (;;) {
    const stats = lstatSync(current, { throwIfNoEntry: false });
    if (stats) {
      let canonical: string;
      try {
        canonical = realpathSync(current);
      } catch {
        throw new Error("Doctor cache directory must be inside the project root.");
      }
      assertCacheInside(canonicalRoot, canonical);
      return;
    }
    const parent = resolve(current, "..");
    if (parent === current) return;
    current = parent;
  }
}
