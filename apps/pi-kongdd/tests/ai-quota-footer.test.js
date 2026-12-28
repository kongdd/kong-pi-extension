import assert from "node:assert/strict";
import { test } from "node:test";
import quotaFooter from "../src/ai-quota-footer.ts";

function setup(exec, provider = "openai-codex", mode = "tui") {
  const handlers = {};
  const statuses = [];
  const ctx = {
    mode,
    cwd: "/tmp",
    model: { provider },
    ui: {
      theme: { fg: (_color, text) => text },
      setStatus: (key, text) => statuses.push([key, text]),
    },
  };
  const on = (event, handler) => { handlers[event] = handler; };
  quotaFooter({ on, events: { on }, exec });
  return { handlers, statuses, ctx };
}

const settled = () => new Promise((resolve) => setImmediate(resolve));

test("shows the selected Codex quota and preserves its colors", async () => {
  const calls = [];
  const { handlers, statuses, ctx } = setup(async (...args) => {
    calls.push(args);
    return { code: 0, killed: false, stdout: "OpenAI · Apps\n  5h  99%  1h\nCodex · plan\n  5h  \x1b[32m42%\x1b[0m  3d 2h 10m\n  wk  80%  5d\n" };
  });
  handlers.session_start({}, ctx);
  await settled();
  assert.deepEqual(calls[0][1], ["FORCE_COLOR=1", "ai-quota", "-p", "openai", "--compact"]);
  assert.deepEqual(statuses.at(-1), ["ai-quota", "openai \x1b[32m42%\x1b[0m/80% ↻ 3d 2h"]);
});

test("reads the GitHub Copilot monthly quota", async () => {
  const stdout = "gh-copilot\n  1m  \x1b[32m████░░░░░░ 39%\x1b[0m 3d 19h 22m\n";
  const { handlers, statuses, ctx } = setup(async () => ({ code: 0, stdout }), "github-copilot");
  handlers.session_start({}, ctx);
  await settled();
  assert.deepEqual(statuses.at(-1), ["ai-quota", "github-copilot \x1b[32m39%\x1b[0m ↻ 3d 19h"]);
});

test("keeps the bar color and reads 1w as the weekly window", async () => {
  const quota = "\x1b[32m█░░░░░░░░░ 14%\x1b[0m";
  const stdout = `Codex\n  5h  ${quota}  4h\n  1w  ${quota}  6d\n`;
  const { handlers, statuses, ctx } = setup(async () => ({ code: 0, stdout }));
  handlers.session_start({}, ctx);
  await settled();
  const cell = "\x1b[32m14%\x1b[0m";
  assert.deepEqual(statuses.at(-1), ["ai-quota", `openai ${cell}/${cell} ↻ 4h`]);
});

test("shows a repeated Codex weekly quota once without merging distinct reset times", async () => {
  const wk = "  wk  \x1b[32m 0%\x1b[0m  6d 19h 12m\n";
  for (const [short, expected] of [
    ["", "\x1b[32m0%\x1b[0m ↻ 6d 19h"],
    ["  5h  0%  6d 19h 12m\n", "\x1b[32m0%\x1b[0m ↻ 6d 19h"],
    ["  5h  0%  4h 12m\n", "0%/\x1b[32m0%\x1b[0m ↻ 4h 12m"],
  ]) {
    const { handlers, statuses, ctx } = setup(async () => ({ code: 0, stdout: `Codex\n${short}${wk}` }));
    handlers.session_start({}, ctx);
    await settled();
    assert.deepEqual(statuses.at(-1), ["ai-quota", `openai ${expected}`]);
  }
});

test("keeps equal Codex windows unless the reset exceeds five hours", async () => {
  for (const [time, quota] of [["4h 59m", "20%/20%"], ["5h 00m", "20%/20%"], ["5h 01m", "20%"]]) {
    const stdout = `Codex\n  5h  20%  ${time}\n  wk  20%  ${time}\n`;
    const { handlers, statuses, ctx } = setup(async () => ({ code: 0, stdout }));
    handlers.session_start({}, ctx);
    await settled();
    assert.deepEqual(statuses.at(-1), ["ai-quota", `openai ${quota} ↻ ${time}`]);
  }
});

