import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import extension from "../src/index.js";

test("rejects mismatched staged paths before review", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "review-commit-"));
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });
    git("init");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    writeFileSync(join(cwd, "file"), "initial");
    git("add", "file");
    git("commit", "-m", "initial");
    writeFileSync(join(cwd, "file"), "changed");
    git("add", "file");
    let tool: any;
    extension({ on() {}, registerCommand() {}, registerTool(value: unknown) { tool = value; } } as any);
    let calls = 0;
    const ctx = { cwd, async executeTool() { calls++; } };
    const result = await tool.execute("id", { task: "review changes", commit: { paths: ["other"], message: "update" } }, undefined, undefined, ctx);
    expect(result.details.isError).toBe(true);
    expect(result.content[0].text).toContain("Staged files must exactly match");
    expect(calls).toBe(0);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
