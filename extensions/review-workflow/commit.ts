import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { isAbsolute, normalize, resolve } from "node:path";

export type CommitSnapshot = Readonly<{
  cwd: string;
  paths: readonly string[];
  head: string;
  ref: string;
  tree: string;
  indexHash: string;
  statusHash: string;
}>;

function git(cwd: string, args: string[], input?: string): Buffer {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "commit.gpgSign=false", "-c", "gc.auto=0", ...args], {
    cwd, input, env: { ...env, GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1" }, stdio: ["pipe", "pipe", "pipe"],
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

function state(cwd: string) {
  for (const name of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD", "rebase-merge", "rebase-apply", "sequencer", "BISECT_LOG"]) {
    if (existsSync(resolve(cwd, text(cwd, "rev-parse", "--git-path", name)))) throw new Error("Repository operation in progress");
  }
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

export function snapshotCommit(cwd: string, paths: readonly string[]): CommitSnapshot {
  cwd = realpathSync(cwd);
  if (cwd !== realpathSync(text(cwd, "rev-parse", "--show-toplevel"))) throw new Error("Repository root required");
  if (!paths.length || paths.some(p => !p || isAbsolute(p) || p.startsWith(":") || normalize(p) !== p || p === "." || p.startsWith("../"))) {
    throw new Error("Exact repository-relative file paths required");
  }
  state(cwd);
  const tree = text(cwd, "write-tree");
  const before = state(cwd);
  const flagged = git(cwd, ["ls-files", "-v", "-z"]).toString().split("\0").filter(Boolean);
  if (flagged.some(entry => entry[0] === "S" || /^[a-z]$/.test(entry[0]))) {
    throw new Error("Assume-unchanged and skip-worktree files are not supported");
  }
  const entries = status(cwd).toString().split("\0").filter(Boolean);
  if (entries.some(entry => entry[0] === "?" || entry[1] !== " ")) throw new Error("Worktree must be clean and contain no untracked files");
  const staged = git(cwd, ["diff", "--cached", "--ignore-submodules=none", "--name-only", "-z", "--no-renames", "--diff-filter=ACDMRTUXB"]).toString().split("\0").filter(Boolean).sort();
  const requested = [...paths].sort();
  const submodules = git(cwd, ["ls-files", "--stage", "-z"]).toString().split("\0")
    .filter(entry => entry.startsWith("160000 ")).map(entry => entry.slice(entry.indexOf("\t") + 1));
  if (requested.some(path => submodules.includes(path))) throw new Error("Directories are not file paths");
  if (new Set(requested).size !== requested.length || staged.length !== requested.length || staged.some((p, i) => p !== requested[i])) {
    throw new Error("Staged files must exactly match requested files");
  }
  const verifiedTree = text(cwd, "write-tree");
  const after = state(cwd);
  if (tree !== verifiedTree || JSON.stringify(before) !== JSON.stringify(after)) throw new Error("Repository changed during snapshot");
  return { cwd, paths: requested, tree, ...after };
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
