/**
 * Subagent Tool - Delegate tasks to specialized agents
 *
 * Each SDK worker has an isolated Pi session in the current process.
 *
 * Supports three modes:
 *   - Single: { agent: "name", task: "..." }
 *   - Parallel: { tasks: [{ agent: "name", task: "..." }, ...] }
 *   - Chain: { chain: [{ agent: "name", task: "... {previous} ..." }, ...] }
 *
 * Native Herdr terminals and standalone JSON processes are explicit opt-ins.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentToolResult, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import {
	CONFIG_DIR_NAME,
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type ExtensionAPI,
	type ExtensionContext,
	formatReadLineRange,
	getAgentDir,
	getMarkdownTheme,
	type JsonAgentSessionEvent,
	type ToolDefinition,
	truncateHead,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { readMaxConcurrency } from "./model-config.ts";
import { modelSettingsCommand } from "./model-settings.ts";
import { type AgentConfig, type AgentScope, discoverAgents, resolveAgentThinking } from "./agents.ts";
import { createChildNotifications } from "./child-notifications.ts";
import { inboxes, instructionType, openInbox } from "./instructions.ts";
import { createBridge, type WorkerEvent } from "./native-bridge.ts";
import { closeTerminal, launchTerminal } from "./native-terminal.ts";
import { getPiInvocation } from "./pi-invocation.ts";
import { childAction, createTasksView, herdrParent, short } from "./tasks-view.ts";
import { runSdkWorker } from "./sdk-worker.ts";

const PROCESS_LIMIT = 16;
const SDK_BATCH_LIMIT = 128;
type Backend = "sdk" | "native" | "json";
const SNAPSHOT_BUDGET = 8 * 1024 * 1024;
const HISTORY_BUDGET = 16 * 1024 * 1024;
const STDERR_LIMIT = 64 * 1024;
const COLLAPSED_ITEM_COUNT = 10;
const PER_TASK_OUTPUT_CAP = 50 * 1024;
const TRUNCATION_NOTICE_RESERVE = 256;
const RELOAD_GRACE_MS = 30_000;

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1000000).toFixed(1)}M`;
}

function formatUsageStats(
	usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cost: number;
		contextTokens?: number;
		turns?: number;
	},
	model?: string,
): string {
	const parts: string[] = [];
	if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
	if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
	if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
	if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
	if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
	if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`);
	if (usage.contextTokens && usage.contextTokens > 0) {
		parts.push(`ctx:${formatTokens(usage.contextTokens)}`);
	}
	if (model) parts.push(model);
	return parts.join(" ");
}

function formatToolCall(
	toolName: string,
	args: Record<string, unknown>,
	themeFg: (color: any, text: string) => string,
): string {
	const shortenPath = (p: string) => {
		const home = os.homedir();
		return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
	};

	switch (toolName) {
		case "bash": {
			const command = (args.command as string) || "...";
			const preview = command.length > 60 ? `${command.slice(0, 60)}...` : command;
			return themeFg("muted", "$ ") + themeFg("toolOutput", preview);
		}
		case "read": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const lineRange = formatReadLineRange(args.offset, args.limit);
			let text = themeFg("accent", filePath);
			if (lineRange) {
				text += themeFg("warning", lineRange);
			}
			return themeFg("muted", "read ") + text;
		}
		case "write": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const content = (args.content || "") as string;
			const lines = content.split("\n").length;
			let text = themeFg("muted", "write ") + themeFg("accent", filePath);
			if (lines > 1) text += themeFg("dim", ` (${lines} lines)`);
			return text;
		}
		case "edit": {
			const rawPath = (args.file_path || args.path || "...") as string;
			return themeFg("muted", "edit ") + themeFg("accent", shortenPath(rawPath));
		}
		case "ls": {
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "ls ") + themeFg("accent", shortenPath(rawPath));
		}
		case "find": {
			const pattern = (args.pattern || "*") as string;
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "find ") + themeFg("accent", pattern) + themeFg("dim", ` in ${shortenPath(rawPath)}`);
		}
		case "grep": {
			const pattern = (args.pattern || "") as string;
			const rawPath = (args.path || ".") as string;
			return (
				themeFg("muted", "grep ") +
				themeFg("accent", `/${pattern}/`) +
				themeFg("dim", ` in ${shortenPath(rawPath)}`)
			);
		}
		default: {
			const argsStr = JSON.stringify(args);
			const preview = argsStr.length > 50 ? `${argsStr.slice(0, 50)}...` : argsStr;
			return themeFg("accent", toolName) + themeFg("dim", ` ${preview}`);
		}
	}
}

interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
}

type ChildStatus = "pending" | "running" | "completed" | "partial" | "failed" | "aborted" | "skipped";
type JobStatus = Exclude<ChildStatus, "pending" | "skipped">;

interface SingleResult {
	agent: string;
	agentSource: AgentConfig["source"] | "unknown";
	task: string;
	status: ChildStatus;
	exitCode: number | null;
	messages: Message[];
	stderr: string;
	usage: UsageStats;
	model?: string;
	stopReason?: string;
	errorMessage?: string;
	terminationSignal?: NodeJS.Signals;
	step?: number;
	resumeId?: string;
	resumeUnavailable?: "expired" | "too_large";
	terminal?: string;
	contextPercent?: number;
	action?: string;
	summary?: string;
}

interface SubagentDetails {
	mode: "single" | "parallel" | "chain";
	results: SingleResult[];
	isError: boolean;
}

type Snapshot = { bytes: Buffer; start: number; jobId?: string; taskIndex?: number; resumeIds: string[] };

function getFinalOutput(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role === "assistant") {
			const text = msg.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
			if (text) return text;
		}
	}
	return "";
}

const finalOutput = (result: SingleResult) => result.summary ?? getFinalOutput(result.messages);

function isFailedResult(result: SingleResult): boolean {
	return result.status === "failed" || result.status === "aborted" || result.status === "skipped";
}

function getFailureEvidence(result: SingleResult): string {
	const evidence: string[] = [];
	const seen = new Set<string>();
	const add = (label: string, value: string | undefined) => {
		const text = value?.trim();
		if (!text || seen.has(text)) return;
		seen.add(text);
		evidence.push(`${label}: ${text}`);
	};

	add("Error", result.errorMessage);
	add("Signal", result.terminationSignal);
	add("stderr", result.stderr);
	add("Assistant output", finalOutput(result));
	return evidence.join("\n\n") || "(no output)";
}

function getFailureSummary(result: SingleResult): string {
	return (
		result.errorMessage?.trim() ||
		(result.terminationSignal ? `Terminated by signal ${result.terminationSignal}` : "") ||
		result.stderr.trim() ||
		finalOutput(result) ||
		"(no output)"
	);
}

function getResultOutput(result: SingleResult): string {
	if (result.status === "partial") return `[partial] ${result.errorMessage}.\n${finalOutput(result) || childAction(result)}`;
	return isFailedResult(result) ? getFailureEvidence(result) : finalOutput(result) || "(no output)";
}

function truncateParallelOutput(output: string): string {
	const byteLength = Buffer.byteLength(output, "utf8");
	if (byteLength <= PER_TASK_OUTPUT_CAP) return output;

	const bytes = Buffer.from(output, "utf8");
	let end = PER_TASK_OUTPUT_CAP;
	while ((bytes[end] & 0xc0) === 0x80) end--;
	return `${bytes.subarray(0, end).toString("utf8")}\n\n[Output truncated: ${byteLength - end} bytes omitted. Full output preserved in tool details.]`;
}

function truncateModelOutput(output: string): string {
	const initial = truncateHead(output);
	if (!initial.truncated) return output;

	const body = truncateHead(output, {
		maxLines: DEFAULT_MAX_LINES - 2,
		maxBytes: DEFAULT_MAX_BYTES - TRUNCATION_NOTICE_RESERVE,
	});
	const omittedBytes = initial.totalBytes - body.outputBytes;
	const notice = `[Output truncated: ${omittedBytes} bytes omitted. Full output preserved in tool details.]`;
	return body.content ? `${body.content}\n\n${notice}` : notice;
}

type DisplayItem = { type: "text"; text: string } | { type: "toolCall"; name: string; args: Record<string, any> };

function getDisplayItems(messages: Message[]): DisplayItem[] {
	const items: DisplayItem[] = [];
	for (const msg of messages) {
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") items.push({ type: "text", text: part.text });
				else if (part.type === "toolCall") items.push({ type: "toolCall", name: part.name, args: part.arguments });
			}
		}
	}
	return items;
}

type OnUpdateCallback = (partial: AgentToolResult<SubagentDetails>) => void;

type Checkpoint = { backend: "sdk" | "json"; bytes: Buffer; agent: AgentConfig; cwd: string; model?: string; thinkingLevel?: ThinkingLevel };

type Slots = { active: number; limit: number };

interface DispatchDefaults {
	backend: Backend;
	batch?: Slots;
	registry?: ExtensionContext["modelRegistry"];
	previous?: Checkpoint;
	worker?: NativeWorker;
	save: (checkpoint: Checkpoint) => string | undefined;
	model?: string;
	thinkingLevel?: ThinkingLevel;
}

interface ProcessOutcome {
	code: number | null;
	signal: NodeJS.Signals | null;
	spawnError?: Error;
}

interface ResolvedAgent {
	agent?: AgentConfig;
	available: AgentConfig[];
	cwd: string;
}

function resolveAgent(defaultCwd: string, scope: AgentScope, name: string, cwd?: string): ResolvedAgent {
	const effectiveCwd = path.resolve(defaultCwd, cwd ?? ".");
	const discovery = discoverAgents(effectiveCwd, scope);
	return {
		agent: discovery.agents.find((candidate) => candidate.name === name),
		available: discovery.agents,
		cwd: effectiveCwd,
	};
}

function createUnstartedResult(
	agent: string,
	task: string,
	step: number | undefined,
	status: "pending" | "skipped" | "failed",
	errorMessage?: string,
): SingleResult {
	return {
		agent,
		agentSource: "unknown",
		task,
		status,
		exitCode: null,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		errorMessage,
		step,
	};
}

function recordMessage(result: SingleResult, message: Message) {
	result.messages.push(message);
	if (message.role !== "assistant") return;
	const { usage } = message;
	result.usage.turns++;
	result.usage.input += usage.input;
	result.usage.output += usage.output;
	result.usage.cacheRead += usage.cacheRead;
	result.usage.cacheWrite += usage.cacheWrite;
	result.usage.cost += usage.cost.total;
	result.usage.contextTokens = usage.totalTokens;
	result.model ||= message.model;
	result.stopReason = message.stopReason;
	result.errorMessage = message.errorMessage;
}

async function runSingleAgentUnrestricted(
	dispatchDefaults: DispatchDefaults,
	resolvedAgent: ResolvedAgent,
	agentName: string,
	task: string,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
): Promise<SingleResult> {
	if (signal?.aborted) {
		return createUnstartedResult(agentName, task, step, "skipped", "Canceled before starting");
	}

	const effectiveCwd = resolvedAgent.cwd;
	const agent = resolvedAgent.agent;
	if (!agent) {
		const available = resolvedAgent.available.map((candidate) => `"${candidate.name}"`).join(", ") || "none";
		return createUnstartedResult(
			agentName,
			task,
			step,
			"failed",
			`Unknown agent: "${agentName}". Available agents: ${available}.`,
		);
	}

	if (agent.maxTurns !== undefined && (!Number.isSafeInteger(agent.maxTurns) || agent.maxTurns < 1)) {
		return createUnstartedResult(agentName, task, step, "failed", `Invalid maxTurns in ${agent.filePath}: expected a positive integer.`);
	}
	const model = agent.model ?? dispatchDefaults.model;
	const thinkingLevel = resolveAgentThinking(agent, dispatchDefaults.thinkingLevel);
	if (agent.tools === null) {
		return createUnstartedResult(agentName, task, step, "failed", `Invalid tools in ${agent.filePath}: expected a comma-separated string or a list of tool names.`);
	}

	const currentResult: SingleResult = {
		agent: agentName,
		agentSource: agent.source,
		task,
		status: "running",
		exitCode: null,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		model,
		step,
	};

	const emitUpdate = () => {
		onUpdate?.({
			content: [{ type: "text", text: getFinalOutput(currentResult.messages) || "(running...)" }],
			details: makeDetails([currentResult]),
		});
	};

	if (dispatchDefaults.backend === "sdk") {
		try {
			emitUpdate();
			const outcome = await runSdkWorker({
				agent, cwd: effectiveCwd, model, task, signal,
				thinkingLevel,
				registry: dispatchDefaults.registry, previous: dispatchDefaults.previous?.bytes,
				historyBudget: HISTORY_BUDGET,
				onSteer: (send) => inboxes.set(currentResult, send),
				onMessage(message, contextPercent) {
					recordMessage(currentResult, message);
					if (contextPercent !== undefined) currentResult.contextPercent = contextPercent;
					emitUpdate();
				},
			});
			currentResult.status = outcome.status;
			currentResult.errorMessage = outcome.errorMessage ?? currentResult.errorMessage;
			if (outcome.tooLarge) currentResult.resumeUnavailable = "too_large";
			if (outcome.checkpoint && (outcome.status === "completed" || outcome.status === "partial")) {
				currentResult.resumeId = dispatchDefaults.save({
					backend: "sdk", bytes: outcome.checkpoint, agent, cwd: effectiveCwd, model, thinkingLevel: dispatchDefaults.thinkingLevel,
				});
				if (!currentResult.resumeId) currentResult.resumeUnavailable = "expired";
			}
		} catch (error) {
			currentResult.status = signal?.aborted ? "aborted" : "failed";
			currentResult.errorMessage = error instanceof Error ? error.message : String(error);
		} finally {
			inboxes.delete(currentResult);
		}
		return currentResult;
	}

	const args = ["--mode", "json", "-p"];
	if (model) args.push("--model", model);
	if (thinkingLevel) args.push("--thinking", thinkingLevel);
	if (agent.tools?.length) args.push("--tools", agent.tools.join(","));
	else if (agent.tools) args.push("--no-tools");

	const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
	const sessionFile = path.join(dir, "session.jsonl");
	const marker = path.join(dir, "limit-hit");
	const inbox = openInbox(currentResult, dir);
	try {
		if (dispatchDefaults.previous) await fs.promises.writeFile(sessionFile, dispatchDefaults.previous.bytes, { mode: 0o600 });
		args.push("--session", sessionFile, "--session-dir", dir, "-e", fileURLToPath(new URL("./turn-limit.ts", import.meta.url)));
		if (agent.systemPrompt.trim()) {
			const promptFile = path.join(dir, "prompt.md");
			await fs.promises.writeFile(promptFile, agent.systemPrompt, { mode: 0o600 });
			args.push("--append-system-prompt", promptFile);
		}

		if (signal?.aborted) {
			currentResult.status = "skipped";
			currentResult.errorMessage = "Canceled before starting";
			return currentResult;
		}

		emitUpdate();
		let wasAborted = false;
		let protocolError: string | undefined;
		let stderrBytes = 0;
		const run = (prompt: string) => new Promise<ProcessOutcome>((resolve, reject) => {
			const invocation = getPiInvocation([...args, prompt]);
			let settled = false;
			let closed = false;
			let failure: unknown;
			let hasFailure = false;
			let pendingOutcome: ProcessOutcome | undefined;
			let killTimer: ReturnType<typeof setTimeout> | undefined;
			let buffer = "";

			const processLine = (line: string) => {
				if (protocolError || !line.trim()) return;
				const malformed = () => {
					protocolError = "Invalid JSON event from subagent";
					abortProcess();
				};
				let event: JsonAgentSessionEvent;
				try {
					event = JSON.parse(line) as JsonAgentSessionEvent;
				} catch {
					return malformed();
				}
				if (typeof event?.type !== "string") return malformed();
				if (event.type !== "message_end") return;
				const eventMessage = event.message;
				if (typeof eventMessage?.role !== "string") return malformed();
				if (eventMessage.role === "custom" && eventMessage.customType === instructionType) {
					inbox.confirm((eventMessage.details as { count?: number })?.count ?? 0);
					return;
				}
				if (
					eventMessage.role !== "user" &&
					eventMessage.role !== "assistant" &&
					eventMessage.role !== "toolResult"
				) {
					return;
				}
				const message = eventMessage as Message;
				if (message.role === "assistant") {
					const u = message.usage;
					if (!Array.isArray(message.content) || message.content.some((p) => !p || typeof p.type !== "string" ||
						(p.type === "text" && typeof p.text !== "string") ||
						(p.type === "toolCall" && (typeof p.name !== "string" || !p.arguments || typeof p.arguments !== "object"))) ||
						![u?.input, u?.output, u?.cacheRead, u?.cacheWrite, u?.totalTokens, u?.cost?.total].every(Number.isFinite) ||
						(message.errorMessage !== undefined && typeof message.errorMessage !== "string")) return malformed();
				}
				recordMessage(currentResult, message);
				if (!hasFailure) {
					try {
						emitUpdate();
					} catch (error) {
						hasFailure = true;
						failure = error;
						abortProcess();
					}
				}
			};

			let proc: ReturnType<typeof spawn>;
			const finish = (result: ProcessOutcome) => {
				if (settled) return;
				settled = true;
				if (killTimer) clearTimeout(killTimer);
				if (signal) signal.removeEventListener("abort", abortProcess);
				if (hasFailure) reject(failure);
				else resolve(result);
			};
			const killTree = (signal: NodeJS.Signals) => {
				if (!proc.pid) return;
				if (process.platform === "win32") {
					spawn("taskkill", ["/pid", String(proc.pid), "/t", "/f"], { stdio: "ignore" }).on("error", () => proc.kill(signal));
				} else {
					try { process.kill(-proc.pid, signal); } catch (error) {
						if ((error as NodeJS.ErrnoException).code !== "ESRCH") proc.kill(signal);
					}
				}
			};
			const abortProcess = () => {
				if (closed || wasAborted) return;
				wasAborted = true;
				killTree("SIGTERM");
				if (process.platform !== "win32") {
					killTimer = setTimeout(() => {
						killTree("SIGKILL");
						killTimer = undefined;
						if (pendingOutcome) finish(pendingOutcome);
					}, 5000);
				}
			};

			try {
				proc = spawn(invocation.command, invocation.args, {
					env: {
						...process.env,
						PI_LITE_WORKER: "1",
						PI_LITE_MAX_TURNS: agent.maxTurns?.toString(),
						PI_LITE_LIMIT_MARKER: marker,
						PI_LITE_NOTE_OFFSET: String(inbox.confirmed),
					},
					cwd: effectiveCwd,
					shell: false,
					detached: process.platform !== "win32",
					stdio: ["ignore", "pipe", "pipe"],
				});
			} catch (error) {
				finish({
					code: null,
					signal: null,
					spawnError: error instanceof Error ? error : new Error(String(error)),
				});
				return;
			}

			proc.stdout?.setEncoding("utf8");
			proc.stderr?.setEncoding("utf8");
			proc.stdout?.on("data", (data) => {
				// Split only the new text, so a long line arriving in many chunks is not rescanned per chunk.
				const lines = data.toString().split("\n");
				lines[0] = buffer + lines[0];
				buffer = lines.pop() || "";
				for (const line of lines) processLine(line);
			});
			proc.stderr?.on("data", (data) => {
				if (stderrBytes > STDERR_LIMIT) return;
				const bytes = Buffer.from(data);
				const remaining = STDERR_LIMIT - stderrBytes;
				if (bytes.length <= remaining) currentResult.stderr += data;
				else {
					let end = remaining;
					while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
					currentResult.stderr += bytes.toString("utf8", 0, end) + "\n[stderr truncated]";
				}
				stderrBytes += bytes.length;
			});
			proc.on("close", (code, terminationSignal) => {
				if (buffer.trim()) processLine(buffer);
				closed = true;
				const result = { code, signal: terminationSignal };
				if (killTimer && proc.pid) {
					try {
						process.kill(-proc.pid, 0);
						pendingOutcome = result;
						return;
					} catch { /* Process group no longer exists. */ }
				}
				finish(result);
			});
			proc.on("error", (error) => {
				finish({ code: null, signal: null, spawnError: error });
			});

			if (signal) {
				if (signal.aborted) abortProcess();
				else signal.addEventListener("abort", abortProcess, { once: true });
			}
		});

		let startTurns = 0;
		let outcome = await run(`Task: ${task}`);
		// Wait for close before handing the same session and concurrency slot to a fresh worker.
		if (!protocolError && !wasAborted && !signal?.aborted && !outcome.signal && !outcome.spawnError &&
			fs.existsSync(marker) && fs.existsSync(sessionFile)) {
			fs.unlinkSync(marker);
			startTurns = currentResult.usage.turns;
			currentResult.stopReason = undefined;
			currentResult.errorMessage = undefined;
			outcome = await run("Continue the original task from the saved results. Do not repeat completed work.");
		}
		currentResult.exitCode = outcome.code;
		currentResult.terminationSignal = outcome.signal ?? undefined;

		if (protocolError) {
			currentResult.status = "failed";
			currentResult.errorMessage = protocolError;
		} else if (wasAborted) {
			currentResult.status = "aborted";
			currentResult.errorMessage ||= "Subagent was aborted";
		} else if (outcome.spawnError) {
			currentResult.status = "failed";
			currentResult.errorMessage = `Failed to spawn subagent: ${outcome.spawnError.message}`;
		} else if (outcome.signal) {
			currentResult.status = "failed";
			currentResult.errorMessage ||= `Subagent terminated by signal ${outcome.signal}`;
		} else if (fs.existsSync(marker)) {
			currentResult.status = "partial";
			currentResult.errorMessage = `maxTurns (${agent.maxTurns}) reached; task unfinished`;
		} else if (outcome.code !== 0) {
			currentResult.status = "failed";
			currentResult.errorMessage ||= `Subagent exited with code ${outcome.code}`;
		} else if (currentResult.usage.turns === startTurns) {
			currentResult.status = "failed";
			currentResult.errorMessage = "Subagent exited without an assistant message";
		} else if (currentResult.stopReason === "aborted") {
			currentResult.status = "aborted";
		} else if (currentResult.stopReason === "error") {
			currentResult.status = "failed";
		} else {
			currentResult.status = "completed";
		}
		if ((currentResult.status === "partial" || currentResult.status === "completed") && fs.existsSync(sessionFile)) {
			if (fs.statSync(sessionFile).size > HISTORY_BUDGET) currentResult.resumeUnavailable = "too_large";
			else {
				currentResult.resumeId = dispatchDefaults.save({
					backend: "json", bytes: await fs.promises.readFile(sessionFile), agent, cwd: effectiveCwd, model, thinkingLevel: dispatchDefaults.thinkingLevel,
				});
				if (!currentResult.resumeId) currentResult.resumeUnavailable = "expired";
			}
		}
		return currentResult;
	} finally {
		inbox.close();
		await fs.promises.rm(dir, { recursive: true, force: true });
	}
}

const TaskItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task to delegate to the agent" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
});

const ChainItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task with optional {previous} placeholder for prior output" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
});

const AgentScopeSchema = Type.Enum(["user", "project", "both"], {
	type: "string",
	description: 'Which agent directories to use. Default: "user". Use "both" to include project-local agents.',
	default: "user",
});

const SubagentParams = Type.Object({
	backend: Type.Optional(Type.Enum(["sdk", "native", "json"], {
		type: "string", description: "Default sdk uses createAgentSession. Request native only for an interactive Herdr terminal, json for process isolation. Omit on resume.",
	})),
	resume: Type.Optional(Type.String({ description: "Continue a live Herdr worker or saved SDK or JSON child with resumeId + task; same role and working directory." })),
	background: Type.Optional(Type.Boolean({ description: "Omit for normal dispatch (background in TUI/RPC). Set false only when the user explicitly requests synchronous execution." })),
	agent: Type.Optional(Type.String({ description: "Name of the agent to invoke (for single mode)" })),
	task: Type.Optional(Type.String({ description: "Task to delegate (for single mode)" })),
	tasks: Type.Optional(Type.Array(TaskItem, { description: "Array of {agent, task} for parallel execution" })),
	concurrency: Type.Optional(Type.Integer({
		minimum: 1, maximum: SDK_BATCH_LIMIT,
		description: "SDK tasks only. Choose a lower parallelism for this batch if necessary. Omit to run all independent tasks within the shared limit.",
	})),
	chain: Type.Optional(Type.Array(ChainItem, { description: "Array of {agent, task} for sequential execution" })),
	agentScope: Type.Optional(AgentScopeSchema),
	confirmProjectAgents: Type.Optional(
		Type.Boolean({ description: "Prompt before running project-local agents. Default: true.", default: true }),
	),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process (single mode)" })),
});

