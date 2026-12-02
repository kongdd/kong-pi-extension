import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repositorySnapshot } from "../src/snapshot.js";

test("ignores excluded files but tracks changes to tracked and untracked files", () => {
  const cwd = mkdtempSync(join(tmpdir(), "review-snapshot-test-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });
  const write = (path: string, content: string) => writeFileSync(join(cwd, path), content);
  try {
    git("init", "-q");
    write(".gitignore", "ignored*\n");
    write("ignored-tracked", "original");
    git("add", ".gitignore");
    git("add", "-f", "ignored-tracked");
    write("untracked", "original");
    const original = repositorySnapshot(cwd);

    write("ignored-file", "original");
    expect(repositorySnapshot(cwd)).toBe(original);
    write("ignored-file", "changed");
    expect(repositorySnapshot(cwd)).toBe(original);

    write("ignored-tracked", "changed");
    expect(repositorySnapshot(cwd)).not.toBe(original);
    write("ignored-tracked", "original");
    write("untracked", "changed");
    expect(repositorySnapshot(cwd)).not.toBe(original);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
