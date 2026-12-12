import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { resetCapabilitiesCache, visibleWidth } from "@earendil-works/pi-tui";

const dir = mkdtempSync(join(tmpdir(), "clipimg-test-"));
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGPYfMYEiBggFAAxngbNogDDjAAAAABJRU5ErkJggg==", "base64");
const originalEnv = { ...process.env };
process.env.PI_CODING_AGENT_DIR = dir;
const { default: clipimg } = await import("../src/clipimg.ts");
after(() => {
  process.env.PATH = originalEnv.PATH;
  if (originalEnv.WIN_SSH_HOST === undefined) delete process.env.WIN_SSH_HOST;
  else process.env.WIN_SSH_HOST = originalEnv.WIN_SSH_HOST;
  if (originalEnv.PI_CODING_AGENT_DIR === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalEnv.PI_CODING_AGENT_DIR;
  rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const handlers = {};
  const commands = {};
  const notices = [];
  const widgets = [];
  const messages = [];
  let renderMessage;
  clipimg({
    on: (name, handler) => { handlers[name] = handler; },
    registerCommand: (name, command) => { commands[name] = command.handler; },
    registerShortcut: () => {},
    registerMessageRenderer: (_, render) => { renderMessage = render; },
    sendMessage: (...args) => messages.push(args),
  });
  const ctx = { ui: {
    notify: (...args) => notices.push(args),
    setWidget: (...args) => widgets.push(args),
  } };
  return { handlers, command: commands.clipboard_image, notices, widgets, messages, ctx, renderMessage };
}

test("missing image previews stay within the terminal width", t => {
  const protocol = process.env.PI_IMAGE_PROTOCOL;
  t.after(() => {
    if (protocol === undefined) delete process.env.PI_IMAGE_PROTOCOL;
    else process.env.PI_IMAGE_PROTOCOL = protocol;
    resetCapabilitiesCache();
  });
  process.env.PI_IMAGE_PROTOCOL = "kitty";
  resetCapabilitiesCache();
  const files = [{ path: join(dir, "missing-preview.png"), kb: 1 }];
  const component = setup().renderMessage(
    { content: "", details: { files } }, { outputPad: 0 }, { fg: (_, text) => text },
  );
  assert.match(component.render(40)[0], /图片无法预览/);
  for (const width of [2, 40, 80]) {
    assert.ok(component.render(width).every(line => visibleWidth(line) <= width));
  }
});

test("context loads valid PNGs in order and leaves unrelated messages unchanged", () => {
  const { handlers } = setup();
  const valid = join(dir, "valid.png");
  const invalid = join(dir, "invalid.png");
  const oversized = join(dir, "oversized.png");
  writeFileSync(valid, png);
  writeFileSync(invalid, "not a png");
  writeFileSync(oversized, Buffer.concat([png, Buffer.alloc(18 * 1024 * 1024)]));
  const unrelated = { role: "user", content: "hello" };
  const noFiles = { role: "custom", customType: "clipboard_image", content: "empty" };
  const message = {
    role: "custom", customType: "clipboard_image", content: "caption",
    details: { files: [valid, invalid, join(dir, "missing"), oversized, valid].map((path) => ({ path })) },
  };
  const result = handlers.context({ messages: [unrelated, noFiles, message] }).messages;
  assert.equal(result[0], unrelated);
  assert.equal(result[1], noFiles);
  assert.deepEqual(result[2].content, [
    { type: "text", text: "caption" },
    ...Array.from({ length: 2 }, () => ({ type: "image", data: png.toString("base64"), mimeType: "image/png" })),
  ]);
  assert.equal(message.content, "caption");
  const blocks = [{ type: "text", text: "existing" }];
  assert.deepEqual(handlers.context({ messages: [{ ...message, content: blocks }] }).messages[0].content.slice(0, 1), blocks);
});

test("validates clear commands without changing pending images", async () => {
  const { command, notices, widgets, ctx } = setup();
  for (const spec of ["wrong", "clear a", "clear 2-1", "clear 1-999999999"]) await command(spec, ctx);
  assert.deepEqual(notices.map(([message]) => message), [
    "clipboard_image：参数无效", "clipboard_image：序号格式无效",
    "clipboard_image：序号范围无效", "clipboard_image：序号无效：1,999999999",
  ]);
  assert.equal(widgets.length, 0);
  await command("clear", ctx);
  assert.deepEqual(notices.at(-1), ["没有待发送图片", "info"]);
});

test("captures, selectively clears, and sends pending images only for interactive input", { skip: process.platform === "win32" }, async () => {
  const source = join(dir, "source.png");
  const executable = join(dir, "clipboard-image");
  writeFileSync(source, png);
  const quotedSource = `'${source.replaceAll("'", "'\\''")}'`;
  writeFileSync(executable, `#!/bin/sh\ncp ${quotedSource} "$2"\n`);
  chmodSync(executable, 0o755);
  process.env.PATH = `${dir}:${originalEnv.PATH}`;
  delete process.env.WIN_SSH_HOST;
  const { handlers, command, notices, widgets, messages, ctx } = setup();
  for (let i = 0; i < 3; i++) {
    await command("", ctx);
    assert.deepEqual(notices.at(-2), ["saving...", "info"]);
    assert.match(notices.at(-1)[0], /^saving used \d+\.\d{2}s$/);
    assert.equal(notices.at(-1)[1], "info");
  }
  assert.deepEqual(handlers.input({ source: "extension", text: "ignored" }, ctx), { action: "continue" });
  await command("clear 1, 3-3, 1", ctx);
  assert.deepEqual(notices.at(-1), ["已删除第 1,3 张图片", "info"]);
  const existing = { type: "image", data: "existing", mimeType: "image/png" };
  assert.deepEqual(handlers.input({ source: "interactive", text: "hello", images: [existing] }, ctx), { action: "handled" });
  const [sent, options] = messages[0];
  assert.deepEqual(sent.content, [{ type: "text", text: "hello" }, existing]);
  assert.deepEqual(options, { triggerTurn: true });
  assert.equal(sent.details.files.length, 1);
  assert.deepEqual(readFileSync(sent.details.files[0].path), png);
  assert.equal(widgets.at(-1)[1], undefined);
  const corrupt = Buffer.from(png);
  corrupt[42] ^= 1; // IDAT 数据损坏，文件头尾和长度不变。
  for (const invalid of [Buffer.alloc(0), corrupt]) {
    writeFileSync(source, invalid);
    notices.length = 0;
    await command("", ctx);
    assert.deepEqual(notices, [["saving...", "info"], ["clipboard_image：图片数据无效", "error"]]);
    assert.deepEqual(handlers.input({ source: "interactive", text: "again" }, ctx), { action: "continue" });
  }

  rmSync(source);
  notices.length = 0;
  await command("", ctx);
  assert.deepEqual(notices.map(([, level]) => level), ["info", "error"]);
  assert.equal(notices[0][0], "saving...");
  assert.deepEqual(handlers.input({ source: "interactive", text: "again" }, ctx), { action: "continue" });
});
