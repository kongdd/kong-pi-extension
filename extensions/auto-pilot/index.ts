import type { AgentBeforeSettleEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { classify } from "./classifier.js";
import { decide, progress } from "./policy.js";
import { commitSnapshot, inspect, prepareCommit } from "./repo.js";

const ID = "auto-pilot";
const LIMIT = 6;
const RULES = "不要暂存、提交或推送。需要审查时由 auto-pilot 安排。";

type Task = {
  goal: string; head: string; ref: string; wantsCommit: boolean; check: string;
  phase: "work" | "review" | "paused" | "confirm";
  cancel: AbortController; rounds: number; progress?: ReturnType<typeof progress>;
  reviewCall?: { id: string; version: string }; reviewed?: string; verified?: string;
};

function follow(event: AgentBeforeSettleEvent, content: string) {
  return {
    entries: [...event.entries, { type: "custom_message" as const, customType: ID, content, display: true }],
    continue: true,
  };
}

export default function (pi: ExtensionAPI) {
  let task: Task | undefined;
  let generation = 0;

  function end(ctx: ExtensionContext) {
    generation++;
    task?.cancel.abort();
    task = undefined;
    ctx.ui.setStatus(ID, undefined);
  }

  function pause(ctx: ExtensionContext, message: string) {
    if (!task) return;
    task.phase = "paused";
    task.reviewCall = undefined;
    task.cancel.abort();
    ctx.ui.setStatus(ID, "auto-pilot: 等待人工决策");
    ctx.ui.notify(`${message}\n/auto-pilot resume [补充说明] 继续，或 /auto-pilot off 结束。`, "warning");
  }

  function current(ctx: ExtensionContext, t: Task) {
    const repo = inspect(ctx.cwd);
    if (repo.head !== t.head || repo.ref !== t.ref) throw new Error("HEAD 已改变，请结束旧任务并重新启动。");
    return repo;
  }

  pi.registerCommand(ID, {
    description: "Jev 自动续轮：/auto-pilot [--commit] <目标> | resume | commit | off",
    async handler(args, ctx) {
      args = args.trim();
      if (args === "off") {
        if (task && !ctx.isIdle()) ctx.abort();
        end(ctx);
        return;
      }
      if (!ctx.hasUI || !ctx.isProjectTrusted() || !ctx.isIdle()) {
        return ctx.ui.notify("请在受信任的交互会话空闲时启动。", "warning");
      }
      try {
        if (args === "commit") {
          const t = task;
          if (t?.phase !== "confirm" || !t.wantsCommit) return ctx.ui.notify("没有等待确认的提交。", "warning");
          const { snapshot, diff } = prepareCommit(ctx.cwd);
          const { version } = current(ctx, t);
          if (t.reviewed !== version || t.verified !== version) return pause(ctx, "暂存内容已变化，需要重新审查和验证。");
          const permit = t.cancel.signal;
          const message = await ctx.ui.input("提交说明（取消则不提交）", undefined, { signal: permit });
          if (!message?.trim() || task !== t || t.phase !== "confirm" || permit.aborted) return;
          const yes = await ctx.ui.confirm("提交已审查快照？不运行 Git hooks，不推送。",
            `${ctx.cwd}\n${snapshot.paths.join("\n")}\n\n${diff}\n\n${message.trim()}`, { signal: permit });
          if (!yes || task !== t || t.phase !== "confirm" || permit.aborted) return;
          const id = commitSnapshot(snapshot, message.trim());
          end(ctx);
          return ctx.ui.notify(`已提交 ${id}。`, "info");
        }
        if (/^resume(?:\s|$)/.test(args)) {
          if (task?.phase !== "paused" && task?.phase !== "confirm") return ctx.ui.notify("没有暂停的任务。", "warning");
          current(ctx, task);
          const note = args.slice(6).trim();
          if (note) {
            task.goal += `\n用户补充：${note}`;
            task.reviewed = task.verified = undefined;
          }
          task.cancel.abort();
          task.cancel = new AbortController();
          task.phase = "work";
          task.progress = undefined;
          task.rounds = 0;
          ctx.ui.setStatus(ID, "auto-pilot: 工作中");
          return pi.sendUserMessage(`${RULES}\n继续任务：${task.goal}`);
        }
        if (task || !args || args === "--commit") return ctx.ui.notify("用法：/auto-pilot [--commit] <目标>；已有任务请先 off。", "warning");
        const repo = inspect(ctx.cwd);
        if (repo.dirty) return ctx.ui.notify("请使用干净的 Git 工作树，避免把已有修改纳入任务。", "warning");
        const wantsCommit = args.startsWith("--commit ");
        const goal = wantsCommit ? args.slice(9).trim() : args;
        const start = ++generation;
        const check = await ctx.ui.input("验证命令（留空则在结束前人工验收）。目标和末轮回复节选将发往 OpenRouter Jev；Esc 取消。");
        if (check === undefined) return;
        if (start !== generation || task || !ctx.isIdle() || inspect(ctx.cwd).version !== repo.version) return ctx.ui.notify("启动期间任务或仓库已变化，请重试。", "warning");
        task = { goal, wantsCommit, check: check.trim(), head: repo.head, ref: repo.ref, phase: "work", rounds: 0, cancel: new AbortController() };
        ctx.ui.setStatus(ID, "auto-pilot: 工作中");
        pi.sendUserMessage(`${RULES}\n任务：${goal}`);
      } catch (error) {
        if (task) pause(ctx, String(error));
        else ctx.ui.notify(String(error), "warning");
      }
    },
  });

  pi.on("input", (event, ctx) => {
    if (event.source !== "extension") end(ctx); // 普通输入表示用户接管。
  });
  pi.on("session_shutdown", (_event, ctx) => end(ctx));
  pi.on("session_tree", (_event, ctx) => end(ctx));
  pi.on("agent_settled", (event, ctx) => { if (event.aborted && task?.phase !== "paused") end(ctx); });

  pi.on("tool_call", (event, ctx) => {
    if (!task || event.toolName !== "review_workflow") return;
    if (task.phase !== "review" || task.reviewCall || event.input.commit !== undefined) {
      return { block: true, reason: "自动任务只接受已调度的不提交审查。" };
    }
    try {
      task.reviewCall = { id: event.toolCallId, version: current(ctx, task).version };
    } catch (error) {
      pause(ctx, String(error));
      ctx.abort();
      return { block: true, reason: "无法确定审查快照。" };
    }
  });
  pi.on("tool_result", (event, ctx) => {
    const t = task;
    if (!t || event.toolName !== "review_workflow" || t.reviewCall?.id !== event.toolCallId) return;
    const before = t.reviewCall.version;
    t.reviewCall = undefined;
    const details = event.details as { status?: string; isError?: boolean } | undefined;
    try {
      if (event.isError || details?.status !== "pass" || details.isError !== false) throw new Error("审查未通过，请查看审查工具结果。");
      // 修复过程可以改变快照。只有起止版本相同，才把 PASS 绑定到它。
      if (current(ctx, t).version === before) t.reviewed = before;
      t.phase = "work";
    } catch (error) {
      pause(ctx, String(error));
      ctx.abort();
    }
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    const t = task;
    if (!t || t.phase === "paused" || t.phase === "confirm" || event.continue || ctx.hasPendingMessages()) return;
    if (event.outcome !== "completed") return pause(ctx, "本轮未正常结束。");
    if (t.phase === "review") return pause(ctx, "未收到 review_workflow 的审查结果。");
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, t.cancel.signal]) : t.cancel.signal;
    const active = () => task === t && !signal.aborted && !ctx.hasPendingMessages();
    try {
      const repo = current(ctx, t);
      const reviewed = t.reviewed === repo.version;
      const msg = event.context.llmMessages.findLast(m => m.role === "assistant");
      const reply = msg?.content.flatMap(b => b.type === "text" ? [b.text] : []).join("\n") ?? "";
      const evidence = { dirty: repo.dirty, reviewed, wantsCommit: t.wantsCommit };
      const suggestion = await classify(ctx.modelRegistry, { ...evidence, goal: t.goal, reply, remaining: LIMIT - t.rounds }, signal);
      if (!active()) return;
      if (current(ctx, t).version !== repo.version) return pause(ctx, "分类期间仓库发生改变，是否继续？");
      const action = decide(suggestion, evidence);
      if (action === "ask") {
        const question = reply.trim().split(/\n/).findLast(line => /[？?]$/.test(line));
        return pause(ctx, question?.slice(-400) || "未能确定下一步。要继续哪项修改，还是在此结束？");
      }
      t.progress = progress(t.progress, `${repo.version}:${reviewed}:${t.verified === repo.version}`);
      const next = (phase: "work" | "review", prompt: string) => {
        if (t.rounds >= LIMIT || t.progress!.repeats >= 2) return pause(ctx, "已达续轮上限或连续两轮无进展。");
        t.rounds++;
        t.phase = phase;
        ctx.ui.setStatus(ID, `auto-pilot: ${phase} ${t.rounds}/${LIMIT}`);
        return follow(event, prompt);
      };
      if (action === "modify") return next("work", `继续完成尚未解决的部分；若缺少信息，请提出具体问题。${RULES}`);
      if (action === "review") return next("review", "现在只调用 review_workflow 审查本任务的全部修改，包括暂存和未暂存差异。task 写验收目标，不传 commit 参数。返回后报告结果。");
      if (repo.dirty && t.verified !== repo.version) {
        if (t.check) {
          const result = await pi.exec("/bin/sh", ["-c", t.check], { cwd: ctx.cwd, signal, timeout: 120_000, maxBuffer: 1024 * 1024 });
          if (!active()) return;
          if (current(ctx, t).version !== repo.version) return pause(ctx, "验证期间工作树变化，请检查生成文件。");
          if (result.killed) return pause(ctx, "验证超时、被取消或输出过大。");
          if (result.code !== 0) return next("work", `验证失败（退出码 ${result.code}）。请修复问题。\n${(result.stderr || result.stdout).slice(-2000)}`);
        } else {
          const yes = await ctx.ui.confirm("无验证命令", "你已人工验证当前修改，并接受此版本吗？", { signal });
          if (!active()) return;
          if (!yes || current(ctx, t).version !== repo.version) return pause(ctx, "当前版本尚未验收。");
        }
        t.verified = repo.version;
      }
      if (action === "commit") {
        // 写入只发生在用户主动执行的命令中，不在 settle 或分类回调中提交。
        try { prepareCommit(ctx.cwd); }
        catch (error) { return pause(ctx, `请检查并手动暂存本任务的改动，再恢复以重新审查。${String(error)}`); }
        t.phase = "confirm";
        ctx.ui.setStatus(ID, "auto-pilot: 等待提交确认");
        return ctx.ui.notify("审查和验证通过。执行 /auto-pilot commit 查看差异并确认。", "info");
      }
      end(ctx);
      ctx.ui.notify(repo.dirty ? "任务结束：修改已经审查和验收，未提交。" : "任务结束：无代码变更。", "info");
    } catch (error) {
      if (active()) pause(ctx, String(error));
    }
  });
}
