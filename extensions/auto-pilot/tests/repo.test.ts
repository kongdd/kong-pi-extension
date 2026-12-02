import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commitSnapshot, inspect, prepareCommit } from "../repo.js";

function repository(run: (cwd: string, git: (...args: string[]) => string) => void) {
  const cwd = mkdtempSync(join(tmpdir(), "auto-pilot-repo-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
  try {
    git("init", "-q");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    writeFileSync(join(cwd, "file"), "original\n");
    git("add", "file");
    git("commit", "-qm", "initial");
    run(cwd, git);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}

test("inspection tracks content, branch and status and requires a root", () => repository((cwd, git) => {
  const initial = inspect(cwd);
  expect(initial.dirty).toBe(false);
  expect(initial.head).toBe(git("rev-parse", "HEAD"));
  writeFileSync(join(cwd, "file"), "changed\n");
  const changed = inspect(cwd);
  expect(changed.dirty).toBe(true);
  expect(changed.version).not.toBe(initial.version);
  writeFileSync(join(cwd, "file"), "another\n");
  expect(inspect(cwd).version).not.toBe(changed.version);
  mkdirSync(join(cwd, "dir"));
  expect(() => inspect(join(cwd, "dir"))).toThrow();
  git("checkout", "-qb", "other");
  expect(inspect(cwd).version).not.toBe(changed.version);
  git("checkout", "--detach", "-q");
  expect(() => inspect(cwd)).toThrow();
}));

test("preview commits exactly the staged content and rejects stale snapshots", () => repository((cwd, git) => {
  writeFileSync(join(cwd, "file"), "staged\n");
  git("add", "file");
  const { snapshot, diff } = prepareCommit(cwd);
  expect(diff).toContain("-original\n+staged\n");
  expect(Object.isFrozen(snapshot)).toBe(true);
  expect(Object.isFrozen(snapshot.paths)).toBe(true);
  const commit = commitSnapshot(snapshot, "confirmed");
  expect(git("rev-parse", "HEAD")).toBe(commit);
  expect(git("show", "HEAD:file")).toBe("staged");
  writeFileSync(join(cwd, "file"), "next\n");
  git("add", "file");
  const stale = prepareCommit(cwd);
  writeFileSync(join(cwd, "file"), "changed again\n");
  git("add", "file");
  expect(() => commitSnapshot(stale.snapshot, "stale")).toThrow();
  expect(git("rev-parse", "HEAD")).toBe(commit);
}));

test("rejects unsafe environment, unstaged files and oversized previews", () => repository((cwd, git) => {
  process.env.GIT_INDEX_FILE = "/nonexistent";
  try {
    expect(() => inspect(cwd)).toThrow("Git environment");
    expect(() => prepareCommit(cwd)).toThrow("Git environment");
  } finally { delete process.env.GIT_INDEX_FILE; }
  writeFileSync(join(cwd, "file"), "staged\n");
  git("add", "file");
  writeFileSync(join(cwd, "file"), "unstaged\n");
  expect(() => prepareCommit(cwd)).toThrow();
  writeFileSync(join(cwd, "file"), "x".repeat(3 * 1024 * 1024));
  git("add", "file");
  expect(() => prepareCommit(cwd)).toThrow();
}));

test("preview ignores external diff and text conversion", () => repository((cwd, git) => {
  git("config", "diff.custom.textconv", "false");
  git("config", "diff.external", "false");
  writeFileSync(join(cwd, ".gitattributes"), "file diff=custom\n");
  writeFileSync(join(cwd, "file"), "staged\n");
  git("add", ".gitattributes", "file");
  expect(prepareCommit(cwd).diff).toContain("-original\n+staged\n");
}));
