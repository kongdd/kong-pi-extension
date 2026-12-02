import type { Message } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Child = { agent: string; task: string; status: string; messages: Message[] };
type Entry = { child: Child; started?: number; ended?: number };

export const short = (text: string, limit: number) => {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
};

export function lastAction(messages: Message[]) {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role !== "assistant") continue;
		for (let j = message.content.length - 1; j >= 0; j--) {
			const part = message.content[j];
			if (part.type === "toolCall") return `tool: ${part.name}`;
			if (part.type === "text" && part.text.trim()) return short(part.text, 80);
		}
	}
	return "—";
}

export function createTasksView(pi: ExtensionAPI) {
	const tasks = new Map<string, Entry[]>();
	pi.registerCommand("tasks", {
		description: "Show subagent tasks",
		handler: async (_args, ctx) => {
			const now = Date.now();
			const lines = [...tasks.values()].flatMap((entries) => entries.map(({ child, started, ended }) => {
				const elapsed = started === undefined ? "—" : `${Math.max(0, Math.floor(((ended ?? now) - started) / 1000))}s`;
				return `${short(child.agent, 40)} | ${short(child.task, 80)} | ${child.status} | ${lastAction(child.messages)} | ${elapsed}`;
			}));
			ctx.ui.notify(lines.join("\n") || "No subagent tasks.", "info");
		},
	});
	return {
		update(id: string, children: Child[]) {
			const entries = tasks.get(id) ?? [];
			const now = Date.now();
			for (let i = 0; i < children.length; i++) {
				const child = children[i];
				const entry = entries[i] ?? { child };
				entry.child = child;
				if (child.status === "running") entry.started ??= now;
				else if (child.status !== "pending") entry.ended ??= now;
				entries[i] = entry;
			}
			tasks.set(id, entries);
		},
		delete(id: string) { tasks.delete(id); },
		clear() { tasks.clear(); },
	};
}
