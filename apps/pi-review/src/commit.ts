import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, openSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { isAbsolute, normalize, resolve } from "node:path";
import { promisify } from "node:util";
import { addFileSnapshot } from "./snapshot.js";

export type CommitSnapshot = Readonly<{
  cwd: string;
  paths: readonly string[];
  head: string;
  ref: string;
  tree: string;
  indexHash: string;
  statusHash: string;
  outsideHash?: string;
}>;

const gitEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));

function git(cwd: string, args: string[], input?: string): Buffer {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "commit.gpgSign=false", "-c", "gc.auto=0", ...args], {
    cwd, input, env: { ...gitEnv(), GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1" }, stdio: ["pipe", "pipe", "pipe"],
  });
}

function text(cwd: string, ...args: string[]): string {
  return git(cwd, args).toString().trim();
}

function hash(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function indexPath(cwd: string): string {
  return resolve(cwd, text(cwd, "rev-parse", "--git-path", "index"));
}

function status(cwd: string): Buffer {
  return git(cwd, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules=none"]);
}

function statusEntries(cwd: string): string[] {
  return status(cwd).toString().split("\0").filter(Boolean);
}

function outsideSnapshot(cwd: string, paths: ReadonlySet<string>, entries: string[]): string {
  const hash = createHash("sha256");
  const add = (data: Buffer | string) => { hash.update(`${Buffer.byteLength(data)}:`).update(data); };
  for (const entry of entries) {
    const path = entry.slice(3);
    if (paths.has(path)) continue;
    add(entry);
    addFileSnapshot(add, resolve(cwd, path));
  }
  return hash.digest("hex");
}

const operationMarkers = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD", "rebase-merge", "rebase-apply", "sequencer", "BISECT_LOG"];

function state(cwd: string) {
  // Resolve all markers in one call, retaining Git's linked-worktree path handling.
  const paths = text(cwd, "rev-parse", ...operationMarkers.flatMap(name => ["--git-path", name])).split("\n");
  // A Git directory path can itself contain a newline.
  const markers = paths.length === operationMarkers.length ? paths : operationMarkers.map(name => text(cwd, "rev-parse", "--git-path", name));
  if (markers.some(path => existsSync(resolve(cwd, path)))) throw new Error("Repository operation in progress");
  const ref = text(cwd, "symbolic-ref", "-q", "HEAD");
  if (!ref.startsWith("refs/heads/")) throw new Error("HEAD must point to a branch");
  git(cwd, ["check-ref-format", ref]);
  return {
    head: text(cwd, "rev-parse", "--verify", "HEAD"),
    ref,
    indexHash: hash(readFileSync(indexPath(cwd))),
    statusHash: hash(status(cwd)),
  };
}

export function stagedPaths(cwd: string): string[] {
  return git(cwd, ["diff", "--cached", "--ignore-submodules=none", "--name-only", "-z", "--no-renames", "--diff-filter=ACDMRTUXB"])
    .toString().split("\0").filter(Boolean).sort();
}

function assertSupportedPaths(cwd: string, paths: readonly string[]) {
  const flagged = git(cwd, ["ls-files", "-v", "-z"]).toString().split("\0").filter(Boolean);
  if (flagged.some(entry => entry[0] === "S" || /^[a-z]$/.test(entry[0]))) {
    throw new Error("Assume-unchanged and skip-worktree files are not supported");
  }
  const submodules = new Set(git(cwd, ["ls-files", "--stage", "-z"]).toString().split("\0")
    .filter(entry => entry.startsWith("160000 ")).map(entry => entry.slice(entry.indexOf("\t") + 1)));
  if (paths.some(path => path.endsWith("/") || submodules.has(path))) {
    throw new Error("Directories and submodules are not file paths");
  }
}

function addPaths(cwd: string, paths: readonly string[]) {
  // A path that used to be a file can now be a directory; git add would recurse into it.
  if (paths.some(path => lstatSync(resolve(cwd, path), { throwIfNoEntry: false })?.isDirectory())) {
    throw new Error("Directories are not file paths");
  }
  git(cwd, ["--literal-pathspecs", "add", "-A", "--", ...paths]);
}

function assertExactPaths(paths: readonly string[]) {
  if (!paths.length || paths.some(p => !p || isAbsolute(p) || p.startsWith(":") || normalize(p) !== p || p === "." || p.startsWith("../"))) {
    throw new Error("Exact repository-relative file paths required");
  }
}

export function submissionCandidates(cwd: string) {
  const root = realpathSync(text(cwd, "rev-parse", "--show-toplevel"));
  const prefix = git(cwd, ["rev-parse", "--show-prefix"]).toString().replace(/\r?\n$/, "");
  const { head, ref } = state(root);
  const entries = statusEntries(root);
  const staged = stagedPaths(root);
  if (staged.some(path => !path.startsWith(prefix))) throw new Error("暂存区包含当前目录之外的文件；请调整暂存范围或切换目录");
  const candidates = entries.map(entry => ({ status: entry.slice(0, 2), path: entry.slice(3) }))
    .filter(({ path }) => path.startsWith(prefix));
  if (!candidates.length) throw new Error("当前目录没有可提交的改动");
  const index = hash(git(root, ["ls-files", "--stage", "-z"]));
  const version = JSON.stringify([head, ref, index, outsideSnapshot(root, new Set(), entries)]);
  return { root, candidates, staged, version };
}

export function prepareSubmission(cwd: string, paths: readonly string[], version: string): CommitSnapshot {
  const current = submissionCandidates(cwd);
  if (current.version !== version) throw new Error("Repository changed after /submit; run it again");
  assertExactPaths(paths);
  const selected = new Set(paths);
  const candidates = new Set(current.candidates.map(({ path }) => path));
  if (selected.size !== paths.length || paths.some(path => !candidates.has(path))) {
    throw new Error("只能选择当前目录下列出的改动文件，且不能重复");
  }
  const staged = new Set(current.staged);
  if (current.staged.some(path => !selected.has(path))) throw new Error("暂存区含有本主题之外的文件；已保留原暂存区");
  if (current.candidates.some(({ path, status }) => staged.has(path) && status[1] !== " ")) {
    throw new Error("本次提交的文件还有未暂存改动");
  }
  assertSupportedPaths(current.root, paths);
  const unstaged = paths.filter(path => !staged.has(path));
  if (unstaged.length) addPaths(current.root, unstaged);
  return snapshotCommit(current.root, paths, true);
}

export function snapshotCommit(cwd: string, paths: readonly string[], scoped = false): CommitSnapshot {
  cwd = realpathSync(cwd);
  if (cwd !== realpathSync(text(cwd, "rev-parse", "--show-toplevel"))) throw new Error("Repository root required");
  assertExactPaths(paths);
  state(cwd);
  const tree = text(cwd, "write-tree");
  const before = state(cwd);
  assertSupportedPaths(cwd, paths);
  const entries = statusEntries(cwd);
  const allowed = new Set(paths);
  if (entries.some(entry => entry[1] !== " " && (!scoped || allowed.has(entry.slice(3))))) {
    throw new Error(scoped ? "本次提交的文件还有未暂存改动" : "Worktree must be clean and contain no untracked files");
  }
  const staged = stagedPaths(cwd);
  const requested = [...paths].sort();
  const outsideHash = scoped ? outsideSnapshot(cwd, allowed, entries) : undefined;
  if (new Set(requested).size !== requested.length || staged.length !== requested.length || staged.some((p, i) => p !== requested[i])) {
    throw new Error("Staged files must exactly match requested files");
  }
  const verifiedTree = text(cwd, "write-tree");
  const after = state(cwd);
  if (tree !== verifiedTree || JSON.stringify(before) !== JSON.stringify(after)) throw new Error("Repository changed during snapshot");
  return { cwd, paths: requested, tree, ...after, outsideHash };
}

export function stageFix(snapshot: CommitSnapshot): CommitSnapshot {
  const { cwd, head, ref, indexHash, paths } = snapshot;
  const current = state(cwd);
  if (current.head !== head || current.ref !== ref || current.indexHash !== indexHash) {
    throw new Error("Fix changed HEAD or the index; nothing was submitted");
  }
  const allowed = new Set(paths);
  const entries = statusEntries(cwd);
  if (outsideSnapshot(cwd, allowed, entries) !== snapshot.outsideHash) {
    throw new Error("Fix touched files outside the staged scope; nothing was submitted");
  }
  const changed = entries.filter(entry => entry[1] !== " ").map(entry => entry.slice(3)).filter(path => allowed.has(path));
  if (changed.length) addPaths(cwd, changed);
  const staged = stagedPaths(cwd);
  if (!staged.length) throw new Error("No staged changes remain after the fix");
  if (staged.some(path => !allowed.has(path))) throw new Error("Staged scope changed during the fix");
  const next = snapshotCommit(cwd, staged, true);
  if (next.head !== head || next.ref !== ref) throw new Error("HEAD changed during the fix");
  if (next.outsideHash !== snapshot.outsideHash) throw new Error("Files outside the staged scope changed during the fix");
  return next;
}

export function pushRemote(cwd: string) {
  try {
    return text(cwd, "remote", "get-url", "--push", "--all", "origin");
  } catch {
    return undefined;
  }
}

export async function pushSubmission(snapshot: CommitSnapshot, sha: string, remote: string, signal?: AbortSignal) {
  const { cwd, ref } = snapshot;
  if (pushRemote(cwd) !== remote || text(cwd, "rev-parse", "--verify", ref) !== sha) {
    throw new Error("origin or the branch changed after commit");
  }
  await promisify(execFile)("git", ["push", "--no-follow-tags", "--recurse-submodules=no", "origin", `${sha}:${ref}`], {
    cwd, signal, timeout: 60_000, env: { ...gitEnv(), GIT_TERMINAL_PROMPT: "0" },
  });
}

export function commitSnapshot(snapshot: CommitSnapshot, message: string): string {
  if (!message.trim()) throw new Error("Commit message must not be blank");
  const lock = `${indexPath(snapshot.cwd)}.lock`;
  const fd = openSync(lock, "wx");
  try {
    const current = state(snapshot.cwd);
    if (current.head !== snapshot.head || current.ref !== snapshot.ref || current.indexHash !== snapshot.indexHash || current.statusHash !== snapshot.statusHash) {
      throw new Error("Repository changed since snapshot");
    }
    const commit = git(snapshot.cwd, ["commit-tree", snapshot.tree, "-p", snapshot.head], message).toString().trim();
    const after = state(snapshot.cwd);
    if (JSON.stringify(current) !== JSON.stringify(after)) throw new Error("Repository changed during commit");
    git(snapshot.cwd, ["update-ref", snapshot.ref, commit, snapshot.head]);
    return commit;
  } finally {
    closeSync(fd);
    unlinkSync(lock);
  }
}