type NativeDispatch = {
	createBridge: typeof createBridge;
	launchTerminal: typeof launchTerminal;
	closeTerminal: typeof closeTerminal;
	replyTimeoutMs?: number;
};

type NativeWorker = Omit<Checkpoint, "bytes" | "backend"> & {
	id: string;
	parent: string;
	terminal: string;
	connected: boolean;
	manual: boolean;
	handle?: (event: WorkerEvent) => void;
	send: Awaited<ReturnType<typeof createBridge>>["send"];
	close: (exited?: boolean) => Promise<void>;
};

// A terminal owns the connection; a dispatch borrows it for one task.
function nativeSessions(forget: (terminal: string) => void, warn: (message: string) => void) {
	const workers = new Map<string, NativeWorker>();
	let sequence = 0;
	async function launch(native: NativeDispatch, parent: string, agent: AgentConfig, cwd: string,
		defaults: DispatchDefaults, signal?: AbortSignal) {
		const model = agent.model ?? defaults.model;
		const thinkingLevel = resolveAgentThinking(agent, defaults.thinkingLevel);
		const id = randomUUID();
		let timer: ReturnType<typeof setTimeout> | undefined;
		let closing: Promise<void> | undefined;
		const bridge = await native.createBridge((event) => {
			if (closing) return;
			if (event.type === "disconnected") {
				worker.connected = false;
				timer = setTimeout(() => void worker.close(), native.replyTimeoutMs ?? 5000);
			} else if (event.type === "reconnected") {
				clearTimeout(timer);
				worker.connected = true;
			} else if (event.type === "takeover") worker.manual = true;
			else if (event.type === "release" && event.id === worker.terminal) worker.manual = false;
			if (event.type === "exiting" && event.id === worker.terminal) void worker.close(true);
			worker.handle?.(event);
		});
		const worker: NativeWorker = {
			id, parent, agent, cwd, model, thinkingLevel, terminal: "", connected: true, manual: false,
			send: bridge.send,
			close(exited = false) {
				return closing ??= (async () => {
					clearTimeout(timer);
					worker.connected = false;
					if (worker.terminal) forget(worker.terminal);
					// Only a quit receipt permits reclaiming a verified, finished terminal.
					if (exited) {
						try { await native.closeTerminal(parent, worker.terminal, bridge.dir); }
						catch (error) { warn(`Could not reclaim terminal:${worker.terminal}: ${short(String(error), 240)}`); }
					}
					try { await bridge.close(); }
					catch (error) { warn(`Could not close worker bridge: ${short(String(error), 240)}`); }
					finally { workers.delete(id); }
				})();
			},
		};
		try {
			signal?.throwIfAborted();
			const address = await native.launchTerminal({
				parent, dir: bridge.dir, cwd, model, thinkingLevel,
				agent: { name: agent.name, systemPrompt: agent.systemPrompt, tools: agent.tools },
			});
			if (!/^t[0-9a-z]+$/.test(address) || address === parent) throw new Error("Invalid Herdr child terminal address");
			worker.terminal = address;
			workers.set(id, worker);
			await bridge.bind(address);
			return worker;
		} catch (error) {
			await worker.close();
			throw error;
		}
	}
	return {
		launch, forget,
		nextTaskId: () => String(++sequence),
		get: (id: string) => workers.get(id),
		close: () => Promise.all([...workers.values()].map((worker) => worker.close())),
	};
}

async function runNativeAgent(
	native: NativeDispatch,
	sessions: ReturnType<typeof nativeSessions>,
	parent: string,
	defaults: DispatchDefaults,
	{ agent, cwd }: ResolvedAgent,
	agentName: string,
	task: string,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
): Promise<SingleResult> {
	if (!agent || signal?.aborted) return createUnstartedResult(agentName, task, step, "skipped", "Canceled before starting");
	const result = createUnstartedResult(agentName, task, step, "pending");
	const model = agent.model ?? defaults.model;
	Object.assign(result, { agentSource: agent.source, model, status: "running", action: defaults.worker ? "Resuming Pi" : "Starting Pi" });
	const publish = () => onUpdate?.({
		content: [{ type: "text", text: result.action ?? result.summary ?? result.status }],
		details: makeDetails([result]),
	});
	const id = sessions.nextTaskId();
	const done = Promise.withResolvers<void>();
	let worker: NativeWorker | undefined;
	let accepted = false;
	let finished = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const clearDeadline = () => { clearTimeout(timer); timer = undefined; };
	const finish = (status: "completed" | "failed" | "aborted", reason?: string) => {
		if (finished) return;
		finished = true;
		clearDeadline();
		inboxes.delete(result);
		if (worker?.handle === onEvent && worker.connected) result.resumeId = worker.id;
		else delete result.terminal;
		delete result.action;
		result.status = status;
		result.errorMessage = reason;
		done.resolve();
		publish();
	};
	const deadline = (reason: string) => {
		if (finished || timer) return;
		timer = setTimeout(() => finish(signal?.aborted ? "aborted" : "failed", reason), native.replyTimeoutMs ?? 5000);
	};
	const onEvent = (event: WorkerEvent) => {
		if (finished) return;
		if (event.type === "disconnected") {
			result.action = "Disconnected; waiting for worker";
			deadline("Worker disconnected; task was not sent again");
			publish();
			return;
		}
		if (event.type === "takeover" && (event.id === id || event.id === worker?.terminal)) {
			finish("aborted", "User took over the Pi terminal");
			return;
		}
		if (event.type === "exiting" && event.id === worker?.terminal) {
			finish("aborted", "Pi worker exited");
			return;
		}
		if (event.id !== id) return;
		if (event.type === "progress" || (event.type === "result" && event.status)) {
			if (event.contextPercent === undefined) delete result.contextPercent;
			else result.contextPercent = event.contextPercent;
		}
		if (event.type === "accepted" || event.type === "progress") {
			accepted = true;
			if (!signal?.aborted) clearDeadline();
			result.usage.turns = Math.max(result.usage.turns, event.turns ?? 0);
			result.action = signal?.aborted ? "Cancel requested" : event.text || "Running";
			publish();
		} else if (event.type === "result" && event.status) {
			result.usage.cost = event.cost ?? 0;
			result.usage.turns = Math.max(result.usage.turns, event.turns ?? 0);
			if (event.status === "completed") result.summary = event.text ?? "";
			finish(event.status, event.status === "completed" ? undefined : event.text);
		} else if (event.type === "rejected") {
			if (!accepted) finish(signal?.aborted ? "aborted" : "failed", event.text || "Worker rejected the task");
			else {
				result.action = event.text || "Worker rejected a command";
				publish();
			}
		}
	};
	const cancel = () => {
		if (finished) return;
		clearDeadline();
		deadline("Worker did not confirm cancellation");
		if (worker?.connected) {
			try { worker.send({ type: "cancel", id }); } catch { /* Wait for a result, never replay. */ }
		}
		if (!finished) {
			result.action = "Cancel requested";
			publish();
		}
	};

	try {
		publish();
		worker = defaults.worker ?? await sessions.launch(native, parent, agent, cwd, defaults, signal);
		if (signal?.aborted) {
			finish("aborted", "Canceled before dispatch");
			return result;
		}
		if (!worker.connected || worker.parent !== parent) throw new Error("Pi worker is disconnected.");
		if (worker.manual) throw new Error("Pi worker is under manual control. Use /release in its terminal.");
		if (worker.handle) throw new Error("Pi worker is busy.");
		worker.handle = onEvent;
		sessions.forget(worker.terminal);
		result.terminal = worker.terminal;
		result.action = "Waiting for worker to accept task";
		inboxes.set(result, (text) => {
			if (!worker?.connected || !accepted || signal?.aborted) throw new Error("Pi worker is not ready for steering.");
			worker.send({ type: "steer", id, text });
		});
		signal?.addEventListener("abort", cancel, { once: true });
		deadline("Worker did not acknowledge the task");
		worker.send({ type: "task", id, text: task });
		publish();
		await done.promise;
	} catch (error) {
		finish(signal?.aborted ? "aborted" : "failed", String(error));
	} finally {
		signal?.removeEventListener("abort", cancel);
		if (worker?.handle === onEvent) worker.handle = undefined;
	}
	return result;
}

