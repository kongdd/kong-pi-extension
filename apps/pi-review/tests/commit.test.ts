import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commitSnapshot, snapshotCommit } from "../src/commit.js";

function repository(run: (cwd: string, git: (...args: string[]) => string) => void) {
  const cwd = mkdtempSync(join(tmpdir(), "review-commit-test-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
  try {
    git("init", "-q");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    writeFileSync(join(cwd, "file"), "original");
    git("add", "file");
    git("commit", "-qm", "initial");
    writeFileSync(join(cwd, "file"), "staged");
    git("add", "file");
    run(cwd, git);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}

test("commits exactly the staged tree without changing the index", () => repository((cwd, git) => {
  const snapshot = snapshotCommit(cwd, ["file"]);
  const index = readFileSync(join(cwd, ".git/index"));
  const commit = commitSnapshot(snapshot, "reviewed change");
  expect(git("rev-parse", "HEAD")).toBe(commit);
  expect(git("rev-parse", "HEAD^{tree}")).toBe(snapshot.tree);
  expect(git("show", "HEAD:file")).toBe("staged");
  expect(git("status", "--porcelain")).toBe("");
  expect(readFileSync(join(cwd, ".git/index"))).toEqual(index);
}));

test("requires exact staged files and a clean worktree", () => repository((cwd, git) => {
  for (const paths of [[], ["."], [":(glob)*"], ["missing"], ["file", "file"]]) {
    expect(() => snapshotCommit(cwd, paths)).toThrow();
  }
  mkdirSync(join(cwd, "dir"));
  expect(() => snapshotCommit(join(cwd, "dir"), ["file"])).toThrow();
  writeFileSync(join(cwd, "dir", "nested"), "staged");
  git("add", "dir/nested");
  expect(() => snapshotCommit(cwd, ["file", "dir"])).toThrow();
  git("reset", "-q", "--", "dir/nested");
  rmSync(join(cwd, "dir"), { recursive: true });
  writeFileSync(join(cwd, "other"), "untracked");
  expect(() => snapshotCommit(cwd, ["file"])).toThrow();
  git("add", "other");
  expect(() => snapshotCommit(cwd, ["file"])).toThrow();
  writeFileSync(join(cwd, "file"), "unstaged");
  expect(() => snapshotCommit(cwd, ["file", "other"])).toThrow();
}));

test("rejects omitted staged gitlinks despite diff.ignoreSubmodules=all", () => repository((cwd, git) => {
  git("update-index", "--add", "--cacheinfo", `160000,${git("rev-parse", "HEAD")},submodule`);
  mkdirSync(join(cwd, "submodule"));
  git("config", "diff.ignoreSubmodules", "all");
  expect(git("diff", "--cached", "--name-only")).toBe("file");
  expect(() => snapshotCommit(cwd, ["file"])).toThrow("Staged files must exactly match requested files");
}));

test("rejects hidden worktree changes on flagged tracked files", () => {
  for (const flag of ["--assume-unchanged", "--skip-worktree"]) repository((cwd, git) => {
    git("update-index", flag, "file");
    writeFileSync(join(cwd, "file"), "hidden change");
    expect(git("status", "--porcelain")).toBe("M  file");
    expect(() => snapshotCommit(cwd, ["file"])).toThrow("Assume-unchanged and skip-worktree");
  });
});

test("ignores inherited Git environment and disables hooks and signing", () => repository((cwd, git) => {
  const marker = join(cwd, ".git", "executed");
  const hook = join(cwd, ".git", "hooks", "reference-transaction");
  writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
  chmodSync(hook, 0o755);
  git("config", "commit.gpgSign", "true");
  git("config", "core.fsmonitor", hook);
  const saved = { ...process.env };
  try {
    process.env.GIT_DIR = "/nonexistent";
    process.env.GIT_INDEX_FILE = "/nonexistent/index";
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = "core.hooksPath";
    process.env.GIT_CONFIG_VALUE_0 = "/nonexistent";
    process.env.GIT_AUTHOR_NAME = "Injected";
    const snapshot = snapshotCommit(cwd, ["file"]);
    const commit = commitSnapshot(snapshot, "message");
    expect(commit).toMatch(/^[0-9a-f]+$/);
    expect(existsSync(marker)).toBe(false);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
  expect(git("show", "-s", "--format=%an")).toBe("Test");
}));

test("rejects operations in progress both before snapshot and commit", () => repository((cwd, git) => {
  const snapshot = snapshotCommit(cwd, ["file"]);
  for (const name of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD", "rebase-merge", "rebase-apply", "sequencer", "BISECT_LOG"]) {
    const marker = join(cwd, ".git", name);
    writeFileSync(marker, "in progress");
    try {
      expect(() => snapshotCommit(cwd, ["file"])).toThrow("Repository operation in progress");
      expect(() => commitSnapshot(snapshot, "message")).toThrow("Repository operation in progress");
      expect(git("rev-parse", "HEAD")).toBe(snapshot.head);
    } finally { rmSync(marker); }
  }
}));

test("rejects operations in a linked worktree with a multiline Git directory", () => repository((cwd, git) => {
  const main = join(cwd, "main\nrepo");
  const linked = join(cwd, "linked");
  git("clone", "-q", "--bare", ".", main);
  git("--git-dir", main, "worktree", "add", "-qb", "linked", linked);
  const linkedGit = (...args: string[]) => git("-C", linked, ...args);
  writeFileSync(join(linked, "file"), "staged");
  linkedGit("add", "file");
  const snapshot = snapshotCommit(linked, ["file"]);
  writeFileSync(linkedGit("rev-parse", "--git-path", "MERGE_HEAD"), snapshot.head + "\n");
  expect(() => snapshotCommit(linked, ["file"])).toThrow("Repository operation in progress");
  expect(() => commitSnapshot(snapshot, "message")).toThrow("Repository operation in progress");
  expect(linkedGit("rev-parse", "HEAD")).toBe(snapshot.head);
}));

test("rejects blank messages and non-branch HEAD", () => repository((cwd, git) => {
  const snapshot = snapshotCommit(cwd, ["file"]);
  for (const message of ["", " \n\t"]) expect(() => commitSnapshot(snapshot, message)).toThrow();
  expect(git("rev-parse", "HEAD")).toBe(snapshot.head);
  git("symbolic-ref", "HEAD", "refs/tags/not-a-branch");
  expect(() => snapshotCommit(cwd, ["file"])).toThrow();
}));

test("rejects index, worktree and HEAD drift", () => {
  for (const drift of ["index", "worktree", "untracked", "head"]) repository((cwd, git) => {
    const snapshot = snapshotCommit(cwd, ["file"]);
    if (drift === "index") { writeFileSync(join(cwd, "file"), "new"); git("add", "file"); }
    if (drift === "worktree") writeFileSync(join(cwd, "file"), "new");
    if (drift === "untracked") writeFileSync(join(cwd, "other"), "new");
    if (drift === "head") git("checkout", "-qb", "other");
    const head = git("rev-parse", "HEAD");
    const index = readFileSync(join(cwd, ".git/index"));
    expect(() => commitSnapshot(snapshot, "message")).toThrow();
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(readFileSync(join(cwd, ".git/index"))).toEqual(index);
  });
});
