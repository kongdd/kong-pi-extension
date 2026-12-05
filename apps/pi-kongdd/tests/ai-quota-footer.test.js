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
  quotaFooter({ on: (event, handler) => { handlers[event] = handler; }, exec });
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
  assert.deepEqual(statuses.at(-1), ["ai-quota", "openai \x1b[32m42%\x1b[0m/80% ↻ 3d"]);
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

test("does not query without a supported TUI provider", () => {
  const exec = () => assert.fail("unexpected quota query");
  const rpc = setup(exec, "openai", "rpc");
  rpc.handlers.session_start({}, rpc.ctx);
  assert.deepEqual(rpc.statuses, []);
  const unknown = setup(exec, "unknown");
  unknown.handlers.session_start({}, unknown.ctx);
  assert.deepEqual(unknown.statuses, [["ai-quota", undefined]]);
});
