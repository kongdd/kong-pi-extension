import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { watchInbox } from "./herdr-inbox.ts";
import { isPng, MAX_PNG } from "./png.ts";
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  allocateImageId,
  Container,
  getCapabilities,
  getCellDimensions,
  getNativeClipboard,
  Image,
  resetCapabilitiesCache,
  Text,
  truncateToWidth,
} from "@earendil-works/pi-tui";

const execFileAsync = promisify(execFile);
const WIDGET_ID = "clipboard_image";
const require = createRequire(import.meta.url);
const THUMB_W = 20;
const THUMB_H = 6;
const DIR = join(getAgentDir(), "media", "clipboard_image");

type Shot = { path: string; kb: number };
type Details = { files?: Shot[] };

type Strip = { data: string; labels: string; count: number };
let worker: Worker | undefined, sequence = 0;
const requests = new Map<number, (strip?: Strip, error?: string) => void>();

function stopPreview(reason = "预览已关闭") {
  const active = worker;
  worker = undefined;
  void active?.terminate();
  for (const done of requests.values()) done(undefined, reason);
  requests.clear();
}

function thumbnailStrip(files: Shot[], columns: number, done: (strip?: Strip, error?: string) => void) {
  if (!worker) {
    const active = new Worker(new URL("./clip-preview.cjs", import.meta.url));
    worker = active;
    active.on("message", ({ id, result, error }) => {
      const callback = requests.get(id);
      requests.delete(id);
      callback?.(result, error);
    });
    active.on("error", error => { if (worker === active) stopPreview(error.message); });
    active.on("exit", () => { if (worker === active) stopPreview(); });
    active.unref();
  }
  requests.set(++sequence, done);
  worker.postMessage({ id: sequence, files, columns, cell: getCellDimensions(), heightCells: THUMB_H, widthCells: THUMB_W });
}

/** 一个图片块占六行，标签独占一行；占位行不能套 Box 填充背景。 */
class Thumbnails {
  private imageId = allocateImageId();
  private cache?: { width: number; protocol: string | null; lines: string[] };

  private images: Shot[];
  private theme: Theme;

  private redraw?: () => void;
  constructor(images: Shot[], theme: Theme, redraw?: () => void) {
    this.redraw = redraw;
    this.images = images;
    this.theme = theme;
  }

  invalidate() {
    this.cache = undefined;
  }

  render(width: number): string[] {
    const protocol = getCapabilities().images;
    if (this.cache?.width === width && this.cache.protocol === protocol) return this.cache.lines;
    const footer = (text: string) => this.theme.fg("muted", truncateToWidth(text, width));
    const lines = [footer(`[${this.images.length} 张图片]`), ""];
    const frame = this.cache = { width, protocol, lines };
    if (protocol && width > 2) {
      const columns = Math.min(512, width - 2);
      const complete = (strip?: Strip, error?: string) => {
        if (this.cache !== frame) return;
        if (!strip) frame.lines = [footer(`图片无法预览：${error}`), ""];
        else {
          const image = new Image(strip.data, "image/png", { fallbackColor: s => this.theme.fg("muted", s) },
            { maxWidthCells: columns, maxHeightCells: THUMB_H, imageId: this.imageId });
          const hidden = this.images.length - strip.count;
          const suffix = hidden ? `  +${hidden}` : "";
          const label = truncateToWidth(strip.labels, Math.max(0, width - suffix.length), "") + suffix;
          frame.lines = [...image.render(width), footer(label), ""];
        }
        this.redraw?.();
      };
      if (this.redraw) thumbnailStrip(this.images, columns, complete);
      else {
        // Transcript renderers do not have a TUI redraw handle.
        try { complete(require("./clip-preview.cjs").strip({ files: this.images, columns,
          cell: getCellDimensions(), heightCells: THUMB_H, widthCells: THUMB_W })); }
        catch (error) { complete(undefined, String(error)); }
      }
    }
    return frame.lines;
  }
}

