# pi-subagents-lite

Pi's subagent tool includes scout, implement, orchestrator and reviewer defaults. User definitions in `~/.pi/agent/agents` (or `$PI_CODING_AGENT_DIR/agents`) override defaults with the same name. Descriptions refresh at session start; existing user files are never modified.

The default `user` scope includes built-in and user agents. `both` also includes the nearest project's `.pi/agents`, overriding same-name user and built-in agents; `project` includes only project agents. Project agents are opt-in and require confirmation by default unless Pi trusts their project directory. Without a UI, untrusted project agents are rejected unless `confirmProjectAgents: false` explicitly bypasses confirmation.

Omit `tools` in agent frontmatter to inherit Pi defaults. Use `tools: []` to disable tools, or specify tool names as a list or comma-separated string. Invalid values fail dispatch for that agent only.

Set `maxTurns` in role frontmatter to a positive integer (default 24; built-in scout 8, reviewer/orchestrator 16, implement 32). One turn is one model response plus its tool calls. A final answer on the last turn is completed. If more work remains at the limit, the worker exits and one fresh process continues from its saved session with a new turn budget. If the replacement also reaches the limit, or no session was saved, the result is `partial`; use `resume` to continue if available. When a chain stops, unstarted steps are marked `skipped`; the same applies to work canceled before launch. `aborted` means an already started worker was interrupted. This is a turn limit, not a token or wall-time limit.

To continue a completed or partial **child**, pass `{ "resume": "<resumeId>", "task": "Verify the proposed change", "background": true }` to `subagent`. Foreground results include the ID; for background work inspect the job or subtask with `subagent_status`. The job ID is not a resume ID. Each continuation starts from the saved Pi transcript (including tool results), retains the original role, working directory and model, and receives a fresh turn budget. It does not automatically restart a stopped chain. Checkpoints are immutable and local to the parent session: old IDs can be reused until cleared, evicted, or the session ends. At most 128 checkpoints / 16 MiB total are retained; results report `resumeUnavailable: "too_large"` for oversized transcripts and `"expired"` after checkpoint eviction, rather than offering a stale ID. A frozen result page referencing an evicted checkpoint must be restarted at offset zero. Worker session files live in private temporary directories and are removed on normal exit.

Set per-agent models in `~/.pi/agent/subagents.json` (or `$PI_CODING_AGENT_DIR/subagents.json`):

```json
{ "models": { "scout": "provider/model-id" } }
```

The central setting overrides the chosen agent's frontmatter model; otherwise its frontmatter model applies, then the main session model is inherited. Built-in defaults specify no model. Missing or malformed configuration is ignored; an unrecognized model name is passed to Pi and may cause the agent run to fail.

The interactive orchestrator is instructed to dispatch in the background and remain available. The `subagent` tool itself still waits by default. Set `background: true` for single, parallel, or chain dispatch to return a job ID immediately (project-agent confirmation still happens first). Background dispatch requires a UI-capable session: TUI and RPC support it, while print and JSON modes reject it; use foreground execution there. Completion sends a short conclusion (or failure reason) and requests a follow-up turn; notifications arriving within 100 ms are combined. Jobs are session-local: switching sessions or shutting down cancels running jobs and clears the list, including in RPC mode.

`/tasks` operates directly in the UI; it does not call the main model.

```text
/tasks                             List numbered children, status, last action and elapsed time.
/tasks 2                           Show #2's turns, input/output tokens and cache reads/writes.
/tasks 2 Keep the API unchanged.   Queue an instruction for #2 only.
```

Numbers identify individual children, including parallel tasks and chain steps. They are not reused within a session. The list includes active foreground tasks and retained background jobs; usage covers completed model responses in this run. Instructions are delivered in submission order at the next turn boundary, without interrupting or undoing current tools. The UI distinguishes queued, delivered to the worker, and ended before delivery. Undelivered instructions carry over to the automatic replacement. Instructions do not restart a finished task; use `resume` if available. Each run accepts up to 64 notes / 64 KiB.

Use `subagent_status` with `{}` to list jobs, `{ "id": "..." }` to inspect progress and results, or `{ "id": "...", "cancel": true }` to request cancellation. The default list shows up to 10 active jobs (newest dispatch first), then the 5 most recent completions. Use `offset: 0` for the full history. Look up a group by ID for per-child progress; request full results explicitly with `offset: 0`. To page one subtask, pass `{ "id": "...", "taskIndex": 0, "offset": 0 }`, where `taskIndex` is the zero-based position in `results`. Concatenate each response's `chunk`, passing its `snapshot` token and `nextOffset` until null, then parse the concatenated string as JSON. The snapshot freezes the selected status even while jobs change. Only the selected subtask is serialized. Omit `taskIndex` to page the entire job, or omit both `id` and `taskIndex` to page the job list. Offsets are UTF-8 byte positions. Clearing a job expires its job and subtask snapshots; list snapshots are unaffected. Single-page responses are not retained. After the final page, only that page is retained for retry; earlier offsets are no longer available. Snapshots expire on session shutdown. The cache evicts the oldest snapshots to stay within 32 entries and 8 MiB total. Restart an expired snapshot at `offset: 0`. A single snapshot over 8 MiB is rejected; request a narrower scope or a summary.

Use `{ "id": "...", "clear": true }` to remove one finished job, or `{ "clear": true }` to remove all finished jobs; running jobs are never removed. `clear` and `cancel` cannot be combined with pagination or subtask selection. Finished job history is bounded to 128 jobs and 16 MiB of serialized details and output. Completion notices identify automatically evicted results; an oversized result is not retained. Running jobs are never evicted. Clearing or evicting jobs releases extension-held state, not results already persisted in the Pi session. Each worker retains the first 64 KiB of stderr with a truncation notice. Malformed worker events or a successful exit without an assistant message fail that worker, not its siblings. Parallel dispatch is limited to eight tasks; all dispatches share a limit of four concurrent processes per extension instance.

Install with `pi install <package-path>`. Disable any separately installed subagent extension before loading this package. For the default legacy entry, add `"-extensions/subagent/index.ts"` to the `extensions` array in `~/.pi/agent/settings.json`. Settings are deliberately ignored by the outer Git repository, so configure them locally.

Run tests from this package directory with `bun install && bun test`; installation provides the peer dependencies needed by the tests.

For an offline before/after size comparison of the tool schemas, dispatch, status, and completion, run `bun measurement/measure.ts` (token estimates, not provider usage).

`src/index.ts` and `src/agents.ts` are copied from the subagent example in [pi coding-agent 1.7.0](https://github.com/earendil-works/pi/tree/v1.7.0/packages/coding-agent/examples/extensions/subagent), under the MIT license in `LICENSE`.
