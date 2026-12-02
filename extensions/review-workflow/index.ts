import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { mkdirSync, rmdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { snapshotCommit, commitSnapshot } from "./commit.js";
import { repositorySnapshot } from "./snapshot.js";
import { runWorkflow } from "./workflow.js";

export default function (pi: ExtensionAPI) {
  pi.on("tool_result", (event) => {
    if (event.toolName === "review_workflow" && (event.details as { isError?: boolean })?.isError) {
      return { isError: true };
    }
  });

  pi.registerTool({
    name: "review_workflow",
    label: "Review workflow",
    description: "Review and fix a task with subagents, at most three fixes; optionally commit explicitly requested staged files. Requires the subagent tool.",
    exposure: "model-only",
    reachesTools: () => ["subagent"],
    parameters: Type.Object({
      task: Type.String({ description: "What to review and fix; request commits only through the commit argument." }),
      commit: Type.Optional(Type.Object({
        paths: Type.Array(Type.String(), { minItems: 1 }),
        message: Type.String({ minLength: 1 }),
      }, { description: "Explicitly commit exactly these staged paths after a passing review." })),
    }),
    async execute(_id, { task, commit }, signal, _onUpdate, ctx) {
      try {
        const lock = join(homedir(), ".pi", "agent", "review-workflow.lock");
        mkdirSync(lock);
        try {
          let reviewedSnapshot: ReturnType<typeof snapshotCommit> | undefined;
          const snapshot = commit
            ? async () => {
                reviewedSnapshot = snapshotCommit(ctx.cwd, commit.paths);
                return JSON.stringify(reviewedSnapshot);
              }
            : async () => repositorySnapshot(ctx.cwd);
          const result = await runWorkflow(task, (agent, instructions) =>
            ctx.executeTool("subagent", { agent, task: instructions, cwd: ctx.cwd, agentScope: "user" }, { signal }), signal, snapshot, !commit);
          let commitId: string | undefined;
          if (commit && result.status === "pass") {
            if (signal?.aborted) throw new Error("Workflow cancelled.");
            commitId = commitSnapshot(reviewedSnapshot!, commit.message);
          }
          return {
            content: [{ type: "text", text: `Review workflow: ${result.status}; fix calls: ${result.fixes}.${commitId ? ` Commit: ${commitId}.` : ""}\n\n${result.review}` }],
            details: { ...result, commitId, isError: result.status !== "pass" },
          };
        } finally {
          rmdirSync(lock);
        }
      } catch (error) {
        return {
          content: [{ type: "text", text: `Review workflow failed: ${error instanceof Error ? error.message : String(error)}` }],
          details: { isError: true },
        };
      }
    },
  });
}
