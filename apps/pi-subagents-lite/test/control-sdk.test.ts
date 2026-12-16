import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat } from "node:fs/promises";
import { createConnection } from "node:net";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startSdkControl } from "../src/sdk-control.mjs";

const cli = fileURLToPath(new URL("../src/sdk-control.mjs", import.meta.url));
const run = (...args: string[]) => promisify(execFile)("node", [cli, ...args], {timeout: 4500});
const parent = "t9";
const child = "child_123";
const socketDir = (session: string) => {
	const key = createHash("sha256").update(`${session}:${parent}`).digest("hex").slice(0, 32);
	return `/tmp/pi-lite-sdk-${process.getuid!()}-${key}`;
};

test("status and cancel only reach the requested parent, session and child", async () => {
	const session = randomUUID();
	const dir = socketDir(session);
	const requests: string[] = [];
	const control = await startSdkControl(session, parent, ({action, id}) => {
		requests.push(`${action} ${id}`);
		if (id !== child) return;
		return {
			n: 3, status: action === "status" ? "running" : "aborted", agent: "scout", turns: 2,
			contextPercent: 0, elapsed: "1s", task: "Read", action: "tool: read",
			answer: "\x1b[31manswer\x1b[0m\n" + "好".repeat(4096), messages: ["private"],
		};
	});
	try {
		expect((await lstat(dir)).mode & 0o777).toBe(0o700);
		expect((await lstat(dir + "/control")).mode & 0o777).toBe(0o600);
		await expect(startSdkControl(session, parent, () => undefined)).rejects.toThrow();
		for (const args of [
			["cancel", session, child, "t2"], ["cancel", randomUUID(), child, parent],
			["kill", session, child, parent], ["cancel", session, "../x", parent],
			["cancel", session, child, parent, "extra"], ["cancel", session, child, "remote/t9"],
		]) await expect(run(...args)).rejects.toThrow();
		expect(requests).toHaveLength(0);
		const { stdout } = await run("status", session, child, parent);
		const result = JSON.parse(stdout);
		expect(result).toMatchObject({id: child, n: 3, status: "running", agent: "scout", contextPercent: 0, turns: 2});
		expect(result.answer).toStartWith("answer ");
		expect(result.answer).toEndWith("…");
		expect(Buffer.byteLength(result.answer)).toBeLessThanOrEqual(4096);
		expect(stdout).not.toContain("private");
		const cancel = await run("cancel", session, child, parent);
		expect(JSON.parse(cancel.stdout)).toEqual({id: child, status: "aborted"});
		expect(requests).toEqual(["status child_123", "cancel child_123"]);
		await expect(run("cancel", session, "expired", parent)).rejects.toThrow();
		await chmod(dir, 0o755);
		try { await expect(run("status", session, child, parent)).rejects.toThrow(); }
		finally { await chmod(dir, 0o700); }
		expect(requests.at(-1)).toBe("cancel expired");
	} finally {
		await Promise.all([control.close(), control.close()]);
	}
	await expect(lstat(dir)).rejects.toThrow();
	await expect(run("status", session, child, parent)).rejects.toThrow();
});

test("invalid frames and expired sessions do not dispatch operations", async () => {
	const session = randomUUID();
	let calls = 0;
	const control = await startSdkControl(session, parent, () => { calls++; throw new Error("private"); });
	try {
		const path = socketDir(session) + "/control";
		const valid = JSON.stringify(["cancel", session, child, parent]);
		for (const data of ["{", "x".repeat(4096), valid + "\n" + valid, valid.replace("cancel", "kill"),
			valid.replace(session, "expired"), valid.replace(child, "bad id"), valid.replace(parent, "t7")]) {
			await new Promise<void>(resolve => {
				const socket = createConnection(path);
				socket.on("error", () => {});
				socket.once("close", () => resolve());
				socket.write(data + "\n");
			});
		}
		expect(calls).toBe(0);
		const failure = await run("status", session, child, parent).catch(error => error);
		expect(failure.code).toBe(1);
		expect(failure.stderr).not.toContain("private");
		expect(calls).toBe(1);
	} finally {
		await control.close();
	}
});
