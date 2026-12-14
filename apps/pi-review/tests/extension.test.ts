import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import extension from "../src/index.js";

function response(text: string, agent = "reviewer") {
  return {
    toolCall: { id: "child", name: "subagent", arguments: {} },
    isError: false,
    result: {
      content: [{ type: "text", text }],
      details: { mode: "single", isError: false, results: [{ agent, status: "completed", exitCode: 0, stopReason: "stop" }] },
    },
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
  let tool: any, command: any;
  const hooks = new Map<string, Function>();
  const events: unknown[] = [];
  const notices: string[] = [];
  let task = "";
  extension({
    on(event: string, handler: Function) { hooks.set(event, handler); },
    registerCommand(name: string, spec: unknown) { expect(name).toBe("submit"); command = spec; },
    registerTool(value: unknown) { tool = value; },
    sendMessage({ content }: { content: string }) { task = content.match(/task="([^"]+)"/)![1]; },
    events: { emit(name: string, data: unknown) { events.push([name, data]); } },
  } as any);
  const ctx = { cwd, isIdle: () => true, ui: { notify: (msg: string) => notices.push(msg) } };
  const submit = async (args = "", dir = cwd) => {
    task = "";
    await command.handler(args, { ...ctx, cwd: dir });
    return task;
  };
  return { cwd, git, tool, submit, hooks, ctx, notices, events, cleanup: () => rmSync(cwd, { recursive: true, force: true }) };
}

test("submit stages and commits only the files selected by the model", async () => {
  const f = fixture();
  try {
    const cwd = join(f.cwd, "sub dir");
    mkdirSync(cwd);
    writeFileSync(join(f.cwd, "file"), "outside change");
    writeFileSync(join(cwd, "first"), "include");
    writeFileSync(join(cwd, "second"), "leave untouched");
    const head = f.git("rev-parse", "HEAD");
    let reviews = 0;
    const ctx = { ...f.ctx, cwd, async executeTool(_name: string, params: { cwd: string }) {
      expect(params.cwd).toBe(realpathSync(f.cwd));
      expect(f.git("diff", "--cached", "--name-only")).toBe("sub dir/first");
      reviews++;
      return response("REVIEW_VERDICT: PASS");
    } };
    const execute = (task: string, submitPaths: string[]) => f.tool.execute("id", { task, submitPaths }, undefined, undefined, ctx);

    f.git("add", "file");
    expect(await f.submit("--no-push", cwd)).toBe("");
    expect(f.notices.at(-1)).toContain("暂存区包含当前目录之外的文件");
    f.git("restore", "--staged", "file");

    f.git("add", "sub dir/second");
    const conflict = await execute(await f.submit("--no-push fix: first only", cwd), ["sub dir/first"]);
    expect(conflict.content[0].text).toContain("暂存区含有本主题之外的文件");
    expect(f.git("diff", "--cached", "--name-only")).toBe("sub dir/second");
    f.git("restore", "--staged", "sub dir/second");

    const invalid = await execute(await f.submit("--no-push", cwd), ["file"]);
    expect(invalid.details.isError).toBe(true);
    const task = await f.submit("--no-push fix: first only", cwd);
    expect(task).toStartWith("submit:");
    expect(f.git("diff", "--cached", "--name-only")).toBe("");
    expect(f.git("rev-parse", "HEAD")).toBe(head);
    expect(reviews).toBe(0);
    const result = await execute(task, ["sub dir/first"]);
    expect(result.details.status).toBe("pass");
    expect(reviews).toBe(1);
    expect(f.git("show", "--name-only", "--pretty=", "HEAD")).toBe("sub dir/first");
    expect(f.git("status", "--porcelain", "--untracked-files=all")).toBe('M file\n?? "sub dir/second"');
  } finally { f.cleanup(); }
}, 15_000);

test("submit resolves ambiguous scopes before staging and consumes cancelled requests", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.cwd, "file"), "changed");
    writeFileSync(join(f.cwd, "other"), "unrelated");
    const submitOptions = [{ topic: "新增", paths: ["other"] }, { topic: "修改", paths: ["file"] }];
    let choice: number | undefined;
    const ctx = { ...f.ctx, hasUI: true, ui: { ...f.ctx.ui, select: async (_: string, labels: string[]) => {
      expect(f.git("diff", "--cached", "--name-only")).toBe("");
      expect(labels).toEqual(["1. 新增（other）", "2. 修改（file）"]);
      return choice === undefined ? undefined : labels[choice];
    } }, executeTool: async () => response("REVIEW_VERDICT: PASS") };
    const run = (task: string) => f.tool.execute("id", { task, submitOptions }, undefined, undefined, ctx);
    const cancelled = await f.submit("--no-push");
    expect((await run(cancelled)).content[0].text).toContain("已取消选择");
    expect((await run(cancelled)).content[0].text).toContain("expired");
    expect(f.git("rev-list", "--count", "HEAD")).toBe("1");

    choice = 1;
    expect((await run(await f.submit("--no-push"))).details.status).toBe("pass");
    expect(f.git("status", "--short")).toBe("?? other");
  } finally { f.cleanup(); }
});

