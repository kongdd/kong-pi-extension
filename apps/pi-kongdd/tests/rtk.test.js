import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import rtk from "../src/rtk.ts";

const originalDisabled = process.env.RTK_DISABLED;
before(() => { delete process.env.RTK_DISABLED; });
after(() => {
  if (originalDisabled === undefined) delete process.env.RTK_DISABLED;
  else process.env.RTK_DISABLED = originalDisabled;
});

async function setup(version = { code: 0, stdout: "rtk 0.23.0" }, rewrite = async () => ({})) {
  const handlers = {};
  const calls = [];
  await rtk({
    on: (event, handler) => { handlers[event] = handler; },
    exec: async (...args) => {
      calls.push(args);
      return args[1][0] === "--version" ? version : rewrite(...args);
    },
  });
  return { handlers, calls };
}

const event = (command, toolName = "bash") => ({ toolName, input: { command } });

test("enables only when RTK is available and not too old", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  for (const version of [
    { code: 1, stdout: "" },
    { code: 0, stdout: "rtk 0.22.9" },
  ]) {
    const { handlers, calls } = await setup(version);
    assert.equal(handlers.tool_call, undefined);
    assert.deepEqual(calls[0], ["rtk", ["--version"], { timeout: 2000 }]);
  }
  assert.equal(warn.mock.callCount(), 2);
  for (const stdout of ["rtk 0.23.0", "rtk 1.0.0", "unknown version"]) {
    const { handlers } = await setup({ code: 0, stdout });
    assert.equal(typeof handlers.tool_call, "function");
  }
});

test("rewrites successful and advisory results, forwarding the abort signal", async () => {
  for (const code of [0, 3]) {
    const signal = new AbortController().signal;
    const { handlers, calls } = await setup(undefined, async () => ({ code, stdout: "  rtk git status\n" }));
    const call = event("git status");
    await handlers.tool_call(call, { signal });
    assert.equal(call.input.command, "rtk git status");
    assert.deepEqual(calls[1], ["rtk", ["rewrite", "git status"], { timeout: 2000, signal }]);
  }
});

test("passes through failed, killed, empty and throwing rewrites", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  for (const result of [
    { code: 1, stdout: "rtk git status" },
    { code: 0, stdout: "rtk git status", killed: true },
    { code: 0, stdout: " \n" },
    new Error("rewrite failed"),
  ]) {
    const { handlers } = await setup(undefined, async () => {
      if (result instanceof Error) throw result;
      return result;
    });
    const call = event("git status");
    await handlers.tool_call(call, {});
    assert.equal(call.input.command, "git status");
  }
  assert.equal(warn.mock.callCount(), 1);
});

test("skips unrelated, empty, already rewritten and disabled commands", async () => {
  const { handlers, calls } = await setup();
  for (const call of [event("git status", "read"), event(""), event("  "), event(null), event("rtk git status")]) {
    await handlers.tool_call(call, {});
  }
  const previous = process.env.RTK_DISABLED;
  try {
    process.env.RTK_DISABLED = "1";
    const call = event("git status");
    await handlers.tool_call(call, {});
    assert.equal(call.input.command, "git status");
  } finally {
    if (previous === undefined) delete process.env.RTK_DISABLED;
    else process.env.RTK_DISABLED = previous;
  }
  assert.equal(calls.length, 1);
});
