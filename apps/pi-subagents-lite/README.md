# pi-subagents-lite

The main agent plans, delegates, and verifies. The built-in roles are `scout`, `worker`, and `reviewer`. User definitions in `~/.pi/agent/agents` (or `$PI_CODING_AGENT_DIR/agents`) override defaults with the same name. Descriptions refresh at session start; existing user files are never modified.

The default `user` scope includes built-in and user agents. `both` also includes the nearest project's `.pi/agents`, overriding same-name user and built-in agents; `project` includes only project agents. Project agents are opt-in and require confirmation by default unless Pi trusts their project directory. Without a UI, untrusted project agents are rejected unless `confirmProjectAgents: false` explicitly bypasses confirmation.

Omit `tools` in agent frontmatter to inherit Pi defaults. Use `tools: []` to disable tools, or specify tool names as a list or comma-separated string. Invalid values fail dispatch for that agent only.

All roles run without a turn limit by default. Set `maxTurns` in role frontmatter to a positive integer to opt in to a JSON worker with a hard turn budget. For JSON workers, five consecutive identical tool-call batches alert the master once per streak without stopping the worker. One turn is one model response plus its tool calls. A final answer on the last turn is completed. If more work remains at the limit, the worker exits and one fresh process continues from its saved session with a new turn budget. If the replacement also reaches the limit, or no session was saved, the result is `partial`; use `resume` to continue if available. When a chain stops, unstarted steps are marked `skipped`; the same applies to work canceled before launch. `aborted` means an already started worker was interrupted. This is a turn limit, not a token or wall-time limit.

To continue a completed or partial **JSON child**, pass `{ "resume": "<resumeId>", "task": "Verify the proposed change", "background": true }` to `subagent`. Foreground results include the ID; for background work inspect the job or subtask with `subagent_status`. The job ID is not a resume ID. Each continuation starts from the saved Pi transcript (including tool results), retains the original role, working directory and model, and receives a fresh turn budget. It does not automatically restart a stopped chain. Checkpoints are immutable and local to the parent session: old IDs can be reused until cleared, evicted, or the session ends. At most 128 checkpoints / 16 MiB total are retained; results report `resumeUnavailable: "too_large"` for oversized transcripts and `"expired"` after checkpoint eviction, rather than offering a stale ID. A frozen result page referencing an evicted checkpoint must be restarted at offset zero. JSON worker session files live in private temporary directories and are removed on normal exit.

Use `/subagents` to choose a role and model in the TUI. The default `local` scope saves to `<cwd>/.pi/subagents.json`; `/subagents global` edits user defaults. Local overrides global. Reset removes only the selected override. Changes apply to new tasks.

Set per-agent models in `~/.pi/agent/subagents.json` (or `$PI_CODING_AGENT_DIR/subagents.json`):

```json
{ "models": { "scout": "provider/model-id" } }
```

The central setting overrides the chosen agent's frontmatter model; otherwise its frontmatter model applies, then the main session model is inherited. Built-in defaults specify no model. Missing or malformed configuration is ignored; an unrecognized model name is passed to Pi and may cause the agent run to fail.

TUI and RPC dispatch single, parallel, chain, and resumed jobs in the background by default. After any required confirmation, the master receives a job ID immediately and stays available. Set `background: false` to wait. Background dispatch requires a UI-capable session: TUI and RPC support it, while print and JSON modes reject it; use foreground execution there. Completion sends a short conclusion (or failure reason) and requests a follow-up turn; notifications arriving within 100 ms are combined. Jobs are session-local: switching sessions or shutting down requests cancellation and clears the list, including in RPC mode.

Pi's `/reload` keeps running and queued background workers in the same process and session. Job IDs, checkpoints, task numbers, history and open status snapshots still work after reload. Pending completion notices and instruction receipts are delivered by the new extension instance. Pi requires the main agent to be idle to reload. If the extension does not reattach within 30 seconds, remaining work is canceled and its state is discarded. Nothing is restored after a process restart.

`/tasks` operates directly in the UI; it does not call the main model.

```text
/tasks                             List numbered children, status, last action and elapsed time.
/tasks 2                           Show #2's turns and context usage or token counts.
/tasks 2 Keep the API unchanged.   Steer #2 or give its idle native worker a new task.
```

Numbers identify individual children, including parallel tasks and chain steps. They are not reused within a session. The list includes active foreground tasks, idle native workers after a foreground resume, and retained background jobs; usage covers completed model responses in this run. JSON instructions are delivered in submission order at the next turn boundary, without undoing current tools. The UI distinguishes queued, delivered, and ended before delivery. Undelivered JSON instructions carry over to the automatic replacement; each run accepts up to 64 notes / 64 KiB. Native steering uses Pi's steer queue: the UI confirms transmission, not delivery. For the latest task of an idle native worker, `/tasks N text` starts a new numbered job in the same terminal. Finished JSON tasks still require `resume`.

