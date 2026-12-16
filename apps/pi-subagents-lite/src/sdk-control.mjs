// Herdr runs this file with Node on the machine that owns the parent terminal.
// Keep the wire protocol independent of Pi and of the worker process layout.
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, rmdir, unlink } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { stripVTControlCharacters } from "node:util";

const validId = value => typeof value === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(value);
const validAction = value => value === "status" || value === "cancel";
const maxReply = 16 * 1024;

function endpoint(session, parent) {
	if (!validId(session) || typeof parent !== "string" || !/^t[0-9a-z]{1,99}$/.test(parent)) {
		throw new Error("Invalid SDK control endpoint");
	}
	// Keep AF_UNIX paths short. TMPDIR and HOME can differ in an SSH shell.
	const key = createHash("sha256").update(`${session}:${parent}`).digest("hex").slice(0, 32);
	return `/tmp/pi-lite-sdk-${process.getuid()}-${key}`;
}

// One request and one response per connection. A hard deadline also bounds slow readers.
function readLine(socket, limit) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => socket.destroy(), 2000);
		socket.once("close", () => {
			clearTimeout(timer);
			reject(new Error("SDK control disconnected"));
		});
		socket.on("error", () => socket.destroy());
		const buffer = Buffer.allocUnsafe(limit + 1);
		let size = 0;
		socket.on("data", function read(chunk) {
			if (size + chunk.length > buffer.length) return socket.destroy();
			chunk.copy(buffer, size);
			size += chunk.length;
			const newline = chunk.indexOf(10);
			if (newline < 0) return;
			socket.off("data", read);
			if (newline !== chunk.length - 1) return socket.destroy();
			try {
				resolve(JSON.parse(buffer.toString("utf8", 0, size - 1)));
			} catch {
				socket.destroy();
			}
		});
	});
}

function preview(value, bytes) {
	if (typeof value !== "string") return;
	const text = stripVTControlCharacters(value.slice(0, bytes + 1)).replace(/[\p{Cc}\p{Cf}\p{Cs}]+/gu, " ");
	if (Buffer.byteLength(text) <= bytes) return text;
	const prefix = Buffer.from(text).subarray(0, bytes - 3).toString("utf8").replace(/�$/, "");
	return prefix + "…";
}

// Never serialize a child object, tool arguments, messages or error stacks.
function publicResult(action, id, data) {
	if (!validId(data?.status)) return null;
	if (action === "cancel") return { id, status: data.status };
	return {
		id, status: data.status,
		n: Number.isSafeInteger(data.n) ? data.n : undefined,
		agent: preview(data.agent, 160), task: preview(data.task, 1024),
		action: preview(data.action, 512), elapsed: preview(data.elapsed, 32),
		turns: Number.isSafeInteger(data.turns) ? data.turns : undefined,
		contextPercent: Number.isFinite(data.contextPercent) ? data.contextPercent : undefined,
		answer: preview(data.answer, 4096),
	};
}

export async function startSdkControl(session, parent, handle) {
	const dir = endpoint(session, parent);
	const path = dir + "/control";
	const peers = new Set();
	let closing;

	async function serve(socket) {
		const frame = await readLine(socket, 512);
		if (closing || socket.destroyed || !Array.isArray(frame) || frame.length !== 4) return socket.destroy();
		const [action, target, id, owner] = frame;
		if (!validAction(action) || !validId(id) || target !== session || owner !== parent) return socket.destroy();
		const data = await handle({ action, id });
		if (!closing && !socket.destroyed) socket.end(JSON.stringify(publicResult(action, id, data)) + "\n");
	}

	const server = createServer(socket => {
		if (closing || peers.size >= 16) return socket.destroy();
		peers.add(socket);
		socket.once("close", () => peers.delete(socket));
		void serve(socket).catch(() => socket.destroy());
	});

	function close() {
		return closing ??= Promise.resolve().then(async () => {
			for (const socket of peers) socket.destroy();
			if (server.listening) await new Promise(resolve => server.close(resolve));
			// Node normally unlinks its socket on close. Some runtimes leave it behind.
			await unlink(path).catch(error => { if (error.code !== "ENOENT") throw error; });
			await rmdir(dir);
		});
	}

	// Exclusive creation prevents a second master from taking over an existing endpoint.
	await mkdir(dir, { mode: 0o700 });
	try {
		await new Promise((resolve, reject) => {
			server.once("error", reject);
			server.listen(path, 16, () => {
				server.off("error", reject);
				resolve();
			});
		});
		server.on("error", () => void close().catch(() => {}));
		server.unref();
		await chmod(path, 0o600);
		return { close };
	} catch (error) {
		await close();
		throw error;
	}
}

async function main(args) {
	const [action, session, id, parent] = args;
	if (args.length !== 4 || !validAction(action) || !validId(id)) throw new Error("Invalid arguments");
	const dir = endpoint(session, parent);
	const path = dir + "/control";
	const folder = await lstat(dir);
	const file = await lstat(path);
	if (!folder.isDirectory() || !file.isSocket() ||
		[folder, file].some(stat => stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)) {
		throw new Error("Unsafe endpoint");
	}
	const socket = createConnection(path);
	try {
		const response = readLine(socket, maxReply);
		socket.write(JSON.stringify(args) + "\n");
		const result = await response;
		if (result?.id !== id || !validId(result.status)) throw new Error("SDK task is unavailable");
		console.log(JSON.stringify(result));
	} finally {
		socket.destroy();
	}
}

if (import.meta.main) {
	main(process.argv.slice(2)).catch(() => {
		console.error("SDK task unavailable or no longer active");
		process.exitCode = 1;
	});
}