test("submit does not stage a directory that replaced a selected file", async () => {
  const f = fixture();
  try {
    const path = join(f.cwd, "file");
    rmSync(path);
    mkdirSync(path);
    writeFileSync(join(path, "unrelated"), "leave untouched");
    const task = await f.submit("--no-push remove file");
    const result = await f.tool.execute("id", { task, submitPaths: ["file"] }, undefined, undefined, f.ctx);
    expect(result.content[0].text).toContain("Directories are not file paths");
    expect(f.git("diff", "--cached", "--name-only")).toBe("");
  } finally { f.cleanup(); }
});

test("submit reviews the restaged fix, commits once and schedules CI", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.cwd, "file"), "candidate");
    f.git("add", "file");
    const task = await f.submit("--no-push fix: update file");
    expect(task).toStartWith("submit:");
    const calls: string[] = [];
    const ctx = { ...f.ctx, async executeTool(_name: string, { agent, task }: { agent: string; task: string }) {
      calls.push(agent);
      if (agent === "worker") {
        writeFileSync(join(f.cwd, "file"), "fixed");
        return response("fixed", agent);
      }
      expect(task).toContain("git diff --cached");
      const verdict = f.git("show", ":file") === "fixed" ? "PASS" : "FIX";
      const outcome = response(`REVIEW_VERDICT: ${verdict}`);
      Object.assign(outcome.result.details.results[0], { resumeId: "fixture" });
      outcome.result.content.push({ type: "text", text: "resumeId by child index: 0: fixture" });
      return outcome;
    } };
    const run = () => f.tool.execute("id", { task, submitPaths: ["file"] }, undefined, undefined, ctx);
    const result = await run();
    expect(result.details.isError).toBe(false);
    expect(result.details.fixes).toBe(1);
    expect(result.details.commitId).toBe(f.git("rev-parse", "HEAD"));
    expect(f.git("show", "HEAD:file")).toBe("fixed");
    expect(f.git("log", "-1", "--format=%s")).toBe("fix: update file");
    expect(f.git("status", "--short")).toBe("");
    expect(f.events).toEqual([["watch-ci:submit", { sha: result.details.commitId }]]);
    expect((await run()).details.isError).toBe(true);
    expect(calls).toEqual(["reviewer", "worker", "reviewer"]);
  } finally { f.cleanup(); }
}, 15_000);

test("submit refuses out-of-scope fixes and stops after three attempts", async () => {
  for (const outside of [false, true]) {
    const f = fixture();
    try {
      const head = f.git("rev-parse", "HEAD");
      writeFileSync(join(f.cwd, "file"), "candidate");
      f.git("add", "file");
      if (outside) writeFileSync(join(f.cwd, "other"), "user's existing changes");
      const task = await f.submit("--no-push");
      let fixes = 0, reviews = 0;
      const ctx = { ...f.ctx, async executeTool(_name: string, { agent }: { agent: string }) {
        if (agent === "reviewer") {
          reviews++;
          return response("REVIEW_VERDICT: FIX");
        }
        writeFileSync(join(f.cwd, outside ? "other" : "file"), `fix ${++fixes}`);
        return response("fixed", agent);
      } };
      const result = await f.tool.execute("id", { task, submitPaths: ["file"] }, undefined, undefined, ctx);
      expect(result.details.isError).toBe(true);
      expect(f.git("rev-parse", "HEAD")).toBe(head);
      expect(f.events).toEqual([]);
      if (outside) {
        expect(result.content[0].text).toContain("outside the staged scope");
        expect(f.git("diff", "--cached", "--name-only")).toBe("file");
        expect(fixes).toBe(1);
      } else {
        expect(result.details.status).toBe("limit");
        expect(fixes).toBe(3);
        expect(reviews).toBe(4);
      }
    } finally { f.cleanup(); }
  }
}, 20_000);

