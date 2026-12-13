import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import {
  CONFIG_DIR_NAME, getAgentDir, type ExtensionAPI, type ExtensionContext, type ModelRouteRequest,
} from "@earendil-works/pi-coding-agent";
import { setClassifierKey } from "./classifier-key";
import { pickModel, pickSetting, pickTier, type Config, type Tier } from "./picker";

const ID = "auto-model";
const EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

const DEFAULTS: Config = {
  classifier: "typesafe/jev-latest",
  simple: { model: "openai-codex/gpt-5.6-luna", effort: "low" },
  complex: { model: "openai-codex/gpt-6.2-sol", effort: "high" },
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
    const tier = (key: "simple" | "complex"): Tier => {
      if (data[key] === undefined) return base[key];
      const { model = base[key].model, effort = base[key].effort } = record(data[key]);
      const level = EFFORTS.find((level) => level === effort);
      if (level === undefined) throw new Error(`${key}.effort 须为 ${EFFORTS.join("、")} 之一`);
      return { model: modelRef(model).join("/"), effort: level };
    };
    return { classifier, simple: tier("simple"), complex: tier("complex") };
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
  const patch: Record<string, string | Partial<Tier>> = {};
  if (draft.classifier !== saved.classifier) patch.classifier = draft.classifier;
  for (const key of ["simple", "complex"] as const) {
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
    data[key] = typeof value === "string" ? value : { ...record(data[key] ?? {}), ...value };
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

function publishHardProvider(pi: ExtensionAPI, config: Config) {
  const [provider] = modelRef(config.complex.model);
  pi.events.emit("auto-model:hard-provider", provider);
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
      if (key === "classifier") {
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
  if (draft.complex.model !== config.complex.model) publishHardProvider(pi, draft);
  ctx.ui.notify(`Saved ${scope.toLowerCase()} settings`, "info");
}

type Decision = "easy" | "hard" | "fallback";
const EASY_THRESHOLD = 0.8;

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
  const matches = (tier: Tier) => tier.model === ref &&
    (thinkingLevel === undefined || clampThinkingLevel(model, tier.effort) === thinkingLevel);
  if (matches(config.complex)) return "hard";
  if (matches(config.simple)) return "easy";
}

async function decide(request: ModelRouteRequest, ctx: ExtensionContext, config: Config): Promise<Decision> {
  if (request.reason === "direct") return "easy";
  if (request.reason === "continuation") return "hard";
  const content = request.messages.findLast((message) => message.role === "user")?.content;
  if (Array.isArray(content) && content.some((block) => block.type === "image")) return "hard";
  const prompt = typeof content === "string"
    ? content
    : content?.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n") ?? "";
  const text = prompt.trim();
  if (!text) return "hard";
  if (text.length <= 32 && FOLLOW_UPS.has(text.replace(/[。.!！]+$/, "").toLowerCase())) {
    return previousTier(request.previous, config) ?? "hard";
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
            complex: "Nontrivial reasoning, investigation, debugging, design, cross-cutting edits, or missing context needed to judge the work.",
          },
        },
      },
    }, { signal });
    const answer = result.answers.complexity;
    if (timeout.aborted || result.stopReason !== "stop" || answer?.type !== "choice") return "fallback";
    if (answer.choice !== "simple" && answer.choice !== "complex") return "fallback";
    const probability = answer.probabilities[answer.choice];
    if (!Number.isFinite(probability) || probability < 0 || probability > 1) return "fallback";
    return answer.choice === "simple" && probability >= EASY_THRESHOLD ? "easy" : "hard";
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

      const tier = decision === "easy" ? config.simple : config.complex;
      const model = ctx.modelRegistry.find(...modelRef(tier.model));
      if (!model) throw new Error(`${ID}: 模型 ${tier.model} 不在目录中`);
      const thinkingLevel = clampThinkingLevel(model, tier.effort);
      if (reason !== "direct" && ctx.model?.provider === "jev" && ctx.model.id === ID) {
        ctx.ui.setStatus(ID, `auto (${decision} ${model.id})·${thinkingLevel}`);
      }
      return { model, thinkingLevel };
    },
  });
}
