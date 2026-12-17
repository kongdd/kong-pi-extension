# pi-subagents-lite

The main agent plans, delegates, and verifies. The built-in roles are `scout`, `worker`, and `reviewer`. User definitions in `~/.pi/agent/agents` (or `$PI_CODING_AGENT_DIR/agents`) override defaults with the same name. Descriptions refresh at session start; existing user files are never modified.

### Worker backends

New jobs use `backend: "sdk"` by default, including background work in Herdr. Each child runs in an independent `createAgentSession()` in the parent Node process. Sessions share the model runtime but keep separate messages, tools and cancellation. The parent keeps its usual extensions. The SDK does not automatically load the user's extension set, MCP servers or another subagent dispatcher. A failed SDK call returns an error without launching a CLI worker.

- Omit `backend` for normal use. For example, `{"agent":"scout","task":"Find the parser"}`.
- Use `"native"` for an interactive Pi child terminal in a Herdr TUI background dispatch. To isolate a worker in a separate headless process use `"json"`.
- Omit `backend` on resume. A continuation uses the original backend.

The only concurrency setting is `maxConcurrency` in the user's `subagents.json`. Start Pi normally. Each master reads its ceiling at startup and shares it across foreground and background calls. A project cannot override it. The default and maximum are 128. A malformed file or invalid limit restricts execution to one worker until corrected.

The master decides how many tasks to delegate and how many to run together. An SDK batch accepts up to 128 tasks. Independent tasks use available slots by default. The master can set `concurrency` on a parallel SDK call to run fewer at once, for example when a provider throttles requests. Excess tasks queue. Chains stay sequential. Native and JSON workers share an additional 16-process limit.

The default `user` scope includes built-in and user agents. `both` also includes the nearest project's `.pi/agents`, overriding same-name user and built-in agents; `project` includes only project agents. Project agents are opt-in and require confirmation by default unless Pi trusts their project directory. Without a UI, untrusted project agents are rejected unless `confirmProjectAgents: false` explicitly bypasses confirmation.

Omit `tools` in agent frontmatter to inherit Pi defaults. Use `tools: []` to disable tools, or specify tool names as a list or comma-separated string. Invalid values fail dispatch for that agent only.

All roles run without a turn limit by default. Set `maxTurns` in role frontmatter to a positive integer for a hard turn budget on SDK and JSON workers. For both backends, five consecutive identical tool-call batches alert the master once per streak without stopping the worker. One turn is one model response plus its tool calls. A final answer on the last turn is completed. If more work remains at the limit, the SDK session continues once with a new turn budget. A JSON worker needs a saved session for this continuation. If the continuation also reaches the limit or cannot start, the result is `partial`; use `resume` to continue if available. When a chain stops, unstarted steps are marked `skipped`; the same applies to work canceled before launch. `aborted` means an already started worker was interrupted. This is a turn limit, not a token or wall-time limit.

To continue a completed or partial **SDK or JSON child**, pass `{ "resume": "<resumeId>", "task": "Verify the proposed change", "background": true }` to `subagent`. Foreground results include the ID; for background work inspect the job or subtask with `subagent_status`. The job ID is not a resume ID. Each continuation starts from the saved Pi transcript (including tool results), retains the original role, working directory and model, and receives a fresh turn budget. It does not automatically restart a stopped chain. Checkpoints are immutable and local to the parent session: old IDs can be reused until cleared, evicted, or the session ends. At most 128 checkpoints / 16 MiB total are retained; results report `resumeUnavailable: "too_large"` for oversized transcripts and `"expired"` after checkpoint eviction, rather than offering a stale ID. A frozen result page referencing an evicted checkpoint must be restarted at offset zero. JSON worker session files live in private temporary directories and are removed on normal exit.

Use `/subagents` to select a role, then its model and thinking level. Finish or cancel each edit to return to the role list. Press Esc there to save all completed edits and exit. The default `local` scope saves to `<cwd>/.pi/subagents.json`; `/subagents global` edits user defaults. Local overrides global. Reset removes only the selected override. Changes apply to new tasks.

Set per-agent models and thinking levels in `~/.pi/agent/subagents.json` (or `$PI_CODING_AGENT_DIR/subagents.json`):