test("submit pushes the reviewed branch by default and --no-push keeps the commit local", async () => {
  const f = fixture();
  try {
    const origin = join(f.cwd, ".git", "test-origin");
    f.git("init", "--bare", origin);
    f.git("remote", "add", "origin", "git@github.com:acme/project.git");
    // Redirect the transport to a local bare repository; no network or credentials.
    const ssh = join(f.cwd, ".git", "test-ssh");
    writeFileSync(ssh, '#!/bin/sh\nexec git receive-pack "$PWD/.git/test-origin"\n', { mode: 0o700 });
    f.git("config", "core.sshCommand", `"${ssh}"`);
    f.git("config", "ssh.variant", "simple");
    f.git("config", "push.followTags", "true");
    f.git("tag", "-am", "should not push", "not-for-push");
    writeFileSync(join(f.cwd, "file"), "candidate");
    f.git("add", "file");
    for (const args of ["--no-pus test", "--push --no-push test"]) {
      expect(await f.submit(args)).toBe("");
      expect(f.notices.at(-1)).toContain("无效选项");
    }
    const task = await f.submit("test: reviewed push");
    const ctx = { ...f.ctx, async executeTool() { return response("REVIEW_VERDICT: PASS"); } };
    const result = await f.tool.execute("id", { task, submitPaths: ["file"] }, undefined, undefined, ctx);
    expect(result.details.isError).toBe(false);
    const sha = result.details.commitId;
    const branch = f.git("symbolic-ref", "HEAD");
    expect(f.git("--git-dir", origin, "show-ref")).toBe(`${sha} ${branch}`);
    expect(f.events).toEqual([
      ["watch-ci:submit", { sha }], ["watch-ci:submit", { sha, repo: "acme/project" }],
    ]);

    writeFileSync(join(f.cwd, "file"), "local only");
    const local = await f.submit("--no-push test: local only");
    const kept = await f.tool.execute("id", { task: local, submitPaths: ["file"] }, undefined, undefined, ctx);
    expect(kept.details.isError).toBe(false);
    expect(kept.details.commitId).toBe(f.git("rev-parse", "HEAD"));
    expect(kept.details.commitId).not.toBe(sha);
    expect(f.git("--git-dir", origin, "show-ref")).toBe(`${sha} ${branch}`);
    expect(f.events.slice(2)).toEqual([["watch-ci:submit", { sha: kept.details.commitId }]]);
  } finally { f.cleanup(); }
}, 15_000);

test("submit rejects stale and changed snapshots before scheduling review", async () => {
  const f = fixture();
  try {
    expect(await f.submit("--no-push")).toBe("");
    expect(f.notices).toHaveLength(1);
    writeFileSync(join(f.cwd, "file"), "candidate");
    expect(await f.submit()).toBe("");
    expect(f.notices.at(-1)).toContain("默认推送需要单个 GitHub origin 推送地址");
    const task = await f.submit("--no-push");
    writeFileSync(join(f.cwd, "file"), "replaced");
    const ctx = { ...f.ctx, executeTool() { throw new Error("Unexpected review"); } };
    const execute = (task: string) => f.tool.execute("id", { task, submitPaths: ["file"] }, undefined, undefined, ctx);
    expect((await execute(task)).content[0].text).toContain("changed after /submit");
    const expired = await f.submit("--no-push");
    f.hooks.get("agent_settled")!({}, ctx);
    expect((await execute(expired)).content[0].text).toContain("expired /submit");
    expect(f.git("diff", "--cached", "--name-only")).toBe("");
  } finally { f.cleanup(); }
});

test("dispatches reviewer and worker in the foreground against a temporary repository", async () => {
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
    expect(calls.map(({ name, params }) => [name, params.agent, params.cwd, params.agentScope, params.background])).toEqual([
      ["subagent", "reviewer", cwd, "user", false], ["subagent", "worker", cwd, "user", false], ["subagent", "reviewer", cwd, "user", false],
    ]);
  } finally { cleanup(); }
});

test("never commits a PASS payload when the nested call failed", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.cwd, "file"), "candidate");
    f.git("add", "file");
    const head = f.git("rev-parse", "HEAD");
    const pass = response("REVIEW_VERDICT: PASS");
    for (const result of [pass.result, { content: [{ type: "text", text: "Unknown tool: subagent" }] }]) {
      const task = await f.submit("--no-push");
      const ctx = { ...f.ctx, async executeTool() { return { ...pass, result, isError: true }; } };
      const rejected = await f.tool.execute("id", { task, submitPaths: ["file"] }, undefined, undefined, ctx);
      expect(rejected.details.isError).toBe(true);
      expect(rejected.content[0].text).toContain(result.content[0].text);
      expect(f.git("rev-parse", "HEAD")).toBe(head);
    }
    expect(f.events).toEqual([]);
  } finally { f.cleanup(); }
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
