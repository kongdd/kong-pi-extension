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
		const pending = { agent: "scout", task: "Find\nfiles", status: "pending", messages: [] };
		view.update("job", [pending, { agent: "implement", task: "Fix", status: "pending", messages: [] }]);
		view.update("job", [{ ...pending, status: "running", messages: [{ role: "assistant", content: [{ type: "toolCall", name: "read", arguments: {} }] }] } as any]);
		now = 4500;
		await command.handler("", ctx);
		expect(output.pop()).toBe("scout | Find files | running | tool: read | 3s\nimplement | Fix | pending | — | —");
		view.update("job", [{ ...pending, status: "completed", messages: [{ role: "assistant", content: [{ type: "text", text: "Done\nnow" }] }] } as any]);
		now = 9000;
		await command.handler("", ctx);
		expect(output.pop()).toContain("scout | Find files | completed | Done now | 3s");
		view.delete("job");
		await command.handler("", ctx);
		expect(output.pop()).toBe("No subagent tasks.");
	} finally {
		Date.now = original;
	}
});