test("handles DeepSeek balance and unavailable quota", async () => {
  const ok = setup(async () => ({ code: 0, killed: false, stdout: "DeepSeek\n  bal  $12.34\n" }), "deepseek");
  ok.handlers.session_start({}, ok.ctx);
  await settled();
  assert.deepEqual(ok.statuses.at(-1), ["ai-quota", "deepseek $12.34"]);

  const failed = setup(async () => { throw new Error("missing CLI"); }, "minimax");
  failed.handlers.session_start({}, failed.ctx);
  await settled();
  assert.deepEqual(failed.statuses.at(-1), ["ai-quota", "minimax n/a"]);
});

const autoModel = { api: "pi-virtual", provider: "jev", id: "auto-model" };

test("auto-model tracks the physical provider across turns, polling and settlement", async (t) => {
  mockPolling(t);
  const queries = [];
  const { handlers, ctx, statuses } = setup(async (_cmd, args) => {
    queries.push(args[3]);
    return { code: 0, stdout: "Codex\n  5h  42%  1h\nDeepSeek\n  bal  $12.34\n" };
  });
  const start = (provider, model) => handlers.message_start({ message: { role: "assistant", provider, model } }, ctx);
  ctx.model = autoModel;
  handlers.session_start({}, ctx);
  handlers["auto-model:hard-provider"]("openai-codex");
  await settled();
  assert.deepEqual(statuses.at(-1), ["ai-quota", "openai 42% ↻ 1h"]);
  handlers.agent_start({}, ctx);
  handlers.message_start({ message: { role: "user" } }, ctx);
  start("openai-codex", "gpt-6.2-sol");
  handlers["auto-model:hard-provider"]("deepseek");
  assert.deepEqual(statuses.at(-1), ["ai-quota", "openai 42% ↻ 1h"]);
  start("openai-codex", "gpt-6.3-astra");
  assert.deepEqual(queries, ["openai"]);
  t.mock.timers.tick(120_000);
  await settled();
  start("deepseek", "deepseek-chat");
  assert.deepEqual(statuses.at(-1), ["ai-quota", undefined]);
  await settled();
  handlers.agent_settled({}, ctx);
  await settled();
  assert.deepEqual(queries, ["openai", "openai", "deepseek-api", "deepseek-api"]);
  assert.deepEqual(statuses.at(-1), ["ai-quota", "deepseek $12.34"]);
});

test("pending auto-model uses Hard before the first reply and follows changes until routed", async () => {
  const queries = [];
  const { handlers, ctx } = setup(async (_cmd, args) => {
    queries.push(args[3]);
    return { code: 1 };
  });
  ctx.model = autoModel;
  handlers["auto-model:hard-provider"]("deepseek");
  handlers.session_start({}, ctx);
  assert.deepEqual(queries, ["deepseek-api"]);
  handlers["auto-model:hard-provider"]("openai-codex");
  handlers.message_start({ message: { role: "assistant", provider: "deepseek" } }, ctx);
  handlers["auto-model:hard-provider"]("minimax");
  assert.deepEqual(queries, ["deepseek-api", "openai", "deepseek-api"]);
  handlers.model_select({ source: "set" }, ctx);
  await settled();
  assert.equal(queries.at(-1), "minimax");
});

test("restores other virtual providers but does not reuse them after a manual switch", async () => {
  const { handlers, ctx, statuses } = setup(async () => ({ code: 0, stdout: "Codex\n  5h  42%  1h\n" }));
  ctx.model = { api: "pi-virtual", provider: "other", id: "router" };
  ctx.sessionManager = { getBranch: () => [
    { type: "model_change", provider: "other", modelId: "router" },
    { type: "message", message: { role: "assistant", provider: "openai-codex" } },
    { type: "message", message: { role: "toolResult" } },
  ] };
  handlers.session_start({}, ctx);
  await settled();
  assert.deepEqual(statuses.at(-1), ["ai-quota", "openai 42% ↻ 1h"]);
  handlers.model_select({ source: "set" }, ctx);
  await settled();
  assert.deepEqual(statuses.at(-1), ["ai-quota", undefined]);
});

