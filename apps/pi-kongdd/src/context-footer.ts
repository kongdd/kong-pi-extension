import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";

// Inlined from pi-coding-agent's FooterComponent (v0.80.6) to avoid a
// forbidden deep import — the package's `exports` field does not expose
// `dist/modes/interactive/components/footer.js`.
function formatTokens(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
  return `${Math.round(count / 1000000)}M`;
}

function formatCwdForFooter(cwd: string, home: string | undefined): string {
  if (!home) return cwd;
  const resolvedCwd = resolve(cwd);
  const resolvedHome = resolve(home);
  const relativeToHome = relative(resolvedHome, resolvedCwd);
  const isInsideHome =
    relativeToHome === "" ||
    (relativeToHome !== ".." &&
      !relativeToHome.startsWith(`..${sep}`) &&
      !isAbsolute(relativeToHome));
  if (!isInsideHome) return cwd;
  return relativeToHome === "" ? "~" : `~${sep}${relativeToHome}`;
}

function fitLocation(cwd: string, branch: string, width: number): string {
  if (width <= 0) return "";
  if (visibleWidth(cwd + branch) <= width) return cwd + branch;
  const dir = basename(cwd);
  const short = `…${sep}${dir}${branch}`;
  if (visibleWidth(short) <= width) return short;
  return truncateToWidth(dir + branch, width, "…");
}

async function gitChanges(pi: ExtensionAPI, cwd: string, signal: AbortSignal) {
  const args = ["diff", "--numstat", "--no-ext-diff", "--no-textconv", "HEAD", "--"];
  const result = await pi.exec("git", args, { cwd, signal, timeout: 5000 });
  if (result.code !== 0 || result.killed || !result.stdout) return;

  // Git quotes newlines in paths and reports binary files as -/-.
  let files = 0, added = 0, removed = 0;
  for (const [, plus, minus] of result.stdout.matchAll(/^(\d+|-)\t(\d+|-)\t/gm)) {
    files++;
    added += Number(plus) || 0;
    removed += Number(minus) || 0;
  }
  return files ? { files, added, removed } : undefined;
}

export default function contextFooter(pi: ExtensionAPI): void {
  let refreshGit: (() => void) | undefined;
  pi.on("agent_settled", () => { refreshGit?.(); });
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;

    ctx.ui.setFooter((tui, theme, footer) => {
      let pending: AbortController | undefined;
      let changes: Awaited<ReturnType<typeof gitChanges>>;
      const refresh = () => {
        pending?.abort();
        pending = new AbortController();
        const { signal } = pending;
        void gitChanges(pi, ctx.cwd, signal).catch(() => undefined).then((result) => {
          if (signal.aborted) return;
          changes = result;
          tui.requestRender();
        });
      };
      refreshGit = refresh;
      refresh();
      const unsubscribe = footer.onBranchChange(() => {
        tui.requestRender();
        refresh();
      });

      return {
        dispose() {
          unsubscribe();
          pending?.abort();
          if (refreshGit === refresh) refreshGit = undefined;
        },
        invalidate() {},
        render(width: number): string[] {
          let cost = 0;
          let subCost = 0;
          let cacheHit: number | undefined;

          for (const entry of ctx.sessionManager.getEntries()) {
            if (entry.type === "custom" && entry.customType === "subagent-cost") {
              if (typeof entry.data === "number" && Number.isFinite(entry.data) && entry.data > 0) subCost += entry.data;
              continue;
            }
            if (entry.type !== "message" || entry.message.role !== "assistant") continue;
            const usage = entry.message.usage;
            cost += usage.cost.total;
            const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
            cacheHit = prompt ? usage.cacheRead / prompt * 100 : undefined;
          }

          const stats: string[] = [];
          if (cacheHit !== undefined) stats.push(`CH${cacheHit.toFixed(1)}%`);
          if (cost) stats.push(`$${cost.toFixed(3)}`);
          if (subCost) stats.push(`(+$${subCost.toFixed(3)})`);

          const usage = ctx.getContextUsage();
          const used = usage?.tokens == null ? "?" : formatTokens(usage.tokens);
          const limit = formatTokens(usage?.contextWindow ?? ctx.model?.contextWindow ?? 0);
          const context = `${used}/${limit}`;
          const contextColor = (usage?.percent ?? 0) > 90
            ? "error"
            : (usage?.percent ?? 0) > 70 ? "warning" : "dim";
          const statuses = footer.getExtensionStatuses();
          let model = ctx.model?.id ?? "no-model";
          if (ctx.model?.provider === "jev" && model === "auto-model") {
            model = statuses.get("auto-model") ?? "auto (待路由)";
          } else if (ctx.model?.reasoning) {
            const thinking = pi.getThinkingLevel();
            model += ` • ${thinking === "off" ? "thinking off" : thinking}`;
          }
          const info = [
            ...stats.map((text) => theme.fg("dim", text)),
            theme.fg(contextColor, context),
            theme.fg("dim", model),
          ].join(" ");

          const cwd = formatCwdForFooter(ctx.cwd, process.env.HOME || process.env.USERPROFILE);
          const branch = footer.getGitBranch();
          const ref = branch ? ` (${branch})` : "";
          let git = "";
          if (changes) {
            const delta = theme.fg("success", `+${changes.added}`) + " " + theme.fg("error", `-${changes.removed}`);
            git = theme.fg("dim", `${changes.files} files: `) + delta;
          }
          const room = git ? width - visibleWidth(git) - 1 : width;
          const location = fitLocation(cwd, ref, room);
          let header = location ? theme.fg("dim", location) : "";
          if (git) header += (location ? " " : "") + git;
          const separator = theme.fg("dim", " • ");
          const name = ctx.sessionManager.getSessionName();
          const remaining = width - visibleWidth(header + separator);
          if (name && remaining > 0) {
            header += separator + theme.fg("dim", truncateToWidth(name, remaining, "…"));
          }

          const lines = [
            truncateToWidth(header, width, theme.fg("dim", "...")),
            truncateToWidth(info, width, "..."),
          ];
          const extraStatuses = [...statuses]
            .filter(([key]) => key !== "auto-model")
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, text]) => {
              if (key === "friday") return text.replace("Friday ", "💁");
              if (key === "ponytail") {
                return text.replace(/^.*?🐴 */, "🐴 ").replace("ponytail: ", "").replace(/([🌿⚡🔥]) /u, "$1");
              }
              return text.replace(/\s+/g, " ").trim();
            });
          if (extraStatuses.length) lines.push(truncateToWidth(extraStatuses.join(" "), width));

          return lines;
        },
      };
    });
  });
}
