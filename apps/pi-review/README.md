# pi-review

Install the local Pi package, then reload Pi:

```sh
cd /path/to/apps/pi-review
bun install
pi install "$PWD"
```

If upgrading from the old `extensions/review-workflow` directory, remove that copy to avoid registering the commands twice. Use Pi 1.7 or later in the 1.x series.

## `/submit`

Run `/submit` without staging first. Pi uses the conversation, the commit message, and Git diffs to select files for one topic in the current directory and its descendants. If the topic is ambiguous, choose a topic and its files in the scope picker or cancel without staging. Without a UI, specify the topic in the command. The command stages only the selected files and stops if an existing staged file is outside that selection or also has unstaged changes. Selection is by whole file, not by hunk.

```text
/submit [commit message]            # Review, commit, push to GitHub origin, and watch Actions.
/submit --no-push [commit message]  # Review and commit locally only.
```

The command issues a one-use request tied to the repository state when selection starts. The reviewer sees the staged diff for the selected files. After each fix, only in-scope files are staged again and the reviewer checks that new snapshot. At most three fixes and four reviews are allowed. Invalid review output, changes outside the staged scope, or findings after the third fix stop the workflow without committing. Files are not rolled back. An omitted message defaults to `chore: submit reviewed changes`.

The command uses the installed `subagent` tool and user-scoped `reviewer`/`implement` roles. By default, it requires one GitHub `origin` push URL and pushes the corresponding branch to the reviewed SHA without force, including any unpublished ancestors. A push failure does not undo the local commit. If you used `--no-push`, push manually and run `/watch-ci` to check Actions immediately. For submitted commits, `watch-ci` reports Actions results without launching new edits.

## `review_workflow` tool

Ask Pi to use `review_workflow` with a review task. It invokes the installed `subagent` tool with user-scoped `reviewer` and `implement` agents; the tool must be enabled and callable. It reviews again after each fix, stopping after at most three fixes. Only a single exact `REVIEW_VERDICT: PASS` line passes; missing, malformed, or conflicting verdicts fail closed.

A valid `/submit` token already authorizes the reviewed commit; do not provide a separate `commit` argument. Outside `/submit`, the workflow only commits with an explicit `commit` argument and otherwise snapshots tracked and untracked file contents around each review. To commit outside `/submit`, provide `commit: { paths: ["file"], message: "message" }`; the paths must exactly match the staged files, the worktree must be clean and have no untracked files, and the working directory must be the repository root. Only a passing review of the staged snapshot permits a commit. The workflow does not stage files, and the task itself must not request a commit. In commit mode, findings stop the workflow without fixing or committing; fix and stage them explicitly, then run a new review.

The global atomic lock directory `~/.pi/agent/review-workflow.lock` prevents concurrent or nested workflows across repositories and processes. A crash can leave it behind; after verifying no workflow is running, remove that directory manually.

These checks are not a security sandbox: agents and external processes can change files or Git metadata, and snapshots cannot detect changes made and reverted between checks. Non-commit snapshots do not inspect the contents of submodules, follow symlinks, or protect files outside the repository. Commit creation bypasses normal Git commit hooks. External writes can race the final checks; the commit uses the immutable reviewed index tree, not subsequent worktree changes. Do not rely on this with untrusted agents, Git configuration, or concurrent writers. Inspect changes and use trusted agents and repositories.

Run `bun test` in this package directory. The RPC test uses real Pi command dispatch, a temporary Git repository, and a local mock model; it requires no credentials.
