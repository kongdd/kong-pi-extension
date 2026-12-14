import { getSettingsListTheme, type ExtensionAPI, type ExtensionContext, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { SettingsList, stripTerminalSequences, truncateToWidth } from "@earendil-works/pi-tui";
import { discoverAgents, modelReference, resolveAgentModel } from "./agents.ts";
import { modelConfigPath, readRoleModels, roleOverride, updateRoleModel } from "./model-config.ts";

const reset = "";
const oneLine = (text: string) => stripTerminalSequences(text).replace(/\s+/g, " ");

function selectModel(ctx: ExtensionContext, role: string, current?: string) {
	const refs = [...new Set(ctx.modelRegistry.getAvailable().map(modelReference))].sort();
	const title = refs.length ? `${role}：选择子代理模型` : `${role}：无可用模型，请先用 /login 配置凭据`;
	const options = [{ id: reset, label: "清除此级设置（继承上级）" }, ...refs.map((id) => ({ id, label: oneLine(id) }))];
	return ctx.ui.custom<string | undefined>((_tui, theme, _keys, done) => {
		const items = options.map(({ id, label }) => ({ id, label, currentValue: id === current ? "当前" : "", values: [id] }));
		const list = new SettingsList(items, 10, getSettingsListTheme(), done, () => done(undefined), { enableSearch: true });
		if (current) list.selectItem(current);
		return {
			capturesViewportInput: list.capturesViewportInput,
			render: (width) => [theme.fg("accent", truncateToWidth(title, width)), ...list.render(width)],
			invalidate: () => list.invalidate(),
			handleInput: (data) => list.handleInput(data),
		};
	}, { blocked: { kind: "question", message: title } });
}

export const modelSettingsCommand: Parameters<ExtensionAPI["registerCommand"]>[1] = {
	description: "Set the model for each subagent role",
	async handler(args, ctx) {
		const scope = args.trim() || "local";
		if (scope !== "local" && scope !== "global") return ctx.ui.notify("用法：/subagents [local|global]", "warning");
		const file = modelConfigPath(scope === "local" ? ctx.cwd : undefined);
		if (ctx.mode !== "tui" || !ctx.hasUI) {
			const message = `/subagents 仅支持 Pi TUI。也可编辑 ${file} 的 models 配置。`;
			if (ctx.hasUI) ctx.ui.notify(message, "warning");
			else process.stderr.write(`${message}\n`);
			return;
		}
		try {
			const models = readRoleModels(file);
			const effective = scope === "local" ? { ...readRoleModels(), ...models } : models;
			const inherited = ctx.model && modelReference(ctx.model);
			const roles = discoverAgents(ctx.cwd, "user", effective).agents.map((agent) => {
				const current = resolveAgentModel(agent, inherited);
				const label = oneLine(`${agent.name} · ${current ?? "Pi 默认"}${agent.model === undefined && inherited ? "（继承 Master）" : ""}`);
				return { agent, current, label };
			});
			if (!roles.length) return ctx.ui.notify("没有可配置的子代理角色。", "warning");
			const choice = await ctx.ui.select(`${scope} · 子代理角色 · 当前模型`, roles.map(({ label }) => label));
			const selected = roles.find(({ label }) => label === choice);
			if (!selected) return;
			const role = selected.agent.name;
			const model = await selectModel(ctx, oneLine(role), selected.current);
			if (model === undefined) return;
			const changed = await withFileMutationQueue(file, async () => updateRoleModel(file, role, roleOverride(models, role), model || undefined));
			if (changed) ctx.ui.notify(`${scope} · ${oneLine(role)}：${model ? oneLine(model) : "已恢复默认"}；仅对新派任务生效。`, "info");
		} catch (error) {
			ctx.ui.notify(`${file}：${error instanceof Error ? error.message : String(error)}`, "error");
		}
	},
};
