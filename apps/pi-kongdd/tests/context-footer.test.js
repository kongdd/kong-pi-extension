import assert from "node:assert/strict";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { visibleWidth } from "@earendil-works/pi-tui";
import contextFooter from "../src/context-footer.ts";

function setup(overrides = {}) {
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
  contextFooter({ on: (event, handler) => { handlers[event] = handler; }, getThinkingLevel: () => "off" });
  handlers.session_start({}, ctx);
  return {
    ctx, statuses, colors,
    create: () => factory?.({ requestRender: () => { renders++; } }, { fg: (color, text) => { colors.push([color, text]); return text; } }, footer),
    branchChange: () => branchChange(),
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
  assert.match(lines[1], /^CH50\.0% \$0\.015 10k\/200k\s+model • thinking off$/);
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
  state.statuses.set("auto-model", "routed model");
  state.statuses.set("a", "first\nstatus");
  const component = state.create();
  const lines = component.render(80);
  assert.match(lines[1], /\?\/100k.*routed model$/);
  assert.deepEqual(state.colors.find(([, text]) => text === "?/100k"), ["error", "?/100k"]);
  assert.equal(lines[2], "first status ◉ 💁speaking... 1.5× 🐴 ⚡FULL last status");
  state.colors.length = 0;
  state.ctx.getContextUsage = () => ({ tokens: 0, percent: 71 });
  state.statuses.delete("auto-model");
  assert.match(component.render(80)[1], /auto-model: 待路由$/);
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
