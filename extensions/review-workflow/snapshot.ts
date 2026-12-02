import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { resolve } from "node:path";

function git(cwd: string, args: string[]): Buffer {
  return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
}

export function repositorySnapshot(cwd: string): string {
  const root = git(cwd, ["rev-parse", "--show-toplevel"]).toString().trim();
  const hash = createHash("sha256");
  const add = (value: Buffer | string) => {
    const data = Buffer.isBuffer(value) ? value : Buffer.from(value);
    hash.update(`${data.length}:`).update(data);
  };
  try { add(git(root, ["rev-parse", "--verify", "--quiet", "HEAD"])); }
  catch { add("unborn HEAD"); }
  for (const args of [
    ["ls-files", "--stage", "-z"],
    ["status", "--porcelain=v1", "--branch", "-z", "--untracked-files=all", "--ignore-submodules=none"],
  ]) add(git(root, args));
  const paths = git(root, ["ls-files", "--cached", "--others", "--exclude-standard", "--full-name", "-z"]).toString().split("\0").filter(Boolean).sort();
  for (const path of new Set(paths)) {
    add(path);
    const file = resolve(root, path);
    let stat;
    try { stat = lstatSync(file); } catch (error: any) {
      if (error.code === "ENOENT") { add("missing"); continue; }
      throw error;
    }
    add(String(stat.mode));
    if (stat.isSymbolicLink()) add(readlinkSync(file));
    else if (stat.isFile()) add(readFileSync(file));
    else add("non-file");
  }
  return hash.digest("hex");
}