function createRuntime(native: NativeDispatch) {
	const maxConcurrency = readMaxConcurrency(SDK_BATCH_LIMIT);
	const processes: Slots = { active: 0, limit: PROCESS_LIMIT };
	let active = 0;
	const queue: Array<{ slots: Slots; ready: () => void }> = [];
	const available = (slots: Slots) => active < maxConcurrency && slots.active < slots.limit;
	const release = (slots: Slots) => {
		active--;
		slots.active--;
		// A full batch must not block other batches with spare capacity.
		const index = queue.findIndex(waiter => available(waiter.slots));
		if (index !== -1) queue.splice(index, 1)[0].ready();
	};

	const runSingleAgent = async (parent: string | undefined, ...args: Parameters<typeof runSingleAgentUnrestricted>): Promise<SingleResult> => {
		const signal = args[5];
		const slots = args[0].batch ?? processes;
		let acquired = false;
		const acquire = () => {
			active++;
			slots.active++;
			acquired = true;
		};
		if (!signal?.aborted && available(slots)) acquire();
		else if (!signal?.aborted) {
			await new Promise<void>((resolve) => {
				const ready = () => {
					acquire();
					signal?.removeEventListener("abort", cancel);
					resolve();
				};
				const waiter = { slots, ready };
				const cancel = () => {
					const index = queue.indexOf(waiter);
					if (index !== -1) queue.splice(index, 1);
					resolve();
				};
				queue.push(waiter);
				signal?.addEventListener("abort", cancel, { once: true });
			});
		}
		if (signal?.aborted) {
			if (acquired) release(slots);
			return createUnstartedResult(args[2], args[3], args[4], "skipped", "Canceled before starting");
		}
		try {
			const [defaults, { agent }] = args;
			// Native sessions keep their own terminal. SDK and JSON workers use checkpoints.
			const generation = sessionGeneration;
			const result = parent && agent && !defaults.previous && agent.maxTurns === undefined && agent.tools !== null
				? await runNativeAgent(native, sessions, parent, ...args)
				: await runSingleAgentUnrestricted(...args);
			if (generation === sessionGeneration && result.usage.cost > 0) {
				pendingCost += result.usage.cost;
				flushCost();
			}
			return result;
		} finally {
			release(slots);
		}
	};

	let sessionGeneration = 0;
	const checkpoints = new Map<string, Checkpoint>();
	const saveCheckpoint = (checkpoint: Checkpoint) => {
		let bytes = checkpoint.bytes.length;
		for (const old of checkpoints.values()) bytes += old.bytes.length;
		for (const [id, old] of checkpoints) {
			if (bytes <= HISTORY_BUDGET && checkpoints.size < 128) break;
			checkpoints.delete(id);
			bytes -= old.bytes.length;
		}
		const id = randomUUID();
		checkpoints.set(id, checkpoint);
		return id;
	};
	const hasResume = (id: string) => checkpoints.has(id) || sessions.get(id) !== undefined;
	const refreshResume = (result: SingleResult) => {
		if (result.resumeId && !hasResume(result.resumeId)) {
			delete result.resumeId;
			result.resumeUnavailable = "expired";
		}
	};
	const resumeInfo = (result?: SingleResult) => result?.resumeId ? { resumeId: result.resumeId } :
		result?.resumeUnavailable ? { resumeUnavailable: result.resumeUnavailable } : {};
	const tasksView = createTasksView();
	const sessions = nativeSessions(tasksView.forgetTerminal, enqueueNotification);
	const childNotifications = createChildNotifications(enqueueNotification, tasksView.reference);
	const snapshots = new Map<string, Snapshot>();
	const jobs = new Map<string, {
		controller: AbortController;
		status: JobStatus;
		details: SubagentDetails;
		output?: string;
		completion?: Promise<void>;
	}>();
	// Insertion order is completion order. Running jobs never enter this budget.
	const history = new Map<string, number>();
	let historyBytes = 0;
	const clearJob = (id: string) => {
		for (const child of jobs.get(id)?.details.results ?? []) {
			if (child.resumeId) checkpoints.delete(child.resumeId);
		}
		historyBytes -= history.get(id) ?? 0;
		history.delete(id);
		jobs.delete(id);
		tasksView.delete(id);
		childNotifications.clearJob(id);
		for (const [token, snapshot] of snapshots) {
			if (snapshot.jobId === id) snapshots.delete(token);
		}
	};
	const retainFinished = (id: string, details: SubagentDetails, output: string) => {
		const bytes = Buffer.byteLength(output) + Buffer.byteLength(JSON.stringify(details));
		const evicted: string[] = [];
		if (bytes <= HISTORY_BUDGET) {
			for (const old of history.keys()) {
				if (history.size < 128 && historyBytes + bytes <= HISTORY_BUDGET) break;
				clearJob(old);
				evicted.push(old);
			}
			history.set(id, bytes);
			historyBytes += bytes;
		} else {
			clearJob(id);
			evicted.push(id);
		}
		return evicted;
	};
	const concise = (text: string) => short(text, 240);
	const conclusion = (job: { status: string; details: SubagentDetails; output?: string }) => {
		if (job.status === "partial") return concise(getResultOutput(job.details.results.find((r) => r.status === "partial")!));
		const failed = job.details.results.find((result) => result.status === "failed") ?? job.details.results.find(isFailedResult);
		if (failed) return concise(getFailureSummary(failed));
		if (job.status === "failed" || job.status === "aborted") return concise(job.output || job.status);
		if (job.status === "running") {
			const child = job.details.results[0];
			if (job.details.mode !== "single" || !child) return "In progress";
			if (child.status === "pending") return "Queued";
			const action = childAction(child);
			return action === "—" ? "Running" : action;
		}
		if (job.details.mode === "parallel") return `${job.details.results.length}/${job.details.results.length} completed`;
		const last = job.details.results.at(-1);
		return concise(last ? finalOutput(last) || "(no output)" : job.output || "(no output)");
	};
	// One receipt per finished dispatch, independent of progress updates and job retention.
	let pendingCost = 0;
	let appendEntry: ExtensionAPI["appendEntry"] | undefined;
	function flushCost() {
		if (!appendEntry || !pendingCost) return;
		appendEntry("subagent-cost", pendingCost);
		pendingCost = 0;
	}
	let sendMessage: ExtensionAPI["sendMessage"] | undefined;
	let notificationTimer: ReturnType<typeof setTimeout> | undefined;
	const notifications: string[] = [];
	const pauseNotifications = () => {
		clearTimeout(notificationTimer);
		notificationTimer = undefined;
	};
	const scheduleNotifications = () => {
		if (!sendMessage || !notifications.length || notificationTimer) return;
		notificationTimer = setTimeout(() => {
			notificationTimer = undefined;
			sendMessage?.({
				customType: "subagent-completion",
				content: notifications.splice(0).join("\n"),
				display: true,
			}, { triggerTurn: true, deliverAs: "followUp" });
		}, 100);
	};
	function enqueueNotification(text: string) {
		notifications.push(text);
		scheduleNotifications();
	}
	return {
		maxConcurrency,
		jobs, snapshots, checkpoints, sessions, hasResume, tasksView, runSingleAgent, saveCheckpoint, refreshResume, resumeInfo,
		clearJob, retainFinished, conclusion, concise, childNotifications, enqueueNotification,
		get generation() { return sessionGeneration; },
		attach(pi: ExtensionAPI, ctx?: ExtensionContext, dispatch = native) {
			// New launches use the new module; in-flight workers keep their original transport.
			native = dispatch;
			appendEntry = pi.appendEntry?.bind(pi);
			flushCost();
			sendMessage = pi.sendMessage?.bind(pi);
			tasksView.attach(pi, ctx);
			scheduleNotifications();
		},
		detach() {
			appendEntry = undefined;
			sendMessage = undefined;
			pauseNotifications();
			return tasksView.detach();
		},
		async close() {
			pauseNotifications();
			notifications.length = 0;
			childNotifications.clear();
			sessionGeneration++;
			checkpoints.clear();
			snapshots.clear();
			history.clear();
			historyBytes = 0;
			const clearTasks = tasksView.clear();
			const active = [...jobs.values()];
			jobs.clear();
			for (const job of active) job.controller.abort();
			await Promise.all([clearTasks, ...active.map((job) => job.completion)]);
			await sessions.close();
		},
	};
}

