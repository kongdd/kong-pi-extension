import { expect, test } from "bun:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import watchCI from "../extensions/watch-ci";
import { SUBMIT_EVENT, type Submission } from "../apps/pi-review/src/ci.js";

const sha = "a".repeat(40);
const url = "https://github.com/acme/project/actions/runs/42";
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const run = (databaseId: number, conclusion: string, status = "completed") => ({ databaseId, status, conclusion });
const reply = (...runs: ReturnType<typeof run>[]) => ({ code: 0, stdout: JSON.stringify(runs) });

async function until(ready: () => boolean) {
  for (let i = 0; i < 100 && !ready(); i++) await Bun.sleep(5);
  expect(ready()).toBe(true);
}

function harness() {
  const state = { head: sha, pushed: sha, conclusion: "success", calls: 0 };
  const messages: { content: string; wake: boolean }[] = [];
  const warnings: string[] = [];
  const handlers = new Map<string, () => void | Promise<void>>();
  const ctx = {
    cwd: "/repo",
    ui: {
      notify(text: string, level: string) {
        if (level === "warning") warnings.push(text);
      },
    },
  } as unknown as ExtensionContext;
  let command!: (args: string) => Promise<void>;
  let submit!: (submission: Submission) => void;
  let query: ((sha: string) => Promise<{ code: number; stdout?: string; stderr?: string } | void>) | undefined;
  watchCI({
    events: { on(name: string, listener: typeof submit) { expect(name).toBe(SUBMIT_EVENT); submit = listener; } },
    on(name: string, handler: (event: unknown, ctx: ExtensionContext) => void | Promise<void>) {
      handlers.set(name, () => handler({}, ctx));
    },
    registerCommand(_name: string, spec: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
      command = args => spec.handler(args, ctx);
    },
    async exec(bin: string, args: string[]) {
      let stdout: string;
      if (bin === "gh") {
        state.calls++;
        expect(args.slice(0, 5)).toEqual(["run", "list", "--repo", "acme/project", "--commit"]);
        return await query?.(args[5]) ?? reply(run(42, state.conclusion));
      } else if (args[0] === "symbolic-ref") stdout = "main";
      else if (args[0] === "remote") stdout = "git@github.com:acme/project.git";
      else stdout = args.at(-1) === "HEAD" ? state.head : state.pushed;
      return { code: 0, stdout };
    },
    sendMessage({ content }: { content: string }, { triggerTurn }: { triggerTurn: boolean }) {
      messages.push({ content, wake: triggerTurn });
    },
  } as unknown as ExtensionAPI, 1);
  return { state, messages, warnings, command, handlers, submit, defer: (fn: NonNullable<typeof query>) => { query = fn; } };
}

test("automatically watches a new push once, without watching the starting commit", async () => {
  const h = harness();
  const settled = async () => {
    h.handlers.get("agent_settled")!();
    await flush();
  };
  await h.handlers.get("session_start")!();
  await settled();
  expect(h.state.calls).toBe(0);
  h.state.head = "b".repeat(40);
  await settled();
  expect(h.state.calls).toBe(0);
  h.state.pushed = h.state.head;
  await settled();
  expect(h.messages[0]?.wake).toBe(false);
  expect(h.messages[0]?.content).toContain(url);
  await settled();
  expect(h.state.calls).toBe(1);
  await h.command("off");
  h.state.head = h.state.pushed = "c".repeat(40);
  await settled();
  expect(h.state.calls).toBe(1);
});

test("failure resumes the agent only if it is still on the watched commit", async () => {
  for (const moved of [false, true]) {
    const h = harness();
    h.state.conclusion = "failure";
    h.defer(async () => { if (moved) h.state.head = "b".repeat(40); });
    await h.command("");
    await flush();
    expect(h.messages[0]?.wake).toBe(!moved);
    expect(h.messages[0]?.content).toContain(url);
    if (!moved) expect(h.messages[0]?.content).toContain("不要自动提交或推送");
    h.handlers.get("session_shutdown")!();
  }
});

test("watch-ci pins the submitted SHA and reports without editing", async () => {
  for (const pushed of [false, true]) {
    const h = harness();
    try {
      await h.handlers.get("session_start")!();
      const submitted = "b".repeat(40);
      h.defer(async commit => { expect(commit).toBe(submitted); return reply(run(42, "failure")); });
      if (pushed) h.submit({ sha: submitted, repo: "acme/project" });
      else {
        h.submit({ sha: submitted });
        await flush();
        expect(h.state.calls).toBe(0);
        h.state.head = h.state.pushed = submitted;
        h.handlers.get("agent_settled")!();
      }
      await until(() => h.messages.length === 1);
      expect(h.messages[0]).toEqual({ content: `CI 失败：acme/project@bbbbbbb\n${url}`, wake: false });
    } finally { h.handlers.get("session_shutdown")!(); }
  }
});

test("a newer push does not discard a failure from the previous commit", async () => {
  const h = harness();
  const old = Promise.withResolvers<ReturnType<typeof reply>>();
  h.defer(async commit => commit === sha ? old.promise : reply(run(43, "success")));
  await h.command("");
  h.state.head = h.state.pushed = "b".repeat(40);
  h.handlers.get("agent_settled")!();
  await flush();
  expect(h.messages[0]?.content).toContain("/runs/43");
  old.resolve(reply(run(42, "failure")));
  await flush();
  expect(h.messages[1]?.content).toContain(url);
  expect(h.messages[1]?.wake).toBe(false);
  h.handlers.get("session_shutdown")!();
});

test("query errors retry automatically and a later command can restart an exhausted watch", async () => {
  const h = harness();
  try {
    h.defer(async () => ({ code: 1, stderr: "API unavailable" }));
    await h.command("");
    await until(() => h.warnings.length === 1);
    expect(h.state.calls).toBe(3);
    h.defer(async () => h.state.calls === 4 ? { code: 1, stderr: "temporary" } : reply(run(42, "success")));
    await h.command("");
    await until(() => h.messages.length === 1);
    expect(h.state.calls).toBe(5);
    expect(h.messages[0]?.content).toContain(url);
  } finally {
    h.handlers.get("session_shutdown")!();
  }
});

test("reports each failed run once without waiting for other workflows", async () => {
  const h = harness();
  const first = run(42, "failure");
  try {
    h.defer(async () => reply(first, run(43, "", "queued")));
    await h.command("");
    await until(() => h.state.calls >= 2);
    expect(h.messages).toHaveLength(1);
    expect(h.messages[0]?.content).toContain(url);
    expect(h.messages[0]?.wake).toBe(true);
    h.defer(async () => reply(first, run(43, "failure")));
    await until(() => h.messages.length === 2);
    expect(h.messages[1]?.content).toContain("/runs/43");
    expect(h.messages[1]?.content).not.toContain(url);
  } finally {
    h.handlers.get("session_shutdown")!();
  }
});

test("off and shutdown suppress results that arrive after cancellation", async () => {
  for (const shutdown of [false, true]) {
    const h = harness();
    const pending = Promise.withResolvers<void>();
    h.defer(() => pending.promise);
    await h.command("");
    if (shutdown) h.handlers.get("session_shutdown")!();
    else await h.command("off");
    pending.resolve();
    await flush();
    expect(h.messages).toEqual([]);
  }
});
