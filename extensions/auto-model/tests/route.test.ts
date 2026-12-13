import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import {
  getAgentDir, initTheme, ModelRegistry, ModelRuntime,
  type ExtensionAPI, type ExtensionCommandContext, type ExtensionVirtualModel, type ModelRouteRequest,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import autoModel from "../index";
import { setClassifierKey } from "../classifier-key";

const agentDir = process.env.PI_CODING_AGENT_DIR;
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pi-auto-model-"));
  process.env.PI_CODING_AGENT_DIR = root;
});

afterEach(() => {
  if (agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = agentDir;
  rmSync(root, { recursive: true, force: true });
});

function setup(choice: string | Error, trusted = true, confidence = 0.95) {
  let model!: ExtensionVirtualModel;
  const statuses: (string | undefined)[] = [];
  const prompts: string[] = [];
  let command!: Parameters<ExtensionAPI["registerCommand"]>[1];
  const activated: string[] = [];
  const hardProviders: string[] = [];
  const handlers: Record<string, (event: unknown, ctx: ExtensionCommandContext) => void> = {};
  const pi = {
    on(name: string, handler: typeof handlers[string]) { handlers[name] = handler; },
    events: {
      emit(name: string, provider: string) {
        assert.equal(name, "auto-model:hard-provider");
        hardProviders.push(provider);
      },
    },
    async setModel({ provider, id }: { provider: string; id: string }) {
      activated.push(`${provider}/${id}`);
      return true;
    },
    registerCommand(name: string, value: typeof command) {
      assert.equal(name, "auto-model");
      command = value;
    },
    registerVirtualModel(value: ExtensionVirtualModel) { model = value; },
  };
  autoModel(pi as unknown as ExtensionAPI);
  const ctx = {
    cwd: root,
    isProjectTrusted: () => trusted,
    model,
    modelRegistry: {
      find: (provider: string, id: string) => ({ provider, id, reasoning: true }),
      getAvailable: () => [
        { ...model, api: "pi-virtual" },
        { provider: "acme", id: "fast", reasoning: true },
        { provider: "acme", id: "smart", reasoning: true },
      ],
      getAvailableOfType: () => [{ provider: "router", id: "vendor/decision" }],
      findOfType: () => ({}),
      classify(_model: unknown, context: { state: { prompt: string } }) {
        prompts.push(context.state.prompt);
        if (choice instanceof Error) throw choice;
        const simple = choice === "simple" ? confidence : 1 - confidence;
        const probabilities = { simple, complex: 1 - simple };
        return { stopReason: "stop", answers: { complexity: { type: "choice", choice, probabilities } } };
      },
    },
    ui: { notify() {}, setStatus: (_key: string, text?: string) => statuses.push(text) },
  } as unknown as ExtensionCommandContext;

  const configure = async (...answers: (string | undefined | (() => string))[]) => {
    ctx.ui.select = async (_title, options) => {
      const next = answers.shift();
      const answer = typeof next === "function" ? next() : next;
      if (!answer) return;
      const match = options.find((option) => option.startsWith(answer));
      assert.ok(match, `Missing option: ${answer}`);
      return match;
    };
    await command.handler("", ctx);
    assert.equal(answers.length, 0);
  };
  const route = (overrides: Partial<ModelRouteRequest> = {}) => model.route({
    reason: "user",
    model: ctx.model!,
    thinkingLevel: "off",
    messages: [
      { role: "user", content: "Earlier message", timestamp: 0 },
      { role: "user", content: "Latest question", timestamp: 1 },
    ],
    ...overrides,
  }, ctx);
  return { route, prompts, statuses, configure, ctx, activated, handlers, hardProviders };
}

for (const [choice, confidence, tier, id, effort] of [
  ["simple", 0.8, "easy", "gpt-5.6-luna", "low"],
  ["simple", 0.799, "hard", "gpt-6.2-sol", "high"],
  ["complex", 0.99, "hard", "gpt-6.2-sol", "high"],
  ["simple", NaN, "fallback", "gpt-6.2-sol", "high"],
  [new Error("Jev unavailable"), 0, "fallback", "gpt-6.2-sol", "high"],
] as const) {
  test(`routes ${choice} (${confidence}) to ${tier}`, async () => {
    const { route, prompts, statuses } = setup(choice, true, confidence);
    const selected = await route();
    assert.equal(selected.model.id, id);
    assert.equal(selected.thinkingLevel, effort);
    assert.deepEqual(statuses, [`auto (${tier} ${id})·${effort}`]);
    assert.deepEqual(prompts, ["Latest question"]);
  });
}

const user = (content: string) => ({ role: "user" as const, content, timestamp: 1 });

test("short confirmations reuse the previous route, but new work is classified", async () => {
  const previous = await setup("simple").route();
  const { route, prompts, statuses } = setup("complex");
  for (const text of ["继续", " 就这么改。", "Go ahead!"]) {
    assert.deepEqual(await route({ previous, messages: [user(text)] }), previous);
    assert.equal(statuses.at(-1), "auto (easy gpt-5.6-luna)·low");
  }
  const task = "继续排查内存泄漏";
  const next = await route({ previous, messages: [user(task)] });
  assert.equal(next.model.id, "gpt-6.2-sol");
  assert.deepEqual(prompts, [task]);
});

test("a follow-up never revives a model removed from the configuration", async () => {
  const { route, prompts } = setup("simple");
  const previous = await route();
  writeFileSync(join(root, "auto-model.json"), '{"simple":{"model":"acme/fast"}}');
  const next = await route({ previous, messages: [user("继续")] });
  assert.equal(next.model.id, "gpt-6.2-sol");
  assert.equal(prompts.length, 1);
});

test("images bypass the classifier and a missing classifier is a distinct fallback", async () => {
  const { ctx, route, prompts, statuses } = setup("simple");
  const previous = await setup("simple").route();
  await route({ previous, messages: [{
    role: "user", timestamp: 1,
    content: [{ type: "text", text: "继续" }, { type: "image", data: "", mimeType: "image/png" }],
  }] });
  Object.assign(ctx.modelRegistry, { findOfType: () => undefined });
  await route();
  assert.deepEqual(prompts, []);
  assert.deepEqual(statuses, ["auto (hard gpt-6.2-sol)·high", "auto (fallback gpt-6.2-sol)·high"]);
});

test("classifier aborts show fallback, but user cancellation stops routing", async () => {
  const { ctx, route, statuses } = setup("simple");
  Object.assign(ctx.modelRegistry, { classify: () => ({ stopReason: "aborted", answers: {} }) });
  assert.equal((await route()).model.id, "gpt-6.2-sol");
  assert.deepEqual(statuses, ["auto (fallback gpt-6.2-sol)·high"]);
  await assert.rejects(async () => route({ signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.equal(statuses.length, 1);
});

test("edits both tiers and saves once when Esc closes the menu", async () => {
  initTheme("dark", false);
  const { ctx, configure, route } = setup("complex");
  const path = join(root, "auto-model.json");
  const inputs = [
    ["\r"], [..."fast\r"],
    ["\x1b[B", "\r"], [..."smart\r"],
    ["\x13", "\x1b"],
  ];
  Object.assign(ctx, { mode: "tui" });
  Object.assign(ctx.ui, {
    custom(factory: (...args: unknown[]) => Component) {
      const keys = inputs.shift();
      assert.ok(keys);
      assert.equal(existsSync(path), false);
      let result: string | undefined;
      let closed = false;
      const list = factory(null, null, null, (id: string) => { result = id; closed = true; });
      for (const key of keys) {
        assert.equal(closed, false);
        list.handleInput!(key);
      }
      assert.equal(closed, true);
      return result;
    },
  });
  await configure("high", "medium");
  assert.equal(inputs.length, 0);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
    simple: { model: "acme/fast", effort: "high" },
    complex: { model: "acme/smart", effort: "medium" },
  });
  const selected = await route();
  assert.equal(selected.model.id, "smart");
  assert.equal(selected.thinkingLevel, "medium");
});

test("the classifier key is masked, stored globally and available without reloading", async () => {
  assert.equal(getAgentDir(), root);
  initTheme("dark", false);
  const { ctx, configure } = setup("simple");
  const registry = new ModelRegistry(await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false }));
  Object.assign(ctx, { mode: "tui", modelRegistry: registry });
  mkdirSync(join(root, ".pi"));
  const project = join(root, ".pi", "auto-model.json");
  const config = '{"classifier":"openrouter/typesafe/jev-1.13"}';
  writeFileSync(project, config);
  const down = "\x1b[B";
  const secret = "test-only-api-key";
  const inputs = [[down, down, down, "\r"], [`\x1b[200~${secret}\x1b[201~`, "\r"], ["\x1b"]];
  const display: string[] = [];
  Object.assign(ctx.ui, {
    notify: (text: string) => display.push(text),
    custom(factory: (...args: unknown[]) => Component) {
      let result: string | undefined;
      const theme = { fg: (_color: string, text: string) => text };
      const component = factory(null, theme, null, (value: string) => { result = value; });
      for (const key of inputs.shift()!) {
        display.push(...component.render(100));
        component.handleInput!(key);
      }
      return result;
    },
  });
  await configure();
  assert.equal(inputs.length, 0);
  assert.ok(display.some((line) => line.includes("•".repeat(secret.length))));
  assert.ok(!display.join("\n").includes(secret));
  assert.equal(readFileSync(project, "utf8"), config);
  assert.equal(existsSync(join(root, "auto-model.json")), false);
  assert.equal(JSON.parse(readFileSync(join(root, "auth.json"), "utf8")).openrouter.key, secret);
  assert.equal(await registry.getApiKeyForProvider("openrouter"), secret);
});

