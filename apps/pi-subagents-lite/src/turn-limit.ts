import { writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { instructionType, readInstructions } from "./instructions.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Loaded only in a worker. Stop after its tool results have been persisted.
export default function (pi: ExtensionAPI) {
	const limit = Number(process.env.PI_LITE_MAX_TURNS);
	const marker = process.env.PI_LITE_LIMIT_MARKER;
	delete process.env.PI_LITE_MAX_TURNS;
	delete process.env.PI_LITE_LIMIT_MARKER;
	if (!marker || !Number.isSafeInteger(limit) || limit < 1) return;
	let turns = 0;
	let sent = 0;
	const stop = (abort: () => void) => {
		writeFileSync(marker, "", { mode: 0o600 });
		abort();
	};
	// Other extensions can also enqueue a follow-up after a natural final answer.
	pi.on("turn_start", (_event, ctx) => { if (turns >= limit) stop(() => ctx.abort()); });
	pi.on("turn_end", (event, ctx) => {
		turns++;
		if (event.outcome !== "completed") return;
		const notes = readInstructions(dirname(marker), sent);
		if (turns >= limit) {
			if (notes.length || event.toolResults.length || event.continue || ctx.hasPendingMessages()) stop(() => ctx.abort());
		} else if (notes.length) {
			sent += notes.length;
			pi.sendMessage({ customType: instructionType, content: notes.join("\n\n"), details: { count: sent }, display: true }, { deliverAs: "steer", triggerTurn: true });
		}
	});
}
