import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "subagent",
    label: "Fixture reviewer",
    description: "Returns a completed reviewer result in the pi-subagents-lite format.",
    parameters: Type.Object({ agent: Type.String(), task: Type.String(), cwd: Type.String(), agentScope: Type.Literal("user") }),
    async execute(_id, { agent, task }) {
      if (agent !== "reviewer" || !task.includes("git diff --cached")) throw new Error("Expected a staged review");
      return {
        content: [
          { type: "text", text: "No findings.\nREVIEW_VERDICT: PASS" },
          { type: "text", text: "resumeId by child index: 0: fixture" },
        ],
        details: { mode: "single", isError: false, results: [{ agent, status: "completed", exitCode: 0, stopReason: "stop", resumeId: "fixture" }] },
      };
    },
  });
}