```json
{
  "maxConcurrency": 128,
  "models": { "scout": "provider/model-id" },
  "thinkingLevels": { "scout": "low", "worker": "medium", "reviewer": "high" }
}
```

Without a thinking override, roles inheriting the main model also inherit its thinking level. Roles with their own model use its `:level` suffix or Pi defaults. An explicit thinking level takes precedence over the suffix.

The central setting overrides the chosen agent's frontmatter model; otherwise its frontmatter model applies, then the main session model is inherited. Built-in defaults specify no model. Missing or malformed configuration is ignored; an unrecognized model name is passed to Pi and may cause the agent run to fail.

TUI and RPC dispatch single, parallel, chain, and resumed jobs in the background by default. After any required confirmation, the master receives a job ID immediately and stays available. Set `background: false` to wait. Background dispatch requires a UI-capable session: TUI and RPC support it, while print and JSON modes reject it; use foreground execution there. Completion sends a short conclusion (or failure reason) and requests a follow-up turn; notifications arriving within 100 ms are combined. Jobs are session-local: switching sessions or shutting down requests cancellation and clears the list, including in RPC mode.

Start a fresh Pi process to pick up a new concurrency ceiling or upgrade a dispatcher with retained jobs. Reloading preserves those jobs and their previous scheduler.

Pi's `/reload` keeps running and queued background workers in the same process and session. Job IDs, checkpoints, task numbers, history and open status snapshots still work after reload. Pending completion notices and instruction receipts are delivered by the new extension instance. Pi requires the main agent to be idle to reload. If the extension does not reattach within 30 seconds, remaining work is canceled and its state is discarded. Nothing is restored after a process restart.

`/tasks` operates directly in the UI; it does not call the main model.

```text
/tasks                             List numbered children, status, last action and elapsed time.
/tasks 2                           Show #2's turns and context usage or token counts.
/tasks 2 Keep the API unchanged.   Steer #2 or give its idle native worker a new task.
```

Numbers identify individual children, including parallel tasks and chain steps. They are not reused within a session. The list includes active foreground tasks, idle native workers after a foreground resume, and retained background jobs; usage covers completed model responses in this run. SDK and JSON instructions are delivered in submission order at the next turn boundary, without undoing current tools. The UI distinguishes queued, delivered, and ended before delivery. Undelivered JSON instructions carry over to the automatic replacement; each run accepts up to 64 notes / 64 KiB. Native steering uses Pi's steer queue: the UI confirms transmission, not delivery. For the latest task of an idle native worker, `/tasks N text` starts a new numbered job in the same terminal. Use `/tasks N text` to continue a completed SDK task from a retained checkpoint. Finished JSON tasks require `resume`.

Use `subagent_status` with `{}` to list jobs, `{ "id": "..." }` to inspect progress and results, or `{ "id": "...", "cancel": true }` to request cancellation. The default list shows up to 16 active jobs (newest dispatch first), then the 5 most recent completions. Use `offset: 0` for the full history. Look up a group by ID for per-child progress; request full results explicitly with `offset: 0`. To page one subtask, pass `{ "id": "...", "taskIndex": 0, "offset": 0 }`, where `taskIndex` is the zero-based position in `results`. Concatenate each response's `chunk`, passing its `snapshot` token and `nextOffset` until null, then parse the concatenated string as JSON. The snapshot freezes the selected status even while jobs change. Only the selected subtask is serialized. Omit `taskIndex` to page the entire job, or omit both `id` and `taskIndex` to page the job list. Offsets are UTF-8 byte positions. Clearing a job expires its job and subtask snapshots; list snapshots are unaffected. Single-page responses are not retained. After the final page, only that page is retained for retry; earlier offsets are no longer available. Snapshots expire when the session ends, not on `/reload`. The cache evicts the oldest snapshots to stay within 32 entries and 8 MiB total. Restart an expired snapshot at `offset: 0`. A single snapshot over 8 MiB is rejected; request a narrower scope or a summary.

