import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import extension from "../src/extension.ts";

async function until<T>(probe: () => T | Promise<T>) {
	for (let i = 0; i < 500; i++) {
		const result = await probe();
		if (result) return result;
		await Bun.sleep(15);
	}
	throw new Error("Expected worker state did not arrive");
}

async function fixture(maxConcurrency?: number) {
	const root = mkdtempSync(join(tmpdir(), "pi-sdk-job-"));
	if (maxConcurrency !== undefined) {
		writeFileSync(join(root, "subagents.json"), JSON.stringify({ maxConcurrency }));
		mkdirSync(join(root, ".pi"));
		writeFileSync(join(root, ".pi", "subagents.json"), JSON.stringify({ maxConcurrency: 128 }));
	}
	const previous = { ...process.env };
	process.env.PI_CODING_AGENT_DIR = root;
	process.env.HC_TERMINAL_ID = "t99";
	delete process.env.PI_LITE_WORKER;
	const runtime = await ModelRuntime.create({
		authPath: join(root, "auth.json"), modelsPath: null, modelsStorePath: join(root, "store.json"),
		allowModelNetwork: false, refreshOnCreate: false,
	});
	const fake = fauxProvider({ provider: "offline", models: [{id: "fixture"}] });
	runtime.registerNativeProvider(fake.provider);
	const tools: Record<string, any> = {}, handlers: Record<string, Function[]> = {}, commands: Record<string, any> = {};
	const labels: any[] = [], notices: string[] = [];
	const ctx = {
		cwd: root, mode: "tui", hasUI: true, ui: { notify: (message: string) => notices.push(message) },
		model: fake.getModel(), modelRegistry: new ModelRegistry(runtime),
		sessionManager: { getSessionId: () => "test" },
	};
	extension({
		on(name: string, handler: Function) { (handlers[name] ??= []).push(handler); },
		registerTool(tool: any) { tools[tool.name] = tool; },
		registerCommand(name: string, command: any) { commands[name] = command; },
		sendMessage() {}, appendEntry() {},
		async exec(command: string, args: string[]) {
			assertLabel(command, args);
			const value = args[2].slice("gitui.children=".length);
			labels.push(value && JSON.parse(value));
			return {code: 0};
		},
	} as any);
	function assertLabel(command: string, args: string[]) {
		expect(command).toBe("hc");
		expect(args.slice(0, 2)).toEqual(["label", "t99"]);
		expect(args[2]).toStartWith("gitui.children=");
	}
	for (const start of handlers.session_start) await start({reason: "startup"}, ctx);
	return {
		fake, labels, notices,
		run: (args: object) => tools.subagent.execute("call", args, undefined, undefined, ctx),
		status: async (id: string, taskIndex?: number) => (await tools.subagent_status.execute("status", { id, taskIndex })).details,
		command: (text: string) => commands.tasks.handler(text, ctx),
		async close() {
			for (const stop of handlers.session_shutdown) await stop({reason: "quit"});
			for (const key of ["PI_CODING_AGENT_DIR","HC_TERMINAL_ID","PI_LITE_WORKER"]) {
				if (previous[key] === undefined) delete process.env[key];
				else process.env[key] = previous[key];
			}
			rmSync(root, { recursive: true, force: true });
		},
	};
}

test("the agent can run 128 independent SDK workers together without startup options", async () => {
	const f = await fixture();
	const gate = Promise.withResolvers<void>();
	try {
		const tasks = Array.from({ length: 128 }, (_, i) => ({ agent: "worker", task: "unique_" + i }));
		let started = 0;
		f.fake.setResponses(tasks.map(() => async context => {
			started++;
			await gate.promise;
			const prompt = JSON.stringify(context.messages.at(-1));
			return fauxAssistantMessage(prompt.match(/unique_\d+/)?.[0] ?? "missing");
		}));
		const result = f.run({ tasks, background: false });
		await until(() => started === 128);
		gate.resolve();
		const { details } = await result;
		expect(details.results.every((r: any) => r.status === "completed")).toBe(true);
		expect(details.results.map((r: any) => r.messages.at(-1).content[0].text)).toEqual(tasks.map(t => t.task));
		expect(f.fake.state.callCount).toBe(128);
		const tooMany = await f.run({ tasks: [...tasks, tasks[0]] });
		expect(tooMany.content[0].text).toContain("Max is 128");
	} finally {
		gate.resolve();
		await f.close();
	}
}, 25_000);