/** 管理待发送图片。 */
export default function clipboard_image(pi: ExtensionAPI) {
  // 必须在 TUI 启动前确定协议；渲染时才开启会导致全屏模式不清理图片。
  // 环境变量仅补充 Herdr 默认值，仍由 terminal.images 设置及显式环境变量覆盖。
  if (process.env.TERM_PROGRAM?.toLowerCase() === "herdr" && !process.env.PI_IMAGE_PROTOCOL) {
    process.env.PI_IMAGE_PROTOCOL = "kitty";
    resetCapabilitiesCache();
  }
  let pending: Shot[] = [];
  let closeInbox: (() => void) | undefined;
  pi.on("session_start", (_event, ctx) => {
    if (!ctx.hasUI || !process.stdin.isTTY) return;
    try {
      closeInbox = watchInbox(DIR, (file, elapsedMs) => {
        pending.push(file);
        update(ctx);
        ctx.ui.notify(`接收保存耗时：${elapsedMs.toFixed(2)} ms`, "info");
      }, error => ctx.ui.notify(`Herdr 图片：${error.message}`, "error"));
    } catch (error) { ctx.ui.notify(`Herdr 图片：${error}`, "error"); }
  });
  pi.on("session_shutdown", () => { closeInbox?.(); stopPreview(); });

  pi.registerShortcut(process.platform === "darwin" ? "ctrl+v" : "alt+v", {
    description: "Paste clipboard text or attach an image",
    handler: async (ctx) => {
      const clipboard = getNativeClipboard();
      // Finder 的文本表示可能带 Shell 引号，优先读取原始文件路径。
      const paths = await clipboard?.getFilePaths?.().catch(() => undefined);
      const text = paths?.length ? paths.join("\n") : await clipboard?.getText().catch(() => undefined);
      if (text) ctx.ui.pasteToEditor(text);
      else await handleCommand("", ctx);
    },
  });

  pi.registerMessageRenderer(WIDGET_ID, (message, { outputPad }, theme) => {
    const container = new Container();
    const files = (message.details as Details | undefined)?.files ?? [];
    if (files.length) container.addChild(new Thumbnails(files, theme));
    const text = typeof message.content === "string"
      ? message.content
      : message.content.filter((p) => p.type === "text").map((p) => p.text).join("\n");
    if (text) {
      container.addChild(new Text(
        theme.fg("userMessageText", text), outputPad, 0,
        (t) => theme.bg("userMessageBg", t),
      ));
    }
    return container;
  });

  // 剪贴板图片只保存路径；仅在构造模型上下文时读取为图片数据。
  pi.on("context", (event) => ({
    messages: event.messages.map((m) => {
      if (m.role !== "custom" || m.customType !== WIDGET_ID) return m;
      const files = (m.details as Details | undefined)?.files;
      if (!files?.length) return m;
      const images = files.flatMap((f) => {
        const data = loadPng(f.path)?.toString("base64");
        return data ? [{ type: "image" as const, data, mimeType: "image/png" }] : [];
      });
      const content = typeof m.content === "string"
        ? (m.content ? [{ type: "text" as const, text: m.content }] : [])
        : m.content;
      return { ...m, content: [...content, ...images] };
    }),
  }));

  function update(ctx: ExtensionContext) {
    const images = [...pending];
    ctx.ui.setWidget(
      WIDGET_ID,
      images.length ? (tui, theme) => new Thumbnails(images, theme, () => tui.requestRender()) : undefined,
    );
  }

  async function handleCommand(args: string, ctx: ExtensionContext) {
    const data = args.trim();
    try {
      let message: string;
      if (!data) {
        const started = performance.now();
        ctx.ui.notify("saving...", "info");
        pending.push(await captureClipboard());
        message = `saving used ${((performance.now() - started) / 1000).toFixed(2)}s`;
      } else {
        if (!/^clear(?:\s|$)/.test(data)) throw new Error("参数无效");
        const spec = data.slice(5).trim();
        if (!spec) {
          message = pending.length ? `已清空 ${pending.length} 张待发送图片` : "没有待发送图片";
          pending = [];
        } else {
          const selected = new Set(spec.split(",").flatMap((part) => {
            if (!/^\d+(?:\s*-\s*\d+)?$/.test(part.trim())) throw new Error("序号格式无效");
            const [start, end = start] = part.split("-").map(Number);
            if (end < start) throw new Error("序号范围无效");
            // 越界范围只检查端点，避免展开巨大的无效范围。
            if (start < 1 || end > pending.length) return [start, end];
            return Array.from({ length: end - start + 1 }, (_, i) => start + i);
          }));
          const indices = [...selected].sort((a, b) => a - b);
          const invalid = indices.filter((i) => i < 1 || i > pending.length);
          if (invalid.length) throw new Error(`序号无效：${invalid.join(",")}`);
          pending = pending.filter((_, i) => !selected.has(i + 1));
          message = `已删除第 ${indices.join(",")} 张图片`;
        }
      }
      update(ctx);
      ctx.ui.notify(message, "info");
    } catch (error) {
      ctx.ui.notify(`clipboard_image：${error instanceof Error ? error.message : error}`, "error");
    }
  }

  pi.registerCommand("clipboard_image", {
    description: "Attach the clipboard image; clear [1,3-5,...] removes pending images",
    handler: handleCommand,
  });

  pi.on("input", (event, ctx) => {
    if (event.source !== "interactive" || pending.length === 0) return { action: "continue" };
    const files = pending;
    pending = [];
    update(ctx);
    pi.sendMessage(
      {
        customType: WIDGET_ID,
        content: event.images?.length
          ? [{ type: "text", text: event.text }, ...event.images]
          : event.text,
        display: true,
        details: { files },
      },
      { triggerTurn: true },
    );
    return { action: "handled" };
  });
}

async function captureClipboard(): Promise<Shot> {
  // 仅显式配置主机时读取 Windows 剪贴板，避免继承 SSH_CONNECTION 导致误判。
  const host = process.env.WIN_SSH_HOST?.trim() ?? "";
  const remote = Boolean(host);

  mkdirSync(DIR, { recursive: true });
  const path = join(DIR, `${randomUUID()}.png`);
  const command = remote ? "ssh" : process.platform === "win32" ? "clipboard-image.exe" : "clipboard-image";
  const args = remote
    ? [
      "-o", "BatchMode=yes",
      "-o", "ConnectTimeout=3",
      "-o", "ControlMaster=auto",
      "-o", "ControlPersist=10m",
      "-o", `ControlPath=${process.env.HOME}/.ssh/cm-%C`,
      host,
      `"%USERPROFILE%\\.win-launch.exe" --clipboard`,
    ]
    : ["--output", path];
  const { stdout } = await execFileAsync(command, args, {
    encoding: null,
    maxBuffer: MAX_PNG,
    timeout: 10_000,
  });
  const data = loadPng(remote ? stdout : path);
  if (!data) {
    if (!remote) rmSync(path, { force: true });
    throw new Error("图片数据无效");
  }
  if (remote) writeFileSync(path, data);
  return { path, kb: Math.floor(data.length / 1024) };
}

function loadPng(source: string | Buffer) {
  try {
    if (typeof source === "string") {
      if (statSync(source).size > MAX_PNG) return;
      source = readFileSync(source);
    }
    return isPng(source) ? source : undefined;
  } catch {
    return;
  }
}