test("cancels stale requests and ignores their results", async () => {
  const requests = [];
  const { handlers, statuses, ctx } = setup((_cmd, _args, options) => new Promise((resolve) => {
    requests.push({ resolve, signal: options.signal });
  }));
  handlers.session_start({}, ctx);
  handlers.model_select({}, ctx);
  assert.equal(requests[0].signal.aborted, true);
  requests[1].resolve({ code: 0, killed: false, stdout: "Codex\n  5h  20%  1h\n" });
  await settled();
  requests[0].resolve({ code: 0, killed: false, stdout: "Codex\n  5h  90%  1h\n" });
  await settled();
  assert.deepEqual(statuses.at(-1), ["ai-quota", "openai 20% ↻ 1h"]);
});

function mockPolling(t, seconds) {
  const key = "PI_QUOTA_INTERVAL_SECONDS";
  const previous = process.env[key];
  const set = (value) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  t.after(() => set(previous));
  set(seconds);
  t.mock.timers.enable({ apis: ["setInterval"] });
}

test("polls every two minutes across retries, stopping on settle or shutdown", async (t) => {
  mockPolling(t);
  const exec = t.mock.fn(async () => ({ code: 0, stdout: "Codex\n  5h  42%  1h\n" }));
  const { handlers, ctx, statuses } = setup(exec);
  const tick = (ms) => t.mock.timers.tick(ms);

  handlers.agent_start({}, ctx);
  tick(60_000);
  handlers.agent_start({}, ctx); // A retry must not postpone the next refresh.
  tick(59_999);
  assert.equal(exec.mock.callCount(), 0);
  tick(1);
  await settled();
  assert.deepEqual(statuses.at(-1), ["ai-quota", "openai 42% ↻ 1h"]);
  tick(120_000);
  assert.equal(exec.mock.callCount(), 2);
  await settled();

  handlers.agent_settled({}, ctx);
  await settled();
  tick(120_000);
  assert.equal(exec.mock.callCount(), 3);
  handlers.agent_start({}, ctx);
  handlers.session_shutdown({}, ctx);
  tick(120_000);
  assert.equal(exec.mock.callCount(), 3);
});

for (const [seconds, delay] of [["60", 60_000], ["-1", 120_000], ["9999999", 120_000]]) {
  test(`quota interval ${seconds}s schedules a refresh after ${delay}ms`, (t) => {
    mockPolling(t, seconds);
    const exec = t.mock.fn(async () => ({ code: 1 }));
    const { handlers, ctx } = setup(exec);
    handlers.agent_start({}, ctx);
    t.mock.timers.tick(delay - 1);
    assert.equal(exec.mock.callCount(), 0);
    t.mock.timers.tick(1);
    assert.equal(exec.mock.callCount(), 1);
    handlers.session_shutdown({}, ctx);
  });
}

test("skips ticks during a slow quota request and resumes on the next tick", async (t) => {
  mockPolling(t, "5");
  const { promise, resolve } = Promise.withResolvers();
  const exec = t.mock.fn(() => promise);
  const { handlers, ctx, statuses } = setup(exec);

  handlers.agent_start({}, ctx);
  t.mock.timers.tick(5_000);
  t.mock.timers.tick(5_000);
  assert.equal(exec.mock.callCount(), 1);

  resolve({ code: 0, stdout: "Codex\n  5h  42%  1h\n" });
  await settled();
  assert.deepEqual(statuses.at(-1), ["ai-quota", "openai 42% ↻ 1h"]);
  t.mock.timers.tick(5_000);
  assert.equal(exec.mock.callCount(), 2);
  handlers.session_shutdown({}, ctx);
});

test("does not query without a supported TUI provider", () => {
  const exec = () => assert.fail("unexpected quota query");
  const rpc = setup(exec, "openai", "rpc");
  rpc.handlers.session_start({}, rpc.ctx);
  assert.deepEqual(rpc.statuses, []);
  const unknown = setup(exec, "unknown");
  unknown.handlers.session_start({}, unknown.ctx);
  assert.deepEqual(unknown.statuses, [["ai-quota", undefined]]);
});
