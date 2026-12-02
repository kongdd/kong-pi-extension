import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { snapshotCommit, type CommitSnapshot } from "../../apps/pi-review/src/commit.js";
import { repositorySnapshot } from "../../apps/pi-review/src/snapshot.js";

export { commitSnapshot } from "../../apps/pi-review/src/commit.js";

const MAX_DIFF_BYTES = 2 * 1024 * 1024;

function git(cwd: string, args: string[], maxBuffer = MAX_DIFF_BYTES): Buffer {
  return execFileSync("git", ["--no-pager", "-c", "core.fsmonitor=false", ...args], {
    cwd, maxBuffer, stdio: ["ignore", "pipe", "pipe"],
  });
}

function root(cwd: string): string {
  if (Object.keys(process.env).some(key => key.toUpperCase().startsWith("GIT_"))) {
    throw new Error("Git environment overrides are not supported");
  }
  cwd = realpathSync(cwd);
  if (cwd !== realpathSync(git(cwd, ["rev-parse", "--show-toplevel"]).toString().trim())) {
    throw new Error("Repository root required");
  }
  return cwd;
}

export function inspect(cwd: string): { version: string; head: string; ref: string; dirty: boolean } {
  cwd = root(cwd);
  const ref = git(cwd, ["symbolic-ref", "-q", "HEAD"]).toString().trim();
  if (!ref.startsWith("refs/heads/")) throw new Error("HEAD must point to a branch");
  const head = git(cwd, ["rev-parse", "--verify", "HEAD"]).toString().trim();
  const content = repositorySnapshot(cwd);
  const dirty = git(cwd, ["status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none"]).length > 0;
  if (git(cwd, ["symbolic-ref", "-q", "HEAD"]).toString().trim() !== ref ||
      git(cwd, ["rev-parse", "--verify", "HEAD"]).toString().trim() !== head ||
      repositorySnapshot(cwd) !== content) throw new Error("Repository changed during inspection");
  const version = createHash("sha256").update(JSON.stringify([head, ref, content])).digest("hex");
  return { version, head, ref, dirty };
}

export function prepareCommit(cwd: string): { snapshot: CommitSnapshot; diff: string } {
  cwd = root(cwd);
  const paths = git(cwd, ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", "--name-only", "-z", "--no-renames", "--diff-filter=ACDMRTUXB"])
    .toString().split("\0").filter(Boolean);
  const snapshot = snapshotCommit(cwd, paths);
  const output = git(cwd, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--binary", "--full-index", "--submodule=short", "--ignore-submodules=none", snapshot.head, snapshot.tree, "--"]);
  const diff = output.toString("utf8");
  if (!Buffer.from(diff).equals(output)) throw new Error("Diff is not valid UTF-8");
  if (JSON.stringify(snapshotCommit(cwd, paths)) !== JSON.stringify(snapshot)) throw new Error("Repository changed during preview");
  Object.freeze(snapshot.paths);
  return { snapshot: Object.freeze(snapshot), diff };
}
