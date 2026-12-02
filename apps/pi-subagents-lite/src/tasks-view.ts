import type { Message } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { inboxes } from "./instructions.ts";

type Child = {
	agent: string;
	task: string;
	status: string;
	messages: Message[];
	usage: { turns: number; input: number; output: number; cacheRead: number; cacheWrite: number };
};
type Entry = { number: number; child: Child; started?: number; ended?: number };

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

function taskLine({ number, child, started, ended }: Entry) {
	const elapsed = started === undefined ? "—" : `${Math.max(0, Math.floor(((ended ?? Date.now()) - started) / 1000))}s`;
	return `#${number} ${short(child.agent, 40)} | ${short(child.task, 80)} | ${child.status} | ${lastAction(child.messages)} | ${elapsed}`;
}

export function createTasksView(pi: ExtensionAPI) {
	const tasks = new Map<string, Entry[]>();
	let next = 1;
	let session = 0;
	pi.registerCommand("tasks", {
		description: "List subagents, show usage (/tasks N), or queue an instruction (/tasks N text)",
		handler: async (args, ctx) => {
			const entries = [...tasks.values()].flat();
			if (!args.trim()) return ctx.ui.notify(entries.map(taskLine).join("\n") || "No subagent tasks.", "info");
			const match = /^([1-9]\d*)(?:\s+([\s\S]+))?$/.exec(args.trim());
			if (!match) return ctx.ui.notify("Usage: /tasks [number [instruction]]", "warning");
			const entry = entries.find((e) => e.number === Number(match[1]));
			if (!entry) return ctx.ui.notify(`Unknown task #${match[1]}. Use /tasks to list tasks.`, "warning");
			const { child, number } = entry;
			if (!match[2]) {
				const u = child.usage;
				const tokens = `input ${u.input}, output ${u.output}, cache read ${u.cacheRead}, cache write ${u.cacheWrite}`;
				return ctx.ui.notify(`${taskLine(entry)}\nTurns: ${u.turns} | Tokens: ${tokens}`, "info");
			}
			const send = inboxes.get(child);
			if (!send || child.status !== "running") {
				const hint = child.status === "pending" ? "Wait until it starts." : "Use resume if a checkpoint is available.";
				return ctx.ui.notify(`Task #${number} is ${child.status}; nothing queued. ${hint}`, "warning");
			}
			try {
				const receipt = send(match[2]);
				const origin = session;
				ctx.ui.notify(`Task #${number}: queued for the next turn; current actions are not undone.`, "info");
				void receipt.then((ok) => {
					if (session !== origin) return;
					const status = ok ? "instruction delivered." : "ended before delivery; use resume to retry if available.";
					ctx.ui.notify(`Task #${number}: ${status}`, ok ? "info" : "warning");
				});
			} catch (error) {
				ctx.ui.notify(`Task #${number}: not queued. ${String(error)}`, "warning");
			}
		},
	});
	return {
		update(id: string, children: Child[]) {
			const entries = tasks.get(id) ?? [];
			const now = Date.now();
			for (let i = 0; i < children.length; i++) {
				const child = children[i];
				const entry = entries[i] ?? { number: next++, child };
				entry.child = child;
				if (child.status === "running") entry.started ??= now;
				else if (child.status !== "pending") entry.ended ??= now;
				entries[i] = entry;
			}
			tasks.set(id, entries);
		},
		delete(id: string) { tasks.delete(id); },
		clear() { tasks.clear(); next = 1; session++; },
	};
}