Use `{ "id": "...", "clear": true }` to remove one finished job, or `{ "clear": true }` to remove all finished jobs; running jobs are never removed. `clear` and `cancel` cannot be combined with pagination or subtask selection. Finished job history is bounded to 128 jobs and 16 MiB of serialized details and output. Completion notices identify automatically evicted results; an oversized result is not retained. Running jobs are never evicted. Clearing or evicting jobs releases extension-held state, not results already persisted in the Pi session. Each JSON worker retains the first 64 KiB of stderr with a truncation notice. Malformed JSON events or a successful exit without an assistant message fail that worker, not its siblings. The session queue also survives reload.

### Native Pi workers in Herdr

A background dispatch with `backend: "native"` in a Herdr Pi TUI launches a separate Pi terminal per child. Native workers do not accept a hard turn budget. A resume uses the original transport. The master waits for the worker handshake before sending the task, and never resends it after a disconnect. Reconnect can restore progress or return the saved result; if the worker does not confirm within five seconds, the job stops tracking it and leaves the terminal alone. Cancellation is a request, not an automatic kill. A failed handshake, missing result, or ownership mismatch can leave a terminal for manual inspection.

Finishing a job leaves its worker idle. Use `/tasks N text` or pass the completion notice's `resumeId` as `{ "resume": "<id>", "task": "..." }` to run another task with the same role, directory and delegated history. Unlike a JSON checkpoint, this ID identifies a live session, not a snapshot. Only one task runs there at a time. Clearing a job does not kill its worker. Close unwanted workers from the Herdr sidebar. Closing a GitUI attachment tab just detaches the viewer.

Typing in the child takes it over and aborts any delegated task. Use `/release` when idle to allow delegation again. The next task starts a fresh context so manual conversation stays private. The master forgets a worker on exit or after five seconds disconnected. Native Pi sessions are not deleted; use Pi's session picker in the child's working directory. The bridge returns turn counts, cost, optional context usage and result text (bounded by a 64 KiB frame), not a transcript. Each worker caches the last 16 receipts and rejects older numbered requests without executing them again.

### SDK tasks in Herdr-GitUI

The sidebar lists SDK tasks under the master. Click a task to inspect its status and latest answer, refresh, copy its `/tasks N` command or confirm cancellation. Cancel targets that task only. Native rows retain terminal attachment. The SDK controller uses a private per-session Unix socket. The controller CLI and Node must be available on the machine that owns the terminal. In a remote workspace install the same package at `~/.pi/agent/apps/pi-subagents-lite` on that machine.

Only a Herdr TUI master publishes `gitui.children`, a coalesced JSON label on its terminal:

```json
{"session":"<hex>","children":[{"n":2,"agent":"scout","status":"running","task":"Find files","action":"Running","turns":1,"elapsed":"3s","terminal":"t42","contextPercent":42}]}
```

The label carries up to 128 SDK entries with `backend: "sdk"` and a per-task `id`, plus up to 32 other rows. Running and queued tasks take priority over recent outcomes. Only the master publishes labels. Only the latest job of each live native worker has `terminal`. `contextPercent` is optional. Retained results remain available via `/tasks` and `subagent_status`. The `terminal` field opens the actual Herdr child. Use the job ID and zero-based `taskIndex`, not the status address `terminal:t42`, with `subagent_status`. The label exposes short task/action previews, not transcripts or tool arguments. It is cleared when no rows remain or on master shutdown, and briefly unpublished during `/reload`.

Install with `pi install <package-path>`. Disable any separately installed subagent extension before loading this package. For the default legacy entry, add `"-extensions/subagent/index.ts"` to the `extensions` array in `~/.pi/agent/settings.json`. Settings are deliberately ignored by the outer Git repository, so configure them locally.

Run tests from this package directory with `bun install && bun test`; installation provides the peer dependencies needed by the tests.

For an offline before/after size comparison of the tool schemas, dispatch, status, and completion, run `bun measurement/measure.ts` (token estimates, not provider usage).

`src/index.ts` and `src/agents.ts` are adapted from the subagent example in [pi coding-agent 1.7.0](https://github.com/earendil-works/pi/tree/v1.7.0/packages/coding-agent/examples/extensions/subagent), under the MIT license in `LICENSE`.
