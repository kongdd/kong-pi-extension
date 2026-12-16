import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverAgents } from "../src/agents.ts";
import { modelConfigPath, readMaxConcurrency, readRoleModels, updateRoleModel } from "../src/model-config.ts";
import { modelSettingsCommand } from "../src/model-settings.ts";

test("subagents defaults to local; reset inherits global", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-model-"));
	const old = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, "global");
	try {
		let choice = "test/global";
		const ctx = {
			cwd: root, mode: "tui", hasUI: true,
			modelRegistry: { getAvailable: () => [] },
			ui: {
				select: (_: string, rows: string[]) => rows.find(row => row.startsWith("worker ·")),
				custom: () => choice,
				notify: (msg: string, level: string) => { if (level === "error") throw Error(msg); },
			},
		};
		const set = (scope: string) => modelSettingsCommand.handler(scope, ctx as any);
		const worker = () => discoverAgents(root, "user").agents.find(a => a.name === "worker")?.model;
		await set("global");
		choice = "test/local";
		await set("");
		expect(worker()).toBe(choice);
		expect(readRoleModels(modelConfigPath(root)).worker).toBe(choice);
		expect(readRoleModels().worker).toBe("test/global");
		choice = "";
		await set("local");
		expect(worker()).toBe("test/global");
	} finally {
		if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = old;
		rmSync(root, { recursive: true, force: true });
	}
});

test("the user ceiling survives model edits and malformed limits cannot cause a burst", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-limit-"));
	const file = join(root, "subagents.json");
	try {
		expect(readMaxConcurrency(100, file)).toBe(100);
		writeFileSync(file, JSON.stringify({ maxConcurrency: 7 }));
		updateRoleModel(file, "worker", undefined, "test/worker");
		expect(readMaxConcurrency(100, file)).toBe(7);
		expect(readMaxConcurrency(4, file)).toBe(4);
		for (const value of [0, -1, 2.5, null, "100"]) {
			writeFileSync(file, JSON.stringify({ maxConcurrency: value }));
			expect(readMaxConcurrency(100, file)).toBe(1);
		}
		writeFileSync(file, "{");
		expect(readMaxConcurrency(100, file)).toBe(1);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