test("cancelling or declining replacement leaves the provider login intact", async () => {
  assert.equal(getAgentDir(), root);
  const { ctx } = setup("simple");
  const path = join(root, "auth.json");
  const original = JSON.stringify({ typesafe: { type: "api_key", key: "existing-test-key" } });
  writeFileSync(path, original);
  let confirmations = 0;
  Object.assign(ctx.modelRegistry, {
    getProviderAuthStatus: () => ({ configured: true, source: "stored" }),
    getProvider: () => ({ auth: { apiKey: { login() {} } } }),
  });
  ctx.ui.confirm = async () => { confirmations++; return false; };
  for (const input of [undefined, "", "!command", "$VARIABLE", "replacement-test-key"]) {
    Object.assign(ctx.ui, { custom: async () => input });
    await setClassifierKey(ctx, "typesafe");
  }
  assert.equal(confirmations, 1);
  assert.equal(readFileSync(path, "utf8"), original);
});

test("announces the configured Hard provider before routing and after edits", async () => {
  mkdirSync(join(root, ".pi"));
  writeFileSync(join(root, ".pi", "auto-model.json"), '{"complex":{"model":"deepseek/chat"}}');
  const { handlers, ctx, hardProviders, prompts, configure } = setup("simple");
  Object.assign(ctx, { mode: "tui" });
  handlers.session_start({}, ctx);
  handlers.model_select({}, ctx);
  Object.assign(ctx, { mode: "rpc" });
  await configure("Hard", "acme/smart", "high");
  assert.deepEqual(hardProviders, ["deepseek", "deepseek", "acme"]);
  assert.deepEqual(prompts, []);
});

