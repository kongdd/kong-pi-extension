import { expect, test } from "bun:test";
import { createTasksView } from "../src/tasks-view.ts";

test("tasks command shows each child's state, action and elapsed time without sending a model message", async () => {
	let command: any;
	const view = createTasksView({ registerCommand(name: string, value: any) { expect(name).toBe("tasks"); command = value; } } as any);
	const output: string[] = [];
	const ctx = { ui: { notify(text: string) { output.push(text); } } };
	await command.handler("", ctx);
	expect(output.pop()).toBe("No subagent tasks.");

	const original = Date.now;
	let now = 1000;
	Date.now = () => now;
	try {
		const usage = { turns: 2, input: 101, output: 22, cacheRead: 33, cacheWrite: 44 };
		const pending = { usage, agent: "scout", task: "Find\nfiles", status: "pending", messages: [] };
		view.update("job", [pending, { ...pending, agent: "implement", task: "Fix" }]);
		view.update("job", [{ ...pending, status: "running", messages: [{ role: "assistant", content: [{ type: "toolCall", name: "read", arguments: {} }] }] } as any]);
		now = 4500;
		await command.handler("", ctx);
		expect(output.pop()).toBe("#1 scout | Find files | running | tool: read | 3s\n#2 implement | Fix | pending | — | —");
		view.update("job", [{ ...pending, status: "completed", messages: [{ role: "assistant", content: [{ type: "text", text: "Done\nnow" }] }] } as any]);
		now = 9000;
		await command.handler("", ctx);
		expect(output.pop()).toContain("scout | Find files | completed | Done now | 3s");
		await command.handler("1", ctx);
		expect(output.pop()).toContain("Turns: 2 | Tokens: input 101, output 22, cache read 33, cache write 44");
		await command.handler("2 hold on", ctx);
		expect(output.pop()).toContain("Wait until it starts");
		view.delete("job");
		view.update("next", [pending]);
		await command.handler("1 stale", ctx);
		expect(output.pop()).toContain("Unknown task #1");
		await command.handler("3", ctx);
		expect(output.pop()).toStartWith("#3 scout");
		await command.handler("invalid", ctx);
		expect(output.pop()).toStartWith("Usage:");
		view.clear();
		await command.handler("", ctx);
		expect(output.pop()).toBe("No subagent tasks.");
	} finally {
		Date.now = original;
	}
});