Use `subagent_status` with `{}` to list jobs, `{ "id": "..." }` to inspect progress and results, or `{ "id": "...", "cancel": true }` to request cancellation. The default list shows up to 16 active jobs (newest dispatch first), then the 5 most recent completions. Use `offset: 0` for the full history. Look up a group by ID for per-child progress; request full results explicitly with `offset: 0`. To page one subtask, pass `{ "id": "...", "taskIndex": 0, "offset": 0 }`, where `taskIndex` is the zero-based position in `results`. Concatenate each response's `chunk`, passing its `snapshot` token and `nextOffset` until null, then parse the concatenated string as JSON. The snapshot freezes the selected status even while jobs change. Only the selected subtask is serialized. Omit `taskIndex` to page the entire job, or omit both `id` and `taskIndex` to page the job list. Offsets are UTF-8 byte positions. Clearing a job expires its job and subtask snapshots; list snapshots are unaffected. Single-page responses are not retained. After the final page, only that page is retained for retry; earlier offsets are no longer available. Snapshots expire when the session ends, not on `/reload`. The cache evicts the oldest snapshots to stay within 32 entries and 8 MiB total. Restart an expired snapshot at `offset: 0`. A single snapshot over 8 MiB is rejected; request a narrower scope or a summary.

Use `{ "id": "...", "clear": true }` to remove one finished job, or `{ "clear": true }` to remove all finished jobs; running jobs are never removed. `clear` and `cancel` cannot be combined with pagination or subtask selection. Finished job history is bounded to 128 jobs and 16 MiB of serialized details and output. Completion notices identify automatically evicted results; an oversized result is not retained. Running jobs are never evicted. Clearing or evicting jobs releases extension-held state, not results already persisted in the Pi session. Each JSON worker retains the first 64 KiB of stderr with a truncation notice. Malformed JSON events or a successful exit without an assistant message fail that worker, not its siblings. Parallel dispatch accepts up to 16 tasks; all dispatches share a limit of 16 concurrent workers per session, including across reload.

### Native Pi workers in Herdr

A background dispatch from a Pi TUI in Herdr launches a separate Pi terminal per child. New foreground, RPC, non-Herdr, batch, and turn-limited jobs use JSON. A resume uses the original transport. The master waits for the worker handshake before sending the task, and never resends it after a disconnect. Reconnect can restore progress or return the saved result; if the worker does not confirm within five seconds, the job stops tracking it and leaves the terminal alone. Cancellation is a request, not an automatic kill. A failed handshake, missing result, or ownership mismatch can leave a terminal for manual inspection.

Finishing a job leaves its worker idle. Use `/tasks N text` or pass the completion notice's `resumeId` as `{ "resume": "<id>", "task": "..." }` to run another task with the same role, directory and delegated history. Unlike a JSON checkpoint, this ID identifies a live session, not a snapshot. Only one task runs there at a time. Clearing a job does not kill its worker. Close unwanted workers from the Herdr sidebar. Closing a GitUI attachment tab just detaches the viewer.

Typing in the child takes it over and aborts any delegated task. Use `/release` when idle to allow delegation again. The next task starts a fresh context so manual conversation stays private. The master forgets a worker on exit or after five seconds disconnected. Native Pi sessions are not deleted; use Pi's session picker in the child's working directory. The bridge returns turn counts, cost, optional context usage and result text (bounded by a 64 KiB frame), not a transcript. Each worker caches the last 16 receipts and rejects older numbered requests without executing them again.

Only a Herdr TUI master publishes `gitui.children`, a coalesced JSON label on its terminal:

```json
{"session":"<hex>","children":[{"n":2,"agent":"scout","status":"running","task":"Find files","action":"Running","turns":1,"elapsed":"3s","terminal":"t42","contextPercent":42}]}
```

The label shows up to 32 children, prioritizing running, then pending, then idle workers. Only the latest job of each live native worker has `terminal`. `contextPercent` is optional. Retained results remain available via `/tasks` and `subagent_status`. The `terminal` field opens the actual Herdr child. Use the job ID and zero-based `taskIndex`, not the status address `terminal:t42`, with `subagent_status`. The label exposes short task/action previews, not transcripts or tool arguments. It is cleared when no rows remain or on master shutdown, and briefly unpublished during `/reload`.

Install with `pi install <package-path>`. Disable any separately installed subagent extension before loading this package. For the default legacy entry, add `"-extensions/subagent/index.ts"` to the `extensions` array in `~/.pi/agent/settings.json`. Settings are deliberately ignored by the outer Git repository, so configure them locally.

Run tests from this package directory with `bun install && bun test`; installation provides the peer dependencies needed by the tests.

For an offline before/after size comparison of the tool schemas, dispatch, status, and completion, run `bun measurement/measure.ts` (token estimates, not provider usage).

`src/index.ts` and `src/agents.ts` are copied from the subagent example in [pi coding-agent 1.7.0](https://github.com/earendil-works/pi/tree/v1.7.0/packages/coding-agent/examples/extensions/subagent), under the MIT license in `LICENSE`.
