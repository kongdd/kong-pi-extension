import assert from "node:assert/strict";
import { on, once, EventEmitter } from "node:events";
import net from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import vscodeContext from "../src/pi-vscode-context.ts";

function setup() {
  const handlers = {}, commands = {}, tools = {}, messages = [], widgets = [], notifications = [];
  const updates = new EventEmitter();
  let editor = "draft";
  const ctx = { hasUI: true, ui: {
    theme: { fg: (color, text) => `${color}:${text}` },
    setWidget: (key, widget, options) => {
      widgets.push([key, widget().render(), options]);
      updates.emit("widget");
    },
    getEditorText: () => editor,
    setEditorText: (text) => { editor = text; updates.emit("editor"); },
    notify: (...args) => notifications.push(args),
  } };
  vscodeContext({
    on: (name, handler) => { handlers[name] = handler; },
    registerCommand: (name, command) => { commands[name] = command; },
    registerTool: (tool) => { tools[tool.name] = tool; },
    sendMessage: async (message) => { messages.push(message); },
  });
  return { handlers, commands, tools, messages, widgets, notifications, updates, ctx, editor: () => editor };
}

const noLink = "Not connected to VSCode. Run pi in a VSCode integrated terminal.";

async function readFrame(socket) {
  let buffer = "";
  for await (const [chunk] of on(socket, "data")) {
    buffer += chunk;
    const end = buffer.indexOf("\n");
    if (end !== -1) return JSON.parse(buffer.slice(0, end));
  }
}

test("stays silent without a bridge and reports unavailable context", async (t) => {
  const port = process.env.PI_VSCODE_PORT;
  delete process.env.PI_VSCODE_PORT;
  t.after(() => { if (port !== undefined) process.env.PI_VSCODE_PORT = port; });
  const s = setup();
  await s.handlers.session_start({}, { ...s.ctx, hasUI: false });
  await s.handlers.session_start({}, s.ctx);
  assert.deepEqual(s.widgets, []);
  assert.equal(await s.handlers.before_agent_start({}, s.ctx), undefined);
  assert.equal((await s.tools.vscode_context.execute()).content[0].text, noLink);
  assert.deepEqual((await s.tools.open_in_editor.execute(null, { path: "a" })).details, { via: "socket", sent: false });
  await s.commands.vscode.handler("", s.ctx);
  assert.deepEqual(s.notifications, [[noLink, "warning"]]);
});

test("handles bridge messages, context injection and editor requests", async (t) => {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = process.env.PI_VSCODE_PORT;
  process.env.PI_VSCODE_PORT = String(server.address().port);
  const exitListeners = new Set(process.listeners("exit"));
  const s = setup();
  const connected = once(server, "connection");
  await s.handlers.session_start({}, s.ctx);
  const [socket] = await connected;
  const stop = process.listeners("exit").find((listener) => !exitListeners.has(listener));
  t.after(async () => {
    stop();
    process.removeListener("exit", stop);
    socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    if (port === undefined) delete process.env.PI_VSCODE_PORT;
    else process.env.PI_VSCODE_PORT = port;
  });
  assert.deepEqual(s.widgets[0], ["vscode", ["vscode: connecting…"], { placement: "aboveEditor" }]);

  const a = join("project", "a.ts"), b = join("project", "b.ts");
  const data = {
    activeFile: a,
    openFiles: [{ path: a, active: true, dirty: true }, { path: b, active: false, dirty: false }],
    selection: { path: a, languageId: "ts", cursorLine: 4, selections: [
      { startLine: 3, endLine: 4, text: "const x = 1;", truncated: true },
      { startLine: 7, endLine: 7, text: "x;", truncated: false },
    ] },
  };
  const frame = JSON.stringify({ type: "context", data });
  socket.write("invalid json\n" + frame.slice(0, 20));
  const updated = once(s.updates, "widget");
  socket.write(frame.slice(20) + "\n");
  await updated;
  assert.deepEqual(s.widgets.at(-1)[1], ["accent:vscode: a.ts L3-4, L7"]);

  const injected = await s.handlers.before_agent_start({}, s.ctx);
  assert.equal(injected.message.display, false);
  assert.match(injected.message.content, /Selected lines 3-4 \(truncated\):\n```ts\nconst x = 1;/);
  assert.match(injected.message.content, /Selected line 7:/);
  assert.equal(await s.handlers.before_agent_start({}, s.ctx), undefined);
  await s.commands["vscode-auto"].handler("off", s.ctx);
  assert.equal(await s.handlers.before_agent_start({}, s.ctx), undefined);
  await s.commands["vscode-auto"].handler(" ON ", s.ctx);
  assert.deepEqual(await s.handlers.before_agent_start({}, s.ctx), injected);

  const markdown = (await s.tools.vscode_context.execute()).content[0].text;
  assert.ok(markdown.includes(`\`${a}\` (active, unsaved)`));
  assert.ok(markdown.includes(`\`${b}\``));
  assert.match(markdown, /lines 3-4 \(truncated\)/);
  await s.commands.vscode.handler("", s.ctx);
  assert.equal(s.messages[0].display, true);
  assert.ok(s.messages[0].content.endsWith(markdown));

  const editorUpdate = once(s.updates, "editor");
  socket.write(JSON.stringify({ type: "inject", text: "@a.ts" }) + "\n");
  await editorUpdate;
  assert.equal(s.editor(), "draft @a.ts");
  socket.setEncoding("utf8");
  const received = readFrame(socket);
  const result = await s.tools.open_in_editor.execute(null, { path: "a.ts", line: 3, endLine: 4, column: 2 });
  assert.equal(result.content[0].text, "Opened a.ts:3 in VSCode.");
  assert.deepEqual(await received, { type: "open", path: "a.ts", line: 3, endLine: 4, column: 2 });
});
