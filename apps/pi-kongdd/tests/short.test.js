import assert from "node:assert/strict";
import { test } from "node:test";
import short from "../src/short.ts";

function setup(idle = true) {
  const handlers = {};
  const commands = {};
  const messages = [];
  const notices = [];
  short({
    on: (event, handler) => { handlers[event] = handler; },
    registerCommand: (name, command) => { commands[name] = command.handler; },
    sendUserMessage: async (...args) => { messages.push(args); },
  });
  const ctx = { isIdle: () => idle, ui: { notify: (...args) => notices.push(args) } };
  return { handlers, command: commands.short, messages, notices, ctx };
}

test("injects the reminder by default and toggles it without sending messages", async () => {
  const { handlers, command, messages, notices, ctx } = setup();
  const event = { systemPrompt: "original" };
  const prompt = handlers.before_agent_start(event).systemPrompt;
  assert.match(prompt, /^original\n\n输出要极其克制/);
  await command(" OFF ", ctx);
  assert.equal(handlers.before_agent_start(event), undefined);
  await command("On", ctx);
  assert.equal(handlers.before_agent_start(event).systemPrompt, prompt);
  assert.deepEqual(notices, [["短答系统提示：关", "info"], ["短答系统提示：开", "info"]]);
  assert.deepEqual(messages, []);
});

test("warns on empty input and sends trimmed questions with the reminder", async () => {
  const { handlers, command, messages, notices, ctx } = setup();
  await command("  ", ctx);
  assert.deepEqual(notices, [["用法：/short on|off | /short <问题>", "warning"]]);
  await command("  explain this  ", ctx);
  const reminder = handlers.before_agent_start({ systemPrompt: "" }).systemPrompt;
  assert.deepEqual(messages, [[`explain this${reminder}`, { deliverAs: undefined }]]);
});

test("queues questions as steering messages when busy, even if injection is off", async () => {
  const { command, messages, ctx } = setup(false);
  await command("off", ctx);
  await command("question", ctx);
  assert.match(messages[0][0], /^question\n\n输出要极其克制/);
  assert.deepEqual(messages[0][1], { deliverAs: "steer" });
});
