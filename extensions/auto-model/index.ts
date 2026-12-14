import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import {
  CONFIG_DIR_NAME, getAgentDir, type ExtensionAPI, type ExtensionContext, type ModelRouteRequest,
} from "@earendil-works/pi-coding-agent";
import { setClassifierKey } from "./classifier-key";
import {
  pickDisabledTier, pickModel, pickSetting, pickTier, TIER_LABELS, type Config, type Tier, type TierKey,
} from "./picker";

const ID = "auto-model";
const EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

const TIERS = ["simple", "mid", "complex"] as const;
const DEFAULTS: Config = {
  classifier: "typesafe/jev-latest",
  disabledTier: null,
  simple: { model: "openai-codex/gpt-5.6-luna", effort: "low" },
  mid: { model: "openai-codex/gpt-6.2-sol", effort: "high" },
  complex: { model: "openai-codex/gpt-6.3-astra", effort: "high" },
};

function modelRef(value: unknown): [provider: string, id: string] {
  const match = typeof value === "string" && /^([^/\s]+)\/(\S+)$/.exec(value);
  if (!match) throw new Error("模型须写为 provider/model");
  return [match[1], match[2]];
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("配置须为 JSON 对象");
  return value as Record<string, unknown>;
}

function readData(path: string): Record<string, unknown> {
  try {
    return record(JSON.parse(readFileSync(path, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

function readConfig(path: string, base: Config): Config {
  try {
    const data = readData(path);
    const classifier = data.classifier === undefined ? base.classifier : modelRef(data.classifier).join("/");
    const { disabledTier: disabled = base.disabledTier } = data;
    const disabledTier = disabled === null ? null : TIERS.find((key) => key === disabled);
    if (disabledTier === undefined) throw new Error("disabledTier 须为 simple、mid、complex 或 null");
    const tier = (key: TierKey): Tier => {
      if (data[key] === undefined) return base[key];
      const { model = base[key].model, effort = base[key].effort } = record(data[key]);
      const level = EFFORTS.find((level) => level === effort);
      if (level === undefined) throw new Error(`${key}.effort 须为 ${EFFORTS.join("、")} 之一`);
      return { model: modelRef(model).join("/"), effort: level };
    };
    return { classifier, disabledTier, simple: tier("simple"), mid: tier("mid"), complex: tier("complex") };
  } catch (error) {
    throw new Error(`${path}: ${(error as Error).message}`, { cause: error });
  }
}

function settings(ctx: ExtensionContext) {
  const path = join(getAgentDir(), `${ID}.json`);
  const config = readConfig(path, DEFAULTS);
  const project = join(ctx.cwd, CONFIG_DIR_NAME, `${ID}.json`);
  return ctx.isProjectTrusted() && existsSync(project)
    ? { path: project, scope: "Project", config: readConfig(project, config) }
    : { path, scope: "Global", config };
}

// 只写最终有变化的字段，保留项目配置对全局值的继承。
function changes(saved: Config, draft: Config) {
  const patch: Record<string, string | null | Partial<Tier>> = {};
  if (draft.classifier !== saved.classifier) patch.classifier = draft.classifier;
  if (draft.disabledTier !== saved.disabledTier) patch.disabledTier = draft.disabledTier;
  for (const key of TIERS) {
    const { model, effort } = draft[key];
    const tier: Partial<Tier> = {};
    if (model !== saved[key].model) tier.model = model;
    if (effort !== saved[key].effort) tier.effort = effort;
    if (Object.keys(tier).length) patch[key] = tier;
  }
  return patch;
}

function saveConfig(path: string, patch: ReturnType<typeof changes>) {
  const data = readData(path);
  for (const [key, value] of Object.entries(patch)) {
    data[key] = value !== null && typeof value === "object" ? { ...record(data[key] ?? {}), ...value } : value;
  }
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
    renameSync(tmp, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).syscall !== "open") rmSync(tmp, { force: true });
    throw error;
  }
}

function enabledTier(key: TierKey, config: Config): TierKey {
  if (key !== config.disabledTier) return key;
  return key === "mid" ? "complex" : "mid";
}

function hardProvider(config: Config) {
  return modelRef(config[enabledTier("complex", config)].model)[0];
}

function publishHardProvider(pi: ExtensionAPI, config: Config) {
  pi.events.emit("auto-model:hard-provider", hardProvider(config));
}

async function configure(pi: ExtensionAPI, ctx: ExtensionContext) {
  const { config, path, scope } = settings(ctx);
  const draft = { ...config };
  let focus: keyof Config = "simple";
  let patch: ReturnType<typeof changes>;
  while (true) {
    patch = changes(config, draft);
    const dirty = Object.keys(patch).length > 0;
    const title = `Auto Model · ${scope}${dirty ? " · Unsaved" : ""}`;
    const key = await pickSetting(ctx, title, draft, focus);
    if (!key) {
      if (!dirty) return;
      break;
    }
    if (key === "apiKey") {
      const [provider] = modelRef(draft.classifier);
      await setClassifierKey(ctx, provider);
    } else if (key === "activate") {
      const auto = ctx.modelRegistry.find("jev", ID);
      if (!auto || !await pi.setModel(auto)) ctx.ui.notify("Could not activate auto-model", "error");
    } else {
      focus = key;
      if (key === "disabledTier") {
        const choice = await pickDisabledTier(ctx);
        if (choice !== undefined) draft.disabledTier = choice;
      } else if (key === "classifier") {
        const models = ctx.mode === "tui"
          ? ctx.modelRegistry.getModelsOfType("classifier")
          : await ctx.modelRegistry.getAvailableOfType("classifier");
        draft.classifier = await pickModel(ctx, models, draft.classifier) ?? draft.classifier;
      } else {
        draft[key] = await pickTier(ctx, draft[key]) ?? draft[key];
      }
    }
  }

  while (true) {
    try {
      saveConfig(path, patch);
      break;
    } catch (error) {
      const action = await ctx.ui.select(`Could not save settings: ${(error as Error).message}`, [
        "Retry", "Discard changes and exit",
      ]);
      if (action !== "Retry") return;
    }
  }
  if (hardProvider(draft) !== hardProvider(config)) publishHardProvider(pi, draft);
  ctx.ui.notify(`Saved ${scope.toLowerCase()} settings`, "info");
}

type Decision = TierKey | "fallback";
const EASY_THRESHOLD = 0.8;
const MID_MARGIN = 0.1;
const SUM_TOLERANCE = 1e-6;

// 只匹配整句确认，不能把“继续排查内存泄漏”当成无条件续接。
const FOLLOW_UPS = new Set([
  "继续", "请继续", "继续吧", "继续执行", "继续刚才的工作", "接着做",
  "就这么改", "就这样改", "就这么做", "就这样做", "就这么办", "按你说的来",
  "好", "好的", "可以", "确认", "ok", "okay", "yes", "continue", "go ahead", "do it", "proceed",
]);

function previousTier(previous: ModelRouteRequest["previous"], config: Config) {
  if (!previous) return;
  const { model, thinkingLevel } = previous;
  const ref = `${model.provider}/${model.id}`;
  const matches = TIERS.filter((key) => {
    const tier = config[key];
    return tier.model === ref &&
      (thinkingLevel === undefined || clampThinkingLevel(model, tier.effort) === thinkingLevel);
  });
  // 同模型同强度时优先沿用启用档；仅匹配关闭档时交给 enabledTier 替换。
  return matches.findLast((key) => key !== config.disabledTier) ?? matches[0];
}

async function decide(request: ModelRouteRequest, ctx: ExtensionContext, config: Config): Promise<Decision> {
  if (request.reason === "direct") return "simple";
  if (request.reason === "continuation") return "complex";
  const content = request.messages.findLast((message) => message.role === "user")?.content;
  if (Array.isArray(content) && content.some((block) => block.type === "image")) return "complex";
  const prompt = typeof content === "string"
    ? content
    : content?.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n") ?? "";
  const text = prompt.trim();
  if (!text) return "complex";
  if (text.length <= 32 && FOLLOW_UPS.has(text.replace(/[。.!！]+$/, "").toLowerCase())) {
    return previousTier(request.previous, config) ?? "complex";
  }

  try {
    const jev = ctx.modelRegistry.findOfType("classifier", ...modelRef(config.classifier));
    if (!jev) return "fallback";
    const timeout = AbortSignal.timeout(5_000);
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
    const result = await ctx.modelRegistry.classify(jev, {
      state: { prompt: prompt.slice(0, 16_000) },
      questions: {
        complexity: {
          type: "choice",
          instructions: "Judge the work requested in `prompt`, not its wording or length.",
          criteria: {
            simple: "A direct factual answer, text transformation, or small, well-defined change without investigation.",
            mid: "Routine programming, focused debugging, tests, or code review with a clear scope.",
            complex: "Deep reasoning, architecture, difficult diagnosis, cross-cutting refactoring, or insufficient context to judge the work.",
          },
        },
      },
    }, { signal });
    const answer = result.answers.complexity;
    if (timeout.aborted || result.stopReason !== "stop" || answer?.type !== "choice") return "fallback";
    const { simple, mid, complex } = answer.probabilities;
    if (![simple, mid, complex].every((p) => Number.isFinite(p) && p >= 0 && p <= 1)) return "fallback";
    if (Math.abs(simple + mid + complex - 1) > SUM_TOLERANCE) return "fallback";
    if (answer.probabilities[answer.choice] !== Math.max(simple, mid, complex)) return "fallback";
    switch (answer.choice) {
      case "simple": return simple >= EASY_THRESHOLD ? "simple" : "mid";
      case "mid": return mid - complex + Number.EPSILON >= MID_MARGIN ? "mid" : "complex";
      case "complex": return "complex";
      default: return "fallback";
    }
  } catch {
    return "fallback";
  }
}

export default function (pi: ExtensionAPI) {
  const reset = (ctx: ExtensionContext) => {
    ctx.ui.setStatus(ID, undefined);
    if (ctx.mode === "tui" && ctx.model?.provider === "jev" && ctx.model.id === ID) {
      publishHardProvider(pi, settings(ctx).config);
    }
  };
  pi.on("session_start", (_event, ctx) => reset(ctx));
  pi.on("model_select", (_event, ctx) => reset(ctx));

  pi.registerCommand(ID, {
    description: "Configure routes, thinking levels, classifier and API key",
    handler: async (_args, ctx) => configure(pi, ctx),
  });

  for (const [shortcut, key] of [
    ["super+shift+l", "simple"],
    ["super+shift+m", "mid"],
    ["super+shift+h", "complex"],
  ] as const) {
    pi.registerShortcut(shortcut, {
      description: `Switch to Auto Model ${TIER_LABELS[key]} model`,
      handler: async (ctx) => {
        try {
          const tier = settings(ctx).config[key];
          const model = ctx.modelRegistry.find(...modelRef(tier.model));
          if (!model || !await pi.setModel(model)) {
            ctx.ui.notify(`Cannot activate ${tier.model}: model unavailable or not authenticated`, "error");
            return;
          }
          pi.setThinkingLevel(tier.effort);
          ctx.ui.notify(`${TIER_LABELS[key]}: ${tier.model} · ${pi.getThinkingLevel()}`, "info");
        } catch (error) {
          ctx.ui.notify(`Cannot switch model: ${(error as Error).message}`, "error");
        }
      },
    });
  }

  pi.registerVirtualModel({
    provider: "jev",
    id: ID,
    name: ID,
    async route(request, ctx) {
      const { reason } = request;
      // 路由本身失败时没有 failed；previous 属于上一轮，不能直接复用。
      const sticky = reason === "continuation" ? request.previous
        : reason === "retry" ? request.failed : undefined;
      if (sticky) return { model: sticky.model, thinkingLevel: sticky.thinkingLevel ?? "off" };

      const { config } = settings(ctx);
      const decision = await decide(request, ctx, config);
      request.signal?.throwIfAborted();

      const key = enabledTier(decision === "fallback" ? "complex" : decision, config);
      const tier = config[key];
      const model = ctx.modelRegistry.find(...modelRef(tier.model));
      if (!model) throw new Error(`${ID}: 模型 ${tier.model} 不在目录中`);
      const thinkingLevel = clampThinkingLevel(model, tier.effort);
      if (reason !== "direct" && ctx.model?.provider === "jev" && ctx.model.id === ID) {
        const label = decision === "fallback" ? decision : TIER_LABELS[key].toLowerCase();
        ctx.ui.setStatus(ID, `auto (${label} ${model.id})·${thinkingLevel}`);
      }
      return { model, thinkingLevel };
    },
  });
}
