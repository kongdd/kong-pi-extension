import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import extension from "../index.js";

function response(text: string, agent = "reviewer") {
  return {
    content: [{ type: "text", text }],
    details: { mode: "single", isError: false, results: [{ agent, status: "completed", exitCode: 0, stopReason: "end" }] },
  };
}

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "review-workflow-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();
  git("init");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  writeFileSync(join(cwd, "file"), "initial");
  git("add", "file");
  git("commit", "-m", "initial");
  let tool: any;
  extension({ on() {}, registerTool(value: unknown) { tool = value; } } as any);
  return { cwd, git, tool, cleanup: () => rmSync(cwd, { recursive: true, force: true }) };
}

test("dispatches reviewer and implementer against a temporary repository", async () => {
  const { cwd, tool, cleanup } = fixture();
  try {
    const calls: any[] = [];
    const ctx = { cwd, async executeTool(name: string, params: any) {
      calls.push({ name, params });
      const text = calls.length === 1 ? "finding\nREVIEW_VERDICT: FIX" : calls.length === 2 ? "fixed" : "REVIEW_VERDICT: PASS";
      return response(text, params.agent);
    } };
    const result = await tool.execute("id", { task: "review changes" }, undefined, undefined, ctx);
    expect(result.details.status).toBe("pass");
    expect(calls.map(({ name, params }) => [name, params.agent, params.cwd, params.agentScope])).toEqual([
      ["subagent", "reviewer", cwd, "user"], ["subagent", "implement", cwd, "user"], ["subagent", "reviewer", cwd, "user"],
    ]);
  } finally { cleanup(); }
});

test("commits exactly the reviewed staged snapshot", async () => {
  const { cwd, git, tool, cleanup } = fixture();
  try {
    writeFileSync(join(cwd, "file"), "changed");
    git("add", "file");
    const ctx = { cwd, async executeTool() { return response("REVIEW_VERDICT: PASS"); } };
    const result = await tool.execute("id", { task: "review changes", commit: { paths: ["file"], message: "update" } }, undefined, undefined, ctx);
    expect(result.details.status).toBe("pass");
    expect(git("show", "-s", "--format=%s")).toBe("update");
    expect(git("status", "--porcelain")).toBe("");
  } finally { cleanup(); }
});

test("commit mode stops on findings without invoking a fixer", async () => {
  const { cwd, git, tool, cleanup } = fixture();
  try {
    writeFileSync(join(cwd, "file"), "changed");
    git("add", "file");
    const head = git("rev-parse", "HEAD");
    let calls = 0;
    const ctx = { cwd, async executeTool() { calls++; return response("finding\nREVIEW_VERDICT: FIX"); } };
    const result = await tool.execute("id", { task: "review changes", commit: { paths: ["file"], message: "update" } }, undefined, undefined, ctx);
    expect(result.details.status).toBe("fix-required");
    expect(calls).toBe(1);
    expect(git("rev-parse", "HEAD")).toBe(head);
  } finally { cleanup(); }
});

test("detects content changes during review even when status is unchanged", async () => {
  const { cwd, tool, cleanup } = fixture();
  try {
    writeFileSync(join(cwd, "untracked"), "first");
    const ctx = { cwd, async executeTool() {
      writeFileSync(join(cwd, "untracked"), "second");
      return response("REVIEW_VERDICT: PASS");
    } };
    const result = await tool.execute("id", { task: "review changes" }, undefined, undefined, ctx);
    expect(result.content[0].text).toContain("Snapshot changed during review");
  } finally { cleanup(); }
});

test("rejects concurrent workflows and releases the lock", async () => {
  const { cwd, tool, cleanup } = fixture();
  try {
    let release!: () => void;
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    const ctx = { cwd, async executeTool() { started(); await wait; return response("REVIEW_VERDICT: PASS"); } };
    const first = tool.execute("id", { task: "review changes" }, undefined, undefined, ctx);
    await ready;
    const second = await tool.execute("id", { task: "review changes" }, undefined, undefined, ctx);
    expect(second.details.isError).toBe(true);
    release();
    expect((await first).details.status).toBe("pass");
    expect((await tool.execute("id", { task: "review changes" }, undefined, undefined, ctx)).details.status).toBe("pass");
  } finally { cleanup(); }
});

test("never commits after cancellation", async () => {
  const { cwd, git, tool, cleanup } = fixture();
  try {
    writeFileSync(join(cwd, "file"), "changed");
    git("add", "file");
    const head = git("rev-parse", "HEAD");
    const controller = new AbortController();
    const ctx = { cwd, async executeTool() { controller.abort(); return response("REVIEW_VERDICT: PASS"); } };
    const result = await tool.execute("id", { task: "review changes", commit: { paths: ["file"], message: "update" } }, controller.signal, undefined, ctx);
    expect(result.details.isError).toBe(true);
    expect(git("rev-parse", "HEAD")).toBe(head);
  } finally { cleanup(); }
});
