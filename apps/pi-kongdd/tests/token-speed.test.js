import assert from "node:assert/strict";
import { test } from "node:test";
import tokenSpeed from "../src/token-speed.ts";

function setup() {
  const handlers = {};
  const statuses = [];
  const ctx = {
    ui: {
      theme: { fg: (color, text) => `${color}:${text}` },
      setStatus: (key, text) => statuses.push([key, text]),
    },
  };
  tokenSpeed({ on: (event, handler) => { handlers[event] = handler; } });
  const delta = (type, text) => handlers.message_update({ assistantMessageEvent: { type, delta: text } }, ctx);
  return { handlers, statuses, ctx, delta };
}

test("samples streamed text, thinking and tool calls with throttled updates", (t) => {
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const { statuses, delta } = setup();

  delta("text_delta", "a".repeat(40));
  now = 1499;
  delta("thinking_delta", "b".repeat(20));
  assert.deepEqual(statuses, []);
  now = 1500;
  delta("toolcall_delta", "c".repeat(40));
  assert.deepEqual(statuses, [["token-speed", "accent:50.0 t/s"]]);
  now = 1600;
  delta("text_delta", "d".repeat(20));
  assert.equal(statuses.length, 1);
  now = 1800;
  delta("text_delta", "");
  assert.deepEqual(statuses.at(-1), ["token-speed", "success:37.5 t/s"]);
});

test("forces a final update and resets between assistant messages", (t) => {
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const { handlers, statuses, ctx, delta } = setup();

  handlers.session_start({}, ctx);
  delta("text_delta", "a".repeat(8));
  now = 1200;
  handlers.message_end({ message: { role: "user" } }, ctx);
  assert.deepEqual(statuses, [["token-speed", undefined]]);
  handlers.message_end({ message: { role: "assistant" } }, ctx);
  assert.deepEqual(statuses.at(-1), ["token-speed", "error:10.0 t/s"]);
  handlers.message_start({ message: { role: "user" } }, ctx);
  assert.equal(statuses.length, 2);
  handlers.message_start({ message: { role: "assistant" } }, ctx);
  assert.deepEqual(statuses.at(-1), ["token-speed", undefined]);
  handlers.message_end({ message: { role: "assistant" } }, ctx);
  assert.equal(statuses.length, 3);
});

test("ignores unrelated stream events and colors the warning threshold", (t) => {
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const { handlers, statuses, ctx, delta } = setup();
  handlers.message_update({ assistantMessageEvent: { type: "text_start" } }, ctx);
  delta("text_delta", "a".repeat(30));
  now = 1500;
  handlers.message_end({ message: { role: "assistant" } }, ctx);
  assert.deepEqual(statuses, [["token-speed", "warning:15.0 t/s"]]);
});
