# Review workflow

Pi automatically loads this directory as a user extension. Ask Pi to use `review_workflow` with a review task. It invokes the installed `subagent` tool with user-scoped `reviewer` and `implement` agents; the tool must be enabled and callable. It reviews again after each fix, stopping after at most three fixes. Only a single exact `REVIEW_VERDICT: PASS` line passes; missing, malformed, or conflicting verdicts fail closed.

Without a `commit` argument, the workflow does not commit and snapshots tracked and untracked file contents around each review. To commit, explicitly provide `commit: { paths: ["file"], message: "message" }`; the paths must exactly match the staged files, the worktree must be clean and have no untracked files, and the working directory must be the repository root. Only a passing review of the staged snapshot permits a commit. The workflow does not stage files, and the task itself must not request a commit. In commit mode, findings stop the workflow without fixing or committing; fix and stage them explicitly, then run a new review.

The global atomic lock directory `~/.pi/agent/review-workflow.lock` prevents concurrent or nested workflows across repositories and processes. A crash can leave it behind; after verifying no workflow is running, remove that directory manually.

These checks are not a security sandbox: agents and external processes can change files or Git metadata, and snapshots cannot detect changes made and reverted between checks. Non-commit snapshots do not inspect the contents of submodules, follow symlinks, or protect files outside the repository. Commit creation bypasses normal Git commit hooks. External writes can race the final checks; the commit uses the immutable reviewed index tree, not subsequent worktree changes. Do not rely on this with untrusted agents, Git configuration, or concurrent writers. Inspect changes and use trusted agents and repositories.

Run tests: `bun test ~/.pi/agent/extensions/review-workflow/tests`.
