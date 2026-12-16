import { homedir } from "node:os";
import type { UserMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// Herdr labels are shared with attached clients. Never publish the full transcript.
function preview(content: UserMessage["content"]) {
  const text = typeof content === "string" ? content : content.find(c => c.type === "text")?.text;
  const line = text?.trim().split(/\r?\n/, 1)[0].replace(/\p{Cc}/gu, " ") ?? "";
  return [...line].slice(0, 48).join("");
}

export default function (pi: ExtensionAPI) {
  const id = process.env.HC_TERMINAL_ID ?? "";
  if (!/^t[0-9a-z]+$/.test(id)) return;

  // Per terminal: one write in flight, only the newest update waiting.
  let hc = "hc";
  let latest = "";
  let current: string | undefined;
  let queued: string | undefined;
  let writing: Promise<void> | undefined;
  async function flush() {
    while (queued !== undefined) {
      const title = queued;
      queued = undefined;
      if (title === current) continue;
      try {
        const write = () => pi.exec(hc, ["label", id, `gitui.task=${title}`], { timeout: 1500 });
        let result = await write();
        // Non-interactive SSH shells may omit ~/.local/bin from PATH.
        if (hc === "hc" && result.code !== 0 && result.stderr.includes("spawn hc ENOENT")) {
          hc = `${homedir()}/.local/bin/hc`;
          result = await write();
        }
        if (result.code === 0) current = title;
      } catch { /* A missing hc must not interrupt Pi. */ }
    }
    writing = undefined;
  }

  function publish(ctx: ExtensionContext, title: string) {
    if (ctx.mode !== "tui") return;
    queued = title;
    return writing ??= Promise.resolve().then(flush);
  }

  function refresh(_: unknown, ctx: ExtensionContext) {
    latest = "";
    const branch = ctx.sessionManager.getBranch();
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i];
      if (entry.type !== "message" || entry.message.role !== "user") continue;
      latest = preview(entry.message.content);
      if (latest) break;
    }
    return publish(ctx, latest || preview(ctx.sessionManager.getSessionName() || ""));
  }

  pi.on("session_start", (event, ctx) => {
    // Herdr can attach remotely without SSH variables in the Pi process.
    if (ctx.mode === "tui") process.env.PI_CLIPBOARD_OSC52 ??= "1";
    return refresh(event, ctx);
  });
  pi.on("session_tree", refresh);
  pi.on("session_info_changed", (event, ctx) => {
    if (!latest) return refresh(event, ctx);
  });
  // message_start can arrive much later, when a queued prompt is consumed.
  pi.on("input", ({ source, text }, ctx) => {
    if (source !== "interactive") return;
    const title = preview(text);
    if (!title) return;
    latest = title;
    publish(ctx, title);
  });
  pi.on("session_shutdown", (_, ctx) => publish(ctx, ""));
}