test("activating the virtual model does not edit settings", async () => {
  const { ctx, configure, activated } = setup("simple");
  Object.assign(ctx, { model: { provider: "acme", id: "fast" } });
  await configure("Activate");
  assert.deepEqual(activated, ["jev/auto-model"]);
  assert.equal(existsSync(join(root, "auto-model.json")), false);
});

test("closing the menu without edits writes nothing", async () => {
  await setup("simple").configure();
  assert.equal(existsSync(join(root, "auto-model.json")), false);
});

test("save errors allow discarding or retrying without overwriting external edits", async () => {
  const path = join(root, "auto-model.json");
  const breakConfig = () => {
    writeFileSync(path, "{");
    return "acme/fast";
  };
  const restore = () => {
    writeFileSync(path, '{"classifier":"acme/decision"}');
    return "Retry";
  };
  const { configure } = setup("simple");
  await configure("Easy", breakConfig, "medium", undefined, "Discard");
  assert.equal(readFileSync(path, "utf8"), "{");
  rmSync(path);
  await configure("Easy", breakConfig, "medium", undefined, restore);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
    classifier: "acme/decision", simple: { model: "acme/fast", effort: "medium" },
  });
});

test("cancelling effort returns to the menu without losing pending changes", async () => {
  await setup("simple").configure("Classifier", "router/vendor/decision", "Easy", "acme/fast", undefined);
  assert.deepEqual(JSON.parse(readFileSync(join(root, "auto-model.json"), "utf8")), { classifier: "router/vendor/decision" });
});

test("edits only the selected fields in the trusted scope", async () => {
  mkdirSync(join(root, ".pi"));
  const project = join(root, ".pi", "auto-model.json");
  writeFileSync(project, '{"simple":{"effort":"off"}}');
  await setup("complex", false).configure("Classifier", "router/vendor/decision");
  await setup("complex").configure("Hard", "acme/smart", "high");
  assert.deepEqual(JSON.parse(readFileSync(join(root, "auto-model.json"), "utf8")), { classifier: "router/vendor/decision" });
  assert.deepEqual(JSON.parse(readFileSync(project, "utf8")), { simple: { effort: "off" }, complex: { model: "acme/smart" } });
});

test("tool continuations and retries stay on the current physical route", async () => {
  const { route, prompts } = setup("complex");
  const previous = await route();
  const failed = { ...previous, message: {} } as NonNullable<ModelRouteRequest["failed"]>;
  assert.deepEqual(await route({ reason: "continuation", previous }), previous);
  assert.deepEqual(await route({ reason: "retry", failed }), previous);
  assert.equal(prompts.length, 1);
});

test("a routing failure reclassifies the current task instead of retrying the previous provider", async () => {
  const { route, prompts } = setup("simple");
  const previous = await route();
  writeFileSync(join(root, "auto-model.json"), '{"simple":{"model":"acme/fast"}}');
  const next = await route({ reason: "retry", previous, messages: [user("New question")] });
  assert.equal(next.model.provider, "acme");
  assert.equal(next.model.id, "fast");
  assert.deepEqual(prompts, ["Latest question", "New question"]);
});

test("merges trusted project configuration field by field over global settings", async () => {
  mkdirSync(join(root, ".pi"));
  writeFileSync(join(root, "auto-model.json"), '{"simple":{"model":"acme/cheap","effort":"medium"}}');
  writeFileSync(join(root, ".pi", "auto-model.json"), '{"simple":{"effort":"off"}}');
  for (const trusted of [true, false]) {
    const selected = await setup("simple", trusted).route();
    assert.equal(selected.model.provider, "acme");
    assert.equal(selected.model.id, "cheap");
    assert.equal(selected.thinkingLevel, trusted ? "off" : "medium");
  }
});
