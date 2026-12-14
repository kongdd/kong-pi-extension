import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverAgents } from "../src/agents.ts";
import { modelConfigPath, readRoleModels } from "../src/model-config.ts";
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
