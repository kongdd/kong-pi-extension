import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export type RoleModels = Record<string, unknown>;

export const modelConfigPath = (cwd?: string) =>
	join(cwd ? join(cwd, ".pi") : getAgentDir(), "subagents.json");

function readSource(file: string): string | undefined {
	try {
		return fs.readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
}

function record(value: unknown, name: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${name} 须为 JSON 对象`);
	return value as Record<string, unknown>;
}

function decode(source: string | undefined) {
	const data = source === undefined ? {} : record(JSON.parse(source), "配置");
	const models = data.models === undefined ? {} : record(data.models, "models");
	return { data, models };
}

export function readRoleModels(file = modelConfigPath()): RoleModels {
	return decode(readSource(file)).models;
}

// Only the user's config can set the session ceiling. A project cannot raise it.
export function readMaxConcurrency(ceiling: number, file = modelConfigPath()): number {
	try {
		const source = readSource(file);
		if (source === undefined) return ceiling;
		const value = record(JSON.parse(source), "配置").maxConcurrency;
		if (value === undefined) return ceiling;
		if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return Math.min(value, ceiling);
	} catch {
		// Never turn a broken limit into a large burst of model calls.
	}
	return 1;
}

export function roleOverride(models: RoleModels, role: string): unknown {
	return Object.hasOwn(models, role) ? models[role] : undefined;
}

export function updateRoleModel(file: string, role: string, expected: unknown, model?: string): boolean {
	const target = fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() ? fs.realpathSync(file) : file;
	const stat = fs.statSync(target, { throwIfNoEntry: false });
	if (stat && !stat.isFile()) throw new Error("配置须为普通文件");
	const source = readSource(target);
	const { data, models } = decode(source);
	const current = roleOverride(models, role);
	if (!isDeepStrictEqual(expected, current)) throw new Error("此角色的配置已被修改，请重试");
	if (model === current) return false;

	const next = { ...models, [role]: model };
	if (model === undefined) delete next[role];
	fs.mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
	const temp = `${target}.${randomUUID()}.tmp`;
	const fd = fs.openSync(temp, "wx", 0o600);
	try {
		try {
			fs.writeFileSync(fd, JSON.stringify({ ...data, models: next }, null, 2) + "\n");
			if (stat) fs.fchmodSync(fd, stat.mode & 0o777);
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		// Recheck just before replacing the file, including a possible symlink retarget.
		const resolved = fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() ? fs.realpathSync(file) : file;
		if (target !== resolved || readSource(target) !== source) throw new Error("配置已被修改，请重试");
		fs.renameSync(temp, target);
	} finally {
		fs.rmSync(temp, { force: true });
	}
	return true;
}