type Runtime = ReturnType<typeof createRuntime>;
type Session = ExtensionContext["sessionManager"];
type Handoff = { runtime: Runtime; id: string; timer: ReturnType<typeof setTimeout> };
// Pi passes the same manager object on reload, but creates a fresh runner and module copy.
const handoffKey = Symbol.for("pi-subagents-lite.reload.v1");
const globals = globalThis as typeof globalThis & { [handoffKey]?: WeakMap<Session, Handoff> };
const handoffs = globals[handoffKey] ??= new WeakMap();

function takeHandoff(session: Session) {
	const handoff = handoffs.get(session);
	if (!handoff) return;
	handoffs.delete(session);
	clearTimeout(handoff.timer);
	return handoff;
}

export default function (pi: ExtensionAPI, native: NativeDispatch = { createBridge, launchTerminal, closeTerminal }) {
	let runtime = createRuntime(native);
	runtime.attach(pi);
	let session: { manager: Session; id: string } | undefined;
	let retired = false;
	let bindingVersion = 0;
	pi.on("session_start", async (event, ctx) => {
		const manager = ctx.sessionManager;
		session = manager && { manager, id: manager.getSessionId() };
		const previous = manager && takeHandoff(manager);
		if (previous) {
			// Keep pre-upgrade workers reachable. An empty legacy dispatcher can be replaced immediately.
			const old = previous.runtime;
			if (old.sessions && event.reason === "reload" && previous.id === session?.id &&
				(old.maxConcurrency || old.jobs.size || old.checkpoints.size)) runtime = old;
			else await old.close();
		}
		runtime.attach(pi, ctx, native);
	});
	pi.on("session_shutdown", async (event) => {
		if (retired) return;
		bindingVersion++;
		if (event.reason !== "reload" || !session) return runtime.close();
		retired = true;
		const { manager, id } = session;
		session = undefined;
		await runtime.detach();
		await takeHandoff(manager)?.runtime.close();
		// Bound orphaned work if reload fails or the extension was removed.
		const timer = setTimeout(() => {
			if (handoffs.get(manager)?.timer === timer) void takeHandoff(manager)?.runtime.close();
		}, RELOAD_GRACE_MS);
		timer.unref();
		handoffs.set(manager, { runtime, id, timer });
	});
	pi.registerCommand("subagents", modelSettingsCommand);
	pi.registerCommand("tasks", {
		description: runtime.tasksView.command.description,
		async handler(args, ctx) {
			if (retired) return;
			await runtime.tasksView.command.handler(args, ctx, async (resume, task) => {
				const result = await subagent.execute("tasks", { resume, task, background: true }, undefined, undefined, ctx);
				const first = result.content[0];
				if (first?.type === "text") ctx.ui.notify(first.text, result.details.isError ? "warning" : "info");
			});
		},
	});

	pi.registerTool({
		name: "subagent_status",
		label: "Subagent status",
		description: "List, inspect, paginate, cancel, or clear background subagent jobs.",
		parameters: Type.Object({
			id: Type.Optional(Type.String({ description: "Job id; omit to list jobs" })),
			cancel: Type.Optional(Type.Boolean({ description: "Cancel the specified job" })),
			clear: Type.Optional(Type.Boolean({ description: "Remove finished jobs; optionally specify an id" })),
			taskIndex: Type.Optional(Type.Integer({ minimum: 0, description: "Zero-based index of a job's subtask result" })),
			offset: Type.Optional(Type.Integer({ minimum: 0, description: "UTF-8 byte offset; start at 0 and use snapshot for subsequent pages" })),
			snapshot: Type.Optional(Type.String({ description: "Snapshot token returned by the first page" })),
		}),
		async execute(_id, params) {
			const statusText = (text: string, details?: unknown): AgentToolResult<unknown> => ({
				content: [{ type: "text", text }], details,
			});
			if (retired) return statusText("Use the reloaded subagent extension.");
			const { hasResume, snapshots, jobs, tasksView, clearJob, refreshResume, resumeInfo, concise, conclusion } = runtime;
			if (params.snapshot !== undefined && (params.offset === undefined || params.offset === 0 || params.clear || params.cancel)) {
				return statusText("A snapshot requires a nonzero offset and cannot be combined with cancel or clear.");
			}
			if (params.offset !== undefined && params.offset !== 0 && !params.snapshot) {
				return statusText("A snapshot token is required for subsequent pages.");
			}
			if ((params.clear && (params.cancel || params.offset !== undefined || params.taskIndex !== undefined)) || (params.cancel && (params.offset !== undefined || params.taskIndex !== undefined))) {
				return statusText("Use only one of cancel, clear, or offset.");
			}
			if (params.cancel && !params.id) return statusText("A job id is required to cancel.");
			if (params.taskIndex !== undefined && !params.id) return statusText("A job id is required to select a subtask.");
			if (params.clear) {
				if (params.id) {
					const job = jobs.get(params.id);
					if (!job) return statusText(`Unknown job: ${params.id}`);
					if (job.status === "running") return statusText("Cannot clear a running job.");
					clearJob(params.id);
					return statusText(`Cleared job: ${params.id}`);
				}
				let count = 0;
				for (const [id, job] of jobs) {
					if (job.status !== "running") { clearJob(id); count++; }
				}
				return statusText(`Cleared ${count} finished jobs.`);
			}
			const pageSnapshot = (entry: Snapshot, offset: number, snapshot: string) => {
				const { bytes, start } = entry;
				const position = offset - start;
				if (!Number.isSafeInteger(offset) || position < 0 || position > bytes.length || (position < bytes.length && (bytes[position] & 0xc0) === 0x80)) {
					return statusText("Invalid UTF-8 byte offset.");
				}
				let end = Math.min(position + 4096, bytes.length);
				while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
				const nextOffset = end < bytes.length ? start + end : null;
				if (nextOffset === null && snapshots.has(snapshot)) {
					// Keep only the last page so a lost response can be retried.
					snapshots.set(snapshot, { ...entry, bytes: Buffer.from(bytes.subarray(position, end)), start: offset });
				}
				return statusText(JSON.stringify({ chunk: bytes.subarray(position, end).toString("utf8"), nextOffset, snapshot }));
			};
			if (params.snapshot) {
				const entry = snapshots.get(params.snapshot);
				if (!entry || entry.resumeIds.some((id) => !hasResume(id))) {
					snapshots.delete(params.snapshot);
					return statusText("Unknown or expired snapshot. Restart with offset: 0.");
				}
				if ((params.id !== undefined && params.id !== entry.jobId) ||
					(params.taskIndex !== undefined && params.taskIndex !== entry.taskIndex)) {
					return statusText("Snapshot does not match the requested job or subtask.");
				}
				return pageSnapshot(entry, params.offset!, params.snapshot);
			}
			const respond = (details: unknown, summary: unknown = details, children: SingleResult[] = []) => {
				if (params.offset === undefined) {
					return statusText(JSON.stringify(summary), summary);
				}
				const json = JSON.stringify(details);
				if (Buffer.byteLength(json) > SNAPSHOT_BUDGET) {
					return statusText("Snapshot exceeds the 8 MiB limit. Request a smaller scope (job or subtask), or omit offset for a summary.");
				}
				const bytes = Buffer.from(json, "utf8");
				const snapshot = randomUUID();
				const entry = { bytes, start: 0, jobId: params.id, taskIndex: params.taskIndex, resumeIds: children.flatMap((r) => r.resumeId ? [r.resumeId] : []) };
				if (bytes.length > 4096) {
					let total = bytes.length;
					for (const cached of snapshots.values()) total += cached.bytes.length;
					for (const [token, cached] of snapshots) {
						if (snapshots.size < 32 && total <= SNAPSHOT_BUDGET) break;
						snapshots.delete(token);
						total -= cached.bytes.length;
					}
					snapshots.set(snapshot, entry);
				}
				return pageSnapshot(entry, params.offset, snapshot);
			};
			if (!params.id) {
				if (params.offset !== undefined) {
					return respond([...jobs].map(([id, job]) => ({
						id, status: job.status, results: job.details.results.map(({ agent, status, step }, i) => ({ agent, status, step, ...tasksView.reference(id, i) })),
					})));
				}
				const newest = [...jobs].reverse();
				const visible = [
					...newest.filter(([, job]) => job.status === "running").slice(0, 16),
					...newest.filter(([, job]) => job.status !== "running").slice(0, 5),
				];
				const summary: unknown[] = visible.map(([id, job]) => ({ id, status: job.status, conclusion: conclusion(job) }));
				if (jobs.size > visible.length) summary.push({ remaining: jobs.size - visible.length, hint: "Use offset: 0 for full history" });
				return respond(summary);
			}
			const job = jobs.get(params.id);
			if (!job) return statusText(`Unknown job: ${params.id}`);
			if (params.cancel && job.status === "running") job.controller.abort();
			if (params.taskIndex !== undefined) {
				if (!Number.isSafeInteger(params.taskIndex) || params.taskIndex < 0 || params.taskIndex >= job.details.results.length) {
					return statusText("Invalid subtask index.");
				}
				const result = job.details.results[params.taskIndex];
				refreshResume(result);
				const output = isFailedResult(result) ? getFailureSummary(result) : result.status === "partial" ? getResultOutput(result) : finalOutput(result);
				return respond(result, {
					...tasksView.reference(params.id, params.taskIndex), agent: concise(result.agent), status: result.status,
					...resumeInfo(result), conclusion: concise(output || (result.status === "completed" ? "(no output)" : "In progress")),
				}, [result]);
			}
			job.details.results.forEach(refreshResume);
			const details = { id: params.id, status: job.status, cancelRequested: job.controller.signal.aborted, output: job.output, ...job.details };
			const single = job.details.results.length === 1;
			const children = !single || tasksView.reference(params.id, 0)
				? job.details.results.map((child, i) => ({
					...tasksView.reference(params.id!, i), agent: short(child.agent, 40), task: short(child.task, 80),
					status: child.status, action: childAction(child), ...resumeInfo(child),
				})) : undefined;
			return respond(details, {
				id: params.id, status: job.status, cancelRequested: job.controller.signal.aborted, conclusion: conclusion(job),
				...(children && { children }), ...(single && resumeInfo(job.details.results[0])),
			}, job.details.results);
		},
	});

	// Tool execute results cannot set runtime error state directly, so patch it through the result hook.
	pi.on("tool_result", (event) => {
		if (event.toolName !== "subagent") return;
		const details = event.details as SubagentDetails | undefined;
		if (details?.isError) return { isError: true };
	});

	const subagent = {
		name: "subagent",
		label: "Subagent",
		description: [
			"Delegate tasks to isolated Pi SDK sessions (createAgentSession) by default.",
			"Modes: single (agent + task), parallel (tasks array), chain (sequential with {previous} placeholder).",
			`Default agent scope is "user" (from ${path.join(getAgentDir(), "agents")}).`,
			`To enable project-local agents in ${CONFIG_DIR_NAME}/agents, set agentScope: "both" (or "project").`,
		].join(" "),
		promptGuidelines: [
			"Use the default SDK backend for new subagents. Choose native or json only on explicit request.",
			`Choose the number of SDK tasks and their concurrency yourself. The session shares up to ${runtime.maxConcurrency} slots. Parallelize independent work, limit heavy or rate-limited batches, and serialize conflicting writes.`,
			"Dispatch subagents in the background unless the user explicitly requests synchronous execution. After dispatch, briefly acknowledge and end your turn. Do not poll or wait: each child notifies you automatically.",
		],
		parameters: SubagentParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx: ExtensionContext): Promise<AgentToolResult<SubagentDetails>> {
			if (retired) return {
				content: [{ type: "text", text: "Use the reloaded subagent extension." }],
				details: { mode: "single", results: [], isError: true },
			};
			const current = runtime;
			const binding = bindingVersion;
			const generation = current.generation;
			const { checkpoints, jobs, tasksView, runSingleAgent, saveCheckpoint, refreshResume, retainFinished, childNotifications, enqueueNotification } = current;
			const worker = params.resume ? current.sessions.get(params.resume) : undefined;
			const checkpoint = params.resume ? checkpoints.get(params.resume) : undefined;
			const previous = worker ?? checkpoint;
			if (params.resume !== undefined) {
				const invalidResume = (text: string): AgentToolResult<SubagentDetails> => ({
					content: [{ type: "text", text }], details: { mode: "single", results: [], isError: true },
				});
				if (!previous) return invalidResume("Unknown or expired resume ID.");
				if (worker && (!worker.connected || worker.parent !== herdrParent(ctx.mode))) return invalidResume("Pi worker is disconnected.");
				if (worker?.manual) return invalidResume("Pi worker is under manual control. Use /release in its terminal.");
				if (worker?.handle) return invalidResume("Pi worker is busy.");
				if (params.backend !== undefined || typeof params.task !== "string" || !params.task.trim() || params.agent !== undefined || params.agentScope !== undefined || params.cwd !== undefined || params.chain !== undefined || params.tasks !== undefined) {
					return invalidResume("Resume requires a task and cannot change agent, scope, cwd, or dispatch mode.");
				}
				params = { ...params, agent: previous.agent.name, agentScope: previous.agent.source === "project" ? "project" : "user" };
			}
			const agentScope: AgentScope = params.agentScope ?? "user";
			const backend: Backend = worker ? "native" : checkpoint ? checkpoint.backend ?? "json" : params.backend ?? "sdk";
			if (backend === "sdk" && !current.maxConcurrency && !checkpoint) return {
				content: [{ type: "text", text: "This Pi session still owns pre-upgrade workers. Start a fresh Pi session for SDK tasks." }],
				details: { mode: "single", results: [], isError: true },
			};
			const dispatchDefaults: DispatchDefaults = {
				backend, registry: backend === "sdk" ? ctx.modelRegistry : undefined,
				batch: backend === "sdk" ? { active: 0, limit: params.concurrency ?? current.maxConcurrency } : undefined,
				worker, previous: checkpoint, save: (checkpoint) => generation === current.generation ? saveCheckpoint(checkpoint) : undefined,
				model: previous?.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined),
				thinkingLevel: previous ? previous.thinkingLevel : ctx.thinkingLevel,
			};
			const discovery = discoverAgents(ctx.cwd, agentScope);
			const agents = discovery.agents;
			const confirmProjectAgents = params.confirmProjectAgents ?? true;

			const validItems = (items: unknown) => Array.isArray(items) && items.every((item) =>
				item && typeof item.agent === "string" && item.agent && typeof item.task === "string" && item.task &&
				(item.cwd === undefined || typeof item.cwd === "string"),
			);
			const invalidItems = (params.chain !== undefined && !validItems(params.chain)) || (params.tasks !== undefined && !validItems(params.tasks));
			const hasChain = Array.isArray(params.chain) && params.chain.length > 0;
			const hasTasks = Array.isArray(params.tasks) && params.tasks.length > 0;
			const hasSingle = Boolean(params.agent && params.task);
			const modeCount = Number(hasChain) + Number(hasTasks) + Number(hasSingle);

			const makeDetails =
				(mode: "single" | "parallel" | "chain", forceError = false) =>
				(results: SingleResult[]): SubagentDetails => ({
					mode,
					results,
					isError: forceError || results.some(isFailedResult),
				});

			if (!["sdk", "native", "json"].includes(backend) || invalidItems || modeCount !== 1 || (hasSingle && (typeof params.agent !== "string" || typeof params.task !== "string")) || (!hasSingle && (params.agent !== undefined || params.task !== undefined)) || (params.cwd !== undefined && typeof params.cwd !== "string")) {
				const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
				return {
					content: [
						{
							type: "text",
							text: `Invalid parameters. Provide exactly one mode.\nAvailable agents: ${available}`,
						},
					],
					details: makeDetails("single", true)([]),
				};
			}

			if (params.concurrency !== undefined && (backend !== "sdk" || !hasTasks ||
				!Number.isSafeInteger(params.concurrency) || params.concurrency < 1 || params.concurrency > SDK_BATCH_LIMIT)) {
				return {
					content: [{ type: "text", text: `concurrency requires SDK tasks and an integer from 1 to ${SDK_BATCH_LIMIT}.` }],
					details: makeDetails("parallel", true)([]),
				};
			}

			const resolvedChain = (params.chain ?? []).map((step) =>
				resolveAgent(ctx.cwd, agentScope, step.agent, step.cwd),
			);
			const resolvedTasks = (params.tasks ?? []).map((task) =>
				resolveAgent(ctx.cwd, agentScope, task.agent, task.cwd),
			);
			const resolvedSingle = previous ? { agent: previous.agent, cwd: previous.cwd, available: [] } :
				params.agent ? resolveAgent(ctx.cwd, agentScope, params.agent, params.cwd) : undefined;

			if ((agentScope === "project" || agentScope === "both") && confirmProjectAgents) {
				let selectedAgents: ResolvedAgent[] = [];
				if (hasChain) selectedAgents = resolvedChain;
				else if (hasTasks) selectedAgents = resolvedTasks;
				else if (resolvedSingle) selectedAgents = [resolvedSingle];
				const projectAgentsByPath = new Map<string, AgentConfig>();
				for (const resolved of selectedAgents) {
					if (resolved.agent?.source === "project") {
						projectAgentsByPath.set(resolved.agent.filePath, resolved.agent);
					}
				}

				const trustedProjectAgentsDir =
					ctx.isProjectTrusted?.() && discovery.projectAgentsDir
						? fs.realpathSync(discovery.projectAgentsDir)
						: undefined;
				const projectAgentsRequested = Array.from(projectAgentsByPath.values()).filter(
					(agent) =>
						!trustedProjectAgentsDir || fs.realpathSync(path.dirname(agent.filePath)) !== trustedProjectAgentsDir,
				);
				if (projectAgentsRequested.length > 0) {
					if (!ctx.hasUI) return {
						content: [{ type: "text", text: "Project-local agents require confirmation; no UI is available. Set confirmProjectAgents: false to explicitly bypass confirmation." }],
						details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "single", true)([]),
					};
					const sources = projectAgentsRequested.map((agent) => `- ${agent.name}: ${agent.filePath}`).join("\n");
					const ok = await ctx.ui.confirm(
						"Run project-local agents?",
						`Sources:\n${sources}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`,
					);
					if (!ok) {
						return {
							content: [{ type: "text", text: "Canceled: project-local agents not approved." }],
							details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "single")([]),
						};
					}
				}
			}

			if (binding !== bindingVersion) return { content: [{ type: "text", text: "Canceled: session ended before dispatch." }], details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "single", true)([]) };

			const batchLimit = backend === "sdk" ? SDK_BATCH_LIMIT : PROCESS_LIMIT;
			if (params.tasks && params.tasks.length > batchLimit) {
				return {
					content: [{ type: "text", text: `Too many parallel tasks (${params.tasks.length}). Max is ${batchLimit}.` }],
					details: makeDetails("parallel", true)([]),
				};
			}

			const background = params.background ?? (ctx.mode === "tui" || ctx.mode === "rpc");
			const parent = worker?.parent ?? (backend === "native" && background ? herdrParent(ctx.mode) : undefined);
			if (backend === "native" && (!parent || [...resolvedChain, ...resolvedTasks, resolvedSingle].some(item => item?.agent?.maxTurns !== undefined))) {
				return { content: [{ type: "text", text: "Native workers require a Herdr TUI background task without maxTurns. Use sdk instead." }],
					details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "single", true)([]) };
			}
			const items = hasChain ? params.chain! : hasTasks ? params.tasks! : [{ agent: params.agent!, task: params.task! }];
			const controls = backend === "sdk" ? items.map(() => ({ id: randomUUID(), controller: new AbortController() })) : undefined;
			const childSignal = (index: number, signal?: AbortSignal) => {
				const local = controls?.[index].controller.signal;
				return signal && local ? AbortSignal.any([signal, local]) : local ?? signal;
			};
			const run = async (signal: AbortSignal | undefined, onUpdate: OnUpdateCallback | undefined): Promise<AgentToolResult<SubagentDetails>> => {
				if (params.chain && params.chain.length > 0) {
					const results: SingleResult[] = [];
					let previousOutput = "";

					for (let i = 0; i < params.chain.length; i++) {
						const step = params.chain[i];
						const taskWithContext = step.task.replace(/\{previous\}/g, () => previousOutput);

						// Create update callback that includes all previous results
						const chainUpdate: OnUpdateCallback | undefined = onUpdate
							? (partial) => {
									// Combine completed results with current streaming result
									const currentResult = partial.details?.results[0];
									if (currentResult) {
										const allResults = [...results, currentResult];
										onUpdate({
											content: partial.content,
											details: makeDetails("chain")(allResults),
										});
									}
								}
							: undefined;

						const result = await runSingleAgent(
							parent, dispatchDefaults,
							resolvedChain[i],
							step.agent,
							taskWithContext,
							i + 1,
							childSignal(i, signal),
							chainUpdate,
							makeDetails("chain"),
						);
						// Publish the finished row even if the next step must wait for a slot.
						chainUpdate?.({ content: [{ type: "text", text: truncateModelOutput(getResultOutput(result)) }], details: makeDetails("chain")([result]) });
						results.push(result);

						if (isFailedResult(result) || result.status === "partial") {
							const errorMsg = getResultOutput(result);
							const details = makeDetails("chain")(results);
							for (let j = i + 1; j < params.chain.length; j++) {
								const next = params.chain[j];
								results.push(createUnstartedResult(next.agent, next.task, j + 1, "skipped", "Chain stopped before this step"));
							}
							return {
								content: [
									{
										type: "text",
										text: truncateModelOutput(`Chain stopped at step ${i + 1} (${step.agent}): ${errorMsg}`),
									},
								],
								details,
							};
						}
						previousOutput = finalOutput(result);
					}
					return {
						content: [
							{
								type: "text",
								text: truncateModelOutput(finalOutput(results[results.length - 1]) || "(no output)"),
							},
						],
						details: makeDetails("chain")(results),
					};
				}

				if (params.tasks && params.tasks.length > 0) {
					// Track all results for streaming updates
					const allResults: SingleResult[] = new Array(params.tasks.length);

					// Initialize placeholder results
					for (let i = 0; i < params.tasks.length; i++) {
						allResults[i] = {
							agent: params.tasks[i].agent,
							agentSource: "unknown",
							task: params.tasks[i].task,
							status: "pending",
							exitCode: null,
							messages: [],
							stderr: "",
							usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
						};
					}

					const emitParallelUpdate = () => {
						if (onUpdate) {
							const running = allResults.filter((result) => result.status === "running").length;
							const pending = allResults.filter((result) => result.status === "pending").length;
							const done = allResults.length - running - pending;
							onUpdate({
								content: [
									{
										type: "text",
										text: `Parallel: ${done}/${allResults.length} done, ${running} running, ${pending} pending...`,
									},
								],
								details: makeDetails("parallel")([...allResults]),
							});
						}
					};

					const controller = new AbortController();
					const batchSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
					const pending = params.tasks.map(async (task, index) => {
						const result = await runSingleAgent(
							parent, dispatchDefaults,
							resolvedTasks[index],
							task.agent,
							task.task,
							undefined,
							childSignal(index, batchSignal),
							// Per-task update callback
							(partial) => {
								if (partial.details?.results[0]) {
									allResults[index] = partial.details.results[0];
									emitParallelUpdate();
								}
							},
							makeDetails("parallel"),
						);
						allResults[index] = result;
						emitParallelUpdate();
						return result;
					});
					const results = await Promise.all(pending).catch(async (error) => {
						controller.abort();
						await Promise.allSettled(pending);
						throw error;
					});

					const successCount = results.filter((r) => r.status === "completed").length;
					const summaries = results.map((r) => {
						const output = truncateParallelOutput(getResultOutput(r));
						const status =
							isFailedResult(r) && r.stopReason && r.stopReason !== "end"
								? `${r.status} (${r.stopReason})`
								: r.status;
						return `### [${r.agent}] ${status}\n\n${output}`;
					});
					return {
						content: [
							{
								type: "text",
								text: truncateModelOutput(`Parallel: ${successCount}/${results.length} succeeded\n\n${summaries.join("\n\n---\n\n")}`),
							},
						],
						details: makeDetails("parallel")(results),
					};
				}

				if (params.agent && params.task && resolvedSingle) {
					const result = await runSingleAgent(
						parent, dispatchDefaults,
						resolvedSingle,
						params.agent,
						params.task,
						undefined,
						childSignal(0, signal),
						onUpdate,
						makeDetails("single"),
					);
					if (isFailedResult(result) || result.status === "partial") {
						const errorMsg = getResultOutput(result);
						return {
							content: [
								{
									type: "text",
									text: truncateModelOutput(`Agent ${result.status}: ${errorMsg}`),
								},
							],
							details: makeDetails("single")([result]),
						};
					}
					return {
						content: [
							{
								type: "text",
								text: truncateModelOutput(finalOutput(result) || "(no output)"),
							},
						],
						details: makeDetails("single")([result]),
					};
				}

				const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
				return {
					content: [{ type: "text", text: `Invalid parameters. Available agents: ${available}` }],
					details: makeDetails("single", true)([]),
				};
			};

			if (!background) {
				const id = randomUUID();
				const children = items.map((item, i) => createUnstartedResult(item.agent, item.task, hasChain ? i + 1 : undefined, "pending"));
				tasksView.update(id, children, controls);
				try {
					const result = await run(signal, (partial) => {
						partial.details?.results.forEach((child, i) => { children[i] = child; });
						if (generation === current.generation) tasksView.update(id, children);
						if (binding === bindingVersion) onUpdate?.(partial);
					});
					result.details.results.forEach(refreshResume);
					const unavailable = result.details.results.flatMap((r, i) => r.resumeUnavailable ? [`${i}: ${r.resumeUnavailable}`] : []);
					if (unavailable.length) result.content.push({ type: "text", text: `Resume unavailable by child index: ${unavailable.join(", ")}` });
					const handles = result.details.results.flatMap((r, i) => r.resumeId ? [`${i}: ${r.resumeId}`] : []);
					if (handles.length) result.content.push({ type: "text", text: `resumeId by child index: ${handles.join(", ")}` });
					return result;
				} finally {
					tasksView.finishForeground(id);
				}
			}
			if (!ctx.hasUI) return { content: [{ type: "text", text: "Background subagents require a UI-capable session; use foreground execution instead." }], details: makeDetails("single", true)([]) };
			if (signal?.aborted) return { content: [{ type: "text", text: "Canceled before dispatch." }], details: makeDetails("single", true)([]) };
			const id = randomUUID();
			const mode = hasChain ? "chain" : hasTasks ? "parallel" : "single";
			const job = {
				controller: new AbortController(),
				status: "running" as JobStatus,
				details: makeDetails(mode)(items.map((item, i) => createUnstartedResult(item.agent, item.task, hasChain ? i + 1 : undefined, "pending"))),
				output: undefined as string | undefined,
				completion: undefined as Promise<void> | undefined,
			};
			jobs.set(id, job);
			tasksView.update(id, job.details.results, controls);
			const publishJob = () => {
				tasksView.update(id, job.details.results);
				job.details.results.forEach((child, i) => childNotifications.observe(id, i, child));
			};
			job.completion = run(job.controller.signal, (partial) => {
				if (jobs.get(id) !== job || !partial.details) return;
				if (mode === "chain") {
					for (let i = 0; i < partial.details.results.length; i++) job.details.results[i] = partial.details.results[i];
				} else job.details = partial.details;
				publishJob();
			}).then((result) => {
				job.details = result.details;
				job.output = result.content.map((part) => part.type === "text" ? part.text : "").join("\n");
				job.status = job.controller.signal.aborted || result.details.results.some((item) => item.status === "aborted")
					? "aborted" : result.details.isError ? "failed" : result.details.results.some((r) => r.status === "partial") ? "partial" : "completed";
			}).catch((error) => {
				job.status = job.controller.signal.aborted ? "aborted" : "failed";
				job.output = String(error);
				job.details.isError = true;
				let skipPending = job.status === "aborted";
				for (const result of job.details.results) {
					if (result.status === "pending" || result.status === "running") {
						result.status = result.status === "pending" && skipPending ? "skipped" : job.status;
						result.errorMessage = job.output;
						// Later chain steps were never attempted.
						if (mode === "chain") skipPending = true;
					}
				}
			}).finally(() => {
				if (jobs.get(id) !== job) return;
				// Move to the end in completion order, not dispatch order.
				jobs.delete(id);
				jobs.set(id, job);
				publishJob();
				const evicted = retainFinished(id, job.details, job.output ?? "");
				if (evicted.length) enqueueNotification(`History limit: released results for ${evicted.join(", ")}.`);
			});
			return { content: [{ type: "text", text: `Background subagent job: ${id}` }], details: makeDetails(mode)([]) };
		},

		renderCall(args, theme, _context) {
			const scope: AgentScope = args.agentScope ?? "user";
			if (args.chain && args.chain.length > 0) {
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `chain (${args.chain.length} steps)`) +
					theme.fg("muted", ` [${scope}]`);
				for (let i = 0; i < Math.min(args.chain.length, 3); i++) {
					const step = args.chain[i];
					// Clean up {previous} placeholder for display
					const cleanTask = step.task.replace(/\{previous\}/g, "").trim();
					const preview = cleanTask.length > 40 ? `${cleanTask.slice(0, 40)}...` : cleanTask;
					text +=
						"\n  " +
						theme.fg("muted", `${i + 1}.`) +
						" " +
						theme.fg("accent", step.agent) +
						theme.fg("dim", ` ${preview}`);
				}
				if (args.chain.length > 3) text += `\n  ${theme.fg("muted", `... +${args.chain.length - 3} more`)}`;
				return new Text(text, 0, 0);
			}
			if (args.tasks && args.tasks.length > 0) {
				const limit = args.backend && args.backend !== "sdk" ? PROCESS_LIMIT : args.concurrency ?? SDK_BATCH_LIMIT;
				const concurrent = Math.min(args.tasks.length, limit, runtime.maxConcurrency ?? limit);
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `parallel (${args.tasks.length} tasks, up to ${concurrent} at once)`) +
					theme.fg("muted", ` [${scope}]`);
				for (const t of args.tasks.slice(0, 3)) {
					const preview = t.task.length > 40 ? `${t.task.slice(0, 40)}...` : t.task;
					text += `\n  ${theme.fg("accent", t.agent)}${theme.fg("dim", ` ${preview}`)}`;
				}
				if (args.tasks.length > 3) text += `\n  ${theme.fg("muted", `... +${args.tasks.length - 3} more`)}`;
				return new Text(text, 0, 0);
			}
			const agentName = args.resume ? `resume ${args.resume}` : args.agent || "...";
			const preview = args.task ? (args.task.length > 60 ? `${args.task.slice(0, 60)}...` : args.task) : "...";
			let text =
				theme.fg("toolTitle", theme.bold("subagent ")) +
				theme.fg("accent", agentName) +
				theme.fg("muted", ` [${scope}]`);
			text += `\n  ${theme.fg("dim", preview)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded }, theme, _context) {
			const details = result.details as SubagentDetails | undefined;
			if (!details || details.results.length === 0) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
			}

			const mdTheme = getMarkdownTheme();

			const renderDisplayItems = (items: DisplayItem[], limit?: number) => {
				const toShow = limit ? items.slice(-limit) : items;
				const skipped = limit && items.length > limit ? items.length - limit : 0;
				let text = "";
				if (skipped > 0) text += theme.fg("muted", `... ${skipped} earlier items\n`);
				for (const item of toShow) {
					if (item.type === "text") {
						const preview = expanded ? item.text : item.text.split("\n").slice(0, 3).join("\n");
						text += `${theme.fg("toolOutput", preview)}\n`;
					} else {
						text += `${theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme))}\n`;
					}
				}
				return text.trimEnd();
			};

			const resultIcon = (child: SingleResult): string => {
				if (child.status === "pending" || child.status === "running") {
					return theme.fg("warning", "⏳");
				}
				if (child.status === "skipped") return theme.fg("muted", "– skipped");
				if (child.status === "partial") return theme.fg("warning", "◐ partial");
				if (isFailedResult(child)) return theme.fg("error", "✗");
				return theme.fg("success", "✓");
			};

			if (details.mode === "single" && details.results.length === 1) {
				const r = details.results[0];
				const isError = isFailedResult(r);
				const isRunning = r.status === "pending" || r.status === "running";
				const icon = resultIcon(r);
				const displayItems = getDisplayItems(r.messages);
				const finalOutput = getFinalOutput(r.messages);

				if (expanded) {
					const container = new Container();
					let header = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
					if (isRunning) header += ` ${theme.fg("warning", `[${r.status}]`)}`;
					else if (isError) header += ` ${theme.fg("error", `[${r.stopReason ?? r.status}]`)}`;
					container.addChild(new Text(header, 0, 0));
					if (isError && r.errorMessage)
						container.addChild(new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0));
					if (r.terminationSignal)
						container.addChild(new Text(theme.fg("error", `Signal: ${r.terminationSignal}`), 0, 0));
					if (r.stderr.trim()) container.addChild(new Text(theme.fg("error", `stderr: ${r.stderr.trim()}`), 0, 0));
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Task ───"), 0, 0));
					container.addChild(new Text(theme.fg("dim", r.task), 0, 0));
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Output ───"), 0, 0));
					if (displayItems.length === 0 && !finalOutput) {
						container.addChild(new Text(theme.fg("muted", "(no output)"), 0, 0));
					} else {
						for (const item of displayItems) {
							if (item.type === "toolCall")
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
						}
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}
					}
					const usageStr = formatUsageStats(r.usage, r.model);
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", usageStr), 0, 0));
					}
					return container;
				}

				let text = `${icon} ${theme.fg("toolTitle", theme.bold(r.agent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
				if (isRunning) text += ` ${theme.fg("warning", `[${r.status}]`)}`;
				else if (isError) text += ` ${theme.fg("error", `[${r.stopReason ?? r.status}]`)}`;
				if (isError && r.errorMessage) text += `\n${theme.fg("error", `Error: ${r.errorMessage}`)}`;
				else if (displayItems.length === 0) text += `\n${theme.fg("muted", "(no output)")}`;
				else {
					text += `\n${renderDisplayItems(displayItems, COLLAPSED_ITEM_COUNT)}`;
					if (displayItems.length > COLLAPSED_ITEM_COUNT) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				}
				const usageStr = formatUsageStats(r.usage, r.model);
				if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
				return new Text(text, 0, 0);
			}

			const aggregateUsage = (results: SingleResult[]): UsageStats => {
				const total: UsageStats = {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					cost: 0,
					contextTokens: 0,
					turns: 0,
				};
				for (const result of results) {
					total.input += result.usage.input;
					total.output += result.usage.output;
					total.cacheRead += result.usage.cacheRead;
					total.cacheWrite += result.usage.cacheWrite;
					total.cost += result.usage.cost;
					total.turns += result.usage.turns;
				}
				return total;
			};

			if (details.mode === "chain") {
				const successCount = details.results.filter((result) => result.status === "completed").length;
				const hasActive = details.results.some(
					(result) => result.status === "pending" || result.status === "running",
				);
				let icon = theme.fg("error", "✗");
				if (hasActive) icon = theme.fg("warning", "⏳");
				else if (details.results.some((r) => r.status === "partial")) icon = theme.fg("warning", "◐ partial");
				else if (successCount === details.results.length) icon = theme.fg("success", "✓");

				if (expanded) {
					const container = new Container();
					container.addChild(
						new Text(
							icon +
								" " +
								theme.fg("toolTitle", theme.bold("chain ")) +
								theme.fg("accent", `${successCount}/${details.results.length} steps`),
							0,
							0,
						),
					);

					for (const r of details.results) {
						const rIcon = resultIcon(r);
						const displayItems = getDisplayItems(r.messages);
						const finalOutput = getFinalOutput(r.messages);

						container.addChild(new Spacer(1));
						container.addChild(
							new Text(
								`${theme.fg("muted", `─── Step ${r.step}: `) + theme.fg("accent", r.agent)} ${rIcon}`,
								0,
								0,
							),
						);
						container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", r.task), 0, 0));
						if (isFailedResult(r) && r.errorMessage)
							container.addChild(new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0));
						if (r.terminationSignal)
							container.addChild(new Text(theme.fg("error", `Signal: ${r.terminationSignal}`), 0, 0));
						if (r.stderr.trim())
							container.addChild(new Text(theme.fg("error", `stderr: ${r.stderr.trim()}`), 0, 0));

						// Show tool calls
						for (const item of displayItems) {
							if (item.type === "toolCall") {
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
							}
						}

						// Show final output as markdown
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}

						const stepUsage = formatUsageStats(r.usage, r.model);
						if (stepUsage) container.addChild(new Text(theme.fg("dim", stepUsage), 0, 0));
					}

					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
					}
					return container;
				}

				// Collapsed view
				let text =
					icon +
					" " +
					theme.fg("toolTitle", theme.bold("chain ")) +
					theme.fg("accent", `${successCount}/${details.results.length} steps`);
				for (const r of details.results) {
					const rIcon = resultIcon(r);
					const displayItems = getDisplayItems(r.messages);
					text += `\n\n${theme.fg("muted", `─── Step ${r.step}: `)}${theme.fg("accent", r.agent)} ${rIcon}`;
					if (displayItems.length === 0) {
						const failed = isFailedResult(r);
						const summary = failed ? getFailureSummary(r) : "(no output)";
						text += `\n${theme.fg(failed ? "error" : "muted", summary)}`;
					} else {
						text += `\n${renderDisplayItems(displayItems, 5)}`;
					}
				}
				const usageStr = formatUsageStats(aggregateUsage(details.results));
				if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
				text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				return new Text(text, 0, 0);
			}

			if (details.mode === "parallel") {
				const running = details.results.filter((result) => result.status === "running").length;
				const pending = details.results.filter((result) => result.status === "pending").length;
				const successCount = details.results.filter((result) => result.status === "completed").length;
				const failCount = details.results.filter(isFailedResult).length;
				const isRunning = running > 0 || pending > 0;
				let icon = theme.fg("success", "✓");
				if (isRunning) icon = theme.fg("warning", "⏳");
				else if (details.results.some((r) => r.status === "partial")) icon = theme.fg("warning", "◐ partial");
				else if (failCount > 0) icon = theme.fg("warning", "◐");
				const status = isRunning
					? `${successCount + failCount}/${details.results.length} done, ${running} running, ${pending} pending`
					: `${successCount}/${details.results.length} tasks`;

				if (expanded && !isRunning) {
					const container = new Container();
					container.addChild(
						new Text(
							`${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`,
							0,
							0,
						),
					);

					for (const r of details.results) {
						const rIcon = resultIcon(r);
						const displayItems = getDisplayItems(r.messages);
						const finalOutput = getFinalOutput(r.messages);

						container.addChild(new Spacer(1));
						container.addChild(
							new Text(`${theme.fg("muted", "─── ") + theme.fg("accent", r.agent)} ${rIcon}`, 0, 0),
						);
						container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", r.task), 0, 0));
						if (isFailedResult(r) && r.errorMessage)
							container.addChild(new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0));
						if (r.terminationSignal)
							container.addChild(new Text(theme.fg("error", `Signal: ${r.terminationSignal}`), 0, 0));
						if (r.stderr.trim())
							container.addChild(new Text(theme.fg("error", `stderr: ${r.stderr.trim()}`), 0, 0));

						// Show tool calls
						for (const item of displayItems) {
							if (item.type === "toolCall") {
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
							}
						}

						// Show final output as markdown
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}

						const taskUsage = formatUsageStats(r.usage, r.model);
						if (taskUsage) container.addChild(new Text(theme.fg("dim", taskUsage), 0, 0));
					}

					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
					}
					return container;
				}

				// Collapsed view (or still running)
				let text = `${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`;
				for (const r of details.results) {
					const rIcon = resultIcon(r);
					const displayItems = getDisplayItems(r.messages);
					text += `\n\n${theme.fg("muted", "─── ")}${theme.fg("accent", r.agent)} ${rIcon}`;
					if (displayItems.length === 0) {
						const failed = isFailedResult(r);
						let summary = "(no output)";
						if (r.status === "pending") summary = "(pending...)";
						else if (r.status === "running") summary = "(running...)";
						else if (failed) summary = getFailureSummary(r);
						text += `\n${theme.fg(failed ? "error" : "muted", summary)}`;
					} else {
						text += `\n${renderDisplayItems(displayItems, 5)}`;
					}
				}
				if (!isRunning) {
					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
				}
				if (!expanded) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				return new Text(text, 0, 0);
			}

			const text = result.content[0];
			return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
		},
	} satisfies ToolDefinition<typeof SubagentParams, SubagentDetails>;
	pi.registerTool(subagent);
}
