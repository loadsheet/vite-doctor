import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "pathe";
import { expect, test } from "vite-plus/test";
import { writeFileAtomic } from "../../src/core/internal/atomic-write.ts";

function withDirectory(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "doctor-atomic-write-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("replaces the file and returns the stats of what it wrote", () => {
  withDirectory((dir) => {
    const file = join(dir, "state.json");
    writeFileSync(file, "old");
    const written = writeFileAtomic(file, "new");
    expect(readFileSync(file, "utf8")).toBe("new");
    expect(written?.ino).toBe(statSync(file).ino);
    expect(readdirSync(dir)).toEqual(["state.json"]);
  });
});

test.skipIf(process.platform === "win32")("sets the mode exactly, past the umask", () => {
  withDirectory((dir) => {
    const file = join(dir, "state.json");
    const umask = process.umask(0o077);
    try {
      writeFileAtomic(file, "new", { mode: 0o640 });
    } finally {
      process.umask(umask);
    }
    expect(statSync(file).mode & 0o777).toBe(0o640);
  });
});

test.skipIf(process.platform === "win32")(
  "replaces a read-only file and preserves its mode",
  () => {
    withDirectory((dir) => {
      const file = join(dir, "state.json");
      writeFileSync(file, "old", { mode: 0o444 });
      writeFileAtomic(file, "new", { mode: 0o444 });
      expect(readFileSync(file, "utf8")).toBe("new");
      expect(statSync(file).mode & 0o777).toBe(0o444);
      expect(readdirSync(dir)).toEqual(["state.json"]);
    });
  },
);

test("leaves the file untouched when shouldReplace declines", () => {
  withDirectory((dir) => {
    const file = join(dir, "state.json");
    writeFileSync(file, "old");
    expect(writeFileAtomic(file, "new", { shouldReplace: () => false })).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe("old");
    expect(readdirSync(dir)).toEqual(["state.json"]);
  });
});

test("removes the temporary file when the rename fails", () => {
  withDirectory((dir) => {
    const file = join(dir, "state.json");
    writeFileSync(file, "old");
    const renameSync = () => {
      throw new Error("injected rename failure");
    };
    expect(() => writeFileAtomic(file, "new", { fs: { renameSync } })).toThrow(
      "injected rename failure",
    );
    expect(readFileSync(file, "utf8")).toBe("old");
    expect(readdirSync(dir)).toEqual(["state.json"]);
  });
});
