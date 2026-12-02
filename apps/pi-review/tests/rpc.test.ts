import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";

// Exercise Pi's command dispatch and its actual ctx.executeTool result envelope.
test("Pi RPC submits only the model's selection after a reviewer result with stop and a resume footer", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-review-rpc-"));
  const cwd = join(root, "repo");
  const agentDir = join(root, ".pi", "agent");
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", ...args], { cwd, stdio: "pipe" }).toString().trim();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const { messages } = await req.json() as { messages: { role: string; content: unknown }[] };
    const followUp = messages.some(({ role }) => role === "tool");
    const prompt = JSON.stringify(messages);
    const task = prompt.match(/submit:[\da-f-]+/)?.[0];
    if (!followUp && (!task || !prompt.includes("file.txt") || !prompt.includes("other.txt")
      || !prompt.includes("审查通过后自动提交"))) {
      return new Response("Missing /submit token, candidates, or commit instructions", { status: 400 });
    }
    const delta = followUp ? { content: "Review finished." } : { tool_calls: [{
      index: 0, id: "call_review", type: "function",
      function: { name: "review_workflow", arguments: JSON.stringify({ task, submitPaths: ["file.txt"] }) },
    }] };
    const chunks = [[{ role: "assistant", ...delta }, null], [{}, followUp ? "stop" : "tool_calls"]];
    const body = chunks.map(([delta, finish_reason]) => `data: ${JSON.stringify({
      id: "fixture", object: "chat.completion.chunk", model: "mock", choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`).join("");
    return new Response(body + "data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
  } });
  try {
    mkdirSync(cwd);
    git("init", "-q");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    git("commit", "--allow-empty", "-qm", "initial");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({
      defaultProjectTrust: "always", packages: [resolve(import.meta.dir, "..")],
    }));
    writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { fixture: {
      baseUrl: `${server.url.origin}/v1`, api: "openai-completions", apiKey: "fixture", models: [{ id: "mock", name: "mock" }],
    } } }));
    writeFileSync(join(cwd, "file.txt"), "candidate");
    writeFileSync(join(cwd, "other.txt"), "unrelated change");
    const cli = resolve(import.meta.dir, "../node_modules/.bin/pi");
    const proc = Bun.spawn([process.execPath, cli, "--mode", "rpc", "--no-session", "--provider", "fixture", "--model", "mock",
      "-e", resolve(import.meta.dir, "fixtures/subagent.ts"),
    ], { cwd, env: { ...process.env, HOME: root, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1" }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const stderr = new Response(proc.stderr).text();
    const lines = createInterface({ input: Readable.fromWeb(proc.stdout), crlfDelay: Infinity });
    const send = (command: object) => { proc.stdin.write(JSON.stringify(command) + "\n"); proc.stdin.flush(); };
    const deadline = setTimeout(() => proc.kill(), 12_000);
    let outcome;
    let lastError;
    try {
      send({ type: "get_commands" });
      for await (const line of lines) {
        const event = JSON.parse(line);
        if (event.type === "response" && event.command === "get_commands") {
          expect(event.data.commands.map((command: { name: string }) => command.name)).toContain("submit");
          send({ type: "prompt", message: "/submit --no-push test: reviewed candidate" });
        } else if (event.type === "tool_execution_end" && event.toolName === "review_workflow") {
          outcome = event;
          break;
        } else if (event.success === false || event.error || event.errorMessage || event.type === "extension_ui_request") {
          lastError = event;
        }
      }
    } finally {
      clearTimeout(deadline);
      lines.close();
      proc.kill();
      await proc.exited;
    }
    if (!outcome) throw new Error(`No review result: ${JSON.stringify(lastError)} ${await stderr}`);
    expect(outcome.result.content[0].text).toContain("Review workflow: pass");
    expect(outcome.isError).toBe(false);
    expect(outcome.result.details.commitId).toBe(git("rev-parse", "HEAD"));
    expect(git("log", "-1", "--format=%s")).toBe("test: reviewed candidate");
    expect(git("show", "HEAD:file.txt")).toBe("candidate");
    expect(git("status", "--short")).toBe("?? other.txt");
  } finally {
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}, 18_000);
