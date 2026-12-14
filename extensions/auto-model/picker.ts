import { clampThinkingLevel, getSupportedThinkingLevels, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { getSelectListTheme, getSettingsListTheme, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { SelectList, SettingsList, truncateToWidth } from "@earendil-works/pi-tui";

export type Tier = { model: string; effort: ModelThinkingLevel };

export const TIER_LABELS = { simple: "Easy", mid: "Mid", complex: "Hard" } as const;
export type TierKey = keyof typeof TIER_LABELS;
export type Config = Record<TierKey, Tier> & { classifier: string; disabledTier: TierKey | null };
type Action = keyof Config | "activate" | "apiKey";

export async function pickSetting(ctx: ExtensionContext, title: string, config: Config, focus: keyof Config) {
  const { simple, mid, complex, classifier, disabledTier } = config;
  const options = new Map<string, Action>([
    [`Easy  ${simple.model} · ${simple.effort}`, "simple"],
    [`Mid  ${mid.model} · ${mid.effort}`, "mid"],
    [`Hard  ${complex.model} · ${complex.effort}`, "complex"],
    [`Classifier  ${classifier}`, "classifier"],
  ]);
  if (ctx.mode === "tui") options.set(`Classifier API key  ${classifier.split("/")[0]}`, "apiKey");
  options.set(`Disabled tier  ${disabledTier ? TIER_LABELS[disabledTier] : "None"}`, "disabledTier");
  if (ctx.model?.provider !== "jev" || ctx.model.id !== "auto-model") options.set("Activate jev/auto-model", "activate");
  if (ctx.mode !== "tui") {
    const choice = await ctx.ui.select(`${title} · Close to save`, [...options.keys()]);
    return choice ? options.get(choice) : undefined;
  }

  return ctx.ui.custom<Action | undefined>((_tui, theme, _keys, done) => {
    const items = [...options.keys()].map((label) => ({ label, value: label }));
    const list = new SelectList(items, items.length, getSelectListTheme());
    list.setSelectedIndex([...options.values()].indexOf(focus));
    list.onSelect = (item) => done(options.get(item.value));
    list.onCancel = () => done(undefined);
    return {
      render: (width) => [
        theme.fg("accent", truncateToWidth(title, width)),
        ...list.render(width),
        theme.fg("dim", truncateToWidth("Enter: Edit · Esc: Save and exit", width)),
      ],
      invalidate: () => list.invalidate(),
      handleInput: (data) => list.handleInput(data),
    };
  }, { blocked: { kind: "question", message: title } });
}

export async function pickDisabledTier(ctx: ExtensionContext) {
  const options = new Map<string, TierKey | null>([
    ["None (all enabled)", null],
    ["Easy", "simple"],
    ["Mid", "mid"],
    ["Hard", "complex"],
  ]);
  const choice = await ctx.ui.select("Disable at most one tier", [...options.keys()]);
  return choice === undefined ? undefined : options.get(choice);
}

export async function pickModel(
  ctx: ExtensionContext,
  models: readonly { provider: string; id: string }[],
  current: string,
) {
  const refs = models.map(({ provider, id }) => `${provider}/${id}`);
  if (!refs.length) {
    ctx.ui.notify("No models available. Configure provider credentials first.", "warning");
    return;
  }
  if (ctx.mode !== "tui") return ctx.ui.select(`Select model · Current: ${current}`, refs);

  return ctx.ui.custom<string | undefined>((_tui, _theme, _keys, done) => {
    const items = refs.map((id) => ({
      id, label: id, currentValue: id === current ? "✓" : "", values: [id],
    }));
    const list = new SettingsList(
      items, 10, getSettingsListTheme(), done, () => done(undefined), { enableSearch: true },
    );
    list.selectItem(current);
    return list;
  }, { blocked: { kind: "question", message: "Select model" } });
}

export async function pickTier(ctx: ExtensionContext, current: Tier): Promise<Tier | undefined> {
  const models = ctx.modelRegistry.getAvailable().filter((m) => m.api !== "pi-virtual");
  const model = await pickModel(ctx, models, current.model);
  if (!model) return;
  const target = models.find((m) => `${m.provider}/${m.id}` === model);
  if (!target) return;

  const preferred = clampThinkingLevel(target, current.effort);
  const levels = [preferred, ...getSupportedThinkingLevels(target).filter((level) => level !== preferred)];
  const selected = levels.length === 1 ? preferred : await ctx.ui.select(`${model} · Thinking level`, levels);
  const effort = levels.find((level) => level === selected);
  return effort ? { model, effort } : undefined;
}
