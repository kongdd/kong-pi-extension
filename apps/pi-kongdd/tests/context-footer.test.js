import assert from "node:assert/strict";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import contextFooter from "../src/context-footer.ts";

function setup(overrides = {}, exec = async () => ({ code: 0, stdout: "" })) {
  const handlers = {};
  const colors = [];
  const statuses = new Map();
  let factory;
  let branchChange;
  let renders = 0;
  let disposed = false;
  const ctx = {
    mode: "tui",
    cwd: join(process.env.HOME || process.env.USERPROFILE || "/tmp", "project"),
    model: { id: "model", provider: "provider", reasoning: true, contextWindow: 200000 },
    modelRegistry: { isUsingOAuth: () => false },
    getContextUsage: () => ({ tokens: 10000, contextWindow: 200000, percent: 5 }),
    sessionManager: { getEntries: () => [], getSessionName: () => "session" },
    ui: { setFooter: (value) => { factory = value; } },
    ...overrides,
  };
  const footer = {
    onBranchChange: (callback) => { branchChange = callback; return () => { disposed = true; }; },
    getExtensionStatuses: () => statuses,
    getAvailableProviderCount: () => 2,
    getGitBranch: () => "main",
  };
  contextFooter({ exec, on: (event, handler) => { handlers[event] = handler; }, getThinkingLevel: () => "off" });
  handlers.session_start({}, ctx);
  return {
    ctx, statuses, colors,
    create: () => factory?.({ requestRender: () => { renders++; } }, { fg: (color, text) => { colors.push([color, text]); return text; } }, footer),
    branchChange: () => branchChange(),
    settle: () => handlers.agent_settled({}, ctx),
    get renders() { return renders; },
    get disposed() { return disposed; },
  };
}

const message = (input, output, cacheRead, cacheWrite, total) => ({
  type: "message", message: { role: "assistant", usage: { input, output, cacheRead, cacheWrite, cost: { total } } },
});

test("registers only in TUI and manages branch updates", () => {
  assert.equal(setup({ mode: "rpc" }).create(), undefined);
  const state = setup();
  const component = state.create();
  state.branchChange();
  assert.equal(state.renders, 1);
  component.dispose();
  assert.equal(state.disposed, true);
});

const nextTick = () => new Promise((resolve) => setImmediate(resolve));

test("refreshes Git totals in the background, never during render", async () => {
  const calls = [];
  const state = setup({}, (cmd, args, options) => new Promise((resolve) => {
    calls.push({ cmd, args, options, resolve });
  }));
  const component = state.create();
  assert.equal(calls[0].cmd, "git");
  assert.ok(calls[0].args.includes("HEAD"));
  assert.equal(calls[0].options.cwd, state.ctx.cwd);
  assert.doesNotMatch(component.render(100)[0], /files:/);
  calls[0].resolve({ code: 0, stdout: "700\t500\ta.ts\n100\t100\tb.ts\n-\t-\tc.png\n" });
  await nextTick();
  assert.equal(state.renders, 1);
  assert.match(component.render(100)[0], /\(main\) 3 files: \+800 -600 • session$/);
  assert.ok(state.colors.some(([color, text]) => color === "success" && text === "+800"));
  assert.ok(state.colors.some(([color, text]) => color === "error" && text === "-600"));
  assert.equal(calls.length, 1);
  assert.equal(state.settle(), undefined);
  assert.match(component.render(100)[0], /3 files:/);
  calls[1].resolve({ code: 0, stdout: "" });
  await nextTick();
  assert.doesNotMatch(component.render(100)[0], /files:/);
  component.dispose();
});

test("shortens long paths before clipping Git stats, even with a session name", async () => {
  const cwd = join(tmpdir(), "long-parent-directory", "项目");
  const state = setup({ cwd }, async () => ({ code: 0, stdout: "800\t600\ta\n" }));
  const component = state.create();
  await nextTick();
  const stats = "1 files: +800 -600";
  for (const expected of [`…${sep}项目 (main) ${stats}`, `项目 (main) ${stats}`, stats]) {
    assert.equal(component.render(visibleWidth(expected))[0], expected);
  }
  for (let width = visibleWidth(stats); width <= 90; width++) {
    const header = component.render(width)[0];
    assert.ok(visibleWidth(header) <= width);
    assert.ok(header.includes(stats));
  }
  component.dispose();
});