test("SDK batches choose separate limits and share the user ceiling across calls", async () => {
	const f = await fixture(4);
	const gate = Promise.withResolvers<void>();
	try {
		let active = 0, peak = 0;
		f.fake.setResponses(Array.from({ length: 12 }, () => async () => {
			peak = Math.max(peak, ++active);
			await gate.promise;
			await Bun.sleep(10);
			active--;
			return fauxAssistantMessage("done");
		}));
		const dispatch = async (concurrency?: number) => {
			const tasks = Array.from({ length: 6 }, (_, i) => ({ agent: "worker", task: "work_" + i }));
			const job = await f.run({ tasks, concurrency });
			return job.content[0].text.split(": ")[1];
		};
		const a = await dispatch(1);
		const b = await dispatch(128);
		await until(() => active === 4);
		const running = async (id: string) => (await f.status(id)).children.filter((c: any) => c.status === "running").length;
		expect(await running(a)).toBe(1);
		expect(await running(b)).toBe(3);
		gate.resolve();
		for (const id of [a, b]) await until(async () => (await f.status(id)).status === "completed");
		expect(peak).toBe(4);
		expect(f.fake.state.callCount).toBe(12);
	} finally {
		gate.resolve();
		await f.close();
	}
}, 20_000);

test("only parallel SDK tasks accept a valid concurrency", async () => {
	const f = await fixture();
	try {
		const task = { agent: "scout", task: "test" };
		const tasks = [task, task];
		for (const args of [
			...[-1, 0, 1.5, 129, "3"].map(concurrency => ({ tasks, concurrency })),
			{ ...task, concurrency: 1 }, { chain: tasks, concurrency: 2 }, { tasks, backend: "json", concurrency: 2 },
		]) {
			const result = await f.run(args);
			expect(result.details.isError).toBe(true);
			expect(result.content[0].text).toContain("concurrency");
		}
		expect(f.fake.state.callCount).toBe(0);
	} finally { await f.close(); }
});

test("Herdr controls cancel only the selected SDK session and /tasks resumes its sibling", async () => {
	const f = await fixture();
	const gate = Promise.withResolvers<void>();
	try {
		f.fake.setResponses([0,1].map(() => async (_context, options) => {
			await Promise.race([gate.promise,new Promise(resolve => options?.signal?.addEventListener("abort", resolve, {once:true}))]);
			return fauxAssistantMessage("sibling answer");
		}));
		const job = await f.run({ tasks: ["one", "two"].map(task => ({ agent: "scout", task })) });
		const id = job.content[0].text.split(": ")[1];
		const label = await until(() => f.labels.at(-1)?.children?.every((c:any) => c.status==="running") && f.labels.at(-1));
		expect(label.children).toHaveLength(2);
		const [a,b] = label.children;
		expect(a.backend).toBe("sdk");
		expect(a.terminal).toBeUndefined();
		expect(a.id).not.toBe(b.id);
		const cli = async (action: string, child: any) => JSON.parse((await promisify(execFile)("node", [
			join(import.meta.dir, "../src/sdk-control.mjs"), action, label.session, child.id, "t99",
		])).stdout);
		expect((await cli("status", a)).n).toBe(1);
		await cli("cancel", a);
		await until(async () => (await f.status(id, 0)).status === "aborted");
		expect((await f.status(id, 1)).status).toBe("running");
		gate.resolve();
		await until(async () => (await f.status(id, 1)).status === "completed");
		expect((await cli("status", b)).answer).toBe("sibling answer");
		await expect(cli("cancel", b)).rejects.toThrow();
		f.fake.setResponses([context => fauxAssistantMessage(JSON.stringify(context.messages).includes("sibling answer") ? "resumed" : "lost history")]);
		await f.command("2 verify");
		const next = f.notices.at(-1)!.split(": ")[1];
		await until(async () => (await f.status(next)).status === "completed");
		expect((await f.status(next)).conclusion).toBe("resumed");
	} finally { gate.resolve(); await f.close(); }
}, 20_000);

test("Herdr shows a full SDK batch and canceled queued tasks never reach the provider", async () => {
	const f = await fixture();
	const gate = Promise.withResolvers<void>();
	try {
		const tasks = Array.from({ length: 128 }, (_, i) => ({ agent: "scout", task: "batch_" + i }));
		f.fake.setResponses(tasks.map(() => async () => {
			await gate.promise;
			return fauxAssistantMessage("done");
		}));
		const cap = 7;
		const job = await f.run({ tasks, concurrency: cap });
		const id = job.content[0].text.split(": ")[1];
		const label = await until(() => f.labels.at(-1)?.children?.length === 128 && f.labels.at(-1));
		expect(label.children.filter((child: any) => child.status === "running")).toHaveLength(cap);
		expect(new Set(label.children.map((child: any) => child.id)).size).toBe(128);
		const last = label.children.at(-1);
		expect(last.status).toBe("pending");
		await promisify(execFile)("node", [
			join(import.meta.dir, "../src/sdk-control.mjs"), "cancel", label.session, last.id, "t99",
		]);
		await until(async () => (await f.status(id, tasks.length - 1)).status === "skipped");
		gate.resolve();
		await until(async () => (await f.status(id)).status !== "running");
		const expected = tasks.length - 1;
		expect((await f.status(id)).children.filter((child: any) => child.status === "completed")).toHaveLength(expected);
		expect(f.fake.state.callCount).toBe(expected);
	} finally {
		gate.resolve();
		await f.close();
	}
}, 25_000);
