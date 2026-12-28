import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const STATUS = "ai-quota";
const PROVIDERS: Record<string, string> = {
  openai: "openai",
  "openai-codex": "openai",
  xai: "grok",
  grok: "grok",
  "grok-cli": "grok",
  "grok-build": "grok",
  minimax: "minimax",
  "minimax-cn": "minimax",
  deepseek: "deepseek",
  "deepseek-api": "deepseek",
  "github-copilot": "github-copilot",
};

function exceedsFiveHours(quota: string): boolean {
  const time = quota.match(/%\s+(?:(\d+)d\s*)?(?:(\d+)h\s*)?(?:(\d+)m)?$/);
  if (!time) return false;
  const [, days = 0, hours = 0, minutes = 0] = time;
  return Number(days) > 0 || Number(hours) * 60 + Number(minutes) > 5 * 60;
}

// Read the compact report, retaining ai-quota's exact ANSI colors and rounding.
// Join available windows as 5h%/wk%/mo%; single-pool providers show one percentage.
// Grok's first column is a weekly pool, not a five-hour window.
function quotaCell(report: string, provider: string): string | undefined {
  let selected = false;
  const cells: string[] = [];
  let codex5h: string | undefined;
  let duration = "";
  for (const row of report.split("\n")) {
    // The progress bar shares its ANSI color with the percentage.
    const line = row.replace(/[█░]+\s+(?=\d+%)/, "");
    const plain = line.replace(/\x1b\[[0-9;]*m/g, "");
    if (plain && !/^\s/.test(plain)) {
      if (cells.length) break;
      const name = plain.replace(/\s*·\s*/g, "·").toLowerCase();
      selected = provider === "openai"
        ? name === "openai·apps"
        : provider === "openai-codex"
          ? /^codex(?:·|$)/.test(name)
          : name.startsWith(provider === "github-copilot" ? "gh-copilot" : provider);
    } else if (selected && provider === "deepseek" && /^\s+bal\s/.test(plain)) {
      return line.replace(/^\s+bal\s+/, "").trim() || undefined;
    } else if (selected && provider !== "deepseek" && /^\s+(?:5h|wk|1w|mo|1mo|1m)\s/.test(plain)) {
      const match = line.match(/((?:\x1b\[[0-9;]*m)?\s*\d+%(?:\x1b\[[0-9;]*m)?)\s+(.+)$/);
      if (!match) continue;
      // Equal rounded values alone cannot rule out a real five-hour window.
      if (provider === "openai-codex") {
        const [window, ...values] = plain.trim().split(/\s+/);
        const quota = values.join(" ");
        if (window === "5h") codex5h = quota;
        const weekly = window === "wk" || window === "1w";
        if (weekly && quota === codex5h && exceedsFiveHours(quota)) cells.pop();
      }
      cells.push(match[1]!.replace(/ /g, ""));
      if (!duration) {
        duration = match[2]!.replace(/([1-9]\d*d\s+\d+h)\s+\d+m\b/, "$1");
      }
    }
  }
  return cells.length ? `${cells.join("/")} ↻ ${duration}` : undefined;
}

function lastProvider(ctx: ExtensionContext): string | undefined {
  const entry = ctx.sessionManager.getBranch().findLast((entry) =>
    entry.type === "model_change" || (entry.type === "message" && entry.message.role === "assistant"),
  );
  return entry?.type === "message" && entry.message.role === "assistant" ? entry.message.provider : undefined;
}

export default function quotaFooter(pi: ExtensionAPI): void {
  const seconds = Number(process.env.PI_QUOTA_INTERVAL_SECONDS);
  const intervalMs = Number.isInteger(seconds) && seconds > 0 && seconds * 1000 <= 2 ** 31 - 1
    ? seconds * 1000
    : 120_000;

  let hardProvider: string | undefined;
  let waiting: ExtensionContext | undefined;
  let routedProvider: string | undefined;
  let pending: AbortController | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;

  const stopPolling = () => {
    clearInterval(timer);
    timer = undefined;
  };

  const clear = (ctx: ExtensionContext) => {
    pending?.abort();
    pending = undefined;
    ctx.ui.setStatus(STATUS, undefined);
  };

  const refresh = async (ctx: ExtensionContext, periodic = false) => {
    if (ctx.mode !== "tui") return;
    if (!periodic) clear(ctx);

    const modelProvider = (ctx.model?.api === "pi-virtual" ? routedProvider : ctx.model?.provider) ?? "";
    const provider = PROVIDERS[modelProvider];
    if (!provider || pending) return;

    const request = new AbortController();
    pending = request;
    let text = ctx.ui.theme.fg("dim", `${provider} n/a`);
    try {
      const args = ["FORCE_COLOR=1", "ai-quota", "-p", provider === "deepseek" ? "deepseek-api" : provider, "--compact"];
      if (modelProvider === "minimax") args.push("--region", "intl");
      const result = await pi.exec("env", args, {
        cwd: ctx.cwd,
        signal: request.signal,
        timeout: 45_000,
      });
      const cell = result.code === 0 && !result.killed
        ? quotaCell(result.stdout, modelProvider === "openai-codex" ? modelProvider : provider)
        : undefined;
      if (cell) text = `${provider} ${cell}`;
    } catch {
      // Missing CLI, credentials or network: no transcript noise or stale quota.
    }
    if (!request.signal.aborted && pending === request) {
      ctx.ui.setStatus(STATUS, text);
      pending = undefined;
    }
  };

  // Either extension may receive session_start first.
  pi.events.on("auto-model:hard-provider", (provider) => {
    if (typeof provider !== "string") return;
    hardProvider = provider;
    if (!waiting || routedProvider === provider) return;
    routedProvider = provider;
    void refresh(waiting);
  });

  const select = (ctx: ExtensionContext, restore: boolean) => {
    if (ctx.mode !== "tui") return;
    waiting = ctx.model?.provider === "jev" && ctx.model.id === "auto-model" ? ctx : undefined;
    routedProvider = waiting ? hardProvider
      : restore && ctx.model?.api === "pi-virtual" ? lastProvider(ctx) : undefined;
    void refresh(ctx);
  };

  pi.on("session_start", (_event, ctx) => select(ctx, true));
  pi.on("model_select", (event, ctx) => select(ctx, event.source === "restore"));
  // Virtual selections stay in ctx.model; assistant messages carry the physical provider.
  pi.on("message_start", ({ message }, ctx) => {
    if (ctx.model?.api !== "pi-virtual" || message.role !== "assistant") return;
    if (message.api === "pi-virtual") return;
    waiting = undefined;
    if (message.provider === routedProvider) return;
    routedProvider = message.provider;
    void refresh(ctx);
  });
  pi.on("agent_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    timer ??= setInterval(() => { void refresh(ctx, true); }, intervalMs);
  });
  pi.on("agent_settled", (_event, ctx) => {
    stopPolling();
    void refresh(ctx);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    waiting = undefined;
    hardProvider = undefined;
    stopPolling();
    clear(ctx);
  });
}