test("ignores stale Git results, non-repositories and disposed footers", async () => {
  const requests = [];
  const state = setup({}, (_cmd, _args, { signal }) => new Promise((resolve) => {
    requests.push({ signal, resolve });
  }));
  const component = state.create();
  state.settle();
  assert.ok(requests[0].signal.aborted);
  requests[1].resolve({ code: 128, stdout: "" });
  requests[0].resolve({ code: 0, stdout: "2\t1\ta.ts\n" });
  await nextTick();
  assert.doesNotMatch(component.render(100)[0], /files:/);
  state.branchChange();
  component.dispose();
  assert.ok(requests[2].signal.aborted);
  state.settle();
  assert.equal(requests.length, 3);
});

test("shows only the latest cache hit rate and total cost before context", (t) => {
  const home = process.env.HOME;
  process.env.HOME = tmpdir();
  t.after(() => {
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
  });
  const state = setup();
  state.ctx.modelRegistry.isUsingOAuth = () => true;
  state.ctx.sessionManager.getEntries = () => [
    message(1000, 200, 3000, 1000, 0.01),
    { type: "message", message: { role: "user" } },
    message(1000, 300, 1000, 0, 0.005),
  ];
  const lines = state.create().render(120);
  assert.equal(lines[0], `~${sep}project (main) • session`);
  assert.equal(lines[1], "CH50.0% $0.015 10k/200k model • thinking off");
});

test("adds worker costs separately without changing cache hit or master cost", () => {
  const state = setup();
  state.ctx.sessionManager.getEntries = () => [
    message(100, 20, 100, 0, 0.015),
    { type: "custom", customType: "subagent-cost", data: 0.01 },
    { type: "custom", customType: "subagent-cost", data: 0.032 },
  ];
  assert.match(state.create().render(120)[1], /^CH50\.0% \$0\.015 \(\+\$0\.042\) /);
});

test("distinguishes zero cache hits from missing usage", () => {
  const state = setup();
  const component = state.create();
  assert.match(component.render(80)[1], /^10k\/200k /);
  state.ctx.sessionManager.getEntries = () => [message(1000, 200, 0, 0, 0)];
  assert.match(component.render(80)[1], /^CH0\.0% 10k\/200k /);
});

test("handles unknown context, thresholds, auto routing and sorted statuses", () => {
  const state = setup({ model: { id: "auto-model", provider: "jev", contextWindow: 100000 } });
  state.ctx.getContextUsage = () => ({ tokens: null, percent: 91 });
  state.statuses.set("z", " last  status ");
  state.statuses.set("friday", "◉ Friday speaking... 1.5×");
  state.statuses.set("ponytail", "○ 🐴 ponytail: ⚡ FULL");
  state.statuses.set("auto-model", "auto (easy gpt-5.6-luna)·low");
  state.statuses.set("a", "first\nstatus");
  const component = state.create();
  const lines = component.render(80);
  assert.match(lines[1], /\?\/100k.*auto \(easy gpt-5\.6-luna\)·low$/);
  assert.deepEqual(state.colors.find(([, text]) => text === "?/100k"), ["error", "?/100k"]);
  assert.equal(lines[2], "first status ◉ 💁speaking... 1.5× 🐴 ⚡FULL last status");
  state.colors.length = 0;
  state.ctx.getContextUsage = () => ({ tokens: 0, percent: 71 });
  state.statuses.delete("auto-model");
  assert.match(component.render(80)[1], /auto \(待路由\)$/);
  assert.deepEqual(state.colors.find(([, text]) => text === "0/100k"), ["warning", "0/100k"]);
});

test("keeps each ponytail icon next to its mode", () => {
  const state = setup();
  const component = state.create();
  for (const [icon, mode] of [["🌿", "LITE"], ["⚡", "FULL"], ["🔥", "ULTRA"]]) {
    state.statuses.set("ponytail", `● 🐴 ponytail: ${icon} ${mode}`);
    assert.equal(component.render(80)[2], `🐴 ${icon}${mode}`);
  }
});

test("constrains all lines to the available width", () => {
  const state = setup();
  state.statuses.set("extra", "a long extension status");
  for (const width of [0, 5, 15]) {
    for (const line of state.create().render(width)) {
      assert.ok(visibleWidth(line) <= width, `width ${width}: ${line}`);
    }
  }
});
