import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import autoPilot from "../index.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function session() {
  const cwd = mkdtempSync(join(tmpdir(), "pi-auto-pilot-"));
  dirs.push(cwd);
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.name", "Tester");
  git("config", "user.email", "tester@localhost");
  git("-c", "commit.gpgSign=false", "commit", "-qm", "initial", "--allow-empty");
  const events = new Map<string, Function>();
  const notices: string[] = [];
  let command!: Function;
  const state = { verdict: "stop", verify: 0, yes: true, code: 0 };
  const ctx = {
    cwd, hasUI: true, isIdle: () => true, isProjectTrusted: () => true, hasPendingMessages: () => false,
    ui: { notify: (s: string) => notices.push(s), setStatus() {}, confirm: () => state.yes, input: () => "test" },
    modelRegistry: {
      findOfType: () => ({}),
      classify: async () => ({ stopReason: "stop", answers: { decision: { type: "choice", choice: state.verdict } } }),
    },
  };
  autoPilot({
    on: (name: string, fn: Function) => events.set(name, fn),
    registerCommand: (_name: string, spec: { handler: Function }) => { command = spec.handler; },
    sendUserMessage() {}, exec: async () => { state.verify++; return { code: state.code, stderr: "verification", stdout: "" }; },
  } as never);
  const emit = (name: string, data: object) => events.get(name)!(data, ctx);
  const run = (args: string) => command(args, ctx);
  const settle = () => emit("agent_before_settle", { entries: [], outcome: "completed", context: { llmMessages: [] } });
  const review = () => {
    const e = { toolName: "review_workflow", toolCallId: "review", input: {} };
    expect(emit("tool_call", e)).toBeUndefined();
    emit("tool_result", { ...e, isError: false, details: { status: "pass", isError: false } });
  };
  return { state, notices, git, run, settle, emit, review, change: () => writeFileSync(join(cwd, "answer"), "4\n") };
}

test("a stop suggestion cannot skip review or failed verification", async () => {
  const s = session();
  await s.run("修复一个问题");
  s.change();
  expect((await s.settle()).continue).toBe(true);
  s.review();
  s.state.code = 1;
  expect((await s.settle()).entries[0].content).toContain("验证失败");
  expect(s.state.verify).toBe(1);
  expect(s.git("rev-list", "--count", "HEAD")).toBe("1");
});

test("only the explicitly confirmed reviewed and verified staged version is committed", async () => {
  const s = session();
  await s.run("--commit 修复一个问题");
  s.change();
  s.git("add", "answer"); // 用户操作；扩展从不暂存。
  await s.settle();
  s.review();
  await s.settle();
  expect(s.state.verify).toBe(1);
  expect(s.notices.at(-1)).toContain("/auto-pilot commit");
  s.state.yes = false;
  await s.run("commit");
  expect(s.git("rev-list", "--count", "HEAD")).toBe("1");
  s.state.yes = true;
  await s.run("commit");
  expect(s.git("show", "HEAD:answer")).toBe("4");
});

test("takeover invalidates an in-flight classification", async () => {
  const s = session();
  s.state.verdict = "modify";
  await s.run("解释一个问题");
  const pending = s.settle();
  s.emit("input", { source: "interactive" });
  expect(await pending).toBeUndefined();
  expect(await s.settle()).toBeUndefined();
});
