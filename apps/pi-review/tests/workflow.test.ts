import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWorkflow as run, type SubagentResult } from "../src/workflow.js";

const snapshot = async () => "snapshot";
const runWorkflow = (task: string, call: Parameters<typeof run>[1], signal?: AbortSignal) =>
  run(task, call, signal, snapshot);

const result = (text: string, agent = "reviewer"): SubagentResult => ({
  content: [{ type: "text", text }],
  details: { mode: "single", isError: false, results: [{ agent, status: "completed", exitCode: 0, stopReason: "end" }] },
});

describe("review workflow", () => {
  test("passes only on an explicit verdict", async () => {
    for (const text of ["Looks good", "REVIEW_VERDICT: PASS\nREVIEW_VERDICT: FIX", "REVIEW_VERDICT: pass", "REVIEW_VERDICT: PASS maybe", "REVIEW_VERDICT: PASS\nextra", " REVIEW_VERDICT: PASS", "REVIEW_VERDICT: PASS ", "REVIEW_VERDICT: PASS\nreview_verdict is missing", "REVIEW_VERDICT: PASS\nREVIEW_VERDICT FIX"]) {
      const outcome = await runWorkflow("review changes", async () => result(text));
      expect(outcome.status).toBe("ambiguous");
    }
    expect((await runWorkflow("review changes", async () => result("No findings.\nREVIEW_VERDICT: PASS"))).status).toBe("pass");
  });

  test("commit review explicitly covers the staged snapshot", async () => {
    const outcome = await run("review changes", async (agent, task) => {
      expect(agent).toBe("reviewer");
      expect(task).toContain("git diff --cached --ignore-submodules=none");
      expect(task).toContain("all staged changes");
      return result("REVIEW_VERDICT: PASS");
    }, undefined, snapshot, false);
    expect(outcome.status).toBe("pass");
  });

  test("commit review diff includes staged gitlinks despite Git configuration", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "review-workflow-test-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
    try {
      git("init", "-q");
      git("config", "user.name", "Test");
      git("config", "user.email", "test@example.com");
      git("commit", "--allow-empty", "-qm", "initial");
      git("update-index", "--add", "--cacheinfo", `160000,${git("rev-parse", "HEAD")},submodule`);
      git("config", "diff.ignoreSubmodules", "all");
      expect(git("diff", "--cached")).toBe("");
      const outcome = await run("review changes", async (_agent, task) => {
        const command = task.match(/git diff --cached(?: --[\w-]+(?:=\w+)?)*/)?.[0];
        expect(command).toBeDefined();
        expect(git(...command!.split(" ").slice(1))).toContain("Subproject commit");
        return result("REVIEW_VERDICT: PASS");
      }, undefined, snapshot, false);
      expect(outcome.status).toBe("pass");
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });

  test("fixes at most three times and reviews again", async () => {
    const agents: string[] = [];
    const outcome = await runWorkflow("review changes", async (agent) => {
      agents.push(agent);
      return result(agent === "reviewer" ? "REVIEW_VERDICT: FIX" : "fixed", agent);
    });
    expect(outcome.status).toBe("limit");
    expect(outcome.fixes).toBe(3);
    expect(agents).toEqual(["reviewer", "implement", "reviewer", "implement", "reviewer", "implement", "reviewer"]);
  });

  test("passes after a fix and sends findings to the implementer", async () => {
    let reviews = 0;
    const outcome = await runWorkflow("review changes", async (agent, task) => {
      if (agent === "implement") {
        expect(task).toContain("broken case");
        return result("fixed", agent);
      }
      return result(++reviews === 1 ? "broken case\nREVIEW_VERDICT: FIX" : "REVIEW_VERDICT: PASS");
    });
    expect(outcome).toMatchObject({ status: "pass", fixes: 1 });
  });

  test("rejects concurrent and nested workflows and releases the lock", async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const first = runWorkflow("review", async () => {
      await expect(runWorkflow("nested", async () => result("REVIEW_VERDICT: PASS"))).rejects.toThrow("already running");
      started();
      await blocked;
      return result("REVIEW_VERDICT: PASS");
    });
    await entered;
    await expect(runWorkflow("concurrent", async () => result("REVIEW_VERDICT: PASS"))).rejects.toThrow("already running");
    release();
    expect((await first).status).toBe("pass");
    expect((await runWorkflow("again", async () => result("REVIEW_VERDICT: PASS"))).status).toBe("pass");
  });

  test("reuses the validated fix snapshot and checks it again after review", async () => {
    for (const changed of [false, true]) {
      let snapshots = 0;
      let reviews = 0;
      const outcome = run("review", async (agent) => {
        if (agent === "implement") return result("fixed", agent);
        if (++reviews === 1) return result("REVIEW_VERDICT: FIX");
        expect(snapshots).toBe(3);
        return result("REVIEW_VERDICT: PASS");
      }, undefined, async () => ++snapshots <= 3 ? "before" : changed ? "unreviewed" : "fixed", true, () => "fixed");
      if (changed) await expect(outcome).rejects.toThrow("Snapshot changed during review");
      else expect((await outcome).status).toBe("pass");
      expect(snapshots).toBe(4);
    }
  });

  test("requires a stable snapshot for review and fix", async () => {
    await expect(run("review", async () => result("REVIEW_VERDICT: PASS"))).rejects.toThrow("snapshot callback");
    for (const changeAt of [2, 3]) {
      let snapshots = 0;
      let fixes = 0;
      await expect(run("review", async (agent) => {
        if (agent === "implement") fixes++;
        return result("REVIEW_VERDICT: FIX");
      }, undefined, async () => ++snapshots < changeAt ? "before" : "after")).rejects.toThrow("Snapshot changed");
      expect(fixes).toBe(0);
    }
    await expect(run("review", async () => result("REVIEW_VERDICT: PASS"), undefined, async () => "")).rejects.toThrow("empty");
    expect((await runWorkflow("again", async () => result("REVIEW_VERDICT: PASS"))).status).toBe("pass");
  });

  test("rejects malformed or failed subagent results", async () => {
    const good = result("REVIEW_VERDICT: PASS");
    const details = good.details!;
    const child = details.results![0];
    const invalid: unknown[] = [
      null, {}, { ...good, isError: true }, { ...good, isError: null },
      { ...good, details: undefined },
      ...[undefined, true, null, 0].map(isError => ({ ...good, details: { ...details, isError } })),
      { ...good, details: { ...details, mode: "parallel" } },
      ...[undefined, [], [child, child], [null]].map(results => ({ ...good, details: { ...details, results } })),
      ...[
        { agent: "implement" }, { status: "failed" }, { status: "aborted" }, { status: "running" },
        { exitCode: null }, { exitCode: 1 }, { stopReason: "error" }, { stopReason: "aborted" },
        { stopReason: "length" }, { terminationSignal: "SIGTERM" },
      ].map(fields => ({ ...good, details: { ...details, results: [{ ...child, ...fields }] } })),
    ];
    for (const value of invalid) {
      await expect(runWorkflow("review", async () => value as SubagentResult)).rejects.toThrow("failed");
    }
    expect((await runWorkflow("review", async () => ({ ...good, isError: false }))).status).toBe("pass");
    expect((await runWorkflow("review", async () => ({ ...good, details: { ...details, results: [{ ...child, stopReason: undefined }] } }))).status).toBe("pass");
  });

  test("accepts a normal provider stop and reports an unexpected stop reason", async () => {
    const review = (stopReason: string) => runWorkflow("review", async () => {
      const reply = result("REVIEW_VERDICT: PASS");
      reply.details!.results![0].stopReason = stopReason;
      return reply;
    });
    expect((await review("stop")).status).toBe("pass");
    await expect(review("length")).rejects.toThrow(/reviewer.*stopReason=length/);
  });

  test("rejects a mismatched implementer result", async () => {
    let calls = 0;
    await expect(runWorkflow("review", async () => result(++calls === 1 ? "REVIEW_VERDICT: FIX" : "fixed"))).rejects.toThrow("failed");
    expect(calls).toBe(2);
  });

  test("fails closed for errors, cancellation and commit requests", async () => {
    let calls = 0;
    const call = async () => { calls++; return { isError: true }; };
    await expect(runWorkflow("review changes", call)).rejects.toThrow("failed");
    await expect(runWorkflow("review and commit", call)).rejects.toThrow("Commit");
    const controller = new AbortController();
    controller.abort();
    await expect(runWorkflow("review changes", call, controller.signal)).rejects.toThrow("cancelled");
    expect(calls).toBe(1);
  });
});
